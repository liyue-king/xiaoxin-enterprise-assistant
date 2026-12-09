/**
 * Renderer：把 BotResponse 渲染到不同渠道（任务书 §4、§4.1、§4.2）。
 *
 * - text 通道：纯文本；正文 ≤6 行，列表 ≤3 条 + 总数。
 * - wecom 通道：{ text, card? }；能卡片则给 template_card 结构骨架（标题/摘要/字段/按钮 key=action token 占位）。
 *   本任务只生成结构，不真实发送。
 * - legacyTextAdapter：包装旧字符串为 {kind:'text',status:'ok',title:str} 的 BotResponse。
 *
 * 渲染过程再经一次 sanitizeText，确保任何渠道都不泄 [object Object]/堆栈/原始 JSON/内部字段名。
 */
import { makeResponse, sanitizeText, isBotResponse, LIMITS } from './responseContract.js';
import { getCapabilities } from './channelCapabilities.js';
import { ACTION_LABELS } from './actionRegistry.js';
import { objectDeepLink, workbenchUrl } from '../workbenchLinks.js';
import { randomUUID } from 'node:crypto';

// 文件下载直达地址：/api/files/<id>/download（登录态，手机浏览器点击即下载/打开）
function fileDownloadUrl(artifactId) {
  if (!artifactId) return null;
  const base = (process.env.WORKBENCH_PUBLIC_URL || '').replace(/\/+$/, '');
  const path = '/api/files/' + encodeURIComponent(String(artifactId)) + '/download';
  return base ? base + path : path;
}

const MAX_BODY_LINES = 40;
const MAX_LIST_ITEMS = 3;
const MAX_DETAIL_FIELDS = 8;
const FIELD_PRIORITY = ['客户', '商机名称', '商机', '业务类型', '金额', '联系人', '主维护人', '决策负责人', '待补'];
export const WECOM_CARD_LIMITS = Object.freeze({
  title: 26,
  mainDesc: 30,
  subtitle: 112,
  fieldKey: 5,
  fieldValue: 26,
  fieldCount: 6,
  jumpTitle: 13,
  jumpCount: 3,
  buttonText: 10,
  buttonCount: 6,
  taskIdBytes: 128,
});

function safe(s, max, opts = {}) {
  return sanitizeText(s == null ? '' : s, { maxLen: max ?? LIMITS.summary, ...opts });
}

export function isAllowedWorkbenchLink(value) {
  try {
    const parsed = new URL(String(value || ''));
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol !== 'http:' || !process.env.WORKBENCH_PUBLIC_URL) return false;
    const base = new URL(process.env.WORKBENCH_PUBLIC_URL);
    return base.protocol === 'http:'
      && !base.username
      && !base.password
      && parsed.origin === base.origin;
  } catch {
    return false;
  }
}

/**
 * 按 Unicode code point 截断企微卡片文本，避免切开 emoji/代理对。
 * 超出上限时保留省略号，返回值仍不超过 maxChars。
 */
export function truncateWecomCardText(value, maxChars) {
  const normalized = sanitizeText(value, { maxLen: Number.MAX_SAFE_INTEGER });
  const chars = Array.from(normalized);
  if (chars.length <= maxChars && normalized.length <= maxChars) return normalized;
  if (maxChars <= 0) return '';
  let result = '';
  for (const char of chars) {
    if (result.length + char.length > maxChars - 1) break;
    result += char;
  }
  return result + '…';
}

function createTaskId() {
  const taskId = `card_${randomUUID()}`;
  return Buffer.byteLength(taskId, 'utf8') <= WECOM_CARD_LIMITS.taskIdBytes ? taskId : '';
}

/** 拆分多行正文，最长 maxLines 行，多余合并提示。 */
function clampLines(text, maxLines = MAX_BODY_LINES) {
  const raw = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (raw.length <= maxLines) return raw;
  const kept = raw.slice(0, maxLines - 1);
  kept.push(`…（其余 ${raw.length - (maxLines - 1)} 行请在详情查看）`);
  return kept;
}

