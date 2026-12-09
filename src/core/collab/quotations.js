/**
 * O03 最小真实报价模型。
 *
 * 边界：
 *   · 只保存报价单、不可覆盖版本和明细快照，不接商品 ERP。
 *   · 金额只接受整数分；数量使用整数 quantityMilli（1.5 表示为 1500），
 *     折扣使用基点 discountBps（10% 表示为 1000）。最终金额始终由服务端重算。
 *   · 编辑不会覆盖旧版本，而是基于 expectedVersion 追加一个草稿版本。
 *   · 审核必须指定 version。旧版本、过期版本和非待审版本不能审核。
 *   · 所有写操作都必须带 requestId；相同 requestId 重放原结果，不重复写入。
 *
 * 路由接入时可直接调用以下函数。HTTP 层只需把返回值原样序列化：
 *
 *   createQuotation(user, {
 *     requestId, opportunityId, customerId?, quotationNo?, validUntil?,
 *     currency?, items: [{ name, spec?, quantityMilli, unitPriceFen, discountBps? }]
 *   })
 *
 *   saveQuotationDraft(user, quotationId, {
 *     requestId, expectedVersion, customerId?, validUntil?, currency?, items?
 *   })
 *
 *   submitQuotationVersion(user, {
 *     requestId, quotationId, version
 *   })
 *
 *   decideQuotationVersion(user, {
 *     requestId, quotationId, version, decision: 'approve' | 'return', reason?
 *   })
 *
 *   listQuotationVersions(user, quotationId)
 *   getQuotationVersion(user, quotationId, version?)
 *
 * PDF 不在这里直接落盘，也不依赖第三方 PDF 库：
 *
 *   buildQuotationPdfData(user, quotationId, version)
 *   renderQuotationPdfHtml(user, quotationId, version)
 *
 * 前者返回现有导出能力可消费的结构化数据；后者返回可直接打印为 PDF 的
 * UTF-8 HTML。两者都执行同一套对象范围、字段权限和过期状态投影。
 *
 * 返回约定：
 *   { ok:true, ... } 或 { ok:false, code, message, ... }
 *   成功重放的写请求额外带 replayed:true。
 */
import { canDoAction, canReadField } from '../authz.js';
import { canSeeOpportunity } from './visibility.js';
import { ensureCollab, uid, nowSql } from './schema.js';

const MAX_SAFE_FEN = BigInt(Number.MAX_SAFE_INTEGER);
const AMOUNT_PERMISSION = 'project.quotation';
const MAX_ITEMS = 200;

class BusinessError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'BusinessError';
    this.result = { ok: false, code, message, ...extra };
  }
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function ensureQuotationSchema() {
  const db = ensureCollab();
  db.exec(`
    CREATE TABLE IF NOT EXISTS quotation_docs (
      id TEXT PRIMARY KEY,
      opportunity_id TEXT NOT NULL,
      customer_id TEXT,
      quotation_no TEXT NOT NULL,
      latest_version INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_quotation_no
      ON quotation_docs(quotation_no);
    CREATE INDEX IF NOT EXISTS idx_quotation_doc_opportunity
      ON quotation_docs(opportunity_id, updated_at);

    CREATE TABLE IF NOT EXISTS quotation_versions (
      id TEXT PRIMARY KEY,
      quotation_id TEXT NOT NULL,
      opportunity_id TEXT NOT NULL,
      customer_id TEXT,
      version INTEGER NOT NULL,
      status TEXT NOT NULL,
      valid_until TEXT,
      currency TEXT NOT NULL DEFAULT 'CNY',
      amount_fen INTEGER NOT NULL,
      created_by TEXT NOT NULL,
      created_by_name TEXT,
      reviewer_userid TEXT,
      reviewer_name TEXT,
      review_reason TEXT,
      submitted_at TEXT,
      decided_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(quotation_id, version)
    );
    CREATE INDEX IF NOT EXISTS idx_quotation_version_doc
      ON quotation_versions(quotation_id, version);
    CREATE INDEX IF NOT EXISTS idx_quotation_version_status
      ON quotation_versions(status, valid_until);

    CREATE TABLE IF NOT EXISTS quotation_items (
      id TEXT PRIMARY KEY,
      quotation_version_id TEXT NOT NULL,
      name TEXT NOT NULL,
      spec TEXT,
      quantity_milli INTEGER NOT NULL,
      unit_price_fen INTEGER NOT NULL,
      discount_bps INTEGER NOT NULL DEFAULT 0,
      subtotal_fen INTEGER NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      UNIQUE(quotation_version_id, sort_order)
    );
    CREATE INDEX IF NOT EXISTS idx_quotation_item_version
      ON quotation_items(quotation_version_id, sort_order);
  `);
  return db;
}

function requireUser(user) {
  if (!user || !String(user.userid || '').trim() || !String(user.roleCode || user.role || '').trim()) {
    return fail('UNAUTHORIZED', '缺少已认证的用户身份');
  }
  return null;
}

