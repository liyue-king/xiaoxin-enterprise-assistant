/**
 * Persistent DSH run state.
 *
 * Bot and API requests share this store. A request key can create at most one
 * run. Workers claim runs with a monotonic lease epoch so an expired worker
 * cannot append events or finish a run after another worker has taken over.
 */
import { randomUUID } from 'node:crypto';
import { getDb, nowSql } from '../conv/db.js';
import { ensureAgentSchema } from './store.js';

let ensured = false;

export const DSH_RUN_STATUS = Object.freeze({
  QUEUED: 'QUEUED',
  PROCESSING: 'PROCESSING',
  AWAITING_INPUT: 'AWAITING_INPUT',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  UNKNOWN: 'UNKNOWN',
  CANCELLED: 'CANCELLED',
});

export const DSH_TERMINAL_STATUSES = Object.freeze([
  DSH_RUN_STATUS.AWAITING_INPUT,
  DSH_RUN_STATUS.COMPLETED,
  DSH_RUN_STATUS.FAILED,
  DSH_RUN_STATUS.UNKNOWN,
  DSH_RUN_STATUS.CANCELLED,
]);

function runError(code, message, details = null) {
  return Object.assign(new Error(message || code), {
    code,
    ...(details ? { details } : {}),
  });
}

function required(value, field) {
  const text = String(value || '').trim();
  if (!text) throw runError('INVALID_ARGUMENT', `${field} is required`, { field });
  return text;
}

function leaseUntil(nowMs, leaseMs) {
  const duration = Number(leaseMs);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw runError('INVALID_ARGUMENT', 'leaseMs must be a positive number', { field: 'leaseMs' });
  }
  return new Date(nowMs + duration).toISOString();
}

function activeLease(row, nowMs = Date.now()) {
  if (!row?.lease_owner || !row?.lease_until) return false;
  const until = Date.parse(String(row.lease_until));
  return Number.isFinite(until) && until > nowMs;
}

function withImmediateTransaction(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Preserve the original failure.
    }
    throw error;
  }
}

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

function runFromRow(row) {
  if (!row) return null;
  return {
    ...row,
    leaseEpoch: Number(row.lease_epoch || 0),
    usageSource: row.usage_source || null,
    metadata: parseJson(row.metadata_json, {}),
    result: parseJson(row.result_json, null),
    usage: parseJson(row.usage_json, null),
  };
}

function eventFromRow(row) {
  if (!row) return null;
  return {
    ...row,
    seq: Number(row.seq),
    payload: parseJson(row.payload_json, {}),
  };
}

function addMissingAgentRunUsageColumns(db) {
  const additions = [
    ['provider', 'TEXT'],
    ['model', 'TEXT'],
    ['usage_source', 'TEXT'],
    ['input_tokens', 'INTEGER'],
    ['output_tokens', 'INTEGER'],
    ['cache_read_tokens', 'INTEGER'],
    ['cache_write_tokens', 'INTEGER'],
    ['reasoning_tokens', 'INTEGER'],
    ['total_tokens', 'INTEGER'],
    ['usage_json', 'TEXT'],
  ];
  withImmediateTransaction(db, () => {
    const columns = new Set(
      db.prepare('PRAGMA table_info(agent_runs)').all()
        .map((column) => String(column?.name || '')),
    );
    for (const [name, type] of additions) {
      if (!columns.has(name)) {
        db.exec(`ALTER TABLE agent_runs ADD COLUMN ${name} ${type}`);
      }
    }
  });
}

function safeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function safeLabel(value, maxLength = 160) {
  const text = String(value || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .trim();
  if (!text) return null;
  return text.slice(0, maxLength);
}

function normalizeUsageAudit(usage) {
  const input = usage && typeof usage === 'object' ? usage : {};
  const source = input.source === 'SDK' ? 'SDK' : 'UNAVAILABLE';
  const inputTokens = safeCount(input.inputTokens);
  const outputTokens = safeCount(input.outputTokens);
  const totalTokens = safeCount(input.totalTokens);
  const validSdkUsage = source === 'SDK'
    && inputTokens != null
    && outputTokens != null
    && totalTokens != null;
  const effectiveSource = validSdkUsage ? 'SDK' : 'UNAVAILABLE';
  const countOrNull = (value) => (validSdkUsage ? safeCount(value) : null);
  const provider = safeLabel(input.provider);
  const model = safeLabel(input.model);
  const routes = Array.isArray(input.routes)
    ? input.routes
      .map((route) => ({
        provider: safeLabel(route?.provider),
        model: safeLabel(route?.model),
      }))
      .filter((route) => route.provider && route.model)
      .slice(0, 20)
    : [];
  const reason = source === 'SDK' && !validSdkUsage
    ? 'INVALID_USAGE_PAYLOAD'
    : safeLabel(input.reason, 120);
  const payload = {
    source: effectiveSource,
    provider,
    model,
    inputTokens: countOrNull(inputTokens),
    outputTokens: countOrNull(outputTokens),
    cacheReadTokens: countOrNull(input.cacheReadTokens),
    cacheWriteTokens: countOrNull(input.cacheWriteTokens),
    reasoningTokens: countOrNull(input.reasoningTokens),
    totalTokens: countOrNull(totalTokens),
    ...(routes.length ? { routes } : {}),
    ...(!validSdkUsage && reason ? { reason } : {}),
  };
  return {
    provider,
    model,
    source: effectiveSource,
    inputTokens: payload.inputTokens,
    outputTokens: payload.outputTokens,
    cacheReadTokens: payload.cacheReadTokens,
    cacheWriteTokens: payload.cacheWriteTokens,
    reasoningTokens: payload.reasoningTokens,
    totalTokens: payload.totalTokens,
    json: JSON.stringify(payload),
  };
}

export function ensureDshRunSchema() {
  if (ensured) return getDb();
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_runs (
      id TEXT PRIMARY KEY,
      tenant TEXT NOT NULL DEFAULT 'demo',
      request_key TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      actor_user_id TEXT NOT NULL,
      input_hash TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT '',
      task_id TEXT,
      engine TEXT NOT NULL DEFAULT 'dsh',
      engine_version TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      lease_owner TEXT,
      lease_until TEXT,
      lease_epoch INTEGER NOT NULL DEFAULT 0,
      dsh_session_id TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      result_json TEXT,
      error_code TEXT,
      provider TEXT,
      model TEXT,
      usage_source TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_write_tokens INTEGER,
      reasoning_tokens INTEGER,
      total_tokens INTEGER,
      usage_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_runs_request
      ON agent_runs(tenant, request_key);
    CREATE INDEX IF NOT EXISTS idx_agent_runs_status_lease
      ON agent_runs(status, lease_until);
    CREATE INDEX IF NOT EXISTS idx_agent_runs_scope
      ON agent_runs(tenant, scope_key, actor_user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS agent_run_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      UNIQUE(run_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_run_events_run
      ON agent_run_events(run_id, seq);
  `);
  addMissingAgentRunUsageColumns(db);
  ensured = true;
  return db;
}

export function getDshRun(runId) {
  const row = ensureDshRunSchema()
    .prepare('SELECT * FROM agent_runs WHERE id=?')
    .get(required(runId, 'runId'));
  return runFromRow(row);
}

export function getDshRunByRequestKey({ tenant = 'demo', requestKey }) {
  const row = ensureDshRunSchema()
    .prepare('SELECT * FROM agent_runs WHERE tenant=? AND request_key=?')
    .get(String(tenant || 'demo'), required(requestKey, 'requestKey'));
  return runFromRow(row);
}

export function getLatestDshSession({
  tenant = 'demo',
  scopeKey,
  actorUserId,
}) {
  return getLatestDshSessionRecord({
    tenant,
    scopeKey,
    actorUserId,
  })?.dsh_session_id || null;
}

export function getLatestDshSessionRecord({
  tenant = 'demo',
  scopeKey,
  actorUserId,
}) {
  const row = ensureDshRunSchema().prepare(`
    SELECT dsh_session_id, updated_at
    FROM agent_runs
    WHERE tenant=? AND scope_key=? AND actor_user_id=?
      AND dsh_session_id IS NOT NULL AND dsh_session_id<>''
    ORDER BY updated_at DESC, rowid DESC
    LIMIT 1
  `).get(
    String(tenant || 'demo'),
    required(scopeKey, 'scopeKey'),
    required(actorUserId, 'actorUserId'),
  );
  return row?.dsh_session_id
    ? {
      dsh_session_id: String(row.dsh_session_id),
      updated_at: String(row.updated_at || ''),
    }
    : null;
}

export function listClaimableDshRuns({ limit = 1 } = {}) {
  const now = new Date().toISOString();
  const rows = ensureDshRunSchema().prepare(`
    SELECT candidate.*
    FROM agent_runs candidate
    WHERE (
        candidate.status='QUEUED'
        OR (
          candidate.status='PROCESSING'
          AND (candidate.lease_until IS NULL OR candidate.lease_until<=?)
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM agent_runs busy
        WHERE busy.tenant=candidate.tenant
          AND busy.scope_key=candidate.scope_key
          AND busy.actor_user_id=candidate.actor_user_id
          AND busy.id<>candidate.id
          AND busy.status='PROCESSING'
          AND busy.lease_until IS NOT NULL
          AND busy.lease_until>?
      )
    ORDER BY candidate.created_at ASC, candidate.rowid ASC
    LIMIT ?
  `).all(
    now,
    now,
    Math.min(20, Math.max(1, Number(limit) || 1)),
  );
  return rows.map(runFromRow);
}

export function getActiveDshRun({
  tenant = 'demo',
  scopeKey,
  actorUserId,
}) {
  const row = ensureDshRunSchema().prepare(`
    SELECT *
    FROM agent_runs
    WHERE tenant=? AND scope_key=? AND actor_user_id=?
      AND status IN ('QUEUED','PROCESSING')
    ORDER BY created_at DESC, rowid DESC
    LIMIT 1
  `).get(
    String(tenant || 'demo'),
    required(scopeKey, 'scopeKey'),
    required(actorUserId, 'actorUserId'),
  );
  return runFromRow(row);
}

/**
 * Recover only the DSH run attached to the newest agent turn in this exact
 * actor/scope. If the latest turn did not use DSH, no older run is returned.
 */
export function getLatestDshRun({
  tenant = 'demo',
  scopeKey,
  actorUserId,
}) {
  ensureAgentSchema();
  const row = ensureDshRunSchema().prepare(`
    WITH latest_turn AS (
      SELECT request_key
      FROM agent_turns
      WHERE scope_key=? AND actor_user_id=?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    )
    SELECT run.*
    FROM latest_turn
    JOIN agent_runs run
      ON run.tenant=? AND run.request_key=latest_turn.request_key || ':dsh'
    WHERE run.scope_key=? AND run.actor_user_id=?
    LIMIT 1
  `).get(
    required(scopeKey, 'scopeKey'),
    required(actorUserId, 'actorUserId'),
    String(tenant || 'demo'),
    String(scopeKey),
    String(actorUserId),
  );
  return runFromRow(row);
}

/**
 * Create one run for a trusted request key. Reusing the same key with the
 * same actor, scope and input replays the existing row; changed content is a
 * conflict instead of silently starting another run.
 */
export function submitDshRun({
  id = `run-${randomUUID()}`,
  tenant = 'demo',
  requestKey,
  scopeKey,
  actorUserId,
  inputHash,
  channel = '',
  taskId = null,
  engineVersion = '',
  metadata = {},
  terminalResult = null,
  terminalErrorCode = null,
}) {
  const db = ensureDshRunSchema();
  const normalized = {
    id: required(id, 'id'),
    tenant: String(tenant || 'demo').trim() || 'demo',
    requestKey: required(requestKey, 'requestKey'),
    scopeKey: required(scopeKey, 'scopeKey'),
    actorUserId: required(actorUserId, 'actorUserId'),
    inputHash: required(inputHash, 'inputHash'),
    channel: String(channel || '').trim(),
    taskId: taskId ? String(taskId) : null,
    engineVersion: String(engineVersion || '').trim(),
    metadata: metadata && typeof metadata === 'object' ? metadata : {},
  };

  return withImmediateTransaction(db, () => {
    const existing = runFromRow(
      db.prepare('SELECT * FROM agent_runs WHERE tenant=? AND request_key=?')
        .get(normalized.tenant, normalized.requestKey),
    );
    if (existing) {
      if (
        existing.scope_key !== normalized.scopeKey
        || existing.actor_user_id !== normalized.actorUserId
        || existing.input_hash !== normalized.inputHash
      ) {
        return { kind: 'conflict', run: existing };
      }
      return { kind: 'replay', run: existing };
    }

    const ts = nowSql();
    const initialStatus = terminalResult == null
      ? DSH_RUN_STATUS.QUEUED
      : DSH_RUN_STATUS.COMPLETED;
    db.prepare(`
      INSERT INTO agent_runs(
        id,tenant,request_key,scope_key,actor_user_id,input_hash,channel,task_id,
        engine,engine_version,status,metadata_json,result_json,error_code,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,'dsh',?,?,?,?,?,?,?)
    `).run(
      normalized.id,
      normalized.tenant,
      normalized.requestKey,
      normalized.scopeKey,
      normalized.actorUserId,
      normalized.inputHash,
      normalized.channel,
      normalized.taskId,
      normalized.engineVersion,
      initialStatus,
      JSON.stringify(normalized.metadata),
      terminalResult == null ? null : JSON.stringify(terminalResult),
      terminalErrorCode ? String(terminalErrorCode).slice(0, 120) : null,
      ts,
      ts,
    );
    return { kind: 'created', run: getDshRun(normalized.id) };
  });
}

/**
 * Claim a queued run or an expired processing run. Every successful takeover
 * increments lease_epoch, permanently fencing the previous worker.
 */
export function claimDshRun({ runId, leaseOwner, leaseMs = 2 * 60 * 1000 }) {
  const db = ensureDshRunSchema();
  const normalizedRunId = required(runId, 'runId');
  const owner = required(leaseOwner, 'leaseOwner');
  const nowMs = Date.now();
  const until = leaseUntil(nowMs, leaseMs);

  return withImmediateTransaction(db, () => {
    const current = runFromRow(
      db.prepare('SELECT * FROM agent_runs WHERE id=?').get(normalizedRunId),
    );
    if (!current) throw runError('RUN_NOT_FOUND', 'DSH run not found', { runId: normalizedRunId });
    if (DSH_TERMINAL_STATUSES.includes(current.status)) {
      return { kind: 'replay', run: current };
    }
    if (activeLease(current, nowMs)) {
      return { kind: 'processing', run: current };
    }
    if (![DSH_RUN_STATUS.QUEUED, DSH_RUN_STATUS.PROCESSING].includes(current.status)) {
      return { kind: 'not_claimable', run: current };
    }
    const now = new Date(nowMs).toISOString();
    const busy = db.prepare(`
      SELECT id
      FROM agent_runs
      WHERE tenant=? AND scope_key=? AND actor_user_id=?
        AND id<>? AND status='PROCESSING'
        AND lease_until IS NOT NULL AND lease_until>?
      LIMIT 1
    `).get(
      current.tenant,
      current.scope_key,
      current.actor_user_id,
      current.id,
      now,
    );
    if (busy) return { kind: 'scope_busy', run: current };

    const nextEpoch = current.leaseEpoch + 1;
    db.prepare(`
      UPDATE agent_runs
      SET status=?,lease_owner=?,lease_until=?,lease_epoch=?,updated_at=?
      WHERE id=? AND lease_epoch=?
    `).run(
      DSH_RUN_STATUS.PROCESSING,
      owner,
      until,
      nextEpoch,
      nowSql(),
      normalizedRunId,
      current.leaseEpoch,
    );
    return {
      kind: current.status === DSH_RUN_STATUS.PROCESSING ? 'reclaimed' : 'claimed',
      run: getDshRun(normalizedRunId),
    };
  });
}

export function renewDshRunLease({
  runId,
  leaseOwner,
  leaseEpoch,
  leaseMs = 2 * 60 * 1000,
}) {
  const db = ensureDshRunSchema();
  const owner = required(leaseOwner, 'leaseOwner');
  const epoch = Number(leaseEpoch);
  if (!Number.isInteger(epoch) || epoch < 1) {
    throw runError('INVALID_ARGUMENT', 'leaseEpoch must be a positive integer', { field: 'leaseEpoch' });
  }
  const current = getDshRun(runId);
  if (!current) throw runError('RUN_NOT_FOUND', 'DSH run not found');
  if (current.status !== DSH_RUN_STATUS.PROCESSING) {
    throw runError('RUN_NOT_PROCESSING', 'DSH run is not processing');
  }
  if (current.lease_owner !== owner || current.leaseEpoch !== epoch) {
    throw runError('LEASE_LOST', 'DSH run lease is no longer owned by this worker');
  }

  const nowMs = Date.now();
  const r = db.prepare(`
    UPDATE agent_runs
    SET lease_until=?,updated_at=?
    WHERE id=? AND status=? AND lease_owner=? AND lease_epoch=?
      AND lease_until IS NOT NULL AND lease_until>?
  `).run(
    leaseUntil(nowMs, leaseMs),
    nowSql(),
    String(runId),
    DSH_RUN_STATUS.PROCESSING,
    owner,
    epoch,
    new Date(nowMs).toISOString(),
  );
  if (Number(r.changes) === 0) {
    throw runError('LEASE_LOST', 'DSH run lease expired or was taken over');
  }
  return getDshRun(runId);
}

export function appendDshRunEvent({
  runId,
  leaseOwner,
  leaseEpoch,
  eventType,
  payload = {},
}) {
  const db = ensureDshRunSchema();
  const owner = required(leaseOwner, 'leaseOwner');
  const epoch = Number(leaseEpoch);
  const type = required(eventType, 'eventType').slice(0, 80);
  if (!Number.isInteger(epoch) || epoch < 1) {
    throw runError('INVALID_ARGUMENT', 'leaseEpoch must be a positive integer', { field: 'leaseEpoch' });
  }

  return withImmediateTransaction(db, () => {
    const current = runFromRow(
      db.prepare('SELECT * FROM agent_runs WHERE id=?').get(required(runId, 'runId')),
    );
    if (!current) throw runError('RUN_NOT_FOUND', 'DSH run not found');
    if (current.status !== DSH_RUN_STATUS.PROCESSING) {
      throw runError('RUN_NOT_PROCESSING', 'DSH run is not processing');
    }
    if (current.lease_owner !== owner || current.leaseEpoch !== epoch || !activeLease(current)) {
      throw runError('LEASE_LOST', 'DSH run lease is no longer owned by this worker');
    }
    const nextSeq = Number(
      db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM agent_run_events WHERE run_id=?')
        .get(current.id)?.seq || 1,
    );
    const ts = nowSql();
    db.prepare(`
      INSERT INTO agent_run_events(run_id,seq,event_type,payload_json,created_at)
      VALUES(?,?,?,?,?)
    `).run(
      current.id,
      nextSeq,
      type,
      JSON.stringify(payload && typeof payload === 'object' ? payload : { value: payload }),
      ts,
    );
    db.prepare('UPDATE agent_runs SET updated_at=? WHERE id=?').run(ts, current.id);
    return eventFromRow(
      db.prepare('SELECT * FROM agent_run_events WHERE run_id=? AND seq=?')
        .get(current.id, nextSeq),
    );
  });
}

export function listDshRunEvents(runId, { afterSeq = 0, limit = 200 } = {}) {
  const rows = ensureDshRunSchema().prepare(`
    SELECT * FROM agent_run_events
    WHERE run_id=? AND seq>?
    ORDER BY seq ASC LIMIT ?
  `).all(
    required(runId, 'runId'),
    Math.max(0, Number(afterSeq) || 0),
    Math.min(1000, Math.max(1, Number(limit) || 200)),
  );
  return rows.map(eventFromRow);
}

export function getLatestDshRunEvent(runId, eventType) {
  const type = required(eventType, 'eventType');
  const row = ensureDshRunSchema().prepare(`
    SELECT * FROM agent_run_events
    WHERE run_id=? AND event_type=?
    ORDER BY seq DESC
    LIMIT 1
  `).get(
    required(runId, 'runId'),
    type,
  );
  return eventFromRow(row);
}

function safeTerminalWriteOutcome(payload) {
  const writeOutcome = payload?.writeOutcome;
  if (!writeOutcome || typeof writeOutcome !== 'object') return null;
  const operations = Array.isArray(writeOutcome.operations)
    ? writeOutcome.operations
      .map((operation) => ({
        type: safeLabel(operation?.type, 80),
        status: safeLabel(operation?.status, 80),
        errorCode: safeLabel(operation?.errorCode, 120),
      }))
      .filter((operation) => operation.type || operation.status || operation.errorCode)
      .slice(0, 24)
    : [];
  return {
    code: safeLabel(writeOutcome.code, 120) || 'WRITE_OUTCOME_UNKNOWN',
    partialSuccess: writeOutcome.partialSuccess === true,
    operations,
  };
}

function terminalTurnState(status, result, errorCode, runId) {
  const payload = result && typeof result === 'object' ? result : {};
  if (status === DSH_RUN_STATUS.COMPLETED) {
    const artifactEvent = getLatestDshRunEvent(runId, 'artifact.created');
    const artifact = artifactEvent?.payload;
    const validArtifact = Boolean(
      artifact
      && (
        /^art-[A-Za-z0-9_-]+$/.test(String(artifact.artifactId || ''))
        && String(artifact.filename || '').trim()
      )
    );
    const response = {
      kind: validArtifact ? 'file' : 'text',
      title: String(payload.title || '小新'),
      summary: String(payload.summary || payload.finalResponse || '任务已完成。').slice(0, 12000),
      status: 'completed',
      runId,
    };
    if (validArtifact) {
      response.artifactIds = [String(artifact.artifactId)];
      response.objectRef = {
        type: 'artifact',
        id: String(artifact.artifactId),
      };
      response.actions = [{
        type: 'open_file',
        label: '下载文件',
        objectType: 'artifact',
        objectId: String(artifact.artifactId),
      }];
    }
    return {
      turnStatus: 'COMPLETED',
      response,
    };
  }
  if (status === DSH_RUN_STATUS.AWAITING_INPUT) {
    return {
      turnStatus: 'AWAITING_INPUT',
      response: {
        kind: 'clarification',
        title: String(payload.title || '需要补充信息'),
        summary: String(payload.summary || '请补充必要信息。').slice(0, 12000),
        status: 'awaiting_input',
        runId,
      },
    };
  }
  if (status === DSH_RUN_STATUS.CANCELLED) {
    return {
      turnStatus: 'CANCELLED',
      response: {
        kind: 'answer',
        title: '已取消',
        summary: '本次任务已取消。取消不会回滚已经发出的写入，请按草稿和业务记录核对。',
        status: 'cancelled',
        runId,
      },
    };
  }
  if (status === DSH_RUN_STATUS.UNKNOWN) {
    const writeOutcome = safeTerminalWriteOutcome(payload);
    return {
      turnStatus: 'RETRYABLE_ERROR',
      response: {
        kind: 'error',
        title: '执行结果待核查',
        summary: writeOutcome
          ? '写工具结果未知或仅部分成功，可能已写入业务数据，请按草稿和业务记录核对。'
          : '模型运行中断，结果待核对，可能已写入业务数据，请按执行回执或相关业务对象核对。',
        status: 'unknown',
        runId,
        ...(writeOutcome || {}),
      },
    };
  }
  return {
    turnStatus: 'RETRYABLE_ERROR',
    response: {
      kind: 'error',
      title: '暂未处理',
      summary: errorCode === 'MODEL_TIMEOUT'
        ? '模型响应超时，请稍后重试。'
        : '模型服务暂时不可用，请稍后重试。',
      status: 'retryable_error',
      runId,
    },
  };
}

function syncLinkedAgentTurn({
  db,
  runId,
  requestKey,
  status,
  result,
  errorCode,
}) {
  const hasTurns = db.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='agent_turns'",
  ).get();
  if (!hasTurns || !String(requestKey || '').endsWith(':dsh')) return;
  const linkedRequestKey = String(requestKey).slice(0, -4);
  const linked = terminalTurnState(status, result, errorCode, runId);
  db.prepare(`
    UPDATE agent_turns
       SET status=?,response_json=?,updated_at=?
     WHERE request_key=?
  `).run(
    linked.turnStatus,
    JSON.stringify(linked.response),
    nowSql(),
    linkedRequestKey,
  );
}

function syncLinkedAgentTask({
  db,
  runId,
  runRow,
  status,
  result,
  errorCode,
}) {
  const hasTasks = db.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='agent_tasks'",
  ).get();
  if (!hasTasks || !runRow?.task_id) return;
  const metadata = parseJson(runRow.metadata_json, {});
  // A read-only query made while a task is paused is context, not ownership.
  // Only an owner run may advance or terminate the business task.
  if (metadata?.taskOwnership !== 'owner') return;

  const payload = result && typeof result === 'object' ? result : {};
  const artifact = getLatestDshRunEvent(runId, 'artifact.created')?.payload;
  const artifacts = artifact?.artifactId
    ? [{
      id: String(artifact.artifactId).slice(0, 200),
      filename: String(artifact.filename || '').slice(0, 300),
    }]
    : [];
  const pendingItems = Array.isArray(payload.pendingItems)
    ? payload.pendingItems.map((item) => String(item).slice(0, 500)).slice(0, 20)
    : (
      status === DSH_RUN_STATUS.AWAITING_INPUT && payload.summary
        ? [String(payload.summary).slice(0, 500)]
        : []
    );
  const nextStep = String(payload.nextStep || '').slice(0, 1000);
  const statusMap = new Map([
    [DSH_RUN_STATUS.COMPLETED, 'succeeded'],
    [DSH_RUN_STATUS.CANCELLED, 'cancelled'],
  ]);
  const taskStatus = statusMap.get(status) || null;
  const resultJson = status === DSH_RUN_STATUS.COMPLETED
    ? JSON.stringify(payload)
    : null;
  const error = ['FAILED', 'UNKNOWN'].includes(status)
    ? String(errorCode || status).slice(0, 120)
    : null;
  const ts = nowSql();
  db.prepare(`
    UPDATE agent_tasks
    SET status=COALESCE(?,status),
        revision=revision+1,
        state_version=state_version+1,
        result_json=CASE WHEN ? IS NULL THEN result_json ELSE ? END,
        pending_items_json=CASE WHEN ?=0 THEN pending_items_json ELSE ? END,
        next_step=CASE WHEN ?='' THEN next_step ELSE ? END,
        artifacts_json=CASE WHEN ?=0 THEN artifacts_json ELSE ? END,
        last_run_id=?,
        last_error_code=?,
        updated_at=?
    WHERE id=? AND scope_key=? AND actor_user_id=?
  `).run(
    taskStatus,
    resultJson,
    resultJson,
    pendingItems.length,
    JSON.stringify(pendingItems),
    nextStep,
    nextStep,
    artifacts.length,
    JSON.stringify(artifacts),
    String(runId),
    error,
    ts,
    String(runRow.task_id),
    String(runRow.scope_key),
    String(runRow.actor_user_id),
  );
}

/**
 * Finish a run with a terminal outcome. AWAITING_INPUT ends this run and
 * starts a new run on the next user turn.
 */
export function finishDshRun({
  runId,
  leaseOwner,
  leaseEpoch,
  status,
  result = null,
  errorCode = null,
  dshSessionId = null,
  usage = null,
}) {
  const db = ensureDshRunSchema();
  const owner = required(leaseOwner, 'leaseOwner');
  const epoch = Number(leaseEpoch);
  const finalStatus = required(status, 'status');
  if (!DSH_TERMINAL_STATUSES.includes(finalStatus)) {
    throw runError('INVALID_STATUS', 'Unsupported terminal DSH run status', { status: finalStatus });
  }
  if (!Number.isInteger(epoch) || epoch < 1) {
    throw runError('INVALID_ARGUMENT', 'leaseEpoch must be a positive integer', { field: 'leaseEpoch' });
  }

  const audit = normalizeUsageAudit(usage);
  withImmediateTransaction(db, () => {
    const linkedRun = db.prepare(
      'SELECT * FROM agent_runs WHERE id=?',
    ).get(String(runId));
    const r = db.prepare(`
      UPDATE agent_runs
      SET status=?,result_json=?,error_code=?,dsh_session_id=COALESCE(?,dsh_session_id),
          provider=?,model=?,usage_source=?,input_tokens=?,output_tokens=?,
          cache_read_tokens=?,cache_write_tokens=?,reasoning_tokens=?,total_tokens=?,
          usage_json=?,
          lease_owner=NULL,lease_until=NULL,updated_at=?
      WHERE id=? AND status=? AND lease_owner=? AND lease_epoch=?
        AND lease_until IS NOT NULL AND lease_until>?
    `).run(
      finalStatus,
      result == null ? null : JSON.stringify(result),
      errorCode ? String(errorCode).slice(0, 120) : null,
      dshSessionId ? String(dshSessionId).slice(0, 200) : null,
      audit.provider,
      audit.model,
      audit.source,
      audit.inputTokens,
      audit.outputTokens,
      audit.cacheReadTokens,
      audit.cacheWriteTokens,
      audit.reasoningTokens,
      audit.totalTokens,
      audit.json,
      nowSql(),
      String(runId),
      DSH_RUN_STATUS.PROCESSING,
      owner,
      epoch,
      new Date().toISOString(),
    );
    if (Number(r.changes) === 0) {
      throw runError('LEASE_LOST', 'DSH run lease expired or was taken over');
    }
    syncLinkedAgentTurn({
      db,
      runId: String(runId),
      requestKey: linkedRun?.request_key,
      status: finalStatus,
      result,
      errorCode,
    });
    syncLinkedAgentTask({
      db,
      runId: String(runId),
      runRow: linkedRun,
      status: finalStatus,
      result,
      errorCode,
    });
  });
  return getDshRun(runId);
}

/**
 * User cancellation fences the active worker by incrementing lease_epoch and
 * clearing the lease. Only the original actor in the original scope may cancel.
 */
export function cancelDshRun({
  runId,
  actorUserId,
  scopeKey,
  reason = 'USER_CANCELLED',
}) {
  const db = ensureDshRunSchema();
  const normalizedRunId = required(runId, 'runId');
  const actor = required(actorUserId, 'actorUserId');
  const scope = required(scopeKey, 'scopeKey');

  return withImmediateTransaction(db, () => {
    const current = runFromRow(
      db.prepare('SELECT * FROM agent_runs WHERE id=?').get(normalizedRunId),
    );
    if (!current) throw runError('RUN_NOT_FOUND', 'DSH run not found');
    if (current.actor_user_id !== actor || current.scope_key !== scope) {
      throw runError('FORBIDDEN', 'Run does not belong to this actor and scope');
    }
    if (DSH_TERMINAL_STATUSES.includes(current.status)) {
      return { kind: 'replay', run: current };
    }

    const nextEpoch = current.leaseEpoch + 1;
    const ts = nowSql();
    db.prepare(`
      UPDATE agent_runs
      SET status=?,lease_owner=NULL,lease_until=NULL,lease_epoch=?,error_code=?,updated_at=?
      WHERE id=? AND status NOT IN (${DSH_TERMINAL_STATUSES.map(() => '?').join(',')})
    `).run(
      DSH_RUN_STATUS.CANCELLED,
      nextEpoch,
      String(reason || 'USER_CANCELLED').slice(0, 120),
      ts,
      normalizedRunId,
      ...DSH_TERMINAL_STATUSES,
    );
    syncLinkedAgentTurn({
      db,
      runId: normalizedRunId,
      requestKey: current.requestKey,
      status: DSH_RUN_STATUS.CANCELLED,
      result: null,
      errorCode: String(reason || 'USER_CANCELLED').slice(0, 120),
    });
    syncLinkedAgentTask({
      db,
      runId: normalizedRunId,
      runRow: {
        ...current,
        task_id: current.taskId,
        scope_key: current.scopeKey,
        actor_user_id: current.actorUserId,
        metadata_json: current.metadata
          ? JSON.stringify(current.metadata)
          : '{}',
      },
      status: DSH_RUN_STATUS.CANCELLED,
      result: null,
      errorCode: String(reason || 'USER_CANCELLED').slice(0, 120),
    });
    const nextSeq = Number(
      db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM agent_run_events WHERE run_id=?')
        .get(normalizedRunId)?.seq || 1,
    );
    db.prepare(`
      INSERT INTO agent_run_events(run_id,seq,event_type,payload_json,created_at)
      VALUES(?,?,?,?,?)
    `).run(
      normalizedRunId,
      nextSeq,
      'run.cancelled',
      JSON.stringify({ reason: String(reason || 'USER_CANCELLED') }),
      ts,
    );
    return { kind: 'cancelled', run: getDshRun(normalizedRunId) };
  });
}

export function __resetDshRunsForTest() {
  const db = ensureDshRunSchema();
  db.exec('DELETE FROM agent_run_events; DELETE FROM agent_runs;');
}
