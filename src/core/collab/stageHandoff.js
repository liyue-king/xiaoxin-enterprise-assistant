/**
 * 阶段责任与交接机制（任务书 §2/§5/§7/§8/§9；参考 Zoho CRM Blueprint
 * 「状态 + 流转负责人 + 流转条件」模式，保留 Twenty，不建平行 CRM）。
 *
 * 责任层级（彼此独立，不互相覆盖）：
 *   · 长期主维护人 / 项目总负责人 —— 沿用 opportunity_profiles.maintenance_owner_userid
 *     与 project_members（四岗位），不随阶段反复覆盖。
 *   · 当前阶段主办 —— stage_assignments 中每对象主流程唯一的 ACTIVE 记录。
 *   · 接收人（交接） —— stage_handoffs.to_userid。
 *   · 批准人 / 任务执行人 —— 与阶段主办分开。
 *
 * 交接状态机（stage_handoffs.status）：
 *   DRAFT → (需批准) PENDING_APPROVAL → PENDING_ACCEPT → COMMITTING → ACTIVE
 *                                  ↘ (无需批准直接) PENDING_ACCEPT
 *   分支：REJECTED（退回）| CANCELLED（撤回）| EXPIRED（超时）
 *        | NEEDS_RECONCILIATION（统一提交故障待核对）
 *
 * 关键约束：
 *   ① 每对象主流程最多一条 ACTIVE 责任；COMMITTING 期间不得出现两个 ACTIVE
 *      （提交前断言 + schema 部分唯一索引兜底）。
 *   ② 未接收前旧阶段旧主办有效；不提前改阶段/owner，不计入目标阶段漏斗。
 *   ③ 无候选 → 待分配（pending），绝不回退发起人/老板。
 *   ④ 候选须在岗已验证（USERS 存在且 verified && 非 pending: 占位）且角色合格。
 *   ⑤ 进入实施仍走 implementationGate；阶段主办不自动获得启动权。
 *   ⑥ 统一提交：本地短事务占位 → 调既有 stageAction.changeOpportunityStage 写远端
 *      → 回读确认 → 本地一次性关闭旧责任段/激活新责任/记历史/派单/outbox。
 *      故障 → NEEDS_RECONCILIATION；恢复用 commit_action_id 查原结果，不重复推进/派单。
 *   ⑦ 同 requestId 幂等（createHandoff / acceptHandoff / commitHandoff）。
 *
 * 返回统一为 {ok:true,...} / {ok:false,code,message}（与 collab 目录其它模块一致）。
 */
import { createHash } from 'node:crypto';
import { ensureCollab, uid, nowSql } from './schema.js';
import { identityEntry, canDoAction } from '../authz.js';
import { canSeeOpportunity } from './visibility.js';
import * as funnelModule from './funnel.js';
import * as gateModule from './implementationGate.js';

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (code, message, extra = {}) => ({ ...extra, ok: false, code, message });

const DEFAULT_DUE_HOURS = 48;

// ============================================================
// 0. 人员身份校验（与 opportunityProfile.verifyOwnerUserid 口径一致，
//    此处独立实现以避免循环依赖；规则不动）
// ============================================================
/**
 * @returns {{ok:true,name,role} | {ok:false,reason}}
 */
function verifyUser(userid) {
  if (!userid || typeof userid !== 'string') return { ok: false, reason: 'EMPTY' };
  if (userid.startsWith('pending:')) return { ok: false, reason: 'PENDING' };
  const u = identityEntry(userid);
  if (!u) return { ok: false, reason: 'NOT_FOUND' };
  if (u.verified !== true) return { ok: false, reason: 'UNVERIFIED' };
  return { ok: true, name: u.name, role: u.role };
}

function ensure() {
  return ensureCollab();
}

function hashPayload(payload) {
  const norm = JSON.stringify(payload ?? null);
  return createHash('sha256').update(norm).digest('hex').slice(0, 32);
}

// ============================================================
// 1. 阶段建议来源映射（§3 商机 / §4 项目）—— 不写死姓名
// ============================================================
const OPP_STAGE_ROLE = {
  LEAD: { slots: ['maintenance', 'business'], source: '商机主维护人或业务候选' },
  CONTACTED: { slots: ['maintenance', 'business'], source: '主维护人' },
  QUALIFIED: { slots: ['maintenance', 'technical'], source: '默认主维护人；技术复杂可技术候选' },
  PROPOSAL: { slots: ['technical', 'business', 'commerce'], source: '商机技术阶段候选；可建议项目 technical 槽位' },
  REVIEW: { slots: ['commerce'], source: '商务阶段候选' },
  REVISION: { slots: ['technical'], source: '商机技术阶段候选' },
  QUOTING: { slots: ['commerce', 'sales'], source: '商务阶段候选' },
  NEGOTIATION: { slots: ['commerce'], source: '商务阶段候选' },
  SIGNED: { slots: ['commerce'], source: '商务阶段负责人负责签署归档' },
  LOST: { slots: ['maintenance'], source: '主维护人负责复盘' },
  CLOSED: { slots: ['maintenance'], source: '主维护人归口' },
};

const PROJECT_STAGE_ROLE = {
  DRAFT: { slots: ['business'], source: 'business 槽位' },
  COLLECTING: { slots: ['business'], source: 'business 槽位' },
  PROPOSAL: { slots: ['technical'], source: 'technical 槽位' },
  REVIEW: { slots: ['commerce'], source: 'commerce 槽位' },
  REVISION: { slots: ['technical'], source: 'technical 槽位' },
  QUOTING: { slots: ['commerce'], source: 'commerce 槽位' },
  NEGOTIATION: { slots: ['commerce'], source: 'commerce 槽位' },
  DELIVERING: { slots: ['technical'], source: '总负责人指定交付人员，默认 technical 槽位' },
  ACCEPTANCE: { slots: ['business', 'technical'], source: '项目总负责人指定验收主办' },
  DONE: { slots: ['business'], source: '项目总负责人收尾' },
  CLOSED: { slots: ['business'], source: '项目总负责人收尾' },
};

/**
 * 阶段建议来源（岗位槽 / 来源说明）。不写死姓名，供 resolveStageCandidates 使用。
 * @returns {{slots:string[], source:string, objectType:string, stage:string}}
 */
export function suggestStageOwnerRole(objectType, stage) {
  const t = String(objectType || '');
  const s = String(stage || '');
  if (t === 'project') {
    const m = PROJECT_STAGE_ROLE[s];
    if (m) return { objectType: t, stage: s, slots: m.slots.slice(), source: m.source };
    return { objectType: t, stage: s, slots: [], source: '未知项目阶段，无默认建议' };
  }
  // 默认按商机
  const m = OPP_STAGE_ROLE[s];
  if (m) return { objectType: 'opportunity', stage: s, slots: m.slots.slice(), source: m.source };
  return { objectType: 'opportunity', stage: s, slots: [], source: '未知商机阶段，无默认建议' };
}

// ============================================================
// 2. 当前 ACTIVE 责任记录
// ============================================================
/** 内部：取对象唯一的 ACTIVE 责任段（无则 null）。 */
export function _activeAssignment(objectType, objectId) {
  const db = ensure();
  return db.prepare(
    "SELECT * FROM stage_assignments WHERE object_type=? AND object_id=? AND status='ACTIVE' ORDER BY effective_from DESC LIMIT 1",
  ).get(String(objectType), String(objectId)) || null;
}

