/**
 * V4 §13.1 财务多期台账（真实数据，协作库）
 * 对象：合同 → 应收节点(多期) → 发票(可多次) → 到账(可多次) → 核销分配。
 * 规则：金额以「分」整数存储避免浮点；部分到账不清零应收；超额分配检查；
 *      无依据不确认到账（须财务人工确认）；已确认记录走修正不删除。
 */
import { ensureCollab, uid, nowSql } from './schema.js';
import { canDoAction, canReadField } from '../authz.js';
import { readAsset } from '../files/store.js';

const yuan2fen = (y) => Math.round(Number(y) * 100);
const fen2yuan = (f) => (Number(f) / 100);

function ensure() {
  const db = ensureCollab();
  db.exec(`
    CREATE TABLE IF NOT EXISTS fin_contracts (
      id TEXT PRIMARY KEY, project_id TEXT, project_number TEXT, customer TEXT,
      contract_no TEXT, amount_fen INTEGER NOT NULL DEFAULT 0, currency TEXT DEFAULT 'CNY',
      tax_mode TEXT, terms TEXT, status TEXT DEFAULT 'ACTIVE', created_by TEXT, created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS fin_receivables (
      id TEXT PRIMARY KEY, contract_id TEXT NOT NULL, seq INTEGER, condition TEXT,
      amount_fen INTEGER NOT NULL DEFAULT 0, due_date TEXT,
      settled_fen INTEGER NOT NULL DEFAULT 0, status TEXT DEFAULT 'OPEN', created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS fin_invoices (
      id TEXT PRIMARY KEY, contract_id TEXT, receivable_id TEXT, invoice_no TEXT,
      amount_fen INTEGER NOT NULL DEFAULT 0, date TEXT, evidence TEXT, created_by TEXT, created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS fin_receipts (
      id TEXT PRIMARY KEY, contract_id TEXT, amount_fen INTEGER NOT NULL DEFAULT 0,
      received_date TEXT, payer TEXT, evidence TEXT, confirmed_by TEXT, created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS fin_allocations (
      id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL, receivable_id TEXT NOT NULL,
      amount_fen INTEGER NOT NULL DEFAULT 0, by_user TEXT, created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS fin_operation_keys (
      request_id TEXT PRIMARY KEY,
      actor_userid TEXT,
      operation TEXT NOT NULL,
      target_id TEXT,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS fin_contract_attachment_versions (
      id TEXT PRIMARY KEY,
      contract_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      file_id TEXT NOT NULL,
      original_name TEXT,
      mime TEXT,
      size INTEGER,
      sha256 TEXT,
      status TEXT NOT NULL DEFAULT 'ATTACHED',
      attached_by TEXT,
      attached_at TEXT NOT NULL,
      verified_by TEXT,
      verified_at TEXT,
      change_reason TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(contract_id, version)
    );
    CREATE INDEX IF NOT EXISTS idx_fin_contract_attachment
      ON fin_contract_attachment_versions(contract_id, version DESC);
    CREATE TABLE IF NOT EXISTS fin_contract_events (
      id TEXT PRIMARY KEY,
      contract_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      actor_userid TEXT,
      actor_name TEXT,
      from_status TEXT,
      to_status TEXT,
      revision INTEGER,
      payload_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_fin_contract_events
      ON fin_contract_events(contract_id, created_at DESC);
  `);
  const operationColumns = new Set(
    db.prepare('PRAGMA table_info(fin_operation_keys)').all().map((row) => row.name),
  );
  if (!operationColumns.has('actor_userid')) {
    db.exec('ALTER TABLE fin_operation_keys ADD COLUMN actor_userid TEXT');
  }
  // 任务书 §6/§7：扩展 fin_contracts 合同核验字段（幂等 ALTER，兼容已存在的旧表）。
  ensureContractColumns(db);
  return db;
}

/**
 * 合同核验字段扩展 + 迁移（任务书 §6）。
 * 新增列：verification_status/entity_id/signed_at/effective_from/effective_to/no_expiry/
 *         attachment_id/verified_by/verified_at/revision。
 * 迁移：旧 status='ACTIVE' 的行 → verification_status='LEGACY_UNVERIFIED'（不自动放行）。
 * 幂等：仅当列不存在时 ALTER；已存在则仅做迁移补正。
 */
export const CONTRACT_VERIFY_COLUMNS = [
  ['verification_status', "TEXT DEFAULT 'LEGACY_UNVERIFIED'"],
  ['customer_id', 'TEXT'],
  ['opportunity_id', 'TEXT'],
  ['entity_id', 'TEXT'],
  ['signed_at', 'TEXT'],
  ['effective_from', 'TEXT'],
  ['effective_to', 'TEXT'],
  ['no_expiry', 'INTEGER DEFAULT 0'],
  ['attachment_id', 'TEXT'],
  ['verified_by', 'TEXT'],
  ['verified_at', 'TEXT'],
  ['revision', 'INTEGER DEFAULT 0'],
];

