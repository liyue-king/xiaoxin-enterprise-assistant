/**
 * 合同实施门禁 implementationGate（任务书 §6/§7）。
 *
 * 「立项 ≠ 开工」：项目正式立项后只允许售前；进入履约/实施必须通过主合同核验。
 * 本服务是唯一门禁判定口径，服务端不可绕过——旧流转(flow)、会议派单(meeting)、
 * 任务接单/提交(actions)、日报推进(daily) 都在服务层调用 check() 再决定是否放行。
 *
 * 校验顺序（多 blockers 可并列，但以下为判定次序）：
 *   1. 身份/项目范围（canAccessProject）；implement.start 需 admin 或项目负责人
 *   2. 项目已立项且非 CLOSED/CANCELLED
 *   3. 主合同：绑定本项目 + 抬头匹配(entity_id 可选) + VERIFIED + 未 VOIDED + 在有效期内
 *   4. 必要岗位负责人真实在职已确认（project_members 四负责人）
 *   5. 幂等：start 的 actionId 未重复（ALREADY_STARTED）、revision 未变（STALE_REVISION）
 *
 * 错误码：CONTRACT_REQUIRED / CONTRACT_NOT_VERIFIED / CONTRACT_SCOPE_MISMATCH /
 *         CONTRACT_NOT_EFFECTIVE / OWNER_REQUIRED / STALE_REVISION / ALREADY_STARTED /
 *         PROJECT_NOT_OPEN / FORBIDDEN
 */
import { canAccessProject, nameOfUserid, identityEntry } from '../authz.js';
import { getContract, CONTRACT_VERIFY_STATUS } from './financeLedger.js';
import { getProjectMembers } from './projectMembers.js';
import {
  getExecution, ensureExecution, claimStart, markReady, markSuspended,
  setPrimaryContract, recordExecutionEvent, IMPL_STATUS,
} from './projectExecution.js';
import { ensureCollab, uid, nowSql } from './schema.js';

// ---- 受控动作代码（实施类）。判定靠受控类型/动作代码，不靠任务标题关键词 ----
export const IMPLEMENT_ACTIONS = {
  ENTER_DELIVERING: 'implement.enter_delivering',  // 进入履约阶段（流转事件 confirm_contract）
  TASK_CREATE: 'implement.task_create',            // 实施任务创建/派发
  TASK_ACCEPT: 'implement.task_accept',            // 接单
  TASK_SUBMIT: 'implement.task_submit',            // 提交/开始
  DAILY_ADVANCE: 'implement.daily_advance',        // 日报推进实施
  START: 'implement.start',                         // 正式启动实施（负责人确认）
};

export const ACTION_LABEL = {
  [IMPLEMENT_ACTIONS.ENTER_DELIVERING]: '进入履约阶段',
  [IMPLEMENT_ACTIONS.TASK_CREATE]: '创建实施任务',
  [IMPLEMENT_ACTIONS.TASK_ACCEPT]: '接单实施',
  [IMPLEMENT_ACTIONS.TASK_SUBMIT]: '提交实施',
  [IMPLEMENT_ACTIONS.DAILY_ADVANCE]: '日报推进实施',
  [IMPLEMENT_ACTIONS.START]: '启动实施',
};

/** 进入履约阶段的受控流转事件名单（明确名单，非字符串随意匹配）。 */
export const ENTER_DELIVERING_EVENTS = new Set(['confirm_contract']);

/** 由流转事件映射出受控实施动作代码；非实施入参返回 null。 */
export function actionForEvent(event) {
  if (ENTER_DELIVERING_EVENTS.has(String(event))) return IMPLEMENT_ACTIONS.ENTER_DELIVERING;
  return null;
}

/** 项目关闭/取消态判定（读项目 stage）。 */
const CLOSED_STAGES = new Set(['CLOSED', 'CANCELLED', 'CANCELED']);

function blocker(code, message) {
  return { code, message };
}

function isAdmin(user) {
  return Number(user?.level || 0) >= 100;
}