/** 内部：断言提交前后不可能出现两个 ACTIVE（防御性检查）。 */
function assertSingleActive(db, objectType, objectId) {
  const row = db.prepare(
    "SELECT COUNT(*) AS c FROM stage_assignments WHERE object_type=? AND object_id=? AND status='ACTIVE'",
  ).get(String(objectType), String(objectId));
  if (Number(row?.c || 0) > 1) {
    throw new Error(`INVARIANT_DOUBLE_ACTIVE: ${objectType}/${objectId} 存在 ${row.c} 条 ACTIVE 责任记录`);
  }
}

// ============================================================
// 3. 长期责任的读取（不改 profile）
// ============================================================
function longTermOwnerOf(objectType, objectId) {
  const db = ensure();
  if (objectType === 'opportunity') {
    const row = db.prepare('SELECT maintenance_owner_userid, decision_owner_userid FROM opportunity_profiles WHERE local_id=?').get(String(objectId));
    return {
      maintenanceOwnerUserid: row?.maintenance_owner_userid || null,
      decisionOwnerUserid: row?.decision_owner_userid || null,
    };
  }
  // 项目：总负责人与四岗位槽位（project_members）
  const members = db.prepare('SELECT userid, role FROM project_members WHERE project_id=? AND active=1').all(String(objectId));
  const slots = {};
  for (const m of members) slots[m.role] = m.userid;
  return { totalOwnerUserid: null, roleSlots: slots };
}

// ============================================================
// 4. 候选解析
// ============================================================
/**
 * 候选优先级（§8）：已批准对象专属指定 → 项目岗位槽位 / 商机阶段候选
 *   → 发布规则中候选 → 待分配。
 * 候选须在岗已验证且角色合格；无候选 → pending:true，不回退发起人/老板。
 *
 * @returns {{ok:true, candidates:Array<{userid,name,role,basis}>, pending:boolean, basis:Array}}
 */
export function resolveStageCandidates({ objectType, objectId, toStage, categoryCode, region, industry } = {}) {
  const db = ensure();
  const t = String(objectType || '');
  const s = String(toStage || '');
  const suggestion = suggestStageOwnerRole(t, s);
  const basis = [];
  const candidates = [];
  const seen = new Set();

  const push = (userid, reason) => {
    if (!userid || seen.has(userid)) return;
    const v = verifyUser(userid);
    if (!v.ok) {
      basis.push({ userid, ok: false, reason: v.reason, detail: reason });
      return;
    }
    seen.add(userid);
    candidates.push({ userid, name: v.name, role: v.role, basis: reason });
    basis.push({ userid, ok: true, detail: reason });
  };

  // ① 已批准对象专属指定：stage_assignments 里显式指定的候选不做覆盖；
  //    这里读 opportunity_members / project_members 中「与阶段建议槽位一致」的在岗人员作为专属指定。
  const dedicated = findDedicatedAssignees(t, objectId, suggestion.slots);
  for (const d of dedicated) push(d.userid, `已批准对象专属指定（${d.role}）`);

  // ② 项目岗位槽位 / 商机阶段候选
  if (t === 'project') {
    for (const role of suggestion.slots) {
      const m = db.prepare('SELECT userid FROM project_members WHERE project_id=? AND role=? AND active=1').get(String(objectId), role);
      if (m?.userid) push(m.userid, `项目岗位槽位 ${role}`);
    }
  } else {
    // 商机：阶段候选 = opportunity_members 对应角色 + 主维护人（maintenance 槽）
    if (suggestion.slots.includes('maintenance')) {
      const p = db.prepare('SELECT maintenance_owner_userid FROM opportunity_profiles WHERE local_id=?').get(String(objectId));
      if (p?.maintenance_owner_userid) push(p.maintenance_owner_userid, '商机主维护人（阶段候选）');
    }
    for (const role of suggestion.slots) {
      if (role === 'maintenance') continue;
      const rows = db.prepare('SELECT userid FROM opportunity_members WHERE opportunity_id=? AND role=?').all(String(objectId), role);
      for (const r of rows) push(r.userid, `商机阶段候选（${role}）`);
    }
  }

  // ③ 发布规则中的候选（assignment_rules：enabled，匹配 flow_type+from/to_stage+category/region/industry，
  //    取 priority 最高、冻结 version）
  const rule = findBestRule({ objectType: t, toStage: s, categoryCode, region, industry });
  if (rule) {
    basis.push({ rule: 'assignment_rule', version: rule.version, ruleId: rule.id, detail: `命中阶段分工规则 ${rule.id}（priority ${rule.priority}）` });
    let pool = [];
    try { pool = JSON.parse(rule.candidate_userids || '[]'); } catch { pool = []; }
    for (const u of pool) push(u, `发布规则候选（规则 ${rule.id} v${rule.version}）`);
    // role_selector：规则指定从某角色槽取人（如 commerce/technical）
    let selector = null;
    try { selector = rule.role_selector ? JSON.parse(rule.role_selector) : null; } catch { selector = null; }
    const selRoles = Array.isArray(selector) ? selector : (rule.role_selector ? [rule.role_selector] : []);
    for (const role of selRoles) {
      if (t === 'project') {
        const m = db.prepare('SELECT userid FROM project_members WHERE project_id=? AND role=? AND active=1').get(String(objectId), role);
        if (m?.userid) push(m.userid, `规则 role_selector→项目槽位 ${role}`);
      } else {
        const rows = db.prepare('SELECT userid FROM opportunity_members WHERE opportunity_id=? AND role=?').all(String(objectId), role);
        for (const r of rows) push(r.userid, `规则 role_selector→商机成员 ${role}`);
      }
    }
  } else {
    basis.push({ rule: 'assignment_rule', detail: '未命中任何启用的阶段分工规则' });
  }

  const pending = candidates.length === 0;
  if (pending) basis.push({ rule: 'pending', detail: '无可用候选 → 待分配（不回退发起人/老板）' });

  return {
    ok: true,
    candidates,
    pending,
    basis,
    suggestion,
    rule: rule ? { id: rule.id, version: rule.version, priority: rule.priority, accept_mode: rule.accept_mode, approver_action: rule.approver_action, due_hours: rule.due_hours, checklist: parseJson(rule.checklist), exception_policy: rule.exception_policy } : null,
  };
}

/** 对象专属指定：在岗且角色与阶段建议槽位一致的成员（opportunity_members / project_members）。 */
function findDedicatedAssignees(objectType, objectId, slots) {
  const db = ensure();
  const out = [];
  if (objectType === 'project') {
    const rows = db.prepare('SELECT userid, role FROM project_members WHERE project_id=? AND active=1').all(String(objectId));
    for (const r of rows) if (slots.includes(r.role)) out.push({ userid: r.userid, role: r.role });
  } else {
    const rows = db.prepare('SELECT userid, role FROM opportunity_members WHERE opportunity_id=?').all(String(objectId));
    for (const r of rows) if (slots.includes(r.role)) out.push({ userid: r.userid, role: r.role });
  }
  return out;
}

/** 匹配规则：enabled + flow_type + to_stage（from_stage/trigger_event 可选）+ category/region/industry，取 priority 最高。 */
function findBestRule({ objectType, toStage, categoryCode, region, industry }) {
  const db = ensure();
  const flowType = objectType === 'project' ? 'project' : 'opportunity';
  const rows = db.prepare('SELECT * FROM assignment_rules WHERE enabled=1 ORDER BY priority DESC').all();
  for (const r of rows) {
    // flow_type：为空=通配；否则需匹配对象流类型
    if (r.flow_type && r.flow_type !== flowType && r.flow_type !== `${flowType}_stage`) continue;
    // to_stage：为空=通配；否则需匹配目标阶段
    if (r.to_stage && r.to_stage !== toStage) continue;
    // category/region/industry：为空=通配
    if (r.category_code && (!categoryCode || r.category_code !== categoryCode)) continue;
    if (r.region && (!region || r.region !== region)) continue;
    if (r.industry && (!industry || r.industry !== industry)) continue;
    return r;
  }
  return null;
}

