/** 首版项目编号登记。共享 SQLite 发号，保留 Twenty 中已有编号，不触发立项派单。 */
import { getDb as localDb } from '../conv/db.js';
import { getDb as twentyDb, toProjectView } from '../repo.js';
import { canDoAction, canAccessProject } from '../authz.js';
import crypto from 'node:crypto';

// 以现有项目库的类型和编号为准；没有确定缩写的类型不得猜测发号。
export const PROJECT_NUMBER_TYPES = Object.freeze([
  { code: 'IV', name: '工业视觉', aliases: ['VISION'] },
  { code: 'AI', name: 'AI智慧视觉', aliases: ['AI_VISION'] },
  { code: 'SP', name: '智慧园区', aliases: ['SMART_PARK'] },
  { code: 'AGV', name: 'AGV集成', aliases: ['AGV'] },
  { code: 'BJ', name: '备品备件', aliases: ['SPARE_PARTS', 'SPARE'] },
]);
const CATEGORY_PROJECT_TYPES = Object.freeze({
  '01': 'IV',
  '02': 'AI',
  '03': 'AI',
  '04': 'AGV',
  '05': 'SP',
  '06': 'AI',
});

/** 商机业务类型 / 类别码 → 项目编号类型（项目编号与商机编号共用这一套类型）。 */
export function projectTypeOfBusinessType(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const direct = typeOf(raw);
  if (direct) return direct;
  const normalized = raw
    .normalize('NFKC')
    .replace(/[\s\u3000_-]+/g, '')
    .toUpperCase();
  const categoryCode = CATEGORY_PROJECT_TYPES[raw] || CATEGORY_PROJECT_TYPES[normalized];
  if (categoryCode) return PROJECT_NUMBER_TYPES.find((item) => item.code === categoryCode) || null;
  if (/SOP|数据看板/.test(normalized)) return PROJECT_NUMBER_TYPES.find((item) => item.code === 'AI') || null;
  if (/智慧园区/.test(normalized)) return PROJECT_NUMBER_TYPES.find((item) => item.code === 'SP') || null;
  if (/备品|备件|SPARE/.test(normalized)) return PROJECT_NUMBER_TYPES.find((item) => item.code === 'BJ') || null;
  if (/AGV/.test(normalized)) return PROJECT_NUMBER_TYPES.find((item) => item.code === 'AGV') || null;
  if (/视觉|VISION/.test(normalized)) {
    return PROJECT_NUMBER_TYPES.find((item) => item.code === (normalized.includes('AI') ? 'AI' : 'IV')) || null;
  }
  return null;
}

export function formatProjectNumberValue(typeCode, fullYear, seq) {
  return `${typeCode}-${String(Number(fullYear)).slice(-2).padStart(2, '0')}-${String(Number(seq)).padStart(3, '0')}`;
}

function projectPrefix(typeCode, year) {
  return `${typeCode}-${String(Number(year)).slice(-2).padStart(2, '0')}-`;
}

function currentProjectYear() {
  return Number(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
  }).format(new Date()));
}

function maxSeqForRows(rows, pattern) {
  return (rows || []).reduce((max, row) => {
    const value = String(row?.number || row?.project_number || '');
    const match = pattern.exec(value);
    return match ? Math.max(max, Number(match[1]) || 0) : max;
  }, 0);
}

