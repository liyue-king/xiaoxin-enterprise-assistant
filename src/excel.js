/**
 * 小新 · Excel 导入
 *
 * 流程：解析 → 列名映射 → 逐行校验 → 预览 → 确认 → 入库
 *
 * 设计原则：
 *   ① 不编数据：Excel 里空的字段就留空，不猜
 *   ② 逐行校验：坏行挑出来说明原因，不整批失败
 *   ③ 导入前必须预览确认
 *   ④ 支持商机和项目两种表
 */
import { basename } from 'node:path';
import { createRequire } from 'node:module';
import { query } from './twenty.js';
import { createLogger } from './logger.js';
import { config } from './config.js';
import { BUSINESS_TYPES, validateProjectInfo, genProjectNumber, genProjectName } from './workflow.js';
import { makeResponse } from './core/botOutput/responseContract.js';
import { makeAction, ACTIONS } from './core/botOutput/actionRegistry.js';
import {
  stashImport as persistStashImport,
  takeImport as persistTakeImport,
  clearImport as persistClearImport,
  getImportById,
  markConfirmed,
  saveArtifact,
  listArtifactsByObject,
} from './core/collab/fileImportStore.js';

const log = createLogger(config.app.logLevel);

// xlsx 为 B 阶段可选依赖（未安装时机器人主流程仍可启动，仅 Excel 解析不可用）。
// 惰性加载：只在真正解析工作簿时 require，避免模块顶层 import 在未安装 xlsx 的环境（如测试）直接失败。
let _xlsx = null;
function loadXlsx() {
  if (_xlsx) return _xlsx;
  try {
    const require = createRequire(import.meta.url);
    _xlsx = require('xlsx');
    return _xlsx;
  } catch (err) {
    throw new Error('Excel 导入功能未启用（服务器未安装 xlsx 依赖），请联系管理员。');
  }
}

/**
 * 列名映射（容错：支持多种常见写法）
 */
const OPPORTUNITY_COLS = {
  name: ['商机名称', '项目名称', '名称', '商机', 'name'],
  company: ['客户', '客户名称', '公司', '客户名', 'company'],
  amount: ['金额', '预估金额', '报价', 'amount'],
  stage: ['阶段', '状态', 'stage'],
  closeDate: ['预计成交', '成交日期', 'closeDate'],
};

const PROJECT_COLS = {
  customer: ['客户名称', '客户', '公司'],
  businessType: ['业务类型', '类型'],
  workshop: ['车间', '应用车间', '区域', '车间/区域'],
  requirement: ['需求简述', '需求', '需求描述'],
  source: ['项目来源', '来源'],
  deliveryDate: ['交付时间', '计划交付', '计划交付时间', '交期'],
};

/** 从行里按候选列名取值 */
function pick(row, candidates) {
  for (const c of candidates) {
    for (const key of Object.keys(row)) {
      const k = String(key).trim();
      if (k === c || k.includes(c)) {
        const v = row[key];
        if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
      }
    }
  }
  return '';
}

/** 金额解析：支持「50万」「500,000」「50w」 */
function parseAmount(s) {
  if (!s) return null;
  const t = String(s).replace(/[,，\s]/g, '');
  const m = t.match(/([\d.]+)\s*(万|w|W)?/);
  if (!m) return null;
  let n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return null;
  if (m[2]) n *= 10000;
  return n;
}

/** 日期解析：支持 Excel 序列号、2026-12-15、2026/12/15 */
function parseDate(s) {
  if (!s) return null;
  if (typeof s === 'number') {
    // Excel 序列号
    const XLSX = loadXlsx();
    const d = XLSX.SSF.parse_date_code(s);
    if (d) return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
  }
  const t = String(s).trim();
  const m = t.match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  return null;
}

/**
 * 解析 Excel buffer
 * @returns {{kind:'project'|'opportunity', rows:Array, rawCount:number}}
 */
export function parseWorkbook(buffer) {
  const XLSX = loadXlsx();
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });

  if (!rows.length) throw new Error('Excel 里没有数据');

  // 判断是商机表还是项目表：看有没有「业务类型」「车间」这类项目专有列
  const first = rows[0];
  const keys = Object.keys(first).join(',');
  const isProject = /业务类型|车间|需求简述|项目来源/.test(keys);

  return { kind: isProject ? 'project' : 'opportunity', rows, rawCount: rows.length };
}

/** 把 Excel 行转成项目对象并校验 */
function toProjectDraft(row) {
  return {
    customer: pick(row, PROJECT_COLS.customer),
    businessType: pick(row, PROJECT_COLS.businessType),
    workshop: pick(row, PROJECT_COLS.workshop),
    requirement: pick(row, PROJECT_COLS.requirement),
    source: pick(row, PROJECT_COLS.source),
    deliveryDate: parseDate(pick(row, PROJECT_COLS.deliveryDate)),
  };
}