function requireAction(user, action, message) {
  if (!canDoAction(user, action)) {
    return fail('FORBIDDEN', message || '当前岗位无权执行该报价操作');
  }
  return null;
}

function requireVisibleOpportunity(user, opportunityId) {
  if (!canSeeOpportunity(user, { id: opportunityId })) {
    return fail('FORBIDDEN', '无权访问该商机的报价');
  }
  return null;
}

function normalizeText(value, { field, max = 500, required = false } = {}) {
  const text = String(value ?? '').trim();
  if (required && !text) {
    throw new BusinessError('VALIDATION_ERROR', `${field}不能为空`, { field });
  }
  if (text.length > max) {
    throw new BusinessError('VALIDATION_ERROR', `${field}不能超过${max}个字符`, { field });
  }
  return text || null;
}

function normalizeRequestId(value) {
  const requestId = String(value ?? '').trim();
  if (!requestId) {
    throw new BusinessError('REQUEST_ID_REQUIRED', '写操作必须提供 requestId');
  }
  if (requestId.length > 128) {
    throw new BusinessError('INVALID_REQUEST_ID', 'requestId 不能超过128个字符');
  }
  return requestId;
}

function parseInteger(value, { field, min = 0, max = Number.MAX_SAFE_INTEGER }) {
  let big;
  try {
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
      big = BigInt(value.trim());
    } else if (Number.isSafeInteger(value)) {
      big = BigInt(value);
    } else {
      throw new Error('not an integer');
    }
  } catch {
    throw new BusinessError('INVALID_AMOUNT', `${field}必须是整数值`, { field });
  }
  const minBig = BigInt(min);
  const maxBig = BigInt(max);
  if (big < minBig || big > maxBig) {
    throw new BusinessError(
      'INVALID_AMOUNT',
      `${field}必须在${min}到${max}之间`,
      { field },
    );
  }
  return Number(big);
}

function normalizeCurrency(value) {
  const currency = String(value ?? 'CNY').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new BusinessError('INVALID_CURRENCY', '币种必须是三位 ISO 货币代码');
  }
  return currency;
}

function normalizeValidUntil(value, { allowEmpty = true } = {}) {
  if (value == null || String(value).trim() === '') {
    if (allowEmpty) return null;
    throw new BusinessError('VALID_UNTIL_REQUIRED', '提交审核前必须填写报价有效期');
  }
  const text = String(value).trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) {
    throw new BusinessError('INVALID_VALID_UNTIL', '报价有效期必须使用 YYYY-MM-DD 格式');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() !== month - 1
    || parsed.getUTCDate() !== day
  ) {
    throw new BusinessError('INVALID_VALID_UNTIL', '报价有效期不是有效日期');
  }
  return text;
}

function shanghaiDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function isPastValidUntil(validUntil, now = new Date()) {
  return Boolean(validUntil && String(validUntil) < shanghaiDate(now));
}

function effectiveStatus(row, now = new Date()) {
  if (
    row
    && row.valid_until
    && isPastValidUntil(row.valid_until, now)
    && ['DRAFT', 'PENDING_REVIEW', 'APPROVED'].includes(row.status)
  ) {
    return 'EXPIRED';
  }
  return row?.status || null;
}

function calculateSubtotalFen(unitPriceFen, quantityMilli, discountBps) {
  const numerator = BigInt(unitPriceFen)
    * BigInt(quantityMilli)
    * BigInt(10_000 - discountBps);
  const denominator = 10_000_000n;
  const rounded = (numerator + denominator / 2n) / denominator;
  if (rounded > MAX_SAFE_FEN) {
    throw new BusinessError('AMOUNT_OVERFLOW', '报价明细金额超出系统可精确存储范围');
  }
  return Number(rounded);
}

function normalizeItems(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new BusinessError('ITEMS_REQUIRED', '报价单至少需要一条明细');
  }
  if (rawItems.length > MAX_ITEMS) {
    throw new BusinessError('TOO_MANY_ITEMS', `报价单明细不能超过${MAX_ITEMS}条`);
  }
  let total = 0n;
  const items = rawItems.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new BusinessError('INVALID_ITEM', `第${index + 1}条报价明细格式错误`);
    }
    const name = normalizeText(raw.name, {
      field: `items[${index}].name`,
      max: 200,
      required: true,
    });
    const spec = normalizeText(raw.spec, {
      field: `items[${index}].spec`,
      max: 500,
    });
    const quantityMilli = parseInteger(raw.quantityMilli, {
      field: `items[${index}].quantityMilli`,
      min: 1,
      max: 1_000_000_000_000,
    });
    const unitPriceFen = parseInteger(raw.unitPriceFen, {
      field: `items[${index}].unitPriceFen`,
      min: 0,
    });
    const discountBps = parseInteger(raw.discountBps ?? 0, {
      field: `items[${index}].discountBps`,
      min: 0,
      max: 10_000,
    });
    const subtotalFen = calculateSubtotalFen(unitPriceFen, quantityMilli, discountBps);
    total += BigInt(subtotalFen);
    if (total > MAX_SAFE_FEN) {
      throw new BusinessError('AMOUNT_OVERFLOW', '报价总金额超出系统可精确存储范围');
    }
    return {
      name,
      spec,
      quantityMilli,
      unitPriceFen,
      discountBps,
      subtotalFen,
      sortOrder: index,
    };
  });
  return { items, amountFen: Number(total) };
}

