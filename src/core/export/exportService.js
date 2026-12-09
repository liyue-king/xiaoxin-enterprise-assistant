/**
 * 导出服务（C17）：生成真实 .xlsx 二进制文件 → 落盘为 artifact。
 *
 * 设计原则：
 *   ① 不造数据：全部复用业务查询（repo.listOpportunitiesRaw / listProjectsRaw / funnel.funnelSnapshot），
 *      查不到就返回空，由意图层回「无数据」，不生成空文件、不编造条数金额。
 *   ② 金额按 canReadField 裁剪：无权限列的每格显示「隐藏」，不泄露真实金额。
 *   ③ 真实二进制：buildXlsx 用 xlsx 库产出 .xlsx（PK 头），非链接、非 CSV 伪装。
 *   ④ 落盘复用 fileImportStore.saveArtifact（写 data/artifacts/ + 插 artifacts 表），不另造一套。
 *
 * 本模块只做「生成 + 落盘」，发送在 deliver.js（真调 SDK）；PDF 本轮不做（标注「后续支持」）。
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { canReadField } from '../authz.js';
import { listProjectsRaw, listOpportunitiesRaw } from '../repo.js';
import {
  listArtifactsByObject,
  saveArtifact,
} from '../collab/fileImportStore.js';
import { executeCapability } from '../capabilities/index.js';
import { STAGES_CN } from '../crm.js';

// xlsx 为可选依赖；惰性加载，未装时导出功能明确报错（不静默）。
let _xlsx = null;
// 测试注入点：设了 globalThis.__XLSX_STUB__ 时优先用它（离线环境端到端验证 buildXlsx；
//   生产不设此全局，始终走真实 require('xlsx')）。
export function setXlsxForTest(stub) { _xlsx = stub || null; }
export function loadXlsx() {
  if (_xlsx) return _xlsx;
  const stub = globalThis.__XLSX_STUB__;
  if (stub) return stub;
  try {
    const require = createRequire(import.meta.url);
    _xlsx = require('xlsx');
    return _xlsx;
  } catch {
    throw new Error('Excel 导出功能未启用（服务器未安装 xlsx 依赖），请联系管理员。');
  }
}

const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const pendingCompanyExports = new Map();

/**
 * buildXlsx：由 sheets 描述生成真实 .xlsx Buffer。
 * @param {Array<{name:string, rows:Array<object>, headers:Array<{key:string,label:string}>}>} sheets
 * @returns {Buffer} xlsx 二进制（PK 头）
 */
export function buildXlsx(sheets = []) {
  const XLSX = loadXlsx();
  const wb = XLSX.utils.book_new();
  const list = Array.isArray(sheets) && sheets.length ? sheets : [{ name: 'Sheet1', rows: [], headers: [] }];
  for (let i = 0; i < list.length; i += 1) {
    const sheet = list[i] || {};
    const headers = Array.isArray(sheet.headers) ? sheet.headers : [];
    const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
    // 用 headers 顺序构建二维数组：表头行 + 数据行。未声明 headers 时，取首行对象的键推导（带顺序）。
    const keys = headers.length
      ? headers.map((h) => h.key)
      : (rows[0] ? Object.keys(rows[0]) : []);
    const labels = headers.length
      ? headers.map((h) => h.label || h.key)
      : keys;
    const aoa = [labels];
    for (const r of rows) {
      aoa.push(keys.map((k) => {
        const v = r ? r[k] : '';
        return v === undefined || v === null ? '' : v;
      }));
    }
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    // 列宽（按中文大致估算：每个字符约 2 宽，label 与首列内容取较大）
    ws['!cols'] = labels.map((label, idx) => {
      const headLen = String(label || '').length * 2 + 2;
      let maxLen = headLen;
      for (const r of rows.slice(0, 100)) {
        const cell = r ? r[keys[idx]] : '';
        const len = String(cell == null ? '' : cell).length * 2 + 2;
        if (len > maxLen) maxLen = len;
      }
      return { wch: Math.min(Math.max(maxLen, 8), 40) };
    });
    const safeSheetName = String(sheet.name || `Sheet${i + 1}`).replace(/[\\/?*[\]:]/g, '_').slice(0, 31) || `Sheet${i + 1}`;
    XLSX.utils.book_append_sheet(wb, ws, safeSheetName);
  }
  // type:'buffer' 产出 Node Buffer；bookType:'xlsx' 保证是 xlsx（PK）而非其它格式
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

/**
 * saveArtifact（本模块包装）：把 Buffer 落盘并写 artifacts 表。
 * 复用 fileImportStore.saveArtifact，返回 {artifactId, filename, size, path}。
 * @param {{kind:string, filename:string, mime?:string, buffer:Buffer, ownerUserid?:string, objectType?:string, objectId?:string}} p
 */
export function saveArtifactRecord({ kind, filename, mime = MIME_XLSX, buffer, ownerUserid = '', objectType = '', objectId = '' } = {}) {
  const rec = saveArtifact({ kind, filename, mime, buffer, ownerUserid, objectType, objectId });
  return {
    artifactId: rec.id,
    id: rec.id,
    filename: rec.filename,
    mime: rec.mime,
    size: rec.size,
    path: rec.storagePath,
  };
}

/** Twenty amount.amountMicros → 元（数值，用于 Excel 金额列；无值返回 null）。 */
function microsToYuan(micros) {
  if (micros == null) return null;
  const n = Number(micros);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round((n / 1_000_000) * 100) / 100;
}

function stageName(code) {
  return STAGES_CN[code] || code || '';
}

/** 文件名安全时间戳（YYYYMMDD-HHMM，上海时区）。 */
function stamp() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = (t) => (parts.find((p) => p.type === t)?.value || '');
  return `${get('year')}${get('month')}${get('day')}-${get('hour')}${get('minute')}`;
}