/** 把 Excel 行转成商机对象 */
function toOpportunityDraft(row) {
  return {
    name: pick(row, OPPORTUNITY_COLS.name),
    company: pick(row, OPPORTUNITY_COLS.company),
    amount: parseAmount(pick(row, OPPORTUNITY_COLS.amount)),
    stage: pick(row, OPPORTUNITY_COLS.stage),
    closeDate: parseDate(pick(row, OPPORTUNITY_COLS.closeDate)),
  };
}

/**
 * 预检：逐行校验，分出好行和坏行
 */
export function precheck(kind, rows) {
  const good = [];
  const bad = [];

  rows.forEach((row, i) => {
    const lineNo = i + 2; // Excel 第 1 行是表头

    if (kind === 'project') {
      const d = toProjectDraft(row);
      const v = validateProjectInfo(d);
      if (!d.customer && !d.requirement) {
        bad.push({ lineNo, reason: '空行或全部字段为空', data: d });
        return;
      }
      if (!v.ok) {
        bad.push({ lineNo, reason: `缺 ${v.missing.join('、')}`, data: d });
        return;
      }
      if (!BUSINESS_TYPES[d.businessType]) {
        bad.push({
          lineNo,
          reason: `业务类型「${d.businessType}」不认识（应为：${Object.keys(BUSINESS_TYPES).join('/')}）`,
          data: d,
        });
        return;
      }
      good.push({ lineNo, data: d });
    } else {
      const d = toOpportunityDraft(row);
      if (!d.name) {
        bad.push({ lineNo, reason: '缺商机名称', data: d });
        return;
      }
      good.push({ lineNo, data: d });
    }
  });

  return { good, bad };
}

/** 渲染预览 */
export function renderPreview(kind, precheckResult, filename) {
  const { good, bad } = precheckResult;
  const kindName = kind === 'project' ? '项目' : '商机';

  let out = `📄 **${filename}**\n\n`;
  out += `识别为 **${kindName}** 表\n`;
  out += `可导入 **${good.length}** 条`;
  if (bad.length) out += `，有问题 **${bad.length}** 条`;
  out += `\n\n`;

  if (good.length) {
    out += `**前 3 条预览：**\n`;
    good.slice(0, 3).forEach((g, i) => {
      if (kind === 'project') {
        out +=
          `${i + 1}. ${g.data.customer} · ${g.data.businessType} · ${g.data.workshop}\n` +
          `   ${g.data.requirement} | ${g.data.source} | ${g.data.deliveryDate}\n`;
      } else {
        const amt = g.data.amount ? `${(g.data.amount / 10000).toFixed(1)} 万` : '未填金额';
        out += `${i + 1}. ${g.data.name}\n   ${g.data.company || '未填客户'} · ${amt} · ${g.data.stage || '未填阶段'}\n`;
      }
    });
    out += '\n';
  }

  if (bad.length) {
    out += `**有问题的行（会跳过）：**\n`;
    bad.slice(0, 5).forEach((b) => {
      out += `· 第 ${b.lineNo} 行：${b.reason}\n`;
    });
    if (bad.length > 5) out += `· …还有 ${bad.length - 5} 行\n`;
    out += '\n';
  }

  out += `确认导入请回复 **确认导入**，取消回复 **取消**。`;
  return out;
}

/** 原始行摘要（用于结构卡「前3条预览摘要」，keyname=序号 value=关键列，纯中文、无英文键）。 */
function rawRowBrief(row, kind) {
  // 用列名映射挑出关键列；挑不到则取前两个非空单元格
  const parts = [];
  if (kind === 'project') {
    const customer = pick(row, PROJECT_COLS.customer);
    const bt = pick(row, PROJECT_COLS.businessType);
    const ws = pick(row, PROJECT_COLS.workshop);
    if (customer) parts.push(customer);
    if (bt) parts.push(bt);
    if (ws) parts.push(ws);
  } else {
    const name = pick(row, OPPORTUNITY_COLS.name);
    const company = pick(row, OPPORTUNITY_COLS.company);
    const amount = pick(row, OPPORTUNITY_COLS.amount);
    if (name) parts.push(name);
    if (company) parts.push(company);
    if (amount) parts.push(amount);
  }
  if (!parts.length) {
    for (const key of Object.keys(row)) {
      const v = String(row[key] ?? '').trim();
      if (v) parts.push(v);
      if (parts.length >= 2) break;
    }
  }
  return parts.join(' · ');
}

/**
 * 渲染结构化导入确认卡（C16）：返回 BotResponse(detail)，复用 makeResponse 横排键值卡。
 * @param {string} kind project|opportunity
 * @param {{good:Array,bad:Array,duplicate?:Array}} precheckResult
 * @param {string} filename
 * @param {{batchId:string, errorArtifactId?:string}} opts
 * @returns {object} BotResponse
 */