let _contractColsEnsured = false;
export function ensureContractColumns(db) {
  const cols = db.prepare('PRAGMA table_info(fin_contracts)').all();
  if (cols.length === 0) return; // 表尚未建（理论不会发生，建表在本函数前执行）
  const existing = new Set(cols.map((c) => c.name));
  let added = false;
  for (const [name, ddl] of CONTRACT_VERIFY_COLUMNS) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE fin_contracts ADD COLUMN ${name} ${ddl}`);
      added = true;
    }
  }
  // 迁移：旧 ACTIVE 行（或从未设置过核验状态的行）→ LEGACY_UNVERIFIED（不自动放行）。
  // 仅当状态为空/NULL 或仍是 ACTIVE 时才回填，已被核验/草稿等状态不覆盖。
  db.exec(`UPDATE fin_contracts
             SET verification_status='LEGACY_UNVERIFIED'
           WHERE verification_status IS NULL OR verification_status='' OR verification_status='ACTIVE'`);
  // 旧 status='ACTIVE' 保留原状态语义（金额/应收/发票/收款能力不变），此处不改 status 列。
  _contractColsEnsured = true;
  return { added };
}

// ---- 合同 ----
export function listContracts() { return ensure().prepare('SELECT * FROM fin_contracts ORDER BY created_at DESC').all(); }

/**
 * Contract-ledger integrity snapshot.
 *
 * Historical imports created child rows before every parent contract was
 * migrated. Expose those rows instead of silently treating the ledger as
 * empty or deleting data automatically.
 */
export function dataQuality() {
  const db = ensure();
  const scalar = (sql) => Number(db.prepare(sql).get()?.count || 0);
  const orphans = {
    receivables: scalar(`
      SELECT COUNT(*) AS count
      FROM fin_receivables r
      LEFT JOIN fin_contracts c ON c.id = r.contract_id
      WHERE c.id IS NULL
    `),
    invoices: scalar(`
      SELECT COUNT(*) AS count
      FROM fin_invoices i
      LEFT JOIN fin_contracts c ON c.id = i.contract_id
      WHERE i.contract_id IS NOT NULL AND c.id IS NULL
    `),
    receipts: scalar(`
      SELECT COUNT(*) AS count
      FROM fin_receipts r
      LEFT JOIN fin_contracts c ON c.id = r.contract_id
      WHERE r.contract_id IS NOT NULL AND c.id IS NULL
    `),
    allocations: scalar(`
      SELECT COUNT(*) AS count
      FROM fin_allocations a
      LEFT JOIN fin_receipts r ON r.id = a.receipt_id
      LEFT JOIN fin_receivables v ON v.id = a.receivable_id
      WHERE r.id IS NULL OR v.id IS NULL
    `),
    contractAttachments: scalar(`
      SELECT COUNT(*) AS count
      FROM fin_contract_attachment_versions a
      LEFT JOIN fin_contracts c ON c.id = a.contract_id
      WHERE c.id IS NULL
    `),
    contractEvents: scalar(`
      SELECT COUNT(*) AS count
      FROM fin_contract_events e
      LEFT JOIN fin_contracts c ON c.id = e.contract_id
      WHERE c.id IS NULL
    `),
  };
  const totalOrphans = Object.values(orphans).reduce((sum, value) => sum + value, 0);
  return {
    ok: totalOrphans === 0,
    contracts: scalar('SELECT COUNT(*) AS count FROM fin_contracts'),
    orphans,
    totalOrphans,
    message: totalOrphans
      ? `发现 ${totalOrphans} 条未挂接有效合同或核销关系的财务记录，请人工核对`
      : '合同与财务子表关系完整',
  };
}

export function getContract(contractId) {
  return ensure().prepare('SELECT * FROM fin_contracts WHERE id=?').get(contractId) || null;
}

// ---- 合同核验状态机（任务书 §6）----
// 状态：DRAFT → PENDING_REVIEW → VERIFIED ；异常：REJECTED / VOIDED / EXPIRED / LEGACY_UNVERIFIED
// 旧 LEGACY_UNVERIFIED 必须走 submitForVerification → verifyContract 才能放行（不自动放行）。
export const CONTRACT_VERIFY_STATUS = {
  DRAFT: 'DRAFT',
  PENDING_REVIEW: 'PENDING_REVIEW',
  VERIFIED: 'VERIFIED',
  REJECTED: 'REJECTED',
  VOIDED: 'VOIDED',
  EXPIRED: 'EXPIRED',
  LEGACY_UNVERIFIED: 'LEGACY_UNVERIFIED',
};

const isFinanceOrAdmin = (user) => Boolean(user) && (canDoAction(user, 'finance.record') || Number(user.level || 0) >= 100);

function revisionMismatch(contract, expectedRevision) {
  if (expectedRevision == null) return null;
  const expected = Number(expectedRevision);
  if (!Number.isInteger(expected) || expected < 0) {
    return { ok: false, code: 'BAD_REVISION', message: 'expectedRevision 必须是非负整数' };
  }
  if (expected !== Number(contract.revision || 0)) {
    return {
      ok: false,
      code: 'STALE_CONTRACT_REVISION',
      message: `合同版本已变化（期望 ${expected}，当前 ${Number(contract.revision || 0)}），请刷新后重试`,
      currentRevision: Number(contract.revision || 0),
    };
  }
  return null;
}

function replayOperation(db, requestId, operation, targetId = null, user = null) {
  if (!requestId) return null;
  const row = db.prepare('SELECT * FROM fin_operation_keys WHERE request_id=?').get(String(requestId));
  if (!row) return null;
  const actorMismatch = user?.userid
    && String(row.actor_userid || '') !== String(user.userid);
  if (
    actorMismatch
    || row.operation !== operation
    || String(row.target_id || '') !== String(targetId || '')
  ) {
    return {
      ok: false,
      code: 'REQUEST_ID_CONFLICT',
      message: '同一 requestId 已用于其他财务操作',
    };
  }
  try {
    return { ...JSON.parse(row.result_json), replayed: true, requestId: String(requestId) };
  } catch {
    return { ok: false, code: 'IDEMPOTENCY_CORRUPT', message: '财务操作回放记录损坏' };
  }
}

function recordOperation(db, requestId, operation, targetId, result, user = null) {
  if (!requestId) return;
  db.prepare(
    'INSERT INTO fin_operation_keys (request_id,actor_userid,operation,target_id,result_json,created_at) VALUES (?,?,?,?,?,?)',
  ).run(
    String(requestId),
    user?.userid ? String(user.userid) : null,
    operation,
    targetId == null ? null : String(targetId),
    JSON.stringify(result),
    nowSql(),
  );
}

function normalizeRequestId(value) {
  const requestId = String(value || '').trim();
  if (!requestId) return { ok: false, code: 'REQUEST_ID_REQUIRED', message: '写操作必须提供稳定 requestId' };
  if (requestId.length > 160) {
    return { ok: false, code: 'INVALID_REQUEST_ID', message: 'requestId 不能超过 160 个字符' };
  }
  return { ok: true, requestId };
}

function operationReplay(db, requestId, operation, targetId = null, user = null) {
  if (!requestId) return null;
  return replayOperation(db, requestId, operation, targetId, user);
}

function recordContractEvent(db, {
  contractId,
  eventType,
  user,
  fromStatus = null,
  toStatus = null,
  revision = null,
  payload = {},
}) {
  db.prepare(
    `INSERT INTO fin_contract_events
      (id,contract_id,event_type,actor_userid,actor_name,from_status,
       to_status,revision,payload_json,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    uid('ctev'),
    String(contractId),
    String(eventType),
    user?.userid ? String(user.userid) : null,
    user?.name ? String(user.name) : null,
    fromStatus == null ? null : String(fromStatus),
    toStatus == null ? null : String(toStatus),
    revision == null ? null : Number(revision),
    JSON.stringify(payload || {}),
    nowSql(),
  );
}

/**
 * A contract file must be a real, accessible uploaded asset. Finance users may
 * use their own upload, an admin-owned file, or a file explicitly linked to the
 * same project/contract.
 */
export function authorizeContractAttachment(user, fileId, {
  projectId = null,
  contractId = null,
} = {}) {
  const id = String(fileId || '').trim();
  if (!id) return { ok: false, code: 'ATTACHMENT_REQUIRED', message: '请上传并绑定合同附件' };
  const readable = readAsset(id);
  if (!readable?.asset) {
    return { ok: false, code: 'ATTACHMENT_NOT_FOUND', message: '合同附件不存在或文件已丢失' };
  }
  const asset = readable.asset;
  const ownerUserid = String(asset.uploader || '');
  const isAdmin = Number(user?.level || 0) >= 100 || String(user?.roleCode || '') === 'admin';
  const sameProject = projectId
    && String(asset.linked_type || '') === 'project'
    && String(asset.linked_id || '') === String(projectId);
  const sameContract = contractId
    && String(asset.linked_type || '') === 'contract'
    && String(asset.linked_id || '') === String(contractId);
  const boundToContract = contractId
    && Boolean(ensure().prepare(
      'SELECT 1 FROM fin_contracts WHERE id=? AND attachment_id=?',
    ).get(String(contractId), id));
  if (
    !isAdmin
    && ownerUserid !== String(user?.userid || '')
    && !sameProject
    && !sameContract
    && !boundToContract
  ) {
    return { ok: false, code: 'ATTACHMENT_FORBIDDEN', message: '无权使用该合同附件' };
  }
  return {
    ok: true,
    asset: {
      id: String(asset.id),
      originalName: String(asset.original_name || ''),
      mime: String(asset.mime || ''),
      size: Number(asset.size || 0),
      sha256: String(asset.sha256 || ''),
      linkedType: String(asset.linked_type || ''),
      linkedId: String(asset.linked_id || ''),
    },
  };
}

