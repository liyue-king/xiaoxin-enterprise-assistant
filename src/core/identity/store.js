// 身份存储（本地 SQLite conv.db，幂等建表）。测试可用 setDb 注入临时库。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

let _db = null;
export function setDb(db) { _db = db; ensure(db); }
export function identityDb() {
  if (_db) return _db;
  const p = process.env.IDENTITY_DB_PATH || process.env.CONV_DB_PATH || './data/conv.db';
  try { mkdirSync(dirname(p), { recursive: true }); } catch {}
  _db = new DatabaseSync(p);
  try { _db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;'); } catch {}
  ensure(_db);
  return _db;
}
export function getIdentityMeta(key) {
  const row = identityDb().prepare('SELECT value FROM identity_meta WHERE key=?').get(String(key || ''));
  return row?.value ?? null;
}
export function setIdentityMeta(key, value) {
  const k = String(key || '').trim();
  if (!k) throw new Error('MISSING_IDENTITY_META_KEY');
  identityDb().prepare(`
    INSERT INTO identity_meta(key,value,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
  `).run(k, String(value ?? ''), new Date().toISOString());
}
export function ensure(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS identity_meta (
      key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_users (
      id TEXT PRIMARY KEY, userid TEXT UNIQUE, name TEXT, role TEXT NOT NULL DEFAULT 'sales',
      status TEXT NOT NULL DEFAULT 'ACTIVE', auth_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_identities (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, external_id TEXT NOT NULL,
      app_user_id TEXT, verified INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
      UNIQUE(provider, external_id)
    );
    CREATE TABLE IF NOT EXISTS registration_requests (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, external_id TEXT NOT NULL, name TEXT,
      requested_role TEXT, status TEXT NOT NULL DEFAULT 'PENDING',
      decided_role TEXT, decided_by TEXT, note TEXT, created_at TEXT NOT NULL, decided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_reg_status ON registration_requests(status);
    CREATE TABLE IF NOT EXISTS bot_bind_challenges (
      id TEXT PRIMARY KEY, app_user_id TEXT NOT NULL, code TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING', expires_at INTEGER NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wecom_user_map (
      userid TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT, approved_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wecom_bind_requests (
      id TEXT PRIMARY KEY, userid TEXT NOT NULL, name TEXT, email TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING', created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT
    );
  `);
}