/** 解析项目当前阶段：优先 project.stage；无则读 project_execution。返回大写字符串。 */
function resolveProjectStage(project, exec) {
  const st = project?.stage || project?.status || null;
  if (st) return String(st).toUpperCase();
  // 无 stage 时若已有执行态则视为已立项
  if (exec && exec.implementation_status && exec.implementation_status !== IMPL_STATUS.NOT_STARTED) return 'DELIVERING';
  return null;
}

/** 判断用户是否为「项目负责人」（可确认启动）。与协作岗位分开：
 *  仅 project.ownerUserId / ownerUserid、project_members 中 role 为 owner/manager/project_owner，
 *  或 project.startOwnerUserids 明示授权代理。business/technical/commerce/finance 四岗协作不算启动权。 */
function isProjectOwner(user, project) {
  if (!user) return false;
  // §12-1 收紧：START 权限只看「负责人类」，普通成员（memberUserIds）不再直接通过。
  // 范围仍由 canAccessProject 负责；此处只判定「是否负责人」。
  if (project?.ownerUserId && project.ownerUserId === user.userid) return true;
  if (project?.ownerUserid && project.ownerUserid === user.userid) return true;
  if (Array.isArray(project?.startOwnerUserids) && project.startOwnerUserids.includes(user.userid)) return true;
  const members = getProjectMembers(project?.id);
  // 仅「负责人」类角色具备启动权；四协作岗位不具备
  for (const role of ['owner', 'manager', 'project_owner']) {
    if (members[role] && members[role].userid && members[role].userid === user.userid) return true;
  }
  return false;
}

/** 是否项目协作岗位成员（四负责人之一，用于对象范围判断，不授予启动权）。 */
function isProjectCollaborator(user, project) {
  if (!user) return false;
  const members = getProjectMembers(project?.id);
  for (const role of ['business', 'technical', 'commerce', 'finance']) {
    if (members[role] && members[role].userid && members[role].userid === user.userid) return true;
  }
  return false;
}

/**
 * 合同有效性核验（返回 blockers 数组）。
 * 校验：存在性 → 归属本项目 → 抬头匹配(可选) → VERIFIED → 未 VOIDED → 有效期。
 */
function checkContract(project, exec, nowMs) {
  const blockers = [];
  const contractId = exec?.primary_contract_id || null;
  if (!contractId) {
    blockers.push(blocker('CONTRACT_REQUIRED', '未绑定主实施合同，不能进入履约/实施'));
    return { blockers, contract: null };
  }
  const c = getContract(contractId);
  if (!c) {
    blockers.push(blocker('CONTRACT_REQUIRED', `主合同「${contractId}」不存在`));
    return { blockers, contract: null };
  }
  // 归属：绑定本项目（不按客户名称模糊匹配放行）
  if (project?.id && c.project_id && String(c.project_id) !== String(project.id)) {
    blockers.push(blocker('CONTRACT_SCOPE_MISMATCH', `主合同不属于本项目（合同项目 ${c.project_id}）`));
  }
  // 抬头匹配：项目客户主体与合同 entity_id。
  // §12-2：主体字段缺失不得静默跳过——缺则记 blocker CONTRACT_SUBJECT_UNKNOWN（补资料提示）。
  const projEntity = project?.company?.id || project?.entityId || null;
  if (!projEntity) {
    blockers.push(blocker('CONTRACT_SUBJECT_UNKNOWN', '项目客户主体未登记（缺 company.id / entityId），无法核验合同主体，请先补全项目客户主体资料'));
  } else if (!c.entity_id) {
    blockers.push(blocker('CONTRACT_SUBJECT_UNKNOWN', `合同「${c.contract_no || contractId}」未登记客户主体（entity_id），无法核验合同主体，请先补全合同抬头资料`));
  } else if (String(projEntity) !== String(c.entity_id)) {
    blockers.push(blocker('CONTRACT_SCOPE_MISMATCH', '合同客户主体与项目客户主体不一致'));
  }
  // 核验状态
  if (c.verification_status !== CONTRACT_VERIFY_STATUS.VERIFIED) {
    blockers.push(blocker('CONTRACT_NOT_VERIFIED', `合同核验状态为「${c.verification_status}」，未核验通过（旧 ACTIVE 需重新核验）`));
  }
  if (c.verification_status === CONTRACT_VERIFY_STATUS.VOIDED) {
    blockers.push(blocker('CONTRACT_NOT_VERIFIED', '合同已作废'));
  }
  // 有效期：永久合同（no_expiry）仍必须检查「生效日」，仅跳过「到期日」
  const noExpiry = Number(c.no_expiry || 0) === 1;
  const from = c.effective_from ? Date.parse(c.effective_from) : null;
  const to = c.effective_to ? Date.parse(c.effective_to) : null;
  if (from != null && !Number.isNaN(from) && nowMs < from) {
    blockers.push(blocker('CONTRACT_NOT_EFFECTIVE', `合同尚未到生效日（${c.effective_from}）`));
  }
  if (!noExpiry) {
    if (to != null && !Number.isNaN(to) && nowMs > to) {
      blockers.push(blocker('CONTRACT_NOT_EFFECTIVE', `合同已到期（${c.effective_to}）`));
    }
    if ((from == null || Number.isNaN(from)) && (to == null || Number.isNaN(to))) {
      blockers.push(blocker('CONTRACT_NOT_EFFECTIVE', '合同未设置有效区间，且未声明无到期'));
    }
  }
  return { blockers, contract: c };
}