function normalizeOpportunityId(value) {
  const id = String(value ?? '').trim();
  if (!id) {
    throw new BusinessError('OPPORTUNITY_REQUIRED', '新增报价单必须关联商机');
  }
  if (id.length > 200) {
    throw new BusinessError('INVALID_OPPORTUNITY', '商机标识过长');
  }
  return id;
}

function normalizeQuotationId(value) {
  const id = String(value ?? '').trim();
  if (!id) {
    throw new BusinessError('QUOTATION_REQUIRED', '缺少报价单标识');
  }
  return id;
}

function normalizeVersion(value, { required = true } = {}) {
  if (value == null || value === '') {
    if (required) throw new BusinessError('VERSION_REQUIRED', '必须指定报价版本');
    return null;
  }
  return parseInteger(value, {
    field: 'version',
    min: 1,
    max: Number.MAX_SAFE_INTEGER,
  });
}

function normalizeDraftSnapshot(input, existing = null) {
  const customerId = input.customerId !== undefined
    ? normalizeText(input.customerId, { field: 'customerId', max: 200 })
    : existing?.customer_id ?? null;
  const validUntil = input.validUntil !== undefined
    ? normalizeValidUntil(input.validUntil)
    : existing?.valid_until ?? null;
  const currency = normalizeCurrency(input.currency ?? existing?.currency ?? 'CNY');
  const rawItems = input.items !== undefined
    ? input.items
    : loadItemsForVersionSnapshot(existing);
  const { items, amountFen } = normalizeItems(rawItems);
  return { customerId, validUntil, currency, items, amountFen };
}

function loadItemsForVersionSnapshot(versionRow) {
  if (!versionRow?.id) return null;
  const rows = ensureQuotationSchema().prepare(
    'SELECT * FROM quotation_items WHERE quotation_version_id=? ORDER BY sort_order',
  ).all(versionRow.id);
  return rows.map((row) => ({
    name: row.name,
    spec: row.spec,
    quantityMilli: Number(row.quantity_milli),
    unitPriceFen: Number(row.unit_price_fen),
    discountBps: Number(row.discount_bps),
  }));
}

function actionKey(prefix, requestId) {
  return `${prefix}:${requestId}`;
}

function readAction(id) {
  const row = ensureQuotationSchema().prepare('SELECT * FROM actions WHERE id=?').get(id);
  if (!row) return null;
  let result = null;
  try {
    result = row.result ? JSON.parse(row.result) : null;
  } catch {
    result = null;
  }
  return { ...row, result };
}

function claimAction({ id, actor, type, targetId, payload }) {
  const db = ensureQuotationSchema();
  const inserted = db.prepare(
    `INSERT OR IGNORE INTO actions
      (id,actor,type,target_id,payload,status,result,created_at)
     VALUES (?,?,?,?,?,'EXECUTING',NULL,?)`,
  ).run(id, actor, type, targetId, JSON.stringify(payload || {}), nowSql());
  if (inserted.changes === 1) return { claimed: true, id };

  const row = readAction(id);
  if (
    !row
    || String(row.actor || '') !== String(actor || '')
    || String(row.type || '') !== String(type || '')
    || String(row.target_id || '') !== String(targetId || '')
  ) {
    return {
      claimed: false,
      replayed: false,
      result: fail('CONFLICT', '同一 requestId 已用于其他业务操作'),
    };
  }
  if (row.status === 'DONE') {
    return {
      claimed: false,
      replayed: true,
      result: { ...(row.result || { ok: true }), replayed: true },
    };
  }
  if (row.status === 'FAILED') {
    return {
      claimed: false,
      replayed: true,
      result: { ...(row.result || fail('REQUEST_FAILED', '该请求此前执行失败')), replayed: true },
    };
  }
  return {
    claimed: false,
    replayed: false,
    result: fail('IN_PROGRESS', '同一请求正在处理中，请先查询结果'),
  };
}

function finishAction(id, result) {
  ensureQuotationSchema().prepare(
    "UPDATE actions SET status='DONE',result=? WHERE id=?",
  ).run(JSON.stringify(result), id);
}

function failClaimedAction(id, result) {
  try {
    ensureQuotationSchema().prepare(
      "UPDATE actions SET status='FAILED',result=? WHERE id=?",
    ).run(JSON.stringify(result), id);
  } catch {
    // 调用方仍收到原始业务错误；动作租约由后续运维核查。
  }
}

function asBusinessResult(error) {
  if (error instanceof BusinessError) return error.result;
  if (/UNIQUE constraint failed: quotation_docs\.quotation_no/i.test(String(error?.message || ''))) {
    return fail('QUOTATION_NO_EXISTS', '报价单号已存在，请更换报价单号');
  }
  return fail('QUOTATION_WRITE_FAILED', '报价单写入失败，请稍后重试');
}

