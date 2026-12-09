/**
 * Xiaoxin · 知识库提报审核流程（对应《完整实施方案》§4.6 知识库三分类、审核、版本）
 *
 * 流程：成员上传微盘后，在 Bot 提报资料登记 → 一号机校验文件名格式 + 敏感词筛查
 *       → 进入暂存区（未发布）→ 管理员管理员甲审核 → 通过则归入正式知识库（发布）→
 *       未通过反馈修改意见给提交人。
 *
 * 规则（§4.6）：
 *   · 三大分类：公司基础资料 / 历史项目案例库 / 技术&行业资料
 *   · 命名规范：【知识库分类】-文档名称-版本号-日期-提交人
 *   · 未成交项目不进入历史成功案例库（cases 分类需标注成交，否则提示）
 *   · 更新保留版本号，旧版归档不覆盖删除
 *   · 查阅按岗位权限控制（条目可带 roles 白名单）
 *
 * 暂存用 data/kb_staging.json；发布落 knowledge.json（经 kb.publishEntry）。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { publishEntry, reload } from './kb.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', '..', 'data');
const TEST_MODE = Boolean(process.env.NODE_TEST_CONTEXT);
const STAGING_PATH = TEST_MODE
  ? join(DATA_DIR, `kb_staging.test.${process.pid}.json`)
  : join(DATA_DIR, 'kb_staging.json');

let state = { staged: [] };
let loaded = false;
function load() {
  if (loaded) return;
  try {
    if (existsSync(STAGING_PATH)) state = JSON.parse(readFileSync(STAGING_PATH, 'utf8'));
    state.staged ||= [];
  } catch {
    state = { staged: [] };
  }
  loaded = true;
}
function persist() {
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(STAGING_PATH, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    /* ignore */
  }
}
export function __resetKbwfForTest() {
  state = { staged: [] };
  loaded = true;
  try {
    if (existsSync(STAGING_PATH)) writeFileSync(STAGING_PATH, '{"staged":[]}', 'utf8');
  } catch {
    /* ignore */
  }
}

// 分类中文 ↔ code
export const CATEGORY_MAP = {
  公司基础资料: 'org',
  历史项目案例库: 'cases',
  技术行业资料: 'tech',
  技术资料: 'tech',
  行业资料: 'tech',
};
export function categoryLabel(code) {
  return { org: '公司基础资料', cases: '历史项目案例库', tech: '技术&行业资料' }[code] || code;
}

// 敏感词（§4.6 辅助筛查，命中不阻断但需管理员二次确认）
const SENSITIVE_WORDS = ['底价', '成本', '毛利', '报价单原件', '源代码', '身份证', '银行卡', '密码'];

/** 命名规范校验：【分类】-名称-版本-日期-提交人 */
export function validateFileName(name) {
  const issues = [];
  const s = String(name || '').trim();
  if (!s) return { ok: false, issues: ['文件名为空'] };
  // 允许两种输入：完整命名 or 分字段拼装。这里校验是否含必要分隔与要素
  const hasBracket = /^【.+?】/.test(s);
  const segs = s.replace(/^【.*?】/, '').split('-').filter((x) => x.trim());
  if (!hasBracket) issues.push('缺少【知识库分类】前缀');
  if (segs.length < 2) issues.push('缺少版本/日期/提交人等段（格式：名称-版本-日期-提交人）');
  return { ok: issues.length === 0, issues };
}

/** 敏感词筛查 */
export function screenSensitive(text) {
  const hits = SENSITIVE_WORDS.filter((w) => String(text || '').includes(w));
  return { hits, flagged: hits.length > 0 };
}

/** 从命名里解析要素 */
export function parseFileName(name) {
  const s = String(name || '').trim();
  const catMatch = s.match(/^【(.+?)】/);
  const catRaw = catMatch ? catMatch[1] : '';
  let rest = s.replace(/^【.*?】/, '').replace(/^-/, '').replace(/\.(pdf|docx?|xlsx?|pptx?|md)$/i, '');
  // 依次剥离 版本(Vn) 与 日期(YYYY-MM-DD / YYYY.MM.DD / YYYYMMDD) 与 提交人
  let version = '', date = '', submitter = '';
  const verM = rest.match(/[-_]?\s*(V\d+(?:\.\d+)?)\s*/i);
  if (verM) { version = verM[1]; rest = rest.replace(verM[0], '-').replace(/--+/g, '-'); }
  const dateM = rest.match(/(\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{8})/);
  if (dateM) { date = dateM[1]; rest = rest.replace(dateM[0], '-'); }
  const segs = rest.split(/[-_]/).map((x) => x.trim()).filter(Boolean);
  // 末段为提交人（若还有两段以上），其余合并为文档名
  if (segs.length >= 2) { submitter = segs[segs.length - 1]; }
  const docName = segs.slice(0, Math.max(1, segs.length - 1)).join('-');
  return {
    categoryRaw: catRaw,
    category: CATEGORY_MAP[catRaw] || null,
    docName: docName || rest,
    version,
    date,
    submitter,
  };
}

let seq = 0;
/**
 * 提报资料入暂存区（未发布）。
 * @param user
 * @param input { fileName, link, description, category? }
 */