function registerContractAttachmentVersion(db, {
  contractId,
  fileId,
  user,
  changeReason = null,
  status = 'ATTACHED',
}) {
  const latest = db.prepare(
    `SELECT * FROM fin_contract_attachment_versions
     WHERE contract_id=? ORDER BY version DESC LIMIT 1`,
  ).get(String(contractId));
  const version = Number(latest?.version || 0) + 1;
  let asset = null;
  try {
    asset = db.prepare('SELECT * FROM file_assets WHERE id=?').get(String(fileId)) || null;
  } catch {
    // Older databases may not yet contain files uploaded through the file API.
    asset = null;
  }
  const id = uid('ctatt');
  const timestamp = nowSql();
  db.prepare(
    `INSERT INTO fin_contract_attachment_versions
      (id,contract_id,version,file_id,original_name,mime,size,sha256,status,
       attached_by,attached_at,verified_by,verified_at,change_reason,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    String(contractId),
    version,
    String(fileId),
    asset?.original_name || null,
    asset?.mime || null,
    asset?.size == null ? null : Number(asset.size),
    asset?.sha256 || null,
    String(status || 'ATTACHED'),
    user?.userid ? String(user.userid) : null,
    timestamp,
    status === 'VERIFIED' ? String(user?.userid || '') : null,
    status === 'VERIFIED' ? timestamp : null,
    changeReason == null ? null : String(changeReason || '').slice(0, 1000),
    timestamp,
  );
  return db.prepare('SELECT * FROM fin_contract_attachment_versions WHERE id=?').get(id);
}

function serializeAttachmentVersion(row) {
  if (!row) return null;
  return {
    id: row.id,
    contractId: row.contract_id,
    version: Number(row.version),
    fileId: row.file_id,
    originalName: row.original_name || null,
    mime: row.mime || null,
    size: row.size == null ? null : Number(row.size),
    sha256: row.sha256 || null,
    status: row.status,
    attachedBy: row.attached_by || null,
    attachedAt: row.attached_at,
    verifiedBy: row.verified_by || null,
    verifiedAt: row.verified_at || null,
    changeReason: row.change_reason || null,
  };
}

/**
 * 创建合同草稿。不再默认 ACTIVE；核验状态从 DRAFT 起。
 * @param user {userid,name,roleCode,level}
 * @param p {projectId?, projectNumber?, customer?, entityId?, contractNo, amountYuan?, taxMode?, terms?}
 */
export function createContractDraft(user, {
  projectId,
  projectNumber,
  customer,
  customerId,
  opportunityId,
  entityId,
  contractNo,
  amountYuan,
  taxMode,
  terms,
  attachmentFileId,
  attachmentId,
  requestId,
} = {}) {
  if (!isFinanceOrAdmin(user)) return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员可登记合同' };
  if (!contractNo) return { ok: false, code: 'NO_CONTRACT_NO', message: '缺少合同号' };
  const db = ensure();
  const att = attachmentFileId || attachmentId || null;
  if (!att) return { ok: false, code: 'ATTACHMENT_REQUIRED', message: '登记合同必须绑定合同文件附件' };
  const amountFen = yuan2fen(amountYuan || 0);
  if (!Number.isSafeInteger(amountFen) || amountFen < 0) {
    return { ok: false, code: 'BAD_AMOUNT', message: '合同金额必须是非负精确金额' };
  }
  const request = normalizeRequestId(requestId);
  if (requestId && !request.ok) return request;
  if (request.ok) {
    const replay = operationReplay(db, request.requestId, 'contract.create', null, user);
    if (replay) return replay;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (request.ok) {
      const replay = operationReplay(db, request.requestId, 'contract.create', null, user);
      if (replay) {
        db.exec('ROLLBACK');
        return replay;
      }
    }
    const id = uid('ct');
    const ts = nowSql();
    db.prepare(`INSERT INTO fin_contracts
        (id,project_id,project_number,customer,customer_id,opportunity_id,entity_id,attachment_id,contract_no,amount_fen,currency,tax_mode,terms,status,verification_status,revision,created_by,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id,
      projectId || null,
      projectNumber || null,
      customer || '',
      customerId || null,
      opportunityId || null,
      entityId || null,
      String(att),
      String(contractNo).trim(),
      amountFen,
      'CNY',
      taxMode || '',
      terms || '',
      'DRAFT',
      CONTRACT_VERIFY_STATUS.DRAFT,
      0,
      user.name,
      ts,
    );
    registerContractAttachmentVersion(db, {
      contractId: id,
      fileId: String(att),
      user,
      changeReason: '合同草稿初始附件',
    });
    recordContractEvent(db, {
      contractId: id,
      eventType: 'contract.created',
      user,
      toStatus: CONTRACT_VERIFY_STATUS.DRAFT,
      revision: 0,
      payload: {
        contractNo: String(contractNo).trim(),
        projectId: projectId || null,
        opportunityId: opportunityId || null,
        customerId: customerId || null,
      },
    });
    const result = {
      ok: true,
      id,
      verificationStatus: CONTRACT_VERIFY_STATUS.DRAFT,
      attachmentId: String(att),
      revision: 0,
      message: `合同草稿已创建（${contractNo}），已绑定附件，待提交核验`,
    };
    if (request.ok) recordOperation(db, request.requestId, 'contract.create', null, result, user);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    if (/UNIQUE constraint failed: fin_operation_keys/i.test(String(error?.message || ''))) {
      return { ok: false, code: 'REQUEST_IN_PROGRESS', message: '同一合同请求正在处理中，请先查询结果' };
    }
    return { ok: false, code: 'CONTRACT_WRITE_FAILED', message: error.message || '合同草稿写入失败' };
  }
}

/** 兼容旧入口：登记即草稿（不再默认 ACTIVE）。 */
export function createContract(user, info = {}) {
  return createContractDraft(user, info);
}

/** 提交核验：DRAFT / REJECTED / LEGACY_UNVERIFIED → PENDING_REVIEW（LEGACY 需重新核验）。 */
export function submitForVerification(user, contractId, { expectedRevision, requestId } = {}) {
  if (!isFinanceOrAdmin(user)) return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员可提交核验' };
  const db = ensure();
  const request = normalizeRequestId(requestId);
  if (requestId && !request.ok) return request;
  if (request.ok) {
    const replay = operationReplay(db, request.requestId, 'contract.submit_verification', contractId, user);
    if (replay) return replay;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (request.ok) {
      const duplicate = operationReplay(
        db,
        request.requestId,
        'contract.submit_verification',
        contractId,
        user,
      );
      if (duplicate) {
        db.exec('ROLLBACK');
        return duplicate;
      }
    }
    const c = db.prepare('SELECT * FROM fin_contracts WHERE id=?').get(contractId);
    if (!c) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'NO_CONTRACT', message: '合同不存在' };
    }
    const stale = revisionMismatch(c, expectedRevision);
    if (stale) {
      db.exec('ROLLBACK');
      return stale;
    }
    if (!c.attachment_id) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'ATTACHMENT_REQUIRED', message: '合同未绑定附件，不能提交核验' };
    }
    if (c.verification_status === CONTRACT_VERIFY_STATUS.VOIDED) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'CONTRACT_VOIDED', message: '合同已作废，不能提交核验' };
    }
    if (c.verification_status === CONTRACT_VERIFY_STATUS.VERIFIED) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'ALREADY_VERIFIED', message: '合同已核验通过' };
    }
    if (c.verification_status === CONTRACT_VERIFY_STATUS.PENDING_REVIEW) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'ALREADY_PENDING_REVIEW', message: '合同已在待核验状态' };
    }
    if (c.verification_status === CONTRACT_VERIFY_STATUS.EXPIRED) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'EXPIRED', message: '合同已过期，不能提交核验' };
    }
    const nextRevision = Number(c.revision || 0) + 1;
    db.prepare(
      'UPDATE fin_contracts SET verification_status=?, revision=? WHERE id=?',
    ).run(CONTRACT_VERIFY_STATUS.PENDING_REVIEW, nextRevision, contractId);
    db.prepare(
      `UPDATE fin_contract_attachment_versions SET status='PENDING_REVIEW'
       WHERE contract_id=? AND version=(
         SELECT MAX(version) FROM fin_contract_attachment_versions WHERE contract_id=?
       )`,
    ).run(contractId, contractId);
    recordContractEvent(db, {
      contractId,
      eventType: 'contract.submit_verification',
      user,
      fromStatus: c.verification_status,
      toStatus: CONTRACT_VERIFY_STATUS.PENDING_REVIEW,
      revision: nextRevision,
      payload: { attachmentId: c.attachment_id },
    });
    const result = {
      ok: true,
      id: contractId,
      verificationStatus: CONTRACT_VERIFY_STATUS.PENDING_REVIEW,
      revision: nextRevision,
    };
    if (request.ok) {
      recordOperation(db, request.requestId, 'contract.submit_verification', contractId, result, user);
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    return { ok: false, code: 'CONTRACT_STATE_FAILED', message: error.message || '提交合同核验失败' };
  }
}

/**
 * 核验通过。仅 admin/finance。要求 evidence/attachmentId（否则 EVIDENCE_REQUIRED）。
 * 记录 verified_by/verified_at、signed_at/effective_*（可传），revision+1。
 * @param user {userid,name,roleCode,level}
 * @param contractId
 * @param p {evidence?, attachmentId?, verifiedAt?, signedAt?, effectiveFrom?, effectiveTo?, noExpiry?, entityId?}
 */