/** 必要岗位负责人：project_members 四负责人是否齐全且真实在职（USERS 中存在）。 */
function checkOwners(project) {
  const blockers = [];
  const members = getProjectMembers(project?.id);
  const roles = [
    ['business', '业务负责人'],
    ['technical', '技术负责人'],
    ['commerce', '商务负责人'],
    ['finance', '财务负责人'],
  ];
  const missing = [];
  for (const [role, label] of roles) {
    const m = members[role];
    if (!m || !m.userid) { missing.push(label); continue; }
    // 真实在岗：身份源中存在且已认证（非 pending 占位）
    const u = identityEntry(m.userid);
    if (!u || u.verified !== true || String(m.userid).startsWith('pending:')) missing.push(`${label}（未确认/未认证）`);
  }
  if (missing.length) {
    blockers.push(blocker('OWNER_REQUIRED', `必要岗位负责人未确认：${missing.join('、')}`));
  }
  return blockers;
}

/**
 * 主入口：检查 user 能否对 projectId 执行 action。
 * @param user {userid,name,roleCode,level}
 * @param projectId
 * @param action 受控动作代码（IMPLEMENT_ACTIONS.*）或流转事件名（actionForEvent 可映射）
 * @param opts {project?, nowMs?, requestId?, expectedRevision?}
 * @returns {{allowed, blockers, contractId, contractRevision, projectRevision, implementationStatus}}
 */
