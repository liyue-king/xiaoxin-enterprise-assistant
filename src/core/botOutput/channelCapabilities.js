/**
 * 输出渠道能力表（任务书 §2、§9、§10）。
 *
 * 声明每个渠道能承载什么（文字/卡片/媒体/文件），以及群聊 vs 私聊的差异。
 * 字段可配（env 覆盖可选，本任务不强制）；默认值为产品设计声明，不代表已实测的企微平台限额。
 * 真实限额/联调结果需另记录能力对齐矩阵，本表只做结构声明。
 */

/** 通用能力骨架。 */
function baseCaps() {
  return {
    text: false,
    card: false,
    media: false, // 原生媒体（图片/语音等），需 uploadMedia 后发送
    file: false, // 原生文件消息
    button: false, // 可交互按钮/卡片
    markdown: false, // 支持 markdown 富文本
    maxTitleLen: 60,
    maxSummaryLen: 400,
    maxTextLines: 6,
    maxListItems: 3,
  };
}

/**
 * 渠道能力表。
 * - wecom：智能机器人（WebSocket）。文字 + 卡片（template_card）+ 媒体（上传后）+ 文件。
 * - web：工作台网页，能力最全。
 * - text：纯文本降级（如日志、非企微出口）。
 * group / private 分别标注（同渠道群聊主动投递能力可能受限）。
 */
export const CHANNEL_CAPABILITIES = Object.freeze({
  wecom: Object.freeze({
    ...baseCaps(),
    text: true,
    card: true,
    media: true,
    file: true,
    button: true,
    markdown: true,
    maxTextLines: 6,
    scenarios: Object.freeze({
      private: Object.freeze({ text: true, card: true, media: true, file: true, activeSend: true }),
      group: Object.freeze({ text: true, card: true, media: true, file: true, activeSend: false }),
    }),
    notes: '群聊以被动回复为主；主动投递能力需按实际租户/会话实测。',
  }),
  web: Object.freeze({
    ...baseCaps(),
    text: true,
    card: true,
    media: true,
    file: true,
    button: true,
    markdown: true,
    maxTitleLen: 100,
    maxSummaryLen: 2000,
    maxTextLines: 40,
    maxListItems: 50,
    scenarios: Object.freeze({
      private: Object.freeze({ text: true, card: true, media: true, file: true, activeSend: true }),
      group: Object.freeze({ text: true, card: true, media: true, file: true, activeSend: true }),
    }),
    notes: '网页能力最全，长列表/复杂表单/文件中心均在此承接。',
  }),
  text: Object.freeze({
    ...baseCaps(),
    text: true,
    markdown: false,
    maxTitleLen: 60,
    maxSummaryLen: 400,
    maxTextLines: 6,
    maxListItems: 3,
    scenarios: Object.freeze({
      private: Object.freeze({ text: true, card: false, media: false, file: false, activeSend: false }),
      group: Object.freeze({ text: true, card: false, media: false, file: false, activeSend: false }),
    }),
    notes: '纯文本降级通道。',
  }),
});

/**
 * 查询某渠道在给定受众场景下的能力。
 * @param {'wecom'|'web'|'text'} channel
 * @param {'private'|'group'} [audience='private']
 * @returns {object & {scenario:object}}
 */
export function getCapabilities(channel = 'text', audience = 'private') {
  const cap = CHANNEL_CAPABILITIES[channel] || CHANNEL_CAPABILITIES.text;
  const scenario = (cap.scenarios && cap.scenarios[audience]) || (cap.scenarios && cap.scenarios.private) || {};
  return { ...cap, scenario };
}

/** 渠道是否支持某能力（综合场景）。 */
export function canChannel(channel, ability, audience = 'private') {
  const cap = getCapabilities(channel, audience);
  return Boolean(cap[ability] && cap.scenario[ability] !== false);
}

export const SUPPORTED_CHANNELS = Object.freeze(Object.keys(CHANNEL_CAPABILITIES));