export function verifyContract(user, contractId, {
  evidence,
  attachmentId,
  verifiedAt,
  signedAt,
  effectiveFrom,
  effectiveTo,
  noExpiry,
  entityId,
  expectedRevision,
  requestId,
} = {}) {
  if (!isFinanceOrAdmin(user)) return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员可核验合同' };
  const db = ensure();
  const request = normalizeRequestId(requestId);
  if (requestId && !request.ok) return request;
  if (request.ok) {
    const replay = operationReplay(db, request.requestId, 'contract.verify', contractId, user);
    if (replay) return replay;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (request.ok) {
      const duplicate = operationReplay(db, request.requestId, 'contract.verify', contractId, user);
      if (duplicate) {
        db.exec('ROLLBACK');
        return duplicate;
      }
    }
    const c = db.prepare('SELECT * FROM fin_contracts WHERE id=?').get(contractId);
    if (!c) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'NO_CONTRACT', message: '合同不存在' };
    }
    if (c.verification_status === CONTRACT_VERIFY_STATUS.VOIDED) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'CONTRACT_VOIDED', message: '合同已作废，不能核验' };
    }
    const stale = revisionMismatch(c, expectedRevision);
    if (stale) {
      db.exec('ROLLBACK');
      return stale;
    }
    if (c.verification_status !== CONTRACT_VERIFY_STATUS.PENDING_REVIEW) {
      db.exec('ROLLBACK');
      return {
        ok: false,
        code: c.verification_status === CONTRACT_VERIFY_STATUS.VERIFIED
          ? 'ALREADY_VERIFIED'
          : 'BAD_STATE',
        message: '合同必须处于待核验状态才能核验通过',
        currentStatus: c.verification_status,
      };
    }
    const requestedAttachment = attachmentId || evidence;
    if (!requestedAttachment || !String(requestedAttachment).trim()) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'EVIDENCE_REQUIRED', message: '核验需提供合同附件/凭据' };
    }
    const att = String(requestedAttachment).trim();
    if (String(c.attachment_id || '') !== att) {
      db.prepare(
        `UPDATE fin_contract_attachment_versions SET status='SUPERSEDED'
         WHERE contract_id=? AND status IN ('ATTACHED','PENDING_REVIEW','VERIFIED','REJECTED')`,
      ).run(contractId);
      registerContractAttachmentVersion(db, {
        contractId,
        fileId: att,
        user,
        changeReason: '核验时绑定合同附件',
      });
    }
    const ts = verifiedAt || nowSql();
    const effFrom = effectiveFrom || c.effective_from || signedAt || c.signed_at || ts;
    const noExp = noExpiry === undefined ? Number(c.no_expiry || 0) : (noExpiry ? 1 : 0);
    const effTo = noExp ? null : (effectiveTo || c.effective_to || null);
    const nextRevision = Number(c.revision || 0) + 1;
    db.prepare(`UPDATE fin_contracts SET
        verification_status='VERIFIED', attachment_id=?, verified_by=?, verified_at=?,
        signed_at=COALESCE(?, signed_at), effective_from=?, effective_to=?, no_expiry=?,
        entity_id=COALESCE(?, entity_id), status='ACTIVE', revision=?
        WHERE id=?`).run(
      att,
      user.name,
      ts,
      signedAt || null,
      effFrom,
      effTo,
      noExp,
      entityId || null,
      nextRevision,
      contractId,
    );
    db.prepare(
      `UPDATE fin_contract_attachment_versions SET status='VERIFIED',
         verified_by=?, verified_at=?
       WHERE contract_id=? AND version=(
         SELECT MAX(version) FROM fin_contract_attachment_versions WHERE contract_id=?
       )`,
    ).run(user.userid || user.name || null, ts, contractId, contractId);
    recordContractEvent(db, {
      contractId,
      eventType: 'contract.verified',
      user,
      fromStatus: c.verification_status,
      toStatus: CONTRACT_VERIFY_STATUS.VERIFIED,
      revision: nextRevision,
      payload: {
        attachmentId: att,
      evidence: evidence == null ? null : String(evidence).slice(0, 1000),
        signedAt: signedAt || null,
        effectiveFrom: effFrom,
        effectiveTo: effTo,
      },
    });
    const result = {
      ok: true,
      id: contractId,
      verificationStatus: CONTRACT_VERIFY_STATUS.VERIFIED,
      verifiedBy: user.name,
      verifiedAt: ts,
      revision: nextRevision,
    };
    if (request.ok) recordOperation(db, request.requestId, 'contract.verify', contractId, result, user);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    return { ok: false, code: 'CONTRACT_VERIFY_FAILED', message: error.message || '合同核验失败' };
  }
}

/** 作废（VOIDED）：之后不能核验、不计入主合同门禁。 */
export function voidContract(user, contractId, reason = '', { expectedRevision, requestId } = {}) {
  if (!isFinanceOrAdmin(user)) return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员可作废合同' };
  const db = ensure();
  const request = normalizeRequestId(requestId);
  if (requestId && !request.ok) return request;
  if (request.ok) {
    const replay = operationReplay(db, request.requestId, 'contract.void', contractId, user);
    if (replay) return replay;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (request.ok) {
      const duplicate = operationReplay(db, request.requestId, 'contract.void', contractId, user);
      if (duplicate) {
        db.exec('ROLLBACK');
        return duplicate;
      }
    }
    const c = db.prepare('SELECT * FROM fin_contracts WHERE id=?').get(contractId);
    if (!c) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'NO_CONTRACT', message: '合同不存在' };
    }
    const stale = revisionMismatch(c, expectedRevision);
    if (stale) {
      db.exec('ROLLBACK');
      return stale;
    }
    if (c.verification_status === CONTRACT_VERIFY_STATUS.VOIDED) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'ALREADY_VOIDED', message: '合同已作废' };
    }
    const nextRevision = Number(c.revision || 0) + 1;
    const nextTerms = reason ? `${c.terms || ''}\n[作废]${reason}` : c.terms;
    db.prepare(
      "UPDATE fin_contracts SET verification_status='VOIDED', status='VOIDED', terms=?, revision=? WHERE id=?",
    ).run(nextTerms, nextRevision, contractId);
    recordContractEvent(db, {
      contractId,
      eventType: 'contract.voided',
      user,
      fromStatus: c.verification_status,
      toStatus: CONTRACT_VERIFY_STATUS.VOIDED,
      revision: nextRevision,
      payload: { reason: String(reason || '') },
    });
    const result = {
      ok: true,
      id: contractId,
      verificationStatus: CONTRACT_VERIFY_STATUS.VOIDED,
      revision: nextRevision,
    };
    if (request.ok) recordOperation(db, request.requestId, 'contract.void', contractId, result, user);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    return { ok: false, code: 'CONTRACT_VOID_FAILED', message: error.message || '合同作废失败' };
  }
}

/** 驳回（REJECTED）：退回补正，需重新提交核验。 */
export function rejectContract(user, contractId, reason = '', { expectedRevision, requestId } = {}) {
  if (!isFinanceOrAdmin(user)) return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员可驳回合同' };
  const db = ensure();
  if (!String(reason || '').trim()) {
    return { ok: false, code: 'REASON_REQUIRED', message: '驳回合同必须填写原因' };
  }
  const request = normalizeRequestId(requestId);
  if (requestId && !request.ok) return request;
  if (request.ok) {
    const replay = operationReplay(db, request.requestId, 'contract.reject', contractId, user);
    if (replay) return replay;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (request.ok) {
      const duplicate = operationReplay(db, request.requestId, 'contract.reject', contractId, user);
      if (duplicate) {
        db.exec('ROLLBACK');
        return duplicate;
      }
    }
    const c = db.prepare('SELECT * FROM fin_contracts WHERE id=?').get(contractId);
    if (!c) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'NO_CONTRACT', message: '合同不存在' };
    }
    if (c.verification_status === CONTRACT_VERIFY_STATUS.VOIDED) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'CONTRACT_VOIDED', message: '合同已作废' };
    }
    const stale = revisionMismatch(c, expectedRevision);
    if (stale) {
      db.exec('ROLLBACK');
      return stale;
    }
    if (c.verification_status !== CONTRACT_VERIFY_STATUS.PENDING_REVIEW) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'BAD_STATE', message: '仅待核验合同可以驳回' };
    }
    const nextRevision = Number(c.revision || 0) + 1;
    db.prepare(
      "UPDATE fin_contracts SET verification_status='REJECTED', revision=? WHERE id=?",
    ).run(nextRevision, contractId);
    db.prepare(
      `UPDATE fin_contract_attachment_versions SET status='REJECTED'
       WHERE contract_id=? AND version=(
         SELECT MAX(version) FROM fin_contract_attachment_versions WHERE contract_id=?
       )`,
    ).run(contractId, contractId);
    recordContractEvent(db, {
      contractId,
      eventType: 'contract.rejected',
      user,
      fromStatus: c.verification_status,
      toStatus: CONTRACT_VERIFY_STATUS.REJECTED,
      revision: nextRevision,
      payload: { reason: String(reason).trim() },
    });
    const result = {
      ok: true,
      id: contractId,
      verificationStatus: CONTRACT_VERIFY_STATUS.REJECTED,
      revision: nextRevision,
    };
    if (request.ok) recordOperation(db, request.requestId, 'contract.reject', contractId, result, user);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    return { ok: false, code: 'CONTRACT_REJECT_FAILED', message: error.message || '合同驳回失败' };
  }
}

