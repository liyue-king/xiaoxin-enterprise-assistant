// 立项扩展字段（Q14）：Twenty 项目对象之外的补充信息，落 conv.db，按 projectId 查询。
import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';

let _db = null;
function db() {
  if (_db) return _db;
  const p = process.env.CONV_DB_PATH || './data/conv.db';
  try { mkdirSync(dirname(p), { recursive: true }); } catch {}
  _db = new DatabaseSync(p);
  _db.exec(`CREATE TABLE IF NOT EXISTS intake_extras (
    project_id TEXT PRIMARY KEY,
    data_json TEXT NOT NULL,
    attachment_id TEXT,
    created_at TEXT NOT NULL
  );`);
  return _db;
}
const ALLOW = ['budgetYuan','expectedMargin','paymentTerms','deliveryMode','acceptanceCriteria','competition','decisionMaker','winRate','grade'];

export function saveIntakeExtras(projectId, input = {}) {
  if (!projectId) return { ok: false, code: 'NO_PROJECT' };
  const data = {};
  for (const k of ALLOW) if (input[k] !== undefined && input[k] !== null && String(input[k]).trim() !== '') data[k] = String(input[k]).trim();
  const attachmentId = input.attachmentId || '';
  if (!Object.keys(data).length && !attachmentId) return { ok: true, saved: false };
  db().prepare('INSERT OR REPLACE INTO intake_extras(project_id,data_json,attachment_id,created_at) VALUES(?,?,?,?)')
    .run(projectId, JSON.stringify(data), attachmentId || null, new Date().toISOString());
  return { ok: true, saved: true };
}

export function getIntakeExtras(projectId) {
  const row = db().prepare('SELECT * FROM intake_extras WHERE project_id=?').get(projectId);
  if (!row) return null;
  let data = {};
  try { data = JSON.parse(row.data_json || '{}'); } catch {}
  return { projectId: row.project_id, data, attachmentId: row.attachment_id || '', createdAt: row.created_at };
}