function plainText(value) {
  return String(value || '')
    .replace(/```[A-Za-z0-9_-]*\n?/g, '')
    .replace(/```/g, '')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/^#{1,6}\s+/gm, '');
}

/** 字段渲染：前值→后值。 */
function renderFieldLine(f) {
  const label = safe(f.label, LIMITS.fieldLabel);
  if (f.before != null && f.after != null) {
    return `${label}：${safe(f.before, LIMITS.fieldValue)} → ${safe(f.after, LIMITS.fieldValue)}`;
  }
  if (f.after != null) return `${label}：${safe(f.after, LIMITS.fieldValue)}`;
  if (f.before != null) return `${label}：${safe(f.before, LIMITS.fieldValue)}`;
  return label;
}

function orderedFields(fields, kind) {
  if (!['confirmation', 'detail'].includes(kind)) return fields;
  return [...fields].sort((a, b) => {
    const ai = FIELD_PRIORITY.findIndex((label) => String(a.label || '').includes(label));
    const bi = FIELD_PRIORITY.findIndex((label) => String(b.label || '').includes(label));
    return (ai < 0 ? FIELD_PRIORITY.length : ai) - (bi < 0 ? FIELD_PRIORITY.length : bi);
  });
}

/** actions → 文案提示（纯文本通道）。 */
function renderActionHint(actions) {
  if (!Array.isArray(actions) || !actions.length) return '';
  const labels = actions
    .slice(0, 2)
    .map((a) => a.label || ACTION_LABELS[a.type] || a.type)
    .filter(Boolean);
  if (!labels.length) return '';
  return `可回复：${labels.join(' / ')}`;
}

/**
 * 渲染 text 通道：返回纯文本字符串。
 */
export function renderText(response) {
  const r = isBotResponse(response) ? response : makeResponse(response);
  const lines = [];

  const title = safe(r.title, LIMITS.title);
  if (title) lines.push(title);

  const bodyText = plainText(safe(r.body || r.summary, LIMITS.body, { multiline: true }));
  if (bodyText) {
    for (const l of clampLines(bodyText, Math.max(1, MAX_BODY_LINES - lines.length - 1))) {
      lines.push(l);
    }
  }

  // 列表：最多 3 条 + 总数
  const fields = Array.isArray(r.fields) ? orderedFields(r.fields, r.kind) : [];
  if (r.kind === 'list' && fields.length) {
    const total = fields.length;
    const shown = fields.slice(0, MAX_LIST_ITEMS);
    for (let i = 0; i < shown.length; i += 1) {
      lines.push(`${i + 1}. ${renderFieldLine(shown[i])}`);
    }
    if (total > MAX_LIST_ITEMS) lines.push(`（共 ${total} 条，仅显示前 ${MAX_LIST_ITEMS} 条，查看全部请到详情）`);
  } else if (fields.length) {
    // 非列表：确认/详情场景展示完整关键字段，每条一行，避免把“待补”挤掉。
    for (const f of fields.slice(0, MAX_DETAIL_FIELDS)) lines.push(`• ${renderFieldLine(f)}`);
    if (fields.length > MAX_DETAIL_FIELDS) lines.push(`…（另有 ${fields.length - MAX_DETAIL_FIELDS} 项字段，详见详情）`);
  }

  const hint = renderActionHint(r.actions);
  if (hint) lines.push(hint);

  // Every link must survive a card-send failure. The first link is embedded in
  // the text because WeCom clients auto-link HTTPS URLs and this is the safest
  // fallback when a template card is unavailable.
  const firstLink = (Array.isArray(r.links) ? r.links : [])
    .find((link) => link && isAllowedWorkbenchLink(link.url));
  const linkLine = firstLink
    ? `${safe(firstLink.title || '打开页面', LIMITS.title)}：${String(firstLink.url)}`
    : '';

  // 硬约束：正文 ≤6 行（含提示）；标题单独保留第一行不计入正文限制较宽松，
  // 这里统一把整体压到最多 7 行（标题 + 6 行正文）。
  const reservedLines = linkLine ? 1 : 0;
  const bodyLimit = MAX_BODY_LINES + 1 - reservedLines;
  const finalLines = lines.length > bodyLimit
    ? [...lines.slice(0, bodyLimit - 1), `…（内容较多，已省略 ${lines.length - (bodyLimit - 1)} 行，请到详情查看）`]
    : [...lines];
  if (linkLine) finalLines.push(linkLine);

  return finalLines.join('\n');
}

