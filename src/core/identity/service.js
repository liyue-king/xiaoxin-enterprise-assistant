// 身份/注册/审批/停用/绑定 domain 服务。真实 OAuth 适配器与测试 provider 分离；生产禁用测试 provider。
import { randomUUID, randomBytes } from 'node:crypto';
import { identityDb } from './store.js';
import {
  canonicalEmail,
  canonicalPersonName,
  STATIC_PEOPLE,
  staticPersonByEmail,
  staticPersonByName,
  staticWecomIdentityByName,
} from './catalog.js';

const now = () => new Date().toISOString();
const ROLE_LEVEL = { sales: 1, commerce: 2, solution: 2, rd: 2, finance: 3, partner: 5, admin: 10 };

/** 本租户的真实企微 userid 形态。测试夹具也使用该前缀，生产不再接受任意字符串。 */
export function isWecomUserid(userid) {
  return /^wo-[A-Za-z0-9_-]+$/.test(String(userid || '').trim());
}

function canonicalBindingInput({ userid, name = '', email = '' }, { requireEmail = false } = {}) {
  const uid = String(userid || '').trim();
  const nm = canonicalPersonName(name);
  const em = canonicalEmail(email);
  if (!isWecomUserid(uid)) {
    return { ok: false, code: 'BAD_UID', message: '绑定必须使用真实企业微信 userid' };
  }
  if (requireEmail && !em) return { ok: false, code: 'MISSING' };
  const emailPerson = em ? staticPersonByEmail(em) : null;
  if (em && !emailPerson) return { ok: false, code: 'EMAIL_NOT_REGISTERED' };
  const finalName = nm || emailPerson?.name || '';
  const namedPerson = finalName ? staticPersonByName(finalName) : null;
  if (finalName && !namedPerson) return { ok: false, code: 'NO_PERSON' };
  if (emailPerson && finalName !== emailPerson.name) {
    return {
      ok: false,
      code: 'EMAIL_NAME_MISMATCH',
      message: `邮箱属于「${emailPerson.name}」，与申请姓名「${finalName || nm}」不一致`,
    };
  }
  return { ok: true, uid, name: finalName, email: em, person: namedPerson || emailPerson || null };
}

function bindingConflict(db, { uid, name: nm, email: em }, { includePending = false } = {}) {
  const staticIdentity = staticWecomIdentityByName(nm);
  if (staticIdentity && staticIdentity.userid !== uid) {
    return {
      ok: false,
      code: 'IDENTITY_ALREADY_BOUND',
      userid: staticIdentity.userid,
      message: `「${nm}」已有经过确认的企业微信身份，不能再用另一个账号绑定。`,
    };
  }

  const boundByName = db
    .prepare('SELECT userid,name,email FROM wecom_user_map WHERE userid<>?')
    .all(uid)
    .find((row) => canonicalPersonName(row.name) === nm);
  if (boundByName) {
    return {
      ok: false,
      code: 'IDENTITY_ALREADY_BOUND',
      userid: boundByName.userid,
      message: `「${nm}」已有经过确认的企业微信身份，不能再用另一个账号绑定。`,
    };
  }

  if (em) {
    const byEmail = db.prepare(
      'SELECT userid,name,email FROM wecom_user_map WHERE lower(email)=lower(?) AND userid<>?',
    ).get(em, uid);
    if (byEmail) {
      return {
        ok: false,
        code: 'EMAIL_TAKEN',
        message: `邮箱已绑定到其他企微账号：${byEmail.userid}`,
      };
    }
  }

  if (includePending) {
    const pendingByName = db.prepare(
      "SELECT id,userid,name,email FROM wecom_bind_requests WHERE status='PENDING' AND userid<>?",
    ).all(uid).find((row) => canonicalPersonName(row.name) === nm);
    if (pendingByName) {
      return {
        ok: false,
        code: 'IDENTITY_ALREADY_PENDING',
        requestId: pendingByName.id,
        userid: pendingByName.userid,
        message: `「${nm}」已有待审批的企业微信绑定申请。`,
      };
    }
  }
  return { ok: true };
}

