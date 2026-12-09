/**
 * 阶段交接卡片（任务书 §5 交接闭环 / §8 精准跳转）。
 *
 * 与 changeCards / approvalCards 分离，避免混用；本模块只生成交接卡与处理交接卡点击。
 * 复用 stageHandoff 服务层的幂等（acceptHandoff / commitHandoff / rejectHandoff 同 requestId），
 * 卡片按钮 key 只携带交接单 id（evt_handoff_<action>:<id>），不含敏感业务字段。
 *
 * 关键约束：
 *   · 待接收前原责任仍有效（卡片文案明示），不提前改阶段/owner；
 *   · accept 后若进入 COMMITTING，立即调用 commitHandoff 完成统一提交；
 *   · reject 必须给原因（卡片本身无输入框 → 更新为「请输入退回原因」或转文本，不静默失败）；
 *   · 仅指定接收人可办理；
 *   · 事件超出企微卡片更新窗口时 → 改由主动通知/文本回执（不假设旧 frame 可更新）。
 */
import * as SH from './stageHandoff.js';
import { identityEntry, resolveUser } from '../authz.js';
import { objectDeepLink } from '../workbenchLinks.js';

const STATUS_LABEL = {
  PENDING_APPROVAL: '待批准',
  PENDING_ACCEPT: '待接收',
  COMMITTING: '提交中',
  ACTIVE: '已生效',
  REJECTED: '已退回',
  CANCELLED: '已撤回',
  EXPIRED: '已过期',
  NEEDS_RECONCILIATION: '待核对',
};

const STAGE_LABEL = {
  LEAD: '线索', CONTACTED: '已联系', QUALIFIED: '确认需求', PROPOSAL: '方案',
  REVIEW: '评审', REVISION: '修订', QUOTING: '报价', NEGOTIATION: '谈判',
  SIGNED: '签约', LOST: '丢单', CLOSED: '关闭',
  DRAFT: '立项', COLLECTING: '资料收集', DELIVERING: '交付', ACCEPTANCE: '验收', DONE: '完成',
};

function stageName(s) {
  if (!s) return '-';
  return STAGE_LABEL[s] || String(s);
}

function nameOf(userid) {
  if (!userid) return '-';
  return identityEntry(userid)?.name || userid;
}

function fmtDue(dueAt) {
  if (!dueAt) return '未设置';
  try {
    const d = new Date(dueAt);
    if (Number.isNaN(d.getTime())) return String(dueAt);
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).format(d);
  } catch { return String(dueAt); }
}

/** 交接所属对象的详情跳转（服务器白名单生成；无配置时为空）。 */
function handoffLinks(h) {
  const link = objectDeepLink({ objectType: 'handoff', id: h.id });
  const detail = link?.url ? { card_action: { type: 1, url: link.url }, jump_list: [{ type: 1, title: '查看交接详情 / 责任', url: link.url }] } : {};
  return detail;
}

/**
 * handoffCard：由 outbox 行（event 为 stage_handoff_active 等）或交接单构造按钮卡。
 * 依交接单读取真实标题/摘要；无交接单则回退到 payload 摘要（text_notice 兜底）。
 * @param {object} row outbox 行或 {handoffId, payload}
 * @param {{withButtons?:boolean}} [opts]
 * @returns {object|null} 企微 template_card 结构
 */
export function handoffCard(row, { withButtons = true } = {}) {
  if (!row) return null;
  let p = {};
  try { p = JSON.parse(row.payload || '{}'); } catch { p = {}; }
  const handoffId = row.handoffId || p.handoffId || row.dedupe_key?.replace(/^handoff_act_to:/, '');
  if (!handoffId) return null;

  // 读取交接单真实信息（读模型对收件人可见），拿不到则用 payload 摘要兜底
  let h = null;
  try {
    const viewer = row.recipient_user_id ? resolveUser(row.recipient_user_id) : null;
    if (viewer) {
      const r = SH.getHandoffById(viewer, handoffId);
      if (r && r.ok) h = r.handoff;
    }
  } catch { h = null; }

  const objectName = p.objectName || (h ? (h.objectName || h.objectId) : p.objectId) || '业务对象';
  const fromStage = h?.fromStage || p.fromStage;
  const toStage = h?.toStage || p.toStage;
  const fromUser = h?.fromName || p.fromUserName || (h?.fromUserid ? nameOf(h.fromUserid) : p.fromUserid) || '-';
  const toUser = h?.toName || p.toUserName || (h?.toUserid ? nameOf(h.toUserid) : p.toUserid) || '-';
  const dueAt = h?.dueAt || p.dueAt;
  const status = h?.status || 'PENDING_ACCEPT';

  const title = `待接收交接：${String(objectName).slice(0, 24)}`;
  const summary = [
    `阶段 ${stageName(fromStage)}→${stageName(toStage)}`,
    `原主办 ${fromUser}→新主办 ${toUser}`,
    `截止 ${fmtDue(dueAt)}`,
    '待接收前原责任仍有效',
  ].join('｜');

  const actionable = withButtons && ['PENDING_ACCEPT', 'PENDING_APPROVAL'].includes(status);
  const card = {
    task_id: row.id,
    card_type: actionable ? 'button_interaction' : 'text_notice',
    ...handoffLinks(h || { id: handoffId }),
    main_title: { title: title.slice(0, 40), desc: `当前状态：${STATUS_LABEL[status] || status}` },
    sub_title_text: summary.slice(0, 160),
  };
  if (actionable) {
    card.button_list = [
      { key: `evt_handoff_accept:${handoffId}`, text: '接收交接', style: 1 },
      { key: `evt_handoff_reject:${handoffId}`, text: '退回并说明', style: 2 },
    ];
  }
  return card;
}