/**
 * 渲染 wecom 通道：返回 { text, card? }。
 * card 为企微 template_card 结构骨架（text_notice 或 button_interaction），button key=action token 占位。
 * 注：action token 现由持久动作记录生成（异步），lib 内部统一在此 await 解出真实 token 字符串，
 * 外部同步调用方（renderWecom/render）无需改变即可拿到带 token 的卡片。
 */
export async function renderWecom(response) {
  const r = isBotResponse(response) ? response : makeResponse(response);
  const text = renderText(r);
  const cap = getCapabilities('wecom', r.audience?.type === 'group' ? 'group' : 'private');

  // 纯 text 通道或渠道不支持卡片 → 仅 text
  if (r.kind === 'text' || r.kind === 'answer' || !cap.card) return { text };
  // 澄清和错误没有可操作内容时只发文本，避免把必要问题塞进不可点击的卡片。
  if (['clarification', 'error'].includes(r.kind) && !r.actions.length && !r.links.length) {
    return { text };
  }

  const card = await buildCard(r);
  return card ? { text, card } : { text };
}

/**
 * buildCard：把 BotResponse 构建成可真实发送的企微 template_card。
 * 关键（§一 根因 2）：
 *   · button_list 只由「已注册且带真实 token」的动作生成；无 token 的动作不渲染按钮。
 *   · 卡片字段不机械截断到 3 条：草稿关键字段全展示（上限放宽到 8，仅防异常长串）。
 *   · jump_list 用 workbenchLinks.objectDeepLink 生成真实 HTTPS url；无法生成则不塞假跳转。
 *   · 无任何真实 action 且无真实 url → 返回 null（拒绝发送空壳/占位卡）。
 */
function buildCard(r) {
  return buildCardImpl(r);
}

/** resolveToken：action.token 可能为 Promise（异步持久记录），统一 await 解出字符串。 */
async function resolveToken(a) {
  let t = a && a.token;
  if (t && typeof t.then === 'function') {
    try { t = await t; } catch { t = ''; }
  }
  return typeof t === 'string' ? t.trim() : '';
}