/** 身份适配器：verified identity。测试 provider 仅在 IDENTITY_TEST_PROVIDER=1 时可用；生产走真实 OAuth（外部待接）。 */
export function verifyIdentity(provider, externalId, name) {
  if (!externalId) return { ok: false, code: 'NO_EXTERNAL_ID' };
  if (provider === 'test') {
    if (process.env.IDENTITY_TEST_PROVIDER !== '1') return { ok: false, code: 'TEST_PROVIDER_DISABLED' };
    return { ok: true, identity: { provider: 'test', externalId: String(externalId), name: name || externalId, verified: true } };
  }
  return { ok: false, code: 'PROVIDER_NOT_CONFIGURED' };
}

/** 提交注册申请：已存在用户→ALREADY_USER；已有同名身份 PENDING→返回同一条(不重复)。 */
export function submitRegistration(identity, { requestedRole = 'sales' } = {}) {
  const db = identityDb();
  const existUser = db.prepare('SELECT u.id,u.status FROM user_identities i JOIN app_users u ON u.id=i.app_user_id WHERE i.provider=? AND i.external_id=?').get(identity.provider, identity.externalId);
  if (existUser) return { ok: false, code: 'ALREADY_USER', appUserId: existUser.id };
  const pend = db.prepare("SELECT id FROM registration_requests WHERE provider=? AND external_id=? AND status='PENDING'").get(identity.provider, identity.externalId);
  if (pend) return { ok: true, requestId: pend.id, deduped: true };
  const id = randomUUID();
  db.prepare('INSERT INTO registration_requests(id,provider,external_id,name,requested_role,status,created_at) VALUES(?,?,?,?,?,?,?)').run(id, identity.provider, identity.externalId, identity.name || '', requestedRole, 'PENDING', now());
  return { ok: true, requestId: id, deduped: false };
}

export function listRequests(status = 'PENDING') {
  return identityDb().prepare('SELECT * FROM registration_requests WHERE status=? ORDER BY created_at DESC').all(status);
}