/** 事件为 stage_handoff_active 时是否可发卡片（供 notifyWorker 判断）。 */
export function isHandoffCardEvent(event) {
  return event === 'stage_handoff_active';
}

function readEventKey(frame) {
  const event = frame?.body?.event || {};
  return { taskId: event.task_id || event.taskId, eventKey: String(event.event_key || event.eventKey || ''), actor: frame?.body?.from?.userid };
}

/** 解析按钮 key → {action:'accept'|'reject', handoffId}；非交接卡返回 null。 */
export function parseHandoffEventKey(eventKey) {
  const s = String(eventKey || '');
  let m = /^evt_handoff_accept:(.+)$/.exec(s);
  if (m) return { action: 'accept', handoffId: m[1] };
  m = /^evt_handoff_reject:(.+)$/.exec(s);
  if (m) return { action: 'reject', handoffId: m[1] };
  return null;
}

/** 回执卡（无按钮），成功/失败/待输入原因都走这里；异常吞掉不影响业务结果。 */
async function updateReceipt(client, frame, actor, { title, desc, handoff }) {
  try {
    const card = {
      task_id: frame?.body?.event?.task_id,
      card_type: 'text_notice',
      ...handoffLinks(handoff || {}),
      main_title: { title: String(title).slice(0, 40), desc: String(desc || '').slice(0, 120) },
    };
    await client.updateTemplateCard(frame, card, [actor]);
  } catch {
    /* 事件超更新窗口 → 由调用方/主动通知兜底，卡片更新失败不改变业务真实结果 */
  }
}

/**
 * handleHandoffCardClick：处理交接卡点击。
 * @param {object} client
 * @param {object} frame
 * @param {{writer?:Function}} [opts] writer：可选注入统一提交的远端写适配（测试/接入用；
 *   缺省由 commitHandoff 走默认 writer）
 * @returns {Promise<boolean>} true 表示本 event_key 属于交接卡并已处理（含失败回执）；false 表示非本类
 */
export async function handleHandoffCardClick(client, frame, opts = {}) {
  const { eventKey, actor } = readEventKey(frame);
  const parsed = parseHandoffEventKey(eventKey);
  if (!parsed) return false;

  const user = resolveUser(actor);
  if (identityEntry(actor)?.verified !== true) {
    await updateReceipt(client, frame, actor, { title: '未完成', desc: '账号未认证，无法办理交接' });
    return true;
  }

  const { handoffId } = parsed;
  let h;
  try {
    const r = SH.getHandoffById(user, handoffId);
    if (!r.ok) {
      await updateReceipt(client, frame, actor, { title: '未完成', desc: r.message || '交接单不可查看' });
      return true;
    }
    h = r.handoff;
  } catch (e) {
    await updateReceipt(client, frame, actor, { title: '未完成', desc: '读取交接单失败，请到工作台查看' });
    return true;
  }

  // 仅指定接收人可办理（退回也要求是本接收人或管理员）
  const isAdmin = Number(user?.level || 0) >= 100;
  if (h.toUserid !== actor && !isAdmin) {
    await updateReceipt(client, frame, actor, { title: '仅指定接收人可办理', desc: '该交接需由指定接收人处理', handoff: h });
    return true;
  }

  if (parsed.action === 'reject') {
    // 卡片无原因输入框：首次点击 → 更新为提示输入原因（不静默失败）
    const reason = frame?.body?.event?.reject_reason || frame?.body?.event?.reason || '';
    if (!String(reason).trim()) {
      await updateReceipt(client, frame, actor, {
        title: '请输入退回原因', desc: '在会话中回复退回原因后再点「退回并说明」，或打开详情按原因退回。', handoff: h,
      });
      return true;
    }
    const r = SH.rejectHandoff(user, handoffId, { reason });
    await updateReceipt(client, frame, actor, r.ok
      ? { title: '已退回', desc: '已记录退回原因，原主办会收到通知。', handoff: h }
      : { title: '未完成', desc: r.message || '退回失败', handoff: h });
    return true;
  }

  // accept
  const requestId = `handoff-accept:${handoffId}`;
  const acc = SH.acceptHandoff(user, handoffId, { requestId });
  if (!acc.ok) {
    const dup = acc.code === 'BAD_STATE';
    await updateReceipt(client, frame, actor, {
      title: dup ? '该项已有更新' : '未完成',
      desc: dup ? '该项已有更新，本次未执行，请查看最新版本。' : (acc.message || '接收失败'),
      handoff: h,
    });
    return true;
  }

  // 成功进入 COMMITTING → 立即统一提交（复用同 requestId 幂等）
  if (acc.status === 'COMMITTING') {
    try {
      const commit = await SH.commitHandoff(user, handoffId, { requestId, writer: opts.writer });
      if (commit.ok) {
        await updateReceipt(client, frame, actor, {
          title: '已接收生效', desc: '交接已生效，结果可在工作台核对。', handoff: h,
        });
      } else {
        await updateReceipt(client, frame, actor, {
          title: '已接收，待核对', desc: commit.message || '统一提交待核对，请到工作台确认', handoff: h,
        });
      }
    } catch (e) {
      await updateReceipt(client, frame, actor, { title: '已接收，待核对', desc: '提交时出现异常，请到工作台核对结果', handoff: h });
    }
    return true;
  }

  // 未进入 COMMITTING（例如已 ACTIVE 的重放）→ 如实回执
  await updateReceipt(client, frame, actor, {
    title: acc.replayed ? '该操作已处理过' : '已接收',
    desc: acc.replayed ? '该操作已处理过，结果：交接已生效。' : '已记录接收。', handoff: h,
  });
  return true;
}
