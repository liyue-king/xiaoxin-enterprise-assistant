import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Short-lived HMAC ticket for an isolated DSH worker.
 *
 * The ticket binds tenant, employee, conversation scope, run and capability
 * allow-list. It is never passed into model context. The tool gateway verifies
 * it again on every call and resolves the employee from the server-side actor
 * database instead of trusting a model-supplied identity.
 */
const TICKET_PREFIX = 'bt1';
const DEFAULT_AUDIENCE = 'buddy-tool-gateway';
const DEFAULT_TTL_SECONDS = 120;
const MAX_TTL_SECONDS = 300;
const DRAFT_CONFIRMATION_PREFIX = 'dct1';
const DRAFT_CONFIRMATION_AUDIENCE = 'buddy-draft-confirmation';
const DEFAULT_DRAFT_CONFIRMATION_TTL_SECONDS = 15 * 60;
const MAX_DRAFT_CONFIRMATION_TTL_SECONDS = 15 * 60;
const MIN_SECRET_BYTES = 32;
const CLOCK_SKEW_SECONDS = 30;
const CONFIRMATION_INTENTS = new Set(['none', 'confirm', 'cancel']);

function ticketSecret(value) {
  const secret = String(value || process.env.BUDDY_TOOL_TICKET_SECRET || '');
  if (Buffer.byteLength(secret, 'utf8') < MIN_SECRET_BYTES) {
    const error = new Error('BUDDY_TOOL_TICKET_SECRET must contain at least 32 bytes');
    error.code = 'TOOL_TICKET_SECRET_MISSING';
    throw error;
  }
  return secret;
}

function payloadSegment(claims) {
  return Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
}

function signatureFor(prefixAndPayload, secret) {
  return createHmac('sha256', secret).update(prefixAndPayload).digest('base64url');
}

function verifySignature(prefixAndPayload, signature, secret) {
  const expected = Buffer.from(signatureFor(prefixAndPayload, secret), 'base64url');
  let actual;
  try {
    actual = Buffer.from(String(signature || ''), 'base64url');
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function requiredClaim(claims, key) {
  return String(claims?.[key] || '').trim();
}

function validContentHash(value) {
  return /^[a-f0-9]{64}$/.test(String(value || '').trim().toLowerCase());
}

function validCapabilityIds(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) return [];
  return [...new Set(
    value
      .map((item) => String(item || '').trim().toUpperCase())
      .filter((item) => /^CAP-\d{3}$/.test(item)),
  )];
}

function validToolNames(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) return [];
  return [...new Set(
    value
      .map((item) => String(item || '').trim())
      .filter((item) => /^[a-z][a-z0-9_.-]{0,127}$/.test(item)),
  )];
}

function validConfirmationTarget(draftId, revision) {
  const draft = String(draftId || '').trim();
  const revisionNumber = Number(revision);
  if (!draft && revision == null) return { ok: true, draftId: null, revision: null };
  if (
    !draft
    || draft.length > 200
    || !/^cd-[A-Za-z0-9_-]{3,196}$/.test(draft)
    || !Number.isInteger(revisionNumber)
    || revisionNumber < 0
  ) {
    return { ok: false };
  }
  return { ok: true, draftId: draft, revision: revisionNumber };
}