// ============================================================
// 数据源导出（复用业务查询，不造数据）
// ============================================================

/**
 * 导出商机列表。金额列按 canReadField 裁剪（无权限 → 显示「隐藏」）。
 * @returns {Promise<{artifact:{artifactId,filename,size,path,count}, count:number}|{empty:true, count:0}>}
 */
export async function exportOpportunities(user, filter = {}) {
  const amountVisible = canReadField(user, 'opportunity.amount');
  let opps = [];
  try {
    // F04：按用户共同可见范围过滤（listOpportunitiesRaw 带 user → visibleOpportunities）。
    //      非全局岗位仅导出本人范围内商机；权限缺失拒绝，不默认全量。
    opps = await listOpportunitiesRaw({ limit: 1000, user });
  } catch {
    opps = [];
  }
  // 可选关键字过滤（复用同一数据源，不另造过滤口径）
  const kw = filter && filter.keyword ? String(filter.keyword).toLowerCase().trim() : '';
  if (kw) {
    opps = opps.filter((o) =>
      (o.name || '').toLowerCase().includes(kw) ||
      (o.company?.name || '').toLowerCase().includes(kw));
  }
  const headers = [
    { key: 'name', label: '商机名称' },
    { key: 'company', label: '客户' },
    { key: 'stage', label: '阶段' },
    { key: 'amountYuan', label: '金额（元）' },
    { key: 'closeDate', label: '预计成交' },
    { key: 'updatedAt', label: '最近更新' },
  ];
  const rows = opps.map((o) => {
    const yuan = microsToYuan(o.amount?.amountMicros);
    return {
      name: o.name || '',
      company: o.company?.name || '',
      stage: stageName(o.stage),
      amountYuan: amountVisible ? (yuan == null ? '' : yuan) : '隐藏',
      closeDate: o.closeDate ? String(o.closeDate).slice(0, 10) : '',
      updatedAt: o.updatedAt ? String(o.updatedAt).slice(0, 10) : '',
    };
  });
  if (!rows.length) return { empty: true, count: 0 };
  const buffer = buildXlsx([{ name: '商机列表', rows, headers }]);
  const artifact = saveArtifactRecord({
    kind: 'export_excel',
    filename: `商机列表_${stamp()}.xlsx`,
    mime: MIME_XLSX,
    buffer,
    ownerUserid: user?.userid || '',
    objectType: 'opportunity_list',
    objectId: '',
  });
  return { artifact: { ...artifact, count: rows.length }, count: rows.length, amountHidden: !amountVisible };
}

/**
 * 导出项目列表（按 canAccessProject 范围过滤）。
 * @returns {Promise<{artifact, count}|{empty:true,count:0}>}
 */
