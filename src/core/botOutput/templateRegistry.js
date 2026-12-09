/**
 * 事件 → 通知模板注册表（任务书 §5.2、§9、§10）。
 *
 * 目标：
 *  - 集中放置「事件文件名 → 中文模板」映射，notifyWorker 从本表取，避免落入「通知：内部事件名」。
 *  - 兼容旧 T 表（notifyWorker 自带）与新表合并；未知事件回退统一中文兜底。
 *  - 不在此文件做任何 IO。
 */

/** 未知事件的统一中文兜底（绝不输出裸英文事件名/内部字段）。 */
export const UNKNOWN_EVENT_FALLBACK = '有一条待处理通知，请到工作台查看。';

/**
 * 事件标题映射：事件名 → 渲染函数(payload) => 中文字符串。
 * 每个模板都必须产出中文，不暴露内部事件键；缺字段时用「-」占位。
 */
export const EVENT_TEMPLATES = Object.freeze({
  // ---- 阶段交接 / 跟进 / 风险（任务书 §5.2 真实事件名）----
  stage_handoff_active: (p) =>
    `📥 待接收交接：${p.objectName || p.objectId || '业务对象'}` +
    `　阶段 ${p.fromStageName || p.fromStage || '-'}→${p.toStageName || p.toStage || '-'}` +
    `\n原主办：${p.fromUserName || p.fromUserid || '-'}｜新主办：${p.toUserName || p.toUserid || '-'}` +
    (p.dueAt ? `\n截止：${fmtDate(p.dueAt)}（待接收前原责任仍有效）` : ''),
  stage_advance_reminder: (p) =>
    `⏰ 阶段推进提醒：${p.objectName || p.objectId || '业务对象'} 已进入「${p.toStageName || p.toStage || '-'}」` +
    `\n请在推进前完成本阶段清单与交接。`,
  customer_followup_reminder: (p) =>
    `🔔 客户跟进提醒：${p.objectName || p.objectId || '商机'}` +
    (p.stageName || p.toStage ? `（阶段 ${p.stageName || p.toStage}）` : '') +
    `\n请补充下一步计划与跟进日期。`,
  stage_handoff_overdue: (p) =>
    `⚠️ 交接已逾期：${p.objectName || p.objectId || '交接单'} 待接收超时` +
    (p.dueAt ? `（原截止 ${fmtDate(p.dueAt)}）` : '') +
    `\n请尽快处理，旧责任仍在保障中。`,
  stage_handoff_escalated: (p) =>
    `🚨 交接升级处理：${p.objectName || p.objectId || '交接单'} 已升级` +
    `\n请协调主办与新接收人，落实阶段责任。`,
  stage_handoff_rejected: (p) =>
    `↩️ 交接被退回：${p.objectName || p.objectId || p.handoffId || '交接单'}` +
    (p.reason ? `｜原因：${p.reason}` : `\n请查看退回原因并重新发起。`),
  stage_handoff_cancelled: (p) =>
    `🚫 交接已撤回：${p.objectName || p.objectId || p.handoffId || '交接单'}`,

  // ---- 商机 / 知识库 / 任务相关补充 ----
  'opportunity.assigned': (p) =>
    `📌 商机已分配给你：${p.name || p.objectName || '商机'}` +
    (p.stageName ? `（阶段 ${p.stageName}）` : '') +
    (p.by ? `\n分配人：${p.by}` : ''),
  'kb.published': (p) =>
    `✅ 知识库资料已发布：${p.title || p.fileName || '资料'}` +
    (p.by ? `（审核人 ${p.by}）` : ''),
  'kb.rejected': (p) =>
    `❌ 知识库资料被驳回：${p.title || p.fileName || '资料'}` +
    (p.reason ? `｜原因：${p.reason}` : ''),

  // ---- 任务（与旧 T 表一致，集中在此便于统一维护）----
  'task.assigned': (p) =>
    `📌 新任务派单：${p.title || ''}\n项目：${p.project || '-'}\n负责人：${p.assignee || '-'}`,
  'task.submitted': (p) => `📥 任务已提交待验收：${p.title || ''}（提交人 ${p.by || '-'}）`,
  'task.approved': (p) => `✅ 任务验收通过：${p.title || ''}`,
  'task.rejected': (p) => `↩️ 任务被退回：${p.title || ''}（${p.note || ''}）`,
  'task.accepted': (p) => `👍 任务已接单：${p.title || ''}（${p.by || ''}）`,

  // ---- 延期 ----
  'extension.requested': (p) =>
    `⏳ 延期申请待审批：任务 ${p.taskId || ''}\n申请人 ${p.requester || ''}｜新期限 ${p.newDue || ''}｜原因 ${p.reason || ''}`,
  'extension.approved': (p) => `✅ 延期已批准：任务 ${p.taskId || ''}，新期限 ${p.newDue || ''}`,
  'extension.rejected': (p) => `❌ 延期被驳回：任务 ${p.taskId || ''}｜原因：${p.note || '请查看审批记录'}`,
});

function fmtDate(v) {
  if (!v) return '-';
  try {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return String(v);
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
    }).format(d);
  } catch {
    return String(v);
  }
}

/**
 * renderEventText：按事件渲染中文通知文本。
 * 命中模板 → 调模板；未命中 → 未知兜底（绝不回裸英文事件名）。
 * @param {string} event
 * @param {object} payload
 * @returns {string}
 */
export function renderEventText(event, payload = {}) {
  const fn = EVENT_TEMPLATES[event];
  if (typeof fn === 'function') {
    try {
      const out = fn(payload || {});
      if (out && String(out).trim()) return String(out);
    } catch {
      /* 模板异常 → 兜底 */
    }
  }
  return UNKNOWN_EVENT_FALLBACK;
}

/** 事件是否有专用模板。 */
export function hasEventTemplate(event) {
  return typeof EVENT_TEMPLATES[event] === 'function';
}

/** 全部已注册事件名（测试/文档用）。 */
export function listEventNames() {
  return Object.keys(EVENT_TEMPLATES);
}