export function issueToolTicket({
  tenantId = 'demo',
  actorUserId,
  scopeKey,
  runId,
  leaseOwner,
  leaseEpoch,
  capabilityIds,
  toolNames,
  confirmationIntent = 'none',
  confirmationDraftId,
  confirmationRevision,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  audience = DEFAULT_AUDIENCE,
  secret,
  now = Date.now(),
  nonce = randomBytes(18).toString('base64url'),
}) {
  const actor = String(actorUserId || '').trim();
  const scope = String(scopeKey || '').trim();
  const run = String(runId || '').trim();
  const owner = String(leaseOwner || '').trim();
  const epoch = Number(leaseEpoch);
  const tenant = String(tenantId || '').trim();
  const target = String(audience || '').trim();
  const caps = validCapabilityIds(capabilityIds);
  const tools = validToolNames(toolNames);
  const confirmation = String(confirmationIntent || 'none').trim().toLowerCase();
  const confirmationTarget = validConfirmationTarget(
    confirmationDraftId,
    confirmationRevision,
  );
  const ttl = Number(ttlSeconds);
  if (
    !actor
    || !scope
    || !run
    || !owner
    || !tenant
    || !target
    || !caps.length
    || !tools.length
    || !CONFIRMATION_INTENTS.has(confirmation)
    || !confirmationTarget.ok
    || (confirmationTarget.draftId && confirmation === 'none')
    || !Number.isInteger(epoch)
    || epoch < 1
  ) {
    const error = new Error('tool ticket requires tenant, actor, scope, run, lease, capability and tool allow-list');
    error.code = 'TOOL_TICKET_INPUT_INVALID';
    throw error;
  }
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TTL_SECONDS) {
    const error = new Error(`tool ticket ttl must be between 1 and ${MAX_TTL_SECONDS} seconds`);
    error.code = 'TOOL_TICKET_TTL_INVALID';
    throw error;
  }

  const issuedAt = Math.floor(Number(now) / 1000);
  const claims = {
    v: 1,
    aud: target,
    tenantId: tenant,
    actorUserId: actor,
    scopeKey: scope,
    runId: run,
    leaseOwner: owner,
    leaseEpoch: epoch,
    capabilityIds: caps,
    toolNames: tools,
    confirmationIntent: confirmation,
    ...(confirmationTarget.draftId
      ? {
        confirmationDraftId: confirmationTarget.draftId,
        confirmationRevision: confirmationTarget.revision,
      }
      : {}),
    iat: issuedAt,
    exp: issuedAt + ttl,
    jti: String(nonce),
  };
  const payload = payloadSegment(claims);
  const unsigned = `${TICKET_PREFIX}.${payload}`;
  return {
    token: `${unsigned}.${signatureFor(unsigned, ticketSecret(secret))}`,
    claims,
  };
}

export function issueToolTicketForAuthenticatedActor(actor, options = {}) {
  const userid = String(actor?.userid || '').trim();
  if (!userid) {
    const error = new Error('authenticated actor is required');
    error.code = 'TOOL_TICKET_ACTOR_INVALID';
    throw error;
  }
  if (options.actorUserId != null && String(options.actorUserId) !== userid) {
    const error = new Error('actor cannot be overridden');
    error.code = 'TOOL_TICKET_ACTOR_MISMATCH';
    throw error;
  }
  return issueToolTicket({
    ...options,
    actorUserId: userid,
  });
}

