// Bot 与网页只传导航目标；身份始终由网页登录和业务服务验证。
import { botHandoffPath } from './authz/botHandoff.js';

export const WORKBENCH_VIEWS = {
  home: '工作总览', pending: '确认中心', leads: '线索管理', tasks: '我的任务',
  customers: '客户档案', customerBoard: '客户看板', opportunities: '商机跟进',
  contracts: '合同管理', projects: '项目全景', approvals: '延期审批', number: '项目编号',
  files: '文件中心',
};

export const BOT_NAVIGATION_TARGETS = Object.freeze([
  { key: 'leads', label: '线索管理', summary: '查看线索来源、负责人和跟进状态' },
  { key: 'customers', label: '客户管理', summary: '查看客户、联系人和拜访记录' },
  { key: 'opportunities', label: '商机看板', summary: '按阶段查看商机进度和待跟进事项' },
  { key: 'contracts', label: '合同管理', summary: '查看合同、应收与回款进度' },
  { key: 'projects', label: '项目管理', summary: '查看项目进度与负责人' },
  { key: 'pending', label: '确认中心', summary: '处理待确认的变更' },
  { key: 'number', label: '项目编号', summary: '查询或生成项目编号' },
]);

const WORKSPACE_V2_PAGES = Object.freeze({
  home: 'home',
  leads: 'leads',
  customers: 'customers',
  customerBoard: 'opportunities',
  opportunities: 'opportunities',
  contracts: 'contracts',
  projects: 'projects',
  number: 'numbers',
  numbers: 'numbers',
  tasks: 'tasks',
  pending: 'pending',
  files: 'home',
  approvals: 'tasks',
  'follow-plans': 'follow-plans',
  notifications: 'notifications',
});

function workspaceV2Hash(key) {
  const page = WORKSPACE_V2_PAGES[key];
  return page ? `#/${page}` : null;
}

/**
 * 将用户口语解析为白名单导航目标。泛问“看板”返回 null，
 * 由调用方继续询问具体看板，避免猜错页面。
 */
export function resolveBotNavigationTarget(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  const targetText = text.replace(/^(?:打开|进入|跳转|去)\s*/i, '');
  if (/项目编号|编号登记/.test(text)) return BOT_NAVIGATION_TARGETS.find((item) => item.key === 'number');
  if (/确认中心|待确认|待办确认/.test(text)) return BOT_NAVIGATION_TARGETS.find((item) => item.key === 'pending');
  if (/项目全景|项目看板|项目进度|项目列表|项目管理/.test(text)) return BOT_NAVIGATION_TARGETS.find((item) => item.key === 'projects');
  if (/合同管理|合同看板|合同列表|^合同$/.test(targetText)) return BOT_NAVIGATION_TARGETS.find((item) => item.key === 'contracts');
  if (/商机看板|商机看版|商机漏斗/.test(text)) return BOT_NAVIGATION_TARGETS.find((item) => item.key === 'opportunities');
  if (/线索管理|线索看板|线索列表|^线索$/.test(targetText)) return BOT_NAVIGATION_TARGETS.find((item) => item.key === 'leads');
  if (/客户看板|客户看版|销售看板/.test(text)) return BOT_NAVIGATION_TARGETS.find((item) => item.key === 'opportunities');
  if (/客户管理|客户档案|客户列表|联系人/.test(text)) return BOT_NAVIGATION_TARGETS.find((item) => item.key === 'customers');
  if (/商机跟进|商机列表|商机管理/.test(text)) return BOT_NAVIGATION_TARGETS.find((item) => item.key === 'opportunities');
  if (/工作总览|首页|工作台|控制台/.test(text)) return { key: 'home', label: '工作总览', summary: '返回工作台首页' };
  return null;
}

/** 为 Bot 导航生成一次性登录链接；群聊只给普通工作台地址。 */
export function botNavigationLink(userid, targetKey, { chattype = 'single' } = {}) {
  const key = String(targetKey || '');
  if (!WORKBENCH_VIEWS[key]) return null;
  const path = destinationPath(key);
  const url = chattype === 'single' && userid
    ? handoffWorkbenchUrl(key, userid)
    : workbenchUrl(key);
  return url ? { key, label: WORKBENCH_VIEWS[key], path, url, expiresInSeconds: 120 } : null;
}

