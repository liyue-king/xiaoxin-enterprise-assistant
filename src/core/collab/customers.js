/**
 * 客户档案及拜访（V2 说明 §3）——数据层 + 业务服务层。
 *
 * 模型：客户(cust_customers) → 抬头/开票主体(cust_entities) → 联系人(cust_contacts)
 *       拜访(cust_visits) ↔ 参与人(cust_visit_contacts 多对多)
 *
 * 约定：
 *   · 统一返回 {ok:true,...} 或 {ok:false,code,message}（与 financeLedger / actions 一致）。
 *   · 写操作先校验 canDoAction(user,'crm.write')。
 *   · 读操作按授权过滤：admin 看全部；非 admin 仅能看自己作为 owner 的客户。
 */
import { ensureCollab, uid, nowSql } from './schema.js';
import { canDoAction } from '../authz.js';
import { paginate } from './paginate.js';

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (code, message) => ({ ok: false, code, message });

function ensure() {
  return ensureCollab();
}

/** 是否可看某客户：管理员全局；其他人仅 owner（userid 或姓名匹配）。 */
export function canSeeCustomer(user, cust) {
  if (!user || !cust) return false;
  if (user.level >= 100 || ['admin', 'commerce'].includes(String(user.roleCode || user.role))) return true;
  const owner = cust.owner_userid;
  if (!owner) return false;
  return owner === user.userid || owner === user.name;
}

/** 相似度提示（仅提示不自动合并）：返回 true 表示「相似但不同」。 */
function isSimilarName(a, b) {
  const x = String(a || '').trim();
  const y = String(b || '').trim();
  if (!x || !y) return false;
  if (x === y) return false; // 完全相同不在此判定
  return x.includes(y) || y.includes(x);
}

/** 同客户下 full_name 相似的抬头（仅提示，不合并）。 */
export function similarEntities(customerId, name) {
  const db = ensure();
  const rows = db.prepare('SELECT * FROM cust_entities WHERE customer_id=?').all(customerId);
  return rows.filter((r) => isSimilarName(r.full_name, name));
}

// ------------------------------------------------------------------
// 客户
// ------------------------------------------------------------------
export function createCustomer(user, { name, ownerUserid } = {}) {
  if (!canDoAction(user, 'crm.write')) return fail('FORBIDDEN', '无权限');
  const nm = String(name || '').trim();
  if (!nm) return fail('NO_NAME', '客户名称不能为空');
  const db = ensure();
  const id = uid('cu');
  const ts = nowSql();
  const owner = String(ownerUserid || user.userid || '').trim() || null;
  db.prepare('INSERT INTO cust_customers (id,name,owner_userid,status,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(
    id, nm, owner, 'ACTIVE', ts, ts,
  );
  return ok({ id, name: nm, ownerUserid: owner });
}

export function listCustomers(user, { limit = 20, offset = 0 } = {}) {
  const db = ensure();
  const rows = db.prepare('SELECT * FROM cust_customers ORDER BY created_at DESC').all();
  const visible = rows.filter((c) => canSeeCustomer(user, c));
  const page = paginate(visible, { limit, offset });
  return { items: page.items, total: page.total, limit: page.limit, offset: page.offset, hasMore: page.hasMore };
}

// ------------------------------------------------------------------
// 抬头（开票主体）
// ------------------------------------------------------------------
export function createEntity(user, { customerId, fullName, creditCode } = {}) {
  if (!canDoAction(user, 'crm.write')) return fail('FORBIDDEN', '无权限');
  const db = ensure();
  const cust = db.prepare('SELECT * FROM cust_customers WHERE id=?').get(customerId);
  if (!cust) return fail('NO_CUSTOMER', '客户不存在');
  if (!canSeeCustomer(user, cust)) return fail('FORBIDDEN', '无权限');
  const fn = String(fullName || '').trim();
  if (!fn) return fail('NO_NAME', '抬头名称不能为空');

  const dup = db.prepare('SELECT * FROM cust_entities WHERE customer_id=? AND full_name=?').get(customerId, fn);
  if (dup) return fail('DUPLICATE_ENTITY', '该客户下已存在同名抬头');

  const id = uid('en');
  db.prepare('INSERT INTO cust_entities (id,customer_id,full_name,credit_code,created_at) VALUES (?,?,?,?,?)').run(
    id, customerId, fn, creditCode ? String(creditCode).trim() : null, nowSql(),
  );
  const similar = similarEntities(customerId, fn).filter((r) => r.id !== id);
  if (similar.length) {
    return ok({ id, warn: '存在相似抬头，请核对', similar: similar.map((r) => ({ id: r.id, fullName: r.full_name })) });
  }
  return ok({ id });
}

