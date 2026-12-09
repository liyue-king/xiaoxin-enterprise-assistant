/**
 * Bot 私聊 → 工作台的一次性登录票据。
 *
 * 企业微信已经把消息发送人的 userid 交给 Bot。这里为该 userid 签发短时、
 * 单次使用的 HMAC 票据，网页兑换成功后才会创建正式 sid 会话。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { resolveUser } from '../authz.js';
import { getDb } from '../conv/db.js';
import { createSession } from './session.js';

const SECRET = process.env.SESSION_SECRET
  || process.env.WORKBENCH_SESSION_SECRET
  || 'xin yi dev session secret - change in prod';
const TICKET_TTL_MS = Math.max(30_000, Number(process.env.BOT_HANDOFF_TTL_MS || 120_000));

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

function signature(ticketId, expiresAt) {
  return createHmac('sha256', SECRET)
    .update(`bot-handoff:${ticketId}:${expiresAt}`)
    .digest('base64url');
}

function safeReturnTo(value) {
  const path = String(value || '/').trim();
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return '/';
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return '/';
  return path.slice(0, 1000);
}

function db() {
  const database = getDb();
  database.exec(`CREATE TABLE IF NOT EXISTS bot_login_handoffs (
    id TEXT PRIMARY KEY,
    actor_user_id TEXT NOT NULL,
    return_to TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_bot_login_handoffs_expiry
    ON bot_login_handoffs(expires_at);`);
  return database;
}

export function issueBotHandoff(userid, returnTo = '/', { ttlMs = TICKET_TTL_MS } = {}) {
  const actorUserid = String(userid || '').trim();
  if (!actorUserid) return null;
  try {
    resolveUser(actorUserid);
  } catch {
    return null;
  }

  const now = Date.now();
  const expiresAt = now + Math.max(30_000, Math.min(Number(ttlMs) || TICKET_TTL_MS, 10 * 60_000));
  const id = b64url(randomBytes(24));
  const database = db();
  database.prepare(
    'DELETE FROM bot_login_handoffs WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)',
  ).run(new Date(now - 60_000).toISOString(), new Date(now - 24 * 60 * 60_000).toISOString());
  database.prepare(`
    INSERT INTO bot_login_handoffs
      (id,actor_user_id,return_to,expires_at,used_at,created_at)
    VALUES(?,?,?,?,NULL,?)
  `).run(
    id,
    actorUserid,
    safeReturnTo(returnTo),
    new Date(expiresAt).toISOString(),
    new Date(now).toISOString(),
  );
  return `${id}.${expiresAt}.${signature(id, expiresAt)}`;
}

export function consumeBotHandoff(ticket) {
  const raw = String(ticket || '').trim();
  const match = /^([A-Za-z0-9_-]{16,128})\.(\d{13})\.([A-Za-z0-9_-]{40,64})$/.exec(raw);
  if (!match) return { ok: false, code: 'HANDOFF_INVALID' };
  const [, id, expiresText, providedSignature] = match;
  const expiresAt = Number(expiresText);
  const expectedSignature = signature(id, expiresAt);
  const actualBuffer = Buffer.from(providedSignature);
  const expectedBuffer = Buffer.from(expectedSignature);
  if (actualBuffer.length !== expectedBuffer.length
    || !timingSafeEqual(actualBuffer, expectedBuffer)) {
    return { ok: false, code: 'HANDOFF_INVALID' };
  }

  const database = db();
  const now = new Date();
  database.exec('BEGIN IMMEDIATE');
  try {
    const row = database.prepare('SELECT * FROM bot_login_handoffs WHERE id=?').get(id);
    if (!row) {
      database.exec('ROLLBACK');
      return { ok: false, code: 'HANDOFF_INVALID' };
    }
    if (row.used_at) {
      database.exec('ROLLBACK');
      return { ok: false, code: 'HANDOFF_USED' };
    }
    if (Date.parse(row.expires_at) <= now.getTime()) {
      database.exec('ROLLBACK');
      return { ok: false, code: 'HANDOFF_EXPIRED' };
    }
    const claimed = database.prepare(`
      UPDATE bot_login_handoffs
         SET used_at=?
       WHERE id=? AND used_at IS NULL AND expires_at>?
    `).run(now.toISOString(), id, now.toISOString());
    if (Number(claimed.changes || 0) !== 1) {
      database.exec('ROLLBACK');
      return { ok: false, code: 'HANDOFF_USED' };
    }
    database.exec('COMMIT');

    const session = createSession(row.actor_user_id);
    if (!session) return { ok: false, code: 'ACCOUNT_NOT_ENABLED' };
    return {
      ok: true,
      token: session.token,
      userid: session.payload.uid,
      name: session.name,
      role: session.role,
      returnTo: safeReturnTo(row.return_to),
    };
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch { /* rollback may already have completed */ }
    throw error;
  }
}

export function botHandoffPath(userid, returnTo = '/') {
  const ticket = issueBotHandoff(userid, returnTo);
  if (!ticket) return null;
  const params = new URLSearchParams({ ticket });
  return `/api/login/bot-handoff?${params.toString()}`;
}
