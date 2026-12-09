/**
 * 商机接入统一服务（任务书 §4/§5/§7）
 *
 * 统一链路（Bot 与网页/HTTP 共用同一服务）：
 *   接入信息 → 自动推荐人员（recommendAssignment，纯计算，不生效）
 *   → 生成待确认草稿（createIntakeDraft，**不发号、不建档**，仅内部 draftId）
 *   → 负责人确认（confirmIntake）
 *       · 事务发号（numberSequence.allocateNumber，发号事务内不等 Twenty）
 *       · 写 Twenty（发号成功后才建商机；失败则 business_numbers 保持 CREATING）
 *       · business_numbers.status=ACTIVE / opportunity_profiles.twenty_id / setMembers / opportunity_members
 *       · 通知维护人（outbox opportunity.assigned；未绑定→不虚构送达）
 *
 * 关键不可违反：
 *   · 不默认任何人/类别/日期：categoryCode 由 categoryCodeOf(businessType) 得，未识别→null+missing
 *   · 未 verified（pending/未登记/离职）人员不得作为可执行负责人（可作为 candidate 但标 unverified）
 *   · 幂等：同 requestId 已 ACTIVE → 返回原 number+twentyId（replayed）
 *   · 发号成功但 Twenty 失败 → 不假装成功、不重复发号；重试用同 requestId 不新增号
 *
 * 返回统一 {ok:true,...} / {ok:false,code,message,...}。
 */
import { createHash } from 'node:crypto';
import {
  categoryCodeOf,
  allocateNumber,
  getNumberByRequest,
  CODE_TO_CATEGORY,
} from './numberSequence.js';
import { reserveProjectNumberForOpportunity } from './projectNumbers.js';
import {
  verifyOwnerUserid,
  resolveMemberByUserid,
  setMembers,
  getProfile,
  upsertProfile,
} from './opportunityProfile.js';
import {
  createDraft,
  submitForConfirm,
  getDraft,
  listPending,
  patchDraft,
} from './changeDraft.js';
import { ensureCollab, uid, nowSql } from './schema.js';
import { canDoAction, identityEntry, listVerifiedUsers } from '../authz.js';
import {
  findCompanies,
  createCompany,
  createOpportunityRecord,
  ownerMappingOf,
} from '../repo.js';
import {
  createPerson,
  linkVerifiedOpportunityContact,
  listPeople,
} from '../crm/interactions.js';
import { resolveCompany } from '../state.js';
import { canAccessCompany, scopeFor } from '../crm/permissions.js';

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });

const INTAKE_TARGET_TYPE = 'opportunity_intake';
const BUSINESS_TYPE_TO_CODE = Object.keys(CODE_TO_CATEGORY); // 反查用（仅说明）
// CONFIRMED 是通用变更草稿确认后的状态；商机接入执行器在确认后统一走建档，
// 因此也必须允许从这里原子领取（领取后会立即进入 EXECUTING）。
const INTAKE_CONFIRMABLE_STATUSES = new Set(['COLLECTING', 'READY', 'PENDING_CONFIRM', 'CONFIRMED']);
const INTAKE_REQUEST_BINDING_KEY = '__intake_request_binding';

function stableIntakeRequestId(input = {}) {
  const explicit = String(input.requestId || input.operationKey || '').trim();
  if (explicit) return explicit;
  const sourceRequestKey = (Array.isArray(input.sourceIds) ? input.sourceIds : [])
    .map((source) => source && typeof source === 'object' ? source.requestKey : null)
    .find(Boolean);
  return sourceRequestKey ? String(sourceRequestKey).trim() : null;
}

function intakeTargetId(user, requestId) {
  if (!requestId) return uid('lopp');
  const digest = createHash('sha256')
    .update(`${String(user?.userid || '')}\u0000${String(requestId)}`)
    .digest('hex')
    .slice(0, 24);
  return `lopp-${digest}`;
}

// ============================================================
// 单位/工具
// ============================================================
function checkEntityScope(user, entityId) {
  const id = entityId == null ? '' : String(entityId).trim();
  if (!id) return null;
  if (canAccessCompany(scopeFor(user), id)) return null;
  return fail('FORBIDDEN', '客户单位不在你的可见范围');
}

async function resolveCompanyScopeBeforeConfirmation(user, fields) {
  const existingEntityId = fields.entityId == null ? '' : String(fields.entityId).trim();
  if (existingEntityId) {
    const scopeError = checkEntityScope(user, existingEntityId);
    return scopeError || ok({ entityId: existingEntityId });
  }

  const scope = scopeFor(user);
  const canCreateCompany = ['admin', 'partner', 'sales'].includes(String(user?.roleCode || ''));
  if (scope.admin) {
    return ok({ entityId: null, createCompany: fields.createCustomer !== false });
  }

  const customer = String(fields.customer || '').trim();
  if (!customer) {
    return fail('COMPANY_REQUIRED', '请先选择客户单位后再确认建档');
  }

  let candidates;
  try {
    candidates = await findCompanies(customer);
  } catch {
    return fail('CRM_UNAVAILABLE', '暂时无法核验客户单位权限，请稍后重试');
  }
  const resolved = resolveCompany(candidates, customer);
  if (resolved.kind === 'none') {
    if (canCreateCompany) {
      return ok({ entityId: null, createCompany: true });
    }
    return fail('COMPANY_REQUIRED', `未找到客户「${customer}」，请先从客户档案中选择单位`);
  }
  if (resolved.kind === 'ambiguous') {
    return fail(
      'AMBIGUOUS_COMPANY',
      `客户「${customer}」存在多个相近单位，请明确选择后再确认`,
      { candidates: resolved.candidates },
    );
  }
  const scopeError = checkEntityScope(user, resolved.company.id);
  if (scopeError) return scopeError;
  return ok({ entityId: resolved.company.id });
}

function shanghaiToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

