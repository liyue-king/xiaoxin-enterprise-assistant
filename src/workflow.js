/**
 * 小新 · 立项与流转引擎（门面 → core/flow.js）
 *
 * 旧版问题（清单「本轮新发现」）：
 *   · 按角色选第一个人派单，缺映射可能未指派，阶段先更新（→ 现在缺人不推进、派单失败不虚报）
 *   · 通用阶段递增，未校验目标阶段/负责人/交付物（→ 现在事件驱动、缺条件拒绝）
 *   · 立项客户只取第一条（→ 现在要求消歧）
 *
 * 本文件保留旧导出名供 router.js / excel.js 使用，实现改为调用 core/flow.js。
 */
import { query } from './twenty.js';
import { createLogger } from './logger.js';
import { config } from './config.js';
import { ROLES } from './permission.js';
import {
  BUSINESS_TYPES as CORE_BUSINESS_TYPES,
  confirmIntake,
  advanceProject,
} from './core/flow.js';
import {
  validateIntake,
  formatProjectNumber,
  formatProjectName,
} from './core/state.js';

const log = createLogger(config.app.logLevel);

// 兼容旧导出
export const BUSINESS_TYPES = CORE_BUSINESS_TYPES;

export const STAGES = {
  COLLECTING: { name: '信息收集', owner: 'sales', next: 'PROPOSAL' },
  PROPOSAL: { name: '方案编制', owner: 'solution', next: 'REVIEW' },
  REVIEW: { name: '商务审核', owner: 'commerce', next: 'QUOTING' },
  REVISION: { name: '方案修改', owner: 'solution', next: 'REVIEW' },
  QUOTING: { name: '商务跟进', owner: 'sales', next: 'DELIVERING' },
  DELIVERING: { name: '交付', owner: 'rd', next: 'ACCEPTANCE' },
  ACCEPTANCE: { name: '验收', owner: 'sales', next: 'DONE' },
  DONE: { name: '已完成', owner: 'admin', next: null },
  CLOSED: { name: '关闭取消', owner: 'admin', next: null },
};

// 旧接口：校验六项（转调 core）
export function validateProjectInfo(info) {
  return validateIntake(info);
}

// 旧接口：生成编号（保留供 excel.js；实际编号在 core/flow 生成）
export async function genProjectNumber() {
  const { nextProjectSeq } = await import('./core/repo.js');
  const { prefix, seq } = await nextProjectSeq();
  return `${prefix}${String(seq).padStart(2, '0')}`;
}

export function genProjectName(customer, businessType, workshop, seq) {
  return formatProjectName(customer, businessType, workshop, seq);
}

/**
 * 旧接口：createProject(user, info) → { ok, message, projectNumber }
 * 现在转调 core.confirmIntake（含六项校验、消歧、幂等、派首单）。
 */
export async function createProject(user, info) {
  const r = await confirmIntake(user, {
    customer: info.customer,
    businessType: info.businessType,
    workshop: info.workshop,
    requirement: info.requirement,
    source: info.source,
    deliveryDate: info.deliveryDate,
    draftId: info.draftId,
    ownerUserid: info.ownerUserid,
  });
  return r;
}

/**
 * 旧接口：advanceStage(user, projectId, currentStage)
 * 现在改为按「下一事件」调用 core.advanceProject，并强制校验。
 * 注意：保留 projectId 参数以最小改动 router；内部改用项目 id 关键字定位。
 */
export async function advanceStage(user, projectId, currentStage) {
  const NEXT_EVENT = {
    COLLECTING: 'confirm_project',
    PROPOSAL: 'submit_proposal',
    REVIEW: 'approve_review',
    REVISION: 'submit_proposal',
    QUOTING: 'confirm_contract',
    DELIVERING: 'submit_acceptance',
    ACCEPTANCE: 'confirm_completion',
  };
  const event = NEXT_EVENT[currentStage];
  if (!event) {
    return { ok: false, message: `阶段「${STAGES[currentStage]?.name ?? currentStage}」无自动流转事件` };
  }

  // 用 id 精确定位项目
  const { getProjectById } = await import('./core/repo.js');
  const p = await getProjectById(projectId);
  if (!p) return { ok: false, message: '项目不存在' };

  // 前置条件（含提交审核需方案交付物）由 core/flow 按真实数据校验
  const r = await advanceProject(user, p.projectNumber || p.id, event, {});
  if (!r.ok) return { ok: false, message: r.message };

  return {
    ok: true,
    fromStage: r.fromStage,
    toStage: r.toStage,
    toStageName: r.toStageName,
    nextTask: null,
    nextAssignee: null,
    notify: r.message,
    message: r.message,
  };
}

/** 创建任务（旧接口保留，供 todo.js 使用） */
export async function createTask(user, { title, projectId, assigneeUserid, dueDays = 3, dueAt }) {
  const { createTaskRecord, memberIdOf } = await import('./core/repo.js');
  const due = dueAt ? new Date(dueAt).toISOString() : new Date(Date.now() + dueDays * 86400_000).toISOString();
  const memberId = assigneeUserid ? memberIdOf(assigneeUserid) : null;
  return createTaskRecord({ title, projectId, assigneeMemberId: memberId || undefined, dueAt: due });
}

// 旧导出：MEMBER_MAP（供外部引用）
export { MEMBER_MAP } from './core/repo.js';
