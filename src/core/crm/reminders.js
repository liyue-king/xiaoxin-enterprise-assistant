// T07 联系计划/提醒（本地 SQLite crm_reminders）：以 interaction 去重；改期更新、取消关闭、完成。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

let _db = null;
export function setDb(db) { _db = db; ensure(db); }
export function rdb() {
  if (_db) return _db;
  const p = process.env.CONV_DB_PATH || './data/conv.db';
  try { mkdirSync(dirname(p), { recursive: true }); } catch {}
  _db = new DatabaseSync(p);
  ensure(_db);
  return _db;
}
function ensure(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS crm_reminders (
    id TEXT PRIMARY KEY, interaction_id TEXT NOT NULL UNIQUE, owner_userid TEXT,
    title TEXT, due_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'SCHEDULED',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );`);
}
const now = () => new Date().toISOString();

export function setReminder({ interactionId, ownerUserid = '', title = '', dueAt } = {}) {
  if (!interactionId || !dueAt) { const e = new Error('MISSING_REQUIRED'); e.code = 'MISSING_REQUIRED'; throw e; }
  const db = rdb();
  const ex = db.prepare('SELECT * FROM crm_reminders WHERE interaction_id=?').get(interactionId);
  if (ex) {
    if (ex.status === 'SCHEDULED') {
      db.prepare('UPDATE crm_reminders SET due_at=?, title=?, owner_userid=?, updated_at=? WHERE id=?').run(dueAt, title || ex.title, ownerUserid || ex.owner_userid, now(), ex.id);
      return { ok: true, id: ex.id, rescheduled: true };
    }
    db.prepare("UPDATE crm_reminders SET due_at=?, title=?, owner_userid=?, status='SCHEDULED', updated_at=? WHERE id=?").run(dueAt, title || ex.title, ownerUserid || ex.owner_userid, now(), ex.id);
    return { ok: true, id: ex.id, reopened: true };
  }
  const id = randomUUID();
  db.prepare('INSERT INTO crm_reminders(id,interaction_id,owner_userid,title,due_at,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(id, interactionId, ownerUserid, title, dueAt, 'SCHEDULED', now(), now());
  return { ok: true, id };
}

export function cancelReminder(interactionId, actor = null) {
  return closeReminder(interactionId, 'CANCELLED', actor);
}
export function completeReminder(interactionId, actor = null) {
  return closeReminder(interactionId, 'DONE', actor);
}
export function getReminder(interactionId) { return rdb().prepare('SELECT * FROM crm_reminders WHERE interaction_id=?').get(interactionId) || null; }
export function listDue(asOf, viewer = null) {
  const rows = rdb().prepare("SELECT * FROM crm_reminders WHERE status='SCHEDULED' AND due_at<=? ORDER BY due_at").all(asOf || now());
  if (!viewer || isGlobalActor(viewer)) return rows;
  return rows.filter((row) => row.owner_userid && String(row.owner_userid) === String(viewer.userid || ''));
}
export function listAll() { return rdb().prepare('SELECT * FROM crm_reminders ORDER BY created_at DESC').all(); }

function isGlobalActor(actor) {
  return !!actor && (Number(actor.level || 0) >= 100 || actor.roleCode === 'admin');
}

function canManageReminder(row, actor) {
  if (!actor) return { ok: true };
  if (isGlobalActor(actor)) return { ok: true };
  if (row.owner_userid && String(row.owner_userid) === String(actor.userid || '')) return { ok: true };
  return { ok: false, code: 'FORBIDDEN', message: '只能处理本人的提醒' };
}

function closeReminder(interactionId, status, actor) {
  const db = rdb();
  const row = db.prepare('SELECT owner_userid FROM crm_reminders WHERE interaction_id=?').get(interactionId);
  if (!row) return { ok: false, code: 'NOT_FOUND', message: '提醒不存在' };
  const auth = canManageReminder(row, actor);
  if (!auth.ok) return auth;
  const params = [status, now(), interactionId];
  let ownerClause = '';
  if (!isGlobalActor(actor)) {
    ownerClause = ' AND owner_userid=?';
    params.push(String(actor.userid));
  }
  const r = db.prepare(
    `UPDATE crm_reminders SET status=?, updated_at=? WHERE interaction_id=? AND status='SCHEDULED'${ownerClause}`,
  ).run(...params);
  return { ok: true, changed: r.changes };
}