function uniq(arr) {
  const seen = new Set();
  const out = [];
  for (const x of arr || []) {
    if (x == null || x === '') continue;
    const s = String(x);
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

// ============================================================
// 只读查询（推荐用）
// ============================================================
/** 同 customer 已确认主维护人（status in ACTIVE/CREATING） */
function findCustomerMaintenanceOwner(entityKey) {
  if (!entityKey) return null;
  const db = ensureCollab();
  // opportunity_profiles 无 customer 名字段（customer_id/entity_id），用 entity_id 或 customer_id 匹配
  const row = db.prepare(
    `SELECT maintenance_owner_userid FROM opportunity_profiles
     WHERE status IN ('ACTIVE','CREATING')
       AND maintenance_owner_userid IS NOT NULL
       AND (entity_id=? OR customer_id=?)
     ORDER BY updated_at DESC LIMIT 1`,
  ).get(String(entityKey), String(entityKey));
  return row?.maintenance_owner_userid || null;
}

/** 候选池：某类别 +（region/industry 可选）启用的分配规则，priority 最高者优先 */
function findAssignmentRules({ categoryCode, region, industry }) {
  const db = ensureCollab();
  const rows = db.prepare(
    'SELECT * FROM assignment_rules WHERE enabled=1 ORDER BY priority DESC',
  ).all();
  const matched = [];
  for (const r of rows) {
    if (!r.category_code || r.category_code !== categoryCode) continue;
    // region/industry：规则为空=通配；否则需匹配
    if (r.region && (!region || r.region !== region)) continue;
    if (r.industry && (!industry || r.industry !== industry)) continue;
    matched.push(r);
  }
  return matched; // 已按 priority DESC 排序
}

/** 统计候选人在办商机数（opportunity_profiles status in ACTIVE/CREATING，主维护） */
function activeCountOf(userid) {
  const db = ensureCollab();
  const row = db.prepare(
    `SELECT COUNT(*) AS c FROM opportunity_profiles
     WHERE maintenance_owner_userid=? AND status IN ('ACTIVE','CREATING')`,
  ).get(String(userid));
  return Number(row?.c || 0);
}

// ============================================================
// 1) recommendAssignment —— 只推荐，不生效
// ============================================================
/**
 * @param input {customer, entityId?, industry, businessType, requirement?, source?,
 *               amountYuan?, region?, explicitMaintenance?, explicitDecision?,
 *               explicitCollaborators?[]}
 * @returns {ok, categoryCode, categoryName?, suggested, basis:[{rule|source,detail,version?}],
 *           missing:[...], pending:boolean, ...}
 */
export function recommendAssignment(input = {}) {
  const basis = [];
  const missing = [];
  const candidateNotes = []; // 未通过 verified 的人（candidate 但不作可执行）

  // --- 类别 ---
  const businessType = input.businessType ?? input.industry;
  const categoryCode = categoryCodeOf(businessType);
  const categoryName = categoryCode ? CODE_TO_CATEGORY[categoryCode] : undefined;
  if (!categoryCode) {
    missing.push('category');
    basis.push({ rule: 'category', detail: `业务类型「${businessType ?? ''}」未识别为合法类别码，需人工确认类别` });
  } else {
    basis.push({ rule: 'category', detail: `业务类型「${businessType}」→ 类别码 ${categoryCode}${categoryName ? `(${categoryName})` : ''}` });
  }

  // verified 校验助手
  const isExecutable = (userid) => {
    const v = verifyOwnerUserid(userid);
    if (v.ok) return true;
    if (userid) candidateNotes.push({ userid, reason: v.reason });
    return false;
  };

  const entityKey = input.entityId ?? input.customer ?? null;

  // --- ① 明确指定且 verified ---
  let maintenanceOwner = null;
  let decisionOwner = null;
  const collaborators = [];

  if (input.explicitMaintenance && isExecutable(input.explicitMaintenance)) {
    maintenanceOwner = input.explicitMaintenance;
    basis.push({ rule: 'explicit_maintenance', detail: `明确指定主维护人 ${input.explicitMaintenance}（已认证）` });
  } else if (input.explicitMaintenance) {
    basis.push({ rule: 'explicit_maintenance', detail: `明确指定主维护人 ${input.explicitMaintenance} 未通过认证校验，不作为可执行负责人` });
  }
  if (input.explicitDecision && isExecutable(input.explicitDecision)) {
    decisionOwner = input.explicitDecision;
    basis.push({ rule: 'explicit_decision', detail: `明确指定决策负责人 ${input.explicitDecision}（已认证）` });
  } else if (input.explicitDecision) {
    basis.push({ rule: 'explicit_decision', detail: `明确指定决策负责人 ${input.explicitDecision} 未通过认证校验，不作为可执行负责人` });
  }
  for (const u of uniq(input.explicitCollaborators || [])) {
    if (isExecutable(u)) {
      collaborators.push(u);
      basis.push({ rule: 'explicit_collaborator', detail: `明确协作人 ${u}（已认证）` });
    } else {
      basis.push({ rule: 'explicit_collaborator', detail: `明确协作人 ${u} 未通过认证校验，不作为可执行` });
    }
  }

  // --- ② 同客户已有确认主维护人延续 ---
  if (!maintenanceOwner) {
    const prev = findCustomerMaintenanceOwner(entityKey);
    if (prev && isExecutable(prev)) {
      maintenanceOwner = prev;
      basis.push({ rule: 'customer_continuity', detail: `同客户「${input.customer ?? entityKey}」历史主维护人 ${prev} 延续（已确认在办）` });
    } else if (prev) {
      basis.push({ rule: 'customer_continuity', detail: `同客户历史主维护人 ${prev} 未通过认证校验，不延续` });
    }
  }

  // --- ③ 命中 assignment_rules（类别 + region/industry，取 priority 最高 enabled）---
  const roleSlots = {};
  if (categoryCode) {
    const rules = findAssignmentRules({ categoryCode, region: input.region, industry: input.industry });
    if (rules.length) {
      const top = rules[0];
      basis.push({
        rule: 'assignment_rule',
        version: top.version ?? undefined,
        detail: `命中分配规则 ${top.id}（类别 ${categoryCode}${top.region ? `｜区域 ${top.region}` : ''}${top.industry ? `｜行业 ${top.industry}` : ''}，优先级 ${top.priority}）`,
      });
      // 决策负责人：规则指定或候选池中优先
      if (!decisionOwner && top.decision_owner_userid && isExecutable(top.decision_owner_userid)) {
        decisionOwner = top.decision_owner_userid;
        basis.push({ rule: 'assignment_rule', version: top.version ?? undefined, detail: `规则指定决策负责人 ${top.decision_owner_userid}` });
      }
      // 候选池
      let candidates = [];
      try { candidates = JSON.parse(top.candidate_userids || '[]'); } catch { candidates = []; }
      candidates = uniq(candidates);
      // 主维护：候选池按「在办数升序, 优先级, userid 稳定」取第一
      if (!maintenanceOwner) {
        const ranked = rankCandidates(candidates);
        const pick = ranked.find((c) => c.executable);
        if (pick) {
          maintenanceOwner = pick.userid;
          basis.push({ rule: 'candidate_pool', version: top.version ?? undefined, detail: `候选池排序（在办数升序→优先级→userid）选主维护 ${pick.userid}（在办 ${pick.activeCount}）` });
        }
      }
      // 岗位槽（技术/商务/财务）
      try {
        const slots = JSON.parse(top.role_slots || '{}');
        for (const [role, u] of Object.entries(slots)) {
          if (u && isExecutable(u)) roleSlots[role] = u;
        }
      } catch { /* ignore */ }
      if (!decisionOwner) {
        const rankedForDecision = rankCandidates(candidates).find((c) => c.executable);
        if (rankedForDecision) {
          decisionOwner = rankedForDecision.userid;
          basis.push({ rule: 'candidate_pool', detail: `规则未单独指定决策负责人，取候选池首位 ${rankedForDecision.userid} 作决策负责人` });
        }
      }
    } else {
      basis.push({ rule: 'assignment_rule', detail: `未命中任何启用的分配规则（类别 ${categoryCode}）` });
    }
  }

  // 候选池兜底由规则候选池承载（③）；无规则命中时不得默认任何人（不默认自动分配）。
  // 若已明确指定主维护人，则此处无需补充。

  // --- ⑤ 无匹配 / 冲突 → pending ---
  const pending = !maintenanceOwner || !decisionOwner || !categoryCode;
  if (!maintenanceOwner) {
    missing.push('maintenanceOwner');
    basis.push({ rule: 'pending', detail: '待分配：无可用的可执行主维护人（未命中规则/候选池为空/均未认证）' });
  }
  if (!decisionOwner) {
    missing.push('decisionOwner');
    basis.push({ rule: 'pending', detail: '待分配：无可用的可执行决策负责人' });
  }

  const suggested = {
    maintenanceOwnerUserid: maintenanceOwner,
    decisionOwnerUserid: decisionOwner,
    collaboratorUserids: collaborators,
    roleSlots,
    candidates: candidateNotes, // 未通过认证的候选（仅展示，不作可执行）
  };

  return ok({
    categoryCode: categoryCode || null,
    categoryName,
    suggested,
    basis,
    missing: uniq(missing),
    pending,
  });
}

/** 候选排序：在办数升序 → userid 稳定；标注是否可执行 */
function rankCandidates(userids) {
  return uniq(userids)
    .map((userid) => {
      const v = verifyOwnerUserid(userid);
      return { userid, executable: v.ok, activeCount: v.ok ? activeCountOf(userid) : Infinity };
    })
    .sort((a, b) => {
      if (a.activeCount !== b.activeCount) return a.activeCount - b.activeCount;
      return String(a.userid).localeCompare(String(b.userid));
    });
}

const LEVEL_REF = { admin: 100, partner: 90, sales: 50, solution: 40, rd: 40, commerce: 40, finance: 40 };

/** 直接读草稿主表（无权限裁剪，仅供服务内部逻辑使用） */
function getDraftUnsafe(draftId) {
  const db = ensureCollab();
  return db.prepare('SELECT * FROM change_drafts WHERE id=?').get(String(draftId)) || null;
}

function intakeRequestBinding(row, user, requestId) {
  return {
    actorUserid: String(user?.userid || ''),
    draftId: String(row?.id || ''),
    localOpportunityId: String(row?.target_id || ''),
    requestId: String(requestId || ''),
    revision: Number(row?.revision || 0),
    payloadHash: String(row?.payload_hash || ''),
  };
}

function readIntakeRequestBinding(row) {
  const refs = parseObj(row?.result_refs);
  const binding = refs?.[INTAKE_REQUEST_BINDING_KEY];
  return binding && typeof binding === 'object' ? binding : null;
}

function sameIntakeRequestBinding(actual, expected) {
  return Boolean(actual)
    && String(actual.actorUserid || '') === expected.actorUserid
    && String(actual.draftId || '') === expected.draftId
    && String(actual.localOpportunityId || '') === expected.localOpportunityId
    && String(actual.requestId || '') === expected.requestId
    && Number(actual.revision) === expected.revision
    && String(actual.payloadHash || '') === expected.payloadHash;
}

/**
 * 幂等请求必须绑定到同一草稿、本地商机、操作人和 payload。
 * 旧记录没有 result_refs 绑定时，只允许发起人继续原请求。
 */
function validateIntakeRequestBinding(row, user, requestId, { retrying = false } = {}) {
  const expected = intakeRequestBinding(row, user, requestId);
  const actual = readIntakeRequestBinding(row);
  if (actual) {
    if (!sameIntakeRequestBinding(actual, expected)) {
      return fail('REQUEST_CONFLICT', '该 requestId 已绑定其他草稿、操作人或版本');
    }
    return ok({ binding: actual });
  }
  const isApprover = String(user?.userid || '') === String(row?.approver_userid || '');
  const isAdminActor = Number(user?.level || 0) >= 100 || String(user?.roleCode || user?.role || '') === 'admin';
  const isConfirmTaskUser = Boolean(ensureCollab().prepare(
    "SELECT 1 AS ok FROM change_confirm_tasks WHERE draft_id=? AND required_userid=? AND status IN ('PENDING','DONE') LIMIT 1",
  ).get(String(row?.id || ''), String(user?.userid || '')));
  if (retrying && String(user?.userid || '') !== String(row?.initiator_userid || '') && !isApprover && !isAdminActor && !isConfirmTaskUser) {
    return fail('REQUEST_CONFLICT', '该 requestId 不属于当前操作人');
  }
  return ok({ binding: expected });
}

function accessIntakeDraftForConfirmation(row, user, requestId) {
  const access = checkIntakeDraftAccess(row.id, user);
  if (access.ok) return access;
  const binding = readIntakeRequestBinding(row);
  if (binding
    && String(binding.actorUserid || '') === String(user?.userid || '')
    && String(binding.requestId || '') === String(requestId || '')) {
    return { ok: true, row, draft: row };
  }
  return access;
}

function hasConsumingDshPresentation(draftId) {
  try {
    const db = ensureCollab();
    const table = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='dsh_intake_presentations' LIMIT 1",
    ).get();
    if (!table) return false;
    return Boolean(db.prepare(
      "SELECT 1 FROM dsh_intake_presentations WHERE draft_id=? AND status='CONSUMING' LIMIT 1",
    ).get(String(draftId)));
  } catch {
    return true;
  }
}

function supersedeDshPresentations(draftId, now = nowSql()) {
  try {
    const db = ensureCollab();
    const table = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='dsh_intake_presentations' LIMIT 1",
    ).get();
    if (!table) return;
    db.prepare(
      `UPDATE dsh_intake_presentations SET status='SUPERSEDED',updated_at=?
        WHERE draft_id=? AND status IN ('PREPARED','PRESENTED')`,
    ).run(now, String(draftId));
  } catch {
    // The draft state change remains authoritative.
  }
}

function expireIntakeDraftIfNeeded(row) {
  if (!row || !INTAKE_CONFIRMABLE_STATUSES.has(row.status) || !row.expires_at) return null;
  const expiresAt = Date.parse(row.expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt > Date.now()) return null;
  const db = ensureCollab();
  const updated = db.prepare(
    "UPDATE change_drafts SET status='EXPIRED', updated_at=? WHERE id=? AND status=? AND revision=?",
  ).run(nowSql(), row.id, row.status, row.revision);
  if (updated.changes === 1) {
    supersedeDshPresentations(row.id);
    db.prepare("UPDATE change_confirm_tasks SET status='EXPIRED' WHERE draft_id=? AND status='PENDING'").run(row.id);
  }
  return fail('EXPIRED', '草稿已过期，请重新发起', { currentStatus: 'EXPIRED' });
}