export async function exportProjects(user) {
  let list = [];
  try {
    list = await listProjectsRaw({ limit: 1000 });
  } catch {
    list = [];
  }
  // 复用权限范围过滤（管理员/合伙人全局，普通岗位仅可见项目）
  const { canAccessProject } = await import('../authz.js');
  list = list.filter((p) => canAccessProject(user, p));

  const headers = [
    { key: 'projectNumber', label: '项目编号' },
    { key: 'name', label: '项目名称' },
    { key: 'company', label: '客户' },
    { key: 'businessType', label: '业务类型' },
    { key: 'workshop', label: '车间/区域' },
    { key: 'stage', label: '阶段' },
    { key: 'deliveryDate', label: '交付时间' },
    { key: 'updatedAt', label: '最近更新' },
  ];
  const rows = list.map((p) => ({
    projectNumber: p.projectNumber || '',
    name: p.name || '',
    company: p.company?.name || '',
    businessType: p.businessType || '',
    workshop: p.workshop || '',
    stage: stageName(p.stage),
    deliveryDate: p.deliveryDate ? String(p.deliveryDate).slice(0, 10) : '',
    updatedAt: p.updatedAt ? String(p.updatedAt).slice(0, 10) : '',
  }));
  if (!rows.length) return { empty: true, count: 0 };
  const buffer = buildXlsx([{ name: '项目列表', rows, headers }]);
  const artifact = saveArtifactRecord({
    kind: 'export_excel',
    filename: `项目列表_${stamp()}.xlsx`,
    mime: MIME_XLSX,
    buffer,
    ownerUserid: user?.userid || '',
    objectType: 'project_list',
    objectId: '',
  });
  return { artifact: { ...artifact, count: rows.length }, count: rows.length };
}

/**
 * 导出商业漏斗快照。金额按 canReadField 裁剪（无权限 → 「隐藏」）。
 * @returns {Promise<{artifact,count}|{empty:true,count:0}>}
 */
export async function exportFunnel(user) {
  const amountVisible = canReadField(user, 'opportunity.amount');
  let snap = null;
  try {
    const { funnelSnapshot } = await import('../collab/funnel.js');
    snap = await funnelSnapshot(user, {});
  } catch {
    snap = null;
  }
  const stages = (snap && Array.isArray(snap.stages)) ? snap.stages : [];
  const headers = [
    { key: 'stageName', label: '阶段' },
    { key: 'count', label: '商机数' },
    { key: 'amount', label: '在谈金额' },
    { key: 'amountMissing', label: '缺金额数' },
  ];
  const rows = stages.map((s) => ({
    stageName: s.stageName || stageName(s.stage),
    count: s.count ?? 0,
    // 金额单位：amountFen 为「分」，展示为「元」；无权限显示「隐藏」
    amount: amountVisible
      ? (s.amountFen == null ? '' : Math.round(Number(s.amountFen) / 100))
      : '隐藏',
    amountMissing: s.amountMissing ?? 0,
  }));
  // 只有全部阶段数都为 0 且无成交/丢单，才算无数据（不生成全 0 空表）
  const totalCount = rows.reduce((a, r) => a + (Number(r.count) || 0), 0);
  if (!rows.length || (totalCount === 0 && !rows.some((r) => Number(r.amountMissing) > 0))) {
    return { empty: true, count: 0 };
  }
  const buffer = buildXlsx([{ name: '商业漏斗', rows, headers }]);
  const artifact = saveArtifactRecord({
    kind: 'export_excel',
    filename: `商业漏斗_${stamp()}.xlsx`,
    mime: MIME_XLSX,
    buffer,
    ownerUserid: user?.userid || '',
    objectType: 'funnel',
    objectId: '',
  });
  return { artifact: { ...artifact, count: rows.length }, count: rows.length, amountHidden: !amountVisible };
}

/**
 * Export the current actor's visible company search results.
 *
 * The query still goes through CAP-024, so the same CRM visibility rules apply
 * to the export as to an interactive read. A run-scoped object reference makes
 * retries idempotent and prevents duplicate files when DSH replays a tool call.
 */
export function companyExportObjectId({
  runId = '',
  ownerUserid = '',
  q = '',
  limit = 500,
} = {}) {
  const scope = String(runId || '').trim();
  if (!scope) return '';
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([
      String(ownerUserid || '').trim(),
      String(q || '').trim(),
      Number(limit),
    ]))
    .digest('hex')
    .slice(0, 24);
  return `${scope}:${fingerprint}`;
}

