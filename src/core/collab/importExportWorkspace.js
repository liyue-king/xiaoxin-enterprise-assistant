/**
 * Workspace CSV/XLSX import and CSV export.
 *
 * The module owns parsing, validation, idempotent import coordination and
 * artifact creation. It deliberately does not invent CRM writes. The HTTP
 * layer supplies a module-specific executor at confirmation time, and every
 * row receives a stable request id so the executor can make its write
 * idempotent.
 */
import { createRequire } from 'node:module';
import { canDoAction, canReadField } from '../authz.js';
import {
  applyFilter,
  applySort,
} from './listWorkspace.js';
import {
  ensureCollab,
  nowSql,
  uid,
} from './schema.js';
import {
  getArtifact,
  saveArtifact,
} from './fileImportStore.js';

const require = createRequire(import.meta.url);
const MAX_ROWS = 5000;
// The current API JSON body guard is 1 MB. Keep Base64 JSON below that limit.
const MAX_FILE_BYTES = 640 * 1024;
const MAX_COLUMNS = 80;
const BATCH_TTL_MS = 30 * 60 * 1000;
const EXECUTING_STALE_MS = 5 * 60 * 1000;
const CSV_BOM = '\ufeff';
const MODULE_SET = new Set(['leads', 'customers', 'opportunities', 'contracts']);

const FIELD_DEFINITIONS = Object.freeze({
  leads: [
    field('title', '线索名称', { required: true, aliases: ['name', '名称', '线索'] }),
    field('companyName', '客户名称', { aliases: ['company', 'customer', '客户', '公司'] }),
    field('contactName', '联系人', { aliases: ['contact', '联系人姓名'] }),
    field('contactPhone', '联系电话', { permission: 'crm.contact.phone', aliases: ['phone', '电话', '手机'] }),
    field('contactEmail', '联系邮箱', { permission: 'crm.contact.email', aliases: ['email', '邮箱'] }),
    field('sourceChannel', '来源渠道', { aliases: ['source', '来源'] }),
    field('sourceMessage', '原始消息'),
    field('requirement', '需求摘要', { aliases: ['need', '需求'] }),
    field('estimatedAmountYuan', '预计金额（元）', { type: 'amount', resultKey: 'estimatedAmountFen', permission: 'opportunity.amount', aliases: ['estimatedAmountFen', '金额', '预计金额'] }),
    field('expectedCloseDate', '预计成交日', { type: 'date', aliases: ['closeDate'] }),
    field('nextFollowupAt', '下次跟进', { type: 'date' }),
    field('priority', '优先级'),
    field('status', '状态', { importable: false }),
  ],
  customers: [
    field('name', '客户名称', { required: true, aliases: ['名称', '客户', '公司'] }),
    field('industry', '行业'),
    field('region', '地区', { aliases: ['区域'] }),
    field('ownerUserId', '主维护人用户 ID', { aliases: ['ownerUserid', '负责人'] }),
    field('contactName', '主联系人姓名', { importOnly: true }),
    field('contactTitle', '主联系人职务', { importOnly: true }),
    field('contactPhone', '主联系人电话', { importOnly: true, permission: 'crm.contact.phone' }),
    field('contactEmail', '主联系人邮箱', { importOnly: true, permission: 'crm.contact.email' }),
    field('latestFollowupAt', '最近联系', { type: 'date', importable: false }),
    field('nextFollowupAt', '下次跟进', { type: 'date', importable: false }),
    field('contactCount', '联系人数', { type: 'number', importable: false }),
    field('opportunityCount', '商机数', { type: 'number', importable: false }),
  ],
  opportunities: [
    field('name', '商机名称', { required: true, aliases: ['名称', '商机'] }),
    field('customerId', '稳定客户 ID', { required: true, aliases: ['customer_id', 'companyId', '客户ID', '公司ID'] }),
    field('company', '客户名称', { aliases: ['companyName', '客户名称', '公司'] }),
    field('businessType', '业务类型', { required: true, aliases: ['industry', '业务类别', '行业'] }),
    field('amountYuan', '预计金额（元）', { type: 'amount', resultKey: 'amountFen', permission: 'opportunity.amount', aliases: ['amountFen', '金额', '预计金额'] }),
    field('stage', '阶段'),
    field('closeDate', '预计成交日', { type: 'date' }),
    field('source', '来源'),
    field('requirementSummary', '需求摘要', { aliases: ['requirement'] }),
    field('maintenanceOwnerUserid', '主维护人用户 ID', { aliases: ['ownerUserid', '负责人'] }),
    field('nextActionOwnerUserid', '下一步责任人用户 ID'),
    field('nextFollowupAt', '下次跟进', { type: 'date' }),
  ],
  contracts: [
    field('contractNo', '合同号', { required: true, aliases: ['contract_no', '合同编号'] }),
    field('customerName', '客户名称', { required: true, aliases: ['customer', '客户'] }),
    field('customerId', '稳定客户 ID', { aliases: ['customer_id', 'companyId', '客户ID', '公司ID'] }),
    field('entityId', '签约主体 ID', { required: true, aliases: ['entity_id', '主体ID'] }),
    field('projectId', '稳定项目 ID', { required: true, aliases: ['project_id', '关联项目ID'] }),
    field('projectNumber', '关联项目编号', { aliases: ['project_number', '项目编号'] }),
    field('attachmentFileId', '合同附件文件 ID', { required: true, aliases: ['attachment_file_id', '附件ID', '文件ID'] }),
    field('opportunityId', '关联商机 ID', { aliases: ['opportunity_id', '商机ID'] }),
    field('amountYuan', '合同金额（元）', { type: 'amount', resultKey: 'amountFen', permission: 'project.quotation', aliases: ['amountFen', '金额', '合同金额'] }),
    field('signedAt', '签署日期', { type: 'date' }),
    field('effectiveFrom', '生效日期', { type: 'date' }),
    field('effectiveTo', '到期日期', { type: 'date' }),
    field('verificationStatus', '核验状态', { importable: false }),
    field('status', '履约状态', { importable: false }),
    field('remainingFen', '应收余额（分）', { type: 'number', importable: false, exportable: true, permission: 'project.quotation' }),
  ],
});

