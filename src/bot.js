/**
 * 小新 · 企微机器人入口
 *
 * 职责（对应项目书「业务层」）：
 *   1. 接收企微消息
 *   2. 从消息体取提问人 userid（身份识别）
 *   3. 交给业务处理器（后续接 MCP 工具 / Twenty 查询）
 *   4. 把结果回给用户
 *
 * 注意：权限裁剪在业务处理器里做，不在这里。
 */
import { WSClient } from '@wecom/aibot-node-sdk';
import { config, assertReady } from './config.js';
import { createLogger } from './logger.js';
import { workbenchEntryCard, isWorkbenchCommand } from './core/workbenchLinks.js';
import { checkAccountUsable, resolveUser } from './core/authz.js';
import { precheckFile } from './core/botOutput/filePrecheck.js';
import { unsupportedReply } from './core/botOutput/unsupportedReply.js';
import {
  isAllowedWorkbenchLink,
  render,
  truncateWecomCardText,
  WECOM_CARD_LIMITS,
} from './core/botOutput/renderer.js';
import { recordDshInboundEvent as recordSharedDshInboundEvent } from './core/agent/dshInboundEvent.js';
import {
  isMixedNavigationRequest,
  navigationRequestKind,
  navigationResponse,
} from './core/agent/navigation.js';

const log = createLogger(config.app.logLevel);

export function deliverableResponse(answer) {
  if (!answer?.response || typeof answer.response !== 'object') return answer;
  return {
    ...answer.response,
    runId: answer.response.runId || answer.meta?.runId || null,
    requestId: answer.response.requestId || answer.meta?.requestKey || null,
  };
}

async function recordDshInboundEvent({
  userid,
  chattype = 'single',
  chatid = '',
  messageId = null,
  requestKey,
  text,
  response,
  kind,
  attachment = null,
}) {
  return recordSharedDshInboundEvent({
    userid,
    chattype,
    chatid,
    messageId,
    requestKey,
    text,
    response,
    kind,
    attachment,
    source: 'wecom',
    onError: (err) => log.warn('DSH 入站事件记录失败', err),
  });
}

/**
 * Validate the platform fields that are mandatory for a sendable template card.
 * Invalid cards are downgraded to the normal stream text before the SDK call.
 */
export function isSendableWecomCard(card) {
  if (!card || typeof card !== 'object') return false;
  if (!['text_notice', 'button_interaction'].includes(String(card.card_type))) return false;
  if (!card.main_title || typeof card.main_title.title !== 'string' || !card.main_title.title.trim()) return false;
  const actionUrl = card.card_action?.url;
  if (card.card_action?.type !== 1 || typeof actionUrl !== 'string') return false;
  try {
    const parsed = new URL(actionUrl);
    if (!isAllowedWorkbenchLink(parsed.href)) return false;
  } catch {
    return false;
  }
  if (card.card_type === 'button_interaction') {
    if (!String(card.task_id || '').trim()) return false;
    if (!Array.isArray(card.button_list) || card.button_list.length === 0) return false;
    if (card.button_list.some((button) => !String(button?.key || '').trim() || !String(button?.text || '').trim())) {
      return false;
    }
  }
  return true;
}

/** 企微消息时间统一为毫秒；兼容 create_time 与旧 createtime（均为秒）。 */
export function messageTimestampMs(body = {}) {
  const value = body?.create_time ?? body?.createtime;
  if (value == null || value === '') return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? seconds * 1000 : undefined;
}

async function markPlanPresentationDelivered(plan) {
  const runId = String(plan?._draftPresentationRunId || '').trim();
  if (!runId) return;
  try {
    const { markPresentedForRun } = await import('./core/agent/dshIntakeTools.js');
    const marked = markPresentedForRun({ runId });
    if (!marked.ok) {
      log.warn(`草稿展示快照未生效：${marked.code || 'UNKNOWN'}`);
    }
  } catch (err) {
    log.warn('草稿展示快照登记失败', err);
  }
}

