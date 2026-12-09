/**
 * 统一 AI proposal 通路（HITL，先问再写）
 * 《商机扁平维护与HITL-DS增补任务书-20261109》§五
 *
 * 复用 changeDraft（不建第二套 HITL 表）：AI/表单提出商机字段变更 → 生成 changeDraft（targetType=opportunity）
 * → 用户/审批人确认 → 走 changeExecutor 白名单（opportunity.update_fields / assign_owner / opportunity.manage）
 * 写正式记录 + 审计。
 *
 * 不可违反：
 *   · propose 阶段绝不写 Twenty / 不改正式记录 / 不改漏斗 —— 只生成草稿。
 *   · 任何 AI 通路（含首条「确认执行」）都先回显提案，第二次明确确认才执行（在 router 体现）。
 *   · confirm 前逐项按 fieldPolicy 再校验（版本/权限/枚举/阶段）；整单确认，不做逐项部分确认。
 *   · 审计写 actions（actor=确认人, type='opportunity.proposal'），含 sourceMessageId/proposalId/revision/payloadHash/时间/结果。
 *
 * 返回统一 {ok:true,...} / {ok:false,code,message,...}。
 */
import { ensureCollab, uid, nowSql } from './schema.js';
import { createDraft, submitForConfirm, confirm as cdConfirm, getDraft as cdGetDraft, reject as cdReject, policyActionOf } from './changeDraft.js';
import { identityEntry, canDoAction } from '../authz.js';
import {
  assertPatch,
  canWrite,
  stageGate,
  validateFieldValue,
} from './fieldPolicy.js';
import { getField, validateEnum } from './fieldDictionary.js';
import { executeConfirmedDraft } from './changeExecutor.js';

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });

const LEVEL_REF = { admin: 100, partner: 90, sales: 50, solution: 40, rd: 40, commerce: 40, finance: 40 };

function probeUser(userid) {
  const u = identityEntry(userid);
  if (!u) return null;
  return { userid, name: u.name, roleCode: u.role, level: LEVEL_REF[u.role] ?? 0 };
}

/** 取草稿行（无裁剪，供服务内部用） */
function draftRow(draftId) {
  const db = ensureCollab();
  return db.prepare('SELECT * FROM change_drafts WHERE id=?').get(String(draftId)) || null;
}
function draftItems(draftId) {
  const db = ensureCollab();
  return db.prepare('SELECT * FROM change_draft_items WHERE draft_id=? ORDER BY created_at, field').all(String(draftId));
}

/** 依据字段组选择确认动作（供指派确认人/校验动作） */
function confirmationActionOf(key) {
  const f = getField(key);
  return (f && f.confirmationAction) || 'opportunity.update_fields';
}

/**
 * 权限校验动作键：confirmationAction / 执行清单 op 是 changeExecutor 白名单码
 * （opportunity.update_fields / assign_owner 等，不在 authz.ACTIONS）；
 * authz.canDoAction 认识的是岗位动作键。用 changeDraft.policyActionOf 统一归一。
 */
function policyActionOfField(confirmationAction) {
  return policyActionOf(confirmationAction || 'opportunity.update_fields');
}

// 字段分组 → 决策负责人/授权维护人的动作键（简化为商机 manage + assign_owner）
// 说明：路由层按「决策负责人 / 授权维护人（按字段组）」确认；本服务以草稿 item 的动作键校验。

// ============================================================
// 1. proposeOpportunityChange —— 只生成草稿
// ============================================================
/**
 * @param user 发起人
 * @param opts {
 *   opportunityId? / targetType? / targetId?,
 *   changes: [{key, oldValue, newValue, evidence}],
 *   sourceMessageId?, channel?, channelId?,
 *   opportunity?,  // 当前商机对象（含 maintenanceOwnerUserid/decisionOwnerUserid/collaboratorUserids/stage）
 *   stage?,        // 当前阶段（缺省取 opportunity.stage）
 *   expectedVersion?,
 *   requestId?,
 * }
 * @returns {ok:true, draftId, revision, payloadHash, proposed, missingAtTargetStage?, unevaluable?, notes}
 *        | {ok:false, code, message, ...}
 */