const IMPORT_PERMISSION = Object.freeze({
  leads: 'crm.write',
  customers: 'crm.write',
  opportunities: 'opportunity.manage',
  contracts: 'finance.record',
});

const EXPORT_PERMISSION = Object.freeze({
  leads: 'crm.write',
  customers: 'crm.write',
  opportunities: 'opportunity.manage',
  contracts: 'finance.view',
});

const DUPLICATE_KEYS = Object.freeze({
  leads: ['title', 'companyName', 'contactPhone'],
  customers: ['name'],
  opportunities: ['name', 'company'],
  contracts: ['contractNo'],
});

function field(key, label, options = {}) {
  return Object.freeze({
    key,
    label,
    aliases: Object.freeze(Array.isArray(options.aliases) ? options.aliases : []),
    type: options.type || 'text',
    required: options.required === true,
    importable: options.importable !== false,
    exportable: options.exportable !== false && options.importOnly !== true,
    resultKey: options.resultKey || null,
    permission: options.permission || null,
  });
}

function ok(extra = {}) {
  return { ok: true, ...extra };
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function requireUser(user) {
  if (!user?.userid) return fail('UNAUTHORIZED', '缺少已认证的用户身份');
  return null;
}

function requireModule(module) {
  if (!MODULE_SET.has(String(module || ''))) {
    return fail('UNKNOWN_MODULE', '不支持的导入导出模块');
  }
  return null;
}

function requireAction(user, permission) {
  if (!canDoAction(user, permission)) {
    return fail('FORBIDDEN', '当前岗位无权执行该操作');
  }
  return null;
}

function canUseField(user, definition, mode) {
  if (mode === 'import' && !definition.importable) return false;
  if (mode === 'export' && !definition.exportable) return false;
  return !definition.permission || canReadField(user, definition.permission);
}

function visibleFields(user, module, mode) {
  return (FIELD_DEFINITIONS[module] || [])
    .filter((definition) => canUseField(user, definition, mode))
    .map((definition) => ({
      key: definition.key,
      label: definition.label,
      type: definition.type,
      required: definition.required,
      resultKey: definition.resultKey,
      permission: definition.permission,
    }));
}

function exportFieldDefinitions(user, module) {
  return visibleFields(user, module, 'export').map((definition) => (
    definition.resultKey
      ? {
        ...definition,
        key: definition.resultKey,
        sourceKey: definition.key,
      }
      : definition
  ));
}

function normalizeHeader(value) {
  return String(value ?? '').trim().toLocaleLowerCase('zh-CN').replace(/[\s_\-（）()]/g, '');
}

function loadXlsx() {
  try {
    return require('xlsx');
  } catch {
    throw Object.assign(new Error('服务器未启用 Excel 解析能力'), { code: 'XLSX_UNAVAILABLE' });
  }
}

function parseTable(buffer, filename) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw Object.assign(new Error('导入文件为空'), { code: 'EMPTY_FILE' });
  }
  if (buffer.length > MAX_FILE_BYTES) {
    throw Object.assign(new Error('导入文件不能超过 640 KB'), { code: 'FILE_TOO_LARGE' });
  }
  const name = String(filename || '').toLocaleLowerCase();
  if (!/\.(csv|xlsx|xls)$/.test(name)) {
    throw Object.assign(new Error('仅支持 CSV、XLSX 或 XLS 文件'), { code: 'UNSUPPORTED_FILE' });
  }
  const XLSX = loadXlsx();
  const workbook = XLSX.read(buffer, {
    type: 'buffer',
    cellDates: false,
    raw: false,
  });
  const firstSheet = workbook.SheetNames[0];
  if (!firstSheet || !workbook.Sheets[firstSheet]) {
    throw Object.assign(new Error('工作簿没有可读取的工作表'), { code: 'EMPTY_WORKBOOK' });
  }
  const matrix = XLSX.utils.sheet_to_json(workbook.Sheets[firstSheet], {
    header: 1,
    defval: '',
    blankrows: false,
    raw: false,
  });
  if (!Array.isArray(matrix) || matrix.length < 2) {
    throw Object.assign(new Error('文件没有表头或数据行'), { code: 'EMPTY_IMPORT' });
  }
  const headers = (matrix[0] || [])
    .slice(0, MAX_COLUMNS)
    .map((value) => String(value ?? '').trim());
  if (!headers.some(Boolean)) {
    throw Object.assign(new Error('文件缺少有效表头'), { code: 'HEADER_REQUIRED' });
  }
  if (matrix.length - 1 > MAX_ROWS) {
    throw Object.assign(new Error(`单次导入不能超过 ${MAX_ROWS} 行`), { code: 'TOO_MANY_ROWS' });
  }
  return {
    headers,
    rows: matrix.slice(1).map((cells, index) => ({
      lineNo: index + 2,
      cells: Array.isArray(cells) ? cells : [],
    })),
  };
}