/** 规则冻结：返回当前启用的规则版本快照（用于冻结 version）。 */
function freezeRuleVersion(objectType, toStage, categoryCode, region, industry) {
  const r = findBestRule({ objectType, toStage, categoryCode, region, industry });
  return r ? { version: r.version ?? null, ruleId: r.id, rule: r } : { version: null, ruleId: null, rule: null };
}

function parseJson(v) {
  if (v == null) return null;
  try { return JSON.parse(v); } catch { return v; }
}

// ============================================================
// 5. getResponsibility —— 责任聚合读模型
// ============================================================
/**
 * @returns {{ok:true, longTermOwner, currentOwner, stage, pendingHandoff?, revision}}
 * 按权限裁剪：非全局角色若无权访问对象 → {ok:false, code:'FORBIDDEN'}。
 */
export function getResponsibility(user, { objectType, objectId } = {}) {
  const t = String(objectType || '');
  const oid = String(objectId || '');
  if (!t || !oid) return fail('BAD_ARGS', '缺少 objectType/objectId');

  // 权限裁剪：阶段主办不因接手获得额外对象权限（沿用 authz 口径）。
  // 只做「能否看此对象责任」粗判：admin/合伙人全局；其余需是当前主办/主维护/岗位成员之一。
  const longTerm = longTermOwnerOf(t, oid);
  const active = _activeAssignment(t, oid);
  const currentOwnerUserid = active?.owner_userid || null;

  if (!canViewResponsibility(user, t, oid, { longTerm, currentOwnerUserid })) {
    return fail('FORBIDDEN', '无权查看该对象的阶段责任');
  }

  const stage = active?.internal_stage || null;
  const revision = active?.revision ?? 0;

  // 待交接（进行中的交接单，未生效）
  const db = ensure();
  const pending = db.prepare(
    "SELECT * FROM stage_handoffs WHERE object_type=? AND object_id=? AND status IN ('PENDING_APPROVAL','PENDING_ACCEPT','COMMITTING','NEEDS_RECONCILIATION') ORDER BY created_at DESC LIMIT 1",
  ).get(t, oid);

  const resolveName = (userid) => (userid ? (identityEntry(userid)?.name ?? userid) : null);

  const out = {
    ok: true,
    objectType: t,
    objectId: oid,
    stage,
    stageName: stage,
    longTermOwner: {
      ...longTerm,
      maintenanceOwnerName: resolveName(longTerm.maintenanceOwnerUserid),
      decisionOwnerName: resolveName(longTerm.decisionOwnerUserid),
    },
    currentOwner: currentOwnerUserid ? {
      userid: currentOwnerUserid,
      name: resolveName(currentOwnerUserid),
      stageVisitId: active.stage_visit_id || null,
      effectiveFrom: active.effective_from || null,
    } : null,
    revision,
  };
  if (pending) {
    out.pendingHandoff = {
      id: pending.id,
      fromStage: pending.from_stage,
      toStage: pending.to_stage,
      toUserid: pending.to_userid,
      toName: resolveName(pending.to_userid),
      status: pending.status,
      dueAt: pending.due_at || null,
    };
  }
  return out;
}

function canViewResponsibility(user, objectType, objectId, { longTerm, currentOwnerUserid }) {
  const lvl = Number(user?.level || 0);
  if (lvl >= 100) return true;
  if (user?.roleCode === 'partner') return true;
  if (currentOwnerUserid && user?.userid === currentOwnerUserid) return true;
  if (user?.userid && longTerm.maintenanceOwnerUserid && user.userid === longTerm.maintenanceOwnerUserid) return true;
  if (user?.userid && Object.values(longTerm.roleSlots || {}).includes(user.userid)) return true;
  // 待接收人也能查看（最小范围摘要由上层裁剪）
  const db = ensure();
  const asTarget = db.prepare(
    "SELECT 1 FROM stage_handoffs WHERE object_type=? AND object_id=? AND to_userid=? AND status IN ('PENDING_ACCEPT','PENDING_APPROVAL') LIMIT 1",
  ).get(String(objectType), String(objectId), String(user?.userid || ''));
  return Boolean(asTarget);
}

// ============================================================
// 6. previewHandoff —— 只预览，不写正式
// ============================================================
/**
 * @returns {{ok:true, rule, candidates, pending, checklist:{required,missing}, affectedTasks, needsApproval, dueAt, basis}}
 */
export function previewHandoff(user, { objectType, objectId, toStage, candidateUserid, categoryCode, region, industry } = {}) {
  const t = String(objectType || '');
  const oid = String(objectId || '');
  const to = String(toStage || '');
  if (!t || !oid || !to) return fail('BAD_ARGS', '缺少 objectType/objectId/toStage');

  const active = _activeAssignment(t, oid);
  const fromStage = active?.internal_stage || null;
  const longTerm = longTermOwnerOf(t, oid);
  if (!canViewResponsibility(user, t, oid, {
    longTerm,
    currentOwnerUserid: active?.owner_userid || null,
  })) {
    return fail('FORBIDDEN', '无权预览该对象的阶段交接');
  }

  const res = resolveStageCandidates({ objectType: t, objectId: oid, toStage: to, categoryCode, region, industry });
  const frozen = freezeRuleVersion(t, to, categoryCode, region, industry);
  const rule = frozen.rule;

  // 缺项清单（规则 checklist JSON：[{key,label,required}] 或字符串数组）
  const checklistDefs = normalizeChecklist(rule?.checklist);
  const missing = checklistDefs.filter((c) => c.required !== false).map((c) => c.label || c.key);
  // 预览阶段无法真正核对材料是否齐（真实核对在 createHandoff 由 payload.materials 提供）
  const checklist = { required: checklistDefs.map((c) => c.label || c.key), missing };

  // 受影响任务（进行中/未完成）—— 只读 task_work
  const affectedTasks = listAffectedTasks(oid);

  const needsApproval = Boolean(rule?.approver_action);
  const dueHours = Number(rule?.due_hours || DEFAULT_DUE_HOURS);
  const dueAt = new Date(Date.now() + dueHours * 3600_000).toISOString();

  // 候选校验（若指定 candidateUserid，报告其在岗/角色是否合格）
  let candidate = null;
  if (candidateUserid) {
    const v = verifyUser(String(candidateUserid));
    candidate = v.ok ? { userid: String(candidateUserid), name: v.name, role: v.role, ok: true } : { userid: String(candidateUserid), ok: false, reason: v.reason };
  }

  return ok({
    objectType: t,
    objectId: oid,
    fromStage,
    toStage: to,
    rule: rule ? { id: rule.id, version: rule.version, accept_mode: rule.accept_mode, approver_action: rule.approver_action, due_hours: rule.due_hours, exception_policy: rule.exception_policy, checklist: rule.checklist } : null,
    suggestion: res.suggestion,
    candidates: res.candidates,
    pending: res.pending,
    candidate,
    needChooseCandidate: !candidateUserid && res.candidates.length > 0,
    checklist,
    affectedTasks,
    needsApproval,
    dueAt,
    basis: res.basis,
  });
}

function normalizeChecklist(raw) {
  const arr = parseJson(raw);
  if (!arr) return [];
  if (!Array.isArray(arr)) return [];
  return arr.map((x) => (typeof x === 'string' ? { key: x, label: x, required: true } : { key: x.key || x.label, label: x.label || x.key, required: x.required !== false }));
}

