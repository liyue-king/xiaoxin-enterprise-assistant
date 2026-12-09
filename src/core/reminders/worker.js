/**
 * Proactive reminder delivery through the existing Bot WebSocket client.
 *
 * A due reminder is claimed atomically before delivery. The provider response
 * marks it SENT; failures use the reminder store's retry state so another tick
 * does not concurrently send the same record.
 */
import { createLogger } from '../../logger.js';
import { config } from '../../config.js';
import { runDueReminderBatch } from './userReminders.js';

const log = createLogger(config.app.logLevel);

function reminderText(reminder) {
  const heading = reminder.kind === 'memo' ? '记事提醒' : '业务跟进提醒';
  return [
    `⏰ ${heading}`,
    String(reminder.title || '待办事项'),
    reminder.content && reminder.content !== reminder.title ? String(reminder.content) : '',
    '可回复“记事板”查看近期提醒。',
  ].filter(Boolean).join('\n');
}

export function startUserReminderWorker(client, {
  // Due reminders should fire within a few seconds, not after a full minute.
  intervalMs = 5 * 1000,
  limit = 20,
} = {}) {
  let stopped = false;
  let running = false;
  let timer = null;
  let initialTimer = null;

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const summary = await runDueReminderBatch({
        limit,
        workerId: `bot-reminder-${process.pid}`,
        deliver: async (reminder) => {
          await client.sendMessage(reminder.ownerUserId, {
            msgtype: 'markdown',
            markdown: { content: reminderText(reminder) },
          });
          return { ok: true };
        },
      });
      if (summary.claimed) {
        log.info(
          `[用户提醒] 领取 ${summary.claimed}，接受 ${summary.sent + summary.accepted}，`
          + `周期 ${summary.recurringRescheduled}，重试 ${summary.retried}，失败 ${summary.failed}`,
        );
      }
    } catch (error) {
      log.warn('[用户提醒] 扫描失败：' + String(error?.message || error));
    } finally {
      running = false;
    }
  };

  initialTimer = setTimeout(tick, 3000);
  timer = setInterval(tick, Math.max(3000, Number(intervalMs) || 5000));
  if (initialTimer.unref) initialTimer.unref();
  if (timer.unref) timer.unref();
  log.info(`用户提醒 worker 已启动（每 ${Math.max(3, Number(intervalMs || 5000) / 1000)}s）`);

  return () => {
    stopped = true;
    if (initialTimer) clearTimeout(initialTimer);
    if (timer) clearInterval(timer);
  };
}