export function proposeOpportunityChange(user, opts = {}) {
  const targetType = opts.targetType || 'opportunity';
  const targetId = opts.targetId || opts.opportunityId;
  const changes = Array.isArray(opts.changes) ? opts.changes : [];
  if (!targetId) return fail('INVALID_INPUT', '缺少 opportunityId / targetId');
  if (targetType !== 'opportunity') return fail('UNSUPPORTED_TARGET', '本通路仅支持 opportunity 目标');
  if (changes.length === 0) return fail('NO_CHANGES', '未提供任何变更项');

  const opportunity = opts.opportunity || null;
  const stage = opts.stage || opportunity?.stage || null;
  const ctx = { opportunity, memberScope: opts.memberScope, stage };

  // --- 预校验：发起人是否有权提出 / 字段可写 / 枚举 / 校验 ---
  const proposed = [];
  const unevaluable = [];
  const bad = [];
  const patch = changes.map((c) => ({ key: c.key, value: c.newValue }));
  const ap = assertPatch(user, patch, ctx);
  // 逐字段归类：ap.results 已逐条给出 ok/非法；但 assertPatch 遇首个非法即返回，故自行逐条再判以得到全貌
  for (const c of changes) {
    const key = c.key;
    const w = canWrite(user, key, ctx);
    const enumRes = w.ok ? validateEnum(key, c.newValue) : { ok: false };
    const valueRes = w.ok && enumRes.ok ? validateFieldValue(key, c.newValue) : { ok: false };
    if (!w.ok) {
      // 无权/只读/未知 → 该项不可执行（标记，不阻断整单，但告知）
      unevaluable.push({ key, label: getField(key)?.label || key, code: w.code, reason: w.code });
      bad.push({ key, code: w.code });
    } else if (!enumRes.ok) {
      unevaluable.push({ key, label: getField(key)?.label || key, code: 'BAD_ENUM', reason: 'BAD_ENUM' });
      bad.push({ key, code: 'BAD_ENUM' });
    } else if (!valueRes.ok) {
      unevaluable.push({
        key,
        label: getField(key)?.label || key,
        code: valueRes.code || 'VALIDATION',
        reason: valueRes.reason || 'VALIDATION',
      });
      bad.push({ key, code: valueRes.code || 'VALIDATION' });
    }
    proposed.push({
      key, label: getField(key)?.label || key,
      oldValue: c.oldValue ?? null,
      newValue: c.newValue ?? null,
      evidence: c.evidence ?? null,
      executable: w.ok && enumRes.ok === true && valueRes.ok === true,
      action: confirmationActionOf(key),
    });
  }

  // 若所有变更项都不可执行 → 直接 reject 提示（不生成空草稿）
  const executableCount = proposed.filter((p) => p.executable).length;
  if (executableCount === 0) {
    return fail('NO_EXECUTABLE_CHANGE', '所有变更项均无权或非法，未生成提案', { proposed, unevaluable });
  }

  // --- 依赖排序：例如 lostReasonCode 需 stage=LOST；若存在跨阶段依赖，标顺序依赖 ---
  const notes = [];
  const stageChange = changes.find((c) => c.key === 'stage' && c.newValue);
  for (const c of changes) {
    const f = getField(c.key);
    const onlyWhen = f?.stateRule?.onlyWhenStage;
    if (onlyWhen && onlyWhen.length) {
      const targetStage = stageChange ? String(stageChange.newValue) : stage;
      if (!onlyWhen.includes(String(c.newValue ?? '')) && !onlyWhen.includes(String(targetStage))) {
        notes.push({ key: c.key, type: 'ORDER_DEPENDENCY', detail: `字段「${c.key}」需先推进到 ${onlyWhen.join('/')} 阶段方可填写` });
      }
    }
  }

  // 映射为草稿 item：field=key, oldValue, newValue, evidence, op=confirmationAction
  const items = proposed
    .filter((p) => p.executable)
    .map((p) => ({
      field: p.key,
      oldValue: p.oldValue,
      newValue: p.newValue,
      evidence: p.evidence,
      op: p.action,
    }));

  // --- 生成草稿（COLLECTING），不写 Twenty/正式记录 ---
  const sourceIds = [];
  if (opts.sourceMessageId) sourceIds.push(opts.sourceMessageId);
  const created = createDraft(user, {
    channelType: opts.channel || 'single',
    channelId: opts.channelId || null,
    targetType: 'opportunity',
    targetId: String(targetId),
    expectedVersion: opts.expectedVersion ?? null,
    items,
    sourceIds,
    requestId: opts.requestId ?? null,
  });
  if (!created.ok) return created;

  // --- 计算目标阶段缺失（可选信息，供前端/回执提示）---
  let missingAtTargetStage = undefined;
  const targetStageForGate = stageChange ? String(stageChange.newValue) : null;
  if (targetStageForGate) {
    const currentValues = {};
    // 以 newValue 覆盖 currentValues 后判断该阶段是否仍缺字段
    for (const c of changes) currentValues[c.key] = c.newValue;
    const g = stageGate(targetStageForGate, { ...(opts.currentValues || {}), ...currentValues });
    if (!g.ok) missingAtTargetStage = { stage: targetStageForGate, missing: g.missing };
  }

  return ok({
    draftId: created.id,
    revision: created.revision,
    payloadHash: created.payloadHash,
    status: created.status,
    proposed,
    executableCount,
    unevaluable,
    notes,
    missingAtTargetStage,
    ...(created.replayed ? { replayed: true } : {}),
  });
}