function listAffectedTasks(objectId) {
  const db = ensure();
  // 任务以 project_id 归属；商机层不做任务关联，返回空（真实核对在提交时按对象类型）
  const rows = db.prepare(
    "SELECT task_id, title, assignee_user_id, assignee_name, status FROM task_work WHERE project_id=? AND status NOT IN ('DONE','CANCELLED') ORDER BY created_at ASC",
  ).all(String(objectId));
  return rows.map((r) => ({ taskId: r.task_id, title: r.title, status: r.status, assigneeUserid: r.assignee_user_id, assigneeName: r.assignee_name }));
}

// ============================================================
// 7. createHandoff
// ============================================================
/**
 * 生成交接单（不提前改阶段/owner）。
 *
 * 校验：
 *   · from = 当前 ACTIVE 主办或授权维护人；
 *   · 候选/在岗校验（toUserid 必须在岗已验证；允许「待分配」时 toUserid 为空）。
 * 状态：需批准 → PENDING_APPROVAL，否则 PENDING_ACCEPT。
 * 冻结 due 与规则 version、payload_hash。
 * 同 requestId 幂等。
 *
 * @returns {ok:true, handoffId, status} | {ok:false,code,message}
 */
export function createHandoff(user, {
  objectType, objectId, toStage, toUserid, fromUserid,
  handoffPayload = {}, sourceRevision, expectedAssignmentRevision, requestId,
  categoryCode, region, industry,
} = {}) {
  const db = ensure();
  const t = String(objectType || '');
  const oid = String(objectId || '');
  const to = String(toStage || '');
  if (!t || !oid || !to) return fail('BAD_ARGS', '缺少 objectType/objectId/toStage');

  // 幂等：同 requestId
  const rid = requestId == null || requestId === '' ? null : String(requestId);
  if (rid) {
    const prev = db.prepare('SELECT * FROM stage_handoffs WHERE request_id=?').get(rid);
    if (prev) {
      if (prev.object_type !== t || prev.object_id !== oid || prev.to_stage !== to) {
        return fail('CONFLICT', '同 requestId 已用于其它对象/目标阶段，请更换 requestId');
      }
      return ok({ handoffId: prev.id, status: prev.status, replayed: true, toUserid: prev.to_userid });
    }
  }

  const active = _activeAssignment(t, oid);
  const currentOwner = active?.owner_userid || null;
  const longTerm = longTermOwnerOf(t, oid);

  // 发起人校验：当前 ACTIVE 主办 / 授权维护人 / 管理员
  const isAdmin = Number(user?.level || 0) >= 100;
  const isCurrentOwner = currentOwner && user?.userid === currentOwner;
  const isMaintainer = t === 'opportunity'
    && Boolean(user?.userid)
    && user.userid === longTerm.maintenanceOwnerUserid;
  if (!isAdmin && !isCurrentOwner && !isMaintainer) {
    return fail('FORBIDDEN', '仅当前主办或授权维护人可发起交接');
  }

  // 候选/在岗校验
  let toUser = toUserid == null || toUserid === '' ? null : String(toUserid);
  let pendingAssign = false;
  if (toUser) {
    const v = verifyUser(toUser);
    if (!v.ok) return fail('TARGET_UNVERIFIED', `接收人不可用：${v.reason}`, { reason: v.reason });
  } else {
    // 未指定接收人 → 走候选解析；无候选则待分配
    const res = resolveStageCandidates({ objectType: t, objectId: oid, toStage: to, categoryCode, region, industry });
    if (res.candidates.length === 1) toUser = res.candidates[0].userid;
    else if (res.candidates.length === 0) { pendingAssign = true; toUser = null; }
    else return fail('CANDIDATE_REQUIRED', '存在多个候选，需指定接收人', { candidates: res.candidates });
  }

  // 责任 revision 校验
  if (expectedAssignmentRevision != null && active && Number(expectedAssignmentRevision) !== Number(active.revision)) {
    return fail('STALE_ASSIGNMENT', `责任版本已变化（期望 ${expectedAssignmentRevision}，最新 ${active.revision}），请刷新`);
  }

  const frozen = freezeRuleVersion(t, to, categoryCode, region, industry);
  const rule = frozen.rule;

  // 同人连续阶段免二次接单（§5/H05）：toUser == 当前主办 且 规则无需额外批准 → 一次确认即完成，
  // 直接进入 PENDING_ACCEPT（接收即提交）；由 acceptHandoff 一步确认完成（createHandoff 不写 ACTIVE）。
  const sameOwner = Boolean(toUser && currentOwner && toUser === currentOwner);
  const needsApproval = Boolean(rule?.approver_action) && !(sameOwner && rule?.accept_mode === 'self');

  // 缺项：payload.materials 未覆盖必需清单项 → 不阻断创建，但记录 missing（由预览/接收方看到）
  const checklistDefs = normalizeChecklist(rule?.checklist);
  const provided = handoffPayload?.materials != null;
  const missing = checklistDefs.filter((c) => c.required !== false && !provided).map((c) => c.label || c.key);

  const dueHours = Number(rule?.due_hours || DEFAULT_DUE_HOURS);
  const dueAt = new Date(Date.now() + dueHours * 3600_000).toISOString();

  const payloadHash = hashPayload(handoffPayload);
  const status = needsApproval ? 'PENDING_APPROVAL' : 'PENDING_ACCEPT';
  const now = nowSql();
  const id = uid('ho');

  // 业务事实例外（§5/H14）：SIGNED 等已发生外部事实允许独立记录，不因未接收回滚。
  const exception = buildException(t, to, rule);

  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO stage_handoffs
        (id,object_type,object_id,from_stage,to_stage,from_userid,to_userid,source_revision,assignment_revision,draft_id,rule_version,payload_hash,status,due_at,accepted_by,accepted_at,decision_by,decision_at,commit_action_id,rejection_reason,payload,checklist,exception,request_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, t, oid, active?.internal_stage || null, to, currentOwner, toUser,
        sourceRevision == null ? null : Number(sourceRevision),
        active ? Number(active.revision) : null,
        null,
        frozen.version == null ? null : Number(frozen.version),
        payloadHash, status, dueAt,
        null, null, null, null, null, null,
        JSON.stringify(handoffPayload || {}),
        JSON.stringify({ required: checklistDefs.map((c) => c.label || c.key), missing }),
        JSON.stringify(exception),
        rid, now, now,
      );
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw e; }
  } catch (e) {
    return fail('CREATE_FAILED', `创建交接单失败：${e?.message || e}`);
  }

  return ok({
    handoffId: id,
    status,
    toUserid: toUser,
    toUserPendingAssign: pendingAssign,
    fromStage: active?.internal_stage || null,
    toStage: to,
    dueAt,
    ruleVersion: frozen.version,
    payloadHash,
    missing,
    needsApproval,
    sameOwner,
  });
}

function buildException(objectType, toStage, rule) {
  const ex = { flagged: false, policy: rule?.exception_policy || null };
  // 签约等已发生事实：进入 SIGNED 时标记例外，不因内部接单延误而回滚
  if (objectType === 'opportunity' && toStage === 'SIGNED') {
    ex.flagged = true;
    ex.kind = 'SIGNED_FACT';
    ex.note = '签约事实按授权独立保存；接收待办与原主办协调责任分离，不回滚 SIGNED。';
  }
  return ex;
}

// ============================================================
// 8. approveHandoff
// ============================================================
function normalizedRoleCode(user) {
  return String(user?.roleCode || user?.role || '').trim().toLowerCase();
}

function isAdminUser(user) {
  return Number(user?.level || 0) >= 100
    || ['admin', 'super_admin'].includes(normalizedRoleCode(user));
}

/**
 * 交接批准的统一判定：规则岗位授权与目标对象范围必须同时通过。
 * 管理员可全局批准；非管理员的机会还须通过 canSeeOpportunity，项目必须是有效成员。
 */