/**
 * sendPlan：把渲染计划 { text, card? } 真正发送到企微。
 * 修复「bot.js 丢 card」根因（§一 根因 1）：原来只发 text、丢弃 card。
 *
 * 发送策略（保留纯文本兜底）：
 *   · 已开流且 client 支持流+卡片收尾（replyStreamWithCard）→ 优先用它一次成卡片；
 *   · 未开流时才使用独立的 replyTemplateCard；
 *   · 无 card → 仅发文本流（原行为）。
 *
 * 独立导出以便单测注入 mock client，断言「确实调用了 replyTemplateCard / replyStreamWithCard」。
 *
 * @param {object} client 企微 client
 * @param {object} frame  消息帧
 * @param {{text:string, card?:object}} response 渲染结果
 * @param {string} [streamId] 流式 id（可空）
 * @returns {Promise<{mode:string, cardSent:boolean}>}
 */
export async function sendPlan(client, frame, response, streamId) {
  const plan = response && typeof response === 'object' ? response : { text: String(response ?? '') };
  let text = typeof plan.text === 'string' ? plan.text : '';
  const claimedCard = plan.card && typeof plan.card === 'object' ? plan.card : null;
  const card = isSendableWecomCard(claimedCard) ? claimedCard : null;
  if (claimedCard && !card) {
    log.warn('模板卡片缺少合法 card_action/task_id，已降级为真实文本回复');
  }

  // C17 文件导出：意图只生成 artifact 并带回 _deliverArtifact；在此真调 deliverArtifact 原生发送。
  // 接线方式：意图层不拿 client（onText 签名无 client），SDK 真发送集中在 bot 侧（最干净）。
  // F08：先投递、再据投递结果决定卡片/文本文案——投递成功才显示「已发送」；
  //      失败/未知 → 「已生成，发送失败可重试（文件中心可取）」；无发送器（网页）保持「待发送」。
  const deliverSpec = plan._deliverArtifact || plan.deliverArtifact || null;
  let deliverOutcome = null; // null=无发送计划 | 'SENT' | 'FAILED'
  if (deliverSpec && deliverSpec.artifactId) {
    try {
      const { deliverArtifact } = await import('./core/export/deliver.js');
      const chatid = frame?.body?.chatid || frame?.body?.chat_id || '';
      const dres = await deliverArtifact(client, frame, {
        artifactId: deliverSpec.artifactId,
        path: deliverSpec.path,
        filename: deliverSpec.filename,
        size: deliverSpec.size,
      }, { chatid });
      if (dres && dres.ok) { deliverOutcome = 'SENT'; log.info(`原生文件已发送 ${deliverSpec.filename}（mediaId=${dres.mediaId}）`); }
      else { deliverOutcome = 'FAILED'; log.warn(`原生文件发送未成功：${dres && dres.status}/${dres && dres.error || ''}`); }
    } catch (err) {
      deliverOutcome = 'FAILED';
      log.warn('原生文件发送失败（结果卡仍会回执，不伪装已发）', err);
    }
  }
  // 依据投递结果改写文案：成功→已发送；失败→可重试提示（绝不显示已发送）
  if (deliverSpec && deliverSpec.artifactId) {
    const fname = deliverSpec.filename || '文件';
    const sentTitle = truncateWecomCardText(`已发送：${fname}`, WECOM_CARD_LIMITS.title);
    const failTitle = '已生成，发送失败可重试';
    const failDesc = truncateWecomCardText(
      `文件「${fname}」已生成，但发送失败；可在文件中心下载，稍后点「重新发送」重试。`,
      WECOM_CARD_LIMITS.mainDesc,
    );
    if (deliverOutcome === 'SENT') {
      if (card && card.main_title && typeof card.main_title.title === 'string') card.main_title.title = sentTitle;
      if (card && typeof card.main_title?.desc === 'string') {
        card.main_title.desc = truncateWecomCardText(
          '已通过机器人原生发送（企微文件消息）。',
          WECOM_CARD_LIMITS.mainDesc,
        );
      }
      if (/（待发送）/.test(text)) text = text.replace(/（待发送）/g, '（已发送）');
    } else if (deliverOutcome === 'FAILED') {
      if (card && card.main_title) { card.main_title.title = failTitle; card.main_title.desc = failDesc; }
      // 无卡片时用文本兜底，保证不假装已发送
      if (!card) text = `${failTitle}：${failDesc}`;
    }
  }

  // 文本入口会先用 stream_with_template_card 建立消息，最终也必须用同一消息类型收尾。
  // 中途改回 stream 或另发 replyTemplateCard 都可能触发“只能回复一次”。
  if (streamId && typeof client.replyStreamWithCard === 'function') {
    try {
      const options = card ? { templateCard: card } : undefined;
      // 正文始终展示业务真实答复。卡片只是增强操作，不能把「请补业务类型」
      // 这类关键说明替换成「结果已生成」。
      await client.replyStreamWithCard(frame, streamId, text, true, options);
      if (card) await markPlanPresentationDelivered(plan);
      return { mode: card ? 'stream+card' : 'stream', cardSent: !!card };
    } catch (err) {
      log.warn(card ? 'replyStreamWithCard 失败，尝试同消息纯文本降级' : 'replyStreamWithCard 文本收尾失败，尝试 replyStream', err);
      if (card) {
        try {
          await client.replyStreamWithCard(frame, streamId, text, true);
          return { mode: 'text-fallback', cardSent: false };
        } catch (fallbackErr) {
          log.warn('同类型文本收尾失败，尝试 replyStream', fallbackErr);
        }
      }
    }
  }

  if (card && !streamId && typeof client.replyTemplateCard === 'function') {
    try {
      await client.replyTemplateCard(frame, card);
      await markPlanPresentationDelivered(plan);
      return { mode: 'template_card', cardSent: true };
    } catch (err) {
      log.warn('replyTemplateCard 失败，降级为纯文本', err);
    }
  }

  // 纯文本兜底。已开流时继续更新同一个 stream。
  if (typeof client.replyStream === 'function') {
    await client.replyStream(frame, streamId, text, true);
  }
  return { mode: card ? 'text-fallback' : 'text', cardSent: false };
}

