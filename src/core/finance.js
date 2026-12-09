/**
 * Xiaoxin · 财务与研发交付协作（对应《完整实施方案》§5.8 财务控制台、§5.6 研发控制台、R17）
 *
 * 财务台账：合同核对、待开票、待收款、资料缺项。字段含客户法定名称、合同号、
 * 已批准合同金额、开票主体/税号、账期、付款节点、凭证。仅财务/管理员可记录；
 * 金额类对研发/方案岗位屏蔽（由 authz 输出裁剪兜底）。
 *
 * 本阶段仅协同记录，不直连网银付款、不自动开票（§5.8 边界）。
 *
 * 存储：data/finance.json。金额统一按「元」存字符串/数字，前端展示。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { canDoAction, canReadField } from './authz.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', '..', 'data');
const TEST_MODE = Boolean(process.env.NODE_TEST_CONTEXT);
const STORE_PATH = TEST_MODE
  ? join(DATA_DIR, `finance.test.${process.pid}.json`)
  : join(DATA_DIR, 'finance.json');

let state = { records: [], seq: 0 };
let loaded = false;
function load() {
  if (loaded) return;
  try {
    if (existsSync(STORE_PATH)) state = { records: [], seq: 0, ...JSON.parse(readFileSync(STORE_PATH, 'utf8')) };
  } catch {
    state = { records: [], seq: 0 };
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
export function __resetFinanceForTest() {
  state = { records: [], seq: 0 };
  loaded = true;
  try {
    if (existsSync(STORE_PATH)) writeFileSync(STORE_PATH, '{"records":[],"seq":0}', 'utf8');
  } catch {
    /* ignore */
  }
}

// 状态：contract核对 → 待开票 → 待收款 → 已收款
const STATUS_LABEL = {
  CONTRACT_CHECK: '合同核对',
  TO_INVOICE: '待开票',
  TO_RECEIVE: '待收款',
  RECEIVED: '已收款',
};

export function code2label(s) {
  return STATUS_LABEL[s] || s;
}

/**
 * 登记/更新财务记录（仅 finance/admin）。
 * @param input { projectId, projectNumber, projectName, customer, contractNo, amount, taxNo, paymentTerms, node, note }
 */
