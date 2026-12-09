/**
 * 小新 · 非文本消息固定话术（任务书 §1/§3-7）
 *
 * 目的：图片/语音/视频/混合/未知消息类型必须有明确中文回应，且**不假装已识别/已完成**。
 * 话术集中在此，bot.js 调用。返回纯字符串，可单测。
 */

const REPLIES = {
  image: '已收到图片，目前此入口尚未启用图片识别，请补充文字说明或在网页附件中上传。',
  voice: '已收到语音，目前此入口尚未启用语音转写，请把内容用文字发给我，或在网页中上传。',
  video: '已收到视频，目前此入口尚未启用视频处理，请补充文字说明或在网页附件中上传。',
  mixed: '已收到图文混合消息，目前此入口尚未启用富媒体解析，请把需求用文字说明发给我。',
  file_unsupported: '已收到该类型文件，此入口暂不支持解析，请改用文字说明或标准 Excel 文件。',
};

/** 未知消息类型的固定话术（type 仅用于告知用户类别，不做任何“识别”承诺）。 */
export function unknownMessageReply(type) {
  const t = String(type || '').trim();
  const label = t ? `「${t}」` : '';
  return `暂不支持该消息类型${label}，请改用文字描述你的需求，或发送 Excel 文件。`;
}

/** 按消息类型取固定话术（image/voice/video/mixed），未知返回 unknownMessageReply。 */
export function unsupportedReply(type) {
  const t = String(type || '').toLowerCase();
  if (REPLIES[t]) return REPLIES[t];
  return unknownMessageReply(type);
}

export const UNSUPPORTED_REPLIES = Object.freeze({ ...REPLIES });

export default unsupportedReply;