// ============================================================
// 对象级精准跳转（任务书 §8）：服务器白名单控制，不拼任意 URL
// ============================================================
/**
 * 对象类型 → 承载视图（白名单）。未列出的 objectType 一律拒绝，绝不回退成自由拼接。
 * 取值与 WORKBENCH_VIEWS 的 key 对齐；路径通过 module/open 参数由服务端（网页）解析。
 */
export const OBJECT_TYPE_VIEW = Object.freeze({
  opportunity: 'opportunities',
  project: 'projects',
  task: 'tasks',
  handoff: 'opportunities', // 交接以所属对象/商机承载其详情与责任面板
  artifact: 'files',
  change_draft: 'pending',
  account: 'customers',
  company: 'customers',
  person: 'customers',
  interaction: 'customers',
  referral: 'customers',
});

const OBJECT_TYPES = new Set(Object.keys(OBJECT_TYPE_VIEW));

// 开对象参数前缀（用于 destinationPath 与网页解析的稳定契约）
export const OBJECT_OPEN_PREFIX = Object.freeze({
  opportunity: 'opportunity',
  project: 'project',
  task: 'task',
  handoff: 'handoff',
  artifact: 'artifact',
  change_draft: 'draft',
  account: 'account',
  company: 'company',
  person: 'person',
  interaction: 'interaction',
  referral: 'referral',
});

/** 安全 id：只允许字母数字、下划线、连字符、点；长度 ≤ 100。返回 null 表示非法。 */
function safeObjectId(id) {
  const s = String(id == null ? '' : id).trim();
  if (!s || s.length > 100) return null;
  if (!/^[A-Za-z0-9_.-]+$/.test(s)) return null;
  return s;
}

/** 安全 tab/filter：只允许简单标识，避免任意 URL 注入。 */
function safeToken(v, maxLen = 40) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  if (!s || s.length > maxLen) return null;
  if (!/^[A-Za-z0-9_.:-]+$/.test(s)) return null;
  return s;
}

/**
 * objectDeepLink：生成对象级精准跳转（服务器白名单控制）。
 * @param {{objectType:string, id:string, tab?:string, draftId?:string, filter?:string}} p
 * @returns {{path:string, url:string|null}|null} 非法 objectType/id/filter → null（不拼任意 URL）
 */
export function objectDeepLink({ objectType, id, tab, draftId, filter } = {}) {
  const type = String(objectType || '');
  if (!OBJECT_TYPES.has(type)) return null;
  const view = OBJECT_TYPE_VIEW[type];
  const openPrefix = OBJECT_OPEN_PREFIX[type];
  // change_draft 允许用 draftId 作为 id；其它类型要求 id
  const rawId = type === 'change_draft' && (id == null || id === '') ? draftId : id;
  const oid = safeObjectId(rawId);
  if (!oid) return null;

  const params = new URLSearchParams();
  params.set('view', view);
  params.set('open', `${openPrefix}:${oid}`);
  const t = safeToken(tab);
  if (t) params.set('tab', t);
  const f = safeToken(filter, 60);
  if (f) params.set('filter', f);

  // 新版网页支持从 query 打开对象详情；仍保留同源白名单校验。
  const page = workspaceV2Hash(view);
  const path = page
    ? `/workspace-v2?${params.toString()}`
    : `/?${params.toString()}`;
  return { path, url: joinWorkbench(path) };
}

/**
 * 旧目标前缀解析（对象级，兼容旧 module/extension/draft）：
 *   op:<id> → opportunity  | pj:<id> → project | task:<id> → task
 *   ho:<id> → handoff      | art:<id> → artifact | change_draft 用 cd-<..> 旧形态或 cd:<id>
 * @returns {{objectType:string, id:string}|null}
 */
export function parseObjectRef(state = '') {
  const s = String(state || '').trim();
  let m = /^op:(.+)$/.exec(s);
  if (m) return { objectType: 'opportunity', id: m[1] };
  m = /^pj:(.+)$/.exec(s);
  if (m) return { objectType: 'project', id: m[1] };
  m = /^task:(.+)$/.exec(s);
  if (m) return { objectType: 'task', id: m[1] };
  m = /^ho:(.+)$/.exec(s);
  if (m) return { objectType: 'handoff', id: m[1] };
  m = /^art:(.+)$/.exec(s);
  if (m) return { objectType: 'artifact', id: m[1] };
  m = /^cd:(.+)$/.exec(s);
  if (m) return { objectType: 'change_draft', id: m[1] };
  m = /^account:(.+)$/.exec(s);
  if (m) return { objectType: 'account', id: m[1] };
  m = /^company:(.+)$/.exec(s);
  if (m) return { objectType: 'company', id: m[1] };
  m = /^person:(.+)$/.exec(s);
  if (m) return { objectType: 'person', id: m[1] };
  m = /^interaction:(.+)$/.exec(s);
  if (m) return { objectType: 'interaction', id: m[1] };
  m = /^referral:(.+)$/.exec(s);
  if (m) return { objectType: 'referral', id: m[1] };
  return null;
}

