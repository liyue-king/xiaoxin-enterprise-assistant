export const DEFAULT_MAX_BOT_MESSAGE_CHARS = 8000;
const MIN_BOT_MESSAGE_CHARS = 1000;
const MAX_CONFIGURED_MESSAGE_CHARS = 50000;

export function maxBotMessageChars() {
  const configured = Number(process.env.MAX_BOT_MESSAGE_CHARS);
  if (!Number.isFinite(configured)) return DEFAULT_MAX_BOT_MESSAGE_CHARS;
  return Math.min(
    MAX_CONFIGURED_MESSAGE_CHARS,
    Math.max(MIN_BOT_MESSAGE_CHARS, Math.floor(configured)),
  );
}

export function checkBotMessageLength(text) {
  const length = String(text || '').length;
  const limit = maxBotMessageChars();
  return { ok: length <= limit, length, limit };
}

export function messageTooLongText({ length, limit }) {
  return `⚠️ 消息过长，暂未处理\n当前 ${length} 字，单条上限 ${limit} 字。请按客户、联系人、商机或项目编号拆成几条后重新发送；本次没有写入任何数据。`;
}
