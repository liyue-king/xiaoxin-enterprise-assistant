/**
 * Xiaoxin · 对话持久层（V3 §5/§6/§14）
 *
 * 用 node:sqlite 落盘保存：消息、话题、工作状态(L2)、实体集合、确认快照。
 * 对应 V3 数据模型：topics / messages / topic_state / memory_items(简) / actions(confirmation)。
 *
 * 设计目标是「重启不丢、跨天续聊、不串人串项目」——因此全部持久化，
 * 不以内存 Map 作为唯一状态。测试用 process.pid 隔离数据库文件。
 */
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', '..', '..', 'data');
const TEST_MODE = Boolean(process.env.NODE_TEST_CONTEXT);
const DB_PATH = process.env.CONV_DB_PATH
  || (TEST_MODE ? join(DATA_DIR, `conv.test.${process.pid}.db`) : join(DATA_DIR, 'conv.db'));

let _db = null;

function nowIso() {
  return new Date().toISOString();
}

function isBusyError(error) {
  if (!error) return false;
  if (error.errcode === 5 || error.errcode === 6) return true;
  return /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(String(error.message || error));
}

function waitSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Schema creation runs once per process. Multiple Bot/API workers may enter
 * this path together, so each SQLite writer must retry short BUSY windows
 * instead of failing process startup.
 */
export function execWithBusyRetry(db, sql, { attempts = 40, delayMs = 50 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return db.exec(sql);
    } catch (error) {
      if (!isBusyError(error) || attempt === attempts - 1) throw error;
      lastError = error;
      waitSync(delayMs);
    }
  }
  throw lastError;
}

export function getDb() {
  if (_db) return _db;
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 15000;');
  const journalMode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode || '').toLowerCase();
  if (journalMode !== 'wal') {
    execWithBusyRetry(db, 'PRAGMA journal_mode = WAL;');
  }
  execWithBusyRetry(db, `
    CREATE TABLE IF NOT EXISTS topics (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'demo',
      channel_id TEXT NOT NULL,
      owner_user_id TEXT,
      title TEXT,
      project_ref TEXT,
      status TEXT NOT NULL DEFAULT 'active',   -- active | archived
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_active_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      sender TEXT NOT NULL,                     -- user | assistant
      user_id TEXT,
      external_msg_id TEXT,
      content TEXT NOT NULL,
      meta TEXT,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_ext ON messages(external_msg_id) WHERE external_msg_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_msg_topic ON messages(topic_id, created_at);
    CREATE TABLE IF NOT EXISTS topic_state (
      topic_id TEXT PRIMARY KEY,
      state_json TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS confirmations (
      id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL,
      actor_user_id TEXT NOT NULL,
      action_type TEXT NOT NULL,
      target_id TEXT,
      payload_json TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',   -- pending | confirmed | expired | cancelled
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conf_topic ON confirmations(topic_id, status);
  `);
  _db = db;
  return db;
}

/** 测试/切换用：关闭并指向新库 */
export function __resetForTest() {
  try {
    if (_db) _db.close();
  } catch { /* ignore */ }
  _db = null;
  const db = getDb();
  db.exec('DELETE FROM messages; DELETE FROM topic_state; DELETE FROM topics; DELETE FROM confirmations;');
  try {
    db.exec('DELETE FROM memory_items;');
  } catch {
    /* 表可能尚未创建 */
  }
  return db;
}

export function nowSql() {
  return nowIso();
}
