/**
 * 统一输出协议 · BotResponse 契约（任务书 §4）
 *
 * 设计要点：
 *  - 机器人「结构化先于渲染」：业务层返回 BotResponse，由 renderer 按渠道渲染。
 *  - 所有面向用户的标题/摘要/字段/动作文案都要做：敏感过滤、字符转义、长度检查。
 *  - 禁止向用户泄露：[object Object]、原始 JSON、内部字段名（snake_case/英文 key）、堆栈。
 *  - 旧文本处理器可通过 legacyTextAdapter 过渡包装，不破坏现有行为。
 *
 * 本文件只定义契约与清洗工具，不做任何 IO / 不落库 / 不部署。
 */

/** kind 枚举（§4）。 */
export const KINDS = [
  'text', 'answer', 'list', 'detail', 'clarification', 'confirmation',
  'approval', 'handoff', 'reminder', 'job', 'file', 'result', 'error',
];
const KIND_SET = new Set(KINDS);

/**
 * 业务状态集合。状态必须来自业务层真实结果，不能由语言模型生成「已成功」。
 * ok / awaiting_confirmation / awaiting_input / awaiting_receipt / awaiting_approval /
 * processing / queued / updated / completed / retryable_error / conflict / cancelled /
 * partial / unknown / failed / denied
 */
export const STATUSES = new Set([
  'ok', 'awaiting_confirmation', 'awaiting_input', 'awaiting_receipt', 'awaiting_approval',
  'processing', 'queued', 'updated', 'completed', 'retryable_error', 'conflict', 'cancelled',
  'partial', 'unknown', 'failed', 'denied',
  // 商机接入三段卡：①发起后待补全（collecting）——来自业务层真实草稿状态
  'collecting',
]);

/** 受众类型。 */
const AUDIENCE_TYPES = new Set(['private', 'group', 'team', 'public']);

// ============================================================
// 长度上限（协议层产品设计值，不是企微平台限额；平台限额另在 channelCapabilities 声明）
// ============================================================
export const LIMITS = {
  title: 60,
  summary: 400,
  body: 12000,
  fieldLabel: 20,
  fieldValue: 200,
  actionLabel: 24,
  routePage: 40,
  id: 200,
};