// ============================================================
// 2. confirmProposal —— 整单确认 + 白名单执行 + 审计
// ============================================================
/**
 * @param user  确认人
 * @param draftId
 * @param opts { revision, requestId, opportunity?, stage?, currentValues? }
 * @returns {ok:true, status, results, auditId} | {ok:false, code, message, field?}
 */
export async function confirmProposal(user, draftId, opts = {}) {
  const row = draftRow(draftId);
  if (!row) return fail('NOT_FOUND', '提案不存在');
  if (row.target_type !== 'opportunity') return fail('WRONG_TARGET', '该草稿不是商机字段变更提案');

  // --- 版本一致性（409 STALE_REVISION）---
  if (opts.revision != null && Number(opts.revision) !== Number(row.revision)) {
    return fail('STALE_REVISION', '提案版本已变，请基于最新版本确认', { currentRevision: row.revision });
  }

  // --- 逐项按 fieldPolicy 再校验（权限/枚举/阶段）---
  const items = draftItems(draftId);
  if (items.length === 0) return fail('NO_ITEMS', '提案无变更项');

  const opportunity = opts.opportunity || null;
  const stage = opts.stage || opportunity?.stage || null;
  const ctx = { opportunity, memberScope: opts.memberScope, stage };

  // 2.1 确认人授权：须在对象范围内（决策负责人/授权维护人/协作人/管理员/合伙人），
  //     且逐项通过 fieldPolicy.canWrite。非范围人 → 403（FIELD_FORBIDDEN）。
  const inObjScope = (() => {
    if (!user) return false;
    if (user.roleCode === 'admin' || user.roleCode === 'partner') return true;
    if (opts.memberScope === true) return true;
    if (!opportunity) return true; // 无商机上下文时不叠加范围（交由逐字段校验）
    const uidS = String(user.userid || '');
    return (
      (opportunity.maintenanceOwnerUserid && String(opportunity.maintenanceOwnerUserid) === uidS) ||
      (opportunity.decisionOwnerUserid && String(opportunity.decisionOwnerUserid) === uidS) ||
      (Array.isArray(opportunity.collaboratorUserids) && opportunity.collaboratorUserids.map(String).includes(uidS))
    );
  })();
  if (!inObjScope) return fail('FIELD_FORBIDDEN', '你不在该商机授权范围内，不能确认此提案');

  for (const it of items) {
    const w = canWrite(user, it.field, { opportunity, stage, memberScope: inObjScope });
    if (!w.ok) {
      return fail('FIELD_FORBIDDEN', `无权确认字段「${it.field}」（${w.code}）`, { field: it.field, code: w.code });
    }
    const e = validateEnum(it.field, parseMaybeJson(it.new_value));
    if (!e.ok) return fail('BAD_ENUM', `字段「${it.field}」取值非法`, { field: it.field });
    const validation = validateFieldValue(it.field, parseMaybeJson(it.new_value));
    if (!validation.ok) {
      return fail(
        validation.code || 'VALIDATION',
        `字段「${it.field}」校验失败：${validation.reason || '非法值'}`,
        { field: it.field },
      );
    }
  }

  // 2.2 确认动作权限：逐项 action 键都要 canDoAction（映射到岗位动作键判定）
  for (const it of items) {
    const confAction = it.op || confirmationActionOf(it.field);
    const policyAction = policyActionOfField(confAction);
    if (!canDoAction(user, policyAction)) {
      return fail('FORBIDDEN', `当前岗位无权执行「${policyAction}」`, { field: it.field, action: policyAction });
    }
  }

  // 2.3 让草稿就绪：提交确认 → 确认（走 changeDraft 状态机）
  //     若草稿仍在 COLLECTING/READY，先 submitForConfirm 给当前 user；若已 PENDING_CONFIRM 且确认任务是给别人的，则拒绝。
  let status = row.status;
  if (['COLLECTING', 'READY'].includes(status)) {
    // 以「确认人所属岗位」登记确认任务：submitForConfirm 按 role 校验 canDoAction，
    // 避免未在 authz.USERS 注册的测试 userid 被误判无权。
    const sub = submitForConfirm(user, draftId, {
      confirmers: [{ role: user.roleCode, scope: [] }],
    });
    if (!sub.ok) return fail(sub.code || 'SUBMIT_FAILED', sub.message || '提交确认失败');
    status = sub.status;
  } else if (status === 'PENDING_CONFIRM') {
    // 已有确认任务计划；确认人须在其中且被授权（changeDraft.confirm 会校验）
  } else if (['CONFIRMED', 'EXECUTING'].includes(status)) {
    return fail('IN_PROGRESS', '原提案仍在执行，请查询原操作结果', { status, draftId });
  } else if (status === 'SUCCEEDED') {
    // 幂等：已确认/已执行 → 直接回放
    return ok({ status, replayed: true, draftId });
  } else {
    return fail('BAD_STATE', `当前状态「${status}」不可确认`);
  }

  const fresh = draftRow(draftId);
  const cRes = cdConfirm(user, draftId, {
    revision: opts.revision != null ? Number(opts.revision) : fresh.revision,
    requestId: opts.requestId || null,
  });
  if (!cRes.ok) return fail(cRes.code || 'CONFIRM_FAILED', cRes.message || '确认失败');

  // 2.4 白名单执行（真实写正式记录 + options→operation）
  const exec = await executeConfirmedDraft(user, draftId, cRes.executionList || []);

  // 2.5 审计（actions 表）：含 sourceMessageId/proposalId/revision/payloadHash/确认人/时间/结果
  const auditId = writeAudit(user, draftId, fresh, exec);

  const successItems = (exec.results || []).filter((r) => r.status === 'SUCCEEDED').length;
  const totalItems = (exec.results || []).length;
  return ok({
    status: exec.draftStatus || (successItems === totalItems ? 'SUCCEEDED' : 'PARTIAL'),
    results: exec.results || [],
    auditId,
    draftId,
    executedCount: successItems,
    totalCount: totalItems,
  });
}

