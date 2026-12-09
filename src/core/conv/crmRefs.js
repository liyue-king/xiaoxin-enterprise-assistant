/**
 * Xiaoxin · 跨系统创建映射（V3 §9.1/§14 crm_refs，M19）
 *
 * 跨系统（Bot → Twenty）创建采用动作ID与对象映射。接口超时/结果未知时，
 * 先按外部唯一键（source marker / action_id）查询是否已创建，避免盲目重复创建；
 * 状态记录 pending/created/unknown，未知结果交管理员核对。
 */
import { getDb, nowSql } from './db.js';

function ensure() {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS crm_refs (
      action_id TEXT PRIMARY KEY,
      object_type TEXT NOT NULL,
      twenty_id TEXT,
      sync_status TEXT NOT NULL DEFAULT 'pending', -- pending | created | unknown | failed
      detail TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  return db;
}

export function beginAction(actionId, objectType) {
  const db = ensure();
  const ts = nowSql();
  db.prepare(
    `INSERT INTO crm_refs (action_id, object_type, sync_status, created_at, updated_at)
     VALUES (?, ?, 'pending', ?, ?)
     ON CONFLICT(action_id) DO UPDATE SET sync_status='pending', updated_at=?`,
  ).run(actionId, objectType, ts, ts, ts);
}

export function markCreated(actionId, twentyId) {
  const db = ensure();
  db.prepare(`UPDATE crm_refs SET twenty_id=?, sync_status='created', updated_at=? WHERE action_id=?`).run(
    twentyId || null,
    nowSql(),
    actionId,
  );
}

export function markUnknown(actionId, detail) {
  const db = ensure();
  db.prepare(`UPDATE crm_refs SET sync_status='unknown', detail=?, updated_at=? WHERE action_id=?`).run(
    String(detail || '').slice(0, 200),
    nowSql(),
    actionId,
  );
}

export function getRef(actionId) {
  const db = ensure();
  return db.prepare(`SELECT * FROM crm_refs WHERE action_id=?`).get(actionId) || null;
}

/**
 * 带外部回查的创建包装（M19）：
 *  - 先查映射是否已 created → 直接返回，不重复创建
 *  - 执行 create；成功 → markCreated
 *  - 抛错（超时/未知）→ 先按 marker 回查；查到则视为已创建；查不到 markUnknown 并抛出，交管理员
 * @param args { actionId, objectType, createFn, findFn }
 */
export async function createWithReconcile({ actionId, objectType, createFn, findFn }) {
  ensure();
  const prev = getRef(actionId);
  if (prev && prev.sync_status === 'created' && prev.twenty_id) {
    return { ok: true, reconciled: true, twentyId: prev.twenty_id, record: prev };
  }
  beginAction(actionId, objectType);
  try {
    const created = await createFn();
    markCreated(actionId, created?.id || created?.projectNumber || null);
    return { ok: true, created };
  } catch (err) {
    // 结果未知：先回查，避免重复创建（M19）
    let found = null;
    try {
      found = findFn ? await findFn() : null;
    } catch {
      /* ignore */
    }
    if (found) {
      markCreated(actionId, found.id || found.projectNumber || null);
      return { ok: true, reconciled: true, created: found };
    }
    markUnknown(actionId, err.message);
    return { ok: false, code: 'UNKNOWN_RESULT', message: `外部创建结果未知，已记录待核对（${err.message}）。不会盲目重复创建。`, error: err };
  }
}