/** 置为过期（EXPIRED）：到期后不再计入有效主合同。 */
export function expireContract(user, contractId, reason = '', { expectedRevision, requestId } = {}) {
  if (!isFinanceOrAdmin(user)) return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员可置合同过期' };
  const db = ensure();
  const request = normalizeRequestId(requestId);
  if (requestId && !request.ok) return request;
  if (request.ok) {
    const replay = operationReplay(db, request.requestId, 'contract.expire', contractId, user);
    if (replay) return replay;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (request.ok) {
      const duplicate = operationReplay(db, request.requestId, 'contract.expire', contractId, user);
      if (duplicate) {
        db.exec('ROLLBACK');
        return duplicate;
      }
    }
    const c = db.prepare('SELECT * FROM fin_contracts WHERE id=?').get(contractId);
    if (!c) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'NO_CONTRACT', message: '合同不存在' };
    }
    if (c.verification_status === CONTRACT_VERIFY_STATUS.VOIDED) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'CONTRACT_VOIDED', message: '合同已作废' };
    }
    const stale = revisionMismatch(c, expectedRevision);
    if (stale) {
      db.exec('ROLLBACK');
      return stale;
    }
    if (c.verification_status !== CONTRACT_VERIFY_STATUS.VERIFIED) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'BAD_STATE', message: '仅已核验合同可以置为过期' };
    }
    const nextRevision = Number(c.revision || 0) + 1;
    db.prepare(
      "UPDATE fin_contracts SET verification_status='EXPIRED', revision=? WHERE id=?",
    ).run(nextRevision, contractId);
    recordContractEvent(db, {
      contractId,
      eventType: 'contract.expired',
      user,
      fromStatus: c.verification_status,
      toStatus: CONTRACT_VERIFY_STATUS.EXPIRED,
      revision: nextRevision,
      payload: { reason: String(reason || '') },
    });
    const result = {
      ok: true,
      id: contractId,
      verificationStatus: CONTRACT_VERIFY_STATUS.EXPIRED,
      revision: nextRevision,
    };
    if (request.ok) recordOperation(db, request.requestId, 'contract.expire', contractId, result, user);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    return { ok: false, code: 'CONTRACT_EXPIRE_FAILED', message: error.message || '合同过期处理失败' };
  }
}

/**
 * Edit a contract without overwriting verification history. A material change
 * after verification returns the contract to PENDING_REVIEW and requires a new
 * verification decision.
 */
export function updateContractDraft(user, contractId, {
  expectedRevision,
  requestId,
  projectNumber,
  customer,
  customerId,
  opportunityId,
  entityId,
  contractNo,
  amountYuan,
  taxMode,
  terms,
  attachmentFileId,
  attachmentId,
  changeReason,
} = {}) {
  if (!isFinanceOrAdmin(user)) return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员可编辑合同' };
  const db = ensure();
  const request = normalizeRequestId(requestId);
  if (requestId && !request.ok) return request;
  if (request.ok) {
    const replay = operationReplay(db, request.requestId, 'contract.update', contractId, user);
    if (replay) return replay;
  }
  const nextAttachment = attachmentFileId || attachmentId || null;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (request.ok) {
      const duplicate = operationReplay(db, request.requestId, 'contract.update', contractId, user);
      if (duplicate) {
        db.exec('ROLLBACK');
        return duplicate;
      }
    }
    const c = db.prepare('SELECT * FROM fin_contracts WHERE id=?').get(contractId);
    if (!c) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'NO_CONTRACT', message: '合同不存在' };
    }
    const stale = revisionMismatch(c, expectedRevision);
    if (stale) {
      db.exec('ROLLBACK');
      return stale;
    }
    if ([CONTRACT_VERIFY_STATUS.VOIDED, CONTRACT_VERIFY_STATUS.EXPIRED].includes(c.verification_status)) {
      db.exec('ROLLBACK');
      return {
        ok: false,
        code: c.verification_status === CONTRACT_VERIFY_STATUS.VOIDED ? 'CONTRACT_VOIDED' : 'EXPIRED',
        message: '当前合同状态不允许编辑',
      };
    }
    if (nextAttachment) {
      const access = authorizeContractAttachment(user, nextAttachment, {
        projectId: c.project_id || null,
        contractId,
      });
      if (!access.ok) {
        db.exec('ROLLBACK');
        return access;
      }
    }
    const patch = {
      projectNumber: projectNumber === undefined ? c.project_number : (projectNumber || null),
      customer: customer === undefined ? c.customer : String(customer || ''),
      customerId: customerId === undefined ? c.customer_id : (customerId || null),
      opportunityId: opportunityId === undefined ? c.opportunity_id : (opportunityId || null),
      entityId: entityId === undefined ? c.entity_id : (entityId || null),
      contractNo: contractNo === undefined ? c.contract_no : String(contractNo || '').trim(),
      amountFen: amountYuan === undefined ? Number(c.amount_fen || 0) : yuan2fen(amountYuan || 0),
      taxMode: taxMode === undefined ? c.tax_mode : String(taxMode || ''),
      terms: terms === undefined ? c.terms : String(terms || ''),
      attachmentId: nextAttachment || c.attachment_id || null,
    };
    if (!patch.contractNo) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'NO_CONTRACT_NO', message: '合同号不能为空' };
    }
    if (!Number.isSafeInteger(patch.amountFen) || patch.amountFen < 0) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'BAD_AMOUNT', message: '合同金额必须是非负精确金额' };
    }
    const materialChanged = (
      String(c.project_number || '') !== String(patch.projectNumber || '')
      || String(c.customer || '') !== String(patch.customer || '')
      || String(c.customer_id || '') !== String(patch.customerId || '')
      || String(c.opportunity_id || '') !== String(patch.opportunityId || '')
      || String(c.entity_id || '') !== String(patch.entityId || '')
      || String(c.contract_no || '') !== patch.contractNo
      || Number(c.amount_fen || 0) !== patch.amountFen
      || String(c.tax_mode || '') !== patch.taxMode
      || String(c.terms || '') !== patch.terms
      || String(c.attachment_id || '') !== String(patch.attachmentId || '')
    );
    if (!materialChanged) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'NO_CHANGES', message: '合同没有可保存的变更' };
    }
    let nextStatus = c.verification_status;
    let reverifyRequired = false;
    if (c.verification_status === CONTRACT_VERIFY_STATUS.VERIFIED) {
      nextStatus = CONTRACT_VERIFY_STATUS.PENDING_REVIEW;
      reverifyRequired = true;
    } else if (c.verification_status === CONTRACT_VERIFY_STATUS.PENDING_REVIEW) {
      nextStatus = CONTRACT_VERIFY_STATUS.DRAFT;
      reverifyRequired = true;
    }
    const nextRevision = Number(c.revision || 0) + 1;
    db.prepare(
      `UPDATE fin_contracts SET
        project_number=?,customer=?,customer_id=?,opportunity_id=?,entity_id=?,
        contract_no=?,amount_fen=?,tax_mode=?,terms=?,attachment_id=?,
        verification_status=?,revision=?
       WHERE id=?`,
    ).run(
      patch.projectNumber,
      patch.customer,
      patch.customerId,
      patch.opportunityId,
      patch.entityId,
      patch.contractNo,
      patch.amountFen,
      patch.taxMode,
      patch.terms,
      patch.attachmentId,
      nextStatus,
      nextRevision,
      contractId,
    );
    if (nextAttachment && String(nextAttachment) !== String(c.attachment_id || '')) {
      db.prepare(
        `UPDATE fin_contract_attachment_versions SET status='SUPERSEDED'
         WHERE contract_id=? AND status IN ('ATTACHED','PENDING_REVIEW','VERIFIED','REJECTED')`,
      ).run(contractId);
      registerContractAttachmentVersion(db, {
        contractId,
        fileId: String(nextAttachment),
        user,
        changeReason: changeReason || '合同附件更新',
        status: reverifyRequired ? 'PENDING_REVIEW' : 'ATTACHED',
      });
    } else if (reverifyRequired) {
      db.prepare(
        `UPDATE fin_contract_attachment_versions SET status='PENDING_REVIEW'
         WHERE contract_id=? AND version=(
           SELECT MAX(version) FROM fin_contract_attachment_versions WHERE contract_id=?
         )`,
      ).run(contractId, contractId);
    }
    recordContractEvent(db, {
      contractId,
      eventType: 'contract.updated',
      user,
      fromStatus: c.verification_status,
      toStatus: nextStatus,
      revision: nextRevision,
      payload: {
        changeReason: String(changeReason || ''),
        reverifyRequired,
        attachmentChanged: Boolean(nextAttachment && String(nextAttachment) !== String(c.attachment_id || '')),
      },
    });
    const result = {
      ok: true,
      id: contractId,
      verificationStatus: nextStatus,
      revision: nextRevision,
      reverifyRequired,
      attachmentId: patch.attachmentId,
    };
    if (request.ok) recordOperation(db, request.requestId, 'contract.update', contractId, result, user);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    return { ok: false, code: 'CONTRACT_UPDATE_FAILED', message: error.message || '合同更新失败' };
  }
}

