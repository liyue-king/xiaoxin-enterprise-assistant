/**
 * 商机档案与人员服务（任务书 §4 / §7.1）
 *
 * 职责：
 *   · upsertProfile / getProfile：商机本地档案（编号/类别快照/人员/状态）
 *   · setMembers：写主维护/决策负责人（各唯一）+ 协作人（去重）
 *   · listMembers：列出协作成员
 *   · resolveMemberByUserid：从 authz.USERS 取姓名/岗位/部门/认证状态
 *
 * 人员校验（不可违反）：重名、离职、pending: 占位、未绑定人员不得自动分配为可执行负责人；
 *   含 `pending:` 前缀或不在 authz.USERS 的 userid → 返回 OWNER_UNVERIFIED，不自动分配。
 */
import { ensureCollab, uid, nowSql } from './schema.js';
import { identityEntry } from '../authz.js';
import * as _fdModule from './fieldDictionary.js';

function ensure() {
  return ensureCollab();
}

// ------------------------------------------------------------------
// 人员身份校验
// ------------------------------------------------------------------
/**
 * 校验一个 userid 是否为可执行负责人（已登记、已认证、非 pending 占位）。
 * @returns {{ok:true,name,role,dept} | {ok:false,reason}}
 */
export function verifyOwnerUserid(userid) {
  if (!userid || typeof userid !== 'string') return { ok: false, reason: 'EMPTY' };
  if (userid.startsWith('pending:')) return { ok: false, reason: 'PENDING' };
  const u = identityEntry(userid);
  if (!u) return { ok: false, reason: 'NOT_FOUND' };
  if (u.verified !== true) return { ok: false, reason: 'UNVERIFIED' };
  return { ok: true, name: u.name, role: u.role, dept: u.dept };
}

/** 从 authz.USERS 取某 userid 的姓名/岗位/部门/确认状态；不存在返回 null。 */
export function resolveMemberByUserid(userid) {
  const u = identityEntry(userid);
  if (!u) return null;
  return { userid, name: u.name, role: u.role, dept: u.dept, verified: u.verified === true };
}

// ------------------------------------------------------------------
// 档案读写
// ------------------------------------------------------------------
/**
 * 插入或更新商机档案（仅更新传入的字段）。
 * @param {object} fields 至少含 localId（或 localId 由外部提供）
 * @returns {{ok:true,profile}} | {{ok:false,code,message}}
 */