/** 审批：批准需角色不超过审批人；首个用户不能自动成管理员（降级 sales）。 */
export function decideRequest(requestId, { approve, role, actorRole = 'admin', actorId = 'admin', note } = {}) {
  const db = identityDb();
  const req = db.prepare('SELECT * FROM registration_requests WHERE id=?').get(requestId);
  if (!req) return { ok: false, code: 'NOT_FOUND' };
  if (req.status !== 'PENDING') return { ok: false, code: 'ALREADY_DECIDED', status: req.status };
  if (!approve) {
    db.prepare("UPDATE registration_requests SET status='REJECTED',decided_by=?,note=?,decided_at=? WHERE id=?").run(actorId, note || '', now(), requestId);
    return { ok: true, status: 'REJECTED' };
  }
  let finalRole = role || 'sales';
  if ((ROLE_LEVEL[finalRole] || 0) > (ROLE_LEVEL[actorRole] || 0)) return { ok: false, code: 'ROLE_EXCEEDS_APPROVER' };
  const userCount = db.prepare('SELECT COUNT(*) c FROM app_users').get().c;
  if (userCount === 0 && finalRole === 'admin') finalRole = 'sales'; // 首注册者不得自动管理员
  const appUserId = randomUUID();
  const userid = req.external_id;
  db.prepare('INSERT INTO app_users(id,userid,name,role,status,auth_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(appUserId, userid, req.name || userid, finalRole, 'ACTIVE', 1, now(), now());
  db.prepare('INSERT INTO user_identities(id,provider,external_id,app_user_id,verified,created_at) VALUES(?,?,?,?,?,?)').run(randomUUID(), req.provider, req.external_id, appUserId, 1, now());
  db.prepare("UPDATE registration_requests SET status='APPROVED',decided_role=?,decided_by=?,decided_at=? WHERE id=?").run(finalRole, actorId, now(), requestId);
  return { ok: true, status: 'APPROVED', appUserId, role: finalRole };
}

/** 会话用户：仅 ACTIVE 返回；停用(禁用)立即失效。 */
export function getSessionUser(appUserId) {
  const u = identityDb().prepare('SELECT * FROM app_users WHERE id=?').get(appUserId);
  if (!u || u.status !== 'ACTIVE') return null;
  return { id: u.id, userid: u.userid, name: u.name, role: u.role, authVersion: u.auth_version };
}

/** 管理员查看已登记用户（不返回身份外部凭据）。 */
export function listAppUsers() {
  const rows = identityDb().prepare(
    'SELECT id,userid,name,role,status,created_at,updated_at FROM app_users ORDER BY created_at ASC',
  ).all();
  return { ok: true, items: rows };
}

/**
 * 管理员给现有用户授权/变更角色。
 * 只允许 admin 操作；不能授予高于自己的角色；成功会递增 auth_version，
 * 让旧会话在下次请求时失效。
 */
export function setUserRole(actor, targetUserid, role) {
  if (!actor || String(actor.roleCode || actor.role || '') !== 'admin') {
    return { ok: false, code: 'FORBIDDEN', message: '只有管理员可以变更用户角色' };
  }
  const uid = String(targetUserid || '').trim();
  const nextRole = String(role || '').trim();
  if (!uid) return { ok: false, code: 'MISSING_USERID', message: '缺少用户 userid' };
  if (!Object.hasOwn(ROLE_LEVEL, nextRole)) {
    return { ok: false, code: 'INVALID_ROLE', message: '不支持的角色' };
  }
  if ((ROLE_LEVEL[nextRole] || 0) > (ROLE_LEVEL[actor.roleCode || actor.role] || 0)) {
    return { ok: false, code: 'ROLE_EXCEEDS_ACTOR', message: '不能授予高于自己的角色' };
  }
  const db = identityDb();
  let target = db.prepare('SELECT * FROM app_users WHERE userid=?').get(uid);
  if (!target) {
    const person = STATIC_PEOPLE.find((item) => String(item.userid || '') === uid);
    if (!person) return { ok: false, code: 'NOT_FOUND', message: '用户不存在' };
    const appUserId = randomUUID();
    db.prepare('INSERT INTO app_users(id,userid,name,role,status,auth_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(appUserId, uid, person.name || uid, person.role || 'sales', 'ACTIVE', 1, now(), now());
    target = db.prepare('SELECT * FROM app_users WHERE id=?').get(appUserId);
  }
  if (!target) return { ok: false, code: 'NOT_FOUND', message: '用户不存在' };
  if (target.status !== 'ACTIVE') return { ok: false, code: 'INACTIVE', message: '用户已停用' };
  if (String(target.userid) === String(actor.userid) && nextRole !== 'admin') {
    return { ok: false, code: 'SELF_DEMOTION', message: '不能撤销自己的管理员角色' };
  }
  db.prepare('UPDATE app_users SET role=?, auth_version=auth_version+1, updated_at=? WHERE id=?')
    .run(nextRole, now(), target.id);
  return { ok: true, userid: target.userid, name: target.name, role: nextRole };
}

/** 迁移静态 USERS 候选到身份表：保留 userid，provider='static'，不按姓名合并；幂等。 */
export function migrateStaticUsers(users) {
  const db = identityDb();
  const out = { created: 0, existing: 0, identities: 0 };
  for (const u of (users || [])) {
    const uid = u && (u.userid || u.id);
    if (!uid) continue;
    const ex = db.prepare('SELECT id FROM app_users WHERE userid=?').get(String(uid));
    let appUserId;
    if (ex) { appUserId = ex.id; out.existing++; }
    else {
      appUserId = randomUUID();
      db.prepare('INSERT INTO app_users(id,userid,name,role,status,auth_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(appUserId, String(uid), u.name || String(uid), u.role || 'sales', 'ACTIVE', 1, now(), now());
      out.created++;
    }
    const idn = db.prepare("SELECT id FROM user_identities WHERE provider='static' AND external_id=?").get(String(uid));
    if (!idn) { db.prepare('INSERT INTO user_identities(id,provider,external_id,app_user_id,verified,created_at) VALUES(?,?,?,?,?,?)').run(randomUUID(), 'static', String(uid), appUserId, 1, now()); out.identities++; }
  }
  return out;
}

export function disableUser(appUserId, { actorId = 'admin' } = {}) {  const db = identityDb();
  const u = db.prepare('SELECT * FROM app_users WHERE id=?').get(appUserId);
  if (!u) return { ok: false, code: 'NOT_FOUND' };
  db.prepare("UPDATE app_users SET status='DISABLED',auth_version=auth_version+1,updated_at=? WHERE id=?").run(now(), appUserId);
  return { ok: true, status: 'DISABLED' };
}

/** 机器人绑定一次性 challenge。 */export function createBindChallenge(appUserId, ttlMs = 300000) {
  const db = identityDb();
  const code = randomBytes(4).toString('hex').toUpperCase();
  db.prepare('INSERT INTO bot_bind_challenges(id,app_user_id,code,status,expires_at,created_at) VALUES(?,?,?,?,?,?)').run(randomUUID(), appUserId, code, 'PENDING', Date.now() + ttlMs, now());
  return { ok: true, code, expiresAt: Date.now() + ttlMs };
}
export function consumeBindChallenge(code) {
  const db = identityDb();
  const c = db.prepare("SELECT * FROM bot_bind_challenges WHERE code=? AND status='PENDING'").get(code);
  if (!c) return { ok: false, code: 'INVALID' };
  if (Date.now() > c.expires_at) { db.prepare("UPDATE bot_bind_challenges SET status='EXPIRED' WHERE id=?").run(c.id); return { ok: false, code: 'EXPIRED' }; }
  db.prepare("UPDATE bot_bind_challenges SET status='USED' WHERE id=?").run(c.id);
  return { ok: true, appUserId: c.app_user_id };
}

// ---- 企微 userid ↔ 邮箱 绑定（同一个人：bot 消息与网页登录） ----
export function getWecomBinding(userid) {
  const uid = String(userid || '').trim();
  if (!uid) return null;
  return identityDb().prepare('SELECT userid,email,name,approved_at FROM wecom_user_map WHERE userid=?').get(uid) || null;
}

export function listWecomBindings() {
  return identityDb().prepare('SELECT userid,email,name,approved_at FROM wecom_user_map ORDER BY approved_at ASC').all();
}

export function lookupWecomEmail(userid) {
  return getWecomBinding(userid)?.email || null;
}

function persistWecomBinding(db, { userid, name = '', email = '' }) {
  const input = canonicalBindingInput({ userid, name, email });
  if (!input.ok) return input;
  const { uid, name: nm, email: em } = input;
  const current = db.prepare('SELECT userid,name,email FROM wecom_user_map WHERE userid=?').get(uid);
  if (current && current.name && nm && current.name !== nm) {
    return { ok: false, code: 'UID_TAKEN', message: `企业微信账号已绑定为「${current.name}」` };
  }
  const conflict = bindingConflict(db, input);
  if (!conflict.ok) return conflict;
  const approvedAt = now();
  db.prepare(`
    INSERT INTO wecom_user_map(userid,email,name,approved_at) VALUES(?,?,?,?)
    ON CONFLICT(userid) DO UPDATE SET email=excluded.email,name=excluded.name,approved_at=excluded.approved_at
  `).run(uid, em, nm, approvedAt);
  return { ok: true, binding: { userid: uid, email: em, name: nm, approved_at: approvedAt } };
}

/** Bot/网页同步的身份绑定。事务内查冲突并落库；失败绝不返回成功。 */
export function saveWecomBinding({ userid, name = '', email = '' } = {}) {
  const uid = String(userid || '').trim();
  if (!uid) return { ok: false, code: 'MISSING_USERID', message: '缺少企业微信 userid' };
  if (!isWecomUserid(uid)) {
    return { ok: false, code: 'BAD_UID', message: '绑定必须使用真实企业微信 userid' };
  }
  const db = identityDb();
  try {
    db.exec('BEGIN IMMEDIATE');
    const r = persistWecomBinding(db, { userid: uid, name, email });
    if (!r.ok) { db.exec('ROLLBACK'); return r; }
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    return { ok: false, code: 'PERSIST_FAILED', message: '身份绑定保存失败：' + e.message };
  }
}

export function deleteWecomBinding(userid) {
  const uid = String(userid || '').trim();
  if (!uid) return false;
  return Number(identityDb().prepare('DELETE FROM wecom_user_map WHERE userid=?').run(uid).changes || 0) > 0;
}

export function submitWecomBind({ userid, name = '', email = '' } = {}) {
  const db = identityDb();
  try {
    db.exec('BEGIN IMMEDIATE');
    const input = canonicalBindingInput({ userid, name, email }, { requireEmail: true });
    if (!input.ok) { db.exec('ROLLBACK'); return input; }
    const { uid, name: nm, email: em } = input;
    const bound = db.prepare('SELECT email FROM wecom_user_map WHERE userid=?').get(uid);
    if (bound) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'ALREADY_BOUND', email: bound.email };
    }
    const conflict = bindingConflict(db, input, { includePending: true });
    if (!conflict.ok) { db.exec('ROLLBACK'); return conflict; }
    const pend = db.prepare("SELECT id FROM wecom_bind_requests WHERE userid=? AND status='PENDING'").get(uid);
    let id = pend?.id;
    if (pend) {
      db.prepare('UPDATE wecom_bind_requests SET name=?, email=? WHERE id=?').run(nm, em, id);
    } else {
      id = randomUUID();
      db.prepare(
        'INSERT INTO wecom_bind_requests(id,userid,name,email,status,created_at) VALUES(?,?,?,?,?,?)',
      ).run(id, uid, nm, em, 'PENDING', now());
    }
    db.exec('COMMIT');
    return { ok: true, requestId: id, deduped: Boolean(pend) };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    return { ok: false, code: 'PERSIST_FAILED', message: '绑定申请保存失败：' + e.message };
  }
}
export function listWecomBindRequests(status = 'PENDING') {
  return identityDb().prepare('SELECT * FROM wecom_bind_requests WHERE status=? ORDER BY created_at DESC').all(status);
}
export function approveWecomBind(id, { actorId = 'admin' } = {}) {
  const db = identityDb();
  try {
    db.exec('BEGIN IMMEDIATE');
    const r = db.prepare('SELECT * FROM wecom_bind_requests WHERE id=?').get(id);
    if (!r) { db.exec('ROLLBACK'); return { ok: false, code: 'NOT_FOUND' }; }
    if (r.status !== 'PENDING') { db.exec('ROLLBACK'); return { ok: false, code: 'ALREADY_DECIDED', status: r.status }; }
    const saved = persistWecomBinding(db, { userid: r.userid, email: r.email, name: r.name || '' });
    if (!saved.ok) { db.exec('ROLLBACK'); return saved; }
    db.prepare("UPDATE wecom_bind_requests SET status='APPROVED', decided_at=?, decided_by=? WHERE id=?").run(now(), actorId, id);
    db.exec('COMMIT');
    return { ok: true, status: 'APPROVED', userid: r.userid, email: r.email };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    return { ok: false, code: 'PERSIST_FAILED', message: '绑定审批保存失败：' + e.message };
  }
}
export function rejectWecomBind(id, { actorId = 'admin' } = {}) {
  const db = identityDb();
  const r = db.prepare('SELECT * FROM wecom_bind_requests WHERE id=?').get(id);
  if (!r) return { ok: false, code: 'NOT_FOUND' };
  if (r.status !== 'PENDING') return { ok: false, code: 'ALREADY_DECIDED', status: r.status };
  db.prepare("UPDATE wecom_bind_requests SET status='REJECTED', decided_at=?, decided_by=? WHERE id=?").run(now(), actorId, id);
  return { ok: true, status: 'REJECTED' };
}

/** 管理 API 与 Bot CAP-100 共用的审批入口。 */
export function decideWecomBind(id, { approve = true, actorId = 'admin' } = {}) {
  return approve
    ? approveWecomBind(id, { actorId })
    : rejectWecomBind(id, { actorId });
}
