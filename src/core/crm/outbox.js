// T07 outbox 入队：把到期提醒写入现有 outbox（dedupe_key 唯一防重），供通知 worker 投递。
// 与 reminders 共用同一 SQLite（CONV_DB_PATH）；outbox 表结构对齐 src/core/collab/schema.js。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { listDue } from './reminders.js';

let _db = null;
export function setDb(db) { _db = db; ensure(db); }
export function odb() {
  if (_db) return _db;
  const p = process.env.CONV_DB_PATH || './data/conv.db';
  try { mkdirSync(dirname(p), { recursive: true }); } catch {}
  _db = new DatabaseSync(p);
  ensure(_db);
  return _db;
}
function ensure(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY, event TEXT NOT NULL, recipient_user_id TEXT, payload TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING', attempts INTEGER NOT NULL DEFAULT 0,
    dedupe_key TEXT, created_at TEXT NOT NULL, sent_at TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_dedupe ON outbox(dedupe_key) WHERE dedupe_key IS NOT NULL;`);
}
const now = () => new Date().toISOString();

export function enqueueDueReminders(asOf) {
  const db = odb();
  const due = listDue(asOf);
  let enqueued = 0, skipped = 0;
  for (const r of due) {
    const key = 'rem:' + r.interaction_id + ':' + r.due_at;
    const ex = db.prepare('SELECT id FROM outbox WHERE dedupe_key=?').get(key);
    if (ex) { skipped++; continue; }
    db.prepare('INSERT INTO outbox(id,event,recipient_user_id,payload,status,attempts,dedupe_key,created_at) VALUES(?,?,?,?,?,?,?,?)').run(
      randomUUID(), 'reminder.due', r.owner_userid || '', JSON.stringify({ interactionId: r.interaction_id, title: r.title, dueAt: r.due_at }), 'PENDING', 0, key, now());
    enqueued++;
  }
  return { enqueued, skipped, dueTotal: due.length };
}
export function listOutbox(limit = 50) { return odb().prepare('SELECT * FROM outbox ORDER BY created_at DESC LIMIT ?').all(limit); }