function autoMapping(module, headers) {
  const definitions = FIELD_DEFINITIONS[module] || [];
  const usedHeaders = new Set();
  const mapping = {};
  const unknownHeaders = [];
  const normalizedHeaders = headers.map((header) => ({
    header,
    normalized: normalizeHeader(header),
  }));
  for (const definition of definitions) {
    const candidates = [definition.key, definition.label, ...definition.aliases]
      .map(normalizeHeader);
    const found = normalizedHeaders.find((item) => (
      !usedHeaders.has(item.header)
      && candidates.includes(item.normalized)
    ));
    if (!found) continue;
    mapping[definition.key] = found.header;
    usedHeaders.add(found.header);
  }
  for (const item of normalizedHeaders) {
    if (!usedHeaders.has(item.header) && item.header) unknownHeaders.push(item.header);
  }
  return { mapping, unknownHeaders };
}

function normalizeCell(value) {
  return String(value ?? '').trim();
}

function parseDate(value, label) {
  const text = normalizeCell(value);
  if (!text) return ok({ value: null });
  const match = text.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/);
  if (!match) return fail('INVALID_DATE', `${label}不是有效日期`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) {
    return fail('INVALID_DATE', `${label}不是有效日期`);
  }
  return ok({ value: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` });
}

function parseYuanFen(value, label) {
  const text = normalizeCell(value).replace(/[,，\s]/g, '');
  if (!text) return ok({ value: null });
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) {
    return fail('INVALID_AMOUNT', `${label}必须是最多两位小数的非负金额`);
  }
  const [yuan, decimal = ''] = text.split('.');
  const cents = `${decimal}00`.slice(0, 2);
  try {
    const fen = BigInt(yuan) * 100n + BigInt(cents);
    if (fen > BigInt(Number.MAX_SAFE_INTEGER)) {
      return fail('AMOUNT_OVERFLOW', `${label}超出系统可精确存储范围`);
    }
    return ok({ value: Number(fen) });
  } catch {
    return fail('INVALID_AMOUNT', `${label}不是有效金额`);
  }
}

function duplicateKey(module, row) {
  return DUPLICATE_KEYS[module]
    .map((key) => normalizeHeader(row?.[key]))
    .join('|');
}

function normalizeImportRow(module, raw) {
  const result = {};
  for (const definition of FIELD_DEFINITIONS[module]) {
    if (!definition.importable) continue;
    const supplied = Object.prototype.hasOwnProperty.call(raw, definition.key)
      ? raw[definition.key]
      : raw[definition.label];
    const text = normalizeCell(supplied);
    if (definition.required && !text) {
      return fail('MISSING_REQUIRED', `${definition.label}不能为空`, { field: definition.key });
    }
    if (definition.type === 'amount') {
      const amount = parseYuanFen(text, definition.label);
      if (!amount.ok) return amount;
      if (amount.value != null) result[definition.resultKey || definition.key] = amount.value;
      continue;
    }
    if (definition.type === 'date') {
      const date = parseDate(text, definition.label);
      if (!date.ok) return date;
      if (date.value) result[definition.key] = date.value;
      continue;
    }
    if (definition.type === 'number') {
      if (!text) continue;
      const number = Number(text.replace(/,/g, ''));
      if (!Number.isFinite(number)) {
        return fail('INVALID_NUMBER', `${definition.label}必须是数字`, { field: definition.key });
      }
      result[definition.key] = number;
      continue;
    }
    if (text || definition.required) result[definition.key] = text || null;
  }
  return ok({ value: result });
}

function ensureImportExportSchema() {
  const db = ensureCollab();
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_import_batches (
      id TEXT PRIMARY KEY,
      actor_userid TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      module TEXT NOT NULL,
      filename TEXT NOT NULL,
      status TEXT NOT NULL,
      mapping_json TEXT NOT NULL,
      good_json TEXT NOT NULL,
      bad_json TEXT NOT NULL,
      unknown_headers_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      confirmed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_import_actor
      ON workspace_import_batches(actor_userid, module, created_at);

    CREATE TABLE IF NOT EXISTS workspace_import_actions (
      actor_userid TEXT NOT NULL,
      request_id TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      state TEXT NOT NULL,
      result_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(actor_userid, request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_import_action_batch
      ON workspace_import_actions(batch_id, state);

    CREATE TABLE IF NOT EXISTS workspace_export_audits (
      id TEXT PRIMARY KEY,
      actor_userid TEXT NOT NULL,
      module TEXT NOT NULL,
      range_name TEXT NOT NULL,
      row_count INTEGER NOT NULL,
      fields_json TEXT NOT NULL,
      artifact_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  return db;
}

function parseJson(value, fallback) {
  try {
    return value == null ? fallback : JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

function tenantOf(user) {
  return String(user?.tenantId || user?.tenant || 'demo');
}

export function getImportExportSchema(user, module) {
  const authError = requireUser(user);
  if (authError) return authError;
  const moduleError = requireModule(module);
  if (moduleError) return moduleError;
  return ok({
    module,
    importFields: visibleFields(user, module, 'import'),
    exportFields: exportFieldDefinitions(user, module),
    canImport: !requireAction(user, IMPORT_PERMISSION[module]),
    canExport: !requireAction(user, EXPORT_PERMISSION[module]),
  });
}

export function decodeWorkspaceImportBase64(contentBase64) {
  const text = String(contentBase64 || '').trim();
  if (!text) return fail('FILE_REQUIRED', '缺少导入文件内容');
  if (text.length > Math.ceil(MAX_FILE_BYTES * 4 / 3) + 16) {
    return fail('FILE_TOO_LARGE', '导入文件不能超过 640 KB');
  }
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(text)) {
    return fail('INVALID_FILE_ENCODING', '导入文件编码无效');
  }
  try {
    return ok({ buffer: Buffer.from(text, 'base64') });
  } catch {
    return fail('INVALID_FILE_ENCODING', '导入文件编码无效');
  }
}

export function buildImportTemplateCsv(user, module, { columns } = {}) {
  const schema = getImportExportSchema(user, module);
  if (!schema.ok) return schema;
  if (!schema.canImport) return fail('FORBIDDEN', '当前岗位无权导入该模块');
  const allowed = new Map(schema.importFields.map((item) => [item.key, item]));
  const selected = Array.isArray(columns) && columns.length
    ? columns.map(String).filter((key) => allowed.has(key))
    : schema.importFields.map((item) => item.key);
  if (!selected.length) return fail('NO_COLUMNS', '至少选择一个可导入字段');
  const required = schema.importFields.filter((item) => item.required).map((item) => item.key);
  if (required.some((key) => !selected.includes(key))) {
    return fail('REQUIRED_COLUMN_MISSING', '模板必须包含全部必填字段', { required });
  }
  const csv = `${CSV_BOM}${selected.map((key) => escapeCsv(allowed.get(key).label)).join(',')}\r\n`;
  return ok({
    module,
    filename: `${module}-import-template.csv`,
    mime: 'text/csv; charset=utf-8',
    columns: selected,
    csv,
  });
}

export function inspectWorkspaceImport(user, module, { filename, buffer, mapping } = {}) {
  const schema = getImportExportSchema(user, module);
  if (!schema.ok) return schema;
  if (!schema.canImport) return fail('FORBIDDEN', '当前岗位无权导入该模块');
  let parsed;
  try {
    parsed = parseTable(buffer, filename);
  } catch (error) {
    return fail(error?.code || 'PARSE_FAILED', error?.message || '导入文件解析失败');
  }
  const suggested = autoMapping(module, parsed.headers);
  const supplied = mapping && typeof mapping === 'object' ? mapping : suggested.mapping;
  const normalizedMapping = {};
  for (const item of schema.importFields) {
    const header = supplied[item.key];
    if (header != null && parsed.headers.includes(String(header))) {
      normalizedMapping[item.key] = String(header);
    }
  }
  const missingRequired = schema.importFields
    .filter((item) => item.required)
    .filter((item) => !normalizedMapping[item.key])
    .map((item) => ({ key: item.key, label: item.label }));
  return ok({
    module,
    headers: parsed.headers,
    suggestedMapping: suggested.mapping,
    mapping: normalizedMapping,
    unknownHeaders: suggested.unknownHeaders,
    missingRequired,
    rowCount: parsed.rows.length,
  });
}

export function previewWorkspaceImport(user, {
  module,
  filename,
  buffer,
  mapping,
  existingRows = [],
} = {}) {
  const schema = getImportExportSchema(user, module);
  if (!schema.ok) return schema;
  if (!schema.canImport) return fail('FORBIDDEN', '当前岗位无权导入该模块');
  let parsed;
  try {
    parsed = parseTable(buffer, filename);
  } catch (error) {
    return fail(error?.code || 'PARSE_FAILED', error?.message || '导入文件解析失败');
  }
  const suggested = autoMapping(module, parsed.headers);
  const supplied = mapping && typeof mapping === 'object' ? mapping : suggested.mapping;
  const normalizedMapping = {};
  for (const item of schema.importFields) {
    if (supplied[item.key] && parsed.headers.includes(String(supplied[item.key]))) {
      normalizedMapping[item.key] = String(supplied[item.key]);
    }
  }
  const missing = schema.importFields
    .filter((item) => item.required && !normalizedMapping[item.key]);
  if (missing.length) {
    return fail('REQUIRED_MAPPING_MISSING', '必填字段尚未映射', {
      missing: missing.map((item) => ({ key: item.key, label: item.label })),
    });
  }
  const existingKeys = new Set((Array.isArray(existingRows) ? existingRows : [])
    .map((row) => duplicateKey(module, row)));
  const seen = new Set();
  const good = [];
  const bad = [];
  const duplicates = [];
  for (const inputRow of parsed.rows) {
    const raw = {};
    for (const [fieldKey, header] of Object.entries(normalizedMapping)) {
      const columnIndex = parsed.headers.indexOf(header);
      raw[fieldKey] = columnIndex >= 0 ? inputRow.cells[columnIndex] : '';
    }
    if (!Object.values(raw).some((value) => normalizeCell(value))) continue;
    const normalized = normalizeImportRow(module, raw);
    if (!normalized.ok) {
      bad.push({
        lineNo: inputRow.lineNo,
        code: normalized.code,
        reason: normalized.message,
        raw,
      });
      continue;
    }
    const key = duplicateKey(module, normalized.value);
    if (existingKeys.has(key) || seen.has(key)) {
      duplicates.push({
        lineNo: inputRow.lineNo,
        reason: existingKeys.has(key) ? '系统中已存在相同记录' : '文件内存在重复记录',
        data: normalized.value,
      });
      continue;
    }
    seen.add(key);
    good.push({ lineNo: inputRow.lineNo, data: normalized.value });
  }
  const db = ensureImportExportSchema();
  const batchId = uid('impbatch');
  const createdAt = nowSql();
  const expiresAt = new Date(Date.now() + BATCH_TTL_MS).toISOString();
  db.prepare(
    `INSERT INTO workspace_import_batches
      (id,actor_userid,tenant_id,module,filename,status,mapping_json,
       good_json,bad_json,unknown_headers_json,created_at,expires_at,confirmed_at)
     VALUES (?,?,?,?,?,'PREVIEWED',?,?,?,?,?,?,NULL)`,
  ).run(
    batchId,
    String(user.userid),
    tenantOf(user),
    module,
    String(filename || ''),
    JSON.stringify(normalizedMapping),
    JSON.stringify(good),
    JSON.stringify(bad),
    JSON.stringify(suggested.unknownHeaders),
    createdAt,
    expiresAt,
  );
  return ok({
    batchId,
    module,
    filename: String(filename || ''),
    status: 'PREVIEWED',
    mapping: normalizedMapping,
    unknownHeaders: suggested.unknownHeaders,
    goodCount: good.length,
    badCount: bad.length,
    duplicateCount: duplicates.length,
    good: good.slice(0, 50),
    bad: bad.slice(0, 50),
    duplicates: duplicates.slice(0, 50),
    totalRows: parsed.rows.length,
    expiresAt,
    writes: 0,
  });
}

function loadBatch(user, batchId) {
  const db = ensureImportExportSchema();
  const row = db.prepare(
    'SELECT * FROM workspace_import_batches WHERE id=? AND actor_userid=? AND tenant_id=?',
  ).get(String(batchId || ''), String(user.userid), tenantOf(user));
  if (!row) return null;
  return {
    ...row,
    mapping: parseJson(row.mapping_json, {}),
    good: parseJson(row.good_json, []),
    bad: parseJson(row.bad_json, []),
    unknownHeaders: parseJson(row.unknown_headers_json, []),
  };
}

export function getWorkspaceImportBatch(user, batchId) {
  const authError = requireUser(user);
  if (authError) return authError;
  const batch = loadBatch(user, batchId);
  if (!batch) return fail('NOT_FOUND', '导入批次不存在或无权访问');
  if (!canDoAction(user, IMPORT_PERMISSION[batch.module])) {
    return fail('FORBIDDEN', '当前岗位无权读取该导入批次');
  }
  const importDefinitions = FIELD_DEFINITIONS[batch.module]
    .filter((definition) => canUseField(user, definition, 'import'));
  const allowedKeys = new Set(importDefinitions.flatMap((definition) => (
    definition.resultKey ? [definition.key, definition.resultKey] : [definition.key]
  )));
  const rows = batch.good.slice(0, 100).map((row) => ({
    lineNo: row.lineNo,
    data: Object.fromEntries(
      Object.entries(row.data || {}).filter(([key]) => allowedKeys.has(key)),
    ),
    resultStatus: row.resultStatus || null,
  }));
  return ok({
    batchId: batch.id,
    module: batch.module,
    filename: batch.filename,
    status: batch.status,
    mapping: batch.mapping,
    goodCount: batch.good.length,
    badCount: batch.bad.length,
    good: rows,
    bad: batch.bad.slice(0, 100),
    createdAt: batch.created_at,
    expiresAt: batch.expires_at,
    confirmedAt: batch.confirmed_at,
  });
}

function actionRow(db, user, requestId) {
  const row = db.prepare(
    'SELECT * FROM workspace_import_actions WHERE actor_userid=? AND request_id=?',
  ).get(String(user.userid), String(requestId));
  if (!row) return null;
  return { ...row, result: parseJson(row.result_json, null) };
}

function saveActionResult(db, user, requestId, state, result) {
  db.prepare(
    `UPDATE workspace_import_actions
     SET state=?,result_json=?,updated_at=?
     WHERE actor_userid=? AND request_id=?`,
  ).run(
    state,
    JSON.stringify(result || null),
    nowSql(),
    String(user.userid),
    String(requestId),
  );
}

export async function confirmWorkspaceImport(user, batchId, {
  requestId,
  executeRow,
} = {}) {
  const authError = requireUser(user);
  if (authError) return authError;
  const key = String(requestId || '').trim();
  if (!key) return fail('REQUEST_ID_REQUIRED', '确认导入必须提供 requestId');
  if (key.length > 160) return fail('INVALID_REQUEST_ID', 'requestId 不能超过 160 个字符');
  const batch = loadBatch(user, batchId);
  if (!batch) return fail('NOT_FOUND', '导入批次不存在或无权访问');
  if (!canDoAction(user, IMPORT_PERMISSION[batch.module])) {
    return fail('FORBIDDEN', '当前岗位无权导入该模块');
  }
  if (Date.parse(batch.expires_at) <= Date.now()) {
    ensureImportExportSchema().prepare(
      "UPDATE workspace_import_batches SET status='EXPIRED' WHERE id=?",
    ).run(batch.id);
    return fail('IMPORT_EXPIRED', '导入预检已过期，请重新上传');
  }
  if (!batch.good.length) return fail('NO_GOOD_ROWS', '预检没有可导入的数据');
  if (typeof executeRow !== 'function') {
    return fail('IMPORT_ADAPTER_REQUIRED', '尚未配置该模块的正式写入适配器');
  }
  const db = ensureImportExportSchema();
  const now = nowSql();
  const inserted = db.prepare(
    `INSERT OR IGNORE INTO workspace_import_actions
      (actor_userid,request_id,batch_id,state,result_json,created_at,updated_at)
     VALUES (?,?,?,'EXECUTING',NULL,?,?)`,
  ).run(String(user.userid), key, batch.id, now, now);
  const prior = actionRow(db, user, key);
  if (!prior) return fail('IMPORT_CLAIM_FAILED', '导入确认无法领取');
  if (prior.batch_id !== batch.id) {
    return fail('REQUEST_ID_CONFLICT', '同一 requestId 已用于其他导入批次');
  }
  if (prior.state === 'DONE') {
    return { ...(prior.result || ok()), replayed: true };
  }
  if (prior.state === 'EXECUTING' && inserted.changes !== 1) {
    const age = Date.now() - Date.parse(prior.updated_at);
    if (Number.isFinite(age) && age < EXECUTING_STALE_MS) {
      return fail('IMPORT_IN_PROGRESS', '该导入正在执行，请先查询结果', {
        batchId: batch.id,
        requestId: key,
      });
    }
  }
  const previousItems = Array.isArray(prior.result?.items) ? prior.result.items : [];
  const completed = new Set(
    previousItems
      .filter((item) => ['SUCCEEDED', 'DUPLICATE'].includes(item.status))
      .map((item) => Number(item.lineNo)),
  );
  const items = previousItems.slice();
  const allowedKeys = new Set(
    FIELD_DEFINITIONS[batch.module]
      .filter((definition) => canUseField(user, definition, 'import'))
      .flatMap((definition) => (
        definition.resultKey
          ? [definition.key, definition.resultKey]
          : [definition.key]
      )),
  );
  for (const row of batch.good) {
    if (completed.has(Number(row.lineNo))) continue;
    const rowRequestId = `${batch.id}:${row.lineNo}`;
    const safeData = Object.fromEntries(
      Object.entries(row.data || {}).filter(([key]) => allowedKeys.has(key)),
    );
    try {
      const result = await executeRow({
        user,
        module: batch.module,
        batchId: batch.id,
        lineNo: row.lineNo,
        requestId: rowRequestId,
        data: safeData,
      });
      const status = result?.replayed
        ? 'DUPLICATE'
        : result?.ok === false
          ? (result.code === 'REMOTE_UNKNOWN' ? 'UNKNOWN' : 'FAILED')
          : 'SUCCEEDED';
      items.push({
        lineNo: row.lineNo,
        requestId: rowRequestId,
        status,
        code: result?.code || null,
        message: result?.message || null,
        objectId: result?.objectId || result?.id || null,
      });
    } catch (error) {
      items.push({
        lineNo: row.lineNo,
        requestId: rowRequestId,
        status: error?.code === 'REMOTE_UNKNOWN' ? 'UNKNOWN' : 'FAILED',
        code: error?.code || 'IMPORT_ROW_FAILED',
        message: error?.message || '导入行写入失败',
        objectId: error?.objectId || null,
      });
    }
    const partial = {
      ok: true,
      batchId: batch.id,
      requestId: key,
      module: batch.module,
      status: 'EXECUTING',
      items,
      updatedAt: nowSql(),
    };
    saveActionResult(db, user, key, 'EXECUTING', partial);
    if (items.at(-1)?.status === 'UNKNOWN') {
      return {
        ...partial,
        ok: false,
        status: 'UNKNOWN',
        code: 'REMOTE_UNKNOWN',
        message: '远端结果未知，必须查询后再决定是否继续',
        replayed: false,
      };
    }
  }
  const succeeded = items.filter((item) => ['SUCCEEDED', 'DUPLICATE'].includes(item.status)).length;
  const failed = items.filter((item) => item.status === 'FAILED').length;
  const unknown = items.filter((item) => item.status === 'UNKNOWN').length;
  const status = unknown
    ? 'UNKNOWN'
    : failed
      ? (succeeded ? 'PARTIAL' : 'FAILED')
      : 'SUCCEEDED';
  const result = {
    ok: status === 'SUCCEEDED' || status === 'PARTIAL',
    batchId: batch.id,
    requestId: key,
    module: batch.module,
    status,
    total: items.length,
    succeeded,
    failed,
    unknown,
    items,
    replayed: false,
  };
  saveActionResult(db, user, key, 'DONE', result);
  db.prepare(
    "UPDATE workspace_import_batches SET status=?,confirmed_at=? WHERE id=?",
  ).run(status, nowSql(), batch.id);
  return result;
}

/**
 * Bind one module-specific write adapter into the confirmation coordinator.
 * The route layer should pass this function to confirmWorkspaceImport().
 * Adapters must honour the supplied stable requestId.
 */
export function createWorkspaceImportExecutor(adapters = {}) {
  return async (input) => {
    const adapter = adapters?.[input?.module];
    if (typeof adapter !== 'function') {
      return fail(
        'IMPORT_ADAPTER_REQUIRED',
        `尚未配置 ${String(input?.module || '').trim() || '该模块'} 的正式写入适配器`,
      );
    }
    return adapter(input);
  };
}

export function getWorkspaceImportConfirmation(user, batchId, requestId) {
  const authError = requireUser(user);
  if (authError) return authError;
  const batch = loadBatch(user, batchId);
  if (!batch) return fail('NOT_FOUND', '导入批次不存在或无权访问');
  const row = actionRow(
    ensureImportExportSchema(),
    user,
    String(requestId || '').trim(),
  );
  if (!row || row.batch_id !== batch.id) {
    return fail('NOT_FOUND', '导入执行记录不存在');
  }
  if (row.state === 'DONE') return { ...(row.result || ok()), replayed: true };
  return ok({
    batchId: batch.id,
    requestId: String(requestId || '').trim(),
    status: row.state === 'EXECUTING' ? 'IN_PROGRESS' : row.state,
    items: Array.isArray(row.result?.items) ? row.result.items : [],
  });
}

function escapeCsv(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function safeCsvCell(value, type = 'text') {
  if (value == null) return '';
  if (type === 'amountFen') {
    const fen = BigInt(String(value));
    const sign = fen < 0n ? '-' : '';
    const absolute = fen < 0n ? -fen : fen;
    return `${sign}${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`;
  }
  if (type === 'number' || typeof value === 'number') {
    return String(value);
  }
  let text = String(value);
  if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
  return text;
}

function exportValue(row, fieldDefinition) {
  if (fieldDefinition.key === 'remainingFen') {
    return row?.summary?.remaining_fen ?? row?.remaining_fen ?? null;
  }
  if (fieldDefinition.key === 'verificationStatus') {
    return row?.verificationStatus ?? row?.verification_status ?? null;
  }
  if (fieldDefinition.key === 'contractNo') {
    return row?.contractNo ?? row?.contract_no ?? null;
  }
  if (fieldDefinition.key === 'customerName') {
    return row?.customerName ?? row?.customer ?? null;
  }
  return row?.[fieldDefinition.key] ?? null;
}

function fieldTypeForCsv(definition) {
  if (definition.type === 'amount' || definition.key === 'remainingFen') return 'amountFen';
  if (definition.type === 'number') return 'number';
  return 'text';
}

export function exportWorkspaceCsv(user, {
  module,
  rows = [],
  columns,
  range = 'all',
  selectedIds = [],
  page = 1,
  pageSize = 20,
  filter = {},
  sort = [],
  persistArtifact = true,
  artifactWriter = saveArtifact,
} = {}) {
  const schema = getImportExportSchema(user, module);
  if (!schema.ok) return schema;
  if (!schema.canExport) return fail('FORBIDDEN', '当前岗位无权导出该模块');
  const normalizedRange = String(range || 'all');
  if (!['page', 'selected', 'all'].includes(normalizedRange)) {
    return fail('INVALID_RANGE', '导出范围必须是 page、selected 或 all');
  }
  const authorizedRows = Array.isArray(rows) ? rows : [];
  const fieldsByKey = new Map(schema.exportFields.map((item) => [item.key, item]));
  const selectedFields = Array.isArray(columns) && columns.length
    ? columns.map(String)
    : schema.exportFields.map((item) => item.key);
  const denied = selectedFields.filter((key) => !fieldsByKey.has(key));
  if (denied.length) {
    return fail('FIELD_FORBIDDEN', '导出字段不存在或超出当前权限', { fields: denied });
  }
  if (!selectedFields.length) return fail('NO_COLUMNS', '至少选择一个导出字段');
  const filtered = applyFilter(module, authorizedRows, filter, user);
  if (!filtered.ok) return filtered;
  const sorted = applySort(module, filtered.items, sort);
  if (!sorted.ok) return sorted;
  let exportRows;
  if (normalizedRange === 'selected') {
    const selected = new Set((Array.isArray(selectedIds) ? selectedIds : []).map(String));
    if (!selected.size) return fail('NO_SELECTION', '请先选择要导出的记录');
    exportRows = sorted.items.filter((row) => selected.has(String(row.id)));
  } else if (normalizedRange === 'page') {
    const size = Math.max(1, Math.min(200, Math.floor(Number(pageSize) || 20)));
    const current = Math.max(1, Math.floor(Number(page) || 1));
    const offset = (current - 1) * size;
    exportRows = sorted.items.slice(offset, offset + size);
  } else {
    exportRows = sorted.items;
  }
  if (!exportRows.length) {
    return ok({
      module,
      range: normalizedRange,
      count: 0,
      empty: true,
      csv: `${CSV_BOM}${selectedFields.map((key) => escapeCsv(fieldsByKey.get(key).label)).join(',')}\r\n`,
    });
  }
  const definitions = exportFieldDefinitions(user, module);
  const definitionByKey = new Map(definitions.map((item) => [item.key, item]));
  const lines = [
    selectedFields.map((key) => escapeCsv(fieldsByKey.get(key).label)).join(','),
  ];
  for (const row of exportRows) {
    lines.push(selectedFields.map((key) => {
      const definition = definitionByKey.get(key);
      const value = exportValue(row, definition);
      return escapeCsv(safeCsvCell(value, fieldTypeForCsv(definition)));
    }).join(','));
  }
  const csv = `${CSV_BOM}${lines.join('\r\n')}\r\n`;
  const createdAt = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);
  let artifact = null;
  if (persistArtifact) {
    try {
      artifact = artifactWriter({
        kind: 'workspace_export_csv',
        filename: `${module}-export-${createdAt}.csv`,
        mime: 'text/csv; charset=utf-8',
        buffer: Buffer.from(csv, 'utf8'),
        ownerUserid: String(user.userid),
        objectType: 'workspace_export',
        objectId: module,
      });
    } catch (error) {
      return fail('EXPORT_ARTIFACT_FAILED', `导出文件落盘失败：${error?.message || error}`);
    }
  }
  const db = ensureImportExportSchema();
  db.prepare(
    `INSERT INTO workspace_export_audits
      (id,actor_userid,module,range_name,row_count,fields_json,artifact_id,created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(
    uid('exportaudit'),
    String(user.userid),
    module,
    normalizedRange,
    exportRows.length,
    JSON.stringify(selectedFields),
    artifact?.id || '',
    nowSql(),
  );
  return ok({
    module,
    range: normalizedRange,
    count: exportRows.length,
    empty: false,
    filename: artifact?.filename || `${module}-export.csv`,
    mime: 'text/csv; charset=utf-8',
    artifactId: artifact?.id || null,
    downloadUrl: artifact?.id
      ? `/api/files/${encodeURIComponent(artifact.id)}/download`
      : null,
    columns: selectedFields,
    csv,
  });
}

export function getExportArtifact(user, artifactId) {
  const authError = requireUser(user);
  if (authError) return authError;
  const artifact = getArtifact(artifactId);
  if (
    !artifact
    || artifact.ownerUserid !== String(user.userid)
    || artifact.kind !== 'workspace_export_csv'
  ) {
    return fail('NOT_FOUND', '导出文件不存在或无权访问');
  }
  return ok({ artifact });
}

export function __resetImportExportWorkspaceForTest() {
  const db = ensureImportExportSchema();
  db.exec(`
    DELETE FROM workspace_import_actions;
    DELETE FROM workspace_import_batches;
    DELETE FROM workspace_export_audits;
  `);
}

export const WORKSPACE_IMPORT_EXPORT_LIMITS = Object.freeze({
  maxRows: MAX_ROWS,
  maxFileBytes: MAX_FILE_BYTES,
  maxColumns: MAX_COLUMNS,
  batchTtlMs: BATCH_TTL_MS,
});
