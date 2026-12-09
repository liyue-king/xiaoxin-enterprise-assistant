/**
 * 统一输出协议入口（src/core/botOutput/ · 任务书 §4/§10）。
 */
export {
  KINDS, STATUSES, LIMITS,
  makeResponse, isBotResponse, sanitizeText, escapeChars, sanitizeId,
} from './responseContract.js';

export {
  render, renderText, renderWecom, legacyTextAdapter,
  MAX_BODY_LINES, MAX_LIST_ITEMS,
} from './renderer.js';

export {
  ACTIONS, ACTION_LABELS, actionToken, resolveAction, isKnownAction, makeAction,
} from './actionRegistry.js';

export {
  EVENT_TEMPLATES, UNKNOWN_EVENT_FALLBACK, renderEventText, hasEventTemplate, listEventNames,
} from './templateRegistry.js';

export {
  CHANNEL_CAPABILITIES, SUPPORTED_CHANNELS, getCapabilities, canChannel,
} from './channelCapabilities.js';
