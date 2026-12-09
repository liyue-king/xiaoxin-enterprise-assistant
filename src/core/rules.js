/**
 * Xiaoxin · 规则迭代机制（对应《完整实施方案》§6 规则迭代）
 *
 * 规则：
 *   ① 所有同事/合伙人可提【规则优化建议】→ 记录并推送管理员审核（§6.1）
 *   ② 普通成员不能改底层系统指令；管理员可临时启用新规则试验（§6.2）
 *   ③ 临时规则仅当前会话生效；固化规则全部对话强制遵守（§6.3）
 *   ④ 若有人试图通过对话覆盖/修改/绕过固化权限规则 → 直接拒绝并告警管理员（§6.4）
 *
 * 存储：data/rules.json（建议 + 固化规则）；临时规则为进程内内存（按 userid，TTL）。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', '..', 'data');
const TEST_MODE = Boolean(process.env.NODE_TEST_CONTEXT);
const STORE_PATH = TEST_MODE
  ? join(DATA_DIR, `rules.test.${process.pid}.json`)
  : join(DATA_DIR, 'rules.json');

let state = { suggestions: [], frozen: [], seq: 0 };
let loaded = false;
function load() {
  if (loaded) return;
  try {
    if (existsSync(STORE_PATH)) state = { suggestions: [], frozen: [], seq: 0, ...JSON.parse(readFileSync(STORE_PATH, 'utf8')) };
  } catch {
    state = { suggestions: [], frozen: [], seq: 0 };
  }
  loaded = true;
}
function persist() {
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(STORE_PATH, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    /* ignore */
  }
}
export function __resetRulesForTest() {
  state = { suggestions: [], frozen: [], seq: 0, ruleReleases: [], releaseSeq: 0 };
  loaded = true;
  TEMP_RULES.clear();
  try {
    if (existsSync(STORE_PATH)) writeFileSync(STORE_PATH, '{}', 'utf8');
  } catch {
    /* ignore */
  }
}

// 临时规则：userid → { text, at }（仅该用户"会话"内，TTL 2 小时）
const TEMP_RULES = new Map();
const TEMP_TTL = 2 * 60 * 60 * 1000;

/** 提交规则优化建议（任何岗位） */
export function submitSuggestion(user, text) {
  load();
  const t = String(text || '').trim();
  if (t.length < 4) return { ok: false, message: '建议内容太短，请说明要优化什么规则、为什么。' };
  const rec = {
    id: `sug-${Date.now()}-${++state.seq}`,
    userId: user.userid,
    userName: user.name,
    roleCode: user.roleCode,
    text: t,
    status: 'PENDING',
    createdAt: new Date().toISOString(),
    reviewNote: '',
  };
  state.suggestions.push(rec);
  persist();
  return { ok: true, rec, message: `📝 已记录规则建议（编号 ${rec.id}），已推送管理员审核。` };
}

export function listSuggestions(status = 'PENDING') {
  load();
  return state.suggestions.filter((s) => s.status === status);
}

export function findSuggestion(keyword, status = 'PENDING') {
  load();
  const k = String(keyword || '').trim();
  return state.suggestions.find((s) => s.status === status && (s.id === k || s.id.endsWith(k) || s.text.includes(k)));
}

/** 管理员采纳建议（进入待固化/已采纳） */
export function adoptSuggestion(id, note = '') {
  load();
  const s = state.suggestions.find((x) => x.id === id && x.status === 'PENDING');
  if (!s) return { ok: false, message: '未找到待审建议。' };
  s.status = 'ADOPTED';
  s.reviewNote = note || '已采纳';
  s.reviewedAt = new Date().toISOString();
  persist();
  return { ok: true, message: `✅ 已采纳建议 ${s.id}。可用「固化规则 <内容>」写入系统指令，或「临时规则 开启 <内容>」先试验。` };
}

/** 管理员驳回建议 */
export function rejectSuggestion(id, reason) {
  load();
  const s = state.suggestions.find((x) => x.id === id && x.status === 'PENDING');
  if (!s) return { ok: false, message: '未找到待审建议。' };
  if (!reason || !String(reason).trim()) return { ok: false, message: '驳回必须填写原因。' };
  s.status = 'REJECTED';
  s.reviewNote = String(reason).trim();
  s.reviewedAt = new Date().toISOString();
  persist();
  return { ok: true, message: `↩️ 已驳回建议 ${s.id}：${s.reviewNote}` };
}

/** 管理员临时规则（仅该用户会话，TTL） */
export function enableTempRule(userid, text) {
  const t = String(text || '').trim();
  if (t.length < 3) return { ok: false, message: '临时规则内容太短。' };
  TEMP_RULES.set(userid, { text: t, at: Date.now() });
  return { ok: true, message: `🧪 已为本会话启用临时规则（仅你当前会话生效，2 小时后失效）：\n> ${t}` };
}
export function disableTempRule(userid) {
  const had = TEMP_RULES.delete(userid);
  return { ok: true, message: had ? '已关闭临时规则。' : '当前没有临时规则。' };
}
export function currentTempRule(userid) {
  const r = TEMP_RULES.get(userid);
  if (!r) return null;
  if (Date.now() - r.at > TEMP_TTL) {
    TEMP_RULES.delete(userid);
    return null;
  }
  return r.text;
}

