/**
 * 项目执行态（任务书 §6/§7）—— project_execution 的读写封装。
 *
 * 表结构（schema.js 已建）：
 *   project_execution(project_id PK, implementation_status, primary_contract_id,
 *                     revision, start_action_id, started_by, started_at, updated_at)
 *
 * implementation_status:
 *   NOT_STARTED 未启动（售前阶段；无合同立项即此态）
 *   READY       门禁通过但尚未由有权负责人确认启动（不自动实施）
 *   RUNNING     实施中（已由有权负责人确认启动）
 *   SUSPENDED   已暂停（合同失效等）
 *   DONE        已完成
 *
 * 设计：
 *   · 本模块只读写本地权威执行态；通知/建任务的副作用由调用方在事务外完成。
 *   · 启动幂等以 start_action_id（= requestId）+ revision（乐观锁）保证。
 */
import { ensureCollab, uid, nowSql } from './schema.js';

export const IMPL_STATUS = {
  NOT_STARTED: 'NOT_STARTED',
  READY: 'READY',
  RUNNING: 'RUNNING',
  SUSPENDED: 'SUSPENDED',
  DONE: 'DONE',
};

/** 读取项目执行态（不存在返回 defaultRow，不落库）。 */
export function getExecution(projectId) {
  const pid = String(projectId || '');
  if (!pid) return defaultRow(pid);
  const db = ensureCollab();
  const row = db.prepare('SELECT * FROM project_execution WHERE project_id=?').get(pid);
  return row || defaultRow(pid);
}

function defaultRow(pid) {
  return {
    project_id: pid,
    implementation_status: IMPL_STATUS.NOT_STARTED,
    primary_contract_id: null,
    revision: 0,
    start_action_id: null,
    started_by: null,
    started_at: null,
    updated_at: null,
  };
}