// ------------------------------------------------------------------
// 联系人
// ------------------------------------------------------------------
export function createContact(user, { entityId, name, title, phone } = {}) {
  if (!canDoAction(user, 'crm.write')) return fail('FORBIDDEN', '无权限');
  const db = ensure();
  const entity = db.prepare('SELECT * FROM cust_entities WHERE id=?').get(entityId);
  if (!entity) return fail('NO_ENTITY', '抬头不存在');
  const cust = db.prepare('SELECT * FROM cust_customers WHERE id=?').get(entity.customer_id);
  if (!canSeeCustomer(user, cust)) return fail('FORBIDDEN', '无权限');
  const nm = String(name || '').trim();
  if (!nm) return fail('NO_NAME', '联系人姓名不能为空');
  const id = uid('ct');
  db.prepare('INSERT INTO cust_contacts (id,entity_id,name,title,phone,created_at) VALUES (?,?,?,?,?,?)').run(
    id, entityId, nm, title ? String(title).trim() : null, phone ? String(phone).trim() : null, nowSql(),
  );
  return ok({ id });
}

// ------------------------------------------------------------------
// 拜访统计（去重：一条拜访多人参与只算一次；lastVisitAt 取 max）
// ------------------------------------------------------------------
export function customerVisitStats(user, customerId) {
  const db = ensure();
  const cust = db.prepare('SELECT * FROM cust_customers WHERE id=?').get(customerId);
  if (!cust || !canSeeCustomer(user, cust)) return { visitCount: 0, lastVisitAt: null };
  const row = db.prepare(`
    SELECT COUNT(DISTINCT v.id) AS cnt, MAX(v.visited_at) AS lastAt
      FROM cust_visits v
      JOIN cust_entities e ON e.id = v.entity_id
     WHERE e.customer_id = ?
  `).get(customerId);
  return { visitCount: row?.cnt || 0, lastVisitAt: row?.lastAt || null };
}

// ------------------------------------------------------------------
// 抬头 ↔ 项目关联（V2 §3：抬头下展示项目；项目主档在 Twenty）
// ------------------------------------------------------------------
/**
 * 把（Twenty）项目关联到本地抬头。幂等：同一 entity_id + project_id 只写一条。
 * 注意：不自动从 Twenty 匹配项目（属迁移/映射阶段外部工作），这里只提供关联能力。
 */
export function linkProjectToEntity(user, { entityId, projectId, projectNumber, projectName } = {}) {
  if (!canDoAction(user, 'crm.write')) return fail('FORBIDDEN', '无权限');
  const db = ensure();
  const entity = db.prepare('SELECT * FROM cust_entities WHERE id=?').get(entityId);
  if (!entity) return fail('NO_ENTITY', '抬头不存在');
  const cust = db.prepare('SELECT * FROM cust_customers WHERE id=?').get(entity.customer_id);
  if (!canSeeCustomer(user, cust)) return fail('FORBIDDEN', '无权限');

  const pid = String(projectId == null ? '' : projectId).trim();
  if (!pid) return fail('NO_PROJECT', '项目 ID 不能为空');
  const pnum = projectNumber == null || projectNumber === '' ? null : String(projectNumber).trim();
  const pname = projectName == null || projectName === '' ? null : String(projectName).trim();

  // 幂等：已存在同抬头+项目 → 更新展示字段并返回（不新增）
  const exist = db.prepare('SELECT * FROM cust_entity_projects WHERE entity_id=? AND project_id=?').get(entityId, pid);
  if (exist) {
    db.prepare('UPDATE cust_entity_projects SET project_number=?,project_name=? WHERE id=?').run(
      pnum ?? exist.project_number, pname ?? exist.project_name, exist.id,
    );
    return ok({ id: exist.id, entityId, projectId: pid, idempotent: true });
  }

  const id = uid('ep');
  db.prepare('INSERT INTO cust_entity_projects (id,entity_id,project_id,project_number,project_name,linked_at) VALUES (?,?,?,?,?,?)').run(
    id, entityId, pid, pnum, pname, nowSql(),
  );
  return ok({ id, entityId, projectId: pid });
}