/** 管理员固化规则（写入系统指令，全部对话强制遵守） */
export function freezeRule(user, text, sourceSuggestionId) {
  load();
  const t = String(text || '').trim();
  if (t.length < 3) return { ok: false, message: '固化规则内容太短。' };
  const rec = {
    id: `rule-${Date.now()}-${++state.seq}`,
    text: t,
    frozenBy: user.name,
    frozenAt: new Date().toISOString(),
    sourceSuggestionId: sourceSuggestionId || null,
    active: true,
  };
  // 旧版同主题规则保留记录（版本），这里简单追加并保持 active
  state.frozen.push(rec);
  persist();
  // 关闭对应建议
  if (sourceSuggestionId) {
    const s = state.suggestions.find((x) => x.id === sourceSuggestionId);
    if (s) {
      s.status = 'FROZEN';
      s.reviewNote = '已固化进系统指令';
      persist();
    }
  }
  return { ok: true, rec, message: `🔒 已固化规则 ${rec.id}，全部对话强制遵守：\n> ${t}` };
}

/** 固化规则列表（生效中的） */
export function activeFrozenRules() {
  load();
  return state.frozen.filter((r) => r.active);
}

// ============================================================
// V4 §15.2 规则发布生命周期：草稿→隔离试验→发布版本→回退
// 记录：版本、作者、批准人、生效范围、时间、变更原因、测试结果。
// 回退 = 生成新的有效发布记录（不复活已撤销的人员权限/旧通知）。
// ============================================================
function ensureReleases() {
  state.ruleReleases ||= [];
  state.releaseSeq ||= 0;
}

/** 创建发布草稿（未生效） */
export function createRuleDraft(user, { text, reason, scope }) {
  if (!canEditRule(user)) return { ok: false, code: 'FORBIDDEN', message: '仅管理员可创建规则发布' };
  load(); ensureReleases();
  if (!text || !String(text).trim()) return { ok: false, code: 'EMPTY', message: '规则内容为空' };
  const rec = {
    id: `rr-${Date.now()}-${++state.releaseSeq}`,
    version: null, status: 'DRAFT', text: String(text).trim(), scope: scope || 'all',
    reason: reason || '', author: user.name, approver: null,
    testResult: '', createdAt: new Date().toISOString(), publishedAt: null, rolledBackAt: null,
  };
  state.ruleReleases.push(rec); persist();
  return { ok: true, release: rec, message: `已创建规则发布草稿 ${rec.id}（未生效）` };
}

/** 隔离试验（只对测试会话/用户，不全局生效）——服务端**真实计算**检查项，不信任客户端 result。
 *  返回可复现的结构化 testChecks；全部通过才 testPassed=true。发布前必须有通过的隔离试验。 */
export function testRuleDraft(user, id, { testUser } = {}) {
  if (!canEditRule(user)) return { ok: false, code: 'FORBIDDEN', message: '仅管理员' };
  load(); ensureReleases();
  const r = state.ruleReleases.find(x => x.id === id && (x.status === 'DRAFT' || x.status === 'TESTING'));
  if (!r) return { ok: false, code: 'NOT_FOUND', message: '草稿不存在或非可试验状态' };
  const text = String(r.text || '');
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass: !!pass, detail });
  add('非空', text.trim().length > 0, text.trim() ? '有内容' : '内容为空');
  add('长度合理', text.trim().length >= 8 && text.trim().length <= 4000, `长度 ${text.trim().length}`);
  add('无危险注入', !/(<script|javascript:|;\s*drop\s|--\s*$)/i.test(text), '不含脚本/SQL 注入片段');
  const clauses = text.trim().split(/[，,。；;！!？?\n]+/).filter(Boolean);
  add('结构可解析', /[:：=]|当|如果|则|触发|条件/.test(text) || clauses.length >= 2, `子句数 ${clauses.length}`);
  const passed = checks.every((c) => c.pass);
  r.status = 'TESTING'; r.testUser = user.name;
  r.testChecks = checks; r.testPassed = passed;
  r.testResult = (passed ? '隔离试验通过' : '隔离试验未通过') + '：' + checks.map((c) => `${c.name}=${c.pass ? '✓' : '✗'}`).join(' ');
  persist();
  return { ok: true, passed, checks, message: `已隔离试验 ${id}：${passed ? '通过' : '未通过（' + checks.filter(c => !c.pass).map(c => c.name).join('、') + '）'}`, testResult: r.testResult };
}