export function check(user, projectId, action, opts = {}) {
  const act = ACTION_LABEL[action] ? action : (actionForEvent(action) || action);
  const nowMs = opts.nowMs != null ? opts.nowMs : Date.now();
  const project = opts.project || { id: projectId };

  ensureExecution(projectId);
  const exec = getExecution(projectId);
  const base = {
    allowed: false,
    blockers: [],
    contractId: exec.primary_contract_id || null,
    contractRevision: null,
    projectRevision: exec.revision || 0,
    implementationStatus: exec.implementation_status,
    action: act,
  };

  // 1. 身份 / 项目范围
  let inScope = false;
  try {
    inScope = canAccessProject(user, project, { stageRoles: false });
  } catch { inScope = false; }
  if (!user) {
    base.blockers.push(blocker('FORBIDDEN', '缺少身份'));
    return base;
  }
  if (!inScope && !isAdmin(user)) {
    base.blockers.push(blocker('FORBIDDEN', '你不在该项目范围内，无权执行实施动作'));
  }
  // 启动需 admin 或项目负责人
  if (act === IMPLEMENT_ACTIONS.START && !isAdmin(user) && !isProjectOwner(user, project)) {
    base.blockers.push(blocker('FORBIDDEN', '仅管理员或项目负责人可确认启动实施'));
  }

  // 2. 项目已立项且非关闭/取消
  const stage = resolveProjectStage(project, exec);
  if (stage && CLOSED_STAGES.has(stage)) {
    base.blockers.push(blocker('PROJECT_NOT_OPEN', `项目已${stage === 'CLOSED' ? '关闭' : '取消'}，不能进入/继续实施`));
  }

  // 3. 主合同
  const { blockers: cBlockers, contract } = checkContract(project, exec, nowMs);
  base.blockers.push(...cBlockers);
  if (contract) base.contractRevision = contract.revision || 0;

  // 4. 必要岗位负责人
  base.blockers.push(...checkOwners(project));

  // 5. 幂等 / 版本（仅 START）
  if (act === IMPLEMENT_ACTIONS.START) {
    if (opts.requestId && exec.start_action_id && exec.start_action_id === String(opts.requestId)) {
      base.blockers.push(blocker('ALREADY_STARTED', '该启动请求已执行过（幂等），不重复启动'));
      // ALREADY_STARTED 属于「已启动」而非阻断，上层 startImplementation 会回读返回幂等结果
    }
    if (opts.expectedRevision != null && Number(opts.expectedRevision) !== Number(exec.revision || 0)) {
      base.blockers.push(blocker('STALE_REVISION', `实施计划版本已变化（你的 ${opts.expectedRevision} / 最新 ${exec.revision}），请刷新`));
    }
  }

  // allowed：除 ALREADY_STARTED 外无阻断（已启动视作幂等成功由上层处理），这里严格判定 allowed=false 有阻断
  // 对 START，ALREADY_STARTED 不算「阻断新动作」，但在 check 结果中如实列出并允许上层区分。
  const hardBlockers = base.blockers.filter((b) => b.code !== 'ALREADY_STARTED');
  base.allowed = hardBlockers.length === 0;
  base.blockers = hardBlockers;
  return base;
}

/**
 * 启动实施（负责人确认）。门禁通过 → 短事务预占 project_execution(RUNNING)。
 * 通知/建实施任务在事务外由调用方完成（见 opts.onStarted），失败只重发不重复启动。
 * @param user
 * @param projectId
 * @param opts {requestId, expectedRevision, contractId?, project?, nowMs?, onStarted?, notify?}
 */