export async function exportCompanies(
  user,
  {
    q = '',
    limit = 500,
    runId = '',
    signal,
    capabilityExecutor = executeCapability,
  } = {},
) {
  if (signal?.aborted) {
    return { ok: false, empty: false, count: 0, code: 'EXPORT_CANCELLED' };
  }
  const keyword = String(q || '').trim();
  if (keyword.length > 200) {
    return { ok: false, empty: false, count: 0, code: 'BAD_QUERY', message: '查询词过长。' };
  }
  const pageLimit = Number(limit);
  if (!Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > 1000) {
    return { ok: false, empty: false, count: 0, code: 'BAD_LIMIT', message: '导出条数必须在 1 到 1000 之间。' };
  }

  const scopedRunId = String(runId || '').trim();
  const scopedObjectId = companyExportObjectId({
    runId: scopedRunId,
    ownerUserid: user?.userid,
    q: keyword,
    limit: pageLimit,
  });
  if (scopedObjectId) {
    const existing = listArtifactsByObject('agent_run', scopedObjectId)
      .find((item) => item.kind === 'export_excel');
    if (existing) {
      if (String(existing.ownerUserid || '') !== String(user?.userid || '')) {
        return {
          ok: false,
          empty: false,
          count: 0,
          code: 'EXPORT_OBJECT_CONFLICT',
          message: '该运行的文件归属不一致，已停止导出。',
        };
      }
      return {
        ok: true,
        replayed: true,
        count: null,
        artifact: {
          artifactId: existing.id,
          id: existing.id,
          filename: existing.filename,
          mime: existing.mime,
          size: existing.size,
          path: existing.storagePath,
        },
      };
    }
  }

  const pendingKey = scopedObjectId || '';
  if (pendingKey && pendingCompanyExports.has(pendingKey)) {
    return pendingCompanyExports.get(pendingKey);
  }

  const operation = (async () => {
    const result = await capabilityExecutor(
      'CAP-024',
      user,
      {
        ...(keyword ? { q: keyword } : {}),
        limit: pageLimit,
      },
      { signal },
    );
    if (signal?.aborted) {
      return { ok: false, empty: false, count: 0, code: 'EXPORT_CANCELLED' };
    }
    if (!result || result.ok === false) {
      return {
        ok: false,
        empty: false,
        count: 0,
        code: result?.code || 'COMPANY_SEARCH_FAILED',
        message: result?.message || '客户检索失败。',
      };
    }

    const payload = result.result && typeof result.result === 'object'
      ? result.result
      : result;
    const items = Array.isArray(payload.items) ? payload.items : [];
    if (!items.length) {
      return { ok: true, empty: true, count: 0 };
    }

    const headers = [
      { key: 'sequence', label: '序号' },
      { key: 'companyId', label: '公司ID' },
      { key: 'companyName', label: '公司名称' },
      { key: 'query', label: '查询词' },
    ];
    const rows = items.map((item, index) => ({
      sequence: index + 1,
      companyId: String(item?.id || ''),
      companyName: String(item?.name || ''),
      query: keyword,
    }));
    const buffer = buildXlsx([{ name: '客户清单', rows, headers }]);
    const artifact = saveArtifactRecord({
      kind: 'export_excel',
      filename: `客户清单_${stamp()}.xlsx`,
      mime: MIME_XLSX,
      buffer,
      ownerUserid: user?.userid || '',
      objectType: scopedObjectId ? 'agent_run' : 'company_list',
      objectId: scopedObjectId,
    });
    return {
      ok: true,
      empty: false,
      count: rows.length,
      artifact: {
        ...artifact,
        count: rows.length,
        objectType: scopedObjectId ? 'agent_run' : 'company_list',
        objectId: scopedObjectId,
      },
    };
  })();
  if (pendingKey) {
    pendingCompanyExports.set(pendingKey, operation);
    operation.finally(() => pendingCompanyExports.delete(pendingKey)).catch(() => {});
  }
  return operation;
}

export const EXPORT_KINDS = Object.freeze({
  OPPORTUNITIES: 'opportunities',
  PROJECTS: 'projects',
  FUNNEL: 'funnel',
  COMPANIES: 'companies',
});

/**
 * runExport：按 kind 路由到对应导出函数（供意图层/文件中心复用）。
 * @returns {Promise<{ok:boolean, empty?:boolean, count:number, artifact?:object, kind:string}>}
 */
export async function runExport(kind, user, opts = {}) {
  switch (kind) {
    case EXPORT_KINDS.OPPORTUNITIES:
      return { ok: true, kind, ...(await exportOpportunities(user, opts)) };
    case EXPORT_KINDS.PROJECTS:
      return { ok: true, kind, ...(await exportProjects(user)) };
    case EXPORT_KINDS.FUNNEL:
      return { ok: true, kind, ...(await exportFunnel(user)) };
    case EXPORT_KINDS.COMPANIES:
      return { ok: true, kind, ...(await exportCompanies(user, opts)) };
    default:
      return { ok: false, kind, count: 0, code: 'BAD_KIND', message: `不支持的导出类型：${kind}` };
  }
}