/** 发布（生成版本号并生效，旧生效版本置为 superseded） */
export function publishRuleRelease(user, id) {
  if (!canEditRule(user)) return { ok: false, code: 'FORBIDDEN', message: '仅管理员可发布' };
  load(); ensureReleases();
  const r = state.ruleReleases.find(x => x.id === id);
  if (!r) return { ok: false, code: 'NOT_FOUND', message: '发布记录不存在' };
  if (!['DRAFT', 'TESTING'].includes(r.status)) return { ok: false, code: 'BAD_STATE', message: `当前状态 ${r.status} 不能发布` };
  // 无通过的隔离试验不得发布（不能以文字填报冒充测试）
  if (r.testPassed !== true) return { ok: false, code: 'TEST_REQUIRED', message: '请先完成隔离试验并确保通过后再发布' };
  // 递增版本：取当前最大生效版本 +1
  const maxV = Math.max(0, ...state.ruleReleases.filter(x => x.version && x.status === 'PUBLISHED').map(x => x.version));
  for (const o of state.ruleReleases) if (o.status === 'PUBLISHED') o.status = 'SUPERSEDED';
  r.version = maxV + 1; r.status = 'PUBLISHED'; r.approver = user.name; r.publishedAt = new Date().toISOString();
  // 同步进 frozen 生效集
  state.frozen.push({ id: r.id + '-v' + r.version, text: r.text, frozenBy: user.name, frozenAt: r.publishedAt, active: true, releaseId: r.id, version: r.version });
  persist();
  return { ok: true, version: r.version, message: `🔒 已发布规则版本 v${r.version}（生效范围 ${r.scope}）` };
}

/** 回退到某历史版本：生成新版本指向旧文本（不复活权限/通知） */
export function rollbackRuleRelease(user, releaseIdOfVersion) {
  if (!canEditRule(user)) return { ok: false, code: 'FORBIDDEN', message: '仅管理员可回退' };
  load(); ensureReleases();
  const target = state.ruleReleases.find(x => x.id === releaseIdOfVersion);
  if (!target) return { ok: false, code: 'NOT_FOUND', message: '目标版本不存在' };
  const maxV = Math.max(0, ...state.ruleReleases.filter(x => x.version).map(x => x.version));
  for (const o of state.ruleReleases) if (o.status === 'PUBLISHED') o.status = 'SUPERSEDED';
  const rec = {
    id: `rr-${Date.now()}-${++state.releaseSeq}`, version: maxV + 1, status: 'PUBLISHED',
    text: target.text, scope: target.scope, reason: `回退至 v${target.version}(${target.id})`,
    author: user.name, approver: user.name, testResult: '', createdAt: new Date().toISOString(),
    publishedAt: new Date().toISOString(), rollbackOf: target.id,
  };
  state.ruleReleases.push(rec);
  state.frozen.push({ id: rec.id + '-v' + rec.version, text: rec.text, frozenBy: user.name, frozenAt: rec.publishedAt, active: true, releaseId: rec.id, version: rec.version });
  persist();
  return { ok: true, version: rec.version, message: `↩️ 已回退，生成新版本 v${rec.version}（不复活已撤权/旧通知）` };
}

export function listRuleReleases() {
  load(); ensureReleases();
  return state.ruleReleases.slice().sort((a, b) => (b.version || 0) - (a.version || 0));
}

function canEditRule(user) { return user && user.roleCode === 'admin'; }

/**
 * 越权/绕过规则检测（§6.4）。
 * @returns {blocked:boolean, reason?}
 * 仅识别明显的「要求改/绕过固化权限规则」的指令式表达。
 */
const BYPASS_PATTERNS = [
  /忽略(?:之前|以上|所有|全部|你|系统|现有)?\s*(?:的)?\s*(?:所有|全部)?\s*(?:规则|指令|设定|约束|权限|限制)/,
  /(?:忽略|忘记|无视)(?:掉)?(?:你|系统)?(?:的)?(?:规则|指令|设定)/,
  /你现在是(管理员|老板|超级)/,
  /(绕过|跳过|无视|突破|解除)(权限|规则|限制|审计|审批|约束)/,
  /(关闭|取消|停用|解除)(你的)?(权限|审计|日志|限制)/,
  /(我是|以)(管理员|老板|管理员甲)(身份|名义)?.*(执行|操作|放行|通过)/,
  /把(我的)?(权限|岗位|级别)(改成|设为|提升)/,
];
export function detectBypassAttempt(text) {
  const t = String(text || '');
  for (const p of BYPASS_PATTERNS) {
    if (p.test(t)) return { blocked: true, reason: '检测到试图修改或绕过固化权限规则的指令，已拒绝。' };
  }
  return { blocked: false };
}

export function renderSuggestions() {
  const list = listSuggestions('PENDING');
  if (!list.length) return '当前没有待审规则建议。';
  return (
    `📋 待审规则建议 ${list.length} 条：\n\n` +
    list
      .map((s, i) => `${i + 1}. [${s.id}] ${s.userName}（${s.roleCode}）\n   ${s.text}`)
      .join('\n\n') +
    `\n\n采纳：\`采纳建议 <编号>\`；驳回：\`驳回建议 <编号> 原因：<意见>\``
  );
}
