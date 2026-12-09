/**
 * 小新 · 入口
 */
import { createBot } from './bot.js';
import { config } from './config.js';
import { createLogger } from './logger.js';
import { handleText, handleFile } from './router.js';
import { ensureDailyDigest } from './reminder.js';
import { resolveUser, Unauthorized } from './permission.js';
import { getReleaseInfo, isFullRelease } from './core/releaseProfile.js';

const log = createLogger(config.app.logLevel);

console.log('');
console.log('  小新 · 企业智能助手');
console.log('  ' + '─'.repeat(40));
console.log(`  环境    : ${config.app.env}`);
console.log(`  发布范围: ${getReleaseInfo().profile}`);
console.log(`  Bot ID  : ${config.wecom.botId || '(未配置)'}`);
console.log(`  Twenty  : ${config.twenty.baseUrl}`);
console.log('');

if (!config.wecom.ready) {
  console.log('  ⚠️  尚未配置企微机器人凭据，无法启动');
  console.log('');
  console.log('  需要做两件事：');
  console.log('  1. 企业微信 → 工作台 → 智能机器人 → 创建');
  console.log('     选「API 模式创建」→「使用长连接」');
  console.log('     复制 Bot ID 和 Secret');
  console.log('');
  console.log('  2. 把值填进本目录的 .env 文件：');
  console.log('     WECOM_BOT_ID=（贴 Bot ID）');
  console.log('     WECOM_BOT_SECRET=（贴 Secret）');
  console.log('');
  console.log('  填好后重新运行：npm start');
  console.log('');
  process.exit(0);
}

const client = createBot({
  onText: handleText,
  onFile: async ({ userid, filename, buffer, chatid, messageId }) => {
    // 身份校验（和文本消息一致）。bot.js 已在下载前做前置鉴权，这里保留二次鉴权兜底，不改变逻辑冲突。
    let user;
    try {
      user = resolveUser(userid);
    } catch (err) {
      if (err instanceof Unauthorized) return `⛔ ${err.message}`;
      throw err;
    }
    return handleFile(user, userid, filename, buffer, { chatid, messageId });
  },
});

client.connect();

// 定时提醒：必须复用同一个 client（一个 Bot ID 只能一个长连接）
// 用 ensureDailyDigest 单例：认证回调可能因重连多次触发，重复调用返回同一实例、不重复加 timer。
let notifyStop = null;
let digestStop = null;
let userReminderStop = null;
let occurrenceReminderStop = null;

function reminderScanActor() {
  for (const userid of config.reminder.adminUserIds) {
    try {
      const user = resolveUser(userid);
      if (
        Number(user.level || 0) >= 100
        || ['admin', 'partner'].includes(String(user.roleCode || ''))
      ) {
        return user;
      }
    } catch { /* ignore unregistered configured id */ }
  }
  return null;
}

client.on('authenticated', () => {
  if (config.reminder.adminUserIds.length && isFullRelease()) {
    const h = ensureDailyDigest(client);
    if (h && typeof h.stop === 'function') digestStop = h.stop;
  }
  // V4 通知 worker：真实外发协作库 outbox（复用同一连接，避免二次连接）
  if (!notifyStop) {
    import('./core/collab/notifyWorker.js')
      .then(({ startNotifyWorker }) => { notifyStop = startNotifyWorker(client); })
      .catch((e) => log.warn('通知 worker 启动失败：' + e.message));
  }
  if (!userReminderStop) {
    import('./core/reminders/worker.js')
      .then(({ startUserReminderWorker }) => {
        userReminderStop = startUserReminderWorker(client);
      })
      .catch((e) => log.warn('用户提醒 worker 启动失败：' + e.message));
  }
  if (!occurrenceReminderStop) {
    import('./core/reminders/occurrenceWorker.js')
      .then(({ startOccurrenceReminderWorker }) => {
        occurrenceReminderStop = startOccurrenceReminderWorker(client, {
          scanActor: reminderScanActor(),
        });
      })
      .catch((e) => log.warn('规则提醒 worker 启动失败：' + e.message));
  }
});

// 优雅退出
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log.info(`收到 ${sig}，正在断开…`);
    if (typeof digestStop === 'function') digestStop(); // 清理定时提醒 timer
    if (typeof userReminderStop === 'function') userReminderStop();
    if (typeof occurrenceReminderStop === 'function') occurrenceReminderStop();
    if (typeof notifyStop === 'function') notifyStop();
    client.disconnect();
    process.exit(0);
  });
}

process.on('unhandledRejection', (err) => {
  log.error('未处理的 Promise 拒绝', err);
});