function transact(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
    throw error;
  }
}

function getDocument(quotationId) {
  return ensureQuotationSchema().prepare(
    'SELECT * FROM quotation_docs WHERE id=?',
  ).get(quotationId) || null;
}

function getVersionRow(quotationId, version) {
  return ensureQuotationSchema().prepare(
    'SELECT * FROM quotation_versions WHERE quotation_id=? AND version=?',
  ).get(quotationId, version) || null;
}

function getItems(versionId) {
  return ensureQuotationSchema().prepare(
    'SELECT * FROM quotation_items WHERE quotation_version_id=? ORDER BY sort_order',
  ).all(versionId);
}

function insertItems(db, versionId, items) {
  const statement = db.prepare(
    `INSERT INTO quotation_items
      (id,quotation_version_id,name,spec,quantity_milli,unit_price_fen,
       discount_bps,subtotal_fen,sort_order)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  );
  for (const item of items) {
    statement.run(
      uid('qitem'),
      versionId,
      item.name,
      item.spec,
      item.quantityMilli,
      item.unitPriceFen,
      item.discountBps,
      item.subtotalFen,
      item.sortOrder,
    );
  }
}

function insertVersion(db, {
  quotationId,
  opportunityId,
  customerId,
  version,
  validUntil,
  currency,
  amountFen,
  createdBy,
  createdByName,
  items,
}) {
  const versionId = uid('qver');
  const timestamp = nowSql();
  db.prepare(
    `INSERT INTO quotation_versions
      (id,quotation_id,opportunity_id,customer_id,version,status,valid_until,
       currency,amount_fen,created_by,created_by_name,created_at,updated_at)
     VALUES (?,?,?,?,?,'DRAFT',?,?,?,?,?,?,?)`,
  ).run(
    versionId,
    quotationId,
    opportunityId,
    customerId,
    version,
    validUntil,
    currency,
    amountFen,
    createdBy,
    createdByName,
    timestamp,
    timestamp,
  );
  insertItems(db, versionId, items);
  return getVersionRow(quotationId, version);
}

function sanitizeItems(user, rows) {
  const amountVisible = canReadField(user, AMOUNT_PERMISSION);
  return rows.map((row) => {
    const item = {
      id: row.id,
      name: row.name,
      spec: row.spec,
      quantityMilli: Number(row.quantity_milli),
      sortOrder: Number(row.sort_order),
    };
    if (amountVisible) {
      item.unitPriceFen = Number(row.unit_price_fen);
      item.discountBps = Number(row.discount_bps);
      item.subtotalFen = Number(row.subtotal_fen);
    } else {
      item.unitPriceFen = null;
      item.discountBps = null;
      item.subtotalFen = null;
    }
    return item;
  });
}

function serializeVersion(user, doc, row, rows = null) {
  const amountVisible = canReadField(user, AMOUNT_PERMISSION);
  const status = effectiveStatus(row);
  return {
    quotationId: doc.id,
    quotationNo: doc.quotation_no,
    opportunityId: row.opportunity_id,
    customerId: row.customer_id,
    version: Number(row.version),
    status,
    storedStatus: row.status,
    expired: status === 'EXPIRED',
    validUntil: row.valid_until,
    currency: row.currency,
    amountHidden: !amountVisible,
    amountFen: amountVisible ? Number(row.amount_fen) : null,
    items: sanitizeItems(user, rows || getItems(row.id)),
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    submittedAt: row.submitted_at,
    reviewerUserid: row.reviewer_userid,
    reviewerName: row.reviewer_name,
    reviewReason: row.review_reason,
    decidedAt: row.decided_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function loadVisibleVersion(user, quotationId, version = null, { requireLatest = false } = {}) {
  const doc = getDocument(quotationId);
  if (!doc) return { error: fail('NOT_FOUND', '报价单不存在') };
  const visibilityError = requireVisibleOpportunity(user, doc.opportunity_id);
  if (visibilityError) return { error: visibilityError };
  const targetVersion = version == null ? Number(doc.latest_version) : version;
  const row = getVersionRow(quotationId, targetVersion);
  if (!row) return { error: fail('VERSION_NOT_FOUND', `报价版本 V${targetVersion} 不存在`) };
  if (requireLatest && Number(doc.latest_version) !== Number(targetVersion)) {
    return {
      error: fail(
        'STALE_VERSION',
        `必须处理最新版本 V${doc.latest_version}`,
        { latestVersion: Number(doc.latest_version) },
      ),
    };
  }
  return { doc, row };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatFen(amountFen, currency) {
  if (amountFen == null) return '按权限隐藏';
  const sign = amountFen < 0 ? '-' : '';
  const absolute = Math.abs(amountFen);
  const major = Math.floor(absolute / 100);
  const minor = String(absolute % 100).padStart(2, '0');
  return `${sign}${currency} ${major.toLocaleString('zh-CN')}.${minor}`;
}

function exportFilename(quotation) {
  const safeNo = String(quotation.quotationNo || 'quotation')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'quotation';
  return `${safeNo}-V${quotation.version}.html`;
}

export function createQuotation(user, input = {}) {
  const authError = requireUser(user);
  if (authError) return authError;
  const actionError = requireAction(user, 'opportunity.manage', '仅业务、合伙人或管理员可新建报价单');
  if (actionError) return actionError;

  let requestId;
  let opportunityId;
  let key;
  let claim;
  try {
    requestId = normalizeRequestId(input.requestId);
    opportunityId = normalizeOpportunityId(input.opportunityId);
    const visibilityError = requireVisibleOpportunity(user, opportunityId);
    if (visibilityError) return visibilityError;
    key = actionKey('quotation:create', requestId);
    claim = claimAction({
      id: key,
      actor: user.userid,
      type: 'quotation.create',
      targetId: opportunityId,
      payload: {
        quotationNo: input.quotationNo || null,
        customerId: input.customerId || null,
      },
    });
    if (!claim.claimed) return claim.result;

    const snapshot = normalizeDraftSnapshot(input);
    const quotationNo = input.quotationNo == null
      ? uid('Q')
      : normalizeText(input.quotationNo, {
        field: 'quotationNo',
        max: 80,
        required: true,
      });
    const db = ensureQuotationSchema();
    const result = transact(db, () => {
      const duplicate = db.prepare(
        'SELECT id FROM quotation_docs WHERE quotation_no=?',
      ).get(quotationNo);
      if (duplicate) {
        throw new BusinessError('QUOTATION_NO_EXISTS', '报价单号已存在，请更换报价单号');
      }
      const quotationId = uid('quotation');
      const timestamp = nowSql();
      db.prepare(
        `INSERT INTO quotation_docs
          (id,opportunity_id,customer_id,quotation_no,latest_version,
           created_by,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?)`,
      ).run(
        quotationId,
        opportunityId,
        snapshot.customerId,
        quotationNo,
        1,
        user.userid,
        timestamp,
        timestamp,
      );
      const row = insertVersion(db, {
        quotationId,
        opportunityId,
        customerId: snapshot.customerId,
        version: 1,
        validUntil: snapshot.validUntil,
        currency: snapshot.currency,
        amountFen: snapshot.amountFen,
        createdBy: user.userid,
        createdByName: user.name || null,
        items: snapshot.items,
      });
      const doc = getDocument(quotationId);
      const response = {
        ok: true,
        quotation: serializeVersion(user, doc, row),
      };
      finishAction(key, response);
      return response;
    });
    return result;
  } catch (error) {
    const result = asBusinessResult(error);
    if (claim?.claimed) failClaimedAction(key, result);
    return result;
  }
}

export function saveQuotationDraft(user, quotationIdInput, input = {}) {
  const authError = requireUser(user);
  if (authError) return authError;
  const actionError = requireAction(user, 'opportunity.manage', '仅业务、合伙人或管理员可编辑报价草稿');
  if (actionError) return actionError;

  let quotationId;
  let expectedVersion;
  let key;
  let claim;
  try {
    quotationId = normalizeQuotationId(quotationIdInput);
    const requestId = normalizeRequestId(input.requestId);
    expectedVersion = normalizeVersion(input.expectedVersion);
    const initialDoc = getDocument(quotationId);
    if (!initialDoc) return fail('NOT_FOUND', '报价单不存在');
    const visibilityError = requireVisibleOpportunity(user, initialDoc.opportunity_id);
    if (visibilityError) return visibilityError;
    key = actionKey('quotation:save', requestId);
    claim = claimAction({
      id: key,
      actor: user.userid,
      type: 'quotation.save',
      targetId: quotationId,
      payload: { expectedVersion },
    });
    if (!claim.claimed) return claim.result;

    const db = ensureQuotationSchema();
    const result = transact(db, () => {
      const doc = getDocument(quotationId);
      if (!doc) throw new BusinessError('NOT_FOUND', '报价单不存在');
      if (Number(doc.latest_version) !== expectedVersion) {
        throw new BusinessError(
          'STALE_VERSION',
          `报价单已更新到 V${doc.latest_version}，请刷新后重试`,
          { latestVersion: Number(doc.latest_version) },
        );
      }
      const previous = getVersionRow(quotationId, expectedVersion);
      if (!previous) {
        throw new BusinessError('VERSION_NOT_FOUND', `报价版本 V${expectedVersion} 不存在`);
      }
      if (input.opportunityId != null
        && String(input.opportunityId).trim() !== String(doc.opportunity_id)) {
        throw new BusinessError('OPPORTUNITY_IMMUTABLE', '报价单创建后不能更换关联商机');
      }
      const snapshot = normalizeDraftSnapshot(input, previous);
      const nextVersion = expectedVersion + 1;
      const timestamp = nowSql();
      db.prepare(
        `UPDATE quotation_versions
         SET status='SUPERSEDED', updated_at=?
         WHERE quotation_id=? AND version=? AND status IN ('DRAFT','PENDING_REVIEW')`,
      ).run(timestamp, quotationId, expectedVersion);
      const updated = db.prepare(
        `UPDATE quotation_docs
         SET customer_id=?, latest_version=?, updated_at=?
         WHERE id=? AND latest_version=?`,
      ).run(snapshot.customerId, nextVersion, timestamp, quotationId, expectedVersion);
      if (updated.changes !== 1) {
        throw new BusinessError('STALE_VERSION', '报价单版本发生并发变化，请刷新后重试');
      }
      const row = insertVersion(db, {
        quotationId,
        opportunityId: doc.opportunity_id,
        customerId: snapshot.customerId,
        version: nextVersion,
        validUntil: snapshot.validUntil,
        currency: snapshot.currency,
        amountFen: snapshot.amountFen,
        createdBy: user.userid,
        createdByName: user.name || null,
        items: snapshot.items,
      });
      const response = {
        ok: true,
        quotation: serializeVersion(user, getDocument(quotationId), row),
      };
      finishAction(key, response);
      return response;
    });
    return result;
  } catch (error) {
    const result = asBusinessResult(error);
    if (claim?.claimed) failClaimedAction(key, result);
    return result;
  }
}

export function submitQuotationVersion(user, input = {}) {
  const authError = requireUser(user);
  if (authError) return authError;
  const actionError = requireAction(user, 'opportunity.manage', '当前岗位无权提交报价审核');
  if (actionError) return actionError;

  let quotationId;
  let version;
  let key;
  let claim;
  try {
    quotationId = normalizeQuotationId(input.quotationId);
    version = normalizeVersion(input.version);
    const requestId = normalizeRequestId(input.requestId);
    const loaded = loadVisibleVersion(user, quotationId, version, { requireLatest: true });
    if (loaded.error) return loaded.error;
    key = actionKey('quotation:submit', requestId);
    claim = claimAction({
      id: key,
      actor: user.userid,
      type: 'quotation.submit',
      targetId: quotationId,
      payload: { version },
    });
    if (!claim.claimed) return claim.result;

    const db = ensureQuotationSchema();
    const result = transact(db, () => {
      const current = loadVisibleVersion(user, quotationId, version, { requireLatest: true });
      if (current.error) throw new BusinessError(
        current.error.code,
        current.error.message,
        current.error,
      );
      if (current.row.status !== 'DRAFT') {
        throw new BusinessError(
          'INVALID_STATUS',
          current.row.status === 'PENDING_REVIEW'
            ? '该报价版本已经提交审核'
            : `当前状态 ${current.row.status} 不能提交审核`,
        );
      }
      if (!current.row.valid_until) {
        throw new BusinessError('VALID_UNTIL_REQUIRED', '提交审核前必须填写报价有效期');
      }
      if (isPastValidUntil(current.row.valid_until)) {
        throw new BusinessError('QUOTATION_EXPIRED', '报价已过有效期，不能提交审核');
      }
      if (getItems(current.row.id).length === 0) {
        throw new BusinessError('ITEMS_REQUIRED', '报价单至少需要一条明细');
      }
      const timestamp = nowSql();
      db.prepare(
        `UPDATE quotation_versions
         SET status='PENDING_REVIEW', submitted_at=?, updated_at=?
         WHERE quotation_id=? AND version=? AND status='DRAFT'`,
      ).run(timestamp, timestamp, quotationId, version);
      db.prepare(
        'UPDATE quotation_docs SET updated_at=? WHERE id=?',
      ).run(timestamp, quotationId);
      const row = getVersionRow(quotationId, version);
      const response = {
        ok: true,
        quotation: serializeVersion(user, getDocument(quotationId), row),
        message: `报价 V${version} 已提交审核`,
      };
      finishAction(key, response);
      return response;
    });
    return result;
  } catch (error) {
    const result = asBusinessResult(error);
    if (claim?.claimed) failClaimedAction(key, result);
    return result;
  }
}

export function decideQuotationVersion(user, input = {}) {
  const authError = requireUser(user);
  if (authError) return authError;
  const actionError = requireAction(user, 'review.decide', '仅商务或管理员可审核报价');
  if (actionError) return actionError;

  let quotationId;
  let version;
  let decision;
  let reason;
  let key;
  let claim;
  try {
    quotationId = normalizeQuotationId(input.quotationId);
    version = normalizeVersion(input.version);
    decision = String(input.decision || '').trim().toLowerCase();
    if (!['approve', 'return'].includes(decision)) {
      throw new BusinessError('INVALID_DECISION', '审核结论必须是 approve 或 return');
    }
    reason = normalizeText(input.reason, { field: 'reason', max: 1000 });
    if (decision === 'return' && !reason) {
      throw new BusinessError('REASON_REQUIRED', '退回报价必须填写原因');
    }
    const requestId = normalizeRequestId(input.requestId);
    const loaded = loadVisibleVersion(user, quotationId, version, { requireLatest: true });
    if (loaded.error) return loaded.error;
    key = actionKey('quotation:decide', requestId);
    claim = claimAction({
      id: key,
      actor: user.userid,
      type: 'quotation.decide',
      targetId: quotationId,
      payload: { version, decision, reason },
    });
    if (!claim.claimed) return claim.result;

    const db = ensureQuotationSchema();
    const result = transact(db, () => {
      const current = loadVisibleVersion(user, quotationId, version, { requireLatest: true });
      if (current.error) throw new BusinessError(
        current.error.code,
        current.error.message,
        current.error,
      );
      if (current.row.status !== 'PENDING_REVIEW') {
        throw new BusinessError(
          current.row.status === 'APPROVED' || current.row.status === 'RETURNED'
            ? 'ALREADY_DECIDED'
            : 'INVALID_STATUS',
          current.row.status === 'APPROVED' || current.row.status === 'RETURNED'
            ? `报价 V${version} 已完成审核`
            : `当前状态 ${current.row.status} 不能审核`,
        );
      }
      if (!current.row.valid_until) {
        throw new BusinessError('VALID_UNTIL_REQUIRED', '报价缺少有效期，不能审核');
      }
      if (isPastValidUntil(current.row.valid_until)) {
        throw new BusinessError('QUOTATION_EXPIRED', '报价已过有效期，不能审核');
      }
      const timestamp = nowSql();
      const nextStatus = decision === 'approve' ? 'APPROVED' : 'RETURNED';
      const updated = db.prepare(
        `UPDATE quotation_versions
         SET status=?, reviewer_userid=?, reviewer_name=?, review_reason=?,
             decided_at=?, updated_at=?
         WHERE quotation_id=? AND version=? AND status='PENDING_REVIEW'`,
      ).run(
        nextStatus,
        user.userid,
        user.name || null,
        reason,
        timestamp,
        timestamp,
        quotationId,
        version,
      );
      if (updated.changes !== 1) {
        throw new BusinessError('ALREADY_DECIDED', '该报价版本已被其他审核人处理');
      }
      db.prepare(
        'UPDATE quotation_docs SET updated_at=? WHERE id=?',
      ).run(timestamp, quotationId);
      const row = getVersionRow(quotationId, version);
      const response = {
        ok: true,
        quotation: serializeVersion(user, getDocument(quotationId), row),
        message: decision === 'approve'
          ? `报价 V${version} 已审核通过`
          : `报价 V${version} 已退回`,
      };
      finishAction(key, response);
      return response;
    });
    return result;
  } catch (error) {
    const result = asBusinessResult(error);
    if (claim?.claimed) failClaimedAction(key, result);
    return result;
  }
}

export function listQuotationVersions(user, quotationIdInput) {
  const authError = requireUser(user);
  if (authError) return authError;
  let quotationId;
  try {
    quotationId = normalizeQuotationId(quotationIdInput);
  } catch (error) {
    return asBusinessResult(error);
  }
  const doc = getDocument(quotationId);
  if (!doc) return fail('NOT_FOUND', '报价单不存在');
  const visibilityError = requireVisibleOpportunity(user, doc.opportunity_id);
  if (visibilityError) return visibilityError;
  const rows = ensureQuotationSchema().prepare(
    'SELECT * FROM quotation_versions WHERE quotation_id=? ORDER BY version',
  ).all(quotationId);
  return {
    ok: true,
    quotationId: doc.id,
    quotationNo: doc.quotation_no,
    currentVersion: Number(doc.latest_version),
    versions: rows.map((row) => serializeVersion(user, doc, row)),
  };
}

export function listQuotationsForOpportunity(user, opportunityIdInput) {
  const authError = requireUser(user);
  if (authError) return authError;
  let opportunityId;
  try {
    opportunityId = normalizeOpportunityId(opportunityIdInput);
  } catch (error) {
    return asBusinessResult(error);
  }
  const visibilityError = requireVisibleOpportunity(user, opportunityId);
  if (visibilityError) return visibilityError;
  const rows = ensureQuotationSchema().prepare(
    `SELECT * FROM quotation_docs
     WHERE opportunity_id=?
     ORDER BY updated_at DESC, id DESC`,
  ).all(opportunityId);
  const items = [];
  for (const doc of rows) {
    const latest = getVersionRow(doc.id, Number(doc.latest_version));
    if (!latest) continue;
    items.push(serializeVersion(user, doc, latest));
  }
  return {
    ok: true,
    opportunityId,
    items,
  };
}

export function getQuotationVersion(user, quotationIdInput, versionInput = null) {
  const authError = requireUser(user);
  if (authError) return authError;
  let quotationId;
  let version;
  try {
    quotationId = normalizeQuotationId(quotationIdInput);
    version = normalizeVersion(versionInput, { required: false });
  } catch (error) {
    return asBusinessResult(error);
  }
  const loaded = loadVisibleVersion(user, quotationId, version);
  if (loaded.error) return loaded.error;
  return {
    ok: true,
    quotation: serializeVersion(user, loaded.doc, loaded.row),
  };
}

export function buildQuotationPdfData(user, quotationId, version) {
  const result = getQuotationVersion(user, quotationId, version);
  if (!result.ok) return result;
  const quotation = result.quotation;
  const data = {
    title: '报价单',
    quotationNo: quotation.quotationNo,
    version: quotation.version,
    status: quotation.status,
    opportunityId: quotation.opportunityId,
    customerId: quotation.customerId,
    validUntil: quotation.validUntil,
    currency: quotation.currency,
    amountHidden: quotation.amountHidden,
    amountFen: quotation.amountFen,
    amountText: formatFen(quotation.amountFen, quotation.currency),
    items: quotation.items,
    reviewerName: quotation.reviewerName,
    reviewReason: quotation.reviewReason,
    generatedAt: nowSql(),
  };
  return {
    ok: true,
    format: 'quotation-export-v1',
    filename: exportFilename(quotation),
    data,
  };
}

export function renderQuotationPdfHtml(user, quotationId, version) {
  const built = buildQuotationPdfData(user, quotationId, version);
  if (!built.ok) return built;
  const { data } = built;
  const itemRows = data.items.map((item, index) => {
    const unitPrice = item.unitPriceFen == null
      ? '按权限隐藏'
      : formatFen(item.unitPriceFen, data.currency);
    const subtotal = item.subtotalFen == null
      ? '按权限隐藏'
      : formatFen(item.subtotalFen, data.currency);
    const discount = item.discountBps == null
      ? '按权限隐藏'
      : `${(item.discountBps / 100).toFixed(2)}%`;
    return `<tr>
      <td>${index + 1}</td>
      <td>${escapeHtml(item.name)}</td>
      <td>${escapeHtml(item.spec || '—')}</td>
      <td>${(item.quantityMilli / 1000).toLocaleString('zh-CN')}</td>
      <td>${escapeHtml(unitPrice)}</td>
      <td>${escapeHtml(discount)}</td>
      <td>${escapeHtml(subtotal)}</td>
    </tr>`;
  }).join('');
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(data.quotationNo)} V${data.version}</title>
  <style>
    @page { size: A4; margin: 16mm; }
    body { margin: 0; color: #17221d; font: 13px/1.55 "Noto Sans SC", "Microsoft YaHei", sans-serif; }
    h1 { margin: 0 0 4px; font-size: 26px; }
    .meta { margin-bottom: 22px; color: #5b655f; }
    table { width: 100%; border-collapse: collapse; }
    th, td { border: 1px solid #d8ddd9; padding: 8px; vertical-align: top; }
    th { background: #f2f5f2; text-align: left; }
    td:nth-child(1), td:nth-child(4), td:nth-child(5), td:nth-child(6), td:nth-child(7) {
      white-space: nowrap;
    }
    .summary { margin-top: 18px; display: flex; justify-content: flex-end; }
    .total { min-width: 260px; border-top: 2px solid #183f32; padding-top: 10px; font-size: 16px; }
    .note { margin-top: 22px; color: #69736d; font-size: 11px; }
    .status { display: inline-block; margin-left: 8px; border: 1px solid #c9a45d; padding: 1px 7px; color: #815d17; }
  </style>
</head>
<body>
  <h1>${escapeHtml(data.title)}<span class="status">${escapeHtml(data.status)}</span></h1>
  <div class="meta">
    报价单号 ${escapeHtml(data.quotationNo)} · 版本 V${data.version}
    · 有效期至 ${escapeHtml(data.validUntil || '未填写')}
  </div>
  <table>
    <thead>
      <tr><th>序号</th><th>项目</th><th>规格</th><th>数量</th><th>单价</th><th>折扣</th><th>小计</th></tr>
    </thead>
    <tbody>${itemRows}</tbody>
  </table>
  <div class="summary">
    <div class="total">报价合计：${escapeHtml(data.amountText)}</div>
  </div>
  <div class="note">
    ${data.status === 'DRAFT' ? '当前为草稿，仅供内部核对，不能对外发送。' : ''}
    ${data.status === 'PENDING_REVIEW' ? '当前版本待审核，不能对外发送。' : ''}
    ${data.status === 'RETURNED' ? '当前版本已退回，不能对外发送。' : ''}
    ${data.status === 'EXPIRED' ? '当前报价已过有效期，请重新确认。' : ''}
    导出时间 ${escapeHtml(data.generatedAt)}。金额单位为分存储，展示时转换为货币两位小数。
  </div>
</body>
</html>`;
  return {
    ok: true,
    filename: built.filename,
    mime: 'text/html; charset=utf-8',
    html,
    data,
  };
}

/** 仅测试使用：清空本模块的表和请求键，不影响其他业务表。 */
export function __resetQuotationsForTest() {
  const db = ensureQuotationSchema();
  db.exec('DELETE FROM quotation_items; DELETE FROM quotation_versions; DELETE FROM quotation_docs;');
  db.prepare("DELETE FROM actions WHERE type LIKE 'quotation.%'").run();
}