/** 解除抬头与项目的关联（可选能力）。 */
export function unlinkProjectFromEntity(user, { entityId, projectId } = {}) {
  if (!canDoAction(user, 'crm.write')) return fail('FORBIDDEN', '无权限');
  const db = ensure();
  const entity = db.prepare('SELECT * FROM cust_entities WHERE id=?').get(entityId);
  if (!entity) return fail('NO_ENTITY', '抬头不存在');
  const cust = db.prepare('SELECT * FROM cust_customers WHERE id=?').get(entity.customer_id);
  if (!canSeeCustomer(user, cust)) return fail('FORBIDDEN', '无权限');
  const pid = String(projectId == null ? '' : projectId).trim();
  const r = db.prepare('DELETE FROM cust_entity_projects WHERE entity_id=? AND project_id=?').run(entityId, pid);
  return ok({ removed: r.changes });
}

// ------------------------------------------------------------------
// 客户详情
// ------------------------------------------------------------------
export function getCustomer(user, customerId) {
  const db = ensure();
  const cust = db.prepare('SELECT * FROM cust_customers WHERE id=?').get(customerId);
  if (!cust) return fail('NO_CUSTOMER', '客户不存在');
  if (!canSeeCustomer(user, cust)) return fail('FORBIDDEN', '无权限');

  const entities = db.prepare('SELECT * FROM cust_entities WHERE customer_id=? ORDER BY created_at').all(customerId);
  let totalContacts = 0;
  const projectIds = new Set();
  const entityOut = entities.map((e) => {
    const contacts = db.prepare('SELECT * FROM cust_contacts WHERE entity_id=? ORDER BY created_at').all(e.id);
    totalContacts += contacts.length;
    const vstat = db.prepare('SELECT COUNT(*) AS cnt, MAX(visited_at) AS lastAt FROM cust_visits WHERE entity_id=?').get(e.id);
    // 抬头下关联的项目（来自 cust_entity_projects，按关联时间排序）
    const prows = db.prepare('SELECT project_id, project_number, project_name FROM cust_entity_projects WHERE entity_id=? ORDER BY linked_at,id').all(e.id);
    const projects = prows.map((p) => ({ projectId: p.project_id, projectNumber: p.project_number, projectName: p.project_name }));
    for (const p of projects) projectIds.add(p.projectId);
    return {
      ...e,
      contacts,
      visitCount: vstat?.cnt || 0,
      lastVisitAt: vstat?.lastAt || null,
      projects,
    };
  });

  const stats = customerVisitStats(user, customerId);
  return ok({
    customer: cust,
    entities: entityOut,
    totals: { contacts: totalContacts, projects: projectIds.size, visits: stats.visitCount, lastVisitAt: stats.lastVisitAt },
  });
}

// ------------------------------------------------------------------
// 联系人参与的拜访
// ------------------------------------------------------------------
export function getContactVisits(user, contactId, { limit = 20, offset = 0 } = {}) {
  const db = ensure();
  const contact = db.prepare('SELECT * FROM cust_contacts WHERE id=?').get(contactId);
  if (!contact) return fail('NO_CONTACT', '联系人不存在');
  const entity = db.prepare('SELECT * FROM cust_entities WHERE id=?').get(contact.entity_id);
  const cust = entity ? db.prepare('SELECT * FROM cust_customers WHERE id=?').get(entity.customer_id) : null;
  if (!canSeeCustomer(user, cust)) return fail('FORBIDDEN', '无权限');

  const rows = db.prepare(`
    SELECT v.* FROM cust_visits v
      JOIN cust_visit_contacts vc ON vc.visit_id = v.id
     WHERE vc.contact_id = ?
     ORDER BY v.visited_at DESC
  `).all(contactId);
  const page = paginate(rows, { limit, offset });
  return { items: page.items, total: page.total, limit: page.limit, offset: page.offset, hasMore: page.hasMore };
}