export function renderPreviewCard(kind, precheckResult, filename, opts = {}) {
  const { good = [], bad = [], duplicate = [] } = precheckResult || {};
  const { batchId = '' } = opts;
  const kindName = kind === 'project' ? '项目' : '商机';
  const cleanName = basename(String(filename || '未命名文件'));

  const summary = `识别为${kindName}表：有效 ${good.length} 行｜错误 ${bad.length} 行｜重复 ${duplicate.length} 行`;

  const fields = [
    { label: '文件名', after: cleanName },
    { label: '识别类型', after: `${kindName}表` },
    { label: '有效行', after: String(good.length) },
    { label: '错误行', after: String(bad.length) },
    { label: '重复行', after: String(duplicate.length) },
  ];
  // 前 3 条预览摘要：keyname(序号) / value(关键列)；不露内部 ID/英文键
  good.slice(0, 3).forEach((g, i) => {
    const row = g && g.data ? g.data : g;
    const brief = rawRowBrief(row, kind);
    if (brief) fields.push({ label: `预览 ${i + 1}`, after: brief });
  });

  const actions = [];
  // 确认导入：带 batchId token（dispatcher 已有 confirm_import handler）
  if (batchId) {
    actions.push(makeAction(ACTIONS.CONFIRM_IMPORT, { objectType: 'file_import', objectId: batchId, requestId: batchId }));
    actions.push(makeAction(ACTIONS.DOWNLOAD_ERRORS, { objectType: 'file_import', objectId: batchId, requestId: batchId }));
  }

  return makeResponse({
    kind: 'detail',
    status: 'awaiting_confirmation',
    title: `📄 ${cleanName}`,
    summary,
    fields,
    actions,
  });
}

