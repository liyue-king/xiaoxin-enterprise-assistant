// 一次性确认 token：绑定 user/capability/参数摘要/有效期；模型不能自行 confirmed=true。
import crypto from 'node:crypto';

const STORE = new Map();
const TTL_MS = 15 * 60 * 1000;

function hashPayload(v) {
  return crypto.createHash('sha256').update(JSON.stringify(v ?? {})).digest('hex');
}
function cleanExpired() {
  const now = Date.now();
  for (const [k, v] of STORE) if (v.expiresAt <= now) STORE.delete(k);
}

export function issueConfirmation(user, capabilityId, params = {}, ttlMs = TTL_MS) {
  if (!user || !user.userid) throw Object.assign(new Error('MISSING_USER'), { code: 'MISSING_USER' });
  cleanExpired();
  const token = 'cfm-' + crypto.randomUUID();
  STORE.set(token, {
    token, userid: user.userid, capabilityId, payloadHash: hashPayload(params),
    expiresAt: Date.now() + ttlMs, used: false,
  });
  return { token, expiresAt: new Date(Date.now() + ttlMs).toISOString(), capabilityId };
}

export function consumeConfirmation(token, user, capabilityId, params = {}) {
  cleanExpired();
  const rec = STORE.get(token);
  if (!rec) return { ok: false, code: 'CONFIRMATION_NOT_FOUND' };
  if (rec.used) return { ok: false, code: 'CONFIRMATION_USED' };
  if (rec.expiresAt <= Date.now()) { STORE.delete(token); return { ok: false, code: 'CONFIRMATION_EXPIRED' }; }
  if (rec.userid !== user?.userid) return { ok: false, code: 'CONFIRMATION_WRONG_USER' };
  if (rec.capabilityId !== capabilityId) return { ok: false, code: 'CONFIRMATION_WRONG_CAPABILITY' };
  if (rec.payloadHash !== hashPayload(params)) return { ok: false, code: 'CONFIRMATION_PAYLOAD_MISMATCH' };
  rec.used = true;
  return { ok: true, capabilityId, userid: rec.userid };
}

export function __resetConfirmationsForTest() { STORE.clear(); }
