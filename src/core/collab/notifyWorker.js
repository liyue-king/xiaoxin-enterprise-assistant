/**
 * V4 §10.4/§15.3 通知 worker：真实外发企微消息
 * - 只在 bot 进程运行（唯一长连接），复用 client.sendMessage
 * - 读协作库 outbox PENDING，解析收件人（企微 userid 或姓名→userid），发送后标 SENT；失败退避并记 attempts
 * - 收件人无法解析（如未认证姓名）→ 标 FAILED(reason) 并保留，交管理员处理，不假装已送达
 */
import { createLogger } from '../../logger.js';
import { config } from '../../config.js';
import { ensureCollab, nowSql } from './schema.js';
import { identityEntry, listVerifiedUsers } from '../authz.js';

import { extensionCard } from './approvalCards.js';
import { changeCard } from './changeCards.js';
import { handoffCard, isHandoffCardEvent } from './handoffCards.js';
import { taskNotificationCard } from '../workbenchLinks.js';
import { renderEventText, hasEventTemplate } from '../botOutput/templateRegistry.js';
import { isNotificationTypeAllowed } from '../releaseProfile.js';

const log = createLogger(config.app.logLevel);
const MAX_ATTEMPTS = 5;

// ============================================================
// 投递状态映射（任务书 §9）：内部使用 QUEUED/SENDING/ACCEPTED/FAILED/UNKNOWN。
// 旧库 status 仅 PENDING/SENT/FAILED；此处映射保持旧行兼容，不破坏 schema：
//   QUEUED  → 'PENDING'   （待领取/待发）
//   SENDING → 'PENDING'   （已领取、发送中；本同步实现不单独落库）
//   ACCEPTED→ 'SENT'      （企微返回接受，不等于已读）
//   FAILED  → 'FAILED'    （不可重试或超次数）
//   UNKNOWN → 'FAILED' + payload.deliveryState='UNKNOWN' 单列（超时/未知结果，区别于确定性失败）
// ============================================================
export const DELIVERY_STATE = Object.freeze({
  QUEUED: 'QUEUED', SENDING: 'SENDING', ACCEPTED: 'ACCEPTED', FAILED: 'FAILED', UNKNOWN: 'UNKNOWN',
});
const TO_DB_STATUS = {
  QUEUED: 'PENDING', SENDING: 'PENDING', ACCEPTED: 'SENT', FAILED: 'FAILED', UNKNOWN: 'FAILED',
};
/** 内部投递状态 → 落库 status（旧 schema 兼容）。 */
export function deliveryStateToDbStatus(state) {
  return TO_DB_STATUS[state] || 'PENDING';
}

/** outbox 是否具备 next_attempt_at 列（存在则用其做真实退避；不存在则不改表）。 */
let _nextAttemptCol = null;
export function hasNextAttemptAt(db) {
  if (_nextAttemptCol != null) return _nextAttemptCol;
  try {
    const cols = db.prepare('PRAGMA table_info(outbox)').all();
    _nextAttemptCol = cols.some((c) => c.name === 'next_attempt_at');
  } catch { _nextAttemptCol = false; }
  return _nextAttemptCol;
}

/** 计算指数退避毫秒（attempts 从 1 起）。 */
export function backoffMs(attempts) {
  const n = Math.max(1, Number(attempts) || 1);
  return Math.min(60 * 60 * 1000, 30000 * Math.pow(2, n - 1)); // 30s,60s,120s,…上限 1h
}

function resolveRecipient(to) {
  if (!to) return null;
  const direct = identityEntry(to);
  if (direct?.verified === true && !String(to).startsWith('pending:')) {
    const canonical = listVerifiedUsers().find((u) => u.name === direct.name);
    return canonical?.userid || to;
  }
  const named = listVerifiedUsers().filter((u) => u.name === to);
  if (named.length === 1) return named[0].userid;
  if (named.length > 1) return { unresolved: true, name: to };
  return { unresolved: true, name: to };
}

/**
 * humanize：事件 → 中文通知文本。
 * 兼容策略（任务书 §5.2/§9）：先走 templateRegistry 新表；新表未命中再回退旧 T 表；
 * 两表都未命中 → templateRegistry 的统一中文兜底（绝不输出裸英文事件名/内部字段）。
 */
