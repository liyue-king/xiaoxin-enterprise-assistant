/**
 * F05 网页助手结构化渲染 · 纯合成函数（无 DOM / 无 IO，可在 node 单测中直接调用）。
 *
 * 背景：/api/assistant/turn 返回统一 BotResponse（kind/title/summary/fields/actions/
 * artifactIds/detailRoute/objectRef…），但旧网页直接把它当字符串塞进 {{ turnReply }}，
 * 结果把结构化对象/JSON 直接漏给用户。这里把结构化结果合成为可渲染的视图模型。
 *
 * 兼容两种加载方式：
 *   · 浏览器：<script src="/assistantRender.js"> 定义 window.AssistantRender；
 *   · Node 测试：import 时通过顶部导出（下方同时挂 globalThis）。
 * 硬约束（对齐 responseContract 的清洗口径）：
 *   · 绝不 JSON.stringify 兜底、绝不显示原始 token/内部路径 [object Object]/raw JSON；
 *   · 旧字符串（legacy text）兼容为 { isText:true, title, summary }；
 *   · 列表项 ≤ 20 且给总数；字段显示「前值→后值」。
 */
(function (root, factory) {
  const api = factory();
  if (root && typeof root === 'object') root.AssistantRender = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  const RAW_JSON_RE = /^\s*[{[]\s*"[^"]*"\s*:/;
  const OBJECT_OBJECT_RE = /\[object\s+[A-Za-z]+\]/;
  // 内部字段名（snake_case）与明显实现细节：不进网页展示
  const INTERNAL_FIELD_RE = /\b[a-z][a-z0-9]*_[a-z0-9_]+\b/;
  const TABLE_SEPARATOR_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;

  function normalizeMultilineText(value) {
    if (value == null) return '';
    const input = typeof value === 'string'
      ? value
      : (typeof value === 'number' || typeof value === 'boolean' ? String(value) : '');
    return input
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /**
   * 模型回复常带轻量 Markdown。网页卡片使用纯文本节点渲染，
   * 这里转换成便于扫描的多行文本，避免把 **、表格分隔符原样显示。
   */
  function safeMultilineText(value, maxLen) {
    maxLen = maxLen || 4000;
    let text = normalizeMultilineText(value);
    if (!text) return '';
    text = text
      .replace(/```[A-Za-z0-9_-]*\n?/g, '')
      .replace(/```/g, '')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')
      .replace(/__([^_\n]+)__/g, '$1')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/([。！？])\s*(?=\S)/g, '$1\n')
      .replace(/([：:])\s*(?=\d+[.、]\s*)/g, '$1\n')
      .replace(/\s+-\s+/g, '\n• ')
      .replace(/\s+(\d+)[.、]\s*/g, '\n$1. ');

    const lines = [];
    for (const rawLine of text.split('\n')) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        if (lines.length && lines[lines.length - 1] !== '') lines.push('');
        continue;
      }
      if (TABLE_SEPARATOR_RE.test(trimmed)) continue;
      if (trimmed.includes('|')) {
        const cells = trimmed
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((cell) => cell.trim())
          .filter(Boolean);
        if (cells.length > 1) {
          lines.push(cells.join(' · '));
          continue;
        }
      }
      lines.push(trimmed.replace(/^[-*]\s+/, '• '));
    }
    text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!text || RAW_JSON_RE.test(text) || OBJECT_OBJECT_RE.test(text)) return '';
    if (INTERNAL_FIELD_RE.test(text) && text.length <= 160) return '';
    return text.length > maxLen ? text.slice(0, maxLen - 1) + '…' : text;
  }

  /** 清洗任意值 → 可安全展示的文本；命中内部/原始 JSON/对象串 → 返回空串（调用方跳过）。 */
  function safeText(v, maxLen) {
    maxLen = maxLen || 200;
    if (v == null) return '';
    let s;
    if (typeof v === 'string') s = v;
    else if (typeof v === 'number' || typeof v === 'boolean') s = String(v);
    else if (typeof v === 'object') {
      const pick = v.title != null ? v.title : (v.label != null ? v.label : (v.text != null ? v.text : (v.name != null ? v.name : v.value)));
      s = (typeof pick === 'string' || typeof pick === 'number') ? String(pick) : '';
      if (!s) return '';
    } else return '';
    s = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!s) return '';
    if (RAW_JSON_RE.test(s) || OBJECT_OBJECT_RE.test(s)) return '';
    if (INTERNAL_FIELD_RE.test(s) && s.length <= 120) return '';
    return s.length > maxLen ? s.slice(0, maxLen - 1) + '…' : s;
  }

  /** 该值是否像结构化 BotResponse。 */
  function isStructured(v) {
    return !!(v && typeof v === 'object' && !Array.isArray(v) && typeof v.kind === 'string');
  }

  function isSafeLinkUrl(value) {
    const url = String(value || '');
    if (/^https:\/\//i.test(url)) return true;
    try {
      const parsed = new URL(url);
      const pageOrigin = typeof window !== 'undefined' ? window.location?.origin : '';
      return parsed.protocol === 'http:'
        && Boolean(pageOrigin)
        && parsed.origin === pageOrigin;
    } catch {
      return false;
    }
  }

  const MAX_LIST_ITEMS = 20;

  /**
   * 由 BotResponse（或旧字符串）合成网页渲染视图模型。
   * @param {object|string} input
   * @returns {object} viewModel
   */
  function buildAssistantView(input) {
    if (input == null) return null;
    if (typeof input === 'string') {
      const s = safeMultilineText(input, 4000);
      if (!s) return null;
      const firstBreak = s.indexOf('\n');
      return {
        isText: true, kind: 'text', status: 'ok',
        title: safeText(firstBreak >= 0 ? s.slice(0, firstBreak) : s, 120) || '回复',
        summary: firstBreak >= 0 ? s.slice(firstBreak + 1) : '',
        fields: [], list: null, actions: [], links: [], detail: null,
      };
    }
    if (!isStructured(input)) {
      const t = safeText(input);
      return t ? { isText: true, kind: 'text', status: 'ok', title: t, summary: '', fields: [], list: null, actions: [], links: [], detail: null } : null;
    }

    const out = {
      isText: false,
      kind: String(input.kind || 'text'),
      status: String(input.status || 'ok'),
      title: safeText(input.title, 120) || '（无标题）',
      summary: safeMultilineText(input.summary, 4000),
      fields: [],
      list: null,
      actions: [],
      links: [],
      detail: null,
    };

    if (Array.isArray(input.fields)) {
      out.fields = input.fields
        .map(function (f) {
          const label = safeText(f && (f.label != null ? f.label : f.name), 40);
          if (!label) return null;
          const before = safeText(f && f.before, 200);
          const after = safeText(
            f && (f.after != null ? f.after : (f.value != null ? f.value : f.text)),
            200,
          );
          return { label: label, before: before, after: after, hasBeforeAfter: !!before };
        })
        .filter(Boolean);
    }

    const items = Array.isArray(input.items) ? input.items : null;
    if (items) {
      const shown = items.slice(0, MAX_LIST_ITEMS).map(function (it) {
        if (typeof it === 'string') return { title: safeText(it), detail: '' };
        return {
          title: safeText(it && (it.title != null ? it.title : (it.label != null ? it.label : it.name)), 120) || '（未命名）',
          detail: safeText(it && (it.detail != null ? it.detail : (it.summary != null ? it.summary : it.after)), 200),
          action: (it && it.action && typeof it.action === 'object') ? it.action : null,
        };
      });
      out.list = { items: shown, total: items.length, shown: shown.length, truncated: items.length > shown.length };
    }

    if (Array.isArray(input.actions)) {
      out.actions = input.actions
        .map(function (a) {
          if (!a || typeof a !== 'object') return null;
          const label = safeText(a.label, 24);
          if (!label) return null;
          const href = typeof a.href === 'string' ? a.href : (typeof a.url === 'string' ? a.url : '');
          const expectedRevision = Number(a.expectedRevision);
          return {
            label: label,
            action: typeof a.type === 'string' ? a.type : '',
            href: /^(?:https?:)?\/\//.test(href) || href.charAt(0) === '/' ? href : '',
            objectType: typeof a.objectType === 'string' ? a.objectType : '',
            objectId: (typeof a.objectId === 'string' || typeof a.objectId === 'number') ? String(a.objectId) : '',
            draftId: typeof a.draftId === 'string' ? a.draftId : '',
            runId: typeof a.runId === 'string' ? a.runId : '',
            requestId: typeof a.requestId === 'string' ? a.requestId : '',
            expectedRevision: Number.isInteger(expectedRevision) && expectedRevision >= 0
              ? expectedRevision
              : null,
          };
        })
        .filter(Boolean);
    }

    if (Array.isArray(input.links)) {
      out.links = input.links
        .map(function (link) {
          if (!link || typeof link !== 'object') return null;
          const title = safeText(link.title || link.label, 40);
          const url = typeof link.url === 'string' ? link.url : '';
          if (!title || !isSafeLinkUrl(url)) return null;
          return { title: title, url: url };
        })
        .filter(Boolean);
    }

    const route = input.detailRoute || input.objectRef;
    if (route && typeof route === 'object') {
      out.detail = {
        page: safeText(route.page, 40),
        type: safeText(route.type, 40),
        id: (route.id != null) ? String(route.id) : '',
        label: '查看详情',
      };
    }

    return out;
  }

  return {
    safeText: safeText,
    safeMultilineText: safeMultilineText,
    isStructured: isStructured,
    buildAssistantView: buildAssistantView,
    MAX_LIST_ITEMS: MAX_LIST_ITEMS,
  };
});
