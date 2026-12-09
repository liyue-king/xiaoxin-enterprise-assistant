/**
 * 小新 · 主动推送测试
 *
 * 目的：验证「商机停滞提醒」能否成立。
 *
 * 官方 SDK 提供了 sendMessage()，但社区讨论过
 * 「未事先交互能否主动推送」这个问题。这个脚本就是用来实测的。
 *
 * 用法：
 *   1. 填好 .env 里的 WECOM_BOT_ID / WECOM_BOT_SECRET
 *   2. node src/test-push.js <接收人userid>
 *
 * 判读：
 *   ✅ 收到消息  → 提醒方案成立，可定时推送给负责人
 *   ❌ 报错      → 需改成「推到指定群」或「要求用户先激活机器人」
 */
import { WSClient } from '@wecom/aibot-node-sdk';
import { config, assertReady } from './config.js';
import { createLogger } from './logger.js';

const log = createLogger(config.app.logLevel);
const targetUser = process.argv[2];

if (!targetUser) {
  console.error('用法：node src/test-push.js <接收人userid>');
  console.error('示例：node src/test-push.js zhangsan');
  process.exit(1);
}

assertReady();

const client = new WSClient({
  botId: config.wecom.botId,
  secret: config.wecom.secret,
  maxReconnectAttempts: 3,
  logger: log,
});

const stamp = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

client.on('authenticated', async () => {
  log.info(`认证成功，准备推送给 <${targetUser}>`);

  try {
    const res = await client.sendMessage(targetUser, {
      msgtype: 'markdown',
      markdown: {
        content:
          `### 小新 · 主动推送测试\n` +
          `> 接收人：<font color="comment">${targetUser}</font>\n` +
          `> 时间：${stamp}\n\n` +
          `如果你看到这条消息，说明**主动推送可用**。\n` +
          `商机停滞提醒、日报催办就能自动发给你了。`,
      },
    });

    console.log('');
    console.log('  ✅ sendMessage 调用成功');
    console.log('  回执 :', JSON.stringify(res?.errcode ?? res));
    console.log('');
    console.log('  下一步：看企微里有没有真的收到这条消息。');
    console.log('  - 收到 → 主动推送成立，商机提醒可以做');
    console.log('  - 没收到但没报错 → 可能被静默丢弃，需换推送目标');
    console.log('');
  } catch (err) {
    console.log('');
    console.log('  ❌ sendMessage 失败');
    console.log('  错误 :', err?.message);
    console.log('');
    console.log('  可能原因：');
    console.log('  - 用户从未与该机器人交互过（最常见）');
    console.log('  - userid 写错');
    console.log('  - 机器人可见范围不含该用户');
    console.log('');
  } finally {
    setTimeout(() => {
      client.disconnect();
      process.exit(0);
    }, 1500);
  }
});

client.on('error', (err) => log.error('错误', err));

client.connect();

setTimeout(() => {
  console.error('超时：15 秒内未完成认证，请检查 Bot ID / Secret');
  client.disconnect();
  process.exit(1);
}, 15000);