export function destinationPath(state = '') {
  const v2 = /^v2:(home|leads|customers|opportunities|contracts|projects|numbers)$/.exec(String(state || '').trim());
  if (v2) return `/workspace-v2#/${v2[1]}`;
  const v2Mobile = /^v2m:(home|leads|customers|opportunities|contracts|projects|numbers)$/.exec(String(state || '').trim());
  if (v2Mobile) return `/m/workspace-v2#/${v2Mobile[1]}`;
  // 对象级前缀（op:/pj:/task:/ho:/art:/cd:）→ 精准跳转路径（白名单内，非法 id 回退首页）
  const ref = parseObjectRef(state);
  if (ref) {
    const link = objectDeepLink({ objectType: ref.objectType, id: ref.id });
    return link ? link.path : '/';
  }
  if (/^ext-\d+-\d+$/.test(state)) return '/workspace-v2#/tasks';
  if (/^cd-\d+-\d+$/.test(state)) return '/workspace-v2#/pending';
  const key = state.replace(/^view:/, '');
  const page = workspaceV2Hash(key);
  if (page) return `/workspace-v2${page}`;
  return WORKBENCH_VIEWS[key] ? '/workspace-v2#/home' : '/';
}

/**
 * 把旧工作台根路径（Bot 历史卡片、收藏、通知里可能残留的 `/?module=...`、
 * `/?view=...`、`/?draft=...`）转换为 v2 路径。无法安全识别的返回 null。
 */
export function legacyWorkspacePath(value = '') {
  let url;
  try {
    url = new URL(String(value || ''), 'http://workspace.local');
  } catch {
    return null;
  }
  if (url.pathname !== '/' && url.pathname !== '/index.html') return null;

  const returnTo = url.searchParams.get('returnTo');
  if (returnTo) {
    const target = sanitizeReturnTo(returnTo);
    if (target && (target.startsWith('/workspace-v2') || target.startsWith('/m/workspace-v2'))) {
      return target;
    }
    const normalized = target ? legacyWorkspacePath(target) : null;
    if (normalized) return normalized;
  }

  const moduleKey = url.searchParams.get('module') || url.searchParams.get('view');
  const open = url.searchParams.get('open');
  if (open) {
    const openMatch = /^([a-z_]+):(.+)$/i.exec(open);
    const openType = openMatch
      ? Object.keys(OBJECT_OPEN_PREFIX).find((type) => OBJECT_OPEN_PREFIX[type] === openMatch[1])
      : null;
    if (openType) {
      const link = objectDeepLink({ objectType: openType, id: openMatch[2] });
      if (link?.path) return link.path;
    }
  }
  if (moduleKey) {
    const key = String(moduleKey).replace(/^view:/, '');
    const page = workspaceV2Hash(key);
    if (page) return `/workspace-v2${page}`;
    if (key === 'files') return '/workspace-v2#/home';
    if (key === 'approvals') return '/workspace-v2#/tasks';
  }

  const draft = url.searchParams.get('draft');
  if (draft) {
    const link = objectDeepLink({ objectType: 'change_draft', id: String(draft) });
    if (link?.path) return link.path;
  }
  if (url.searchParams.get('extension')) return '/workspace-v2#/tasks';
  return null;
}

function isPrivateHttpHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1' || host.endsWith('.local')) return true;
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  return parts[0] === 10
    || parts[0] === 127
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168);
}

/**
 * 取已有配置的白名单基址。公网只允许 https，内网测试允许私有地址 http；
 * 两种模式均拒绝带凭据的 URL。返回 origin 或 null。
 */
function getBaseOrigin() {
  const configured = process.env.WORKBENCH_PUBLIC_URL || process.env.WECOM_OAUTH_REDIRECT;
  if (!configured) return null;
  try {
    const base = new URL(configured);
    if (base.username || base.password) return null;
    if (base.protocol !== 'https:'
      && !(base.protocol === 'http:' && isPrivateHttpHost(base.hostname))) {
      return null;
    }
    return base.origin;
  } catch { return null; }
}