export function attachContractFile(user, contractId, {
  attachmentFileId,
  attachmentId,
  expectedRevision,
  requestId,
  changeReason,
} = {}) {
  const fileId = attachmentFileId || attachmentId;
  if (!fileId) return { ok: false, code: 'ATTACHMENT_REQUIRED', message: '请上传并绑定合同附件' };
  const contract = getContract(contractId);
  if (!contract) return { ok: false, code: 'NO_CONTRACT', message: '合同不存在' };
  return updateContractDraft(user, contractId, {
    attachmentFileId: fileId,
    expectedRevision,
    requestId,
    changeReason: changeReason || '合同附件版本更新',
  });
}

export function listContractAttachments(user, contractId) {
  if (!isFinanceOrAdmin(user)) {
    return { ok: false, code: 'FORBIDDEN', message: '当前岗位无权查看合同附件' };
  }
  const db = ensure();
  if (!db.prepare('SELECT id FROM fin_contracts WHERE id=?').get(contractId)) {
    return { ok: false, code: 'NO_CONTRACT', message: '合同不存在' };
  }
  return {
    ok: true,
    items: db.prepare(
      `SELECT * FROM fin_contract_attachment_versions
       WHERE contract_id=? ORDER BY version DESC`,
    ).all(contractId).map(serializeAttachmentVersion),
  };
}

export function listContractEvents(user, contractId) {
  if (!isFinanceOrAdmin(user)) {
    return { ok: false, code: 'FORBIDDEN', message: '当前岗位无权查看合同变更记录' };
  }
  const db = ensure();
  if (!db.prepare('SELECT id FROM fin_contracts WHERE id=?').get(contractId)) {
    return { ok: false, code: 'NO_CONTRACT', message: '合同不存在' };
  }
  return {
    ok: true,
    items: db.prepare(
      'SELECT * FROM fin_contract_events WHERE contract_id=? ORDER BY created_at DESC',
    ).all(contractId).map((row) => ({
      id: row.id,
      eventType: row.event_type,
      actorUserid: row.actor_userid || null,
      actorName: row.actor_name || null,
      fromStatus: row.from_status || null,
      toStatus: row.to_status || null,
      revision: row.revision == null ? null : Number(row.revision),
      payload: (() => { try { return JSON.parse(row.payload_json || '{}'); } catch { return {}; } })(),
      createdAt: row.created_at,
    })),
  };
}

function financeRowView(user, row, amountFields = []) {
  const amountVisible = canReadField(user, 'project.quotation');
  const out = { ...row, amountHidden: !amountVisible };
  for (const field of amountFields) {
    out[field] = amountVisible && row[field] != null ? Number(row[field]) : null;
  }
  return out;
}

export function getContractDetail(user, contractId) {
  if (!isFinanceOrAdmin(user) && !canDoAction(user, 'finance.view')) {
    return { ok: false, code: 'FORBIDDEN', message: '当前岗位无权查看合同详情' };
  }
  const db = ensure();
  const contract = db.prepare('SELECT * FROM fin_contracts WHERE id=?').get(contractId);
  if (!contract) return { ok: false, code: 'NO_CONTRACT', message: '合同不存在' };
  const attachments = db.prepare(
    'SELECT * FROM fin_contract_attachment_versions WHERE contract_id=? ORDER BY version DESC',
  ).all(contractId).map(serializeAttachmentVersion);
  const eventsResult = listContractEvents(user, contractId);
  const receivables = listReceivables(contractId).map((row) => financeRowView(
    user,
    row,
    ['amount_fen', 'settled_fen', 'remaining_fen'],
  ));
  const invoices = listInvoices(contractId).map((row) => financeRowView(user, row, ['amount_fen']));
  const receipts = listReceipts(contractId).map((row) => financeRowView(
    user,
    row,
    ['amount_fen', 'allocated_fen', 'unallocated_fen'],
  ));
  const allocations = listAllocationsByContractOrReceivable({ contractId }).map((row) => financeRowView(
    user,
    row,
    ['amount_fen'],
  ));
  const rawSummary = contractSummary(contractId);
  const summary = rawSummary
    ? financeRowView(user, rawSummary, [
      'amount_fen',
      'receivable_fen',
      'settled_fen',
      'remaining_fen',
      'receipts_fen',
      'allocated_fen',
      'unallocated_fen',
    ])
    : null;
  return {
    ok: true,
    contract,
    attachments,
    events: eventsResult.ok ? eventsResult.items : [],
    receivables,
    invoices,
    receipts,
    allocations,
    summary,
    partial: !eventsResult.ok,
  };
}

/** 按项目列出合同（供门禁选主合同）。 */
export function listContractsByProject(projectId) {
  return ensure().prepare('SELECT * FROM fin_contracts WHERE project_id=? ORDER BY created_at DESC').all(String(projectId || ''));
}

// ---- 应收节点（多期） ----
export function addReceivable(user, contractId, { seq, condition, amountYuan, dueDate, requestId } = {}) {
  if (!canDoAction(user, 'finance.record')) return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员' };
  const db = ensure();
  const replay = replayOperation(db, requestId, 'receivable.create', contractId, user);
  if (replay) return replay;
  const amountFen = yuan2fen(amountYuan || 0);
  if (!Number.isSafeInteger(amountFen) || amountFen <= 0) {
    return { ok: false, code: 'BAD_AMOUNT', message: '应收金额必须大于 0' };
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const duplicate = replayOperation(db, requestId, 'receivable.create', contractId, user);
    if (duplicate) {
      db.exec('ROLLBACK');
      return duplicate;
    }
    const c = db.prepare('SELECT * FROM fin_contracts WHERE id=?').get(contractId);
    if (!c) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'NO_CONTRACT', message: '合同不存在' };
    }
    if (c.verification_status === CONTRACT_VERIFY_STATUS.VOIDED) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'CONTRACT_VOIDED', message: '合同已作废，不能新增应收' };
    }
    const id = uid('rv');
    db.prepare('INSERT INTO fin_receivables (id,contract_id,seq,condition,amount_fen,due_date,settled_fen,status,created_at) VALUES (?,?,?,?,?,?,0,?,?)').run(
      id, contractId, seq || 1, condition || '', amountFen, dueDate || null, 'OPEN', nowSql(),
    );
    const result = { ok: true, id, contractId, amountFen, status: 'OPEN' };
    recordOperation(db, requestId, 'receivable.create', contractId, result, user);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* already closed */ }
    return { ok: false, code: 'RECEIVABLE_WRITE_FAILED', message: error.message || '应收写入失败' };
  }
}

export function listReceivables(contractId) {
  const db = ensure();
  const rows = contractId ? db.prepare('SELECT * FROM fin_receivables WHERE contract_id=? ORDER BY seq').all(contractId) : db.prepare('SELECT * FROM fin_receivables ORDER BY created_at').all();
  return rows.map(r => ({ ...r, remaining_fen: r.amount_fen - r.settled_fen }));
}

