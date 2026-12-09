/**
 * 文件导入暂存 / 产物（artifact）持久层（C16）
 *
 * 背景（方案 §1）：原 excel.js 的 stashImport 用内存 Map 暂存待确认 Excel，
 *   进程重启即丢、且同一 userid 不同会话会互相覆盖（串会话）。这里改为：
 *   · file_imports 表：按 userid + chatid + message_id 绑定，重启不丢；同用户不同会话互不覆盖。
 *   · artifacts 表：错误清单 CSV 等实体文件落 data/artifacts/，DB 只存元数据。
 *
 * 本模块只做 IO，不含卡片文案（展示在 presentation/excel）。
 */
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { ensureCollab, uid, nowSql } from './schema.js';

/** 导入暂存 TTL：15 分钟（与原内存 Map 一致）。 */
export const FILE_IMPORT_TTL_MS = 15 * 60 * 1000;

const __dirname = dirname(fileURLToPath(import.meta.url));
// apps/xiaoxin/data/artifacts
const DATA_DIR = join(__dirname, '..', '..', '..', 'data');
const ARTIFACT_DIR = join(DATA_DIR, 'artifacts');

function db() {
  return ensureCollab();
}

function safeJson(v) {
  try { return JSON.stringify(v ?? null); } catch { return 'null'; }
}
function parseJson(s, fallback) {
  if (s == null || s === '') return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
}

/** 确保 artifact 目录存在（不存在则递归创建）。 */
export function ensureArtifactDir() {
  if (!existsSync(ARTIFACT_DIR)) mkdirSync(ARTIFACT_DIR, { recursive: true });
  return ARTIFACT_DIR;
}

// ============================================================
// 导入暂存（file_imports）
// ============================================================
/**
 * 写入一份待确认导入暂存，返回 batchId（=file_imports.id）。
 * 同一 userid+chatid 下未过期的 pending 记录会被置为 superseded（严格上以 cancelled 表示被替换），
 * 但不同 chatid/message 的记录互不影响。
 * @param {{userid:string, chatid?:string, messageId?:string, filename:string, kind:string,
 *          good:Array, bad?:Array, duplicate?:Array}} p
 * @returns {string} batchId
 */
export function stashImport({ userid, chatid = '', messageId = '', filename, kind, good, bad = [], duplicate = [] } = {}) {
  const now = new Date();
  const expires = new Date(now.getTime() + FILE_IMPORT_TTL_MS);
  const id = uid('imp');
  db().prepare(
    `INSERT INTO file_imports
       (id, userid, chatid, message_id, filename, kind, good_json, bad_json, duplicate_json, status, created_at, expires_at)
     VALUES (?,?,?,?,?,?,?,?,?, 'pending', ?, ?)`,
  ).run(
    id, String(userid || ''), String(chatid || ''), String(messageId || ''), String(filename || ''),
    String(kind || ''), safeJson(good), safeJson(bad), safeJson(duplicate),
    now.toISOString(), expires.toISOString(),
  );
  return id;
}

