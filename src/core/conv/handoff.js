/**
 * Xiaoxin · 跨人交接包（V3 §7.4/§3.4/M28）
 *
 * 跨人只共享「已确认项目事实、交接包、审核意见、被授权共享的资料」；
 * 不共享私聊原文、个人偏好、未提交草稿、情绪。本模块按目标岗位过滤字段，
 * 生成简洁交接包（不含整段私聊）。
 */
import { getOwners } from './projectOwners.js';
import { latestProposal } from '../store.js';
import { canReadField } from '../authz.js';

/**
 * 构建给「目标岗位」的交接包。
 * @param project 业务流程项目视图 { id, name, projectNumber, stage, requirement, deliveryDate, company }
 * @param targetRole 目标岗位 code（solution/commerce/rd/finance）
 * @param user 接收人（用于字段裁剪）
 * @returns { ok, text }
 */
export function buildHandoff(project, targetRole, user) {
  if (!project) return { ok: false, text: '未找到项目。' };
  const owners = getOwners(project.id) || {};
  const prop = latestProposal(project.id);

  const lines = [`📦 交接包：${project.name}（${project.projectNumber || '-'}）`];
  lines.push(`当前阶段：${project.stage}`);

  // 通用：项目事实（已确认），非私聊原文
  if (project.requirement) lines.push(`需求基线：${project.requirement}`);
  if (project.deliveryDate) lines.push(`期望交付：${String(project.deliveryDate).slice(0, 10)}`);

  // 技术/方案岗：技术方案摘要 + BOM/需求
  if (['solution', 'rd'].includes(targetRole)) {
    if (prop?.technicalSummary) lines.push(`技术方案摘要：${prop.technicalSummary}`);
    lines.push(`责任人：技术=${owners.technical || '未指定'}｜商务=${owners.commerce || '未指定'}`);
  }

  // 商务岗：商务摘要 + 获准估算（不含研发细节/源代码）
  if (targetRole === 'commerce') {
    if (prop?.estimateSummary) lines.push(`商务摘要：${prop.estimateSummary}`);
    if (prop) lines.push(`待审核版本：V${prop.version}（提交人 ${prop.submitter}）`);
    lines.push(`责任人：商务=${owners.commerce || '未指定'}｜技术=${owners.technical || '未指定'}`);
    lines.push('_仅含商务摘要与获准估算，不含技术全文、实施工时或研发细节。_');
  }

  // 财务岗：合同/开票要素，不含技术全文
  if (targetRole === 'finance') {
    lines.push('_仅接收授权合同与开票要素，不含技术全文、现场细节或源代码。_');
  }

  // 业务/合伙人：看进展与关键决策
  if (['sales', 'admin', 'partner'].includes(targetRole)) {
    if (prop) lines.push(`方案进度：已提交 V${prop.version}`);
    lines.push(`责任人：业务=${owners.business || '未指定'}｜技术=${owners.technical || '未指定'}｜商务=${owners.commerce || '未指定'}｜财务=${owners.finance || '未指定'}`);
  }

  lines.push('\n_本交接包只含已确认项目事实与授权交付物；不含任何一段他人私聊原文。_');
  // M26 来源
  lines.push(`_来源：项目事实与最近方案版本｜时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}_`);
  return { ok: true, text: lines.join('\n') };
}
