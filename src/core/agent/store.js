/** D1: Agent 最小持久层（新表，不替换 legacy state）。 */
import { getDb, nowSql } from '../conv/db.js';

let ensured = false;
const TURN_PROCESSING_LEASE_MS = 2 * 60 * 1000;

function processingLeaseExpired(row, nowMs = Date.now()) {
  const updatedAt = Date.parse(String(row?.updated_at || ''));
  return Number.isFinite(updatedAt) && nowMs - updatedAt > TURN_PROCESSING_LEASE_MS;
}

function parseStoredJson(value, fallback) {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

function clipped(value, maxLength = 1000) {
  return String(value == null ? '' : value).slice(0, maxLength);
}

function clippedArray(value, limit = 20, maxLength = 1000) {
  return Array.isArray(value)
    ? value.slice(0, limit).map((item) => {
      if (typeof item === 'string') return clipped(item, maxLength);
      try {
        return JSON.parse(JSON.stringify(item));
      } catch {
        return clipped(item, maxLength);
      }
    })
    : [];
}

function boundedValue(value, maxLength = 1000) {
  if (value == null || ['number', 'boolean'].includes(typeof value)) return value;
  if (typeof value === 'string') return clipped(value, maxLength);
  try {
    return clipped(JSON.stringify(value), maxLength);
  } catch {
    return '[UNSERIALIZABLE]';
  }
}

export function ensureAgentSchema() {
  if (ensured) return getDb();
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_sessions (
      scope_key TEXT PRIMARY KEY, actor_user_id TEXT NOT NULL, active_task_id TEXT,
      revision INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_until TEXT,
      lease_epoch INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS agent_tasks (
      id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, actor_user_id TEXT NOT NULL,
      kind TEXT NOT NULL, capability_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      title TEXT NOT NULL DEFAULT '',
      goal TEXT NOT NULL DEFAULT '',
      slots_json TEXT NOT NULL DEFAULT '{}', field_sources_json TEXT NOT NULL DEFAULT '{}',
      action_queue_json TEXT NOT NULL DEFAULT '[]', action_index INTEGER NOT NULL DEFAULT 0,
      queue_source_text TEXT NOT NULL DEFAULT '',
      selected_objects_json TEXT NOT NULL DEFAULT '[]',
      source_versions_json TEXT NOT NULL DEFAULT '{}',
      pending_items_json TEXT NOT NULL DEFAULT '[]',
      evidence_json TEXT NOT NULL DEFAULT '[]',
      next_step TEXT NOT NULL DEFAULT '',
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      suspended_status TEXT NOT NULL DEFAULT '',
      last_run_id TEXT,
      last_error_code TEXT,
      state_version INTEGER NOT NULL DEFAULT 1,
      result_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_turns (
      request_key TEXT PRIMARY KEY, scope_key TEXT NOT NULL, actor_user_id TEXT NOT NULL,
      input_hash TEXT NOT NULL, status TEXT NOT NULL, trace_id TEXT NOT NULL,
      code_hash TEXT NOT NULL, engine TEXT NOT NULL DEFAULT '', lease_epoch INTEGER,
      response_json TEXT, error_code TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_confirmations (
      id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, actor_user_id TEXT NOT NULL,
      task_id TEXT NOT NULL, task_revision INTEGER NOT NULL, capability_id TEXT NOT NULL,
      payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL, presentation_json TEXT NOT NULL,
      status TEXT NOT NULL, expires_at TEXT NOT NULL, operation_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_executions (
      operation_key TEXT PRIMARY KEY, confirmation_id TEXT NOT NULL UNIQUE, scope_key TEXT NOT NULL,
      actor_user_id TEXT NOT NULL, capability_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
      status TEXT NOT NULL, remote_ref TEXT, result_json TEXT, error_code TEXT,
      started_at TEXT, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, scope_key TEXT NOT NULL, actor_user_id TEXT NOT NULL,
      role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_context_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, scope_key TEXT NOT NULL, actor_user_id TEXT NOT NULL,
      content TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_context_notes_scope
      ON agent_context_notes(scope_key, actor_user_id, id DESC);
  `);
  // Existing release databases predate queue fields. Add them in place so a
  // hot update keeps active drafts and all business data intact.
  const taskColumns = new Set(
    db.prepare('PRAGMA table_info(agent_tasks)').all().map((column) => String(column.name)),
  );
  const taskMigrations = [
    ['title', "ALTER TABLE agent_tasks ADD COLUMN title TEXT NOT NULL DEFAULT ''"],
    ['goal', "ALTER TABLE agent_tasks ADD COLUMN goal TEXT NOT NULL DEFAULT ''"],
    ['action_queue_json', "ALTER TABLE agent_tasks ADD COLUMN action_queue_json TEXT NOT NULL DEFAULT '[]'"],
    ['action_index', 'ALTER TABLE agent_tasks ADD COLUMN action_index INTEGER NOT NULL DEFAULT 0'],
    ['queue_source_text', "ALTER TABLE agent_tasks ADD COLUMN queue_source_text TEXT NOT NULL DEFAULT ''"],
    ['selected_objects_json', "ALTER TABLE agent_tasks ADD COLUMN selected_objects_json TEXT NOT NULL DEFAULT '[]'"],
    ['source_versions_json', "ALTER TABLE agent_tasks ADD COLUMN source_versions_json TEXT NOT NULL DEFAULT '{}'"],
    ['pending_items_json', "ALTER TABLE agent_tasks ADD COLUMN pending_items_json TEXT NOT NULL DEFAULT '[]'"],
    ['evidence_json', "ALTER TABLE agent_tasks ADD COLUMN evidence_json TEXT NOT NULL DEFAULT '[]'"],
    ['next_step', "ALTER TABLE agent_tasks ADD COLUMN next_step TEXT NOT NULL DEFAULT ''"],
    ['artifacts_json', "ALTER TABLE agent_tasks ADD COLUMN artifacts_json TEXT NOT NULL DEFAULT '[]'"],
    ['suspended_status', "ALTER TABLE agent_tasks ADD COLUMN suspended_status TEXT NOT NULL DEFAULT ''"],
    ['last_run_id', 'ALTER TABLE agent_tasks ADD COLUMN last_run_id TEXT'],
    ['last_error_code', 'ALTER TABLE agent_tasks ADD COLUMN last_error_code TEXT'],
    ['state_version', 'ALTER TABLE agent_tasks ADD COLUMN state_version INTEGER NOT NULL DEFAULT 1'],
  ];
  for (const [name, sql] of taskMigrations) {
    if (!taskColumns.has(name)) db.exec(sql);
  }
  const turnColumns = new Set(
    db.prepare('PRAGMA table_info(agent_turns)').all().map((column) => String(column.name)),
  );
  if (!turnColumns.has('engine')) {
    db.exec("ALTER TABLE agent_turns ADD COLUMN engine TEXT NOT NULL DEFAULT ''");
  }
  ensured = true;
  return db;
}
export function claimTurn({ requestKey, scopeKey, actorUserId, inputHash, traceId, codeHash }) {
  const db = ensureAgentSchema(); const ts = nowSql();
  const old = db.prepare('SELECT * FROM agent_turns WHERE request_key=?').get(String(requestKey));
  if (old) {
    if (String(old.scope_key) !== String(scopeKey) || String(old.actor_user_id) !== String(actorUserId) || String(old.input_hash) !== String(inputHash)) {
      return { kind: 'conflict', row: old };
    }
    if (old.status === 'PROCESSING') {
      if (!processingLeaseExpired(old)) return { kind: 'processing', row: old };
      db.prepare("UPDATE agent_turns SET status='PROCESSING',trace_id=?,code_hash=?,response_json=NULL,error_code='LEASE_EXPIRED_RETRY',updated_at=? WHERE request_key=?")
        .run(String(traceId), String(codeHash), ts, String(requestKey));
      return { kind: 'retry', row: old };
    }
    if (old.status === 'RETRYABLE_ERROR') {
      db.prepare("UPDATE agent_turns SET status='PROCESSING',trace_id=?,code_hash=?,response_json=NULL,error_code=NULL,updated_at=? WHERE request_key=?").run(String(traceId), String(codeHash), ts, String(requestKey));
      return { kind: 'retry', row: old };
    }
    return { kind: 'replay', row: old, response: old.response_json ? JSON.parse(old.response_json) : null };
  }
  db.prepare('INSERT INTO agent_turns(request_key,scope_key,actor_user_id,input_hash,status,trace_id,code_hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(String(requestKey), String(scopeKey), String(actorUserId), String(inputHash), 'PROCESSING', String(traceId), String(codeHash), ts, ts);
  return { kind: 'claimed' };
}
export function finishTurn(requestKey, response, status = 'COMPLETED') {
  ensureAgentSchema();
  getDb().prepare('UPDATE agent_turns SET status=?,response_json=?,updated_at=? WHERE request_key=?')
    .run(status, JSON.stringify(response || null), nowSql(), String(requestKey));
}
export function getTurn(requestKey) { ensureAgentSchema(); return getDb().prepare('SELECT * FROM agent_turns WHERE request_key=?').get(String(requestKey)); }
export function pinTurnEngine(requestKey, engine) {
  const value = String(engine || '').trim();
  if (!['dsh', 'existing'].includes(value)) {
    throw new TypeError('engine must be dsh or existing');
  }
  ensureAgentSchema();
  getDb().prepare(`
    UPDATE agent_turns
    SET engine=?
    WHERE request_key=? AND (engine IS NULL OR engine='')
  `).run(value, String(requestKey));
  return getTurn(requestKey);
}
export function getLatestAgentTurnForScope(scopeKey, actorUserId) {
  return ensureAgentSchema().prepare(`
    SELECT request_key,status,trace_id,code_hash,created_at,updated_at
    FROM agent_turns
    WHERE scope_key=? AND actor_user_id=?
    ORDER BY created_at DESC, rowid DESC
    LIMIT 1
  `).get(String(scopeKey), String(actorUserId));
}
function taskFromRow(row) {
  if (!row) return null;
  return {
    ...row,
    title: String(row.title || ''),
    goal: String(row.goal || ''),
    slots: parseStoredJson(row.slots_json, {}),
    fieldSources: parseStoredJson(row.field_sources_json, {}),
    actionQueue: parseStoredJson(row.action_queue_json, []),
    actionIndex: Number(row.action_index || 0),
    queueSourceText: String(row.queue_source_text || ''),
    selectedObjects: parseStoredJson(row.selected_objects_json, []),
    sourceVersions: parseStoredJson(row.source_versions_json, {}),
    pendingItems: parseStoredJson(row.pending_items_json, []),
    evidence: parseStoredJson(row.evidence_json, []),
    nextStep: String(row.next_step || ''),
    artifacts: parseStoredJson(row.artifacts_json, []),
    suspendedStatus: String(row.suspended_status || '') || null,
    lastRunId: String(row.last_run_id || '') || null,
    lastErrorCode: String(row.last_error_code || '') || null,
    stateVersion: Number(row.state_version || 1),
  };
}

/** Versioned, bounded task state safe to send to a model or another channel. */
export function taskHandoff(task) {
  if (!task || typeof task !== 'object') return null;
  const slots = task.slots && typeof task.slots === 'object'
    ? Object.fromEntries(Object.entries(task.slots).slice(0, 40).map(([key, value]) => [
      clipped(key, 120),
      boundedValue(value, 1000),
    ]))
    : {};
  return {
    schemaVersion: 1,
    id: clipped(task.id, 200),
    kind: clipped(task.kind, 120),
    status: clipped(task.status, 80),
    suspendedStatus: clipped(task.suspendedStatus, 80) || null,
    revision: Number(task.revision || 0),
    stateVersion: Number(task.stateVersion || 1),
    title: clipped(task.title, 300),
    goal: clipped(task.goal, 1000),
    slots,
    selectedObjects: clippedArray(task.selectedObjects, 20, 1000),
    sourceVersions: task.sourceVersions && typeof task.sourceVersions === 'object'
      ? task.sourceVersions
      : {},
    pendingItems: clippedArray(task.pendingItems, 20, 1000),
    evidence: clippedArray(task.evidence, 20, 1600),
    nextStep: clipped(task.nextStep, 1000),
    artifacts: clippedArray(task.artifacts, 20, 1000),
    lastRunId: clipped(task.lastRunId, 200) || null,
    lastErrorCode: clipped(task.lastErrorCode, 120) || null,
  };
}

export function createAgentTask({
  id,
  scopeKey,
  actorUserId,
  kind,
  title = '',
  goal = '',
  capabilityId = '',
  status = 'collecting',
  revision = 1,
  slots = {},
  fieldSources = {},
  actionQueue = [],
  actionIndex = 0,
  queueSourceText = '',
  selectedObjects = [],
  sourceVersions = {},
  pendingItems = [],
  evidence = [],
  nextStep = '',
  artifacts = [],
  suspendedStatus = null,
  lastRunId = null,
  lastErrorCode = null,
  stateVersion = 1,
}) {
  const db = ensureAgentSchema(); const ts = nowSql();
  db.prepare(`INSERT INTO agent_tasks(
    id,scope_key,actor_user_id,kind,capability_id,status,revision,title,goal,
    slots_json,field_sources_json,action_queue_json,action_index,queue_source_text,
    selected_objects_json,source_versions_json,pending_items_json,evidence_json,
    next_step,artifacts_json,suspended_status,last_run_id,last_error_code,
    state_version,created_at,updated_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(
      String(id),
      String(scopeKey),
      String(actorUserId),
      String(kind),
      String(capabilityId || ''),
      String(status),
      Number(revision),
      String(title || ''),
      String(goal || ''),
      JSON.stringify(slots || {}),
      JSON.stringify(fieldSources || {}),
      JSON.stringify(Array.isArray(actionQueue) ? actionQueue : []),
      Math.max(0, Number(actionIndex || 0)),
      String(queueSourceText || ''),
      JSON.stringify(Array.isArray(selectedObjects) ? selectedObjects : []),
      JSON.stringify(sourceVersions && typeof sourceVersions === 'object' ? sourceVersions : {}),
      JSON.stringify(Array.isArray(pendingItems) ? pendingItems : []),
      JSON.stringify(Array.isArray(evidence) ? evidence : []),
      String(nextStep || ''),
      JSON.stringify(Array.isArray(artifacts) ? artifacts : []),
      String(suspendedStatus || ''),
      lastRunId ? String(lastRunId) : null,
      lastErrorCode ? String(lastErrorCode).slice(0, 120) : null,
      Math.max(1, Number(stateVersion) || 1),
      ts,
      ts,
    );
  return getAgentTask(id);
}
export function getAgentTask(id) {
  const row = ensureAgentSchema().prepare('SELECT * FROM agent_tasks WHERE id=?').get(String(id));
  return taskFromRow(row);
}
export function updateAgentTask(task) {
  ensureAgentSchema();
  const r = getDb().prepare(`UPDATE agent_tasks SET
    capability_id=?,status=?,revision=?,title=?,goal=?,slots_json=?,
    field_sources_json=?,action_queue_json=?,action_index=?,queue_source_text=?,
    selected_objects_json=?,source_versions_json=?,pending_items_json=?,
    evidence_json=?,next_step=?,artifacts_json=?,result_json=?,updated_at=?
      ,suspended_status=?,last_run_id=?,last_error_code=?,state_version=?
    WHERE id=? AND revision=?`)
    .run(
      String(task.capabilityId || task.capability_id || ''),
      String(task.status),
      Number(task.revision),
      String(task.title || ''),
      String(task.goal || ''),
      JSON.stringify(task.slots || {}),
      JSON.stringify(task.fieldSources || {}),
      JSON.stringify(Array.isArray(task.actionQueue) ? task.actionQueue : []),
      Math.max(0, Number(task.actionIndex || 0)),
      String(task.queueSourceText || ''),
      JSON.stringify(Array.isArray(task.selectedObjects) ? task.selectedObjects : []),
      JSON.stringify(task.sourceVersions && typeof task.sourceVersions === 'object' ? task.sourceVersions : {}),
      JSON.stringify(Array.isArray(task.pendingItems) ? task.pendingItems : []),
      JSON.stringify(Array.isArray(task.evidence) ? task.evidence : []),
      String(task.nextStep || ''),
      JSON.stringify(Array.isArray(task.artifacts) ? task.artifacts : []),
      task.result ? JSON.stringify(task.result) : null,
      nowSql(),
      String(task.suspendedStatus || ''),
      task.lastRunId ? String(task.lastRunId) : null,
      task.lastErrorCode ? String(task.lastErrorCode).slice(0, 120) : null,
      Math.max(1, Number(task.stateVersion) || 1),
      String(task.id),
      Number(task.revision) - 1,
    );
  if (Number(r.changes) === 0) throw Object.assign(new Error('STALE_TASK_VERSION'), { code: 'STALE_TASK_VERSION' });
  return getAgentTask(task.id);
}
export function activeTaskFor(scopeKey, actorUserId) {
  const row = ensureAgentSchema().prepare("SELECT * FROM agent_tasks WHERE scope_key=? AND actor_user_id=? AND status NOT IN ('succeeded','cancelled','failed','suspended') ORDER BY updated_at DESC, rowid DESC LIMIT 1").get(String(scopeKey), String(actorUserId));
  return taskFromRow(row);
}
export function suspendedTasksFor(scopeKey, actorUserId) {
  return ensureAgentSchema().prepare("SELECT id FROM agent_tasks WHERE scope_key=? AND actor_user_id=? AND status='suspended' ORDER BY updated_at DESC, rowid DESC LIMIT 3")
    .all(String(scopeKey), String(actorUserId)).map(row => getAgentTask(row.id));
}

/**
 * 返回当前员工在同一会话内可恢复的未完成任务。调用方只收到本人任务；
 * 两个以上任务时必须先让用户选择，禁止静默挑最示例条。
 */
export function resumableTasksFor(scopeKey, actorUserId, limit = 5) {
  const cap = Math.min(10, Math.max(1, Number(limit) || 5));
  return ensureAgentSchema().prepare(`
    SELECT *
    FROM agent_tasks
    WHERE scope_key=? AND actor_user_id=?
      AND status NOT IN ('succeeded','cancelled','failed')
    ORDER BY updated_at DESC,rowid DESC
    LIMIT ?
  `).all(String(scopeKey), String(actorUserId), cap).map(taskFromRow);
}

export function resumableTaskById(scopeKey, actorUserId, taskId) {
  const row = ensureAgentSchema().prepare(`
    SELECT *
    FROM agent_tasks
    WHERE id=? AND scope_key=? AND actor_user_id=?
      AND status NOT IN ('succeeded','cancelled','failed')
  `).get(String(taskId), String(scopeKey), String(actorUserId));
  return taskFromRow(row);
}
export function appendAgentMessage({ scopeKey, actorUserId, role, content }) {
  const db = ensureAgentSchema();
  const createdAt = nowSql();
  db.prepare('INSERT INTO agent_messages(scope_key,actor_user_id,role,content,created_at) VALUES(?,?,?,?,?)')
    .run(String(scopeKey), String(actorUserId), String(role), String(content || ''), createdAt);
  if (['user', 'assistant'].includes(String(role)) && String(content || '').trim()) {
    const notePrefix = role === 'user' ? '用户：' : '助手：';
    db.prepare('INSERT INTO agent_context_notes(scope_key,actor_user_id,content,created_at) VALUES(?,?,?,?)')
      .run(String(scopeKey), String(actorUserId), notePrefix + String(content).slice(0, 1200), createdAt);
  }
}
export function recentAgentMessages(scopeKey, actorUserId, limit = 12) {
  return ensureAgentSchema().prepare('SELECT role,content FROM agent_messages WHERE scope_key=? AND actor_user_id=? ORDER BY id DESC LIMIT ?').all(String(scopeKey), String(actorUserId), Number(limit)).reverse();
}
export function recentAgentContextNotes(scopeKey, actorUserId, limit = 20) {
  return ensureAgentSchema().prepare(
    'SELECT content,created_at FROM agent_context_notes WHERE scope_key=? AND actor_user_id=? ORDER BY id DESC LIMIT ?',
  ).all(String(scopeKey), String(actorUserId), Number(limit)).reverse();
}
export function __resetAgentForTest() {
  const db = ensureAgentSchema();
  db.exec(`
    DELETE FROM agent_turns;
    DELETE FROM agent_tasks;
    DELETE FROM agent_sessions;
    DELETE FROM agent_messages;
    DELETE FROM agent_context_notes;
  `);
}