// ---- 发票 ----
export function addInvoice(user, { contractId, receivableId, invoiceNo, amountYuan, date, evidence, requestId }) {
  if (!canDoAction(user, 'finance.record')) return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员' };
  const db = ensure();
  const replay = replayOperation(db, requestId, 'invoice.create', contractId, user);
  if (replay) return replay;
  const amountFen = yuan2fen(amountYuan || 0);
  if (!contractId) return { ok: false, code: 'CONTRACT_REQUIRED', message: '发票必须关联合同' };
  if (!Number.isSafeInteger(amountFen) || amountFen <= 0) {
    return { ok: false, code: 'BAD_AMOUNT', message: '发票金额必须大于 0' };
  }
  if (!String(invoiceNo || '').trim()) {
    return { ok: false, code: 'INVOICE_NO_REQUIRED', message: '请填写发票号' };
  }
  if (!String(evidence || '').trim()) {
    return { ok: false, code: 'EVIDENCE_REQUIRED', message: '登记发票需提供凭据' };
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const duplicate = replayOperation(db, requestId, 'invoice.create', contractId, user);
    if (duplicate) {
      db.exec('ROLLBACK');
      return duplicate;
    }
    const contract = db.prepare('SELECT * FROM fin_contracts WHERE id=?').get(contractId);
    if (!contract) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'NO_CONTRACT', message: '合同不存在' };
    }
    if (receivableId) {
      const receivable = db.prepare('SELECT * FROM fin_receivables WHERE id=?').get(receivableId);
      if (!receivable || receivable.contract_id !== contractId) {
        db.exec('ROLLBACK');
        return { ok: false, code: 'CONTRACT_MISMATCH', message: '应收节点不属于该合同' };
      }
    }
    const id = uid('iv');
    db.prepare('INSERT INTO fin_invoices (id,contract_id,receivable_id,invoice_no,amount_fen,date,evidence,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(
      id, contractId, receivableId || null, invoiceNo.trim(), amountFen, date || nowSql().slice(0, 10), evidence.trim(), user.name, nowSql(),
    );
    const result = { ok: true, id, contractId, amountFen };
    recordOperation(db, requestId, 'invoice.create', contractId, result, user);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* already closed */ }
    return { ok: false, code: 'INVOICE_WRITE_FAILED', message: error.message || '发票写入失败' };
  }
}
export function listInvoices(contractId) { const db = ensure(); return (contractId ? db.prepare('SELECT * FROM fin_invoices WHERE contract_id=? ORDER BY created_at').all(contractId) : db.prepare('SELECT * FROM fin_invoices ORDER BY created_at DESC').all()); }

export function previewReceipt(user, { contractId, amountYuan } = {}) {
  if (!canDoAction(user, 'finance.record')) {
    return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员可预览到账' };
  }
  const db = ensure();
  const contract = contractId
    ? db.prepare('SELECT * FROM fin_contracts WHERE id=?').get(contractId)
    : null;
  const amountFen = yuan2fen(amountYuan || 0);
  const blockers = [];
  if (!contractId) blockers.push({ code: 'CONTRACT_REQUIRED', message: '到账必须关联合同' });
  else if (!contract) blockers.push({ code: 'NO_CONTRACT', message: '合同不存在' });
  else if (contract.verification_status === CONTRACT_VERIFY_STATUS.VOIDED) {
    blockers.push({ code: 'CONTRACT_VOIDED', message: '合同已作废，不能登记到账' });
  }
  if (!Number.isSafeInteger(amountFen) || amountFen <= 0) {
    blockers.push({ code: 'BAD_AMOUNT', message: '到账金额必须大于 0' });
  }
  const existing = contract
    ? db.prepare(
      'SELECT COALESCE(SUM(amount_fen),0) AS amount_fen, COUNT(*) AS count FROM fin_receipts WHERE contract_id=?',
    ).get(contractId)
    : { amount_fen: 0, count: 0 };
  const allocated = contract
    ? db.prepare(
      `SELECT COALESCE(SUM(a.amount_fen),0) AS amount_fen
       FROM fin_allocations a JOIN fin_receipts r ON r.id=a.receipt_id
       WHERE r.contract_id=?`,
    ).get(contractId).amount_fen
    : 0;
  return {
    ok: true,
    allowed: blockers.length === 0,
    blockers,
    preview: {
      contractId: contractId || null,
      contractNo: contract?.contract_no || null,
      amountFen: Number.isSafeInteger(amountFen) ? amountFen : null,
      receiptsBeforeFen: Number(existing.amount_fen || 0),
      receiptsAfterFen: Number(existing.amount_fen || 0) + (Number.isSafeInteger(amountFen) ? amountFen : 0),
      allocatedFen: Number(allocated || 0),
      unallocatedAfterFen:
        Number(existing.amount_fen || 0)
        + (Number.isSafeInteger(amountFen) ? amountFen : 0)
        - Number(allocated || 0),
    },
  };
}

export function previewAllocation(user, { receiptId, receivableId, amountYuan } = {}) {
  if (!canDoAction(user, 'finance.record')) {
    return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员可预览核销' };
  }
  const db = ensure();
  const receipt = receiptId
    ? db.prepare('SELECT * FROM fin_receipts WHERE id=?').get(receiptId)
    : null;
  const receivable = receivableId
    ? db.prepare('SELECT * FROM fin_receivables WHERE id=?').get(receivableId)
    : null;
  const amountFen = yuan2fen(amountYuan || 0);
  const blockers = [];
  if (!receipt) blockers.push({ code: 'NO_RECEIPT', message: '到账记录不存在' });
  if (!receivable) blockers.push({ code: 'NO_RECEIVABLE', message: '应收节点不存在' });
  if (receipt && receivable && receipt.contract_id !== receivable.contract_id) {
    blockers.push({ code: 'CONTRACT_MISMATCH', message: '到账与应收不属于同一合同' });
  }
  if (!Number.isSafeInteger(amountFen) || amountFen <= 0) {
    blockers.push({ code: 'BAD_AMOUNT', message: '核销金额需大于 0' });
  }
  const receiptUsedFen = receipt
    ? Number(db.prepare(
      'SELECT COALESCE(SUM(amount_fen),0) AS amount_fen FROM fin_allocations WHERE receipt_id=?',
    ).get(receiptId).amount_fen || 0)
    : 0;
  const receiptRemainingFen = receipt
    ? Number(receipt.amount_fen || 0) - receiptUsedFen
    : 0;
  const receivableRemainingFen = receivable
    ? Number(receivable.amount_fen || 0) - Number(receivable.settled_fen || 0)
    : 0;
  if (receipt && Number.isSafeInteger(amountFen) && amountFen > receiptRemainingFen) {
    blockers.push({ code: 'OVER_RECEIPT', message: '核销金额超过到账可分配余额' });
  }
  if (receivable && Number.isSafeInteger(amountFen) && amountFen > receivableRemainingFen) {
    blockers.push({ code: 'OVER_RECEIVABLE', message: '核销金额超过应收余额' });
  }
  const afterSettledFen = receivable
    ? Number(receivable.settled_fen || 0) + (Number.isSafeInteger(amountFen) ? amountFen : 0)
    : 0;
  return {
    ok: true,
    allowed: blockers.length === 0,
    blockers,
    preview: {
      receiptId: receiptId || null,
      receivableId: receivableId || null,
      contractId: receipt?.contract_id || receivable?.contract_id || null,
      amountFen: Number.isSafeInteger(amountFen) ? amountFen : null,
      receiptRemainingFen,
      receiptRemainingAfterFen:
        receiptRemainingFen - (Number.isSafeInteger(amountFen) ? amountFen : 0),
      receivableRemainingFen,
      receivableRemainingAfterFen:
        receivableRemainingFen - (Number.isSafeInteger(amountFen) ? amountFen : 0),
      projectedReceivableStatus: receivable
        ? afterSettledFen >= Number(receivable.amount_fen || 0) ? 'SETTLED' : 'PARTIAL'
        : null,
    },
  };
}

/**
 * 登记到账（财务确认）。V4：AI/聊天推断不算到账，须本动作人工确认。
 */