// ============================================================
// 敏感/危险内容检测
// ============================================================
// 会泄露实现细节的字符串形态：[object Object]、原始 JSON、堆栈、SQL 错误、内部字段名。
const STACK_RE = /(?:\b(?:Error|TypeError|ReferenceError|SyntaxError|RangeError|at\s+\S+\s+\(|\s+at\s+\S+:\d+:\d+)|stack\s+at|Traceback \()/i;
const RAW_JSON_RE = /^\s*[{[]\s*"[^"]*"\s*:/;
const OBJECT_OBJECT_RE = /\[object\s+[A-Za-z]+\]/;
const INTERNAL_FIELD_RE = /\b[a-z][a-z0-9]*_[a-z0-9_]+\b/; // snake_case 内部字段名
const SQL_RE = /\b(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|sqlite_|SQLITE_|ERR_SQLITE)\b/i;

/**
 * 字符转义：去除控制字符/不可见字符，压缩空白，避免把渲染指令/换行注入搞乱行数计数。
 * 注意：不转义中文与常规标点；主要消除 \x00-\x1f（除换行 \n 需要被外层处理时统一改为空格）。
 * @param {string} s
 * @returns {string}
 */
export function escapeChars(s, { multiline = false } = {}) {
  const normalized = String(s == null ? '' : s)
    .replace(/\r\n?/g, '\n')
    // 去掉 C0/C1 控制字符；正文保留换行，标题/字段仍压成单行
    .replace(multiline ? /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g : /[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/[ \t\u00a0]+/g, ' ');
  if (!multiline) return normalized.trim();
  return normalized
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * sanitizeText：对任意输入做「安全显示文本」清洗。
 *  - 非字符串对象先尽量取可读文本（避免 [object Object]）；
 *  - 命中堆栈/原始 JSON/内部字段名/SQL 错误的，整段拒绝（返回 fallback 或占位），
 *    因为局部擦除仍可能泄露片段，宁可不下发可疑内容。
 * @param {*} value
 * @param {object} [opts]
 * @param {string} [opts.fallback] 被拒后返回的安全占位
 * @param {number} [opts.maxLen] 截断长度
 * @returns {string}
 */
export function sanitizeText(value, {
  fallback = '（内容含内部信息，已隐藏）',
  maxLen = LIMITS.summary,
  multiline = false,
} = {}) {
  let s;
  if (value == null) return '';
  if (typeof value === 'string') s = value;
  else if (typeof value === 'number' || typeof value === 'boolean') s = String(value);
  else if (typeof value === 'object') {
    // 先尝试取常见可读字段，避免把整个对象转成 [object Object]
    const pick = value.title ?? value.text ?? value.message ?? value.label ?? value.name;
    if (typeof pick === 'string' || typeof pick === 'number') s = String(pick);
    // 无可读字段且是普通对象 → 拒绝，避免 [object Object]/原始 JSON
    else if (OBJECT_OBJECT_RE.test(String(value))) return fallback;
    else return fallback;
  } else {
    s = String(value);
  }

  s = escapeChars(s, { multiline });
  if (!s) return '';

  // 敏感/内部信息整段拒绝
  if (OBJECT_OBJECT_RE.test(s) || STACK_RE.test(s) || RAW_JSON_RE.test(s) || SQL_RE.test(s)) {
    return fallback;
  }
  // 出现明显内部字段名（且长度不长，避免把正常含下划线文本误杀过多）：拒绝
  if (INTERNAL_FIELD_RE.test(s) && s.length <= 200) {
    return fallback;
  }

  if (s.length > maxLen) s = s.slice(0, Math.max(0, maxLen - 1)) + '…';
  return s;
}

// ============================================================
// 字段 / 动作 规范化
// ============================================================
/**
 * sanitizeId：系统标识（type/id/token/page 等）专用清洗。
 * 这些字段是业务枚举/不透明 ID，可能含合法下划线（如 opportunity_draft、stage_handoff_active），
 * 因此不做「内部字段名」语义拒绝，只做字符转义 + 长度截断 + 拒绝明显的对象串/JSON/堆栈。
 */
export function sanitizeId(value, { maxLen = LIMITS.id, fallback = '' } = {}) {
  if (value == null) return '';
  const s = escapeChars(String(value));
  if (!s) return '';
  if (OBJECT_OBJECT_RE.test(s) || STACK_RE.test(s) || RAW_JSON_RE.test(s)) return fallback;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function normalizeField(f, warn) {
  if (!f || typeof f !== 'object') return null;
  const label = sanitizeText(f.label ?? f.name, { maxLen: LIMITS.fieldLabel });
  if (!label) { warn('field 缺少有效 label，已丢弃'); return null; }
  const before = f.before == null || f.before === '' ? null : sanitizeText(f.before, { maxLen: LIMITS.fieldValue });
  const afterValue = f.after ?? f.value;
  const after = afterValue == null || afterValue === '' ? null : sanitizeText(afterValue, { maxLen: LIMITS.fieldValue });
  const field = { label };
  if (before != null) field.before = before;
  if (after != null) field.after = after;
  return field;
}

function normalizeAction(a, warn) {
  if (!a || typeof a !== 'object') return null;
  const type = sanitizeId(a.type, { maxLen: 60 });
  if (!type) { warn('action 缺少 type，已丢弃'); return null; }
  const action = { type };
  if (a.label != null) action.label = sanitizeText(a.label, { maxLen: LIMITS.actionLabel });
  // 仅允许 token / 对象引用等无敏感信息字段；业务敏感字段不进按钮
  for (const k of [
    'token',
    'draftId',
    'handoffId',
    'objectType',
    'objectId',
    'page',
    'runId',
    'requestId',
  ]) {
    if (a[k] == null) continue;
    // token 由持久动作记录异步生成，可能为 Promise：原样透传，由渲染层 await 解出字符串
    if (k === 'token' && a[k] && typeof a[k].then === 'function') { action[k] = a[k]; continue; }
    if (k === 'token' && typeof a[k] === 'string') { action[k] = a[k].slice(0, LIMITS.id); continue; }
    action[k] = sanitizeId(a[k], { maxLen: LIMITS.id });
  }
  if (
    a.expectedRevision != null
    && Number.isInteger(Number(a.expectedRevision))
    && Number(a.expectedRevision) >= 0
  ) {
    action.expectedRevision = Number(a.expectedRevision);
  }
  return action;
}

function normalizeObjectRef(ref, warn) {
  if (!ref || typeof ref !== 'object') return null;
  const type = sanitizeId(ref.type, { maxLen: 40 });
  if (!type) { warn('objectRef 缺少 type，已丢弃'); return null; }
  const out = { type };
  if (ref.id != null) out.id = sanitizeId(ref.id, { maxLen: LIMITS.id });
  if (ref.revision != null && Number.isFinite(Number(ref.revision))) out.revision = Number(ref.revision);
  return out;
}

function normalizeDetailRoute(route, warn) {
  if (!route || typeof route !== 'object') return null;
  const page = sanitizeId(route.page, { maxLen: LIMITS.routePage });
  if (!page) { warn('detailRoute 缺少 page，已丢弃'); return null; }
  const out = { page };
  if (route.id != null) out.id = sanitizeId(route.id, { maxLen: LIMITS.id });
  if (route.tab != null) out.tab = sanitizeId(route.tab, { maxLen: 40 });
  if (route.filter != null) out.filter = sanitizeId(route.filter, { maxLen: 80 });
  return out;
}

function isAllowedInternalHttpUrl(parsed) {
  if (parsed.protocol !== 'http:' || parsed.username || parsed.password) return false;
  const configured = process.env.WORKBENCH_PUBLIC_URL;
  if (!configured) return false;
  try {
    const base = new URL(configured);
    return base.protocol === 'http:'
      && !base.username
      && !base.password
      && parsed.origin === base.origin;
  } catch {
    return false;
  }
}

function normalizeLink(link, warn) {
  if (!link || typeof link !== 'object') return null;
  const title = sanitizeText(link.title ?? link.label, { maxLen: LIMITS.fieldLabel });
  const rawUrl = sanitizeId(link.url, { maxLen: 2048 });
  if (!title || !rawUrl) {
    warn('link 缺少有效 title/url，已丢弃');
    return null;
  }
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== 'https:'
      && !isAllowedInternalHttpUrl(parsed)
    ) {
      warn('link 只允许 https，已丢弃');
      return null;
    }
    return { title, url: parsed.href };
  } catch {
    warn('link url 非法，已丢弃');
    return null;
  }
}

/**
 * makeResponse：规范化 + 校验，返回冻结的 BotResponse。
 * 非法 kind 回退为 'text'；status 不在集合内回退为 'unknown'（不臆造成功）。
 * @param {object} input
 * @returns {Readonly<object>}
 */
export function makeResponse(input = {}) {
  const warnings = [];
  const warn = (m) => warnings.push(m);

  if (!input || typeof input !== 'object') {
    return Object.freeze({
      version: 1, requestId: null, kind: 'error', status: 'failed',
      audience: { type: 'private' }, objectRef: null,
      title: '返回内容无效', summary: '系统未能生成有效结果，请重试。',
      fields: [], actions: [], artifactIds: [], detailRoute: null,
      _warnings: ['input 非对象'],
    });
  }

  let kind = String(input.kind || 'text');
  if (!KIND_SET.has(kind)) { warn(`未知 kind「${kind}」→ 回退 text`); kind = 'text'; }

  let status = String(input.status || 'ok');
  if (!STATUSES.has(status)) { warn(`未知 status「${status}」→ 回退 unknown`); status = 'unknown'; }

  // 受众
  let audience = { type: 'private' };
  if (input.audience && typeof input.audience === 'object') {
    const t = AUDIENCE_TYPES.has(String(input.audience.type)) ? String(input.audience.type) : 'private';
    audience = { type: t };
    if (input.audience.conversationId != null) {
      audience.conversationId = sanitizeText(input.audience.conversationId, { maxLen: LIMITS.id });
    }
  }

  const title = sanitizeText(input.title ?? '', { maxLen: LIMITS.title, fallback: '（标题含内部信息，已隐藏）' });
  const summary = sanitizeText(input.summary ?? input.body ?? '', { maxLen: LIMITS.summary, fallback: '（摘要含内部信息，已隐藏）' });
  const body = sanitizeText(input.body ?? input.summary ?? '', {
    maxLen: LIMITS.body,
    multiline: true,
    fallback: '（正文含内部信息，已隐藏）',
  });

  let fields = [];
  if (Array.isArray(input.fields)) {
    fields = input.fields.map((f) => normalizeField(f, warn)).filter(Boolean);
  }

  let actions = [];
  if (Array.isArray(input.actions)) {
    actions = input.actions.map((a) => normalizeAction(a, warn)).filter(Boolean);
  }

  let artifactIds = [];
  if (Array.isArray(input.artifactIds)) {
    artifactIds = input.artifactIds
      .map((x) => sanitizeText(x, { maxLen: LIMITS.id }))
      .filter(Boolean);
  }

  const objectRef = normalizeObjectRef(input.objectRef, warn);
  const detailRoute = normalizeDetailRoute(input.detailRoute, warn);
  const links = Array.isArray(input.links)
    ? input.links.map((link) => normalizeLink(link, warn)).filter(Boolean)
    : [];

  const out = {
    version: Number.isInteger(input.version) && input.version > 0 ? input.version : 1,
    requestId: input.requestId == null ? null : sanitizeText(input.requestId, { maxLen: LIMITS.id }),
    runId: input.runId == null ? null : sanitizeId(input.runId, { maxLen: LIMITS.id }),
    kind,
    status,
    audience,
    objectRef,
    title,
    summary,
    body,
    fields,
    actions,
    artifactIds,
    links,
    detailRoute,
  };
  if (warnings.length) out._warnings = warnings;
  return Object.freeze(out);
}

/**
 * isBotResponse：结构判定。要求带 version=1、合法 kind、status、audience 对象。
 * 注意：不要求 Object.isFrozen，便于测试/外部构造后复用。
 * @returns {boolean}
 */
export function isBotResponse(x) {
  if (!x || typeof x !== 'object') return false;
  if (x.version !== 1) return false;
  if (!KIND_SET.has(x.kind)) return false;
  if (typeof x.status !== 'string' || !x.status) return false;
  if (!x.audience || typeof x.audience !== 'object') return false;
  if (!Array.isArray(x.fields) || !Array.isArray(x.actions) || !Array.isArray(x.artifactIds)) return false;
  return true;
}