export function humanize(row) {
  let p = {};
  try { p = JSON.parse(row.payload || '{}'); } catch { }
  // ① 新表（templateRegistry）：阶段交接/跟进/风险/知识库/任务/延期等
  if (hasEventTemplate(row.event)) {
    return renderEventText(row.event, p);
  }
  // ② 旧 T 表兼容（保留历史事件字面文案）
  const T = {
    'task.assigned': `📌 新任务派单：${p.title || ''}\n项目：${p.project || '-'}\n负责人：${p.assignee || '-'}`,
    'task.submitted': `📥 任务已提交待验收：${p.title || ''}（提交人 ${p.by || '-'}）`,
    'task.approved': `✅ 任务验收通过：${p.title || ''}`,
    'task.rejected': `↩️ 任务被退回：${p.title || ''}（${p.note || ''}）`,
    'task.accepted': `👍 任务已接单：${p.title || ''}（${p.by || ''}）`,
    'extension.requested': `⏳ 延期申请待审批：任务 ${p.taskId || ''}\n申请人 ${p.requester || ''}｜新期限 ${p.newDue || ''}｜原因 ${p.reason || ''}`,
    'extension.approved': `✅ 延期已批准：任务 ${p.taskId || ''}，新期限 ${p.newDue || ''}`,
    'extension.rejected': `❌ 延期被驳回：任务 ${p.taskId || ''}｜原因：${p.note || '请查看审批记录'}`,
  };
  if (T[row.event]) return T[row.event];
  // ③ 统一中文兜底（不含裸事件名）
  return renderEventText(row.event, p);
}

/**
 * 排空 outbox（最多 limit 条）。
 * @param client 企微 client（含 sendMessage）
 */
