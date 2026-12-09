// 企业邮箱 + 密码登录（不依赖 OAuth）。密码 scrypt 加盐哈希，与身份库共用一个连接。
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { identityDb } from './store.js';
import { resolveUserByEmail } from '../authz.js';

export function edb() {
  const db = identityDb();
  ensure(db);
  return db;
}
function ensure(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS email_credentials (
    email TEXT PRIMARY KEY, userid TEXT NOT NULL, name TEXT,
    salt TEXT NOT NULL, hash TEXT NOT NULL, created_at TEXT NOT NULL);`);
}
function hashPw(pw, salt) { return scryptSync(String(pw), String(salt), 64).toString('hex'); }

function canonicalIdentityForEmail(email) {
  try {
    return resolveUserByEmail(email);
  } catch {
    return null;
  }
}

export function upsertCredential({ email, userid, name, password }) {
  const db = edb();
  const em = String(email || '').trim().toLowerCase();
  const uid = String(userid || '').trim();
  if (!em || !uid || !password) { const e = new Error('MISSING'); e.code = 'MISSING'; throw e; }
  const canonical = canonicalIdentityForEmail(em);
  if (!canonical) {
    const e = new Error('邮箱未绑定已认证人员');
    e.code = 'IDENTITY_NOT_REGISTERED';
    throw e;
  }
  if (uid !== canonical.userid || String(name || '').trim() !== canonical.name) {
    const e = new Error('邮箱必须绑定到该人员的真实企业微信身份');
    e.code = 'IDENTITY_MISMATCH';
    e.canonicalUserid = canonical.userid;
    throw e;
  }
  const salt = randomBytes(16).toString('hex');
  const h = hashPw(password, salt);
  const now = new Date().toISOString();
  const result = db.prepare(`
    INSERT INTO email_credentials(email,userid,name,salt,hash,created_at)
    VALUES(?,?,?,?,?,?)
    ON CONFLICT(email) DO UPDATE SET
      name=excluded.name,
      salt=excluded.salt,
      hash=excluded.hash
    WHERE email_credentials.userid=excluded.userid
  `).run(em, uid, name || '', salt, h, now);
  if (Number(result.changes || 0) < 1) {
    const owner = db.prepare('SELECT userid FROM email_credentials WHERE email=?').get(em);
    const e = new Error('邮箱已绑定其他账号');
    e.code = 'EMAIL_TAKEN';
    e.userid = owner?.userid || '';
    throw e;
  }
  return { ok: true, email: em, userid: uid };
}

export function verifyEmailPassword(email, password) {
  const db = edb();
  const em = String(email || '').trim().toLowerCase();
  const r = db.prepare('SELECT * FROM email_credentials WHERE email=?').get(em);
  if (!r) return { ok: false, code: 'NO_USER' };
  const h = hashPw(password, r.salt);
  const a = Buffer.from(h, 'hex'), b = Buffer.from(r.hash, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, code: 'BAD_PASSWORD' };
  const canonical = canonicalIdentityForEmail(em);
  if (!canonical) return { ok: false, code: 'EMAIL_NOT_REGISTERED' };
  if (r.userid !== canonical.userid || r.name !== canonical.name) {
    try {
      repairCredentialIdentity(em, { userid: canonical.userid, name: canonical.name });
    } catch {
      // 密码已经核验；本轮仍返回规范化身份，关联修复失败留给登录路由记录。
    }
  }
  return {
    ok: true,
    userid: canonical.userid,
    name: canonical.name,
    repaired: r.userid !== canonical.userid || r.name !== canonical.name,
  };
}

/** 按稳定账号查找邮箱密码登录凭据；改密不能把 actor userid 当邮箱。 */
export function findCredentialEmailByUserid(userid) {
  const uid = String(userid || '').trim();
  if (!uid) return null;
  const row = identityDb().prepare(
    'SELECT email,userid,name FROM email_credentials WHERE userid=? ORDER BY created_at ASC LIMIT 1',
  ).get(uid);
  return row || null;
}

/**
 * 修复历史邮箱关联。密码与姓名由已核验的账号域决定，这条记录只用于审计和兼容旧数据。
 * 返回落库后的关联，不修改密码。
 */
export function repairCredentialIdentity(email, { userid, name }) {
  const db = edb();
  const em = String(email || '').trim().toLowerCase();
  const uid = String(userid || '').trim();
  if (!em || !uid) throw new Error('MISSING_IDENTITY');
  const canonical = canonicalIdentityForEmail(em);
  if (!canonical || canonical.userid !== uid || canonical.name !== String(name || '').trim()) {
    const e = new Error('身份关联与已认证人员不一致');
    e.code = 'IDENTITY_MISMATCH';
    throw e;
  }
  const r = db.prepare('UPDATE email_credentials SET userid=?, name=? WHERE email=?').run(uid, String(name || ''), em);
  if (Number(r.changes || 0) < 1) return { ok: false, code: 'NOT_FOUND' };
  return { ok: true, email: em, userid: uid, name: String(name || '') };
}
