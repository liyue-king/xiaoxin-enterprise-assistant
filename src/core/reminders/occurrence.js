/**
 * 规则型提醒实例。
 *
 * 本服务只生成、结清和改期“待处理实例”，不直接发送消息。发送状态单独
 * 存储，避免把企微送达失败误判成业务事项已经解决。
 */
import { createHash, randomUUID } from 'node:crypto';
import { execWithBusyRetry, getDb, nowSql } from '../conv/db.js';

export const OCCURRENCE_STATUS = Object.freeze({
  OPEN: 'OPEN',
  SNOOZED: 'SNOOZED',
  SOLVED: 'SOLVED',
  CANCELLED: 'CANCELLED',
});

export const DELIVERY_STATUS = Object.freeze({
  PENDING: 'PENDING',
  CLAIMED: 'CLAIMED',
  SENT: 'SENT',
  SKIPPED: 'SKIPPED',
  FAILED: 'FAILED',
  UNKNOWN: 'UNKNOWN',
});

let ensured = false;

function fail(code, message) {
  return Object.assign(new Error(message || code), { code });
}

function required(value, field, maxLength = 1000) {
  const text = String(value || '').trim();
  if (!text) throw fail('MISSING_REQUIRED', `${field} 不能为空`);
  if (text.length > maxLength) throw fail('INVALID_INPUT', `${field} 过长`);
  return text;
}

function optional(value, maxLength = 4000) {
  const text = String(value || '').trim();
  if (text.length > maxLength) throw fail('INVALID_INPUT', '文本过长');
  return text;
}

function time(value, field) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw fail('INVALID_TIME', `${field} 不是有效时间`);
  return date.toISOString();
}

function json(value, fallback = null) {
  if (value == null) return fallback;
  try {
    return JSON.stringify(value);
  } catch {
    throw fail('INVALID_INPUT', '扩展数据不能序列化');
  }
}