export function verifyToolTicket(token, {
  audience = DEFAULT_AUDIENCE,
  secret,
  now = Date.now(),
} = {}) {
  const value = String(token || '').trim();
  const parts = value.split('.');
  if (parts.length !== 3 || parts[0] !== TICKET_PREFIX) {
    return { ok: false, code: 'TOOL_TICKET_INVALID' };
  }
  const unsigned = `${parts[0]}.${parts[1]}`;
  let key;
  try {
    key = ticketSecret(secret);
  } catch (error) {
    return { ok: false, code: error.code || 'TOOL_TICKET_SECRET_MISSING' };
  }
  if (!verifySignature(unsigned, parts[2], key)) {
    return { ok: false, code: 'TOOL_TICKET_INVALID' };
  }

  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, code: 'TOOL_TICKET_INVALID' };
  }
  const capabilityIds = validCapabilityIds(claims?.capabilityIds);
  const toolNames = validToolNames(claims?.toolNames);
  const confirmationIntent = String(
    claims?.confirmationIntent || 'none',
  ).trim().toLowerCase();
  const confirmationTarget = validConfirmationTarget(
    claims?.confirmationDraftId,
    claims?.confirmationRevision,
  );
  const issuedAt = Number(claims?.iat);
  const expiresAt = Number(claims?.exp);
  const nowSeconds = Math.floor(Number(now) / 1000);
  if (
    claims?.v !== 1
    || requiredClaim(claims, 'aud') !== String(audience || '').trim()
    || !requiredClaim(claims, 'tenantId')
    || !requiredClaim(claims, 'actorUserId')
    || !requiredClaim(claims, 'scopeKey')
    || !requiredClaim(claims, 'runId')
    || !requiredClaim(claims, 'leaseOwner')
    || !Number.isInteger(Number(claims.leaseEpoch))
    || Number(claims.leaseEpoch) < 1
    || !requiredClaim(claims, 'jti')
    || !capabilityIds.length
    || !toolNames.length
    || !CONFIRMATION_INTENTS.has(confirmationIntent)
    || !confirmationTarget.ok
    || (confirmationTarget.draftId && confirmationIntent === 'none')
    || !Number.isInteger(issuedAt)
    || !Number.isInteger(expiresAt)
    || expiresAt <= issuedAt
    || expiresAt - issuedAt > MAX_TTL_SECONDS
  ) {
    return { ok: false, code: 'TOOL_TICKET_INVALID' };
  }
  if (issuedAt > nowSeconds + CLOCK_SKEW_SECONDS) {
    return { ok: false, code: 'TOOL_TICKET_NOT_YET_VALID' };
  }
  if (expiresAt <= nowSeconds) {
    return { ok: false, code: 'TOOL_TICKET_EXPIRED' };
  }
  return {
    ok: true,
    claims: {
      ...claims,
      leaseEpoch: Number(claims.leaseEpoch),
      capabilityIds,
      toolNames,
      confirmationIntent,
      ...(confirmationTarget.draftId
        ? {
          confirmationDraftId: confirmationTarget.draftId,
          confirmationRevision: confirmationTarget.revision,
        }
        : {}),
    },
  };
}

/**
 * Issue an opaque, expiring confirmation ticket for one exact draft
 * presentation. The ticket is verified and consumed by server-side code only.
 */
export function issueDraftConfirmationTicket({
  tenantId,
  actorUserId,
  scopeKey,
  draftId,
  revision,
  contentHash,
  ttlSeconds = DEFAULT_DRAFT_CONFIRMATION_TTL_SECONDS,
  secret,
  now = Date.now(),
  nonce = randomBytes(18).toString('base64url'),
}) {
  const tenant = String(tenantId || '').trim();
  const actor = String(actorUserId || '').trim();
  const scope = String(scopeKey || '').trim();
  const draft = String(draftId || '').trim();
  const revisionNumber = Number(revision);
  const hash = String(contentHash || '').trim().toLowerCase();
  const ttl = Number(ttlSeconds);
  if (
    !tenant
    || !actor
    || !scope
    || !draft
    || !Number.isInteger(revisionNumber)
    || revisionNumber < 0
    || !validContentHash(hash)
    || !Number.isInteger(ttl)
    || ttl < 1
    || ttl > MAX_DRAFT_CONFIRMATION_TTL_SECONDS
  ) {
    const error = new Error(
      'draft confirmation ticket requires tenant, actor, scope, draft, revision, content hash and a valid ttl',
    );
    error.code = 'DRAFT_CONFIRMATION_INPUT_INVALID';
    throw error;
  }

  const issuedAt = Math.floor(Number(now) / 1000);
  const claims = {
    v: 1,
    aud: DRAFT_CONFIRMATION_AUDIENCE,
    tenantId: tenant,
    actorUserId: actor,
    scopeKey: scope,
    draftId: draft,
    revision: revisionNumber,
    contentHash: hash,
    iat: issuedAt,
    exp: issuedAt + ttl,
    jti: String(nonce).trim(),
  };
  if (!claims.jti) {
    const error = new Error('draft confirmation ticket requires a nonce');
    error.code = 'DRAFT_CONFIRMATION_INPUT_INVALID';
    throw error;
  }
  const payload = payloadSegment(claims);
  const unsigned = `${DRAFT_CONFIRMATION_PREFIX}.${payload}`;
  return {
    token: `${unsigned}.${signatureFor(unsigned, ticketSecret(secret))}`,
    claims,
  };
}