export function submitMaterial(user, input) {
  load();
  const fileName = String(input.fileName || '').trim();
  const parsed = parseFileName(fileName);
  const v = validateFileName(fileName);
  const screen = screenSensitive([fileName, input.description, input.link].join(' '));

  const category = parsed.category || CATEGORY_MAP[input.category] || null;
  const issues = [...v.issues];
  if (!category) issues.push(`分类无法识别（应为：${Object.keys(CATEGORY_MAP).slice(0, 3).join(' / ')}）`);

  const rec = {
    id: `kb-${Date.now()}-${++seq}`,
    submitter: user.name,
    submitterId: user.userid,
    fileName,
    docName: parsed.docName,
    version: parsed.version,
    category,
    categoryLabel: category ? categoryLabel(category) : '',
    link: String(input.link || '').trim(),
    description: String(input.description || '').trim(),
    sensitiveHits: screen.hits,
    issues,
    status: 'PENDING', // PENDING / APPROVED / REJECTED
    submittedAt: new Date().toISOString(),
    reviewNote: '',
  };
  state.staged.push(rec);
  persist();
  return rec;
}

/** 渲染提报回执 */
export function renderSubmitReceipt(rec) {
  const lines = [
    `📥 已登记资料提报（待管理员审核）`,
    `文件：${rec.fileName}`,
    `分类：${rec.categoryLabel || '**未识别**'}`,
  ];
  if (rec.version) lines.push(`版本：${rec.version}`);
  if (rec.sensitiveHits.length) lines.push(`⚠️ 敏感词命中：${rec.sensitiveHits.join('、')}（需管理员二次确认）`);
  if (rec.issues.length) {
    lines.push(`⚠️ 格式问题：${rec.issues.join('；')}`);
    lines.push(`建议命名：【分类】-文档名称-版本号-日期-提交人`);
  } else {
    lines.push(`✅ 命名格式合规`);
  }
  lines.push(`\n已进入暂存区等待管理员管理员甲审核。`);
  return lines.join('\n');
}

/** 列出待审（管理员） */
export function listPending() {
  load();
  return state.staged.filter((r) => r.status === 'PENDING');
}

/** 查找某条（按 id 尾号或文件名包含） */
export function findPending(keyword) {
  load();
  const k = String(keyword || '').trim();
  return state.staged.find(
    (r) => r.status === 'PENDING' && (r.id === k || r.id.endsWith(k) || r.fileName.includes(k) || r.docName.includes(k)),
  );
}

/** 审核通过 → 发布到知识库 */
export function approve(id) {
  load();
  const rec = state.staged.find((r) => r.id === id && r.status === 'PENDING');
  if (!rec) return { ok: false, message: '未找到待审记录。' };
  if (!rec.category) return { ok: false, message: '分类未识别，无法发布，请先纠正命名。' };

  const entryId = `kb-${rec.category}-${rec.docName}`.replace(/\s+/g, '');
  publishEntry({
    id: entryId,
    category: rec.category,
    title: rec.docName + (rec.version ? ` ${rec.version}` : ''),
    keywords: [rec.docName, rec.categoryLabel, rec.submitter],
    text:
      `${rec.categoryLabel}：${rec.fileName}\n` +
      (rec.description ? `说明：${rec.description}\n` : '') +
      (rec.link ? `微盘链接：${rec.link}\n` : '') +
      `提交人：${rec.submitter}｜审核：通过｜来源：知识库提报`,
  });
  reload();
  rec.status = 'APPROVED';
  rec.publishedId = entryId;
  rec.reviewedAt = new Date().toISOString();
  persist();
  return { ok: true, entryId, message: `✅ 已审核通过并归入「${rec.categoryLabel}」：${rec.docName}${rec.version ? ' ' + rec.version : ''}` };
}

/** 驳回 */
export function reject(id, reason) {
  load();
  const rec = state.staged.find((r) => r.id === id && r.status === 'PENDING');
  if (!rec) return { ok: false, message: '未找到待审记录。' };
  if (!reason || !String(reason).trim()) return { ok: false, message: '驳回必须填写修改意见。' };
  rec.status = 'REJECTED';
  rec.reviewNote = String(reason).trim();
  rec.reviewedAt = new Date().toISOString();
  persist();
  return { ok: true, message: `↩️ 已驳回并反馈提交人（${rec.submitter}）：${rec.reviewNote}` };
}

/** 渲染待审列表 */
export function renderPendingList() {
  const list = listPending();
  if (!list.length) return '当前没有待审资料。';
  return (
    `📋 待审资料 ${list.length} 条：\n\n` +
    list
      .map(
        (r, i) =>
          `${i + 1}. ${r.fileName}\n   分类：${r.categoryLabel || '未识别'}｜提交人：${r.submitter}` +
          (r.sensitiveHits.length ? `\n   ⚠️ 敏感词：${r.sensitiveHits.join('、')}` : '') +
          (r.issues.length ? `\n   ⚠️ 格式：${r.issues.join('；')}` : ''),
      )
      .join('\n\n') +
    `\n\n审核：\`审核资料通过 <文件名/编号>\` 或 \`审核资料驳回 <文件名> 原因：<意见>\``
  );
}
