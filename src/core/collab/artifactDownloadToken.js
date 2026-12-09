import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const TOKEN_PREFIX = 'ad1';
const AUDIENCE = 'artifact-download';
const DEFAULT_TTL_SECONDS = 90;
const MAX_TTL_SECONDS = 120;
const MIN_SECRET_BYTES = 32;
const CLOCK_SKEW_SECONDS = 15;

function downloadSecret(value) {
  const secret = String(
    value
    || process.env.BUDDY_ARTIFACT_DOWNLOAD_SECRET
    || process.env.BUDDY_TOOL_TICKET_SECRET
    || '',
  );
  if (Buffer.byteLength(secret, 'utf8') < MIN_SECRET_BYTES) {
    const error = new Error('artifact download secret must contain at least 32 bytes');
    error.code = 'ARTIFACT_DOWNLOAD_SECRET_MISSING';
    throw error;
  }
  return secret;
}

function signatureFor(unsigned, secret) {
  return createHmac('sha256', secret)
    .update(unsigned)
    .digest('base64url');
}

function validSignature(unsigned, signature, secret) {
  const expected = Buffer.from(signatureFor(unsigned, secret), 'base64url');
  let actual;
  try {
    actual = Buffer.from(String(signature || ''), 'base64url');
  } catch {
    return false;
  }
  return actual.length === expected.length
    && timingSafeEqual(actual, expected);
}

export function issueArtifactDownloadToken({
  artifactId,
  actorUserId,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  secret,
  now = Date.now(),
  nonce = randomBytes(18).toString('base64url'),
} = {}) {
  const artifact = String(artifactId || '').trim();
  const actor = String(actorUserId || '').trim();
  const ttl = Number(ttlSeconds);
  if (!artifact || !actor) {
    const error = new Error('artifact and actor are required');
    error.code = 'ARTIFACT_DOWNLOAD_INPUT_INVALID';
    throw error;
  }
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TTL_SECONDS) {
    const error = new Error(`artifact download ttl must be between 1 and ${MAX_TTL_SECONDS} seconds`);
    error.code = 'ARTIFACT_DOWNLOAD_TTL_INVALID';
    throw error;
  }

  const issuedAt = Math.floor(Number(now) / 1000);
  const expiresAt = issuedAt + ttl;
  const claims = {
    v: 1,
    aud: AUDIENCE,
    artifactId: artifact,
    actorUserId: actor,
    iat: issuedAt,
    exp: expiresAt,
    jti: String(nonce),
  };
  const unsigned = `${TOKEN_PREFIX}.${Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')}`;
  return {
    token: `${unsigned}.${signatureFor(unsigned, downloadSecret(secret))}`,
    expiresAt: new Date(expiresAt * 1000).toISOString(),
    expiresInSeconds: ttl,
  };
}

export function verifyArtifactDownloadToken(token, {
  artifactId,
  actorUserId,
  secret,
  now = Date.now(),
} = {}) {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) {
    return { ok: false, code: 'ARTIFACT_DOWNLOAD_TOKEN_INVALID' };
  }

  let key;
  try {
    key = downloadSecret(secret);
  } catch (error) {
    return { ok: false, code: error.code || 'ARTIFACT_DOWNLOAD_SECRET_MISSING' };
  }
  const unsigned = `${parts[0]}.${parts[1]}`;
  if (!validSignature(unsigned, parts[2], key)) {
    return { ok: false, code: 'ARTIFACT_DOWNLOAD_TOKEN_INVALID' };
  }

  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, code: 'ARTIFACT_DOWNLOAD_TOKEN_INVALID' };
  }
  const issuedAt = Number(claims?.iat);
  const expiresAt = Number(claims?.exp);
  const nowSeconds = Math.floor(Number(now) / 1000);
  if (
    claims?.v !== 1
    || claims?.aud !== AUDIENCE
    || String(claims?.artifactId || '') !== String(artifactId || '')
    || String(claims?.actorUserId || '') !== String(actorUserId || '')
    || !String(claims?.jti || '').trim()
    || !Number.isInteger(issuedAt)
    || !Number.isInteger(expiresAt)
    || expiresAt <= issuedAt
    || expiresAt - issuedAt > MAX_TTL_SECONDS
  ) {
    return { ok: false, code: 'ARTIFACT_DOWNLOAD_TOKEN_INVALID' };
  }
  if (issuedAt > nowSeconds + CLOCK_SKEW_SECONDS) {
    return { ok: false, code: 'ARTIFACT_DOWNLOAD_TOKEN_NOT_YET_VALID' };
  }
  if (expiresAt <= nowSeconds) {
    return { ok: false, code: 'ARTIFACT_DOWNLOAD_TOKEN_EXPIRED' };
  }
  return { ok: true, claims };
}

export const ARTIFACT_DOWNLOAD_TOKEN_DEFAULTS = Object.freeze({
  ttlSeconds: DEFAULT_TTL_SECONDS,
  maxTtlSeconds: MAX_TTL_SECONDS,
});