async function buildCardImpl(r) {
  const title = truncateWecomCardText(r.title, WECOM_CARD_LIMITS.title);
  const desc = truncateWecomCardText(r.summary, WECOM_CARD_LIMITS.mainDesc);
  const fieldCandidates = orderedFields(Array.isArray(r.fields) ? r.fields : [], r.kind)
    .filter((f) => f && (f.label || f.key) && (f.after != null || f.value != null || f.before != null));
  const fieldList = fieldCandidates.slice(0, WECOM_CARD_LIMITS.fieldCount).map((f) => ({
    keyname: truncateWecomCardText(f.label || f.key, WECOM_CARD_LIMITS.fieldKey),
    value: truncateWecomCardText(
      f.after != null ? f.after : (f.value != null ? f.value : f.before),
      WECOM_CARD_LIMITS.fieldValue,
    ),
  }));
  const extraFieldText = fieldCandidates
    .slice(WECOM_CARD_LIMITS.fieldCount)
    .map((f) => {
      const key = truncateWecomCardText(f.label || f.key, WECOM_CARD_LIMITS.fieldKey);
      const value = truncateWecomCardText(
        f.after != null ? f.after : (f.value != null ? f.value : f.before),
        WECOM_CARD_LIMITS.fieldValue,
      );
      return `${key}：${value}`;
    })
    .join('；');
  const subtitle = extraFieldText
    ? truncateWecomCardText(`另有：${extraFieldText}`, WECOM_CARD_LIMITS.subtitle)
    : '';

  // 只保留带真实 token 的「回调类」动作；open_file 是跳转类，单独转成下载链接
  const fileActions = (Array.isArray(r.actions) ? r.actions : []).filter((a) => a && a.type === 'open_file');
  // 解析 token（可能是 Promise）；无真实 token 的动作不渲染按钮
  const candidates = [];
  for (const a of (Array.isArray(r.actions) ? r.actions : [])) {
    if (!a || a.type === 'open_file') continue;
    const token = await resolveToken(a);
    if (token) candidates.push({ ...a, token });
  }
  const realActions = candidates.slice(0, WECOM_CARD_LIMITS.buttonCount);

  // 真实跳转：objectRef / detailRoute 经 objectDeepLink 生成 https url
  const links = buildJumpLinks(r);
  // open_file（文件下载）：生成直达下载接口的跳转链接（手机浏览器点击即下载/打开），并置整卡可点击
  const artifactId = (r.objectRef && r.objectRef.type === 'artifact' && r.objectRef.id) || null;
  for (const fa of fileActions) {
    const dl = fileDownloadUrl(fa.objectId || artifactId);
    if (dl) {
      links.unshift({
        type: 1,
        title: truncateWecomCardText(fa.label || '下载文件', WECOM_CARD_LIMITS.jumpTitle),
        url: dl,
      });
    }
  }

  // 没有任何可发送内容 → 不发空壳卡
  if (!fieldList.length && !desc && !realActions.length && !links.length) return null;

  const hasActions = realActions.length > 0;
  const card = {
    card_type: hasActions ? 'button_interaction' : 'text_notice',
    source: { desc: '小新 · 企业智能助手', desc_color: 1 },
    main_title: {
      title: title || '通知',
      desc: desc || '请查看详情',
    },
  };
  // 关键字段放 horizontal_content_list（横排键值；keyname ≤5、value ≤26、最多 6 项）
  if (fieldList.length) card.horizontal_content_list = fieldList;
  // 副标题只放截断字段提示，不复用 main_title.desc 的同一段摘要。
  if (subtitle) card.sub_title_text = subtitle;

  if (hasActions) {
    const taskId = createTaskId();
    if (!taskId) return null;
    card.task_id = taskId;
    card.button_list = realActions.map((a) => ({
      key: a.token,
      text: truncateWecomCardText(a.label || ACTION_LABELS[a.type] || '操作', WECOM_CARD_LIMITS.buttonText),
      style: a.type === 'cancel' || a.type === 'cancel_draft' || /reject/.test(String(a.type)) ? 2 : 1,
    }));
  }
  if (links.length) card.jump_list = links.slice(0, WECOM_CARD_LIMITS.jumpCount);

  // 企微模板卡片要求 card_action。按钮卡即使只做回调，也必须有一个合法的
  // 同源跳转地址；没有业务详情链接时回到已认证用户的工作台首页。
  const fallbackUrl = workbenchUrl('home');
  const actionUrl = links[0]?.url || fallbackUrl;
  if (!actionUrl) return null;
  try {
    const parsedAction = new URL(actionUrl);
    if (!isAllowedWorkbenchLink(parsedAction.href)) return null;
    card.card_action = { type: 1, url: parsedAction.href };
  } catch {
    return null;
  }
  return card;
}