// ------------------------------------------------------------------
// 新建拜访（幂等 + 单事务）
// ------------------------------------------------------------------
export function createVisit(user, { requestId, entityId, contactIds = [], projectId, visitedAt, summary, nextAction } = {}) {
  if (!canDoAction(user, 'crm.write')) return fail('FORBIDDEN', '无权限');
  const db = ensure();

  const entity = db.prepare('SELECT * FROM cust_entities WHERE id=?').get(entityId);
  if (!entity) return fail('NO_ENTITY', '抬头不存在');
  const cust = db.prepare('SELECT * FROM cust_customers WHERE id=?').get(entity.customer_id);
  if (!canSeeCustomer(user, cust)) return fail('FORBIDDEN', '无权限');

  const ids = Array.isArray(contactIds) ? [...new Set(contactIds.map((x) => String(x)).filter(Boolean))] : [];
  for (const cid of ids) {
    const c = db.prepare('SELECT * FROM cust_contacts WHERE id=?').get(cid);
    if (!c) return fail('NO_CONTACT', `联系人不存在：${cid}`);
    if (c.entity_id !== entityId) return fail('CONTACT_NOT_IN_ENTITY', `联系人 ${cid} 不属于该抬头`);
  }

  // projectId：弱校验（仅要求非空字符串，不校验项目是否真实存在）
  const pid = projectId == null || projectId === '' ? null : String(projectId);

  // 幂等：同一 requestId 重复提交只建一条
  const rid = requestId == null || requestId === '' ? null : String(requestId);
  if (rid) {
    const exist = db.prepare('SELECT * FROM cust_visits WHERE request_id=?').get(rid);
    if (exist) return ok({ visitId: exist.id, visitedAt: exist.visited_at, idempotent: true });
  }

  const id = uid('vs');
  // L1：visited_at 非法日期回退为当前时间，避免影响 MAX/排序统计
  const at = (visitedAt && !Number.isNaN(Date.parse(String(visitedAt)))) ? String(visitedAt) : nowSql();
  const ts = nowSql();

  db.exec('BEGIN');
  try {
    db.prepare(`INSERT INTO cust_visits
      (id,request_id,entity_id,project_id,visited_at,handler_userid,handler_name,summary,next_action,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      id, rid, entityId, pid, at, user.userid || null, user.name || null,
      summary ? String(summary) : '', nextAction ? String(nextAction) : null, ts,
    );
    const link = db.prepare('INSERT OR IGNORE INTO cust_visit_contacts (visit_id,contact_id) VALUES (?,?)');
    for (const cid of ids) link.run(id, cid);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    // 幂等兜底：并发下 request_id 唯一约束失败 → 返回已存在记录
    if (rid) {
      const exist = db.prepare('SELECT * FROM cust_visits WHERE request_id=?').get(rid);
      if (exist) return ok({ visitId: exist.id, visitedAt: exist.visited_at, idempotent: true });
    }
    return fail('VISIT_WRITE_FAILED', `拜访写入失败：${e?.message || e}`);
  }

  return ok({ visitId: id, visitedAt: at });
}

// ------------------------------------------------------------------
// 测试用：清空客户档案及拜访相关表
// ------------------------------------------------------------------
export function __resetCustomersForTest() {
  const db = ensure();
  db.exec('DELETE FROM cust_visit_contacts; DELETE FROM cust_visits; DELETE FROM cust_contacts; DELETE FROM cust_entity_projects; DELETE FROM cust_entities; DELETE FROM cust_customers;');
  return db;
}
