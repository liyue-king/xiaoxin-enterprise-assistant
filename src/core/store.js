/**
 * Xiaoxin · 方案/审核 版本存储（A 阶段轻量版，文件持久化）
 *
 * 对应《完整实施方案》§4.2 方案与商务审核、§8.4 proposal_versions / review_requests。
 * Twenty 暂无方案版本对象，先用 JSON 文件持久化，字段结构对齐方案设计，后续可平滑迁库。
 *
 * 数据结构：
 *   proposals[projectId] = [ { version, technicalSummary, estimateSummary, submitter, submitterRole, submittedAt, status } ]
 *   reviews[projectId]   = [ { version, reviewer, decision, reason, decidedAt } ]
 *   counters[projectId]  = 当前最大版本号
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', '..', 'data');
// 测试进程隔离：node --test 每个文件独立进程，用 pid 区分避免共享污染
const TEST_MODE = Boolean(process.env.NODE_TEST_CONTEXT);
const STORE_PATH = TEST_MODE
  ? join(DATA_DIR, `proposals.test.${process.pid}.json`)
  : join(DATA_DIR, 'proposals.json');

let state = { proposals: {}, reviews: {}, counters: {} };
let loaded = false;

function load() {
  if (loaded) return;
  try {
    if (existsSync(STORE_PATH)) {
      state = JSON.parse(readFileSync(STORE_PATH, 'utf8'));
      state.proposals ||= {};
      state.reviews ||= {};
      state.counters ||= {};
    }
  } catch {
    /* 损坏不阻塞 */
  }
  loaded = true;
}

function persist() {
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(STORE_PATH, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    /* 写盘失败不阻塞主流程，由调用方提示 */
  }
}

/** 测试用：重置内存状态并清理持久化文件 */
export function __resetForTest() {
  state = { proposals: {}, reviews: {}, counters: {} };
  loaded = true;
  try {
    if (existsSync(STORE_PATH)) writeFileSync(STORE_PATH, '{}', 'utf8');
  } catch {
    /* ignore */
  }
}

/** 当前最新方案版本（无则 null） */
export function latestProposal(projectId) {
  load();
  const arr = state.proposals[projectId];
  return arr && arr.length ? arr[arr.length - 1] : null;
}

/** 记录一次方案提交（版本自增），返回新版本 */
export function addProposal(projectId, { technicalSummary, estimateSummary, submitter, submitterRole }) {
  load();
  const next = (state.counters[projectId] || 0) + 1;
  state.counters[projectId] = next;
  const rec = {
    version: next,
    technicalSummary: technicalSummary || '',
    estimateSummary: estimateSummary || '',
    submitter,
    submitterRole,
    submittedAt: new Date().toISOString(),
    status: 'SUBMITTED',
  };
  state.proposals[projectId] ||= [];
  state.proposals[projectId].push(rec);
  persist();
  return rec;
}

/** 记录审核决定（approve / return），绑定版本 */
export function addReview(projectId, { version, reviewer, decision, reason }) {
  load();
  state.reviews[projectId] ||= [];
  const rec = { version, reviewer, decision, reason: reason || '', decidedAt: new Date().toISOString() };
  state.reviews[projectId].push(rec);
  // 同步方案状态
  const p = (state.proposals[projectId] || []).find((x) => x.version === version);
  if (p) p.status = decision === 'approve' ? 'APPROVED' : 'RETURNED';
  persist();
  return rec;
}

/** 某项目最近的审核意见（供退回后展示修改要求） */
export function lastReview(projectId) {
  load();
  const arr = state.reviews[projectId];
  return arr && arr.length ? arr[arr.length - 1] : null;
}

/** 方案是否具备提交/审核条件（交付物齐全判定） */
export function deliverablesComplete(projectId) {
  const p = latestProposal(projectId);
  if (!p) return false;
  // 技术全文 + 商务摘要 均需非空（§4.2 两个交付件）
  return Boolean(p.technicalSummary && p.technicalSummary.trim() && p.estimateSummary && p.estimateSummary.trim());
}

// ============================================================
// V4 §9.3 版本化方案/BOM：不可覆盖版本 + 绑定版本审核
// ============================================================
const DELIVER = ['technicalSummary', 'estimateSummary'];

/** 提交新版本（含 BOM 明细、附件引用、需求基线版本）。交付物不全不允许送审。 */
export function submitProposalVersion(projectId, { technicalSummary, estimateSummary, bom, files, baselineVersion, submitter, submitterRole }) {
  load();
  // 交付物校验（技术摘要 + 商务摘要必填；BOM 可为空数组但结构需存在）
  const missing = [];
  if (!technicalSummary || !String(technicalSummary).trim()) missing.push('技术方案摘要');
  if (!estimateSummary || !String(estimateSummary).trim()) missing.push('商务审核摘要');
  if (missing.length) return { ok: false, code: 'DELIVERABLES_MISSING', missing, message: '缺交付物：' + missing.join('、') };

  const next = (state.counters[projectId] || 0) + 1;
  state.counters[projectId] = next;
  const rec = {
    version: next,
    technicalSummary: String(technicalSummary).trim(),
    estimateSummary: String(estimateSummary).trim(),
    bom: Array.isArray(bom) ? bom : [],
    files: Array.isArray(files) ? files : [],
    baselineVersion: baselineVersion || null,
    submitter, submitterRole,
    submittedAt: new Date().toISOString(),
    status: 'SUBMITTED', // SUBMITTED | APPROVED | RETURNED | SUPERSEDED
  };
  state.proposals[projectId] ||= [];
  // 旧版本标记为被替代（保留）
  for (const old of state.proposals[projectId]) {
    if (old.status === 'SUBMITTED') old.status = 'SUPERSEDED';
  }
  state.proposals[projectId].push(rec);
  persist();
  return { ok: true, proposal: rec };
}

/** 取某项目所有版本（历史保留） */
export function listProposalVersions(projectId) {
  load();
  return (state.proposals[projectId] || []).slice();
}

/**
 * 绑定具体版本审核（V4：审核绑定版本；旧版审批不能批准新版；已处理不能重复决定）。
 * @param decision 'approve' | 'return'
 */
export function decideProposalVersion(projectId, version, { decision, reviewer, reason }) {
  load();
  const arr = state.proposals[projectId] || [];
  const p = arr.find((x) => x.version === version);
  if (!p) return { ok: false, code: 'VERSION_NOT_FOUND', message: `版本 V${version} 不存在` };
  const latest = latestProposal(projectId);
  if (latest && p.version !== latest.version) {
    return { ok: false, code: 'STALE_VERSION', message: `V${version} 已被 V${latest.version} 替代，不能审批旧版本` };
  }
  if (p.status === 'APPROVED' || p.status === 'RETURNED') {
    return { ok: false, code: 'ALREADY_DECIDED', message: `V${version} 已处理（${p.status}），不能重复决定` };
  }
  if (p.status === 'SUPERSEDED') {
    return { ok: false, code: 'SUPERSEDED', message: `V${version} 已被替代` };
  }
  if (decision === 'return' && (!reason || !String(reason).trim())) {
    return { ok: false, code: 'REASON_REQUIRED', message: '退回必须填写原因' };
  }
  p.status = decision === 'approve' ? 'APPROVED' : 'RETURNED';
  p.decidedAt = new Date().toISOString();
  p.reviewer = reviewer;
  state.reviews[projectId] ||= [];
  state.reviews[projectId].push({ version, reviewer, decision, reason: reason || '', decidedAt: p.decidedAt });
  persist();
  return { ok: true, proposal: p };
}
