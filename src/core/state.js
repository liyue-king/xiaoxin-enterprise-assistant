/**
 * 小新 · 业务状态机核心（A 阶段闭环版）
 *
 * 对应《完整实施方案》§4.1 商机到立项、§4.2 方案与商务审核、§4.3 任务。
 *
 * 本文件只做「纯规则」：
 *   · 立项六项校验（§4.1）
 *   · 事件驱动的阶段流转（§4.2 的 confirm_project / submit_proposal / ... 表）
 *   · 每个事件的前置条件、允许岗位、目标阶段、产出动作
 * 不碰数据库、不发通知 —— 由上层（workflow.js）负责落库与派单。
 */

// ============================================================
// 1. 项目执行阶段（§4.2）
//    注意：与 Twenty 现有 select 值对齐（COLLECTING/PROPOSAL/...），
//    同时保留 §4.2 建议的 DRAFT/REVISION 语义映射。
// ============================================================
export const STAGES = {
  DRAFT:      { name: '草稿',       order: 0 },
  COLLECTING: { name: '信息收集',   order: 1 },   // ≈ §4.2 DRAFT→PROPOSAL 之间
  PROPOSAL:   { name: '方案编制',   order: 2 },
  REVIEW:     { name: '商务审核',   order: 3 },
  REVISION:   { name: '方案修改',   order: 4 },
  QUOTING:    { name: '商务跟进',   order: 5 },   // 对应现有 QUOTING
  NEGOTIATION:{ name: '商务谈判',   order: 6 },
  DELIVERING: { name: '交付',       order: 7 },
  ACCEPTANCE: { name: '验收',       order: 8 },
  DONE:       { name: '已完成',     order: 9 },
  CLOSED:     { name: '关闭取消',   order: 9 },
};

/** 暂停是独立标记，不是阶段（§4.2） */

// Twenty project.stage 实际可选值（schema 探针确认）：
// COLLECTING PROPOSAL QUOTING NEGOTIATION DELIVERING CLOSED
// REQ_COLLECTING DESIGNING BIDDING FIELD_TEST COMMERCIAL SHELVED DONE
// 内部阶段(REVIEW/REVISION/ACCEPTANCE/DRAFT)在 Twenty 无对应值 → 需映射或仅记协作库
export const TWENTY_STAGE_OK = new Set(['COLLECTING', 'PROPOSAL', 'QUOTING', 'NEGOTIATION', 'DELIVERING', 'CLOSED', 'REQ_COLLECTING', 'DESIGNING', 'BIDDING', 'FIELD_TEST', 'COMMERCIAL', 'SHELVED', 'DONE']);

/**
 * 内部阶段 → Twenty 可写阶段。无直接对应时返回「投影」值或 null（null 表示 Twenty 不写，
 * 阶段由协作库权威、Twenty 维持原值）。用于避免写入非法 select 值。
 */
export function toTwentyStage(internal) {
  if (TWENTY_STAGE_OK.has(internal)) return internal;
  switch (internal) {
    case 'DRAFT': return 'COLLECTING';
    case 'REVIEW': return 'PROPOSAL';      // 商务审核期间 Twenty 仍视作方案阶段，审核态由协作库记录
    case 'REVISION': return 'PROPOSAL';    // 方案修改期同属方案阶段
    case 'ACCEPTANCE': return 'DELIVERING'; // 验收属交付阶段内
    case 'DONE': return 'DONE';
    default: return null;                  // 未知 → 不写 Twenty
  }
}

// ============================================================
// 2. 立项六项校验（§4.1）
//    第六项拆为 delivery_goal + delivery_date，两者同时满足才通过。
//    这里：requirement 承载「交付目标/需求」，deliveryDate 承载「交付日期」。
// ============================================================
export const REQUIRED_ITEMS = [
  { key: 'customer',      label: '客户名称' },
  { key: 'businessType',  label: '业务类型' },
  { key: 'workshop',      label: '应用车间/区域' },
  { key: 'requirement',   label: '需求/交付目标' },
  { key: 'source',        label: '项目来源' },
  { key: 'deliveryDate',  label: '计划交付日期' },
];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function validateIntake(info) {
  const missing = [];
  for (const { key, label } of REQUIRED_ITEMS) {
    const v = info?.[key];
    if (v === undefined || v === null || String(v).trim() === '') missing.push(label);
  }
  // 日期格式单独校验：必须能解析成日期
  if (info?.deliveryDate && String(info.deliveryDate).trim() !== '') {
    const d = new Date(info.deliveryDate);
    if (Number.isNaN(d.getTime())) {
      if (!missing.includes('计划交付日期')) missing.push('计划交付日期（格式无法识别）');
    }
  }
  return { ok: missing.length === 0, missing };
}

/** 客户消歧（§4.1：客户唯一关联）。0 个=未找到，>1=需选择，1=唯一 */
export function resolveCompany(candidates, keyword) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { kind: 'none', keyword };
  }
  if (candidates.length === 1) {
    return { kind: 'unique', company: candidates[0] };
  }
  // 精确同名视为唯一
  const exact = candidates.filter((c) => c.name === keyword);
  if (exact.length === 1) return { kind: 'unique', company: exact[0] };
  return { kind: 'ambiguous', candidates };
}

