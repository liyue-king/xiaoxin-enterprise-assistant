/** D4：Agent 持久确认/执行。确认快照与执行记录在 agent_confirmations / agent_executions。 */
import crypto from 'node:crypto';
import { ensureAgentSchema } from './store.js';
import { issueExecutionGrant, executeAgentCapability } from './executor.js';
import { featureDisabled, isCapabilityEnabled } from '../releaseProfile.js';

function db() { return ensureAgentSchema(); }
function now() { return new Date().toISOString(); }
const EXECUTION_LEASE_MS = 2 * 60 * 1000;
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.keys(v).sort().reduce((o, k) => { o[k] = canonical(v[k]); return o; }, {});
  return v;
}
export function payloadHash(payload) { return crypto.createHash('sha256').update(JSON.stringify(canonical(payload ?? {}))).digest('hex'); }

export function prepareConfirmation({ scopeKey, actorUserId, taskId, taskRevision, capabilityId, payload, presentation, ttlMs = 15 * 60 * 1000 }) {
  if (!isCapabilityEnabled(capabilityId)) return featureDisabled('capability', capabilityId);
  const d = db(); const id = 'cfm-' + crypto.randomUUID(); const ts = now();
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const operationKey = 'op-' + crypto.randomUUID();
  const ph = payloadHash(payload);
  const existingTask = d.prepare('SELECT id FROM agent_tasks WHERE id=?').get(String(taskId));
  if (!existingTask) {
    d.prepare('INSERT INTO agent_tasks(id,scope_key,actor_user_id,kind,capability_id,status,revision,slots_json,field_sources_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(String(taskId), String(scopeKey), String(actorUserId), String(capabilityId), String(capabilityId), 'awaiting_confirmation', Number(taskRevision) || 1, '{}', '{}', ts, ts);
  }
  d.prepare("UPDATE agent_confirmations SET status='SUPERSEDED' WHERE task_id=? AND scope_key=? AND actor_user_id=? AND status IN ('PREPARED','PRESENTED')")
    .run(String(taskId), String(scopeKey), String(actorUserId));
  d.prepare('INSERT INTO agent_confirmations(id,scope_key,actor_user_id,task_id,task_revision,capability_id,payload_json,payload_hash,presentation_json,status,expires_at,operation_key,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, String(scopeKey), String(actorUserId), String(taskId), Number(taskRevision), String(capabilityId), JSON.stringify(payload || {}), ph, JSON.stringify(presentation || {}), 'PREPARED', expiresAt, operationKey, ts);
  return { ok: true, confirmationId: id, operationKey, payloadHash: ph, status: 'PREPARED', expiresAt };
}

export function presentConfirmation(id, { actorUserId, scopeKey }) {
  const d = db(); const row = d.prepare('SELECT * FROM agent_confirmations WHERE id=?').get(String(id));
  if (!row) return { ok: false, code: 'NOT_FOUND' };
  if (row.actor_user_id !== String(actorUserId) || row.scope_key !== String(scopeKey)) return { ok: false, code: 'FORBIDDEN' };
  if (row.status !== 'PREPARED') return { ok: false, code: 'BAD_STATE', status: row.status };
  d.prepare("UPDATE agent_confirmations SET status='PRESENTED' WHERE id=?").run(String(id));
  return { ok: true, confirmationId: String(id), status: 'PRESENTED' };
}

export async function handleAgentConfirmClick(client, frame, eventKey, actor, resolved) {
  const { resolveUser } = await import('../authz.js');
  const confirmationId = resolved?.draftId || resolved?.objectId;
  // card_actions.chatid stays as the raw WeCom chat id for callback binding.
  // The Agent scope key travels in request_id so conversations with the same
  // raw chat id but different actors remain isolated.
  const scopeKey = resolved?.requestId || resolved?.chatid || '';
  if (!confirmationId) return { ok: false, code: 'MISSING_CONFIRMATION' };
  const user = resolveUser(actor);
  if (!user) return { ok: false, code: 'UNVERIFIED' };
  return confirmExecution({ confirmationId, actor: user, scopeKey, requestKey: eventKey });
}

export async function handleAgentCancelClick(client, frame, eventKey, actor, resolved) {
  const { resolveUser } = await import('../authz.js');
  const confirmationId = resolved?.draftId || resolved?.objectId;
  const scopeKey = resolved?.requestId || resolved?.chatid || '';
  if (!confirmationId) return { ok: false, code: 'MISSING_CONFIRMATION' };
  const user = resolveUser(actor);
  if (!user) return { ok: false, code: 'UNVERIFIED' };
  const result = cancelConfirmation({
    confirmationId,
    actor: user,
    scopeKey,
  });
  if (result.ok) {
    return {
      ...result,
      action: 'agent_cancel',
      eventKey,
    };
  }
  return result;
}

export function listPendingConfirmations(scopeKey, actorUserId) {
  const d = db();
  d.prepare(
    "UPDATE agent_confirmations SET status='EXPIRED' WHERE scope_key=? AND actor_user_id=? AND status IN ('PREPARED','PRESENTED') AND expires_at<=?",
  ).run(String(scopeKey), String(actorUserId), now());
  return d.prepare("SELECT * FROM agent_confirmations WHERE scope_key=? AND actor_user_id=? AND status='PRESENTED' ORDER BY created_at DESC")
    .all(String(scopeKey), String(actorUserId))
    .filter((row) => isCapabilityEnabled(row.capability_id));
}

export function getConfirmation(confirmationId, { actorUserId, scopeKey } = {}) {
  const row = db().prepare('SELECT * FROM agent_confirmations WHERE id=?').get(String(confirmationId));
  if (!row) return { ok: false, code: 'NOT_FOUND' };
  if (
    actorUserId != null
    && String(row.actor_user_id) !== String(actorUserId)
  ) return { ok: false, code: 'FORBIDDEN' };
  if (
    scopeKey != null
    && String(row.scope_key) !== String(scopeKey)
  ) return { ok: false, code: 'FORBIDDEN' };
  return { ok: true, confirmation: row };
}

export function cancelConfirmation({ confirmationId, actor, scopeKey }) {
  const d = db();
  const row = d.prepare('SELECT * FROM agent_confirmations WHERE id=?').get(String(confirmationId));
  if (!row) return { ok: false, code: 'NOT_FOUND' };
  if (row.actor_user_id !== String(actor?.userid) || row.scope_key !== String(scopeKey)) {
    return { ok: false, code: 'FORBIDDEN' };
  }
  if (row.status === 'CANCELLED') {
    return { ok: true, replayed: true, status: 'CANCELLED', confirmationId: row.id };
  }
  if (row.status === 'SUCCEEDED') {
    return { ok: false, code: 'ALREADY_SUCCEEDED', status: row.status };
  }
  if (row.status === 'EXECUTING') {
    return staleExecutionState(d, row);
  }
  if (!['PREPARED', 'PRESENTED'].includes(row.status)) {
    return { ok: false, code: 'BAD_STATE', status: row.status };
  }
  if (Date.parse(row.expires_at) <= Date.now()) {
    d.prepare("UPDATE agent_confirmations SET status='EXPIRED' WHERE id=? AND status IN ('PREPARED','PRESENTED')").run(row.id);
    return { ok: false, code: 'EXPIRED', status: 'EXPIRED' };
  }
  const changed = d.prepare("UPDATE agent_confirmations SET status='CANCELLED' WHERE id=? AND status IN ('PREPARED','PRESENTED')").run(row.id);
  if (Number(changed.changes) === 0) {
    const current = d.prepare('SELECT status FROM agent_confirmations WHERE id=?').get(row.id);
    return { ok: false, code: 'CANCEL_CONFLICT', status: current?.status || 'UNKNOWN' };
  }
  const task = d.prepare('SELECT * FROM agent_tasks WHERE id=?').get(row.task_id);
  if (task && !['succeeded', 'cancelled', 'failed'].includes(String(task.status))) {
    d.prepare(
      "UPDATE agent_tasks SET status='cancelled',revision=revision+1,updated_at=? WHERE id=? AND revision=?",
    ).run(now(), task.id, Number(task.revision));
  }
  return { ok: true, status: 'CANCELLED', confirmationId: row.id };
}

export function cancelPendingConfirmations(scopeKey, actorUserId) {
  return db().prepare("UPDATE agent_confirmations SET status='CANCELLED' WHERE scope_key=? AND actor_user_id=? AND status IN ('PREPARED','PRESENTED')").run(String(scopeKey), String(actorUserId)).changes;
}
export function latestSucceededConfirmation(scopeKey, actorUserId) {
  const d = db();
  const last = d.prepare("SELECT * FROM agent_confirmations WHERE scope_key=? AND actor_user_id=? AND status='SUCCEEDED' ORDER BY created_at DESC LIMIT 1").get(String(scopeKey), String(actorUserId));
  if (!last) return null;
  const cancelledAfter = d.prepare("SELECT id FROM agent_confirmations WHERE scope_key=? AND actor_user_id=? AND status='CANCELLED' AND created_at>? LIMIT 1").get(String(scopeKey), String(actorUserId), last.created_at);
  if (cancelledAfter) return null;
  const ex = d.prepare('SELECT * FROM agent_executions WHERE confirmation_id=?').get(last.id);
  return { confirmation: last, result: ex?.result_json ? JSON.parse(ex.result_json) : null };
}

export async function recoverAgentExecution({ operationKey, remoteLookup, persist }) {
  const d = db();
  const ex = d.prepare('SELECT * FROM agent_executions WHERE operation_key=?').get(String(operationKey));
  if (!ex) return { ok: false, code: 'EXECUTION_NOT_FOUND' };
  if (ex.status === 'SUCCEEDED') return { ok: true, recovered: true, status: 'SUCCEEDED', result: ex.result_json ? JSON.parse(ex.result_json) : null };
  const remote = await remoteLookup(operationKey);
  if (!remote || !remote.found) return { ok: false, code: 'REMOTE_NOT_FOUND', status: 'RETRYABLE' };
  const result = remote.result || { remoteRef: remote.remoteRef || null };
  try {
    if (persist) await persist(result);
    d.prepare("UPDATE agent_executions SET status='SUCCEEDED',remote_ref=?,result_json=?,updated_at=? WHERE operation_key=?")
      .run(remote.remoteRef || null, JSON.stringify(result), now(), String(operationKey));
    d.prepare("UPDATE agent_confirmations SET status='SUCCEEDED' WHERE id=?").run(ex.confirmation_id);
    return { ok: true, recovered: true, status: 'SUCCEEDED', result, remoteRef: remote.remoteRef || null };
  } catch (e) {
    d.prepare("UPDATE agent_executions SET status='UNKNOWN',remote_ref=?,error_code='LOCAL_SAVE_FAILED',updated_at=? WHERE operation_key=?").run(remote.remoteRef || null, now(), String(operationKey));
    d.prepare("UPDATE agent_confirmations SET status='UNKNOWN' WHERE id=?").run(ex.confirmation_id);
    return { ok: false, code: 'LOCAL_SAVE_FAILED', status: 'UNKNOWN', result, remoteRef: remote.remoteRef || null, message: e.message };
  }
}

function staleExecutionState(d, row) {
  const execution = d.prepare('SELECT * FROM agent_executions WHERE confirmation_id=?').get(row.id);
  if (!execution) {
    return {
      ok: false,
      code: 'IN_PROGRESS',
      status: 'EXECUTING',
      operationKey: row.operation_key,
    };
  }
  const updatedAt = Date.parse(String(execution.updated_at || ''));
  if (!Number.isFinite(updatedAt) || Date.now() - updatedAt <= EXECUTION_LEASE_MS) {
    return {
      ok: false,
      code: 'IN_PROGRESS',
      status: execution.status,
      operationKey: row.operation_key,
    };
  }
  if (execution.status === 'SUCCEEDED') {
    d.prepare("UPDATE agent_confirmations SET status='SUCCEEDED' WHERE id=?").run(row.id);
    return {
      ok: true,
      replayed: true,
      status: 'SUCCEEDED',
      result: execution.result_json ? JSON.parse(execution.result_json) : null,
    };
  }
  d.exec('BEGIN IMMEDIATE');
  try {
    d.prepare("UPDATE agent_executions SET status='UNKNOWN',error_code='LEASE_EXPIRED',updated_at=? WHERE confirmation_id=? AND status='EXECUTING'")
      .run(now(), row.id);
    d.prepare("UPDATE agent_confirmations SET status='UNKNOWN' WHERE id=? AND status='EXECUTING'").run(row.id);
    d.exec('COMMIT');
  } catch (error) {
    try { d.exec('ROLLBACK'); } catch {}
    throw error;
  }
  return {
    ok: false,
    code: 'UNKNOWN',
    status: 'UNKNOWN',
    operationKey: row.operation_key,
    recoverable: true,
    message: '执行进程已中断，远端结果需要按 operationKey 核查',
  };
}

export async function recoverConfirmationExecution({
  confirmationId,
  actor,
  scopeKey,
  remoteLookup,
  persist,
}) {
  const row = db().prepare('SELECT * FROM agent_confirmations WHERE id=?').get(String(confirmationId));
  if (!row) return { ok: false, code: 'NOT_FOUND' };
  if (row.actor_user_id !== String(actor?.userid) || row.scope_key !== String(scopeKey)) {
    return { ok: false, code: 'FORBIDDEN' };
  }
  return recoverAgentExecution({
    operationKey: row.operation_key,
    remoteLookup,
    persist,
  });
}

export async function confirmExecution({ confirmationId, actor, scopeKey, requestKey }) {
  const d = db(); const row = d.prepare('SELECT * FROM agent_confirmations WHERE id=?').get(String(confirmationId));
  if (!row) return { ok: false, code: 'NOT_FOUND' };
  if (row.actor_user_id !== String(actor?.userid) || row.scope_key !== String(scopeKey)) return { ok: false, code: 'FORBIDDEN' };
  if (row.status === 'EXECUTING') return staleExecutionState(d, row);
  if (row.status === 'SUCCEEDED') {
    const ex = d.prepare('SELECT * FROM agent_executions WHERE confirmation_id=?').get(row.id);
    return { ok: true, replayed: true, status: 'SUCCEEDED', result: ex?.result_json ? JSON.parse(ex.result_json) : null };
  }
  if (!isCapabilityEnabled(row.capability_id)) {
    d.prepare("UPDATE agent_confirmations SET status='CANCELLED' WHERE id=? AND status IN ('PREPARED','PRESENTED')").run(row.id);
    return { ...featureDisabled('capability', row.capability_id), capabilityId: row.capability_id, status: 'CANCELLED' };
  }
  if (Date.parse(row.expires_at) <= Date.now()) {
    d.prepare("UPDATE agent_confirmations SET status='EXPIRED' WHERE id=? AND status IN ('PREPARED','PRESENTED')").run(row.id);
    return { ok: false, code: 'EXPIRED', status: 'EXPIRED' };
  }
  const task = d.prepare('SELECT revision FROM agent_tasks WHERE id=?').get(row.task_id);
  if (!task) return { ok: false, code: 'TASK_NOT_FOUND' };
  if (Number(task.revision) !== Number(row.task_revision)) return { ok: false, code: 'STALE_TASK_VERSION', currentRevision: task.revision };
  if (row.status !== 'PRESENTED') return { ok: false, code: 'NOT_PRESENTED', status: row.status };
  const existing = d.prepare('SELECT * FROM agent_executions WHERE confirmation_id=?').get(row.id);
  if (existing) {
    if (existing.status === 'SUCCEEDED') return { ok: true, replayed: true, status: 'SUCCEEDED', result: existing.result_json ? JSON.parse(existing.result_json) : null };
    if (existing.status === 'EXECUTING') return staleExecutionState(d, row);
    return {
      ok: false,
      code: existing.status === 'UNKNOWN' ? 'UNKNOWN' : 'IN_PROGRESS',
      status: existing.status,
    };
  }
  let claimed = false;
  d.exec('BEGIN IMMEDIATE');
  try {
    const c = d.prepare("UPDATE agent_confirmations SET status='EXECUTING' WHERE id=? AND status='PRESENTED'").run(row.id);
    if (Number(c.changes) === 0) { d.exec('ROLLBACK'); return { ok: false, code: 'IN_PROGRESS' }; }
    const ts0 = now();
    d.prepare('INSERT INTO agent_executions(operation_key,confirmation_id,scope_key,actor_user_id,capability_id,payload_hash,status,started_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(row.operation_key, row.id, row.scope_key, row.actor_user_id, row.capability_id, row.payload_hash, 'EXECUTING', ts0, ts0);
    d.exec('COMMIT'); claimed = true;
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch {}
    throw e;
  }
  if (!claimed) return { ok: false, code: 'IN_PROGRESS' };
  const ts = now();
  const grant = issueExecutionGrant({ confirmationId: row.id, operationKey: row.operation_key, actorUserId: row.actor_user_id, scopeKey: row.scope_key });
  try {
    const payload = JSON.parse(row.payload_json || '{}');
    const result = await executeAgentCapability(row.capability_id, actor, payload, grant);
    if (result && result.ok === false) {
      const unknownCodes = new Set([
        'EXECUTE_UNKNOWN',
        'UNKNOWN',
        'RESULT_UNKNOWN',
        'REMOTE_UNKNOWN',
        'REMOTE_DIVERGED',
      ]);
      const status = unknownCodes.has(result.code) ? 'UNKNOWN' : 'FAILED';
      d.prepare('UPDATE agent_executions SET status=?,result_json=?,error_code=?,updated_at=? WHERE operation_key=?').run(status, JSON.stringify(result), result.code || 'EXECUTE_FAILED', now(), row.operation_key);
      d.prepare('UPDATE agent_confirmations SET status=? WHERE id=?').run(status, row.id);
      return { ok: false, code: result.code || 'EXECUTE_FAILED', result, status };
    }
    d.prepare("UPDATE agent_executions SET status='SUCCEEDED',result_json=?,updated_at=? WHERE operation_key=?").run(JSON.stringify(result || null), now(), row.operation_key);
    d.prepare("UPDATE agent_confirmations SET status='SUCCEEDED' WHERE id=?").run(row.id);
    if (row.task_id) {
      d.prepare(
        "UPDATE agent_tasks SET status='succeeded',revision=revision+1,updated_at=? WHERE id=? AND status NOT IN ('succeeded','cancelled','failed')",
      ).run(now(), row.task_id);
    }
    return { ok: true, status: 'SUCCEEDED', operationKey: row.operation_key, requestKey, result };
  } catch (e) {
    d.prepare("UPDATE agent_executions SET status='UNKNOWN',error_code=?,updated_at=? WHERE operation_key=?").run('EXECUTE_UNKNOWN', now(), row.operation_key);
    d.prepare("UPDATE agent_confirmations SET status='UNKNOWN' WHERE id=?").run(row.id);
    return { ok: false, code: 'UNKNOWN', message: e.message };
  }
}