async function maxProjectSeq(prefix) {
  const pattern = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d{3})$`, 'i');
  let remote = [];
  try {
    remote = await remoteProjects();
  } catch { /* remote unavailable: still reserve against local opportunity numbers */ }
  const remoteMax = maxSeqForRows(remote.map((item) => ({ number: item.projectNumber })), pattern);
  const local = db();
  let localMax = 0;
  for (const query of [
    'SELECT project_number AS number FROM business_numbers WHERE project_number LIKE ?',
    'SELECT project_number AS number FROM opportunity_profiles WHERE project_number LIKE ?',
    'SELECT number FROM project_number_registrations WHERE number LIKE ?',
  ]) {
    try {
      localMax = Math.max(localMax, maxSeqForRows(local.prepare(query).all(`${prefix}%`), pattern));
    } catch { /* table may not exist on older databases */ }
  }
  return Math.max(remoteMax, localMax);
}

/** 检查某个编号是否已经被商机预分配。 */
export function projectNumberExistsInOpportunity(number) {
  const value = String(number || '').trim();
  if (!value) return false;
  try {
    const local = db();
    return Boolean(
      local.prepare('SELECT 1 AS ok FROM business_numbers WHERE project_number=? LIMIT 1').get(value)
      || local.prepare('SELECT 1 AS ok FROM opportunity_profiles WHERE project_number=? LIMIT 1').get(value),
    );
  } catch {
    return false;
  }
}

/**
 * 商机建档时预留一个项目编号。项目号与商机号共用同一套类型和年度序号规则，
 * 同时避开已有项目、已登记项目号和已预分配商机号。
 */
export async function reserveProjectNumberForOpportunity({
  businessType,
  name = '',
  requestId = '',
  localOpportunityId = '',
} = {}) {
  const type = projectTypeOfBusinessType(businessType);
  if (!type) return fail('INVALID_TYPE', '商机业务类型没有对应的项目编号类型');
  const year = currentProjectYear();
  const prefix = projectPrefix(type.code, year);
  const used = await maxProjectSeq(prefix);
  if (used >= 999) return fail('NUMBER_EXHAUSTED', '该类型本年度项目编号已用完');
  const number = formatProjectNumberValue(type.code, year, used + 1);
  return { ok: true, number, typeCode: type.code, year, seq: used + 1, requestId, name };
}
const fail = (code, message) => ({ ok: false, code, message });
const CONFIRM_TTL_MS = 10 * 60 * 1000;
const EXECUTION_LEASE_MS = 60 * 1000;

function db() {
  const d = localDb();
  d.exec(`CREATE TABLE IF NOT EXISTS project_number_registrations (
    id TEXT PRIMARY KEY, number TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE, type_code TEXT NOT NULL, year INTEGER NOT NULL,
    seq INTEGER NOT NULL, actor_user_id TEXT NOT NULL, request_id TEXT NOT NULL,
    created_at TEXT NOT NULL, UNIQUE(actor_user_id, request_id)
  );
  CREATE TABLE IF NOT EXISTS project_number_confirmations (
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
    actor_user_id TEXT NOT NULL, request_id TEXT NOT NULL,
    name TEXT NOT NULL, name_key TEXT NOT NULL, type_code TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    revision INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT NOT NULL, claimed_at TEXT, confirmed_at TEXT,
    created_at TEXT NOT NULL, UNIQUE(actor_user_id, request_id)
  );`);
  return d;
}
const nameKey = value => String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toUpperCase();
function typeOf(value) {
  const s = nameKey(value);
  return PROJECT_NUMBER_TYPES.find(t => [t.code, t.name, ...t.aliases].some(v => nameKey(v) === s));
}
async function remoteProjects() {
  const rows = []; let after = null;
  for (let page = 0; page < 100; page++) {
    const r = await twentyDb().query(`query($after:String){projects(first:200,after:$after){
      edges{node{id name projectNumber businessType owner{id}}}
      pageInfo{hasNextPage endCursor}
    }}`, { after });
    if (!r.projects?.edges || !r.projects.pageInfo) throw new Error('项目编号读取失败');
    rows.push(...r.projects.edges.map(e => e.node));
    if (!r.projects.pageInfo.hasNextPage) return rows;
    const cursor = r.projects.pageInfo.endCursor;
    if (!cursor || cursor === after) throw new Error('项目编号分页异常');
    after = cursor;
  }
  throw new Error('项目数量超过编号校验上限');
}
function visibleLocal(user, row) { return user.roleCode === 'admin' || row.actor_user_id === user.userid; }
function view(row) { return { id: row.id, number: row.number, name: row.name, businessType: row.type_code, createdAt: row.created_at, source: '编号登记' }; }
function normalizeRequest(input = {}) {
  const name = String(input.name || '').trim();
  const type = typeOf(input.businessType);
  const requestId = String(input.requestId || input.operationKey || '').trim();
  if (!name || name.length > 200) return { error: fail('INVALID_NAME', '请提供不超过200字的项目名称') };
  if (!type) return { error: fail('INVALID_TYPE', '请选择工业视觉 IV、AI智慧视觉 AI、智慧园区 SP、AGV集成或备品备件 BJ；其他类型需先确定缩写') };
  if (!requestId || requestId.length > 200) return { error: fail('INVALID_REQUEST', '缺少有效请求标识') };
  return { name, type, requestId, nameKey: nameKey(name) };
}
function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}
function registrationByRequest(user, requestId) {
  return db().prepare(
    'SELECT * FROM project_number_registrations WHERE actor_user_id=? AND request_id=?',
  ).get(String(user?.userid || ''), String(requestId || '')) || null;
}
function confirmationView(row) {
  return {
    name: row.name,
    businessType: row.type_code,
    requestId: row.request_id,
    expiresAt: row.expires_at,
  };
}

/**
 * 只读预检并签发一次性确认令牌，绝不登记编号。
 * 同 requestId 重复预检会轮换令牌，旧令牌立即失效。
 */
export async function previewProjectNumber(user, input = {}, opts = {}) {
  if (!user?.userid || !canDoAction(user, 'project.create')) {
    return fail('FORBIDDEN', '当前岗位无权生成项目编号');
  }
  const normalized = normalizeRequest(input);
  if (normalized.error) return normalized.error;
  const d = db();
  const existing = d.prepare(
    'SELECT * FROM project_number_confirmations WHERE actor_user_id=? AND request_id=?',
  ).get(String(user.userid), normalized.requestId);
  if (existing) {
    if (existing.status === 'SUCCEEDED') {
      const registration = registrationByRequest(user, normalized.requestId);
      if (registration
        && registration.name_key === normalized.nameKey
        && registration.type_code === normalized.type.code) {
        return {
          ok: true,
          status: 'CONFIRMED',
          replayed: true,
          result: view(registration),
        };
      }
      return fail('REQUEST_CONFLICT', '同一请求标识不能用于不同项目');
    }
    if (existing.status === 'EXECUTING') {
      return fail('IN_PROGRESS', '该项目编号正在确认登记，请稍候');
    }
  }

  const now = asDate(opts.now);
  const ttlMs = Number(opts.ttlMs || CONFIRM_TTL_MS);
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  const row = {
    id: existing?.id || crypto.randomUUID(),
    tokenHash: tokenHash(token),
    actorUserid: String(user.userid),
    requestId: normalized.requestId,
    name: normalized.name,
    nameKey: normalized.nameKey,
    typeCode: normalized.type.code,
    expiresAt,
    createdAt: existing?.created_at || now.toISOString(),
  };
  d.prepare(`
    INSERT INTO project_number_confirmations
      (id,token_hash,actor_user_id,request_id,name,name_key,type_code,
       status,revision,expires_at,claimed_at,confirmed_at,created_at)
    VALUES (?,?,?,?,?,?,?,'PENDING',0,?,NULL,NULL,?)
    ON CONFLICT(actor_user_id,request_id) DO UPDATE SET
      token_hash=excluded.token_hash, name=excluded.name, name_key=excluded.name_key,
      type_code=excluded.type_code, status='PENDING',
      revision=project_number_confirmations.revision+1,
      expires_at=excluded.expires_at, claimed_at=NULL, confirmed_at=NULL
  `).run(
    row.id, row.tokenHash, row.actorUserid, row.requestId, row.name, row.nameKey,
    row.typeCode, row.expiresAt, row.createdAt,
  );
  return {
    ok: true,
    status: 'PENDING_CONFIRMATION',
    confirmationToken: token,
    preview: confirmationView({ ...row, type_code: row.typeCode, request_id: row.requestId, expires_at: row.expiresAt }),
  };
}

/**
 * 使用预检令牌原子领取并登记。令牌绑定操作人、requestId 和内容，
 * 只能成功执行一次；已成功令牌返回同一编号。
 */
export async function confirmProjectNumber(user, input = {}, opts = {}) {
  if (!user?.userid || !canDoAction(user, 'project.create')) {
    return fail('FORBIDDEN', '当前岗位无权生成项目编号');
  }
  const token = String(input.confirmationToken || '').trim();
  if (!token) return fail('CONFIRMATION_REQUIRED', '请先预检项目编号并确认');
  const d = db();
  let row = d.prepare('SELECT * FROM project_number_confirmations WHERE token_hash=?').get(tokenHash(token));
  if (!row || String(row.actor_user_id) !== String(user.userid)) {
    return fail('CONFIRMATION_INVALID', '确认信息无效或已失效');
  }
  if (row.status === 'SUCCEEDED') {
    const registration = registrationByRequest(user, row.request_id);
    return registration && registration.name_key === row.name_key && registration.type_code === row.type_code
      ? { ok: true, replayed: true, ...view(registration) }
      : fail('REQUEST_CONFLICT', '确认记录与编号登记不一致');
  }
  if (row.status === 'FAILED') return fail('CONFIRMATION_USED', '该确认已失败，请重新预检');
  if (row.status !== 'EXECUTING' && Date.parse(row.expires_at) <= asDate(opts.now).getTime()) {
    d.prepare("UPDATE project_number_confirmations SET status='EXPIRED' WHERE id=? AND status='PENDING'").run(row.id);
    return fail('CONFIRMATION_EXPIRED', '确认已过期，请重新预检');
  }

  const claim = claimConfirmation(d, row, opts.now);
  if (!claim.ok) return claim;
  if (claim.replayed) return claim;
  row = claim.row;
  let result;
  try {
    result = await generateProjectNumber(user, {
      name: row.name,
      businessType: row.type_code,
      requestId: row.request_id,
    });
  } catch (error) {
    releaseConfirmation(d, row, 'PENDING');
    return fail('PROJECT_NUMBER_FAILED', `项目编号登记暂时失败，请重试：${error?.message || error}`);
  }
  if (!result?.ok) {
    releaseConfirmation(d, row, result?.message?.includes('暂时') ? 'PENDING' : 'FAILED');
    return result;
  }
  d.prepare(`
    UPDATE project_number_confirmations
       SET status='SUCCEEDED', revision=revision+1, confirmed_at=?, claimed_at=NULL
     WHERE id=? AND status='EXECUTING' AND revision=?
  `).run(new Date().toISOString(), row.id, row.revision);
  return result;
}

function asDate(value) {
  const d = value instanceof Date ? new Date(value.getTime()) : new Date(value || Date.now());
  return Number.isFinite(d.getTime()) ? d : new Date();
}
function leaseExpired(row, nowValue) {
  if (!row?.claimed_at) return true;
  const claimedAt = Date.parse(row.claimed_at);
  return !Number.isFinite(claimedAt)
    || claimedAt + EXECUTION_LEASE_MS <= asDate(nowValue).getTime();
}
function claimConfirmation(d, row, nowValue) {
  const now = asDate(nowValue).toISOString();
  d.exec('BEGIN IMMEDIATE');
  try {
    const fresh = d.prepare('SELECT * FROM project_number_confirmations WHERE id=?').get(row.id);
    if (!fresh) {
      d.exec('ROLLBACK');
      return fail('CONFIRMATION_INVALID', '确认信息无效或已失效');
    }
    if (fresh.status === 'SUCCEEDED') {
      d.exec('ROLLBACK');
      const registration = registrationByRequest({ userid: fresh.actor_user_id }, fresh.request_id);
      return registration
        ? { ok: true, replayed: true, ...view(registration) }
        : fail('REQUEST_CONFLICT', '确认记录与编号登记不一致');
    }
    if (fresh.status === 'EXECUTING' && !leaseExpired(fresh, nowValue)) {
      d.exec('ROLLBACK');
      return fail('IN_PROGRESS', '该项目编号正在确认登记，请稍候');
    }
    if (fresh.status !== 'PENDING' && fresh.status !== 'EXECUTING') {
      d.exec('ROLLBACK');
      return fail('CONFIRMATION_INVALID', '确认信息已失效');
    }
    if (fresh.status === 'PENDING' && Date.parse(fresh.expires_at) <= asDate(nowValue).getTime()) {
      d.prepare("UPDATE project_number_confirmations SET status='EXPIRED' WHERE id=?").run(fresh.id);
      d.exec('COMMIT');
      return fail('CONFIRMATION_EXPIRED', '确认已过期，请重新预检');
    }
    const updated = d.prepare(`
      UPDATE project_number_confirmations
         SET status='EXECUTING', revision=revision+1, claimed_at=?
       WHERE id=? AND status=? AND revision=?
    `).run(now, fresh.id, fresh.status, fresh.revision);
    if (updated.changes !== 1) {
      d.exec('ROLLBACK');
      return fail('IN_PROGRESS', '该项目编号正在确认登记，请稍候');
    }
    const claimed = d.prepare('SELECT * FROM project_number_confirmations WHERE id=?').get(fresh.id);
    d.exec('COMMIT');
    return { ok: true, row: claimed };
  } catch (error) {
    try { d.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}
function releaseConfirmation(d, row, status) {
  d.prepare(`
    UPDATE project_number_confirmations
       SET status=?, revision=revision+1, claimed_at=NULL
     WHERE id=? AND status='EXECUTING' AND revision=?
  `).run(status, row.id, row.revision);
}
export async function listProjectNumbers(user, { q = '' } = {}) {
  if (!user?.userid) return fail('FORBIDDEN', '请先登录');
  const remote = await remoteProjects();
  // 项目编号是公共台账：所有登录用户都能看到编号；项目名称仍按项目可见范围裁剪。
  const items = remote
    .map(p => ({
      id: p.id,
      name: canAccessProject(user, toProjectView(p)) ? p.name : '项目（仅编号可见）',
      number: p.projectNumber || '待编号',
      businessType: (!p.businessType || p.businessType === 'OTHER') ? '其他' : p.businessType,
      source: '已有项目',
    }));
  const used = new Set(items.map(p => p.number).filter((number) => number !== '待编号'));
  for (const row of db().prepare('SELECT * FROM project_number_registrations ORDER BY created_at DESC').all()) {
    if (!used.has(row.number)) {
      const item = view(row);
      if (!visibleLocal(user, row)) item.name = '项目（仅编号可见）';
      items.push(item);
    }
  }
  const keyword = nameKey(q);
  return { ok: true, types: PROJECT_NUMBER_TYPES.map(({ code, name }) => ({ code, name })),
    canGenerate: canDoAction(user, 'project.create'),
    items: items.filter(p => !keyword || nameKey(p.name + ' ' + p.number).includes(keyword)).sort((a,b) => a.number.localeCompare(b.number)) };
}
export async function generateProjectNumber(user, input = {}) {
  if (!user?.userid || !canDoAction(user, 'project.create')) return fail('FORBIDDEN', '当前岗位无权生成项目编号');
  const name = String(input.name || '').trim(); const type = typeOf(input.businessType);
  const requestId = String(input.requestId || input.operationKey || '').trim();
  const requestedNumber = String(input.number || input.projectNumber || '').trim();
  if (!name || name.length > 200) return fail('INVALID_NAME', '请提供不超过200字的项目名称');
  if (!type) return fail('INVALID_TYPE', '请选择工业视觉 IV、AI智慧视觉 AI、智慧园区 SP、AGV集成或备品备件 BJ；其他类型需先确定缩写');
  if (!requestId || requestId.length > 200) return fail('INVALID_REQUEST', '缺少有效请求标识');
  if (requestedNumber && projectNumberExistsInOpportunity(requestedNumber)) {
    return fail('NUMBER_IN_OPPORTUNITY', `编号 ${requestedNumber} 已预分配给商机，不能重复添加`);
  }
  const d = db(); const key = nameKey(name);
  const replay = d.prepare('SELECT * FROM project_number_registrations WHERE actor_user_id=? AND request_id=?').get(user.userid, requestId);
  if (replay) return replay.name_key === key && replay.type_code === type.code
    ? { ok: true, replayed: true, ...view(replay) } : fail('REQUEST_CONFLICT', '同一请求标识不能用于不同项目');
  const remote = await remoteProjects();
  const matches = remote.filter(p => nameKey(p.name) === key && p.projectNumber);
  if (matches.length > 1) return fail('AMBIGUOUS_PROJECT', '存在多个同名项目，请使用完整名称区分');
  if (matches.length === 1) {
    const p = matches[0];
    if (!canAccessProject(user, toProjectView(p))) return fail('FORBIDDEN', '已有同名项目，请联系项目负责人');
    return { ok: true, reused: true, id: p.id, name: p.name, number: p.projectNumber, source: '已有项目' };
  }
  const year = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(new Date()));
  const prefix = `${type.code}-${String(year).slice(-2)}-`;
  const pattern = new RegExp(`^${prefix}(\\d{3})$`, 'i');
  const remoteMax = remote.reduce((max, p) => Math.max(max, Number(pattern.exec(p.projectNumber || '')?.[1] || 0)), 0);
  d.exec('BEGIN IMMEDIATE');
  try {
    const existing = d.prepare('SELECT * FROM project_number_registrations WHERE name_key=? OR (actor_user_id=? AND request_id=?)').get(key, user.userid, requestId);
    if (existing) {
      d.exec('COMMIT');
      if (!visibleLocal(user, existing)) return fail('NAME_RESERVED', '该项目已登记编号，请联系管理员');
      if (existing.name_key !== key || existing.type_code !== type.code) return fail('REQUEST_CONFLICT', '项目名称或类型与原登记不一致');
      return { ok: true, replayed: true, ...view(existing) };
    }
    const localMax = d.prepare('SELECT MAX(seq) AS seq FROM project_number_registrations WHERE type_code=? AND year=?').get(type.code, year)?.seq || 0;
    let opportunityMax = 0;
    for (const query of [
      'SELECT project_number AS number FROM business_numbers WHERE project_number LIKE ?',
      'SELECT project_number AS number FROM opportunity_profiles WHERE project_number LIKE ?',
    ]) {
      try {
        opportunityMax = Math.max(opportunityMax, maxSeqForRows(d.prepare(query).all(`${prefix}%`), pattern));
      } catch { /* old database */ }
    }
    const seq = Math.max(remoteMax, localMax, opportunityMax) + 1;
    if (seq > 999) { d.exec('ROLLBACK'); return fail('NUMBER_EXHAUSTED', '该类型本年度编号已用完，请联系管理员'); }
    const row = { id: crypto.randomUUID(), number: prefix + String(seq).padStart(3, '0'), name, name_key: key, type_code: type.code, year, seq, actor_user_id: user.userid, request_id: requestId, created_at: new Date().toISOString() };
    d.prepare('INSERT INTO project_number_registrations VALUES (?,?,?,?,?,?,?,?,?,?)').run(...Object.values(row));
    d.exec('COMMIT');
    return { ok: true, ...view(row) };
  } catch (error) { try { d.exec('ROLLBACK'); } catch {} throw error; }
}