function claimIntakeExecution(row, user, requestId, { retrying = false } = {}) {
  if (row.status === 'EXECUTING') {
    return fail('IN_PROGRESS', '该商机草稿正在建档，请勿重复提交');
  }
  const allowed = new Set(INTAKE_CONFIRMABLE_STATUSES);
  if (retrying) {
    // 远端失败由本服务显式落 FAILED；兼容旧版本可能停在中途的 CONFIRMED。
    allowed.add('FAILED');
    allowed.add('CONFIRMED');
  }
  if (!allowed.has(row.status)) {
    return fail('BAD_STATE', `当前状态「${row.status}」不可确认建档`, { currentStatus: row.status });
  }
  if (row.request_id && String(row.request_id) !== String(requestId)) {
    return fail('REQUEST_CONFLICT', '该草稿已绑定其他 requestId');
  }

  const db = ensureCollab();
  try {
    db.exec('BEGIN IMMEDIATE');
    const fresh = getDraftUnsafe(row.id);
    if (!fresh || fresh.target_type !== INTAKE_TARGET_TYPE) {
      db.exec('ROLLBACK');
      return fail('NOT_FOUND', '草稿不存在');
    }
    if (Number(fresh.revision) !== Number(row.revision) || String(fresh.payload_hash) !== String(row.payload_hash)) {
      db.exec('ROLLBACK');
      return fail('STALE_REVISION', '版本已变，请基于最新草稿确认', { currentRevision: fresh.revision });
    }
    if (fresh.status === 'EXECUTING') {
      db.exec('ROLLBACK');
      return fail('IN_PROGRESS', '该商机草稿正在建档，请勿重复提交');
    }
    if (!allowed.has(fresh.status)) {
      db.exec('ROLLBACK');
      return fail('BAD_STATE', `当前状态「${fresh.status}」不可确认建档`, { currentStatus: fresh.status });
    }
    if (fresh.request_id && String(fresh.request_id) !== String(requestId)) {
      db.exec('ROLLBACK');
      return fail('REQUEST_CONFLICT', '该草稿已绑定其他 requestId');
    }

    const bindingCheck = validateIntakeRequestBinding(fresh, user, requestId, { retrying });
    if (!bindingCheck.ok) {
      db.exec('ROLLBACK');
      return bindingCheck;
    }
    const refs = parseObj(fresh.result_refs);
    const previous = {
      status: fresh.status,
      requestId: fresh.request_id,
      resultRefs: fresh.result_refs,
    };
    refs[INTAKE_REQUEST_BINDING_KEY] = bindingCheck.binding;
    const updated = db.prepare(
      `UPDATE change_drafts
          SET status='EXECUTING', request_id=?, result_refs=?, updated_at=?
        WHERE id=? AND target_type=? AND target_id=? AND status=? AND revision=? AND payload_hash=?
          AND (request_id IS NULL OR request_id=?)`,
    ).run(
      String(requestId),
      JSON.stringify(refs),
      nowSql(),
      fresh.id,
      INTAKE_TARGET_TYPE,
      fresh.target_id,
      fresh.status,
      fresh.revision,
      fresh.payload_hash,
      String(requestId),
    );
    if (updated.changes !== 1) {
      db.exec('ROLLBACK');
      const current = getDraftUnsafe(row.id);
      if (current && Number(current.revision) !== Number(row.revision)) {
        return fail('STALE_REVISION', '版本已变，请基于最新草稿确认', { currentRevision: current.revision });
      }
      return fail('IN_PROGRESS', '草稿状态已变化，请刷新后再试');
    }
    db.exec('COMMIT');
    return ok({ previous, binding: bindingCheck.binding });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    return fail('CLAIM_FAILED', `无法原子领取建档任务：${e?.message || e}`);
  }
}

function releaseIntakeClaim(row, claim, requestId) {
  if (!claim?.ok || !claim.previous) return;
  const db = ensureCollab();
  db.prepare(
    `UPDATE change_drafts
        SET status=?, request_id=?, result_refs=?, updated_at=?
      WHERE id=? AND status='EXECUTING' AND request_id=? AND revision=? AND payload_hash=?`,
  ).run(
    claim.previous.status,
    claim.previous.requestId,
    claim.previous.resultRefs,
    nowSql(),
    row.id,
    String(requestId),
    row.revision,
    row.payload_hash,
  );
}

function markIntakeExecutionFailed(row, requestId) {
  const db = ensureCollab();
  db.prepare(
    `UPDATE change_drafts
        SET status='FAILED', updated_at=?
      WHERE id=? AND status='EXECUTING' AND request_id=? AND revision=? AND payload_hash=?`,
  ).run(nowSql(), row.id, String(requestId), row.revision, row.payload_hash);
}