/** 把同源内路径拼成绝对 url；无配置/非法 → null。 */
function joinWorkbench(path) {
  const origin = getBaseOrigin();
  if (!origin) return null;
  try {
    const u = new URL(path, origin);
    // 同源校验：解析后 origin 必须与白名单基址一致
    if (u.origin !== origin) return null;
    return u.href;
  } catch { return null; }
}

export function workbenchUrl(state = 'home') {
  return joinWorkbench(destinationPath(state));
}

function handoffWorkbenchUrl(state, userid) {
  const path = botHandoffPath(userid, destinationPath(state));
  return path ? joinWorkbench(path) : null;
}

// ============================================================
// 鉴权续跳（§8）：保留 returnTo 目标；仅接受同源路径，拒绝外部 / // / javascript:
// ============================================================
/**
 * 校验 returnTo 是否为「同源相对路径」。拒绝外部绝对 URL、协议相对（//）、危险协议。
 * @returns {string|null} 规范化后的路径（以 / 开头）；非法 → null
 */
export function sanitizeReturnTo(returnTo) {
  if (returnTo == null) return null;
  const s = String(returnTo).trim();
  if (!s) return null;
  // 拒绝协议相对（//host）与任何带协议/反斜杠绕过的形式
  if (s.startsWith('//') || s.startsWith('\\\\')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return null; // javascript: / http: / data: …
  // 允许带查询的站点内路径（/…?…），不做自由拼接：用 origin 基址解析后同源校验
  const origin = getBaseOrigin();
  if (origin) {
    try {
      const u = new URL(s, origin);
      if (u.origin !== origin) return null;
      return u.pathname + u.search + u.hash || '/';
    } catch { return null; }
  }
  // 无配置时：只做静态同源路径校验（必须以单 / 开头，不含协议与 //）
  if (!s.startsWith('/') || s.startsWith('//') || s.includes('\\')) return null;
  return s;
}

/**
 * buildAuthedLink：构造登录续跳链接。保留目标 returnTo；默认回到给定 state 的跳转路径。
 * 返回地址由服务端保存/校验（本任务做同源校验 + 白名单），不信任客户端任意 URL。
 * @param {string} state 默认目标（view:.../cd-/op:... 等，走 destinationPath）
 * @param {{returnTo?:string}} [opts]
 * @returns {{path:string, url:string|null, returnTo:string}}
 */
export function buildAuthedLink(state = 'home', { returnTo } = {}) {
  const wanted = returnTo != null ? sanitizeReturnTo(returnTo)
    : null;
  const target = wanted || destinationPath(state);
  const params = new URLSearchParams();
  params.set('returnTo', target);
  const path = `/workspace-v2?${params.toString()}`;
  return { path, url: joinWorkbench(path), returnTo: target };
}

export function workbenchEntryCard(userid = '', { chattype = 'single' } = {}) {
  const authenticated = chattype === 'single' && userid
    ? {
      home: handoffWorkbenchUrl('home', userid),
      pending: handoffWorkbenchUrl('pending', userid),
      opportunities: handoffWorkbenchUrl('opportunities', userid),
    }
    : {};
  const url = authenticated.home || workbenchUrl();
  if (!url) return null;
  return {
    card_type: 'text_notice',
    main_title: { title: '企业工作台', desc: '查看客户、项目与待办；登录后按本人权限办理。' },
    sub_title_text: '机器人负责提醒和快捷操作，工作台负责查看详情与编辑。',
    card_action: { type: 1, url },
    jump_list: [
      { type: 1, title: '打开控制台', url },
      { type: 1, title: '待我确认', url: authenticated.pending || workbenchUrl('pending') },
      { type: 1, title: '客户与商机', url: authenticated.opportunities || workbenchUrl('opportunities') },
    ],
  };
}
export function isWorkbenchCommand(content) {
  return /^(?:打开|进入)?(?:控制台|工作台|后台|我的首页|首页|仪表盘|dashboard|我的工作台)[！!。\s]*$/i.test(String(content).trim());
}
export function taskNotificationCard(content) {
  const url = workbenchUrl('tasks');
  if (!url) return null;
  const lines = String(content).split('\n');
  return {
    card_type: 'text_notice', main_title: { title: lines[0].slice(0, 40), desc: '任务通知' },
    sub_title_text: lines.slice(1).join('\n').slice(0, 160),
    card_action: { type: 1, url }, jump_list: [{ type: 1, title: '查看任务 / 接单 / 提交进展', url }],
  };
}
