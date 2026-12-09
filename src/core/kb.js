/**
 * Xiaoxin · 本地知识库（A 阶段轻量版）
 *
 * 依据《完整实施方案》§4.6 知识库三分类、§8 低耗「检索优先/关键词/片段」。
 * 当前以结构化 JSON 存放，关键词检索，不做全量读入。
 *
 * 分类：
 *   org      公司基础资料（组织架构/岗位说明书/权限矩阵/命名规则/流程制度）
 *   cases    历史项目案例库（成交项目，后续从 Twenty 项目沉淀）
 *   tech     技术&行业资料（海康硬件、工业视觉、AGV 等）
 *
 * 所有条目访问权限默认对全员可见（组织架构类），敏感类可标注 roles 白名单。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { organizationDirectory } from './authz.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
let KB = { entries: [] };
try {
  KB = JSON.parse(readFileSync(join(__dirname, 'knowledge.json'), 'utf8'));
} catch (e) {
  // 知识库缺失不阻塞机器人
}

function tokens(q) {
  // 中文按 2-gram + 关键词切分，英文按空格
  const s = String(q || '').trim();
  const set = new Set();
  for (const w of s.split(/[\s,，。、？?！!]+/)) if (w) set.add(w);
  for (let i = 0; i < s.length - 1; i++) {
    const bg = s.slice(i, i + 2);
    if (/[\u4e00-\u9fa5]{2}/.test(bg)) set.add(bg);
  }
  return [...set];
}

const ORG_ENTRY_ROLE = {
  'role-admin': 'admin',
  'role-partner': 'partner',
  'role-sales': 'sales',
  'role-solution': 'solution',
  'role-rd': 'rd',
  'role-commerce': 'commerce',
  'role-finance': 'finance',
};

function organizationText(directory = organizationDirectory()) {
  return [
    '示例科技有限公司 示例智能业务线，日常业务交互统一通过企业微信 Bot（Xiaoxin一号机）完成。当前组织目录：',
    ...directory.map((row, index) => `${index + 1}) ${row.role}｜${row.dept}：${row.people}。权限范围：${row.scope}。${row.duties}`),
    '权限以岗位为基准，人员与岗位统一以系统实时验证身份目录为准。',
  ].join('\n');
}

function effectiveEntry(entry, directory = organizationDirectory()) {
  if (entry.id === 'org-structure') {
    return { ...entry, text: organizationText(directory) };
  }
  const roleCode = ORG_ENTRY_ROLE[entry.id];
  if (!roleCode) return entry;
  const row = directory.find((item) => item.roleCode === roleCode);
  if (!row) {
    return {
      ...entry,
      title: `岗位职责：${entry.title.replace(/^岗位职责：/, '')}`,
      text: '该岗位当前暂无验证人员。',
    };
  }
  return {
    ...entry,
    title: `岗位职责：${row.role}（${row.people}）`,
    text: `${row.role}｜${row.dept}：${row.people}。权限范围：${row.scope}。${row.duties}`,
  };
}

/**
 * 关键词检索，返回按相关度排序的片段。
 * @param {string} query
 * @param {object} user  resolveUser 结果（用于权限过滤）
 * @param {object} opts  { category, limit }
 */
export function search(query, user, opts = {}) {
  const { category = null, limit = 3, audience = null } = opts;
  const toks = tokens(query);
  if (!toks.length) return [];
  const directory = organizationDirectory();
  const audienceIsPrivate = !audience
    || String(audience.type || '').trim().toLowerCase() === 'private';

  const scored = [];
  for (const rawEntry of KB.entries) {
    const e = effectiveEntry(rawEntry, directory);
    if (category && e.category !== category) continue;
    // 权限：条目若声明 roles，则仅这些岗位可见（默认全员）
    if (Array.isArray(e.roles) && user && !e.roles.includes(user.roleCode)) continue;
    // 群聊回复面向多人。岗位白名单只授权当前发问人，不能证明其他群成员
    // 也有权查看正文，因此非私聊受众只返回无岗位限制的公共条目。
    if (!audienceIsPrivate && Array.isArray(e.roles) && e.roles.length) continue;

    const haystack = [e.title, ...(e.keywords || []), e.text].join(' ').toLowerCase();
    let score = 0;
    for (const tk of toks) {
      if (!tk) continue;
      if (haystack.includes(tk.toLowerCase())) score += tk.length >= 2 ? 2 : 1;
    }
    // 标题命中加权
    for (const kw of e.keywords || []) if (String(query).includes(kw)) score += 3;
    if (score > 0) scored.push({ entry: e, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => ({
    id: s.entry.id,
    category: s.entry.category,
    title: s.entry.title,
    text: s.entry.text,
    keywords: s.entry.keywords || [],
  }));
}

/** 组织架构总览（问"组织架构/有哪些人/什么岗位"时用） */
export function orgOverview() {
  const e = KB.entries.find((x) => x.id === 'org-structure');
  return e ? effectiveEntry(e).text : null;
}

/** 某岗位职责（问"XX岗位做什么/XX的职责"） */
export function roleDuty(roleKeyword) {
  const directory = organizationDirectory();
  const current = directory.find((row) =>
    row.role.includes(roleKeyword)
    || row.duties.includes(roleKeyword)
    || row.people.split('、').some((name) => name.includes(roleKeyword)));
  if (current) {
    return `${current.role}｜${current.dept}：${current.people}。权限范围：${current.scope}。${current.duties}`;
  }
  const e = KB.entries.find(
    (x) => x.category === 'org' && x.id.startsWith('role-') && (x.title.includes(roleKeyword) || (x.keywords || []).some((k) => k.includes(roleKeyword))),
  );
  return e ? effectiveEntry(e, directory).text : null;
}

export function isReady() {
  return KB.entries.length > 0;
}

/** 从磁盘重新载入（发布新条目后调用，使检索立即可见） */
export function reload() {
  try {
    KB = JSON.parse(readFileSync(join(__dirname, 'knowledge.json'), 'utf8'));
    KB.entries ||= [];
  } catch {
    /* ignore */
  }
  return KB.entries.length;
}

/**
 * 发布（或更新）一条知识条目并落盘。版本保留：同 id 旧条目被新条目替换（旧版由调用方先归档）。
 * @param entry { id, category, title, keywords, text, ... }
 */
export function publishEntry(entry) {
  const idx = KB.entries.findIndex((e) => e.id === entry.id);
  if (idx >= 0) KB.entries[idx] = { ...KB.entries[idx], ...entry };
  else KB.entries.push(entry);
  writeFileSync(join(__dirname, 'knowledge.json'), JSON.stringify(KB, null, 2), 'utf8');
  return entry;
}

/** 全部条目（只读快照） */
export function allEntries() {
  return KB.entries.map((e) => ({ ...e }));
}