function markIntakeExecutionSucceeded(row, requestId, user) {
  const db = ensureCollab();
  db.exec('BEGIN IMMEDIATE');
  try {
    const updated = db.prepare(
      `UPDATE change_drafts
          SET status='SUCCEEDED', updated_at=?
        WHERE id=? AND status='EXECUTING' AND request_id=? AND revision=? AND payload_hash=?`,
    ).run(nowSql(), row.id, String(requestId), row.revision, row.payload_hash);
    if (updated.changes === 1) {
      db.prepare("UPDATE change_draft_items SET exec_status='DONE' WHERE draft_id=?").run(row.id);
      db.prepare("UPDATE change_confirm_tasks SET status='DONE', decided_by=?, decided_at=? WHERE draft_id=? AND status='PENDING'")
        .run(user?.userid || null, nowSql(), row.id);
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

function markIntakeExecutionPartial(row, requestId) {
  const db = ensureCollab();
  db.prepare(
    `UPDATE change_drafts
        SET status='PARTIAL', updated_at=?
      WHERE id=? AND status='EXECUTING' AND request_id=? AND revision=? AND payload_hash=?`,
  ).run(nowSql(), row.id, String(requestId), row.revision, row.payload_hash);
}

function setRemoteCreateState(requestId, state, twentyId = null) {
  const db = ensureCollab();
  db.prepare(
    `UPDATE business_numbers
        SET remote_create_state=?,
            twenty_id=COALESCE(?, twenty_id)
      WHERE request_id=?`,
  ).run(String(state), twentyId == null ? null : String(twentyId), String(requestId));
}

function persistRemoteCreateSuccess(bn, twentyId) {
  const db = ensureCollab();
  db.exec('BEGIN IMMEDIATE');
  try {
    const updated = db.prepare(
      `UPDATE business_numbers
          SET status='ACTIVE',
              remote_create_state='ACTIVE',
              twenty_id=?,
              profile_state='PENDING'
        WHERE request_id=? AND local_opportunity_id=?`,
    ).run(String(twentyId), String(bn.request_id), String(bn.local_opportunity_id));
    if (updated.changes !== 1) {
      throw new Error('business_numbers receipt update failed');
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

// ============================================================
// 2) createIntakeDraft —— 生成待确认草稿（不发号、不建档）
// ============================================================
/**
 * @returns {ok, draftId, revision, payloadHash, suggested, basis, missing, pending}
 */
export function createIntakeDraft(user, input = {}) {
  const canManage = canDoAction(user, 'opportunity.manage');
  // 无商机管理权限的人也可以提交新增申请；但不能直接建档，必须由他选择的审核人确认。
  const approver = canManage ? null : resolveIntakeApprover(input);
  if (!canManage && !approver.ok) return approver;

  // 有权限的人沿用原有客户范围校验；无权限申请人由审核人最终确认范围。
  if (canManage) {
    const entityScopeError = checkEntityScope(user, input.entityId ?? input.entity);
    if (entityScopeError) return entityScopeError;
  }
  const rec = recommendAssignment(input);
  if (!rec.ok) return rec;

  const requestId = stableIntakeRequestId(input);
  // 同一 requestId 必须映射到同一占位对象，才能由 createDraft 安全回放。
  const localOppId = intakeTargetId(user, requestId);

  // 拟建档字段 → draft items（field/newValue/op）
  const items = [];
  const push = (field, newValue, op = 'opportunity.manage') => {
    if (newValue == null || newValue === '') return;
    items.push({ field, oldValue: null, newValue, op });
  };
  push('name', input.name);
  push('customer', input.customer);
  push('entityId', input.entityId ?? input.entity);
  push('businessType', input.businessType ?? input.industry);
  if (rec.categoryCode) push('categoryCode', rec.categoryCode);
  push('amountYuan', input.amountYuan);
  push('source', input.source);
  // 联系人 / 落地日：必须保存到草稿，回读不丢（§一 根因 7）
  push('contact', input.contact);
  push('contactId', input.contactId);
  push('contactPhone', input.contactPhone);
  push('closeDate', input.closeDate);
  push('requirement', input.requirement);
  push('nextStep', input.nextStep);
  push('createCustomer', input.createCustomer === false ? null : true);
  push('region', input.region);
  if (rec.suggested.maintenanceOwnerUserid) push('maintenanceOwnerUserid', rec.suggested.maintenanceOwnerUserid);
  if (rec.suggested.decisionOwnerUserid) push('decisionOwnerUserid', rec.suggested.decisionOwnerUserid);
  if (rec.suggested.collaboratorUserids.length) {
    push('collaboratorUserids', JSON.stringify(rec.suggested.collaboratorUserids));
  }
  if (Object.keys(rec.suggested.roleSlots).length) {
    push('roleSlots', JSON.stringify(rec.suggested.roleSlots));
  }
  // 兜底：至少一条，避免 NO_ITEMS
  if (items.length === 0) {
    items.push({ field: 'customer', oldValue: null, newValue: String(input.customer ?? ''), op: 'opportunity.manage' });
  }

  const sourceIds = [];
  if (input.source) sourceIds.push({ source: input.source });
  if (input.sourceIds) sourceIds.push(...(Array.isArray(input.sourceIds) ? input.sourceIds : []));

  const created = createDraft(user, {
    channelType: input.channelType || 'web',
    channelId: input.channelId || null,
    targetType: INTAKE_TARGET_TYPE,
    targetId: localOppId,
    items,
    sourceIds,
    requestId,
    ...(approver?.ok ? { approverUserid: approver.userid, approverName: approver.name } : {}),
  });
  if (!created.ok) return created;

  if (created.replayed && !['COLLECTING', 'READY'].includes(created.status)) {
    return ok({
      draftId: created.id,
      targetId: created.targetId || localOppId,
      revision: created.revision,
      payloadHash: created.payloadHash,
      status: created.status,
      suggested: rec.suggested,
      categoryCode: rec.categoryCode,
      categoryName: rec.categoryName,
      basis: rec.basis,
      missing: rec.missing,
      pending: created.status === 'PENDING_CONFIRM',
      replayed: true,
      ...(approver?.ok ? { approverUserid: approver.userid, approverName: approver.name, requiresApproval: true } : {}),
    });
  }

  let revision = created.revision;
  let payloadHash = created.payloadHash;
  let status = 'COLLECTING';

  // 有权限的人：若决策负责人可确定且有权限 → 提交给决策负责人确认（status → PENDING_CONFIRM）
  // 无权限的人：停在 COLLECTING/READY，等待发起人二次确认后再提交给审核人。
  const decision = rec.suggested.decisionOwnerUserid;
  if (canManage && decision && verifyOwnerUserid(decision).ok) {
    const probe = probeUser(decision);
    const canConfirm = probe && canDoAction(probe, 'opportunity.manage');
    if (canConfirm) {
      const sub = submitForConfirm(user, created.id, {
        confirmers: [{ userid: decision, scope: [] }],
      });
      if (sub.ok) {
        revision = sub.revision ?? revision;
        status = 'PENDING_CONFIRM';
      }
    }
  } else if (canManage) {
    // 无法确定决策负责人 → 停在 READY（有 items 时 changeDraft 需 patch 才 READY；这里保持 COLLECTING 可接受）
    status = 'COLLECTING';
  }

  return ok({
    draftId: created.id,
    targetId: created.targetId || localOppId,
    revision,
    payloadHash,
    status,
    suggested: rec.suggested,
    categoryCode: rec.categoryCode,
    categoryName: rec.categoryName,
    basis: rec.basis,
    missing: rec.missing,
    pending: rec.pending,
    requiresApproval: !canManage,
    ...(approver?.ok ? { approverUserid: approver.userid, approverName: approver.name } : {}),
    ...(created.replayed ? { replayed: true } : {}),
  });
}

function resolveIntakeApprover(input = {}) {
  const raw = String(
    input.approverUserid || input.approverName || input.approver || '',
  ).trim();
  let entry = raw ? identityEntry(raw) : null;
  if (!entry && raw) {
    entry = listVerifiedUsers().find((u) => String(u.name || '') === raw) || null;
  }
  if (raw && !entry) return fail('APPROVER_NOT_FOUND', `找不到审核人：${raw}`);
  if (!entry) {
    entry = listVerifiedUsers().find((u) => u.role === 'admin') || null;
  }
  if (!entry) return fail('NO_APPROVER', '没有可用的审核人，请联系管理员');
  const probe = {
    userid: entry.userid,
    name: entry.name,
    roleCode: entry.role,
    level: entry.level ?? (entry.role === 'admin' ? 100 : 0),
  };
  if (!canDoAction(probe, 'opportunity.manage')) {
    return fail('APPROVER_FORBIDDEN', `「${entry.name || entry.userid}」没有商机审核权限`);
  }
  return ok({ userid: entry.userid, name: entry.name || entry.userid });
}

/**
 * 发起人二次确认后，把商机创建申请提交给审核人。
 * 这个入口不会发号或建档；只有审核人确认后才走 confirmIntake。
 */
export function submitIntakeForApproval(user, draftId, opts = {}) {
  const row = getDraftUnsafe(draftId);
  if (!row) return fail('NOT_FOUND', '草稿不存在');
  if (row.target_type !== INTAKE_TARGET_TYPE) return fail('WRONG_TARGET', '该草稿不是商机接入草稿');
  const isInitiator = String(user?.userid || '') === String(row.initiator_userid || '');
  const isAdminUser = Number(user?.level || 0) >= 100 || user?.roleCode === 'admin';
  if (!isInitiator && !isAdminUser) return fail('FORBIDDEN', '只有发起人可以提交审核');
  if (!['COLLECTING', 'READY'].includes(String(row.status))) {
    return fail('BAD_STATE', `当前状态「${row.status}」不可提交审核`);
  }
  if (opts.expectedRevision != null && Number(opts.expectedRevision) !== Number(row.revision)) {
    return fail('STALE_REVISION', '草稿已更新，请刷新后重试', { currentRevision: row.revision });
  }
  const approver = String(row.approver_userid || opts.approverUserid || '').trim()
    ? resolveIntakeApprover({ approverUserid: row.approver_userid || opts.approverUserid })
    : resolveIntakeApprover({});
  if (!approver.ok) return approver;
  if (String(approver.userid) === String(user?.userid || '')) {
    return fail('APPROVER_IS_SELF', '审核人不能是发起人自己');
  }
  const submitted = submitForConfirm(user, draftId, {
    confirmers: [{ userid: approver.userid, op: 'opportunity.manage', scope: null }],
  });
  if (!submitted.ok) return submitted;
  return ok({
    draftId,
    status: submitted.status || 'PENDING_CONFIRM',
    revision: submitted.revision ?? row.revision,
    approverUserid: approver.userid,
    approverName: approver.name,
    submittedTo: approver.userid,
    submittedToName: approver.name,
    confirmTasks: submitted.confirmTasks || [],
  });
}

function probeUser(userid) {
  const u = identityEntry(userid);
  if (!u) return null;
  return { userid, name: u.name, roleCode: u.role, level: LEVEL_REF[u.role] ?? 0 };
}

// ============================================================
// 3) confirmIntake —— 事务发号 + 写 Twenty + 通知（幂等）
// ============================================================
/**
 * @param user  操作人（resolveUser 结果）
 * @param draftId
 * @param opts { revision, requestId }
 * @returns {ok, number, twentyId, profile, actionId, status} | {ok:false,code,...}
 */
export async function confirmIntake(user, draftId, opts = {}) {
  const { revision, beforeRemoteWrite } = opts;
  const requestId = opts.requestId != null && String(opts.requestId).trim() !== ''
    ? String(opts.requestId)
    : `intake:${draftId}`;

  const row = getDraftUnsafe(draftId);
  if (!row) return fail('NOT_FOUND', '草稿不存在');
  if (row.target_type !== INTAKE_TARGET_TYPE) return fail('WRONG_TARGET', '该草稿不是商机接入草稿');

  const access = accessIntakeDraftForConfirmation(row, user, requestId);
  if (!access.ok) {
    if (access.code === 'NOT_FOUND') return fail('NOT_FOUND', '草稿不存在');
    return fail('FORBIDDEN', '你不是该商机草稿的授权确认人');
  }

  if (revision == null || Number(revision) !== Number(row.revision)) {
    return fail('STALE_REVISION', '版本已变，请基于最新草稿确认', { currentRevision: row.revision });
  }

  const expired = expireIntakeDraftIfNeeded(row);
  if (expired) return expired;

  // 只使用草稿中已审批的内容。HTTP/模型传入的历史 finalFields 不再参与建档。
  const items = draftItems(draftId);
  const fields = mapItemsToFields(items);
  const localOppId = row.target_id;

  // --- 权限校验 ---
  const entityScopeError = checkEntityScope(user, fields.entityId);
  if (entityScopeError) return entityScopeError;
  // 兼容历史草稿：早期写入的业务类型可能带空格/大小写差异（如“Ai 智慧视觉”），
  // 类别缺失时在确认阶段用同一受控别名表重新识别，不默认、不猜测。
  const categoryCode = fields.categoryCode || categoryCodeOf(fields.businessType) || null;
  if (!categoryCode) {
    // 不发号；草稿回 READY 提示补类别
    try { patchBackToReady(draftId, user); } catch { /* ignore */ }
    return fail('CATEGORY_REQUIRED', '商机类别未识别/未确认，无法发号；请补充类别后重试');
  }

  // 确认人：canDoAction('opportunity.manage') 或为 decision owner
  const decisionOwner = fields.decisionOwnerUserid || null;
  const hasPerm = canDoAction(user, 'opportunity.manage');
  const isDecision = decisionOwner && user?.userid === decisionOwner;
  if (!hasPerm && !isDecision) {
    return fail('FORBIDDEN', '你不是该商机草稿的授权确认人');
  }

  // --- 幂等重放：requestId 必须绑定同一草稿、本地商机、操作人与 payload ---
  const pre = getNumberByRequest(requestId);
  if (pre) {
    if (!pre.local_opportunity_id || String(pre.local_opportunity_id) !== String(localOppId)) {
      return fail('REQUEST_CONFLICT', '该 requestId 已绑定其他商机草稿');
    }
    if (row.request_id && String(row.request_id) !== requestId) {
      return fail('REQUEST_CONFLICT', '该草稿已绑定其他 requestId');
    }
    const bindingCheck = validateIntakeRequestBinding(row, user, requestId, { retrying: true });
    if (!bindingCheck.ok) return bindingCheck;
    if (pre.status === 'ACTIVE') {
      const profile = getProfile(pre.local_opportunity_id) || getProfile(pre.number);
      return ok({
        replayed: true, number: pre.number, projectNumber: profile?.project_number || pre.project_number || null,
        twentyId: profile?.twenty_id ?? null,
        profile: profile || null, actionId: null, status: 'ACTIVE',
      });
    }
    if (pre.status !== 'CREATING') {
      return fail('REQUEST_CONFLICT', `requestId 对应记录状态异常：${pre.status}`);
    }
    const companyScope = await resolveCompanyScopeBeforeConfirmation(user, fields);
    if (!companyScope.ok) return companyScope;
    if (companyScope.entityId) fields.entityId = companyScope.entityId;
    const claim = claimIntakeExecution(row, user, requestId, { retrying: true });
    if (!claim.ok) return claim;
    return finalizeTwenty(user, draftId, pre, {
      requestId,
      fields,
      row,
      beforeRemoteWrite,
    });
  }

  const companyScope = await resolveCompanyScopeBeforeConfirmation(user, fields);
  if (!companyScope.ok) return companyScope;
  if (companyScope.entityId) fields.entityId = companyScope.entityId;

  if (fields.contactId) {
    const contactScope = await resolveIntakeContact(user, fields, draftId);
    if (!contactScope.ok) return contactScope;
    fields.contactId = contactScope.contactId;
    fields.contact = contactScope.contactName || fields.contact;
  } else if (fields.contact && ['web', 'web-mobile', 'mobile'].includes(String(row.channel_type || '').toLowerCase())) {
    // 兼容历史草稿：联系人只有姓名时尽量创建/复用客户下联系人；
    // 旧测试环境或远端 CRM 暂不可用时不让建档整体失败（保持原有行为）。
    const contactScope = await resolveIntakeContact(user, fields, draftId);
    if (contactScope.ok) {
      fields.contactId = contactScope.contactId;
      fields.contact = contactScope.contactName || fields.contact;
    }
  }

  // 初始确认不得接受取消、拒绝、过期等终态，也不得接受中途状态。
  if (row.status === 'EXECUTING') {
    return fail('IN_PROGRESS', '该商机草稿正在建档，请勿重复提交');
  }
  if (!INTAKE_CONFIRMABLE_STATUSES.has(row.status)) {
    return fail('BAD_STATE', `当前状态「${row.status}」不可确认建档`, { currentStatus: row.status });
  }
  if (row.request_id && String(row.request_id) !== requestId) {
    return fail('REQUEST_CONFLICT', '该草稿已绑定其他 requestId');
  }

  // 原子领取必须先于发号。领取失败时，其他并发请求不会进入 Twenty 写入。
  const claim = claimIntakeExecution(row, user, requestId);
  if (!claim.ok) return claim;

  // --- 事务发号（发号事务内不等 Twenty）---
  const alloc = allocateNumber({
    categoryCode,
    businessDate: shanghaiToday(),
    requestId,
    localOpportunityId: localOppId,
  });
  if (!alloc.ok) {
    releaseIntakeClaim(row, claim, requestId);
    if (alloc.code === 'CATEGORY_REQUIRED') {
      try { patchBackToReady(draftId, user); } catch { /* ignore */ }
    }
    return fail(alloc.code || 'NUMBER_ALLOCATE_FAILED', alloc.message || '发号失败', { retryable: alloc.retryable });
  }

  // 读回发号记录（含 status CREATING/ACTIVE）
  const bn = getNumberByRequest(requestId);
  if (!bn) {
    releaseIntakeClaim(row, claim, requestId);
    return fail('NUMBER_ALLOCATE_FAILED', '发号记录未找到，请重试', { retryable: true });
  }
  // 商机在正式建档时同步预留项目编号；项目与商机共用一套编号，转项目时直接复用。
  let projectNumber = bn.project_number || null;
  if (!projectNumber) {
    try {
      const reserved = await reserveProjectNumberForOpportunity({
        businessType: fields.businessType || fields.industry,
        name: fields.name,
        requestId,
        localOpportunityId: localOppId,
      });
      if (reserved.ok) {
        projectNumber = reserved.number;
        ensureCollab().prepare('UPDATE business_numbers SET project_number=? WHERE request_id=?')
          .run(projectNumber, requestId);
      }
    } catch { /* 项目编号预留失败不阻断商机建档；转换时会再尝试 */ }
  }
  return finalizeTwenty(user, draftId, { ...bn, project_number: projectNumber || bn.project_number || null }, {
    requestId,
    fields,
    row,
    beforeRemoteWrite,
  });
}

/**
 * Reconcile a server-verified remote opportunity ID after a process restart.
 *
 * Calling confirmIntake again would treat the business number as CREATING and
 * issue a second remote create. This repair path only persists the verified ID
 * and replays idempotent local steps.
 */
export async function reconcileIntakeRemoteSuccess(
  user,
  draftId,
  {
    revision,
    requestId,
    remoteId,
    beforeRemoteWrite,
  } = {},
) {
  const bindingRequestId = String(requestId || '').trim();
  const verifiedRemoteId = String(remoteId || '').trim();
  if (!bindingRequestId || !verifiedRemoteId) {
    return fail('MISSING_REQUIRED', '缺少已核验的请求键或远端商机标识');
  }
  const row = getDraftUnsafe(draftId);
  if (!row || row.target_type !== INTAKE_TARGET_TYPE) {
    return fail('NOT_FOUND', '商机草稿不存在');
  }
  const access = accessIntakeDraftForConfirmation(
    row,
    user,
    bindingRequestId,
  );
  if (!access.ok) {
    return fail('FORBIDDEN', '你不是该商机草稿的授权确认人');
  }
  if (revision == null || Number(revision) !== Number(row.revision)) {
    return fail('STALE_REVISION', '版本已变，请基于最新草稿核对远端结果', {
      currentRevision: row.revision,
    });
  }
  const requestBinding = validateIntakeRequestBinding(
    row,
    user,
    bindingRequestId,
    { retrying: true },
  );
  if (!requestBinding.ok) return requestBinding;

  const bn = getNumberByRequest(bindingRequestId);
  if (!bn
      || String(bn.local_opportunity_id || '') !== String(row.target_id || '')) {
    return fail('REQUEST_CONFLICT', '请求键与商机草稿不匹配');
  }
  const knownRemoteId = String(bn.twenty_id || getProfile(row.target_id)?.twenty_id || '');
  if (knownRemoteId && knownRemoteId !== verifiedRemoteId) {
    return fail('REQUEST_CONFLICT', '同一请求已有不同的远端商机标识');
  }
  if (typeof beforeRemoteWrite === 'function') {
    const guarded = await beforeRemoteWrite();
    if (!guarded?.ok) return guarded;
  }

  persistRemoteCreateSuccess(bn, verifiedRemoteId);
  const db = ensureCollab();
  const fields = mapItemsToFields(draftItems(draftId));
  const local = completeIntakeLocalSteps({
    db,
    bn: { ...bn, twenty_id: verifiedRemoteId },
    localOppId: row.target_id,
    fields,
    remoteOpportunity: { id: verifiedRemoteId },
    user,
    draftRow: row,
  });
  let actionId = null;
  const maintenanceOwnerUserid = fields.maintenanceOwnerUserid;
  if (maintenanceOwnerUserid && verifyOwnerUserid(maintenanceOwnerUserid).ok) {
    actionId = queueAssignedNotify(db, {
      number: bn.number,
      twentyId: verifiedRemoteId,
      localOppId: row.target_id,
      maintenanceOwnerUserid,
      decisionOwnerUserid: fields.decisionOwnerUserid,
      customer: fields.customer,
    });
  } else if (maintenanceOwnerUserid) {
    queueAssignedNotify(db, {
      number: bn.number,
      twentyId: verifiedRemoteId,
      localOppId: row.target_id,
      maintenanceOwnerUserid: null,
      undelivered: true,
      intended: maintenanceOwnerUserid,
      customer: fields.customer,
    });
  }
  if (local.failedSteps.length) {
    try { markIntakeExecutionPartial(row, bindingRequestId); } catch { /* preserve status */ }
  } else {
    try {
      markIntakeExecutionSucceeded(row, bindingRequestId, user);
    } catch {
      /* The verified remote receipt remains durable. */
    }
  }
  return ok({
    replayed: true,
    number: bn.number,
    projectNumber: getProfile(row.target_id)?.project_number || bn.project_number || null,
    twentyId: verifiedRemoteId,
    profile: getProfile(row.target_id) || null,
    actionId,
    status: local.failedSteps.length ? 'PARTIAL' : 'ACTIVE',
    partial: local.failedSteps.length > 0,
    failedSteps: local.failedSteps,
    members: local.members,
  });
}

function completeIntakeLocalSteps({
  db,
  bn,
  localOppId,
  fields,
  remoteOpportunity,
  user,
  draftRow,
}) {
  const failedSteps = [];

  try {
    upsertProfile({
      localId: localOppId,
      twentyId: remoteOpportunity.id,
      number: bn.number,
      projectNumber: bn.project_number || null,
      categoryCode: bn.category_code,
      status: 'ACTIVE',
      customerId: fields.entityId ?? null,
      maintenanceOwnerUserid: fields.maintenanceOwnerUserid ?? null,
      decisionOwnerUserid: fields.decisionOwnerUserid ?? null,
    });
    db.prepare("UPDATE business_numbers SET profile_state='ACTIVE' WHERE request_id=?")
      .run(bn.request_id);
  } catch {
    failedSteps.push('PROFILE');
    db.prepare("UPDATE business_numbers SET profile_state='FAILED' WHERE request_id=?")
      .run(bn.request_id);
  }

  try {
    writeIntakeExt(localOppId, fields);
    db.prepare("UPDATE business_numbers SET ext_state='ACTIVE' WHERE request_id=?")
      .run(bn.request_id);
  } catch {
    failedSteps.push('INTAKE_EXT');
    db.prepare("UPDATE business_numbers SET ext_state='FAILED' WHERE request_id=?")
      .run(bn.request_id);
  }

  let members = null;
  try {
    const memberResult = setMembers(localOppId, {
      maintenanceOwnerUserid: fields.maintenanceOwnerUserid,
      decisionOwnerUserid: fields.decisionOwnerUserid,
      collaboratorUserids: parseArr(fields.collaboratorUserids),
      roleSlots: parseObj(fields.roleSlots),
    });
    members = memberResult?.members || null;
    db.prepare("UPDATE business_numbers SET members_state='ACTIVE' WHERE request_id=?")
      .run(bn.request_id);
  } catch {
    failedSteps.push('MEMBERS');
    db.prepare("UPDATE business_numbers SET members_state='FAILED' WHERE request_id=?")
      .run(bn.request_id);
  }

  if (failedSteps.length) {
    try { markIntakeExecutionPartial(draftRow, bn.request_id); } catch { /* durable receipt remains */ }
  }
  return { failedSteps, members };
}

/**
 * 确认建档前把联系人绑定到商机客户：
 * - 已选 contactId 必须属于该客户；
 * - 只有姓名时优先复用客户下同名联系人，否则创建联系人；
 * - 联系人不能跨客户复用，避免“重名联系人”误绑。
 */
async function resolveIntakeContact(user, fields, draftId) {
  const companyId = String(fields.entityId || fields.companyId || '').trim();
  if (!companyId) {
    return fail('COMPANY_REQUIRED', '请先确认商机客户单位后再绑定联系人');
  }
  let people;
  try {
    people = await listPeople(user, '', companyId);
  } catch {
    return fail('CRM_UNAVAILABLE', '暂时无法核验客户联系人，请稍后重试');
  }
  const selectedId = String(fields.contactId || '').trim();
  if (selectedId) {
    const selected = people.find((person) => String(person.id) === selectedId);
    if (!selected) return fail('CONTACT_NOT_IN_CUSTOMER', '所选联系人不属于该客户，请重新选择');
    return ok({ contactId: selected.id, contactName: selected.name });
  }
  const name = String(fields.contact || '').trim();
  if (!name) return fail('CONTACT_REQUIRED', '商机必须有一个联系人');
  const exact = people.find((person) => String(person.name || '').trim() === name);
  if (exact) return ok({ contactId: exact.id, contactName: exact.name });
  try {
    const created = await createPerson(user, {
      name,
      companyId,
      phone: fields.contactPhone || '',
      operationKey: `intake-contact:${draftId}`,
    });
    return ok({ contactId: created.id, contactName: created.name || name });
  } catch (error) {
    return fail(
      error?.code === 'FORBIDDEN' ? 'FORBIDDEN' : 'CONTACT_CREATE_FAILED',
      error?.message || '联系人创建失败，请从客户联系人中选择',
    );
  }
}

/** 写 Twenty（发号后）；失败保持 CREATING，返回 REMOTE_*；成功置 ACTIVE + profile + members + 通知 */
async function finalizeTwenty(user, draftId, bn, extra = {}) {
  const db = ensureCollab();
  const localOppId = bn.local_opportunity_id || extra.localOppId;
  const fields = extra.fields || mapItemsToFields(draftItems(draftId));
  const draftRow = extra.row || getDraftUnsafe(draftId);
  const requestId = String(extra.requestId || bn.request_id || '');
  const checkBeforeRemoteWrite = async () => {
    if (typeof extra.beforeRemoteWrite !== 'function') return null;
    const guarded = await extra.beforeRemoteWrite();
    return guarded?.ok ? null : guarded;
  };

  if (!draftRow || draftRow.target_type !== INTAKE_TARGET_TYPE
    || String(localOppId || '') !== String(draftRow.target_id || '')) {
    return fail('REQUEST_CONFLICT', '发号记录与商机草稿不匹配');
  }
  const access = accessIntakeDraftForConfirmation(draftRow, user, requestId);
  if (!access.ok) return fail('FORBIDDEN', '你不是该商机草稿的授权确认人');
  const bindingCheck = validateIntakeRequestBinding(draftRow, user, requestId, { retrying: true });
  if (!bindingCheck.ok) return bindingCheck;

  // 已 ACTIVE → 幂等回放，并补做失败过的本地子步骤
  if (bn.status === 'ACTIVE') {
    let remoteId = bn.twenty_id || getProfile(localOppId)?.twenty_id || getProfile(bn.number)?.twenty_id;
    if (!remoteId) {
      const blocked = await checkBeforeRemoteWrite();
      if (blocked) {
        try { markIntakeExecutionFailed(draftRow, requestId); } catch { /* preserve gate result */ }
        return blocked;
      }
      try {
        const recovered = await writeTwentyOpportunity(fields, bn, user);
        remoteId = recovered?.id || null;
        if (remoteId) persistRemoteCreateSuccess(bn, remoteId);
      } catch {
        remoteId = null;
      }
    }
    if (!remoteId) {
      setRemoteCreateState(requestId, 'UNKNOWN');
      return fail('REMOTE_UNKNOWN', '商机已发号，但远端 Twenty 标识尚未恢复', {
        number: bn.number,
        status: 'ACTIVE',
        retryWithSameRequestId: true,
      });
    }
    const local = completeIntakeLocalSteps({
      db,
      bn: { ...bn, twenty_id: remoteId },
      localOppId,
      fields,
      remoteOpportunity: { id: remoteId },
      user,
      draftRow,
    });
    if (!local.failedSteps.length) {
      try { markIntakeExecutionSucceeded(draftRow, requestId, user); } catch { /* status repair is best-effort */ }
    }
    const profile = getProfile(localOppId) || getProfile(bn.number);
    return ok({
      replayed: true,
      number: bn.number,
      projectNumber: getProfile(localOppId)?.project_number || bn.project_number || null,
      twentyId: remoteId,
      profile: profile || null,
      actionId: null,
      status: local.failedSteps.length ? 'PARTIAL' : 'ACTIVE',
      partial: local.failedSteps.length > 0,
      failedSteps: local.failedSteps,
    });
  }

  // 写 Twenty（发号事务外）。客户消歧 + 建商机（复用 createOpportunity 内部逻辑，避免二次建）
  let twentyOpp;
  const blocked = await checkBeforeRemoteWrite();
  if (blocked) {
    try { markIntakeExecutionFailed(draftRow, requestId); } catch { /* preserve gate result */ }
    return blocked;
  }
  setRemoteCreateState(requestId, 'IN_PROGRESS');
  try {
    twentyOpp = await writeTwentyOpportunity(fields, bn, user);
  } catch (e) {
    const unknown = /timeout|ETIMEDOUT|ECONNRESET|socket|network|unknown/i.test(String(e?.message || e));
    setRemoteCreateState(requestId, unknown ? 'UNKNOWN' : 'FAILED');
    try { markIntakeExecutionFailed(draftRow, requestId); } catch { /* preserve remote error */ }
    return fail(unknown ? 'REMOTE_UNKNOWN' : 'REMOTE_FAILED', `商机已发号 ${bn.number}，但写 Twenty 失败：${e?.message || e}`, {
      number: bn.number, status: 'CREATING', retryWithSameRequestId: true,
    });
  }
  if (!twentyOpp || !twentyOpp.id) {
    setRemoteCreateState(requestId, 'UNKNOWN');
    try { markIntakeExecutionFailed(draftRow, requestId); } catch { /* preserve remote error */ }
    return fail('REMOTE_UNKNOWN', `商机已发号 ${bn.number}，但 Twenty 返回空结果`, {
      number: bn.number, status: 'CREATING', retryWithSameRequestId: true,
    });
  }

  // 先把远端唯一标识稳定落盘，再执行可恢复的本地子步骤。
  try {
    persistRemoteCreateSuccess(bn, twentyOpp.id);
  } catch {
    return fail('OUTCOME_UNKNOWN', `商机已发号 ${bn.number}，但远端标识落盘失败`, {
      number: bn.number,
      twentyId: twentyOpp.id,
      status: 'CREATING',
      retryWithSameRequestId: true,
    });
  }
  const local = completeIntakeLocalSteps({
    db,
    bn,
    localOppId,
    fields,
    remoteOpportunity: twentyOpp,
    user,
    draftRow,
  });

  // 通知维护人（outbox opportunity.assigned）——未绑定不虚构送达
  const displayNumber = bn.project_number || bn.number;
  let actionId = null;
  const maint = fields.maintenanceOwnerUserid;
  if (maint && verifyOwnerUserid(maint).ok) {
    actionId = queueAssignedNotify(db, {
      number: displayNumber, twentyId: twentyOpp.id, localOppId,
      maintenanceOwnerUserid: maint, decisionOwnerUserid: fields.decisionOwnerUserid,
      customer: fields.customer,
    });
  } else if (maint) {
    // 维护人未通过认证/未绑定 → 记通知未送达（不做假送达）
    queueAssignedNotify(db, {
      number: displayNumber, twentyId: twentyOpp.id, localOppId,
      maintenanceOwnerUserid: null, undelivered: true, intended: maint,
      customer: fields.customer,
    });
  }

  if (!local.failedSteps.length) {
    try { markIntakeExecutionSucceeded(draftRow, requestId, user); } catch { /* remote receipt is durable */ }
  }
  const profile = getProfile(localOppId);
  return ok({
    number: bn.number,
    projectNumber: profile?.project_number || bn.project_number || displayNumber,
    twentyId: twentyOpp.id,
    profile,
    actionId,
    status: local.failedSteps.length ? 'PARTIAL' : 'ACTIVE',
    partial: local.failedSteps.length > 0,
    failedSteps: local.failedSteps,
    members: local.members,
    ownerSync: twentyOpp.ownerSync || null,
  });
}

/** 通过 repo 建 Twenty 商机（含客户消歧；允许传入已解析 companyId 避免二次建） */
async function writeTwentyOpportunity(fields, bn, user) {
  // Web 草稿中的 entityId 已是 Twenty company id，优先使用用户明确选择的单位。
  let companyId = fields.companyId || fields.entityId || null;
  const customer = fields.customer;
  if (!companyId && customer) {
    const candidates = await findCompanies(customer);
    const resolved = resolveCompany(candidates, customer);
    if (resolved.kind === 'ambiguous') {
      const err = new Error(`客户「${customer}」存在 ${resolved.candidates.length} 个相似抬头，请说明`);
      err.code = 'AMBIGUOUS_COMPANY';
      throw err;
    }
    if (resolved.kind === 'unique') {
      companyId = resolved.company.id;
    } else if (resolved.kind === 'none' && fields.createCustomer !== false) {
      const company = await createCompany(customer, {
        operationKey: `${bn.request_id}:company`,
      });
      companyId = company.id;
    }
  }
  const name = fields.name || `${customer || '商机'}-商机`;
  const ownerSync = ownerMappingOf(fields.maintenanceOwnerUserid);
  const opportunity = await createOpportunityRecord({
    name,
    stage: 'LEAD',
    amountYuan: fields.amountYuan,
    closeDate: fields.closeDate,
    companyId,
    ownerMemberId: ownerSync.memberId || undefined,
    operationKey: bn.request_id,
  });
  if (fields.contactId) {
    await linkVerifiedOpportunityContact(user, {
      opportunityId: opportunity.id,
      personId: fields.contactId,
      contactRole: 'primary',
      isPrimary: true,
      source: 'intake',
    });
  }
  return { ...opportunity, ownerSync };
}

function normalizeSourceCode(value) {
  if (value == null || value === '') return null;
  const raw = String(value).trim();
  const upper = raw.toUpperCase();
  const codes = new Set(['REFERRAL', 'EXHIBITION', 'INBOUND', 'OUTBOUND', 'OLD_CUSTOMER', 'PARTNER', 'OTHER']);
  if (codes.has(upper)) return upper;
  const labels = {
    转介绍: 'REFERRAL',
    展会: 'EXHIBITION',
    主动咨询: 'INBOUND',
    主动开拓: 'OUTBOUND',
    老客户: 'OLD_CUSTOMER',
    渠道伙伴: 'PARTNER',
    其他: 'OTHER',
  };
  return labels[raw] || 'OTHER';
}

/** 把接入草稿的联系人/来源/金额/落地日写入扩展表，保证回读不丢。 */
function writeIntakeExt(localOppId, fields = {}) {
  const db = ensureCollab();
  const now = nowSql();
  const sourceCode = normalizeSourceCode(fields.sourceCode ?? fields.source);
  const requirementSummary = fields.requirementSummary ?? fields.requirement;
  const contactIds = fields.contactIds
    ?? (fields.contactId
      ? [String(fields.contactId)]
      : (fields.contact == null || fields.contact === '' ? null : [String(fields.contact)]));
  const pairs = {
    contact: fields.contact,
    contactIds,
    source: fields.source,
    sourceCode,
    amountYuan: fields.amountYuan,
    closeDate: fields.closeDate,
    requirement: fields.requirement,
    requirementSummary,
    nextStep: fields.nextStep,
    region: fields.region,
    businessType: fields.businessType,
  };
  for (const [field, val] of Object.entries(pairs)) {
    if (val == null || val === '') continue;
    db.prepare(`INSERT INTO crm_opp_meta_ext (opportunity_id, field, value, updated_at) VALUES (?,?,?,?)
      ON CONFLICT(opportunity_id, field) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
      .run(String(localOppId), field, JSON.stringify(val), now);
  }
}

function queueAssignedNotify(db, p) {
  const id = uid('act');
  // 写动作台账（可查）
  try {
    db.prepare('INSERT OR REPLACE INTO actions (id,actor,type,target_id,payload,status,result,created_at) VALUES (?,?,?,?,?,?,?,?)').run(
      id, p.maintenanceOwnerUserid || null, 'opportunity.assigned', p.localOppId || null,
      JSON.stringify({ number: p.number, twentyId: p.twentyId, customer: p.customer }), 'DONE',
      JSON.stringify({ twentyId: p.twentyId }), nowSql(),
    );
  } catch { /* ignore */ }
  const dedupe = `opp-assigned:${p.number}`;
  // 维护人已认证 → 入 outbox 待发送；未认证 → 记未送达（recipient=null，payload 标明）
  db.prepare('INSERT OR IGNORE INTO outbox (id,event,recipient_user_id,payload,status,attempts,dedupe_key,created_at) VALUES (?,?,?,?,?,0,?,?)').run(
    uid('notify'), 'opportunity.assigned', p.maintenanceOwnerUserid || null,
    JSON.stringify({
      number: p.number, twentyId: p.twentyId, localOppId: p.localOppId, customer: p.customer,
      delivered: !p.undelivered, intended: p.intended || null,
    }),
    'PENDING', dedupe, nowSql(),
  );
  return id;
}

// ============================================================
// 草稿辅助
// ============================================================
function draftItems(draftId) {
  const db = ensureCollab();
  return db.prepare('SELECT * FROM change_draft_items WHERE draft_id=? ORDER BY created_at').all(String(draftId));
}

function mapItemsToFields(items) {
  const fields = {};
  for (const it of items || []) {
    // 差异项值可能是 JSON 文本；尽力还原
    fields[it.field] = parseMaybeJson(it.new_value);
  }
  return fields;
}

function parseMaybeJson(v) {
  if (v == null) return v;
  const s = String(v);
  if (s === 'true') return true;
  if (s === 'false') return false;
  if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
    try { return JSON.parse(s); } catch { return s; }
  }
  return s;
}
function parseArr(v) { if (Array.isArray(v)) return v; if (!v) return []; try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } }
function parseObj(v) { if (v && typeof v === 'object' && !Array.isArray(v)) return v; if (!v) return {}; try { const o = JSON.parse(v); return o && typeof o === 'object' ? o : {}; } catch { return {}; } }

/** 草稿置回 READY（缺类别等）——只改状态，不触发副作用 */
function patchBackToReady(draftId, user) {
  const db = ensureCollab();
  const row = getDraftUnsafe(draftId);
  if (!row) return;
  if (!['COLLECTING', 'READY', 'PENDING_CONFIRM'].includes(row.status)) return;
  db.prepare("UPDATE change_drafts SET status='READY', updated_at=? WHERE id=?").run(nowSql(), String(draftId));
  db.prepare("UPDATE change_confirm_tasks SET status='EXPIRED' WHERE draft_id=? AND status='PENDING'").run(String(draftId));
}

// ============================================================
// 4) 薄封装：listIntakePending / getIntakeDraft
// ============================================================
export function listIntakePending(user, opts = {}) {
  const base = listPending(user, opts);
  const filterIntake = (arr) => arr.filter((d) => d.targetType === INTAKE_TARGET_TYPE);
  return {
    toConfirm: filterIntake(base.toConfirm),
    mine: filterIntake(base.mine),
    executed: filterIntake(base.executed),
  };
}

export function getIntakeDraft(draftId, viewer) {
  return getDraft(draftId, viewer);
}

// ============================================================
// 4b) 草稿读取鉴权（F02）：先鉴权再取视图
// ============================================================
/**
 * 判断 viewer 是否有权读取某接入草稿的完整内容。
 * 允许：发起人 / 管理员(level>=100) / 该草稿确认任务的授权确认人（role 或 userid 命中）。
 * 其它人一律无权（不暴露草稿存在性与关键内容）。
 * @returns {{ok:true, row:object, draft:object} | {ok:false, code:'NOT_FOUND'|'FORBIDDEN'}}
 */
export function checkIntakeDraftAccess(draftId, viewer) {
  const row = getDraftUnsafe(draftId);
  if (!row) return { ok: false, code: 'NOT_FOUND' };
  if (row.target_type !== INTAKE_TARGET_TYPE) return { ok: false, code: 'NOT_FOUND' };
  const uidViewer = String(viewer?.userid || '');
  const isAdminViewer = Number(viewer?.level || 0) >= 100 || viewer?.roleCode === 'admin';
  const isInitiatorViewer = uidViewer !== '' && uidViewer === String(row.initiator_userid || '');
  if (isAdminViewer || isInitiatorViewer) return { ok: true, row, draft: row };
  // 授权确认人：草稿存在针对本用户/本岗位的确认任务
  try {
    const db = ensureCollab();
    const tasks = db.prepare("SELECT * FROM change_confirm_tasks WHERE draft_id=? AND status='PENDING'").all(String(draftId));
    const userRole = viewer?.roleCode ?? viewer?.role;
    const hit = tasks.some((t) => {
      if (t.required_userid) return String(t.required_userid) === uidViewer;
      if (t.required_role) return t.required_role === userRole;
      return false;
    });
    if (hit) return { ok: true, row, draft: row };
  } catch { /* ignore */ }
  return { ok: false, code: 'FORBIDDEN' };
}

// ============================================================
// 5) 展示视图 / 编辑 —— 供三段卡与补全动作复用（内部读，不裁权限）
// ============================================================
/**
 * 读接入草稿的「完整字段视图」（内部键→值），供三段卡中文展示与补全后再渲染。
 * 不裁权限：仅在本进程内被 router / dispatcher 调用，用户面由 intakePresentation 做中文与脱敏。
 * @param {string} draftId
 * @returns {{ok:true, view, draftStatus, revision, targetId, missing}} | {ok:false,code}
 */
export function getIntakeView(draftId) {
  const row = getDraftUnsafe(draftId);
  if (!row) return fail('NOT_FOUND', '草稿不存在');
  if (row.target_type !== INTAKE_TARGET_TYPE) return fail('WRONG_TARGET', '不是商机接入草稿');
  // 读取人员候选（仅 verified 人员）：供前端「可搜索人员列表」过滤选择，不默认任何人
  let people = [];
  try {
    people = listVerifiedUsers().map((u) => ({
      userid: u.userid,
      name: u.name || u.userid,
      dept: u.dept || '',
      role: u.role || '',
    }));
  } catch { /* ignore */ }
  const fields = mapItemsToFields(draftItems(draftId));
  const rec = recommendAssignment({
    customer: fields.customer,
    businessType: fields.businessType,
    industry: fields.businessType,
    amountYuan: fields.amountYuan,
    region: fields.region,
    explicitMaintenance: fields.maintenanceOwnerUserid,
    explicitDecision: fields.decisionOwnerUserid,
  });
  return ok({
    view: {
      name: fields.name,
      customer: fields.customer,
      entityId: fields.entityId,
      businessType: fields.businessType,
      categoryCode: fields.categoryCode || rec.categoryCode || null,
      amountYuan: fields.amountYuan,
      source: fields.source,
      contact: fields.contact,
      closeDate: fields.closeDate,
      requirement: fields.requirement,
      nextStep: fields.nextStep,
      region: fields.region,
      maintenanceOwnerUserid: fields.maintenanceOwnerUserid || rec.suggested?.maintenanceOwnerUserid || null,
      decisionOwnerUserid: fields.decisionOwnerUserid || rec.suggested?.decisionOwnerUserid || null,
      collaboratorUserids: parseArr(fields.collaboratorUserids),
      roleSlots: parseObj(fields.roleSlots),
    },
    draftStatus: row.status,
    revision: row.revision,
    targetId: row.target_id,
    missing: rec.missing,
    pending: rec.pending,
    approverUserid: row.approver_userid || null,
    approverName: row.approver_name || null,
    people, // 仅已验证人员（前端可搜索选择；不含 pending/未认证）
  });
}

/**
 * 补全/修改草稿字段（E07：「金额改成25万」更新同草稿）。走 changeDraft.patchDraft（升 revision）。
 * 只接受受控字段；金额用 amountYuan（元）；落地日 closeDate。
 * 负责人（maintenanceOwnerUserid/decisionOwnerUserid）先经 verifyOwnerUserid 校验，未认证拒绝。
 * 支持 patch.expectedRevision（可选）：不一致返回 STALE_REVISION，用于 E08 旧卡失效。
 * @returns {{ok:true, draftId, revision, view, missing, pending}} | {ok:false,code,message}
 */
export function updateIntakeDraft(
  user,
  draftId,
  patch = {},
  { allowWhileConsuming = false } = {},
) {
  if (!canDoAction(user, 'opportunity.manage')) {
    return fail('FORBIDDEN', '无商机管理权限');
  }
  const row = getDraftUnsafe(draftId);
  if (!row) return fail('NOT_FOUND', '草稿不存在');
  if (row.target_type !== INTAKE_TARGET_TYPE) return fail('WRONG_TARGET', '不是商机接入草稿');
  if (!['COLLECTING', 'READY', 'PENDING_CONFIRM'].includes(row.status)) {
    return fail('BAD_STATE', '当前草稿状态不可修改');
  }
  if (!allowWhileConsuming && hasConsumingDshPresentation(draftId)) {
    return fail('CONFIRMATION_IN_PROGRESS', '该草稿正在确认，暂不可修改');
  }
  const entityScopeError = checkEntityScope(user, patch.entityId);
  if (entityScopeError) return entityScopeError;
  // E08 旧卡失效：若客户端携带旧 revision，基于旧版本提交 → 拒绝并提示刷新（不覆盖新值）
  if (patch && patch.expectedRevision != null && Number(patch.expectedRevision) !== Number(row.revision)) {
    return fail('STALE_REVISION', '该项已有更新，请查看最新版本', { currentRevision: row.revision });
  }
  const rows = draftItems(draftId);
  // 先备份「原值」（补全/修改前），再合并覆盖
  let stashed = {};
  try { stashed = JSON.parse(row.visibility_scope || '{}') || {}; } catch { stashed = {}; }
  stashed.originalValues = {};
  for (const it of rows) stashed.originalValues[it.field] = parseMaybeJson(it.new_value);
  try { db.prepare('UPDATE change_drafts SET visibility_scope=? WHERE id=?').run(JSON.stringify(stashed), String(draftId)); } catch { /* ignore */ }

  const existingFields = new Set(rows.map((it) => it.field));
  const allowed = [
    'name',
    'customer',
    'entityId',
    'businessType',
    'amountYuan',
    'source',
    'contact',
    'closeDate',
    'requirement',
    'nextStep',
    'region',
    'createCustomer',
  ];
  const items = [];
  for (const key of allowed) {
    if (patch[key] === undefined) continue;
    if (patch[key] === null || patch[key] === '') continue; // 空值跳过（不写空字符串字段）
    items.push({ field: key, oldValue: null, newValue: patch[key], op: 'opportunity.manage' });
  }
  // 业务类型变化时，如可识别则同步更新 categoryCode
  if (patch.businessType !== undefined) {
    const code = categoryCodeOf(patch.businessType);
    if (code) items.push({ field: 'categoryCode', oldValue: null, newValue: code, op: 'opportunity.manage' });
  }
  // 负责人：先经 verified 校验，未认证/pending 直接拒绝（不落库，提示换人）
  const ownerChecks = [
    ['maintenanceOwnerUserid', '主维护人'],
    ['decisionOwnerUserid', '决策负责人'],
  ];
  for (const [key, label] of ownerChecks) {
    if (patch[key] === undefined) continue;
    const uidVal = patch[key];
    if (uidVal === null || uidVal === '') {
      // 允许清空（置空会被 patchDraft 写为空值，视图回退为推荐/未指定）
      items.push({ field: key, oldValue: null, newValue: '', op: 'opportunity.assign_owner' });
      continue;
    }
    const v = verifyOwnerUserid(String(uidVal));
    if (!v.ok) {
      return fail('OWNER_UNVERIFIED', `${label}「${uidVal}」未通过认证（${v.reason}），请选择已认证人员`, {
        field: key, reason: v.reason,
      });
    }
    items.push({ field: key, oldValue: null, newValue: String(uidVal), op: 'opportunity.assign_owner' });
  }
  if (!items.length) return fail('NO_CHANGE', '没有可更新的字段');
  // 只保留已有字段或受控字段
  const filtered = items.filter((it) => existingFields.has(it.field) || allowed.includes(it.field) || it.field === 'categoryCode'
    || it.field === 'maintenanceOwnerUserid' || it.field === 'decisionOwnerUserid');
  const res = patchDraft(user, draftId, { expectedRevision: row.revision, patch: filtered });
  if (!res.ok) return res;
  const view = getIntakeView(draftId);
  return ok({
    draftId,
    revision: res.revision,
    view: view.ok ? view.view : null,
    draftStatus: view.draftStatus,
    missing: view.ok ? view.missing : [],
    pending: view.ok ? view.pending : undefined,
  });
}

/**
 * 卡片回调：处理「新增商机」草稿三段卡的按钮（confirm_draft / fill_draft / edit_draft / cancel_draft）。
 * 由 callbackDispatcher 调用；token 由服务器 actionRegistry 生成，此处 resolveAction 校验白名单。
 * 返回 {handled, action, result}。
 */
export async function handleIntakeCardClick(client, frame) {
  const { resolveAction } = await import('../botOutput/actionRegistry.js');
  const { buildCollectingCardView, buildReadyCardView, buildResultCardView } = await import('./intakePresentation.js');
  const { workbenchUrl } = await import('../workbenchLinks.js');
  const { identityEntry, resolveUser } = await import('../authz.js');

  const event = frame?.body?.event || {};
  const key = String(event.event_key || '');
  const actor = frame?.body?.from?.userid || '';
  const callbackChatid = String(frame?.body?.chatid || event.chatid || '');
  const resolved = await resolveAction(key);
  if (!resolved.ok) return { handled: false, action: null, result: null };
  const action = resolved.action;
  if (!['confirm_draft', 'fill_draft', 'edit_draft', 'cancel_draft'].includes(action)) {
    return { handled: false, action, result: null };
  }
  if (identityEntry(actor)?.verified !== true) return { handled: true, action, result: { ok: false, code: 'UNVERIFIED' } };
  if (resolved.ownerUserid && String(resolved.ownerUserid) !== String(actor)) {
    return { handled: true, action, result: { ok: false, code: 'NOT_OWNER' } };
  }
  if (resolved.chatid && String(resolved.chatid) !== callbackChatid) {
    return { handled: true, action, result: { ok: false, code: 'WRONG_CHAT' } };
  }

  const user = resolveUser(actor);
  const draftId = resolved.draftId;
  const updateCard = async (payload) => {
    try { await client.updateTemplateCard(frame, { task_id: event.task_id, ...payload }, [actor]); } catch {
      /* 超窗口/更新失败：降级为文本回执，保证点了一定有反馈（不静默） */
      try {
        const title = payload?.main_title?.title || '操作结果';
        const desc = payload?.main_title?.desc || '';
        if (typeof client.sendMessage === 'function') await client.sendMessage(actor, `${title}：${desc}`);
      } catch { /* ignore */ }
    }
  };
  const jump = (id) => {
    const url = workbenchUrl(`cd:${id}`);
    return url ? { card_action: { type: 1, url }, jump_list: [{ type: 1, title: '在工作台查看/修改', url }] } : {};
  };

  if (!draftId) {
    await updateCard({ card_type: 'text_notice', main_title: { title: '操作已失效', desc: '草稿不存在，请重新「新增商机」。' } });
    return { handled: true, action, result: { ok: false, code: 'NO_DRAFT' } };
  }

  // token 元数据是入口提示，业务边界仍须重新校验草稿归属/确认权。
  const access = checkIntakeDraftAccess(draftId, user);
  if (!access.ok) {
    await updateCard({ card_type: 'text_notice', main_title: { title: '该操作无法处理', desc: '草稿不存在，或你没有办理权限。' } });
    return { handled: true, action, result: { ok: false, code: access.code || 'FORBIDDEN' } };
  }
  if (!INTAKE_CONFIRMABLE_STATUSES.has(access.row.status)) {
    await updateCard({ card_type: 'text_notice', main_title: { title: '草稿已结束', desc: '该确认单已结束，本次没有改动任何数据。' } });
    return { handled: true, action, result: { ok: false, code: 'BAD_STATE', currentStatus: access.row.status } };
  }
  if (resolved.expectedRevision != null && Number(resolved.expectedRevision) !== Number(access.row.revision)) {
    await updateCard({ card_type: 'text_notice', main_title: { title: '该操作已失效', desc: '草稿已更新，请使用最新卡片。' } });
    return { handled: true, action, result: { ok: false, code: 'STALE_REVISION', currentRevision: access.row.revision } };
  }

  if (action === 'cancel_draft') {
    if (hasConsumingDshPresentation(draftId)) {
      await updateCard({ card_type: 'text_notice', main_title: { title: '正在确认', desc: '该草稿正在执行确认，请等待结果后再取消。' } });
      return { handled: true, action, result: { ok: false, code: 'CONFIRMATION_IN_PROGRESS' } };
    }
    try {
      const { cancel } = await import('./changeDraft.js');
      const c = cancel(user, draftId, {
        expectedRevision: resolved.expectedRevision ?? access.row.revision,
      });
      if (c.ok) supersedeDshPresentations(draftId);
      await updateCard({ card_type: 'text_notice', main_title: { title: '已取消建档', desc: '本次商机草稿已取消，未建档、未发号。' } });
      return { handled: true, action, result: { ok: Boolean(c.ok), status: 'CANCELLED' } };
    } catch {
      await updateCard({ card_type: 'text_notice', main_title: { title: '已取消建档', desc: '本次商机草稿已取消。' } });
      return { handled: true, action, result: { ok: true, status: 'CANCELLED' } };
    }
  }

  if (action === 'fill_draft' || action === 'edit_draft') {
    // F15：不再要求「在对话里按文字格式回复」——改为给出可点「补全/修改」入口（手机轻表单 #draft=id）
    // 与「在工作台查看/修改」深链；手机端点卡即进草稿补全页，网页与企微同一草稿同一 requestId 幂等。
    const iv = getIntakeView(draftId);
    if (!iv.ok) {
      await updateCard({ card_type: 'text_notice', main_title: { title: '草稿不可用', desc: '草稿不存在或已结束。' } });
      return { handled: true, action, result: { ok: false, code: iv.code } };
    }
    const stage = (iv.pending || (iv.missing && iv.missing.length)) ? 'collecting' : 'ready';
    const cv = stage === 'ready' ? buildReadyCardView(iv.view) : buildCollectingCardView({ ...iv.view, missing: iv.missing });
    // 手机轻表单直达（#draft=<id>）+ 工作台草稿补全深链（/?draft=cd-<id>）
    const fillUrl = (() => {
      const base = workbenchUrl(`cd:${draftId}`);
      return base ? `${base}${base.includes('#') ? '' : '#draft=' + encodeURIComponent(draftId)}` : null;
    })();
    const missingCn = (iv.missing || []).map((m) => m.label || m.key).filter(Boolean);
    const desc = `点「补全」进入手机表单补齐信息${missingCn.length ? '（还差：' + missingCn.join('、') + '）' : ''}，或在工作台草稿页修改后确认。`;
    await updateCard({
      task_id: event.task_id,
      card_type: 'text_notice',
      main_title: { title: cv.title, desc: desc.slice(0, 120) },
      ...(fillUrl ? {
        card_action: { type: 1, url: fillUrl },
        jump_list: [
          { type: 1, title: stage === 'ready' ? '修改信息（手机表单）' : '补全信息（手机表单）', url: fillUrl },
          ...(workbenchUrl(`cd:${draftId}`) ? [{ type: 1, title: '在工作台查看/修改', url: workbenchUrl(`cd:${draftId}`) }] : []),
        ],
      } : jump(draftId)),
    });
    return { handled: true, action, result: { ok: true, stage, fillUrl: fillUrl || null, fillEntry: 'draft_form' } };
  }

  // confirm_draft：真实建档（幂等 requestId）
  // 无商机管理权限的发起人：这里不是「建档」，而是二次确认后提交给审核人。
  if (!canDoAction(user, 'opportunity.manage')) {
    const submitted = submitIntakeForApproval(user, draftId, {
      expectedRevision: resolved.expectedRevision,
    });
    if (!submitted.ok) {
      await updateCard({
        card_type: 'text_notice',
        main_title: {
          title: '提交审核未完成',
          desc: (submitted.message || submitted.code || '请稍后重试').slice(0, 120),
        },
      });
      return { handled: true, action, result: { ok: false, code: submitted.code || 'FAILED' } };
    }
    const approverName = submitted.approverName || submitted.approverUserid || '审核人';
    await updateCard({
      card_type: 'text_notice',
      main_title: {
        title: '已提交审核',
        desc: `已发送给 ${approverName}，审核通过后才会正式建档。`,
      },
      ...jump(draftId),
    });
    return {
      handled: true,
      action,
      result: {
        ok: true,
        status: 'PENDING_CONFIRM',
        submittedTo: submitted.approverUserid,
        submittedToName: submitted.approverName,
      },
    };
  }

  const requestId = resolved.requestId || `intake:${draftId}`;
  await updateCard({ card_type: 'text_notice', main_title: { title: '正在建档', desc: '正在预留项目编号并写入商机库，请稍候…' } });
  let r;
  try {
    r = await confirmIntake(user, draftId, { revision: resolved.expectedRevision, requestId });
  } catch (e) {
    await updateCard({ card_type: 'text_notice', main_title: { title: '建档未完成', desc: '系统繁忙，请稍后重试（不会重复发号）。' } });
    return { handled: true, action, result: { ok: false, code: 'EXCEPTION' } };
  }
  if (r.ok) {
    const displayNumber = r.projectNumber || r.profile?.project_number || r.number;
    const cv = buildResultCardView('created', { number: displayNumber, maintenanceOwnerUserid: r.profile?.maintenance_owner_userid });
    const oppUrl = workbenchUrl(`op:${r.twentyId || r.number}`);
    await updateCard({
      card_type: 'text_notice',
      main_title: { title: '商机已建档', desc: [`编号 ${r.number}`, ...(cv.fields || []).map((f) => `${f.label}：${f.after}`)].join(' / ').slice(0, 120) },
      ...(oppUrl ? { card_action: { type: 1, url: oppUrl }, jump_list: [{ type: 1, title: '查看商机', url: oppUrl }] } : {}),
    });
    return { handled: true, action, result: { ok: true, number: r.number, projectNumber: displayNumber, twentyId: r.twentyId, replayed: r.replayed || false } };
  }
  // 失败：保留草稿可重试
  await updateCard({ card_type: 'text_notice', main_title: { title: '建档未完成', desc: `${r.message || '请重试'}${r.number ? `（已发号 ${r.number}，重试不会重复发号）` : ''}`.slice(0, 120) } });
  return { handled: true, action, result: { ok: false, code: r.code || 'FAILED', number: r.number } };
}

/** 测试辅助：清空接入相关表（复用各模块 reset） */
export function __resetOpportunityIntakeForTest() {
  const db = ensureCollab();
  db.exec('DELETE FROM change_draft_items; DELETE FROM change_confirm_tasks; DELETE FROM change_drafts;');
  db.exec('DELETE FROM business_numbers; DELETE FROM number_sequences;');
  db.exec('DELETE FROM opportunity_profiles; DELETE FROM opportunity_members;');
  db.exec('DELETE FROM assignment_rules;');
  db.exec('DELETE FROM actions; DELETE FROM outbox;');
  return db;
}