export async function drainOutbox(client, { limit = 20 } = {}) {
  const db = ensureCollab();
  const rows = db.prepare("SELECT * FROM outbox WHERE status='PENDING' ORDER BY created_at LIMIT ?").all(limit);
  const withNextAttempt = hasNextAttemptAt(db);
  const nowMs = Date.now();
  let sent = 0, failed = 0, skipped = 0, blocked = 0;
  for (const row of rows) {
    if (!isNotificationTypeAllowed(row.event, row.payload)) {
      db.prepare("UPDATE outbox SET status='BLOCKED_SCOPE' WHERE id=? AND status='PENDING'").run(row.id);
      blocked++;
      continue;
    }
    // 退避：若存在 next_attempt_at 且未到点 → 跳过（真实退避，而非每轮全扫重试）
    if (withNextAttempt && row.next_attempt_at && Date.parse(row.next_attempt_at) > nowMs) {
      skipped++;
      continue;
    }
    const rc = resolveRecipient(row.recipient_user_id);
    if (!rc || (rc && rc.unresolved)) {
      const reason = rc ? `收件人未认证：${rc.name}` : '收件人为空';
      db.prepare("UPDATE outbox SET status='FAILED', attempts=attempts+1, payload=? WHERE id=?").run(
        JSON.stringify({ ...JSON.parse(row.payload || '{}'), failReason: reason, deliveryState: DELIVERY_STATE.FAILED }), row.id,
      );
      failed++;
      continue;
    }
    const content = humanize(row);
    try {
      // 交接生效通知：若接收人是已验证用户且会话支持卡片 → 发交接按钮卡（含 accept/reject），
      // 否则退回 markdown 文本（中文模板兜底）。卡片可选，不影响文本送达。
      const hCard = isHandoffCardEvent(row.event) ? handoffCard({ ...row, recipient_user_id: rc }, { withButtons: true }) : null;
      const taskCard = row.event.startsWith('task.') ? taskNotificationCard(content) : null;
      const message = row.event.startsWith('change.')
        ? { msgtype: 'template_card', template_card: changeCard({ ...row, recipient_user_id: rc }) }
        : row.event === 'extension.requested'
        ? { msgtype: 'template_card', template_card: extensionCard(row) }
        : (hCard && hCard.card_type === 'button_interaction')
        ? { msgtype: 'template_card', template_card: hCard }
        : taskCard ? { msgtype: 'template_card', template_card: taskCard }
        : { msgtype: 'markdown', markdown: { content } };
      if (message.msgtype === 'template_card' && !message.template_card) {
        db.prepare("UPDATE outbox SET status='FAILED', attempts=attempts+1 WHERE id=?").run(row.id);
        skipped++; continue;
      }
      await client.sendMessage(rc, message);
      // ACCEPTED = 企微返回接受（不等于已读）→ 落库 SENT
      db.prepare("UPDATE outbox SET status='SENT', sent_at=?, attempts=attempts+1 WHERE id=?").run(nowSql(), row.id);
      sent++;
    } catch (e) {
      const attempts = (row.attempts || 0) + 1;
      const exhausted = attempts >= MAX_ATTEMPTS;
      // 网络超时/结果未知：可能已送达，标 UNKNOWN（单列 deliveryState），与确定性失败区分
      const isUnknown = /timeout|timed out|ETIMEDOUT|ECONNRESET|unknown/.test(String(e.message || '').toLowerCase());
      const deliveryState = exhausted
        ? (isUnknown ? DELIVERY_STATE.UNKNOWN : DELIVERY_STATE.FAILED)
        : DELIVERY_STATE.QUEUED;
      const status = exhausted ? deliveryStateToDbStatus(deliveryState) : 'PENDING';
      const nextAt = exhausted ? null : new Date(nowMs + backoffMs(attempts)).toISOString();
      if (withNextAttempt) {
        db.prepare("UPDATE outbox SET status=?, attempts=?, next_attempt_at=?, payload=? WHERE id=?").run(
          status, attempts, nextAt,
          JSON.stringify({ ...JSON.parse(row.payload || '{}'), lastError: e.message, deliveryState }), row.id,
        );
      } else {
        db.prepare("UPDATE outbox SET status=?, attempts=?, payload=? WHERE id=?").run(
          status, attempts,
          JSON.stringify({ ...JSON.parse(row.payload || '{}'), lastError: e.message, deliveryState }), row.id,
        );
      }
      log.warn(`外发失败 ${row.event} → ${rc}: ${e.message}（第 ${attempts} 次，deliveryState=${deliveryState}）`);
      failed++;
    }
  }
  if (rows.length) log.info(`[通知worker] 处理 ${rows.length}：成功 ${sent}，失败/待处理 ${failed}，范围阻断 ${blocked}`);
  return { processed: rows.length, sent, failed, skipped, blocked };
}

/**
 * 重发失败通知：把 FAILED 且收件人「现在已能解析」的 outbox 重置为 PENDING，
 * 由 worker 下次排空自动补发。用于企业补上真实企微 userid 后的恢复。
 * @returns {{ scanned:number, requeued:number, stillUnresolved:number }}
 */
export function requeueFailedOutbox() {
  const db = ensureCollab();
  const rows = db.prepare("SELECT * FROM outbox WHERE status='FAILED'").all();
  let requeued = 0, stillUnresolved = 0;
  for (const row of rows) {
    const rc = resolveRecipient(row.recipient_user_id);
    if (rc && typeof rc === 'string') {
      db.prepare("UPDATE outbox SET status='PENDING', attempts=0 WHERE id=?").run(row.id);
      requeued++;
    } else {
      stillUnresolved++;
    }
  }
  if (requeued) log.info(`[通知worker] 重置失败通知 ${requeued} 条为待发`);
  return { scanned: rows.length, requeued, stillUnresolved };
}
export function startNotifyWorker(client, { intervalMs = 15000 } = {}) {
  let timer = null;
  let initialTimer = null;
  let stopped = false;
  const tick = async () => { if (stopped) return; try { await drainOutbox(client); } catch (e) { log.warn('drainOutbox 异常：' + e.message); } };
  // 首次稍延迟
  initialTimer = setTimeout(tick, 3000);
  timer = setInterval(tick, intervalMs);
  log.info(`通知 worker 已启动（每 ${intervalMs / 1000}s 排空 outbox）`);
  // 停止时同时清理首次 timeout 与 interval（任务书 §9）
  return () => {
    stopped = true;
    if (initialTimer) clearTimeout(initialTimer);
    if (timer) clearInterval(timer);
  };
}