export function createBot({ onText, onEnterChat, onFile } = {}) {
  assertReady();

  const client = new WSClient({
    botId: config.wecom.botId,
    secret: config.wecom.secret,
    maxReconnectAttempts: -1, // 生产环境无限重连
    heartbeatInterval: 30000,
    logger: log,
  });

  client.on('connected', () => log.info('WebSocket 已连接，等待认证…'));

  client.on('authenticated', () =>
    log.info('✅ 认证成功，机器人已上线'),
  );

  client.on('disconnected', (reason) =>
    log.warn(`连接断开：${reason}，将自动重连`),
  );

  client.on('reconnecting', (n) => log.warn(`第 ${n} 次重连…`));

  client.on('error', (err) => log.error('WebSocket 错误', err));

  // 有新连接建立，服务端会把旧连接踢掉
  client.on('event.disconnected_event', () => {
    log.warn('⚠️ 本连接被新连接顶替（同一个 Bot ID 在别处登录了）');
  });

  // 用户当天首次进入会话 → 欢迎语（5 秒内必须发）
  client.on('event.enter_chat', async (frame) => {
    const userid = frame.body?.from?.userid ?? '';
    log.info(`进入会话：${userid}`);
    if (onEnterChat) {
      try {
        await onEnterChat({ client, frame, userid });
      } catch (err) {
        log.error('欢迎语处理失败', err);
      }
      return;
    }
    try {
      const card = workbenchEntryCard(userid, { chattype: 'single' });
      await client.replyWelcome(frame, {
        ...(card ? { msgtype: 'template_card', template_card: card } : {
          msgtype: 'text', text: { content: '你好，我是小新。可以问我商机、项目、客户的情况。发送“控制台”打开工作台。' },
        }),
      });
    } catch (err) {
      log.error('欢迎语发送失败', err);
    }
  });

  client.on('event.template_card_event', async frame => {
    try {
      const { dispatchCardCallback } = await import('./core/botOutput/callbackDispatcher.js');
      await dispatchCardCallback(client, frame);
    } catch (error) {
      log.error('卡片回调分发失败', error);
    }
  });

  // 文本消息
  client.on('message.text', async (frame) => {
    const body = frame.body ?? {};
    const userid = body.from?.userid ?? '';
    const content = body.text?.content ?? '';
    const chattype = body.chattype ?? 'single';
    const chatid = body.chatid || body.chat_id || '';
    const msgid = body.msgid;
    const msgTime = messageTimestampMs(body);
    log.info(`收到 <${userid}> [${chattype}]：${content}`);

    const streamId = `stream_${body.msgid ?? Date.now()}`;

    // Explicit navigation is deterministic and should arrive as one native
    // template card. Opening a stream first and attaching the card at finish
    // works in the SDK, but WeCom clients have rendered it inconsistently.
    const navigationRequest = navigationRequestKind(content);
    // Pure navigation is deterministic and must stay on the native template-card
    // path even when the actor is a DSH pilot. Otherwise an admin typing
    // “控制台” gets a plain streamed link instead of the clickable entry card.
    const navigationOwnedByDsh = Boolean(navigationRequest)
      && isMixedNavigationRequest(content);
    const useLegacyNavigationFastPath = Boolean(navigationRequest) && !navigationOwnedByDsh;
    if (useLegacyNavigationFastPath) {
      const account = checkAccountUsable(userid);
      if (!account.ok) {
        try {
          await client.replyStream(frame, streamId, account.message, true);
        } catch (err) {
          log.error('导航鉴权提示发送失败', err);
        }
        return;
      }
      const navigation = navigationResponse({
        userid,
        user: resolveUser(userid),
        chattype,
        request: navigationRequest,
      });
      try {
        const plan = await render(navigation, { channel: 'wecom' });
        await sendPlan(client, frame, plan);
        log.info(`已回复导航入口 <${userid}>`);
      } catch (err) {
        log.error('导航卡片发送失败', err);
        try {
          await client.replyStream(
            frame,
            streamId,
            '页面入口发送失败，请稍后重新发送“打开项目编号”或“控制台”。',
            true,
          );
        } catch (fallbackErr) {
          log.error('导航失败提示发送失败', fallbackErr);
        }
      }
      return;
    }

    // 入口卡不带业务数据，在群里也安全；权限由打开后的本人会话判断。
    if (isWorkbenchCommand(content) && !navigationOwnedByDsh) {
      const card = workbenchEntryCard(userid, { chattype });
      try {
        if (card) await client.replyTemplateCard(frame, card);
        else await client.replyStream(frame, streamId, '控制台入口尚未配置，请管理员设置 WORKBENCH_PUBLIC_URL。', true);
      } catch (err) { log.error('控制台入口卡发送失败', err); }
      return;
    }

    try {
      // 若当前 SDK 支持流+卡片，首次回复就使用同一消息类型。这样最终卡片是在
      // 同一 stream 上收尾，不会与已经占用的文本回复冲突。
      if (typeof client.replyStreamWithCard === 'function') {
        await client.replyStreamWithCard(frame, streamId, '正在处理…', false);
      } else {
        await client.replyStream(frame, streamId, '正在处理…', false);
      }
    } catch (err) {
      log.warn('中间帧发送失败（可忽略）', err);
    }

    let answer;
    try {
      answer = onText
        ? await onText({ userid, content, chattype, chatid, msgid, msgTime, frame })
        : '小新还在建设中，业务查询功能即将上线。';
    } catch (err) {
      log.error('业务处理失败', err);
      answer = '处理没有完成，请稍后重试；如果重复失败，请联系管理员。';
    }

    try {
      // 统一输出：onText 可能返回字符串或结构化 BotResponse；
      // 非字符串按企微渠道渲染为发送计划 { text, card? }；并把结构化结果上的 _deliverArtifact（C17 原生文件发送）透传给 sendPlan。
      let plan;
      if (typeof answer === 'string') plan = { text: answer };
      else {
        const response = deliverableResponse(answer);
        plan = await render(response, { channel: 'wecom' });
        if (response && response._deliverArtifact) plan._deliverArtifact = response._deliverArtifact;
        if (response?.runId) plan._draftPresentationRunId = String(response.runId);
      }
      await sendPlan(client, frame, plan, streamId);
      log.info(`已回复 <${userid}>`);
    } catch (err) {
      log.error('回复失败', err);
    }
  });

  // 文件消息（Excel 导入走这里）
  client.on('message.file', async (frame) => {
    const body = frame.body ?? {};
    const userid = body.from?.userid ?? '';
    const file = body.file ?? {};
    const originalName = file.filename || file.name || '未命名文件';
    const declaredSize = Number.isFinite(Number(file.size ?? file.fileSize))
      ? Number(file.size ?? file.fileSize)
      : null;
    const attachmentId = file.media_id || file.mediaId || file.file_id || null;
    const messageTime = messageTimestampMs(body);
    const streamId = `stream_${body.msgid ?? Date.now()}`;
    log.info(`收到 <${userid}> 的文件：${originalName}`);

    // 统一回复（文本流式），失败仅记录不抛出
    const reply = async (text, finish = true) => {
      try { await client.replyStream(frame, streamId, text, finish); }
      catch (err) { log.error('回复失败', err); }
    };
    const replyStructured = async (answer, finish = true) => {
      try {
        if (typeof answer === 'string') return await reply(answer, finish);
        const response = deliverableResponse(answer);
        const plan = await render(response, { channel: 'wecom' });
        await sendPlan(client, frame, plan, streamId);
      } catch (err) {
        log.error('文件结构化回复失败', err);
        await reply('文件已处理，但结果展示失败，请稍后在网页端查看。', finish);
      }
    };

    // ① 下载前：账号有效性/入口鉴权（未登记/pending/未验证 → 直接回复，不下载不解析）
    const acct = checkAccountUsable(userid);
    if (!acct.ok) {
      log.warn(`文件被拒（账号无效）：${userid}`);
      return reply(acct.message);
    }

    // ② 下载前：文件名规范化 + 声明类型/大小上限预检（不触碰 file.url / aeskey，密钥不入日志）
    const pre = precheckFile({ originalName, declaredSize });
    if (!pre.ok) {
      log.warn(`文件被拒（预检 ${pre.code}）：${pre.filename}`);
      await recordDshInboundEvent({
        userid,
        chattype: body.chattype ?? 'single',
        chatid: body.chatid || body.chat_id || '',
        messageId: body.msgid || null,
        requestKey: body.msgid ? `wecom-file:${body.msgid}` : `wecom-file:${Date.now()}`,
        text: `[附件] ${pre.filename}`,
        response: pre.message,
        kind: 'attachment',
        attachment: {
          type: 'file',
          filename: pre.filename,
          attachmentId,
          declaredSize,
          supportStatus: 'REJECTED',
          reasonCode: pre.code,
        },
      });
      return reply(pre.message);
    }
    const filename = pre.filename;

    if (!onFile) {
      await recordDshInboundEvent({
        userid,
        chattype: body.chattype ?? 'single',
        chatid: body.chatid || body.chat_id || '',
        messageId: body.msgid || null,
        requestKey: body.msgid ? `wecom-file:${body.msgid}` : `wecom-file:${Date.now()}`,
        text: `[附件] ${filename}`,
        response: '收到文件，但暂时不支持处理。',
        kind: 'attachment',
        attachment: {
          type: 'file',
          filename,
          attachmentId,
          declaredSize,
          supportStatus: 'UNSUPPORTED',
        },
      });
      return reply('收到文件，但暂时不支持处理。');
    }

    try { await client.replyStream(frame, streamId, '正在读取文件…', false); } catch {}

    let answer;
    let actualSize = null;
    let supportStatus = 'FAILED';
    let reasonCode = null;
    try {
      // ③ 下载并解密（SDK 内置）。实际大小再校验一次（下载后才知真实大小）。
      const { buffer } = await client.downloadFile(file.url, file.aeskey);
      actualSize = buffer?.length ?? null;
      const after = precheckFile({ originalName: filename, actualSize: buffer?.length });
      if (!after.ok) {
        supportStatus = 'REJECTED';
        reasonCode = after.code;
        await recordDshInboundEvent({
          userid,
          chattype: body.chattype ?? 'single',
          chatid: body.chatid || body.chat_id || '',
          messageId: body.msgid || null,
          requestKey: body.msgid ? `wecom-file:${body.msgid}` : `wecom-file:${Date.now()}`,
          text: `[附件] ${filename}`,
          response: after.message,
          kind: 'attachment',
          attachment: {
            type: 'file',
            filename,
            attachmentId,
            declaredSize,
            actualSize,
            supportStatus,
            reasonCode,
          },
        });
        return reply(after.message);
      }
      // ④ 规范化上下文对象：{requestId,userid,chatType,messageId,receivedAt,attachmentId?,originalName,declaredSize}
      const ctx = {
        requestId: body.msgid ? `file:${body.msgid}` : `file:${Date.now()}`,
        userid,
        chatType: body.chattype ?? 'single',
        messageId: body.msgid ?? null,
        receivedAt: messageTime ?? Date.now(),
        attachmentId,
        originalName: filename,
        declaredSize: declaredSize ?? actualSize,
      };
      answer = await onFile({
        ...ctx, filename, buffer, frame,
        chatid: body.chatid || body.chat_id || '',
        messageId: body.msgid ?? null,
      });
      supportStatus = 'COMPAT_PIPELINE';
    } catch (err) {
      log.error('文件处理失败', err);
      answer = '文件处理失败，请检查文件格式或稍后重试。';
      reasonCode = 'FILE_PROCESS_FAILED';
    }

    await recordDshInboundEvent({
      userid,
      chattype: body.chattype ?? 'single',
      chatid: body.chatid || body.chat_id || '',
      messageId: body.msgid || null,
      requestKey: body.msgid ? `wecom-file:${body.msgid}` : `wecom-file:${Date.now()}`,
      text: `[附件] ${filename}`,
      response: answer,
      kind: 'attachment',
      attachment: {
        type: 'file',
        filename,
        attachmentId,
        declaredSize,
        actualSize,
        supportStatus,
        reasonCode,
      },
    });

    await replyStructured(answer, true);
    log.info(`已回复 <${userid}>`);
  });

  // 其他消息类型：图片/语音/视频/混合必须有明确中文回应（不假装已识别/完成）
  for (const type of ['image', 'voice', 'video', 'mixed']) {
    client.on(`message.${type}`, async (frame) => {
      const body = frame.body ?? {};
      const userid = body.from?.userid ?? '';
      const streamId = `stream_${body.msgid ?? Date.now()}`;
      log.info(`收到 <${userid}> 的 ${type} 消息`);
      const response = unsupportedReply(type);
      await recordDshInboundEvent({
        userid,
        chattype: body.chattype ?? 'single',
        chatid: body.chatid || body.chat_id || '',
        messageId: body.msgid || null,
        requestKey: body.msgid ? `wecom-${type}:${body.msgid}` : `wecom-${type}:${Date.now()}`,
        text: `[${type}]`,
        response,
        kind: 'attachment',
        attachment: {
          type,
          supportStatus: 'UNSUPPORTED',
        },
      });
      try {
        await client.replyStream(frame, streamId, response, true);
      } catch (err) {
        log.error(`${type} 消息回复失败`, err);
      }
    });
  }

  // 未知消息类型（兜底）：任何未显式处理的 message.* 都回固定话术，不静默
  client.on('message', async (frame) => {
    const userid = frame.body?.from?.userid ?? '';
    const msgtype = frame.body?.msgtype || '未知';
    // 已被上面具体类型处理器接管的类型不重复回复
    if (['text', 'file', 'image', 'voice', 'video', 'mixed'].includes(String(msgtype))) return;
    log.info(`收到 <${userid}> 的未知消息类型：${msgtype}`);
    const streamId = `stream_${frame.body?.msgid ?? Date.now()}`;
    try {
      await client.replyStream(frame, streamId, unsupportedReply(msgtype), true);
    } catch (err) {
      log.error('未知消息回复失败', err);
    }
  });

  return client;
}