// ============================================================
// 3. 事件驱动的流转表（§4.2）
//    每行：from 阶段 / 允许 event / 操作岗位 / 目标阶段 / 前置检查
// ============================================================
export const EVENTS = {
  confirm_project: {
    from: ['DRAFT', 'COLLECTING'],
    roles: ['admin', 'sales'],
    to: 'PROPOSAL',
    requires: ['intakeComplete', 'companyUnique', 'ownerAssigned'],
    label: '确认立项',
    onSuccess: 'assignProposalTask',
  },
  submit_proposal: {
    from: ['PROPOSAL', 'REVISION'],
    roles: ['admin', 'solution'],
    to: 'REVIEW',
    requires: ['deliverablesComplete'],
    label: '提交方案审核',
    onSuccess: 'assignReviewTask',
  },
  request_revision: {
    from: ['REVIEW'],
    roles: ['admin', 'commerce'],
    to: 'REVISION',
    requires: ['reasonFilled'],
    label: '退回修改',
    onSuccess: 'assignRevisionTask',
  },
  approve_review: {
    from: ['REVIEW'],
    roles: ['admin', 'commerce'],
    to: 'QUOTING',
    requires: [],
    label: '审核通过',
    onSuccess: 'assignFollowupTask',
  },
  confirm_contract: {
    from: ['QUOTING', 'NEGOTIATION'],
    roles: ['admin', 'sales'],
    to: 'DELIVERING',
    requires: [],
    label: '合同签订进入交付',
    onSuccess: 'assignDeliveryTasks',
  },
  submit_acceptance: {
    from: ['DELIVERING'],
    roles: ['admin', 'rd', 'solution'],
    to: 'ACCEPTANCE',
    requires: [],
    label: '提交验收',
    onSuccess: 'assignAcceptanceTask',
  },
  confirm_completion: {
    from: ['ACCEPTANCE'],
    roles: ['admin', 'sales'],
    to: 'DONE',
    requires: [],
    label: '确认完成',
    onSuccess: null,
  },
  cancel_project: {
    from: ['DRAFT', 'COLLECTING', 'PROPOSAL', 'REVIEW', 'REVISION', 'QUOTING', 'NEGOTIATION', 'DELIVERING', 'ACCEPTANCE'],
    roles: ['admin'],
    to: 'CLOSED',
    requires: ['reasonFilled'],
    label: '关闭/取消',
    onSuccess: null,
  },
};

/**
 * 计算一次流转是否被允许（纯判定，不落库）。
 *
 * @param {object} args
 *   ctx: {
 *     event,            // 事件名
 *     userRole,         // 岗位 code
 *     currentStage,     // 当前阶段（Twenty 值）
 *     checks: {         // 由上层按 requires 填好的布尔
 *        intakeComplete, companyUnique, ownerAssigned,
 *        deliverablesComplete, reasonFilled
 *     },
 *     projectRevision,  // 当前版本（用于乐观锁）
 *     expectedRevision, // 客户端携带的版本
 *   }
 * @returns {{ok:boolean, to?:string, event?:string, onSuccess?:string, error?:string, code?:string}}
 */
export function planTransition({ event, userRole, currentStage, checks = {}, projectRevision, expectedRevision }) {
  const ev = EVENTS[event];
  if (!ev) return { ok: false, code: 'UNKNOWN_EVENT', error: `未知流转事件「${event}」` };

  if (!ev.roles.includes(userRole)) {
    return { ok: false, code: 'FORBIDDEN', error: `岗位无权执行「${ev.label}」` };
  }
  if (!ev.from.includes(currentStage)) {
    return {
      ok: false,
      code: 'BAD_STATE',
      error: `当前阶段「${STAGES[currentStage]?.name ?? currentStage}」不能执行「${ev.label}」`,
    };
  }
  // 版本冲突（§8.5 expected_revision）
  if (
    expectedRevision != null &&
    projectRevision != null &&
    Number(expectedRevision) !== Number(projectRevision)
  ) {
    return {
      ok: false,
      code: 'STALE',
      error: `数据已被更新（你的版本 ${expectedRevision}，最新 ${projectRevision}），请刷新后重试`,
    };
  }
  // 前置条件
  for (const req of ev.requires) {
    if (checks[req] !== true) {
      return {
        ok: false,
        code: 'PRECHECK',
        error: `缺少前置条件：${PRECHECK_LABEL[req] ?? req}`,
        missing: req,
      };
    }
  }
  return { ok: true, to: ev.to, event, onSuccess: ev.onSuccess ?? null, label: ev.label };
}

export const PRECHECK_LABEL = {
  intakeComplete: '立项六项未齐',
  companyUnique: '客户未唯一确定（需消歧）',
  ownerAssigned: '未指定负责人',
  deliverablesComplete: '缺少交付物（方案/估算/摘要）',
  reasonFilled: '必须填写原因',
};

// ============================================================
// 4. 任务状态（§4.3）
// ============================================================
export const TASK_STATUS = {
  TODO: '待接单',
  IN_PROGRESS: '处理中',
  BLOCKED: '阻塞',
  IN_REVIEW: '待验收',
  DONE: '完成',
  CANCELLED: '取消',
};

/** 到期/逾期的展示由 due_at 计算，不覆盖业务状态（§4.3） */
export function isOverdue(task, now = new Date()) {
  return Boolean(task?.dueAt) && new Date(task.dueAt).getTime() < now.getTime() && task.status !== 'DONE';
}

/**
 * 立项目名称（§4.1：按客户、类型、区域、需求序号生成）
 * 编号格式 XM-YYYYMMDD-序号（日期按 Asia/Shanghai），序号独立于需求序号。
 */
export function formatProjectNumber(date, seq) {
  const p = (n) => String(n).padStart(2, '0');
  // 固定按 Asia/Shanghai 取日期
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const y = parts.find((x) => x.type === 'year').value;
  const m = parts.find((x) => x.type === 'month').value;
  const d = parts.find((x) => x.type === 'day').value;
  return `XM-${y}${m}${d}-${p(seq)}`;
}

export function formatProjectName(customer, businessTypeLabel, workshop, seq) {
  return `${customer}-${businessTypeLabel}-${workshop}-${String(seq).padStart(2, '0')}`;
}