export function startImplementation(user, projectId, opts = {}) {
  const { requestId, expectedRevision, contractId, project, onStarted } = opts;
  // 幂等直通：同一 requestId 已启动 → 回读返回，不再重复检查/建任务
  ensureExecution(projectId);
  const preExec = getExecution(projectId);
  if (requestId && preExec.start_action_id && preExec.start_action_id === String(requestId)) {
    return {
      ok: true, idempotent: true, status: preExec.implementation_status,
      contractId: preExec.primary_contract_id, projectRevision: preExec.revision,
      startedBy: preExec.started_by, startedAt: preExec.started_at,
    };
  }
  if (preExec.implementation_status === IMPL_STATUS.RUNNING) {
    return {
      ok: true, idempotent: true, status: IMPL_STATUS.RUNNING,
      contractId: preExec.primary_contract_id, projectRevision: preExec.revision,
      startedBy: preExec.started_by, startedAt: preExec.started_at,
    };
  }

  // §12-3 合同一致性（在任何门禁判定前处理）：
  //  · 已绑定主合同 + 请求传了不同的 contractId → 直接拒绝，绝不用请求值覆盖已绑定主合同。
  //  · 未绑定 + 请求传了 contractId → 用它设为主合同，随后的 check 会按新合同重新校验；
  //    若重新校验不通过则返回相应 blocker（不会启动）。
  const boundContractId = preExec.primary_contract_id || null;
  if (contractId && boundContractId && String(contractId) !== String(boundContractId)) {
    return {
      ok: false, code: 'CONTRACT_SCOPE_MISMATCH',
      blockers: [{ code: 'CONTRACT_SCOPE_MISMATCH', message: `请求合同「${contractId}」与项目已绑定主合同「${boundContractId}」不一致，拒绝启动` }],
      implementationStatus: preExec.implementation_status, contractId: boundContractId,
    };
  }
  if (contractId && !boundContractId) {
    setPrimaryContract(projectId, contractId);
  }

  const gate = check(user, projectId, IMPLEMENT_ACTIONS.START, { project, nowMs: opts.nowMs, requestId, expectedRevision });
  if (!gate.allowed) {
    // 门禁通过但未确认启动 → READY（这里 allowed=false 表示还不能启动）
    return { ok: false, code: gate.blockers[0]?.code || 'BLOCKED', blockers: gate.blockers, implementationStatus: gate.implementationStatus, contractId: gate.contractId };
  }

  // 最终合同 = gate 解析出的 primary_contract_id（一致性已在上方保证）
  const effectiveContractId = gate.contractId;

  // 短事务预占
  const claim = claimStart(projectId, {
    requestId: requestId || uid('start'),
    expectedRevision,
    contractId: effectiveContractId,
    startedBy: user.name || user.userid || null,
  });
  if (!claim.ok) {
    return { ok: false, code: claim.code || 'START_FAILED', revision: claim.revision };
  }
  const row = claim.row;

  // 事务外副作用：建实施任务 / 发通知。失败只重发不重复启动。
  let sideEffect = { ok: true };
  if (typeof onStarted === 'function') {
    try {
      sideEffect = onStarted(row) || { ok: true };
    } catch (e) {
      // 启动已成功，副作用失败 → 记通知待重发，不回头重复启动
      try {
        const db = ensureCollab();
        db.prepare('INSERT OR IGNORE INTO outbox (id,event,recipient_user_id,payload,status,attempts,dedupe_key,created_at) VALUES (?,?,?,?,?,0,?,?)').run(
          uid('ob'), 'implement.start_side_effect_failed', null,
          JSON.stringify({ projectId, requestId, error: String(e?.message || e) }), 'PENDING',
          `implstart-retry:${projectId}:${requestId}`, nowSql(),
        );
      } catch { /* ignore */ }
      sideEffect = { ok: false, code: 'UNKNOWN', error: String(e?.message || e) };
    }
  }

  return {
    ok: true, status: row.implementation_status, contractId: row.primary_contract_id,
    contractRevision: gate.contractRevision, projectRevision: row.revision,
    startedBy: row.started_by, startedAt: row.started_at, sideEffect,
  };
}

/**
 * 暂停实施（合同失效等）：RUNNING → SUSPENDED，写告警与暂停记录，保留历史任务。
 * @returns {{ok, status, warnings}}
 */
export function suspendImplementation(projectId, reason, actor) {
  const exec = getExecution(projectId);
  const warnings = [];
  if (exec.implementation_status !== IMPL_STATUS.RUNNING && exec.implementation_status !== IMPL_STATUS.READY) {
    warnings.push(`当前实施状态「${exec.implementation_status}」无需暂停`);
  }
  const row = markSuspended(projectId, reason || '合同失效', actor || null);
  // 告警写 outbox（dedupe 防重复）
  try {
    const db = ensureCollab();
    db.prepare('INSERT OR IGNORE INTO outbox (id,event,recipient_user_id,payload,status,attempts,dedupe_key,created_at) VALUES (?,?,?,?,?,0,?,?)').run(
      uid('ob'), 'implement.suspended_alert', null,
      JSON.stringify({ projectId, reason: reason || '合同失效' }), 'PENDING',
      `implsuspend:${projectId}:${row.updated_at}`, nowSql(),
    );
  } catch { /* ignore */ }
  return { ok: true, status: row.implementation_status, warnings };
}

/** 便捷：门禁通过但尚未启动时，把执行态标 READY（不自动实施）。 */
export function markReadyIfEligible(user, projectId, opts = {}) {
  // 若显式给了主合同且尚未绑定，先绑定（不改运行态），再据此评估门禁
  if (opts.contractId) {
    const cur = getExecution(projectId);
    if (!cur.primary_contract_id) setPrimaryContract(projectId, opts.contractId);
  }
  const gate = check(user, projectId, IMPLEMENT_ACTIONS.START, opts);
  if (gate.allowed) {
    const row = markReady(projectId, { contractId: opts.contractId || gate.contractId });
    return { ok: true, status: row.implementation_status, gate };
  }
  return { ok: false, status: gate.implementationStatus, gate };
}

export { IMPL_STATUS };