/** 由 objectRef / detailRoute 生成真实 HTTPS 跳转链接（objectDeepLink 白名单）。 */
function buildJumpLinks(r) {
  const links = (Array.isArray(r.links) ? r.links : [])
    .filter((link) => link && isAllowedWorkbenchLink(link.url))
    .map((link) => ({
      type: 1,
      title: truncateWecomCardText(link.title || '打开页面', WECOM_CARD_LIMITS.jumpTitle),
      url: link.url,
    }));
  const tryLink = (objectType, id, tab, draftId) => {
    if (!objectType || (!id && !draftId)) return;
    const link = objectDeepLink({ objectType, id, tab, draftId });
    if (link && isAllowedWorkbenchLink(link.url)) {
      links.push({ type: 1, title: '查看详情', url: link.url });
    }
  };
  const ref = r.objectRef;
  if (ref && ref.type) {
    if (ref.type === 'opportunity_draft' || ref.type === 'change_draft') {
      tryLink('change_draft', ref.id, undefined, ref.id);
    } else if (['opportunity', 'project', 'task', 'handoff', 'artifact'].includes(ref.type)) {
      tryLink(ref.type, ref.id);
    }
  }
  const route = r.detailRoute;
  if (route && route.page) {
    const map = { opportunity: 'opportunity', opportunities: 'opportunity', project: 'project', projects: 'project', tasks: 'task', task: 'task', pending: 'change_draft' };
    const objectType = map[route.page];
    if (objectType === 'change_draft') tryLink('change_draft', route.id, route.tab, route.id);
    else if (objectType) tryLink(objectType, route.id, route.tab);
  }
  // 去重（同 url）
  const seen = new Set();
  return links
    .filter((l) => (seen.has(l.url) ? false : (seen.add(l.url), true)))
    .slice(0, WECOM_CARD_LIMITS.jumpCount);
}

/** 兼容旧名（测试/外部可能引用 buildCardSkeleton）。 */
export function buildCardSkeleton(r) {
  return buildCard(isBotResponse(r) ? r : makeResponse(r));
}

/**
 * render：按渠道渲染。
 * @param {object} response BotResponse
 * @param {{channel?:'wecom'|'web'|'text'}} [opts]
 * @returns {string|{text:string, card?:object}}
 */
export function render(response, opts = {}) {
  const { channel = 'text' } = opts;
  const r = isBotResponse(response) ? response : makeResponse(response);
  switch (channel) {
    case 'wecom':
      // 异步（token 持久化需 await）：返回 Promise，调用方应 await。
      // 本应用统一经 bot.js sendPlan 发送，那里已 await。
      return renderWecomAsync(r);
    case 'web':
      // web 使用 text 版（长列表由网页组件承接；本任务仅返回文本骨架）
      return renderText(r);
    case 'text':
    default:
      return renderText(r);
  }
}

/** renderWecomAsync：显式返回 Promise 的 wecom 渲染入口（供 render 分派）。 */
function renderWecomAsync(r) {
  return renderWecom(r);
}

/**
 * legacyTextAdapter：把旧字符串（或已结构化的 BotResponse）包装为统一 BotResponse。
 * - 字符串 → {kind:'text', status:'ok', title:str}
 * - 已是 BotResponse → 原样返回
 * @param {string|object} input
 * @param {{requestId?:string}} [opts]
 * @returns {object} BotResponse
 */
export function legacyTextAdapter(input, { requestId = null } = {}) {
  if (isBotResponse(input)) return input;
  const str = input == null ? '' : String(input);
  // title 取首行，其余作为 summary（都不超过协议长度；渲染时再压行）
  const firstBreak = str.indexOf('\n');
  const titleRaw = firstBreak >= 0 ? str.slice(0, firstBreak) : str;
  const summaryRaw = firstBreak >= 0 ? str.slice(firstBreak + 1) : '';
  return makeResponse({
    kind: 'text',
    status: 'ok',
    title: titleRaw || '（无标题）',
    summary: summaryRaw,
    requestId,
  });
}

export { MAX_BODY_LINES, MAX_LIST_ITEMS };