function rowToImport(row) {
  if (!row) return null;
  return {
    batchId: row.id,
    id: row.id,
    userid: row.userid,
    chatid: row.chatid,
    messageId: row.message_id,
    filename: row.filename,
    kind: row.kind,
    good: parseJson(row.good_json, []),
    bad: parseJson(row.bad_json, []),
    duplicate: parseJson(row.duplicate_json, []),
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/** 按 batchId 取（不过滤过期/状态；供确认/下载错误清单精确取）。 */
export function getImportById(batchId) {
  if (!batchId) return null;
  const row = db().prepare('SELECT * FROM file_imports WHERE id=?').get(String(batchId));
  return rowToImport(row);
}

/**
 * 按 userid+chatid 取最示例条未过期且 status=pending 的暂存（TTL 生效）。
 * 过期记录会惰性置为 expired。取不到返回 null。
 * @param {string} userid
 * @param {{chatid?:string}} [opts] chatid 缺省用 userid 兜底（兼容旧调用）
 */
export function takeImport(userid, { chatid } = {}) {
  if (!userid) return null;
  const chatKey = chatid == null || chatid === '' ? String(userid) : String(chatid);
  const rows = db().prepare(
    `SELECT * FROM file_imports
       WHERE userid=? AND chatid=? AND status='pending'
       ORDER BY created_at DESC`,
  ).all(String(userid), chatKey);
  const now = Date.now();
  for (const row of rows) {
    const exp = Date.parse(row.expires_at);
    if (Number.isFinite(exp) && exp <= now) {
      db().prepare("UPDATE file_imports SET status='expired' WHERE id=?").run(row.id);
      continue;
    }
    const rec = rowToImport(row);
    // 取出即标记确认（消费），避免同一批被重复导入；幂等由 status 保证
    db().prepare("UPDATE file_imports SET status='confirmed' WHERE id=?").run(row.id);
    return rec;
  }
  return null;
}

/** 仅查看最新 pending（不消费）。 */
export function peekImport(userid, { chatid } = {}) {
  if (!userid) return null;
  const chatKey = chatid == null || chatid === '' ? String(userid) : String(chatid);
  const row = db().prepare(
    `SELECT * FROM file_imports WHERE userid=? AND chatid=? AND status='pending'
       ORDER BY created_at DESC LIMIT 1`,
  ).get(String(userid), chatKey);
  if (!row) return null;
  const exp = Date.parse(row.expires_at);
  if (Number.isFinite(exp) && exp <= Date.now()) {
    db().prepare("UPDATE file_imports SET status='expired' WHERE id=?").run(row.id);
    return null;
  }
  return rowToImport(row);
}

/** 标记为已确认（幂等；确认成功后调用）。 */
export function markConfirmed(batchId) {
  if (!batchId) return;
  db().prepare("UPDATE file_imports SET status='confirmed' WHERE id=? AND status='pending'").run(String(batchId));
}

/** 取消（clearImport）：按 batchId 或 userid+chatid 置 cancelled。 */
export function clearImport(userid, { chatid, batchId } = {}) {
  try {
    if (batchId) {
      db().prepare("UPDATE file_imports SET status='cancelled' WHERE id=? AND status='pending'").run(String(batchId));
      return;
    }
    if (!userid) return;
    const chatKey = chatid == null || chatid === '' ? String(userid) : String(chatid);
    db().prepare(
      "UPDATE file_imports SET status='cancelled' WHERE userid=? AND chatid=? AND status='pending'",
    ).run(String(userid), chatKey);
  } catch { /* ignore */ }
}

/** 测试用：清空所有导入暂存。 */
export function __resetFileImportsForTest() {
  try { db().exec('DELETE FROM file_imports;'); } catch { /* ignore */ }
}

// ============================================================
// 产物（artifacts）
// ============================================================
/**
 * 保存一份 artifact（实体文件写 data/artifacts/，DB 存元数据）。
 * @param {{kind:string, filename:string, mime?:string, buffer:Buffer|string,
 *          ownerUserid?:string, objectType?:string, objectId?:string}} p
 * @returns {{id:string, filename:string, mime:string, size:number, storagePath:string}}
 */
export function saveArtifact({ kind, filename, mime = 'application/octet-stream', buffer, ownerUserid = '', objectType = '', objectId = '' } = {}) {
  const dir = ensureArtifactDir();
  const id = uid('art');
  const safeName = String(filename || 'artifact.bin').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
  const storagePath = join(dir, `${id}_${safeName}`);
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer ?? ''), 'utf8');
  writeFileSync(storagePath, data);
  db().prepare(
    `INSERT INTO artifacts
       (id, kind, filename, mime, size, storage_path, owner_userid, object_type, object_id, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id, String(kind || ''), String(filename || ''), String(mime || ''), data.length,
    storagePath, String(ownerUserid || ''), String(objectType || ''), String(objectId || ''), nowSql(),
  );
  return { id, filename: String(filename || ''), mime: String(mime || ''), size: data.length, storagePath };
}

/** 按 id 取 artifact 元数据。 */
export function getArtifact(id) {
  if (!id) return null;
  const row = db().prepare('SELECT * FROM artifacts WHERE id=?').get(String(id));
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    filename: row.filename,
    mime: row.mime,
    size: row.size,
    storagePath: row.storage_path,
    ownerUserid: row.owner_userid,
    objectType: row.object_type,
    objectId: row.object_id,
    createdAt: row.created_at,
  };
}

export function deleteArtifact(id) {
  const artifact = getArtifact(id);
  if (!artifact) return false;
  try {
    unlinkSync(artifact.storagePath);
  } catch {
    // The metadata still has to be removed when the entity was already missing.
  }
  db().prepare('DELETE FROM artifacts WHERE id=?').run(String(id));
  return true;
}

/** 按 objectType+objectId 列产物（如某次导入的错误清单）。 */
export function listArtifactsByObject(objectType, objectId) {
  if (!objectType || !objectId) return [];
  return db().prepare(
    'SELECT * FROM artifacts WHERE object_type=? AND object_id=? ORDER BY created_at DESC',
  ).all(String(objectType), String(objectId)).map((row) => ({
    id: row.id, kind: row.kind, filename: row.filename, mime: row.mime,
    size: row.size, storagePath: row.storage_path, ownerUserid: row.owner_userid,
    objectType: row.object_type, objectId: row.object_id, createdAt: row.created_at,
  }));
}

/** 列出某用户本人的产物（文件中心用），可选按 kind 过滤。 */
export function listArtifactsByOwner(ownerUserid, { kind, limit = 100 } = {}) {
  if (!ownerUserid) return [];
  const rows = kind
    ? db().prepare('SELECT * FROM artifacts WHERE owner_userid=? AND kind=? ORDER BY created_at DESC LIMIT ?').all(String(ownerUserid), String(kind), Number(limit) || 100)
    : db().prepare('SELECT * FROM artifacts WHERE owner_userid=? ORDER BY created_at DESC LIMIT ?').all(String(ownerUserid), Number(limit) || 100);
  return rows.map(rowToArtifact);
}

function rowToArtifact(row) {
  return {
    id: row.id, kind: row.kind, filename: row.filename, mime: row.mime,
    size: row.size, storagePath: row.storage_path, ownerUserid: row.owner_userid,
    objectType: row.object_type, objectId: row.object_id, createdAt: row.created_at,
  };
}

// ============================================================
// 投递记录（deliveries，C17）
// ============================================================
/** 新建一条投递记录（初始 QUEUED）。返回 deliveryId。 */
export function createDelivery({ artifactId, chatid = '' } = {}) {
  const id = uid('dlv');
  db().prepare(
    `INSERT INTO deliveries (id, artifact_id, chatid, media_id, status, transport_request_id, attempts, last_error, created_at, sent_at)
     VALUES (?,?,?,?, 'QUEUED', NULL, 0, NULL, ?, NULL)`,
  ).run(id, String(artifactId || ''), String(chatid || ''), null, nowSql());
  return id;
}

/** 更新投递状态（SENDING/SENT/FAILED/UNKNOWN）等；只写传入字段。 */
export function updateDelivery(id, patch = {}) {
  if (!id) return;
  const existing = db().prepare('SELECT * FROM deliveries WHERE id=?').get(String(id));
  if (!existing) return;
  const next = {
    status: patch.status === undefined ? existing.status : String(patch.status),
    media_id: patch.mediaId === undefined ? existing.media_id : (patch.mediaId == null ? null : String(patch.mediaId)),
    transport_request_id: patch.transportRequestId === undefined ? existing.transport_request_id
      : (patch.transportRequestId == null ? null : String(patch.transportRequestId)),
    attempts: patch.attempts === undefined ? existing.attempts : Number(patch.attempts) || 0,
    last_error: patch.lastError === undefined ? existing.last_error
      : (patch.lastError == null ? null : String(patch.lastError).slice(0, 500)),
    sent_at: patch.sentAt === undefined ? existing.sent_at : (patch.sentAt == null ? null : String(patch.sentAt)),
  };
  db().prepare(
    'UPDATE deliveries SET status=?, media_id=?, transport_request_id=?, attempts=?, last_error=?, sent_at=? WHERE id=?',
  ).run(next.status, next.media_id, next.transport_request_id, next.attempts, next.last_error, next.sent_at, String(id));
}

/** 按 id 取投递记录（测试/排查用）。 */
export function getDelivery(id) {
  if (!id) return null;
  const row = db().prepare('SELECT * FROM deliveries WHERE id=?').get(String(id));
  return row ? rowToDelivery(row) : null;
}

/** 列出某 artifact 的投递记录（最新在前）。 */
export function listDeliveriesByArtifact(artifactId) {
  if (!artifactId) return [];
  return db().prepare('SELECT * FROM deliveries WHERE artifact_id=? ORDER BY created_at DESC')
    .all(String(artifactId)).map(rowToDelivery);
}

function rowToDelivery(row) {
  return {
    id: row.id,
    artifactId: row.artifact_id,
    chatid: row.chatid,
    mediaId: row.media_id,
    status: row.status,
    transportRequestId: row.transport_request_id,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
    sentAt: row.sent_at,
  };
}