export function upsertProfile(fields = {}) {
  const db = ensure();
  const localId = fields.localId || fields.local_id;
  if (!localId) return { ok: false, code: 'LOCAL_ID_REQUIRED', message: '缺少本地商机ID localId' };
  const now = nowSql();
  const existing = db.prepare('SELECT * FROM opportunity_profiles WHERE local_id=?').get(String(localId));

  // 字段映射：localId / twentyId / number / categoryCode / ... → snake_case 列
  const colMap = {
    twentyId: 'twenty_id', number: 'number', projectNumber: 'project_number', categoryCode: 'category_code',
    numberCategorySnapshot: 'number_category_snapshot', fullYear: 'full_year',
    customerId: 'customer_id', entityId: 'entity_id',
    decisionOwnerUserid: 'decision_owner_userid', maintenanceOwnerUserid: 'maintenance_owner_userid',
    status: 'status', nextFollowupAt: 'next_followup_at', sourceChannel: 'source_channel',
    revision: 'revision',
  };

  if (!existing) {
    const cols = ['local_id', 'created_at', 'updated_at', 'revision'];
    const vals = [String(localId), now, now, fields.revision != null ? Number(fields.revision) : 0];
    for (const [k, col] of Object.entries(colMap)) {
      if (fields[k] !== undefined && col !== 'revision') { cols.push(col); vals.push(fields[k]); }
    }
    db.prepare(
      `INSERT INTO opportunity_profiles (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
    ).run(...vals);
    writeExtFields(db, String(localId), fields, colMap, now);
    return { ok: true, profile: getProfile(localId) };
  }

  const sets = ['updated_at=?'];
  const vals = [now];
  for (const [k, col] of Object.entries(colMap)) {
    if (fields[k] !== undefined) { sets.push(`${col}=?`); vals.push(fields[k]); }
  }
  vals.push(String(localId));
  db.prepare(`UPDATE opportunity_profiles SET ${sets.join(',')} WHERE local_id=?`).run(...vals);
  writeExtFields(db, String(localId), fields, colMap, now);
  return { ok: true, profile: getProfile(localId) };
}

/** 将字段目录中 storageMapping.store='crm_opp_meta_ext' 的扩展字段写入 crm_opp_meta_ext（JSON 值）。
 *  跳过已在 colMap(profiles 列)中的字段，避免同字段多写权威。 */
function writeExtFields(db, localId, fields, colMap, now) {
  let extKeys = null;
  try {
    extKeys = _fdModule.getFields().filter((f) => f.storageMapping && f.storageMapping.store === 'crm_opp_meta_ext').map((f) => f.key);
  } catch { extKeys = null; }
  if (!extKeys) return;
  const colKeys = new Set(Object.keys(colMap));
  for (const key of extKeys) {
    if (colKeys.has(key)) continue;
    if (fields[key] === undefined) continue;
    const val = fields[key];
    db.prepare(`INSERT INTO crm_opp_meta_ext (opportunity_id, field, value, updated_at) VALUES (?,?,?,?)
      ON CONFLICT(opportunity_id, field) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
      .run(localId, key, JSON.stringify(val == null ? null : val), now);
  }
}

/**
 * 按 localId 或 number 取档案。
 */
export function getProfile(localIdOrNumber) {
  const db = ensure();
  const id = String(localIdOrNumber || '');
  if (!id) return null;
  const row = (
    db.prepare('SELECT * FROM opportunity_profiles WHERE local_id=?').get(id)
    || db.prepare('SELECT * FROM opportunity_profiles WHERE number=?').get(id)
    || db.prepare('SELECT * FROM opportunity_profiles WHERE project_number=?').get(id)
    || db.prepare('SELECT * FROM opportunity_profiles WHERE twenty_id=?').get(id)
    || null
  );
  if (!row) return null;
  // 合并扩展字段（crm_opp_meta_ext）
  try {
    const ext = db.prepare('SELECT field, value FROM crm_opp_meta_ext WHERE opportunity_id=?').all(row.local_id);
    for (const e of ext) {
      let v = e.value;
      try { v = e.value == null ? null : JSON.parse(e.value); } catch { /* 保留原字符串 */ }
      row[e.field] = v;
    }
  } catch { /* 表不存在时忽略 */ }
  return row;
}

// ------------------------------------------------------------------
// 人员设置
// ------------------------------------------------------------------
/**
 * 设置商机人员：
 *   · 主维护人 maintenanceOwnerUserid（唯一，写 profile 单字段）
 *   · 决策负责人 decisionOwnerUserid（唯一，写 profile 单字段）
 *   · 协作人 collaboratorUserids（去重，写 opportunity_members role='collaborator'）
 *   · roleSlots（可选：{technical,commerce,finance} 等，写 opportunity_members 对应 role）
 *
 * 任一人员未认证/pending/未登记 → 返回 OWNER_UNVERIFIED（不自动分配），且不落库非法人员。
 * @returns {{ok:true,profile,members}} | {{ok:false,code,unverified}}
 */
export function setMembers(opportunityId, {
  maintenanceOwnerUserid, decisionOwnerUserid, collaboratorUserids, roleSlots,
} = {}) {
  const db = ensure();
  const oppId = String(opportunityId || '');
  if (!oppId) return { ok: false, code: 'OPPORTUNITY_ID_REQUIRED', message: '缺少商机ID' };

  // 1) 校验所有需要落库的人员
  const unverified = [];
  const checked = {};
  const check = (userid, label) => {
    if (userid == null || userid === '') return;
    const r = verifyOwnerUserid(userid);
    if (!r.ok) unverified.push({ userid, reason: r.reason, field: label });
    else checked[userid] = r;
  };
  check(maintenanceOwnerUserid, 'maintenanceOwnerUserid');
  check(decisionOwnerUserid, 'decisionOwnerUserid');
  const collabs = dedupe(collaboratorUserids || []);
  for (const u of collabs) check(u, 'collaboratorUserids');
  const slots = roleSlots && typeof roleSlots === 'object' ? roleSlots : {};
  for (const [role, u] of Object.entries(slots)) {
    if (u) check(u, `roleSlots.${role}`);
  }

  if (unverified.length > 0) {
    return { ok: false, code: 'OWNER_UNVERIFIED', unverified };
  }

  const now = nowSql();
  const tx = () => {
    // 确保 profile 存在
    const exists = db.prepare('SELECT local_id FROM opportunity_profiles WHERE local_id=?').get(oppId);
    if (!exists) {
      db.prepare(
        `INSERT INTO opportunity_profiles (local_id, status, revision, created_at, updated_at)
         VALUES (?,?,0,?,?)`,
      ).run(oppId, 'CREATING', now, now);
    }
    // 主维护/决策（单字段，唯一）
    const sets = ['updated_at=?'];
    const vals = [now];
    if (maintenanceOwnerUserid !== undefined) { sets.push('maintenance_owner_userid=?'); vals.push(maintenanceOwnerUserid || null); }
    if (decisionOwnerUserid !== undefined) { sets.push('decision_owner_userid=?'); vals.push(decisionOwnerUserid || null); }
    vals.push(oppId);
    db.prepare(`UPDATE opportunity_profiles SET ${sets.join(',')} WHERE local_id=?`).run(...vals);

    // 协作人 + 岗位槽：先清空该商机非主维护的成员再写入（幂等重置）
    db.prepare('DELETE FROM opportunity_members WHERE opportunity_id=?').run(oppId);
    const insMember = (userid, role) => {
      db.prepare(
        'INSERT OR IGNORE INTO opportunity_members (id, opportunity_id, userid, role, created_at) VALUES (?,?,?,?,?)',
      ).run(uid('om'), oppId, userid, role, now);
    };
    const seen = new Set();
    for (const u of collabs) {
      const key = `collaborator|${u}`;
      if (seen.has(key)) continue;
      seen.add(key);
      insMember(u, 'collaborator');
    }
    for (const [role, u] of Object.entries(slots)) {
      if (!u) continue;
      const key = `${role}|${u}`;
      if (seen.has(key)) continue;
      seen.add(key);
      insMember(u, role);
    }
  };

  try {
    db.exec('BEGIN IMMEDIATE');
    try { tx(); db.exec('COMMIT'); } catch (e) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw e; }
  } catch (e) {
    return { ok: false, code: 'SET_MEMBERS_FAILED', message: `设置人员失败：${e?.message || e}` };
  }

  return { ok: true, profile: getProfile(oppId), members: listMembers(oppId) };
}

/** 列出商机协作/岗位成员（附带姓名/岗位信息）。 */
export function listMembers(opportunityId) {
  const db = ensure();
  const rows = db.prepare(
    'SELECT userid, role, created_at FROM opportunity_members WHERE opportunity_id=? ORDER BY role, userid',
  ).all(String(opportunityId || ''));
  return rows.map((r) => {
    const resolved = resolveMemberByUserid(r.userid);
    return { userid: r.userid, role: r.role, name: resolved?.name ?? null, createdAt: r.created_at };
  });
}

function dedupe(arr) {
  const seen = new Set();
  const out = [];
  for (const x of arr) {
    if (x == null || x === '') continue;
    const s = String(x);
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/** 测试用：清空商机档案/成员表。 */
export function __resetOpportunityProfileForTest() {
  const db = ensure();
  db.exec('DELETE FROM opportunity_members; DELETE FROM opportunity_profiles;');
  return db;
}