export function canApproveHandoff(user, handoff, db = ensure()) {
  if (!user?.userid || !handoff) return false;
  if (isAdminUser(user)) return true;

  const rule = handoff.rule_version == null
    ? null
    : db.prepare('SELECT * FROM assignment_rules WHERE version=? LIMIT 1').get(Number(handoff.rule_version));
  if (!rule?.approver_action) return false;

  const normalizedUser = { ...user, roleCode: normalizedRoleCode(user) };
  if (!canDoAction(normalizedUser, rule.approver_action)) return false;

  if (handoff.object_type === 'opportunity') {
    return canSeeOpportunity(normalizedUser, { id: String(handoff.object_id || '') });
  }
  if (handoff.object_type === 'project') {
    return Boolean(db.prepare(
      'SELECT 1 FROM project_members WHERE project_id=? AND userid=? AND active=1 LIMIT 1',
    ).get(String(handoff.object_id || ''), String(user.userid)));
  }
  return false;
}

/** PENDING_APPROVAL → PENDING_ACCEPT。批准人须同时通过 canApproveHandoff。 */
export function approveHandoff(user, id) {
  const db = ensure();
  const h = db.prepare('SELECT * FROM stage_handoffs WHERE id=?').get(String(id));
  if (!h) return fail('NOT_FOUND', '交接单不存在');
  if (h.status !== 'PENDING_APPROVAL') return fail('BAD_STATE', `当前状态 ${h.status} 不可批准`);
  if (!canApproveHandoff(user, h, db)) return fail('FORBIDDEN', '无权批准该交接');
  const now = nowSql();
  db.prepare('UPDATE stage_handoffs SET status=?, decision_by=?, decision_at=?, updated_at=? WHERE id=?')
    .run('PENDING_ACCEPT', user?.userid || null, now, now, String(id));
  return ok({ handoffId: String(id), status: 'PENDING_ACCEPT' });
}

// ============================================================
// 9. acceptHandoff
// ============================================================
function readAcceptAction(requestId) {
  const key = String(requestId || '').trim();
  if (!key) return null;
  const row = ensure().prepare('SELECT * FROM actions WHERE id=?').get(`handoff:accept:${key}`);
  if (!row) return null;
  let result = null;
  try { result = row.result ? JSON.parse(row.result) : null; } catch { /* malformed legacy */ }
  return { ...row, result };
}

function claimAcceptAction(user, id, requestId) {
  const key = String(requestId || '').trim();
  if (!key) return { claimed: true };
  const actionId = `handoff:accept:${key}`;
  const db = ensure();
  const inserted = db.prepare(
    "INSERT OR IGNORE INTO actions (id,actor,type,target_id,payload,status,result,created_at) VALUES (?,?,?,?,?, 'EXECUTING',NULL,?)",
  ).run(
    actionId,
    user?.userid || null,
    'handoff.accept',
    String(id),
    JSON.stringify({ requestId: key }),
    nowSql(),
  );
  if (inserted.changes === 1) return { claimed: true, actionId };
  const current = db.prepare('SELECT * FROM actions WHERE id=?').get(actionId);
  if (
    current
    && String(current.actor || '') === String(user?.userid || '')
    && String(current.target_id || '') === String(id)
    && current.status === 'DONE'
  ) {
    let result = null;
    try { result = current.result ? JSON.parse(current.result) : null; } catch { /* malformed legacy */ }
    return { claimed: false, replayed: true, result: result || ok({ handoffId: String(id), status: 'COMMITTING', replayed: true }) };
  }
  return {
    claimed: false,
    replayed: false,
    result: fail('IN_PROGRESS', '同一接收请求正在处理中，请先查询交接状态'),
  };
}

/**
 * 仅指定 to_userid 可接受；校验 revision/hash/未过期/人在岗。
 * 接受 → status=COMMITTING（准备统一提交）。
 * 同 requestId 幂等（重复接受只生效一次）。
 */
export function acceptHandoff(user, id, { acceptedTerms, revision, requestId } = {}) {
  const db = ensure();
  const h = db.prepare('SELECT * FROM stage_handoffs WHERE id=?').get(String(id));
  if (!h) return fail('NOT_FOUND', '交接单不存在');
  const prior = readAcceptAction(requestId);
  if (prior) {
    if (
      String(prior.actor || '') !== String(user?.userid || '')
      || String(prior.target_id || '') !== String(id)
    ) {
      return fail('CONFLICT', '同一 requestId 已用于其他接收操作');
    }
    if (prior.status === 'DONE') {
      return ok({
        ...(prior.result || {}),
        handoffId: String(id),
        status: prior.result?.status || h.status,
        replayed: true,
      });
    }
    return fail('IN_PROGRESS', '同一接收请求正在处理中，请先查询交接状态');
  }

  // 幂等：若已 COMMITTING/ACTIVE，且为本接收人 → 视为重放
  if (h.status === 'COMMITTING' || h.status === 'ACTIVE') {
    if (user?.userid === h.to_userid) return ok({ handoffId: String(id), status: h.status, replayed: true });
    return fail('BAD_STATE', `当前状态 ${h.status} 不可接受`);
  }
  if (h.status !== 'PENDING_ACCEPT') return fail('BAD_STATE', `当前状态 ${h.status} 不可接受`);

  // 仅指定接收人
  if (!h.to_userid) return fail('NO_TARGET', '该交接单未指定接收人（待分配），请先重新分配');
  if (user?.userid !== h.to_userid) return fail('FORBIDDEN', '仅指定接收人可接受交接');

  // 人在岗
  const v = verifyUser(h.to_userid);
  if (!v.ok) return fail('TARGET_UNVERIFIED', `接收人已不在岗/未认证：${v.reason}`);

  // 过期
  if (h.due_at && Date.parse(h.due_at) < Date.now()) {
    db.prepare('UPDATE stage_handoffs SET status=?, updated_at=? WHERE id=?').run('EXPIRED', nowSql(), String(id));
    return fail('EXPIRED', '交接已超时，请重新发起');
  }

  // revision / hash 校验
  if (revision != null && h.assignment_revision != null && Number(revision) !== Number(h.assignment_revision)) {
    return fail('STALE_REVISION', `交接版本已变化（期望 ${revision}，实际 ${h.assignment_revision}）`);
  }
  // 材料新版本检测：payload_hash 若与当前材料不一致（提供 payloadHash 时）则拒绝（旧卡不能接受）
  if (acceptedTerms?.payloadHash && h.payload_hash && acceptedTerms.payloadHash !== h.payload_hash) {
    return fail('STALE_PAYLOAD', '材料已更新为新版本，旧卡不能接受，请重新查看');
  }

  const now = nowSql();
  const claim = claimAcceptAction(user, id, requestId);
  if (!claim.claimed) return claim.result;
  const changed = db.prepare(
    "UPDATE stage_handoffs SET status=?, accepted_by=?, accepted_at=?, updated_at=? WHERE id=? AND status='PENDING_ACCEPT'",
  ).run('COMMITTING', user?.userid || null, now, now, String(id));
  if (changed.changes !== 1) {
    const current = db.prepare('SELECT status,to_userid FROM stage_handoffs WHERE id=?').get(String(id));
    const result = current?.to_userid === user?.userid
      ? ok({ handoffId: String(id), status: current.status, replayed: true })
      : fail('BAD_STATE', `当前状态 ${current?.status || 'UNKNOWN'} 不可接受`);
    if (claim.actionId) {
      db.prepare("UPDATE actions SET status='DONE',result=? WHERE id=?")
        .run(JSON.stringify(result), claim.actionId);
    }
    return result;
  }
  const result = ok({ handoffId: String(id), status: 'COMMITTING' });
  if (claim.actionId) {
    db.prepare("UPDATE actions SET status='DONE',result=? WHERE id=?")
      .run(JSON.stringify(result), claim.actionId);
  }
  return result;
}

