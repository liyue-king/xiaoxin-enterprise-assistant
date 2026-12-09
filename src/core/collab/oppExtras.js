// 商机四要素（Q16）：预算/赢率/分级/技术可行性/交付匹配/竞品/决策人 + 资格四项。
import { DatabaseSync } from 'node:sqlite';
import { validateEnum } from './fieldDictionary.js';
import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
let _db = null;
function db() {
  if (_db) return _db;
  const p = process.env.CONV_DB_PATH || './data/conv.db';
  try { mkdirSync(dirname(p), { recursive: true }); } catch {}
  _db = new DatabaseSync(p);
  _db.exec(`CREATE TABLE IF NOT EXISTS opportunity_extras (
    opportunity_id TEXT PRIMARY KEY, data_json TEXT NOT NULL, updated_at TEXT NOT NULL
  );`);
  return _db;
}
const ALLOW = ['budgetYuan','winRate','grade','feasibility','deliveryMode','competition','decisionMaker','needClear','capabilityMatch','feasiblePlan','profitable','procurementProcess','competitorStatus','remark'];
export function saveOppExtras(opportunityId, input = {}) {
  if (!opportunityId) return { ok: false, code: 'NO_OPPORTUNITY' };
  const data = {};
  for (const k of ['procurementProcess', 'competitorStatus']) if (input[k] !== undefined && input[k] !== '') { const ve = validateEnum(k, input[k]); if (!ve.ok) return { ok: false, code: 'BAD_ENUM', field: k, allowed: ve.allowed }; }
  for (const k of ALLOW) if (input[k] !== undefined && input[k] !== null && String(input[k]).trim() !== '') data[k] = typeof input[k] === 'boolean' ? input[k] : String(input[k]).trim();
  if (!Object.keys(data).length) return { ok: true, saved: false };
  const existing = getOppExtras(opportunityId);
  const merged = { ...(existing?.data || {}), ...data };
  db().prepare(`INSERT INTO opportunity_extras(opportunity_id,data_json,updated_at)
    VALUES(?,?,?)
    ON CONFLICT(opportunity_id) DO UPDATE SET data_json=excluded.data_json, updated_at=excluded.updated_at`)
    .run(opportunityId, JSON.stringify(merged), new Date().toISOString());
  return { ok: true, saved: true, data: merged, changed: data };
}
export function getOppExtras(opportunityId) {
  const row = db().prepare('SELECT * FROM opportunity_extras WHERE opportunity_id=?').get(opportunityId);
  if (!row) return null;
  let data = {};
  try { data = JSON.parse(row.data_json || '{}'); } catch {}
  return { opportunityId: row.opportunity_id, data, updatedAt: row.updated_at };
}