/** 把 bad 行拼成错误清单 CSV（含行号 + 原因 + 原行关键列摘要）。 */
export function buildErrorCsv(bad = [], kind = 'project') {
  const header = ['行号', '原因', '原行摘要'];
  const esc = (v) => {
    const s = String(v == null ? '' : v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [header.map(esc).join(',')];
  for (const b of bad) {
    const summary = b?.data ? rawRowBrief(b.data, kind) : '';
    lines.push([b?.lineNo ?? '', b?.reason ?? '', summary].map(esc).join(','));
  }
  // 加 BOM，便于 Excel 正确识别 UTF-8 中文
  return '\ufeff' + lines.join('\r\n');
}

/** 为导入批次生成错误清单 artifact（若无错误行也生成一份空表便于核对）。 */
export function createErrorListArtifact(batchId, filename, kind, bad = [], ownerUserid = '') {
  try {
    const csv = buildErrorCsv(bad, kind);
    const cleanName = basename(String(filename || '导入'));
    const art = saveArtifact({
      kind: 'import_error_csv',
      filename: `${cleanName}_错误清单.csv`,
      mime: 'text/csv; charset=utf-8',
      buffer: Buffer.from(csv, 'utf8'),
      ownerUserid,
      objectType: 'file_import',
      objectId: batchId,
    });
    return art;
  } catch (err) {
    log.warn(`生成错误清单失败：${err.message}`);
    return null;
  }
}

/** 暂存（写 file_imports 表，重启不丢；按 userid+chatid+message 绑定）。返回 batchId。 */
export function stashImport(userid, payload = {}) {
  return persistStashImport({
    userid,
    chatid: payload.chatid || '',
    messageId: payload.messageId || payload.message_id || '',
    filename: payload.filename || '',
    kind: payload.kind || '',
    good: payload.good || [],
    bad: payload.bad || [],
    duplicate: payload.duplicate || [],
  });
}

/** 取出（按 userid+chatid 查未过期且 status=pending；兼容旧调用 chatid 缺省用 userid 兜底）。 */
export function takeImport(userid, opts = {}) {
  return persistTakeImport(userid, opts);
}

/** 按 batchId 取（confirm_import / 下载错误清单用）。 */
export function getImport(batchId) {
  return getImportById(batchId);
}

export function clearImport(userid, opts = {}) {
  persistClearImport(userid, opts);
}

/** 标记批次已确认（幂等）。 */
export function confirmImportBatch(batchId) {
  markConfirmed(batchId);
}

/** 列出某批次已生成的产物（如错误清单）。 */
export function artifactsForBatch(batchId) {
  return listArtifactsByObject('file_import', batchId);
}

/** 查找客户 ID */
async function findCompanyId(name) {
  if (!name) return null;
  try {
    const d = await query(
      `query($kw: String!){ companies(first:1, filter:{ name:{ like: $kw } }){ edges{ node{ id } } } }`,
      { kw: `%${name}%` },
    );
    return d.companies.edges[0]?.node.id ?? null;
  } catch {
    return null;
  }
}

/** 创建客户（如果不存在） */
async function ensureCompany(name) {
  if (!name) return null;
  const existing = await findCompanyId(name);
  if (existing) return existing;
  try {
    const d = await query(
      `mutation($data: CompanyCreateInput!){ createCompany(data: $data){ id } }`,
      { data: { name } },
    );
    return d.createCompany.id;
  } catch (err) {
    log.warn(`建客户失败 ${name}: ${err.message}`);
    return null;
  }
}

/** 真正导入 */
export async function doImport(user, kind, good) {
  let created = 0;
  const errors = [];

  if (kind === 'project') {
    for (const g of good) {
      try {
        const companyId = await ensureCompany(g.data.customer);
        const projectNumber = await genProjectNumber();
        const seq = parseInt(projectNumber.split('-').pop(), 10);
        const name = genProjectName(g.data.customer, g.data.businessType, g.data.workshop, seq);

        await query(
          `mutation($data: ProjectCreateInput!){
             createProject(data: $data){ id }
           }`,
          {
            data: {
              name,
              projectNumber,
              businessType: BUSINESS_TYPES[g.data.businessType],
              workshop: g.data.workshop,
              requirement: g.data.requirement,
              source: g.data.source,
              deliveryDate: new Date(`${g.data.deliveryDate}T10:00:00`).toISOString(),
              stage: 'COLLECTING',
              companyId: companyId || undefined,
            },
          },
        );
        created += 1;
      } catch (err) {
        errors.push({ lineNo: g.lineNo, error: err.message });
      }
    }
  } else {
    for (const g of good) {
      try {
        const companyId = await ensureCompany(g.data.company);
        await query(
          `mutation($data: OpportunityCreateInput!){
             createOpportunity(data: $data){ id }
           }`,
          {
            data: {
              name: g.data.name,
              stage: g.data.stage || 'LEAD',
              amount: g.data.amount
                ? { amountMicros: Math.round(g.data.amount * 1_000_000), currencyCode: 'CNY' }
                : undefined,
              companyId: companyId || undefined,
            },
          },
        );
        created += 1;
      } catch (err) {
        errors.push({ lineNo: g.lineNo, error: err.message });
      }
    }
  }

  log.info(`[Excel导入] ${user.name} 导入 ${created} 条${kind === 'project' ? '项目' : '商机'}`);
  return { created, errors };
}

/**
 * 渲染导入结果（结构化）：返回 BotResponse(detail)。
 * 成功「已导入 N 条，跳过 M 条」+ fields + actions=open 商机/项目列表。
 * @param {string} kind
 * @param {{created:number, errors:Array, skipped?:number, filename?:string}} result
 * @param {{batchId?:string}} [opts]
 */
export function renderImportResult(kind, result, opts = {}) {
  const kindName = kind === 'project' ? '项目' : '商机';
  const created = Number(result?.created || 0);
  const errors = Array.isArray(result?.errors) ? result.errors : [];
  const skipped = result?.skipped != null ? Number(result.skipped) : errors.length;
  const status = created > 0 ? 'ok' : 'failed';

  const summary = created > 0
    ? `已导入 ${created} 条，跳过 ${skipped} 条`
    : `未导入任何${kindName}（跳过 ${skipped} 条）`;

  const fields = [
    { label: '导入对象', after: `${kindName}表` },
    { label: '成功', after: `${created} 条` },
    { label: '跳过', after: `${skipped} 条` },
  ];
  if (errors.length) {
    const reason = errors.slice(0, 3).map((e) => `第 ${e.lineNo} 行：${e.error}`).join('；');
    fields.push({ label: '失败示例', after: reason });
  }

  const openAction = kind === 'project'
    ? makeAction(ACTIONS.OPEN_PROJECT, { objectType: 'project', objectId: opts.batchId || 'list' })
    : makeAction(ACTIONS.OPEN_OPPORTUNITY, { objectType: 'opportunity', objectId: opts.batchId || 'list' });

  return makeResponse({
    kind: 'detail',
    status,
    title: created > 0 ? `✅ ${kindName}导入完成` : `⚠️ ${kindName}导入未完成`,
    summary,
    fields,
    actions: [openAction],
  });
}

/** 旧纯文本版本（保留给需要字符串的旧调用/测试）。 */
export function renderImportResultText(kind, result) {
  const kindName = kind === 'project' ? '项目' : '商机';
  let out = `✅ 已导入 **${result.created}** 条${kindName}`;
  if (result.errors?.length) {
    out += `\n\n⚠️ ${result.errors.length} 条失败：\n`;
    out += result.errors.slice(0, 5).map((e) => `· 第 ${e.lineNo} 行：${e.error}`).join('\n');
  }
  out += `\n\n说「商机」或「项目」可以查看。`;
  return out;
}