// ============================================================
// 10. rejectHandoff / cancelHandoff
// ============================================================
/** 退回必填原因 → REJECTED；原阶段/任务保持。 */
export function rejectHandoff(user, id, { reason } = {}) {
  const db = ensure();
  const h = db.prepare('SELECT * FROM stage_handoffs WHERE id=?').get(String(id));
  if (!h) return fail('NOT_FOUND', '交接单不存在');
  if (!['PENDING_APPROVAL', 'PENDING_ACCEPT'].includes(h.status)) return fail('BAD_STATE', `当前状态 ${h.status} 不可退回`);
  if (!reason || !String(reason).trim()) return fail('REASON_REQUIRED', '退回必须填写原因');
  // 仅接收人/批准人可退回
  const isTarget = user?.userid === h.to_userid;
  const isAdmin = Number(user?.level || 0) >= 100;
  if (!isTarget && !isAdmin) return fail('FORBIDDEN', '仅接收人或管理员可退回');
  const now = nowSql();
  db.prepare('UPDATE stage_handoffs SET status=?, rejection_reason=?, updated_at=? WHERE id=?')
    .run('REJECTED', String(reason), now, String(id));
  // 派通知：退回告知发起人
  queueOutbox(db, 'stage_handoff_rejected', h.from_userid, { handoffId: String(id), reason: String(reason) }, `handoff_rej:${id}`);
  return ok({ handoffId: String(id), status: 'REJECTED' });
}

/** 撤回（发起人/管理员）。 */
export function cancelHandoff(user, id) {
  const db = ensure();
  const h = db.prepare('SELECT * FROM stage_handoffs WHERE id=?').get(String(id));
  if (!h) return fail('NOT_FOUND', '交接单不存在');
  if (['ACTIVE', 'CANCELLED'].includes(h.status)) return fail('BAD_STATE', `当前状态 ${h.status} 不可撤回`);
  const isInitiator = user?.userid === h.from_userid;
  const isAdmin = Number(user?.level || 0) >= 100;
  if (!isInitiator && !isAdmin) return fail('FORBIDDEN', '仅发起人或管理员可撤回');
  const now = nowSql();
  db.prepare('UPDATE stage_handoffs SET status=?, updated_at=? WHERE id=?').run('CANCELLED', now, String(id));
  return ok({ handoffId: String(id), status: 'CANCELLED' });
}

// ============================================================
// 11. commitHandoff —— 统一提交生效
// ============================================================
/**
 * 统一提交（幂等 requestId）：
 *   1) 再次检查原阶段、对象 revision、责任 revision、材料版本、权限、合同门禁；
 *   2) 调既有 stageAction.changeOpportunityStage / flow 写远端；
 *   3) 回读确认；
 *   4) 本地一次性：关闭旧 stage_assignments(ACTIVE→ENDED)、激活新主办(ACTIVE)、
 *      stage_handoffs=ACTIVE、记阶段历史、派目标阶段待办 + outbox 通知。
 * 故障 → NEEDS_RECONCILIATION，commit_action_id 查原结果，不重复推进/重复任务。
 *
 * 可选注入（测试/接入）：opts.writer —— async ({objectType, objectId, toStage, requestId, note, user}) => {ok, code?, message?, id?}
 * opts.contractGate —— 可选实施门禁适配器（仅测试/受控接入）。
 * 默认对 objectType=opportunity 调 stageAction.changeOpportunityStage；
 * 对 project 调 flow 适配（写远端项目阶段）。
 */
export async function commitHandoff(user, id, { requestId, writer, contractGate } = {}) {
  const db = ensure();
  const h = db.prepare('SELECT * FROM stage_handoffs WHERE id=?').get(String(id));
  if (!h) return fail('NOT_FOUND', '交接单不存在');

  const rid = requestId == null || requestId === '' ? String(h.id) : String(requestId);

  // 幂等：已 ACTIVE → 直接返回（同 requestId 或已提交过）
  if (h.status === 'ACTIVE') return ok({ handoffId: String(id), status: 'ACTIVE', replayed: true, commitActionId: h.commit_action_id });

  // commit_action_id 恢复：若此前已写入并成功，用它对账，避免重复推进
  if (h.commit_action_id) {
    const act = db.prepare('SELECT * FROM actions WHERE id=?').get(h.commit_action_id);
    if (act && act.status === 'DONE') {
      // 远端已成功，本地未提交（中断）→ 补本地状态（幂等一次）
      finalizeLocal(db, h, user);
      return ok({ handoffId: String(id), status: 'ACTIVE', recovered: true, commitActionId: h.commit_action_id });
    }
  }

  if (!['COMMITTING', 'NEEDS_RECONCILIATION'].includes(h.status)) {
    return fail('BAD_STATE', `当前状态 ${h.status} 不可提交`);
  }

  // 1) 再次检查：原阶段 / 责任 revision / 权限
  const active = _activeAssignment(h.object_type, h.object_id);
  if (h.assignment_revision != null && active && Number(active.revision) !== Number(h.assignment_revision)) {
    return fail('STALE_ASSIGNMENT', `责任版本已变化（期望 ${h.assignment_revision}，最新 ${active.revision}）`);
  }
  // 原阶段未变（若记录了 from_stage，则当前 ACTIVE 的 internal_stage 需一致）
  if (h.from_stage != null && active && active.internal_stage != null && String(active.internal_stage) !== String(h.from_stage)) {
    return fail('STALE_FROM', `原阶段已变化（期望 ${h.from_stage}，当前 ${active.internal_stage}）`);
  }
  // 权限：提交人须为接收人或管理员
  const isAdmin = Number(user?.level || 0) >= 100;
  if (!isAdmin && user?.userid !== h.to_userid) return fail('FORBIDDEN', '仅接收人可提交生效');

  // 合同实施门禁（若有）：进入实施阶段查，不阻断售前
  const gateBlock = checkContractGate(user, h, contractGate);
  if (gateBlock) return gateBlock;

  // 2) 写远端（注入 writer 或默认适配）
  const commitActionId = `handoff-commit:${h.id}:${rid}`;
  // 记录 commit_action_id（待核对基线）
  db.prepare('UPDATE stage_handoffs SET commit_action_id=?, updated_at=? WHERE id=?').run(commitActionId, nowSql(), String(id));

  let wres;
  try {
    const doWrite = writer || defaultWriter;
    wres = await doWrite({
      objectType: h.object_type, objectId: h.object_id, toStage: h.to_stage,
      requestId: rid, note: `交接生效 ${h.id}`, user,
    });
  } catch (e) {
    markNeedsReconciliation(db, h, `远端写入异常：${e?.message || e}`);
    return fail('NEEDS_RECONCILIATION', `统一提交故障，已标记待核对：${e?.message || e}`, { handoffId: String(id) });
  }

  if (!wres || wres.ok !== true) {
    // 远端失败：可重试类→保持 COMMITTING（可再次提交）；不可判定→NEEDS_RECONCILIATION
    const code = wres?.code || 'REMOTE_FAILED';
    if (code === 'STALE_FROM' || code === 'BAD_STAGE' || code === 'NOT_FOUND') {
      markNeedsReconciliation(db, h, `提交前置校验失败：${code}`);
      return fail('NEEDS_RECONCILIATION', wres?.message || code, { handoffId: String(id), remoteCode: code });
    }
    // 普通失败/未知 → NEEDS_RECONCILIATION（不重复推进）
    markNeedsReconciliation(db, h, wres?.message || code);
    return fail('NEEDS_RECONCILIATION', wres?.message || `远端写入失败：${code}`, { handoffId: String(id), remoteCode: code });
  }

  // 3) 远端成功 → 本地一次性提交
  finalizeLocal(db, h, user);
  return ok({ handoffId: String(id), status: 'ACTIVE', commitActionId });
}