export function addReceipt(user, { contractId, amountYuan, receivedDate, payer, evidence, requestId }) {
  if (!canDoAction(user, 'finance.record')) return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员可确认到账' };
  if (!evidence || !String(evidence).trim()) return { ok: false, code: 'EVIDENCE_REQUIRED', message: '确认到账需凭据（流水/凭证）' };
  const db = ensure();
  const replay = replayOperation(db, requestId, 'receipt.create', contractId, user);
  if (replay) return replay;
  if (!contractId) return { ok: false, code: 'CONTRACT_REQUIRED', message: '到账必须关联合同' };
  const amountFen = yuan2fen(amountYuan || 0);
  if (!Number.isSafeInteger(amountFen) || amountFen <= 0) {
    return { ok: false, code: 'BAD_AMOUNT', message: '到账金额必须大于 0' };
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const duplicate = replayOperation(db, requestId, 'receipt.create', contractId, user);
    if (duplicate) {
      db.exec('ROLLBACK');
      return duplicate;
    }
    const contract = db.prepare('SELECT * FROM fin_contracts WHERE id=?').get(contractId);
    if (!contract) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'NO_CONTRACT', message: '合同不存在' };
    }
    if (contract.verification_status === CONTRACT_VERIFY_STATUS.VOIDED) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'CONTRACT_VOIDED', message: '合同已作废，不能登记到账' };
    }
    const id = uid('rc');
    db.prepare('INSERT INTO fin_receipts (id,contract_id,amount_fen,received_date,payer,evidence,confirmed_by,created_at) VALUES (?,?,?,?,?,?,?,?)').run(
      id, contractId, amountFen, receivedDate || nowSql().slice(0, 10), payer || '', evidence.trim(), user.name, nowSql(),
    );
    const result = { ok: true, id, contractId, amount_fen: amountFen, remaining_fen: amountFen };
    recordOperation(db, requestId, 'receipt.create', contractId, result, user);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* already closed */ }
    return { ok: false, code: 'RECEIPT_WRITE_FAILED', message: error.message || '到账写入失败' };
  }
}
/** 到账列表：每行附已分配 / 未分配金额（分） */
export function listReceipts(contractId) {
  const db = ensure();
  const rows = contractId
    ? db.prepare('SELECT * FROM fin_receipts WHERE contract_id=? ORDER BY created_at').all(contractId)
    : db.prepare('SELECT * FROM fin_receipts ORDER BY created_at DESC').all();
  return rows.map((r) => {
    const allocated = db.prepare('SELECT COALESCE(SUM(amount_fen),0) s FROM fin_allocations WHERE receipt_id=?').get(r.id).s;
    return { ...r, allocated_fen: allocated, unallocated_fen: r.amount_fen - allocated };
  });
}

/**
 * 核销分配：把到账分配到应收节点。部分到账不清零；超额检查；累加 settled。
 */
export function allocate(user, { receiptId, receivableId, amountYuan, requestId }) {
  if (!canDoAction(user, 'finance.record')) return { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员' };
  const db = ensure();
  const replay = replayOperation(db, requestId, 'allocation.create', `${receiptId}:${receivableId}`, user);
  if (replay) return replay;
  const amt = yuan2fen(amountYuan || 0);
  if (!Number.isSafeInteger(amt) || amt <= 0) {
    return { ok: false, code: 'BAD_AMOUNT', message: '分配金额需为大于0的精确金额' };
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const duplicate = replayOperation(db, requestId, 'allocation.create', `${receiptId}:${receivableId}`, user);
    if (duplicate) {
      db.exec('ROLLBACK');
      return duplicate;
    }
    const rc = db.prepare('SELECT * FROM fin_receipts WHERE id=?').get(receiptId);
    if (!rc) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'NO_RECEIPT', message: '到账记录不存在' };
    }
    const rv = db.prepare('SELECT * FROM fin_receivables WHERE id=?').get(receivableId);
    if (!rv) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'NO_RECEIVABLE', message: '应收节点不存在' };
    }
    if (!rc.contract_id || !rv.contract_id || rc.contract_id !== rv.contract_id) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'CONTRACT_MISMATCH', message: '到账与应收不属于同一合同' };
    }
    const used = db.prepare('SELECT COALESCE(SUM(amount_fen),0) s FROM fin_allocations WHERE receipt_id=?').get(receiptId).s;
    if (used + amt > rc.amount_fen) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'OVER_RECEIPT', message: `分配到账超额：到账 ${fen2yuan(rc.amount_fen)}，已分 ${fen2yuan(used)}` };
    }
    const remaining = rv.amount_fen - rv.settled_fen;
    if (amt > remaining) {
      db.exec('ROLLBACK');
      return { ok: false, code: 'OVER_RECEIVABLE', message: `分配超过应收余额：剩余 ${fen2yuan(remaining)}` };
    }
    const id = uid('al');
    db.prepare('INSERT INTO fin_allocations (id,receipt_id,receivable_id,amount_fen,by_user,created_at) VALUES (?,?,?,?,?,?)').run(id, receiptId, receivableId, amt, user.name, nowSql());
    const settled = rv.settled_fen + amt;
    const status = settled >= rv.amount_fen ? 'SETTLED' : 'PARTIAL';
    db.prepare('UPDATE fin_receivables SET settled_fen=?, status=? WHERE id=?').run(settled, status, receivableId);
    const result = { ok: true, id, receivableStatus: status, remaining_fen: rv.amount_fen - settled };
    recordOperation(db, requestId, 'allocation.create', `${receiptId}:${receivableId}`, result, user);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    return { ok: false, code: 'ALLOCATION_FAILED', message: error.message || '核销失败' };
  }
}

export function listAllocations(receivableId) { const db = ensure(); return (receivableId ? db.prepare('SELECT * FROM fin_allocations WHERE receivable_id=?').all(receivableId) : db.prepare('SELECT * FROM fin_allocations ORDER BY created_at DESC').all()); }

/**
 * 按合同或应收节点查询核销分配（供 GET /api/finance/allocations）。
 * 传 contractId 时连接 fin_receipts 过滤该合同下的到账；应收节点本身归属合同，二者取并集语义：
 *  · 仅 receivableId → 该节点的分配
 *  · 仅 contractId → 该合同下所有到账的分配
 *  · 两者都有 → 该合同 + 该节点
 */
export function listAllocationsByContractOrReceivable({ contractId, receivableId } = {}) {
  const db = ensure();
  if (receivableId && contractId) {
    return db.prepare('SELECT a.* FROM fin_allocations a JOIN fin_receipts r ON r.id=a.receipt_id WHERE a.receivable_id=? AND r.contract_id=? ORDER BY a.created_at DESC').all(receivableId, contractId);
  }
  if (receivableId) return db.prepare('SELECT * FROM fin_allocations WHERE receivable_id=? ORDER BY created_at DESC').all(receivableId);
  if (contractId) return db.prepare('SELECT a.* FROM fin_allocations a JOIN fin_receipts r ON r.id=a.receipt_id WHERE r.contract_id=? ORDER BY a.created_at DESC').all(contractId);
  return db.prepare('SELECT * FROM fin_allocations ORDER BY created_at DESC').all();
}

/** 汇总：合同已收/未收（按核销），并附到账总额、已分配、未分配（A16） */
export function contractSummary(contractId) {
  const db = ensure();
  const c = db.prepare('SELECT * FROM fin_contracts WHERE id=?').get(contractId);
  if (!c) return null;
  const recv = db.prepare('SELECT COALESCE(SUM(amount_fen),0) a, COALESCE(SUM(settled_fen),0) s FROM fin_receivables WHERE contract_id=?').get(contractId);
  // 到账总额
  const receipts = db.prepare('SELECT COALESCE(SUM(amount_fen),0) t FROM fin_receipts WHERE contract_id=?').get(contractId).t;
  // 已分配总额（该合同下到账的核销分配）
  const allocated = db.prepare('SELECT COALESCE(SUM(a.amount_fen),0) t FROM fin_allocations a JOIN fin_receipts r ON r.id=a.receipt_id WHERE r.contract_id=?').get(contractId).t;
  return {
    contractId,
    amount_fen: c.amount_fen,
    receivable_fen: recv.a,
    settled_fen: recv.s,
    remaining_fen: recv.a - recv.s,
    receipts_fen: receipts,
    allocated_fen: allocated,
    unallocated_fen: receipts - allocated,
  };
}

export function __resetFinanceLedgerForTest() {
  const db = ensure();
  db.exec(`
    DELETE FROM fin_allocations;
    DELETE FROM fin_receipts;
    DELETE FROM fin_invoices;
    DELETE FROM fin_receivables;
    DELETE FROM fin_contract_events;
    DELETE FROM fin_contract_attachment_versions;
    DELETE FROM fin_contracts;
    DELETE FROM fin_operation_keys;
  `);
  return db;
}