export function verifyDraftConfirmationTicket(token, {
  tenantId,
  actorUserId,
  scopeKey,
  draftId,
  revision,
  contentHash,
  secret,
  now = Date.now(),
} = {}) {
  const value = String(token || '').trim();
  const parts = value.split('.');
  if (parts.length !== 3 || parts[0] !== DRAFT_CONFIRMATION_PREFIX) {
    return { ok: false, code: 'DRAFT_CONFIRMATION_INVALID' };
  }
  const unsigned = `${parts[0]}.${parts[1]}`;
  let key;
  try {
    key = ticketSecret(secret);
  } catch (error) {
    return { ok: false, code: error.code || 'TOOL_TICKET_SECRET_MISSING' };
  }
  if (!verifySignature(unsigned, parts[2], key)) {
    return { ok: false, code: 'DRAFT_CONFIRMATION_INVALID' };
  }

  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, code: 'DRAFT_CONFIRMATION_INVALID' };
  }
  const revisionNumber = Number(claims?.revision);
  const issuedAt = Number(claims?.iat);
  const expiresAt = Number(claims?.exp);
  const nowSeconds = Math.floor(Number(now) / 1000);
  if (
    claims?.v !== 1
    || requiredClaim(claims, 'aud') !== DRAFT_CONFIRMATION_AUDIENCE
    || !requiredClaim(claims, 'tenantId')
    || !requiredClaim(claims, 'actorUserId')
    || !requiredClaim(claims, 'scopeKey')
    || !requiredClaim(claims, 'draftId')
    || !requiredClaim(claims, 'jti')
    || !Number.isInteger(revisionNumber)
    || revisionNumber < 0
    || !validContentHash(claims?.contentHash)
    || !Number.isInteger(issuedAt)
    || !Number.isInteger(expiresAt)
    || expiresAt <= issuedAt
    || expiresAt - issuedAt > MAX_DRAFT_CONFIRMATION_TTL_SECONDS
  ) {
    return { ok: false, code: 'DRAFT_CONFIRMATION_INVALID' };
  }
  if (issuedAt > nowSeconds + CLOCK_SKEW_SECONDS) {
    return { ok: false, code: 'DRAFT_CONFIRMATION_NOT_YET_VALID' };
  }
  if (expiresAt <= nowSeconds) {
    return { ok: false, code: 'DRAFT_CONFIRMATION_EXPIRED' };
  }

  const expected = {
    tenantId: String(tenantId || '').trim(),
    actorUserId: String(actorUserId || '').trim(),
    scopeKey: String(scopeKey || '').trim(),
    draftId: String(draftId || '').trim(),
    revision: Number(revision),
    contentHash: String(contentHash || '').trim().toLowerCase(),
  };
  for (const field of ['tenantId', 'actorUserId', 'scopeKey', 'draftId']) {
    if (expected[field] && expected[field] !== requiredClaim(claims, field)) {
      return { ok: false, code: 'DRAFT_CONFIRMATION_BINDING_MISMATCH' };
    }
  }
  if (
    (Number.isInteger(expected.revision) && expected.revision !== revisionNumber)
    || (expected.contentHash && expected.contentHash !== String(claims.contentHash).toLowerCase())
  ) {
    return { ok: false, code: 'DRAFT_CONFIRMATION_BINDING_MISMATCH' };
  }

  return {
    ok: true,
    claims: {
      ...claims,
      revision: revisionNumber,
      contentHash: String(claims.contentHash).toLowerCase(),
    },
  };
}

export const TOOL_TICKET_DEFAULTS = Object.freeze({
  audience: DEFAULT_AUDIENCE,
  ttlSeconds: DEFAULT_TTL_SECONDS,
  maxTtlSeconds: MAX_TTL_SECONDS,
});

export const DRAFT_CONFIRMATION_TICKET_DEFAULTS = Object.freeze({
  audience: DRAFT_CONFIRMATION_AUDIENCE,
  ttlSeconds: DEFAULT_DRAFT_CONFIRMATION_TTL_SECONDS,
  maxTtlSeconds: MAX_DRAFT_CONFIRMATION_TTL_SECONDS,
});