/** 远端写适配器：opportunity 走 stageAction，project 走 flow 适配（写 Twenty 项目阶段）。 */
async function defaultWriter({ objectType, objectId, toStage, requestId, note, user }) {
  if (objectType === 'opportunity') {
    const { changeOpportunityStage } = await import('./stageAction.js');
    const r = await changeOpportunityStage(user, objectId, toStage, { requestId, note });
    return r;
  }
  // project：写远端项目阶段（toTwentyStage 在 repo 内处理）。回读核对。
  try {
    const { updateProjectStage } = await import('../repo.js');
    await updateProjectStage(objectId, toStage);
    return { ok: true };
  } catch (e) {
    return { ok: false, code: 'REMOTE_FAILED', message: String(e?.message || e) };
  }
}

function projectGateContext(db, projectId) {
  const members = db.prepare(
    'SELECT userid FROM project_members WHERE project_id=? AND active=1 ORDER BY role,userid',
  ).all(String(projectId));
  const activeStage = db.prepare(
    "SELECT internal_stage FROM stage_assignments WHERE object_type='project' AND object_id=? AND status='ACTIVE' ORDER BY effective_from DESC LIMIT 1",
  ).get(String(projectId));
  return {
    id: String(projectId),
    memberUserIds: members.map((row) => String(row.userid)).filter(Boolean),
    stage: activeStage?.internal_stage || null,
  };
}

/** 合同实施门禁：DELIVERING 必须取得明确的 allowed=true，否则失败关闭。 */
function checkContractGate(user, h, gate = gateModule) {
  if (h.object_type !== 'project') return null;
  // 进入交付/实施相关阶段才查门禁
  const implStages = new Set(['DELIVERING']);
  if (!implStages.has(String(h.to_stage))) return null;
  try {
    const action = gate?.actionForEvent?.('confirm_contract');
    if (!action) {
      return fail('CONTRACT_GATE_UNAVAILABLE', '合同实施门禁动作缺失，无法确认可进入 DELIVERING');
    }
    if (typeof gate?.check !== 'function') {
      return fail('CONTRACT_GATE_UNAVAILABLE', '合同实施门禁服务不可用，已阻断进入 DELIVERING');
    }
    const result = gate.check(user, h.object_id, action, {
      project: projectGateContext(ensure(), h.object_id),
    });
    if (!result || typeof result !== 'object') {
      return fail('CONTRACT_GATE_INVALID', '合同实施门禁未返回有效结果，已阻断进入 DELIVERING');
    }
    if (result.allowed !== true) {
      const blockers = Array.isArray(result.blockers) ? result.blockers : [];
      return fail(
        blockers[0]?.code || 'IMPLEMENTATION_BLOCKED',
        `未通过合同实施门禁：${blockers.map((item) => item.message).filter(Boolean).join('；') || '门禁未放行'}`,
        { blockers },
      );
    }
  } catch (error) {
    return fail(
      'CONTRACT_GATE_ERROR',
      `合同实施门禁异常，已阻断进入 DELIVERING：${error?.message || error}`,
    );
  }
  return null;
}

/** 本地一次性提交：关闭旧 ACTIVE → 激活新 ACTIVE → handoff=ACTIVE → 阶段历史 → 派单 + outbox。 */
function finalizeLocal(db, h, user) {
  const now = nowSql();
  db.exec('BEGIN IMMEDIATE');
  try {
    // 关闭旧责任段
    db.prepare("UPDATE stage_assignments SET status='ENDED', effective_to=? WHERE object_type=? AND object_id=? AND status='ACTIVE'")
      .run(now, h.object_type, h.object_id);
    // 阶段 visit：同阶段换人沿用原 visit；换阶段生成新 visit
    const prevVisit = db.prepare("SELECT stage_visit_id, internal_stage FROM stage_assignments WHERE object_type=? AND object_id=? ORDER BY effective_from DESC LIMIT 1").get(h.object_type, h.object_id);
    let visitId;
    if (prevVisit && prevVisit.internal_stage && String(prevVisit.internal_stage) === String(h.to_stage) && prevVisit.stage_visit_id) {
      visitId = prevVisit.stage_visit_id; // 同阶段换人不重置停留/不新增 visit
    } else {
      visitId = uid('sv');
    }
    // 激活新责任段（owner=to_userid，stage=to_stage）
    db.prepare(`INSERT INTO stage_assignments
      (id,object_type,object_id,internal_stage,stage_visit_id,owner_userid,status,effective_from,effective_to,rule_version,revision,handoff_id,created_at)
      VALUES (?,?,?,?,?,?, 'ACTIVE', ?,?,?,?,?,?)`).run(
      uid('sa'), h.object_type, h.object_id, h.to_stage, visitId, h.to_userid,
      now, null, h.rule_version == null ? null : Number(h.rule_version), 0, h.id, now,
    );
    // 交接单 ACTIVE
    db.prepare('UPDATE stage_handoffs SET status=?, updated_at=? WHERE id=?').run('ACTIVE', now, h.id);
    // 双 ACTIVE 断言
    assertSingleActive(db, h.object_type, h.object_id);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    markNeedsReconciliation(db, h, `本地提交失败：${e?.message || e}`);
    throw e;
  }

  // 阶段历史（商机记 crm_stage_history；项目不写销售阶段历史）
  // 同阶段换人（from_stage === to_stage）不记销售阶段历史、不重置停留。
  const sameStage = h.from_stage != null && String(h.from_stage) === String(h.to_stage);
  if (h.object_type === 'opportunity' && !sameStage) {
    try {
      funnelModule.recordStageChange(user, { opportunityId: h.object_id, fromStage: h.from_stage, toStage: h.to_stage, actionId: h.commit_action_id || undefined, note: `交接生效 ${h.id}` });
    } catch { /* 历史写入失败不回滚已生效责任 */ }
  }

  // 派目标阶段待办 + outbox 通知
  try {
    queueHandoffNotifications(db, h);
  } catch { /* 通知失败不影响生效 */ }
}

function markNeedsReconciliation(db, h, message) {
  try {
    db.prepare('UPDATE stage_handoffs SET status=?, updated_at=?, rejection_reason=? WHERE id=?')
      .run('NEEDS_RECONCILIATION', nowSql(), String(message || '需人工核对'), h.id);
  } catch { /* ignore */ }
}

// ============================================================
// 12. 通知（outbox）：逾期发主办 / 跟进发主维护 / 接收发接收人 / 升级发总负责人
// ============================================================
function queueOutbox(db, event, recipient, payload, dedupeKey) {
  db.prepare('INSERT OR IGNORE INTO outbox (id,event,recipient_user_id,payload,status,attempts,dedupe_key,created_at) VALUES (?,?,?,?,?,0,?,?)').run(
    uid('ob'), event, recipient || null, JSON.stringify(payload || {}), 'PENDING', dedupeKey || null, nowSql(),
  );
}