export function upsertFinance(user, input) {
  load();
  if (!canDoAction(user, 'finance.record')) {
    return { ok: false, message: '⛔ 只有财务经理/管理员可登记财务记录。' };
  }
  const key = input.projectNumber || input.projectId;
  if (!key) return { ok: false, message: '请指定项目（编号或名称）。' };
  let rec = state.records.find((r) => (r.projectNumber || r.projectId) === key);
  if (!rec) {
    rec = {
      id: `fin-${Date.now()}-${++state.seq}`,
      projectNumber: input.projectNumber || null,
      projectId: input.projectId || null,
      projectName: input.projectName || null,
      customer: input.customer || '',
      contractNo: '',
      amount: '',
      taxNo: '',
      paymentTerms: '',
      node: '',
      note: '',
      status: 'CONTRACT_CHECK',
      invoiceNo: '',
      receivedAt: '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    state.records.push(rec);
  }
  for (const f of ['customer', 'contractNo', 'amount', 'taxNo', 'paymentTerms', 'node', 'note']) {
    if (input[f] !== undefined && input[f] !== '') rec[f] = String(input[f]).trim();
  }
  rec.updatedAt = new Date().toISOString();
  // 有合同号+金额 → 可进入待开票
  if (rec.status === 'CONTRACT_CHECK' && rec.contractNo && rec.amount) rec.status = 'TO_INVOICE';
  persist();
  return { ok: true, rec, message: `✅ 财务记录已更新（${rec.projectName || rec.projectNumber}）状态：${code2label(rec.status)}` };
}

/** 开票登记（→待收款） */
export function markInvoiced(user, key, invoiceNo) {
  load();
  if (!canDoAction(user, 'finance.record')) return { ok: false, message: '⛔ 只有财务/管理员可登记开票。' };
  const rec = findRecord(key);
  if (!rec) return { ok: false, message: '未找到该项目财务记录，请先登记合同。' };
  rec.invoiceNo = String(invoiceNo || '').trim() || rec.invoiceNo || '已开票';
  rec.status = 'TO_RECEIVE';
  rec.updatedAt = new Date().toISOString();
  persist();
  return { ok: true, rec, message: `✅ 已登记开票（${rec.invoiceNo}），进入待收款。` };
}

/** 收款确认（→已收款） */
export function markReceived(user, key) {
  load();
  if (!canDoAction(user, 'finance.record')) return { ok: false, message: '⛔ 只有财务/管理员可确认收款。' };
  const rec = findRecord(key);
  if (!rec) return { ok: false, message: '未找到该项目财务记录。' };
  rec.status = 'RECEIVED';
  rec.receivedAt = new Date().toISOString().slice(0, 10);
  rec.updatedAt = new Date().toISOString();
  persist();
  return { ok: true, rec, message: `✅ 已确认收款（${rec.receivedAt}）。应收到账以财务确认为准，不凭聊天认定。` };
}

export function findRecord(key) {
  load();
  const k = String(key || '').trim();
  return state.records.find(
    (r) =>
      r.projectNumber === k ||
      r.projectId === k ||
      (r.projectName && r.projectName.includes(k)) ||
      (r.customer && r.customer.includes(k)),
  );
}

export function listByStatus(status) {
  load();
  return state.records.filter((r) => r.status === status);
}

/** 渲染财务台账（按岗位裁剪金额） */
export function renderLedger(user, key) {
  if (!canDoAction(user, 'finance.view')) return '⛔ 无权查看财务台账。';
  const rec = key ? findRecord(key) : null;
  const records = rec ? [rec] : state.records;
  if (!records.length) return key ? '未找到该项目财务记录。' : '暂无财务记录。';
  const showAmount = canReadField(user, 'project.quotation') || canDoAction(user, 'finance.record');
  return (
    `💰 财务台账${rec ? `（${rec.projectName || rec.projectNumber}）` : ` 共 ${records.length} 条`}：\n\n` +
    records
      .map(
        (r, i) =>
          `${i + 1}. ${r.projectName || r.projectNumber || '-'}\n` +
          `   状态：${code2label(r.status)}｜合同号：${r.contractNo || '—'}` +
          (showAmount ? `｜金额：${r.amount || '—'}` : '｜金额：**已屏蔽**') +
          `\n   客户：${r.customer || '—'}｜账期：${r.paymentTerms || '—'}｜开票号：${r.invoiceNo || '—'}`,
      )
      .join('\n\n')
  );
}

/** 队列视图：待开票 / 待收款 / 合同核对 / 资料缺项 */
export function renderQueue(user, which) {
  if (!canDoAction(user, 'finance.view')) return '⛔ 无权查看。';
  if (which === '资料缺项') {
    load();
    const incomplete = state.records.filter((r) => !r.contractNo || !r.amount || !r.taxNo);
    if (!incomplete.length) return '✅ 没有资料缺项的财务记录。';
    return (
      `📋 资料缺项 ${incomplete.length} 条：\n` +
      incomplete
        .map((r) => `· ${r.projectName || r.projectNumber}：缺 ${[!r.contractNo && '合同号', !r.amount && '金额', !r.taxNo && '税号'].filter(Boolean).join('、')}`)
        .join('\n')
    );
  }
  const map = { 待开票: 'TO_INVOICE', 待收款: 'TO_RECEIVE', 合同核对: 'CONTRACT_CHECK', 已收款: 'RECEIVED' };
  const status = map[which];
  const list = listByStatus(status);
  if (!list.length) return `✅ 没有「${which}」的记录。`;
  const showAmount = canDoAction(user, 'finance.record');
  return (
    `📋 ${which}（${list.length}）：\n` +
    list
      .map((r) => `· ${r.projectName || r.projectNumber}｜客户 ${r.customer || '—'}` + (showAmount ? `｜${r.amount || '—'}` : ''))
      .join('\n')
  );
}