function parse(value, fallback = null) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function hash(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function globalUser(user) {
  return Number(user?.level || 0) >= 100
    || ['admin', 'partner'].includes(String(user?.roleCode || user?.role || ''));
}

export function ensureOccurrenceSchema() {
  if (ensured) return getDb();
  const db = getDb();
  execWithBusyRetry(db, `
    CREATE TABLE IF NOT EXISTS reminder_rules (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'demo',
      rule_key TEXT NOT NULL,
      name TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      config_json TEXT NOT NULL DEFAULT '{}',
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, rule_key)
    );
    CREATE TABLE IF NOT EXISTS reminder_occurrences (
      id TEXT PRIMARY KEY,
      occurrence_key TEXT NOT NULL UNIQUE,
      tenant_id TEXT NOT NULL DEFAULT 'demo',
      rule_id TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      escalation_user_id TEXT,
      round_due_at TEXT NOT NULL,
      reason_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'OPEN',
      delivery_status TEXT NOT NULL DEFAULT 'PENDING',
      delivery_ref TEXT,
      last_delivery_error TEXT,
      delivery_attempts INTEGER NOT NULL DEFAULT 0,
      delivery_claim_token TEXT,
      delivery_claimed_until TEXT,
      next_attempt_at TEXT,
      resolved_at TEXT,
      resolved_by TEXT,
      resolution_evidence_json TEXT,
      snoozed_until TEXT,
      snooze_reason TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_occurrence_entity
      ON reminder_occurrences(entity_type, entity_id, status, round_due_at);
    CREATE INDEX IF NOT EXISTS idx_occurrence_owner
      ON reminder_occurrences(owner_user_id, status, round_due_at);
    CREATE INDEX IF NOT EXISTS idx_occurrence_delivery
      ON reminder_occurrences(delivery_status, round_due_at);
  `);
  const columns = new Set(
    db.prepare('PRAGMA table_info(reminder_occurrences)').all()
      .map((column) => String(column.name)),
  );
  const addColumn = (name, ddl) => {
    if (columns.has(name)) return;
    execWithBusyRetry(db, `ALTER TABLE reminder_occurrences ADD COLUMN ${ddl}`);
    columns.add(name);
  };
  addColumn('delivery_attempts', 'delivery_attempts INTEGER NOT NULL DEFAULT 0');
  addColumn('delivery_claim_token', 'delivery_claim_token TEXT');
  addColumn('delivery_claimed_until', 'delivery_claimed_until TEXT');
  addColumn('next_attempt_at', 'next_attempt_at TEXT');
  ensured = true;
  return db;
}

function ruleView(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    ruleKey: row.rule_key,
    name: row.name,
    entityType: row.entity_type,
    enabled: Boolean(row.enabled),
    config: parse(row.config_json, {}),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function occurrenceView(row) {
  if (!row) return null;
  return {
    id: row.id,
    occurrenceKey: row.occurrence_key,
    tenantId: row.tenant_id,
    ruleId: row.rule_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    ownerUserId: row.owner_user_id,
    escalationUserId: row.escalation_user_id || null,
    roundDueAt: row.round_due_at,
    reason: parse(row.reason_json, {}),
    status: row.status,
    deliveryStatus: row.delivery_status,
    deliveryRef: row.delivery_ref || null,
    lastDeliveryError: row.last_delivery_error || null,
    deliveryAttempts: Number(row.delivery_attempts || 0),
    nextAttemptAt: row.next_attempt_at || null,
    resolvedAt: row.resolved_at || null,
    resolvedBy: row.resolved_by || null,
    resolutionEvidence: parse(row.resolution_evidence_json, null),
    snoozedUntil: row.snoozed_until || null,
    snoozeReason: row.snooze_reason || null,
    revision: Number(row.revision || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function withImmediate(db, operation) {
  execWithBusyRetry(db, 'BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* already closed */ }
    throw error;
  }
}

export function upsertReminderRule(user, {
  ruleKey,
  name,
  entityType,
  enabled = false,
  config = {},
  tenantId = 'demo',
} = {}) {
  if (!globalUser(user)) throw fail('FORBIDDEN', '只有管理员可维护提醒规则');
  const tenant = required(tenantId, 'tenantId', 80);
  if (tenant !== 'demo') throw fail('TENANT_NOT_SUPPORTED', '当前仅支持内置租户');
  const key = required(ruleKey, 'ruleKey', 160);
  const ruleName = required(name, 'name', 240);
  const entity = required(entityType, 'entityType', 120);
  const db = ensureOccurrenceSchema();
  const ts = nowSql();
  const previous = db.prepare(
    'SELECT * FROM reminder_rules WHERE tenant_id=? AND rule_key=?',
  ).get(tenant, key);
  const id = previous?.id || randomUUID();
  if (previous) {
    db.prepare(`
      UPDATE reminder_rules
      SET name=?,entity_type=?,enabled=?,config_json=?,updated_at=?
      WHERE id=?
    `).run(ruleName, entity, enabled ? 1 : 0, json(config, '{}'), ts, id);
  } else {
    db.prepare(`
      INSERT INTO reminder_rules
        (id,tenant_id,rule_key,name,entity_type,enabled,config_json,created_by,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run(
      id,
      tenant,
      key,
      ruleName,
      entity,
      enabled ? 1 : 0,
      json(config, '{}'),
      required(user.userid, 'userid', 200),
      ts,
      ts,
    );
  }
  if (!enabled) {
    cancelOccurrencesForRule({
      ruleId: id,
      reason: { code: 'RULE_DISABLED' },
      cancelledBy: String(user.userid),
      cancelledAt: ts,
    });
  }
  return {
    ok: true,
    created: !previous,
    rule: ruleView(db.prepare('SELECT * FROM reminder_rules WHERE id=?').get(id)),
  };
}

export function listReminderRules({
  tenantId = 'demo',
  enabledOnly = false,
} = {}) {
  const tenant = required(tenantId, 'tenantId', 80);
  if (tenant !== 'demo') throw fail('TENANT_NOT_SUPPORTED', '当前仅支持内置租户');
  const db = ensureOccurrenceSchema();
  const rows = enabledOnly
    ? db.prepare(`
      SELECT * FROM reminder_rules
      WHERE tenant_id=? AND enabled=1
      ORDER BY updated_at DESC,id
    `).all(tenant)
    : db.prepare(`
      SELECT * FROM reminder_rules
      WHERE tenant_id=?
      ORDER BY updated_at DESC,id
    `).all(tenant);
  return rows.map(ruleView);
}

export function findActiveOccurrence({
  ruleId,
  entityType,
  entityId,
} = {}) {
  const db = ensureOccurrenceSchema();
  const row = db.prepare(`
    SELECT *
    FROM reminder_occurrences
    WHERE rule_id=? AND entity_type=? AND entity_id=?
      AND status IN ('OPEN','SNOOZED')
    ORDER BY round_due_at,created_at
    LIMIT 1
  `).get(
    required(ruleId, 'ruleId', 200),
    required(entityType, 'entityType', 120),
    required(entityId, 'entityId', 240),
  );
  return occurrenceView(row);
}

export function getOccurrenceById(occurrenceId) {
  const db = ensureOccurrenceSchema();
  return occurrenceView(db.prepare(
    'SELECT * FROM reminder_occurrences WHERE id=?',
  ).get(required(occurrenceId, 'occurrenceId', 200)));
}

export function hasOpenOccurrencesForEntityType(entityType) {
  const db = ensureOccurrenceSchema();
  return Boolean(db.prepare(`
    SELECT 1 AS found
    FROM reminder_occurrences
    WHERE entity_type=? AND status IN ('OPEN','SNOOZED')
    LIMIT 1
  `).get(required(entityType, 'entityType', 120)));
}

export function listOpenOccurrencesForEntityType(entityType) {
  const db = ensureOccurrenceSchema();
  const rows = db.prepare(`
    SELECT *
    FROM reminder_occurrences
    WHERE entity_type=? AND status IN ('OPEN','SNOOZED')
    ORDER BY round_due_at,created_at
  `).all(required(entityType, 'entityType', 120));
  return rows.map(occurrenceView);
}

export function isReminderRuleEnabled(ruleId) {
  const db = ensureOccurrenceSchema();
  const row = db.prepare(
    'SELECT enabled FROM reminder_rules WHERE id=?',
  ).get(required(ruleId, 'ruleId', 200));
  return row?.enabled === 1;
}

/**
 * 生成某一轮提醒实例。同一个 rule+entity+round_due_at 只生成一次。
 * 禁用规则不会生成实例，也不会创建一条“假成功”。
 */
export function createOccurrence({
  ruleId,
  entityType,
  entityId,
  ownerUserId,
  escalationUserId = null,
  roundDueAt,
  reason = {},
} = {}) {
  const db = ensureOccurrenceSchema();
  const rule = db.prepare('SELECT * FROM reminder_rules WHERE id=?').get(
    required(ruleId, 'ruleId', 200),
  );
  if (!rule) throw fail('RULE_NOT_FOUND', '提醒规则不存在');
  if (!rule.enabled) {
    return { ok: true, created: false, skipped: 'RULE_DISABLED', occurrence: null };
  }
  const entity = required(entityType, 'entityType', 120);
  if (String(rule.entity_type) !== entity) {
    throw fail('RULE_ENTITY_MISMATCH', '提醒规则与业务对象类型不一致');
  }
  const objectId = required(entityId, 'entityId', 240);
  const owner = required(ownerUserId, 'ownerUserId', 200);
  const escalation = optional(escalationUserId, 200) || null;
  const due = time(roundDueAt, 'roundDueAt');
  const key = hash([rule.tenant_id, rule.id, entity, objectId, owner, due]);
  const id = randomUUID();
  const ts = nowSql();
  const result = db.prepare(`
    INSERT INTO reminder_occurrences (
      id,occurrence_key,tenant_id,rule_id,entity_type,entity_id,owner_user_id,
      escalation_user_id,round_due_at,reason_json,status,delivery_status,
      revision,created_at,updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,'OPEN','PENDING',1,?,?)
    ON CONFLICT(occurrence_key) DO NOTHING
  `).run(
    id,
    key,
    rule.tenant_id,
    rule.id,
    entity,
    objectId,
    owner,
    escalation,
    due,
    json(reason, '{}'),
    ts,
    ts,
  );
  const row = db.prepare(
    'SELECT * FROM reminder_occurrences WHERE occurrence_key=?',
  ).get(key);
  return {
    ok: true,
    created: Number(result.changes) > 0,
    skipped: null,
    occurrence: occurrenceView(row),
  };
}

/**
 * 新有效业务活动结清旧实例。查询、同步、提醒投递不能调用本函数。
 */
export function resolveOccurrencesForActivity({
  entityType,
  entityId,
  occurredAt,
  evidence = {},
  resolvedBy = 'system:activity',
  evidenceScope = 'direct',
} = {}) {
  const db = ensureOccurrenceSchema();
  const type = required(entityType, 'entityType', 120);
  const id = required(entityId, 'entityId', 240);
  const at = time(occurredAt, 'occurredAt');
  return withImmediate(db, () => {
    const rows = db.prepare(`
      SELECT id,rule_id,reason_json FROM reminder_occurrences
      WHERE entity_type=? AND entity_id=?
        AND status IN ('OPEN','SNOOZED')
      ORDER BY round_due_at,created_at
    `).all(type, id);
    const ts = nowSql();
    const update = db.prepare(`
      UPDATE reminder_occurrences
      SET status='SOLVED',resolved_at=?,resolved_by=?,resolution_evidence_json=?,
          snoozed_until=NULL,snooze_reason=NULL,revision=revision+1,updated_at=?
      WHERE id=? AND status IN ('OPEN','SNOOZED')
    `);
    const resolvedIds = [];
    for (const row of rows) {
      if (evidenceScope === 'company_proxy') {
        const rule = db.prepare(
          'SELECT config_json FROM reminder_rules WHERE id=?',
        ).get(row.rule_id);
        const config = parse(rule?.config_json, {});
        if (config?.includeCompanyProxy === false) continue;
      }
      const reason = parse(row.reason_json, {});
      const lastEvidenceAt = Date.parse(String(reason?.lastEvidenceAt || ''));
      if (Number.isFinite(lastEvidenceAt) && new Date(at).getTime() <= lastEvidenceAt) {
        continue;
      }
      const changed = update.run(
        at,
        required(resolvedBy, 'resolvedBy', 200),
        json({ ...evidence, occurredAt: at }, '{}'),
        ts,
        row.id,
      );
      if (Number(changed.changes) === 1) resolvedIds.push(row.id);
    }
    return { ok: true, resolvedCount: resolvedIds.length, resolvedIds };
  });
}

export function cancelOccurrencesForEntity({
  entityType,
  entityId,
  reason = {},
  cancelledBy = 'system',
  cancelledAt = nowSql(),
} = {}) {
  const db = ensureOccurrenceSchema();
  const type = required(entityType, 'entityType', 120);
  const id = required(entityId, 'entityId', 240);
  const at = time(cancelledAt, 'cancelledAt');
  return withImmediate(db, () => {
    const changed = db.prepare(`
      UPDATE reminder_occurrences
      SET status='CANCELLED',resolved_at=?,resolved_by=?,resolution_evidence_json=?,
          snoozed_until=NULL,snooze_reason=NULL,revision=revision+1,updated_at=?
      WHERE entity_type=? AND entity_id=? AND status IN ('OPEN','SNOOZED')
    `).run(
      at,
      required(cancelledBy, 'cancelledBy', 200),
      json({ ...reason, cancelledAt: at }, '{}'),
      nowSql(),
      type,
      id,
    );
    return { ok: true, cancelledCount: Number(changed.changes || 0) };
  });
}

export function cancelOccurrencesForRule({
  ruleId,
  reason = {},
  cancelledBy = 'system',
  cancelledAt = nowSql(),
} = {}) {
  const db = ensureOccurrenceSchema();
  const id = required(ruleId, 'ruleId', 200);
  const at = time(cancelledAt, 'cancelledAt');
  const changed = db.prepare(`
    UPDATE reminder_occurrences
    SET status='CANCELLED',resolved_at=?,resolved_by=?,resolution_evidence_json=?,
        snoozed_until=NULL,snooze_reason=NULL,delivery_claim_token=NULL,
        delivery_claimed_until=NULL,revision=revision+1,updated_at=?
    WHERE rule_id=? AND status IN ('OPEN','SNOOZED')
  `).run(
    at,
    required(cancelledBy, 'cancelledBy', 200),
    json({ ...reason, cancelledAt: at }, '{}'),
    nowSql(),
    id,
  );
  return { ok: true, cancelledCount: Number(changed.changes || 0) };
}

export function cancelOccurrence({
  occurrenceId,
  claimToken,
  reason = {},
  cancelledBy = 'system',
  cancelledAt = nowSql(),
} = {}) {
  const db = ensureOccurrenceSchema();
  const id = required(occurrenceId, 'occurrenceId', 200);
  const token = required(claimToken, 'claimToken', 200);
  const at = time(cancelledAt, 'cancelledAt');
  const changed = db.prepare(`
    UPDATE reminder_occurrences
    SET status='CANCELLED',resolved_at=?,resolved_by=?,resolution_evidence_json=?,
        snoozed_until=NULL,snooze_reason=NULL,delivery_claim_token=NULL,
        delivery_claimed_until=NULL,revision=revision+1,updated_at=?
    WHERE id=? AND status IN ('OPEN','SNOOZED')
      AND delivery_status='CLAIMED' AND delivery_claim_token=?
  `).run(
    at,
    required(cancelledBy, 'cancelledBy', 200),
    json({ ...reason, cancelledAt: at }, '{}'),
    nowSql(),
    id,
    token,
  );
  if (Number(changed.changes) !== 1) {
    throw fail('DELIVERY_CLAIM_MISMATCH', '提醒已结清或领取已失效');
  }
  return { ok: true, occurrence: getOccurrenceById(id) };
}

export function snoozeOccurrence(user, {
  occurrenceId,
  expectedRevision,
  snoozedUntil,
  reason,
} = {}) {
  const db = ensureOccurrenceSchema();
  const row = db.prepare('SELECT * FROM reminder_occurrences WHERE id=?').get(
    required(occurrenceId, 'occurrenceId', 200),
  );
  if (!row) throw fail('NOT_FOUND', '提醒实例不存在');
  if (!globalUser(user) && String(row.owner_user_id) !== String(user?.userid || '')) {
    throw fail('FORBIDDEN', '只能延期本人提醒');
  }
  const until = time(snoozedUntil, 'snoozedUntil');
  if (new Date(until).getTime() <= Date.now()) {
    throw fail('INVALID_TIME', '延期时间必须晚于当前时间');
  }
  const why = required(reason, 'reason', 1000);
  const revision = Number(expectedRevision);
  if (!Number.isInteger(revision) || revision < 1) {
    throw fail('STALE_OCCURRENCE_VERSION', '必须提供当前提醒版本');
  }
  const changed = db.prepare(`
    UPDATE reminder_occurrences
    SET status='SNOOZED',snoozed_until=?,snooze_reason=?,
        delivery_status='PENDING',delivery_ref=NULL,last_delivery_error=NULL,
        delivery_claim_token=NULL,delivery_claimed_until=NULL,next_attempt_at=NULL,
        revision=revision+1,updated_at=?
    WHERE id=? AND status IN ('OPEN','SNOOZED') AND revision=?
  `).run(until, why, nowSql(), row.id, revision);
  if (Number(changed.changes) !== 1) {
    throw fail('STALE_OCCURRENCE_VERSION', '提醒状态或版本已变化');
  }
  return {
    ok: true,
    occurrence: occurrenceView(
      db.prepare('SELECT * FROM reminder_occurrences WHERE id=?').get(row.id),
    ),
  };
}

export function markOccurrenceDelivery({
  occurrenceId,
  deliveryStatus,
  deliveryRef = null,
  error = null,
  claimToken = null,
  nextAttemptAt = null,
} = {}) {
  const allowed = new Set(Object.values(DELIVERY_STATUS));
  const status = required(deliveryStatus, 'deliveryStatus', 40);
  if (!allowed.has(status)) throw fail('INVALID_DELIVERY_STATUS', '不支持的发送状态');
  const db = ensureOccurrenceSchema();
  const id = required(occurrenceId, 'occurrenceId', 200);
  const token = optional(claimToken, 200) || null;
  const retryAt = nextAttemptAt ? time(nextAttemptAt, 'nextAttemptAt') : null;
  const current = db.prepare(
    'SELECT delivery_status,delivery_claim_token FROM reminder_occurrences WHERE id=?',
  ).get(id);
  if (!current) throw fail('NOT_FOUND', '提醒实例不存在');
  if (token && String(current.delivery_claim_token || '') !== String(token)) {
    throw fail('DELIVERY_CLAIM_MISMATCH', '提醒发送领取已失效');
  }
  if (!token && current.delivery_status === DELIVERY_STATUS.CLAIMED) {
    throw fail('DELIVERY_CLAIM_MISMATCH', '提醒发送领取已失效');
  }
  const changed = db.prepare(`
    UPDATE reminder_occurrences
    SET delivery_status=?,delivery_ref=?,last_delivery_error=?,
        delivery_claim_token=NULL,delivery_claimed_until=NULL,next_attempt_at=?,
        updated_at=?
    WHERE id=?
      AND (
        (? IS NOT NULL AND delivery_claim_token=?)
        OR (? IS NULL AND delivery_status!='CLAIMED')
      )
  `).run(
    status,
    optional(deliveryRef, 400) || null,
    optional(error, 800) || null,
    retryAt,
    nowSql(),
    id,
    token,
    token,
    token,
  );
  if (Number(changed.changes) !== 1) throw fail('NOT_FOUND', '提醒实例不存在');
  return {
    ok: true,
    occurrence: occurrenceView(
      db.prepare('SELECT * FROM reminder_occurrences WHERE id=?').get(id),
    ),
  };
}

/**
 * 原子领取一批到期提醒。CLAIMED 超过租约会重领；UNKNOWN 永不自动重发。
 */
export function claimDueOccurrences({
  limit = 20,
  now = nowSql(),
  leaseMs = 5 * 60 * 1000,
} = {}) {
  const db = ensureOccurrenceSchema();
  const at = time(now, 'now');
  const cap = Math.min(100, Math.max(1, Number(limit) || 20));
  const leaseUntil = new Date(new Date(at).getTime() + Math.max(60_000, Number(leaseMs))).toISOString();
  return withImmediate(db, () => {
    db.prepare(`
      UPDATE reminder_occurrences
      SET delivery_status='UNKNOWN',
          last_delivery_error=COALESCE(last_delivery_error,'DELIVERY_LEASE_EXPIRED'),
          delivery_claim_token=NULL,delivery_claimed_until=NULL,updated_at=?
      WHERE delivery_status='CLAIMED'
        AND delivery_claimed_until IS NOT NULL
        AND delivery_claimed_until<=?
    `).run(at, at);
    const rows = db.prepare(`
      SELECT ro.*
      FROM reminder_occurrences ro
      JOIN reminder_rules rr ON rr.id=ro.rule_id
      WHERE ro.status IN ('OPEN','SNOOZED')
        AND rr.enabled=1
        AND (ro.snoozed_until IS NULL OR ro.snoozed_until<=?)
        AND ro.round_due_at<=?
        AND (
          (
            ro.delivery_status='PENDING'
            AND (ro.next_attempt_at IS NULL OR ro.next_attempt_at<=?)
          )
          OR (
            ro.delivery_status='FAILED'
            AND ro.delivery_attempts<5
            AND (ro.next_attempt_at IS NULL OR ro.next_attempt_at<=?)
          )
        )
      ORDER BY ro.round_due_at,ro.created_at
      LIMIT ?
    `).all(at, at, at, at, cap);
    const claim = db.prepare(`
      UPDATE reminder_occurrences
      SET delivery_status='CLAIMED',delivery_claim_token=?,delivery_claimed_until=?,
          delivery_attempts=delivery_attempts+1,updated_at=?
      WHERE id=?
        AND delivery_status IN ('PENDING','FAILED')
        AND delivery_attempts<5
        AND (next_attempt_at IS NULL OR next_attempt_at<=?)
    `);
    const claimed = [];
    for (const row of rows) {
      const token = randomUUID();
      const changed = claim.run(token, leaseUntil, at, row.id, at);
      if (Number(changed.changes) !== 1) continue;
      claimed.push({
        ...occurrenceView(
          db.prepare('SELECT * FROM reminder_occurrences WHERE id=?').get(row.id),
        ),
        claimToken: token,
      });
    }
    return claimed;
  });
}

export function __resetOccurrencesForTest() {
  const db = ensureOccurrenceSchema();
  db.exec('DELETE FROM reminder_occurrences; DELETE FROM reminder_rules;');
}