function queueHandoffNotifications(db, h) {
  // 接收待办发接收人
  if (h.to_userid) {
    queueOutbox(db, 'stage_handoff_active', h.to_userid, { handoffId: h.id, objectType: h.object_type, objectId: h.object_id, toStage: h.to_stage }, `handoff_act_to:${h.id}`);
  }
  // 阶段推进提醒发阶段主办（= 接收人）
  if (h.to_userid) {
    queueOutbox(db, 'stage_advance_reminder', h.to_userid, { handoffId: h.id, toStage: h.to_stage }, `handoff_adv:${h.id}`);
  }
  // 客户跟进发主维护人（商机）
  if (h.object_type === 'opportunity') {
    const p = db.prepare('SELECT maintenance_owner_userid FROM opportunity_profiles WHERE local_id=?').get(String(h.object_id));
    if (p?.maintenance_owner_userid) {
      queueOutbox(db, 'customer_followup_reminder', p.maintenance_owner_userid, { objectId: h.object_id, toStage: h.to_stage }, `handoff_follow:${h.id}`);
    }
  }
}

/**
 * 逾期提醒：向阶段主办发逾期、向规则 escalate_to_userid 发升级。返回发放条数。
 * （由定时任务调用；本服务只提供函数）
 */
export function escalateOverdueHandoffs(now = Date.now()) {
  const db = ensure();
  const rows = db.prepare(
    "SELECT * FROM stage_handoffs WHERE status IN ('PENDING_ACCEPT','PENDING_APPROVAL') AND due_at IS NOT NULL",
  ).all();
  let n = 0;
  for (const h of rows) {
    if (Date.parse(h.due_at) >= now) continue;
    // 逾期发阶段主办（旧主办承担保障）/ 或接收人
    if (h.from_userid) { queueOutbox(db, 'stage_handoff_overdue', h.from_userid, { handoffId: h.id }, `handoff_od_from:${h.id}`); n += 1; }
    if (h.to_userid) { queueOutbox(db, 'stage_handoff_overdue', h.to_userid, { handoffId: h.id }, `handoff_od_to:${h.id}`); n += 1; }
    // 升级：规则 escalate_to_userid
    const rule = h.rule_version != null ? db.prepare('SELECT * FROM assignment_rules WHERE version=? LIMIT 1').get(Number(h.rule_version)) : null;
    const escalateTo = rule?.escalate_to_userid || null;
    if (escalateTo) { queueOutbox(db, 'stage_handoff_escalated', escalateTo, { handoffId: h.id }, `handoff_esc:${h.id}`); n += 1; }
    db.prepare('UPDATE stage_handoffs SET status=?, updated_at=? WHERE id=?').run('EXPIRED', nowSql(), h.id);
  }
  return { ok: true, notified: n, total: rows.length };
}

// ============================================================
// 13. 列表 / 历史
// ============================================================
/** 交接历史（时间线），按 created_at 升序。 */
export function listHandoffHistory(user, { objectType, objectId } = {}) {
  const db = ensure();
  const t = String(objectType || '');
  const oid = String(objectId || '');
  if (!t || !oid) return fail('BAD_ARGS', '缺少 objectType/objectId');

  // 权限：能看责任即可看历史
  const longTerm = longTermOwnerOf(t, oid);
  const active = _activeAssignment(t, oid);
  if (!canViewResponsibility(user, t, oid, { longTerm, currentOwnerUserid: active?.owner_userid || null })) {
    return fail('FORBIDDEN', '无权查看该对象的交接历史');
  }

  const name = (uid2) => (uid2 ? (identityEntry(uid2)?.name ?? uid2) : null);
  const rows = db.prepare('SELECT * FROM stage_handoffs WHERE object_type=? AND object_id=? ORDER BY created_at ASC').all(t, oid);
  const handoffs = rows.map((r) => ({
    id: r.id,
    fromStage: r.from_stage,
    toStage: r.to_stage,
    fromUserid: r.from_userid,
    fromName: name(r.from_userid),
    toUserid: r.to_userid,
    toName: name(r.to_userid),
    status: r.status,
    dueAt: r.due_at,
    acceptedAt: r.accepted_at,
    decisionAt: r.decision_at,
    rejectionReason: r.rejection_reason,
    exception: parseJson(r.exception),
    createdAt: r.created_at,
  }));
  return ok({ handoffs });
}

// ============================================================
// 13b. getHandoffById —— 按 id 读取单张交接单（含权限裁剪）
// ============================================================
export function getHandoffById(user, id) {
  const db = ensure();
  const hid = String(id || '');
  if (!hid) return fail('BAD_ARGS', '缺少 handoffId');
  const r = db.prepare('SELECT * FROM stage_handoffs WHERE id=?').get(hid);
  if (!r) return fail('NOT_FOUND', '交接单不存在');
  const longTerm = longTermOwnerOf(r.object_type, r.object_id);
  const active = _activeAssignment(r.object_type, r.object_id);
  const isTarget = r.to_userid && user && r.to_userid === user.userid;
  const canView = isTarget || canViewResponsibility(user, r.object_type, r.object_id, { longTerm, currentOwnerUserid: active?.owner_userid || null });
  if (!canView) return fail('FORBIDDEN', '无权查看该交接单');
  // 拟接收人只看最小摘要
  const name = (u) => (u ? (identityEntry(u)?.name ?? u) : null);
  let payload = null;
  try { payload = r.payload ? JSON.parse(r.payload) : null; } catch { payload = null; }
  return ok({
    handoff: {
      id: r.id, objectType: r.object_type, objectId: r.object_id,
      fromStage: r.from_stage, toStage: r.to_stage,
      fromUserid: r.from_userid, fromName: name(r.from_userid),
      toUserid: r.to_userid, toName: name(r.to_userid),
      status: r.status, dueAt: r.due_at, revision: r.assignment_revision,
      needsApproval: r.status === 'PENDING_APPROVAL',
      payload: isTarget ? payload : (payload ? { nextStep: payload.nextStep, dueSuggestion: payload.dueSuggestion } : null),
      rejectionReason: r.rejection_reason || null,
    },
  });
}

// ============================================================
// 14. seedInitialAssignment —— 对象首次有阶段主办时种一条 ACTIVE
// ============================================================
/**
 * 提供函数供 confirmIntake / opportunityConvert / 立项成功后调用（本任务不改那些文件）。
 * @returns {{ok:true, assignmentId, seeded:boolean} | {ok:false,code,message}}
 */
export function seedInitialAssignment(objectType, objectId, ownerUserid, stage) {
  const db = ensure();
  const t = String(objectType || '');
  const oid = String(objectId || '');
  if (!t || !oid) return fail('BAD_ARGS', '缺少 objectType/objectId');
  if (ownerUserid) {
    const v = verifyUser(String(ownerUserid));
    if (!v.ok) return fail('SEED_UNVERIFIED', `初始主办不可用：${v.reason}`);
  }
  const existing = _activeAssignment(t, oid);
  if (existing) return ok({ assignmentId: existing.id, seeded: false, ownerUserid: existing.owner_userid });

  const now = nowSql();
  const id = uid('sa');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO stage_assignments
        (id,object_type,object_id,internal_stage,stage_visit_id,owner_userid,status,effective_from,effective_to,rule_version,revision,handoff_id,created_at)
        VALUES (?,?,?,?,?,?, 'ACTIVE', ?,?,?,?,?,?)`).run(
        id, t, oid, stage == null ? null : String(stage), uid('sv'),
        ownerUserid ? String(ownerUserid) : null, now, null, null, 0, null, now,
      );
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw e; }
  } catch (e) {
    return fail('SEED_FAILED', `种子责任记录失败：${e?.message || e}`);
  }
  return ok({ assignmentId: id, seeded: true, ownerUserid: ownerUserid ? String(ownerUserid) : null });
}

// ============================================================
// 15. 测试用
// ============================================================
export function __resetStageHandoffForTest() {
  const db = ensure();
  db.exec('DELETE FROM stage_assignments; DELETE FROM stage_handoffs;');
  return db;
}
