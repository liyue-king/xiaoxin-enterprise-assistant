/**
 * 小新 · 定时提醒（REMIND-1 改版）
 *
 * 为什么必须在主进程里：
 *   一个 Bot ID 同一时刻只能有一个长连接。另起一个推送服务会把主程序踢下线，
 *   所以定时器复用同一个 client。
 *
 * 本版变化（《每日提醒改版-定时入口遗漏与DS整改要求-20261111》）：
 *   ① 统一摘要卡：原来「个人任务 markdown / 管理员逾期汇总 markdown / 商机跟进 markdown」
 *      三条并行长文本，改为**每人只发一张聚合摘要卡**（老板/员工各一种），由
 *      core/collab/reminderCard.js 生成。一个接收人同一对象只出现一次，不再重复三份。
 *   ② 调度可靠性：
 *      · canAutoSend / inQuietHours 对 个人 / 管理 / 商机 **全部生效**（商机不再绕过）；
 *      · Asia/Shanghai 日期窗口（去重窗口用 shanghaiDate，不用 UTC）；
 *      · 持久去重键（notifyPolicy.dedupeKey），管理员与商机也去重，不只个人；
 *      · 投递结果记录（成功/失败/跳过），结果未知不无限重发；
 *      · startDailyDigest 只启动一次、重连复用客户端、不重复加 timer；返回 { stop }。
 *   ③ 失败降级：卡片发送失败 → 退「简短摘要 + 真实详情链接」的纯文本，不退回整屏全文。
 */
import { config } from './config.js';
import { createLogger } from './logger.js';
import { resolveUser, listVerifiedUsers } from './permission.js';
import { buildReminderCard, renderReminderCard, shanghaiDate } from './core/collab/reminderCard.js';

const log = createLogger(config.app.logLevel);

// ============================================================
// 时区：Asia/Shanghai 下一次 hour:minute 的毫秒延迟（不依赖系统时区）
// ============================================================
export function msUntilShanghai(hour, minute = 0, now = new Date()) {
  const h = Number.isFinite(hour) ? hour : 9;
  const m = Number.isFinite(minute) ? minute : 0;
  // 当前上海日期分量（不依赖系统时区）
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const y = Number(parts.year); const mo = Number(parts.month); const d = Number(parts.day);
  // 上海当天 0 点（以 UTC 表示）：
  const todayMidUtc = Date.UTC(y, mo - 1, d) - 8 * 3600_000;
  // 目标：今天（上海）hour:minute；若已过则 +1 天
  let targetUtc = todayMidUtc + h * 3600_000 + m * 60_000;
  if (targetUtc <= now.getTime()) targetUtc += 24 * 3600_000;
  return Math.max(0, targetUtc - now.getTime());
}

// ============================================================
// 单人投递：生成该发的一张卡 → 发送 → 记录结果
// 返回 { status: 'sent'|'skipped'|'none'|'failed'|'unknown', reason?, kind? }
// ============================================================
async function deliverFor(client, uid, user, { now, stallDays, alreadySent, markSent, dedupeKey }) {
  const win = shanghaiDate(now);
  // 先构建（含真实授权集合聚合），无待办 → 不打扰
  let built;
  try {
    built = await buildReminderCard(user, { now, stallDays });
  } catch (err) {
    log.warn(`提醒数据聚合失败 ${user.name}：${err.message} → 本日不发送（下轮可重试）`);
    return { status: 'failed', reason: 'collect_failed' };
  }
  if (!built) return { status: 'none' };

  // 持久去重：接收人 + 事件类型(摘要卡) + 上海日期窗口（个人/管理/商机统一口径）
  const key = dedupeKey({
    objectId: `reminder:${built.card}`, deadlineVersion: win, eventType: 'daily_digest',
    recipient: uid, window: win,
  });
  if (alreadySent(key)) {
    return { status: 'skipped', reason: 'dedupe' };
  }

  const templateCard = renderReminderCard(built.response, built.jumpList);
  if (!templateCard) {
    // 摘要卡无法生成（理论上不会发生，因 built 非空）→ 不冒充已发
    return { status: 'failed', reason: 'empty_card' };
  }

  try {
    await client.sendMessage(uid, { msgtype: 'template_card', template_card: templateCard });
    markSent(key, { kind: built.card, win });
    log.info(`已发送摘要卡给 ${user.name}（${built.card}｜${win}）`);
    return { status: 'sent', kind: built.card };
  } catch (err) {
    const msg = String(err?.message || err);
    const unknown = /timeout|timed out|ETIMEDOUT|ECONNRESET|unknown/i.test(msg);
    // 失败降级：简短摘要 + 真实详情链接（不退回整屏全文）
    const url = Array.isArray(built.jumpList) && built.jumpList[0]?.url;
    const shortText = `【${built.response.title}】${built.response.summary}` + (url ? `\n详情：${url}` : '');
    try {
      await client.sendMessage(uid, { msgtype: 'markdown', markdown: { content: shortText } });
      // 降级文本送达，仍记为已发（避免无限重发）；但标记 degraded 便于审计
      markSent(key, { kind: built.card, win, degraded: true });
      log.warn(`摘要卡发送失败，已降级为简短摘要+链接 ${user.name}：${msg}`);
      return { status: 'sent', kind: built.card, degraded: true };
    } catch (err2) {
      // 结果未知：不重发（避免无限重发）；确定性失败也未送达 → 不标记已发，留待人工/下次窗口
      if (unknown) {
        log.warn(`摘要卡发送结果未知 ${user.name}：${msg}（不重发，避免重复）`);
        markSent(key, { kind: built.card, win, deliveryState: 'UNKNOWN' });
        return { status: 'unknown', reason: 'timeout' };
      }
      log.error(`摘要卡与降级文本均发送失败 ${user.name}：${err2?.message || err2}`);
      return { status: 'failed', reason: 'send_failed' };
    }
  }
}