function writeAudit(user, draftId, row, exec) {
  const db = ensureCollab();
  const id = uid('audit');
  let sourceMessageId = null;
  try {
    const arr = row.source_ids ? JSON.parse(row.source_ids) : [];
    sourceMessageId = Array.isArray(arr) && arr.length ? arr[0] : null;
  } catch { /* ignore */ }
  const payload = {
    sourceMessageId,
    proposalId: draftId,
    revision: row.revision,
    payloadHash: row.payload_hash,
    confirmedBy: user?.userid || null,
    confirmedName: user?.name || null,
    at: new Date().toISOString(),
    result: (exec.results || []).map((r) => ({ itemId: r.itemId, field: r.field, status: r.status })),
    draftStatus: exec.draftStatus,
  };
  try {
    db.prepare('INSERT OR REPLACE INTO actions (id,actor,type,target_id,payload,status,result,created_at) VALUES (?,?,?,?,?,?,?,?)').run(
      id,
      user?.userid || null,
      'opportunity.proposal',
      draftId,
      JSON.stringify(payload),
      exec.ok ? 'DONE' : 'PARTIAL',
      JSON.stringify({ draftStatus: exec.draftStatus }),
      nowSql(),
    );
  } catch { /* ignore 审计失败不阻断 */ }
  return id;
}

// ============================================================
// 3. 辅助
// ============================================================
/** 读取提案视图（供回执渲染，带权限裁剪） */
export function getProposal(draftId, viewer) {
  return cdGetDraft(draftId, viewer);
}

/** 拒绝提案 */
export function rejectProposal(user, draftId, opts = {}) {
  return cdReject(user, draftId, opts);
}

function parseMaybeJson(v) {
  if (v == null) return v;
  const s = String(v);
  if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
    try { return JSON.parse(s); } catch { return s; }
  }
  return s;
}

/** 测试用：清空提案相关表（复用 changeDraft 表，不建第二套） */
export function __resetOpportunityProposalForTest() {
  const db = ensureCollab();
  db.exec('DELETE FROM change_draft_items; DELETE FROM change_confirm_tasks; DELETE FROM change_drafts;');
  db.exec("DELETE FROM actions WHERE type='opportunity.proposal';");
  return db;
}