/** 确保存在一行（插入默认 NOT_STARTED）。返回该行。 */
export function ensureExecution(projectId) {
  const pid = String(projectId || '');
  if (!pid) return defaultRow(pid);
  const db = ensureCollab();
  const existing = db.prepare('SELECT * FROM project_execution WHERE project_id=?').get(pid);
  if (existing) return existing;
  db.prepare(`INSERT OR IGNORE INTO project_execution
      (project_id,implementation_status,primary_contract_id,revision,start_action_id,started_by,started_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(pid, IMPL_STATUS.NOT_STARTED, null, 0, null, null, null, nowSql());
  return db.prepare('SELECT * FROM project_execution WHERE project_id=?').get(pid);
}

/** 记录实施事件（start/suspend/resume），供审计。 */
export function recordExecutionEvent({ projectId, action, actor, reason, detail }) {
  const db = ensureCollab();
  const id = uid('impev');
  db.prepare('INSERT INTO implementation_events (id,project_id,action,actor,reason,detail,at) VALUES (?,?,?,?,?,?,?)').run(
    id, String(projectId || ''), action, actor || null, reason || null, detail ? JSON.stringify(detail) : null, nowSql(),
  );
  return id;
}

export function listExecutionEvents(projectId) {
  const db = ensureCollab();
  return db.prepare('SELECT * FROM implementation_events WHERE project_id=? ORDER BY at').all(String(projectId || ''));
}

/**
 * 短事务：预占启动。
 * 仅在允许的状态下，以 (start_action_id, revision) 做幂等/乐观锁更新为 RUNNING。
 * @returns {ok:true, row, idempotent?} | {ok:false, code}
 */
export function claimStart(projectId, { requestId, expectedRevision, contractId, startedBy }) {
  const db = ensureCollab();
  const pid = String(projectId || '');
  ensureExecution(pid);
  const cur = db.prepare('SELECT * FROM project_execution WHERE project_id=?').get(pid);
  // 幂等：同一 requestId 已启动过 → 直接返回已运行态
  if (requestId && cur.start_action_id && cur.start_action_id === String(requestId)) {
    return { ok: true, idempotent: true, row: cur };
  }
  // 已 RUNNING 但不同 requestId → 视为已启动（不重复启动）
  if (cur.implementation_status === IMPL_STATUS.RUNNING) {
    return { ok: true, idempotent: true, row: cur };
  }
  // 合同门禁：无合同不得启动（有合同则需由调用方传入/已绑定）
  if (!contractId && !cur.primary_contract_id) {
    return { ok: false, code: 'CONTRACT_REQUIRED', message: '未绑定合同，不能启动实施' };
  }
  // 乐观锁：expectedRevision 必须等于当前 revision
  if (expectedRevision != null && Number(expectedRevision) !== Number(cur.revision)) {
    return { ok: false, code: 'STALE_REVISION', revision: cur.revision };
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const again = db.prepare('SELECT * FROM project_execution WHERE project_id=?').get(pid);
    if (again.start_action_id && requestId && again.start_action_id === String(requestId)) {
      db.exec('COMMIT');
      return { ok: true, idempotent: true, row: again };
    }
    if (again.implementation_status === IMPL_STATUS.RUNNING) {
      db.exec('COMMIT');
      return { ok: true, idempotent: true, row: again };
    }
    const ts = nowSql();
    db.prepare(`UPDATE project_execution
        SET implementation_status=?, primary_contract_id=?, start_action_id=?, started_by=?, started_at=?,
            revision=revision+1, updated_at=?
        WHERE project_id=?`).run(
      IMPL_STATUS.RUNNING, contractId || again.primary_contract_id || null,
      requestId != null ? String(requestId) : null, startedBy || null, ts, ts, pid,
    );
    db.exec('COMMIT');
    recordExecutionEvent({ projectId: pid, action: 'start', actor: startedBy, detail: { requestId, contractId } });
    const row = db.prepare('SELECT * FROM project_execution WHERE project_id=?').get(pid);
    return { ok: true, row };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

/** 设置 READY（门禁通过但未确认启动）。不改变已 RUNNING 的项目。 */
export function markReady(projectId, { contractId } = {}) {
  const db = ensureCollab();
  const pid = String(projectId || '');
  ensureExecution(pid);
  const cur = db.prepare('SELECT * FROM project_execution WHERE project_id=?').get(pid);
  if (cur.implementation_status === IMPL_STATUS.RUNNING || cur.implementation_status === IMPL_STATUS.DONE) return cur;
  db.prepare('UPDATE project_execution SET implementation_status=?, primary_contract_id=?, updated_at=? WHERE project_id=?').run(
    IMPL_STATUS.READY, contractId || cur.primary_contract_id || null, nowSql(), pid,
  );
  return db.prepare('SELECT * FROM project_execution WHERE project_id=?').get(pid);
}

/** 绑定/更新主合同（不改变运行状态）。 */
export function setPrimaryContract(projectId, contractId) {
  const db = ensureCollab();
  const pid = String(projectId || '');
  ensureExecution(pid);
  db.prepare('UPDATE project_execution SET primary_contract_id=?, updated_at=? WHERE project_id=?').run(contractId || null, nowSql(), pid);
  return db.prepare('SELECT * FROM project_execution WHERE project_id=?').get(pid);
}

/** 暂停：RUNNING → SUSPENDED，保留历史任务与记录。 */
export function markSuspended(projectId, reason, actor) {
  const db = ensureCollab();
  const pid = String(projectId || '');
  ensureExecution(pid);
  db.prepare('UPDATE project_execution SET implementation_status=?, updated_at=? WHERE project_id=?').run(IMPL_STATUS.SUSPENDED, nowSql(), pid);
  recordExecutionEvent({ projectId: pid, action: 'suspend', actor, reason });
  return db.prepare('SELECT * FROM project_execution WHERE project_id=?').get(pid);
}

export function __resetProjectExecutionForTest() {
  const db = ensureCollab();
  db.exec('DELETE FROM project_execution; DELETE FROM implementation_events;');
  return db;
}