/**
 * 执行一轮每日提醒（个人 / 管理 / 商机 全部走统一策略与去重）。
 * 供定时器与 runNow 共用；测试可注入 client 与 now。
 * @param {object} client 企微 client（sendMessage）
 * @param {{now?:Date}} [opts]
 * @returns {Promise<{results:Array, sent:number, skipped:number}>}
 */
export async function runTaskReminders(client, { now = new Date() } = {}) {
  const { canAutoSend, inQuietHours, alreadySent, markSent, dedupeKey } = await import('./core/conv/notifyPolicy.js');

  // ① 策略总闸：对个人 / 管理 / 商机全部生效（商机不再绕过）
  if (!canAutoSend()) {
    log.info('[通知策略] 未启用自动通知策略，跳过每日提醒（不默默外发）');
    return { results: [], sent: 0, skipped: 0, gated: 'disabled' };
  }
  if (inQuietHours(now)) {
    log.info('[通知策略] 处于免打扰时段，普通提醒延后');
    return { results: [], sent: 0, skipped: 0, gated: 'quiet' };
  }

  // ② 目标集合：管理员/合伙人（老板卡）+ 所有已验证成员（员工卡，含管理员本人只发一张）
  //    一个接收人只处理一次；管理员本人由「老板卡」承载，不再额外发员工卡（不重复三份）。
  const recipients = new Map(); // uid → user（resolveUser 结果）
  for (const uid of config.reminder.adminUserIds) {
    try {
      const u = resolveUser(uid);
      recipients.set(uid, u);
    } catch {
      log.warn(`${uid} 未登记，跳过`);
    }
  }
  // 已认证员工（可选）：仅推已认证、有真实 userid 的人，避免向 pending 占位发送
  for (const person of listVerifiedUsers()) {
    const uid = person.userid;
    if (recipients.has(uid)) continue;
    try {
      recipients.set(uid, resolveUser(uid));
    } catch { /* ignore */ }
  }

  const results = [];
  let sent = 0, skipped = 0;
  for (const [uid, user] of recipients) {
    const r = await deliverFor(client, uid, user, {
      now, stallDays: config.reminder.stallDays, alreadySent, markSent, dedupeKey,
    });
    r.uid = uid;
    r.name = user.name;
    results.push(r);
    if (r.status === 'sent') sent++;
    else if (r.status === 'skipped') skipped++;
  }
  log.info(`每日提醒完成：发送 ${sent}，跳过 ${skipped}，共 ${recipients.size} 人`);
  // 投递结果记录（审计用，不落库）
  return { results, sent, skipped };
}

/**
 * 启动每日提醒。只启动一次、重连复用、不重复加 timer；返回 { stop, runNow }。
 * @param {object} client 企微 WSClient（复用主连接）
 * @param {{now?:()=>Date, autoSchedule?:boolean}} [opts] 测试可关闭自动排程、注入时间
 */
export function startDailyDigest(client, opts = {}) {
  const { hour, minute } = config.reminder;
  const { autoSchedule = true } = opts;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => new Date();

  let timer = null;
  let stopped = false;

  const run = async () => {
    if (stopped) return { results: [], sent: 0, skipped: 0, stopped: true };
    try {
      return await runTaskReminders(client, { now: nowFn() });
    } catch (err) {
      log.error('每日提醒执行失败', err);
      return { results: [], sent: 0, skipped: 0, error: err.message };
    }
  };

  const schedule = () => {
    if (stopped) return;
    // 已有 timer 不再叠加（防重复 addTimeout）
    if (timer) clearTimeout(timer);
    const delay = msUntilShanghai(hour, minute, nowFn());
    log.info(
      `定时提醒已排程：每天 ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} ` +
        `（Asia/Shanghai，约 ${Math.round(delay / 60_000)} 分钟后首次执行）`,
    );
    timer = setTimeout(async () => {
      timer = null;
      await run();
      schedule(); // 递归安排下一天
    }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };

  if (autoSchedule) schedule();

  const stop = () => {
    stopped = true;
    if (timer) { clearTimeout(timer); timer = null; }
    log.info('定时提醒已停止（timer 已清理）');
  };

  return { runNow: run, stop };
}

// ============================================================
// 单例守卫：index.js 重连时复用同一实例，不重复启动定时器
// ============================================================
let __digestHandle = null;
/**
 * 获取（或创建）全局唯一的每日提醒实例。重复调用返回已有实例，不新建 timer。
 * @param {object} client
 * @param {object} [opts]
 */
export function ensureDailyDigest(client, opts) {
  if (__digestHandle && !__digestHandle.__stopped) {
    log.info('每日提醒已存在（重连复用），不重复启动');
    return __digestHandle;
  }
  __digestHandle = startDailyDigest(client, opts);
  return __digestHandle;
}

/** 测试用：重置单例守卫。 */
export function __resetDailyDigestForTest() {
  if (__digestHandle && typeof __digestHandle.stop === 'function') __digestHandle.stop();
  __digestHandle = null;
}
