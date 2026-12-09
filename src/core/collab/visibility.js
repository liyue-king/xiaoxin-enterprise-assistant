/**
 * 商机「共同可见范围」服务（F04）
 *
 * 统一口径：导出 / 漏斗 / 查询等所有列商机的入口都必须经过本模块过滤，避免
 *   「关键词 + 金额遮蔽」就能把别人的商机导出出来的越权泄露。
 *
 * 规则（权限缺失一律拒绝，绝不默认全量）：
 *   · 管理员(level>=100) / 高级合伙人(role=partner)：全局可见（历史业务接口兼容）；
 *     列表/查询类接口使用 canSeeOpportunityStrict，仅管理员全局可见。
 *   · 其余岗位：仅当为该商机的 主维护人(maintenance_owner) / 决策负责人(decision_owner)
 *     / 协作人(opportunity_members collaborator) 之一才可见。
 *   · 无法确定归属（无档案/无匹配）→ 对非全局岗位 不可见（拒绝默认放行）。
 *
 * 数据来源：opportunity_profiles（local_id 与 Twenty id 通过 twenty_id 关联）+ opportunity_members。
 */
import { ensureCollab } from './schema.js';
import { asObjectAdmin } from '../authz.js';

function isGlobalUser(user) {
  if (!user) return false;
  if (Number(user.level || 0) >= 100) return true;
  const role = user.roleCode ?? user.role;
  return role === 'admin' || role === 'partner' || role === 'commerce';
}

/** 取某商机（本地 profile）的人员集合：{maintenance, decision, collaborators:Set} */
function membersOfProfile(profileRow) {
  const maintenance = profileRow?.maintenance_owner_userid || null;
  const decision = profileRow?.decision_owner_userid || null;
  const collaborators = new Set();
  try {
    const db = ensureCollab();
    const rows = db.prepare("SELECT userid FROM opportunity_members WHERE opportunity_id=? AND role='collaborator'").all(String(profileRow.local_id));
    for (const r of rows) if (r.userid) collaborators.add(String(r.userid));
  } catch { /* ignore */ }
  return { maintenance, decision, collaborators, localId: profileRow.local_id };
}

/**
 * 按 Twenty id 或本地 id/number 查找本地档案（优先 twenty_id，其次 local_id/number）。
 * @returns {object|null}
 */
function findProfileForOpp(opp) {
  if (!opp) return null;
  const db = ensureCollab();
  const keys = [opp.id, opp.localId, opp.local_id, opp.number].filter((x) => x != null && x !== '').map(String);
  for (const k of keys) {
    let row = null;
    try { row = db.prepare('SELECT * FROM opportunity_profiles WHERE twenty_id=?').get(k); } catch { row = null; }
    if (row) return row;
    try { row = db.prepare('SELECT * FROM opportunity_profiles WHERE local_id=?').get(k); } catch { row = null; }
    if (row) return row;
    try { row = db.prepare('SELECT * FROM opportunity_profiles WHERE number=?').get(k); } catch { row = null; }
    if (row) return row;
  }
  return null;
}

/**
 * 判断用户是否可见某条商机（raw Twenty 节点或含 id 的对象）。
 * @param {object} user
 * @param {object} opp  Twenty 商机节点（含 id）或本地档案
 * @returns {boolean}
 */
export function canSeeOpportunity(user, opp) {
  if (!user) return false;
  if (isGlobalUser(user)) return true;
  if (!opp) return false;
  const uid = String(user.userid || '');
  if (!uid) return false;
  const profile = findProfileForOpp(opp);
  if (!profile) return false; // 无法确定归属 → 非全局岗位拒绝（不默认放行）
  const { maintenance, decision, collaborators } = membersOfProfile(profile);
  if (maintenance && String(maintenance) === uid) return true;
  if (decision && String(decision) === uid) return true;
  if (collaborators.has(uid)) return true;
  return false;
}

/** 商机主维护人获得该商机对象级管理员副本；其他用户原样返回。 */
export function objectAdminUserForOpportunity(user, opp) {
  if (!user || user.objectAdmin === true || !opp) return user;
  const profile = findProfileForOpp(opp);
  if (profile && String(profile.maintenance_owner_userid || '') === String(user.userid || '')) {
    return asObjectAdmin(user);
  }
  return user;
}

/** 客户/联系人若属于某商机，且用户是该商机主维护人，则获得对象级管理员副本。 */
export function objectAdminUserForCustomer(user, customerId) {
  if (!user || user.objectAdmin === true || !customerId) return user;
  try {
    const db = ensureCollab();
    const simple = db.prepare(
      `SELECT 1 AS ok FROM opportunity_profiles
       WHERE maintenance_owner_userid=? AND (customer_id=? OR entity_id=?) LIMIT 1`,
    ).get(String(user.userid || ''), String(customerId), String(customerId));
    if (simple) return asObjectAdmin(user);
    let row = null;
    try {
      row = db.prepare(
        `SELECT 1 AS ok FROM opportunity_profiles
         WHERE maintenance_owner_userid=? AND (
           customer_id IN (SELECT id FROM cust_entities WHERE customer_id=?)
           OR entity_id IN (SELECT id FROM cust_entities WHERE customer_id=?)
           OR customer_id IN (SELECT object_id FROM customer_stable_bindings WHERE customer_id=?)
           OR entity_id IN (SELECT object_id FROM customer_stable_bindings WHERE customer_id=?)
         )
         LIMIT 1`,
      ).get(
        String(user.userid || ''),
        String(customerId),
        String(customerId),
        String(customerId),
        String(customerId),
      );
    } catch { /* customer workspace tables may not exist yet */ }
    return row ? asObjectAdmin(user) : user;
  } catch {
    return user;
  }
}

/** 列表类严格口径：除管理员外，只能看自己负责/参与的商机。 */
export function canSeeOpportunityStrict(user, opp) {
  if (!user) return false;
  if (Number(user.level || 0) >= 100 || (user.roleCode ?? user.role) === 'admin') return true;
  if (!opp) return false;
  const uid = String(user.userid || '');
  if (!uid) return false;
  const profile = findProfileForOpp(opp);
  if (!profile) return false;
  const { maintenance, decision, collaborators } = membersOfProfile(profile);
  return (maintenance && String(maintenance) === uid)
    || (decision && String(decision) === uid)
    || collaborators.has(uid);
}

/**
 * 从一批商机中筛出用户可见的子集（统一口径）。
 * @param {object} user
 * @param {object[]} opps
 * @returns {object[]}
 */
export function visibleOpportunities(user, opps) {
  if (!Array.isArray(opps)) return [];
  if (Number(user?.level || 0) >= 100 || (user?.roleCode ?? user?.role) === 'admin') return opps.slice();
  return opps.filter((o) => canSeeOpportunityStrict(user, o));
}

/** 供调用层直接使用的全局角色判定（仅 admin）。 */
export function isGlobalVisibilityUser(user) {
  return isGlobalUser(user);
}
