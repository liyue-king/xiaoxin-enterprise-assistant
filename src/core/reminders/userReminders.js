/**
 * 用户提醒/记事板持久层。
 *
 * 与 crm_reminders 分开保存通用记事、商机跟进和联系人跟进提醒。所有用户可读写的
 * 查询都同时绑定 owner_user_id 和 scope_key；worker 通过带租约的 claim 接口领取
 * 到期提醒，避免多个进程同时处理同一条记录。
 */
import { createHash, randomUUID } from 'node:crypto';
import { execWithBusyRetry, getDb, nowSql } from '../conv/db.js';

export const USER_REMINDER_STATUS = Object.freeze({
  SCHEDULED: 'SCHEDULED',
  CLAIMED: 'CLAIMED',
  SENT: 'SENT',
  DONE: 'DONE',
  CANCELLED: 'CANCELLED',
  FAILED: 'FAILED',
  UNKNOWN: 'UNKNOWN',
});

export const USER_REMINDER_KIND = Object.freeze({
  MEMO: 'memo',
  OPPORTUNITY_FOLLOWUP: 'opportunity_followup',
  CONTACT_FOLLOWUP: 'contact_followup',
});

const ACTIVE_STATUSES = new Set([
  USER_REMINDER_STATUS.SCHEDULED,
  USER_REMINDER_STATUS.CLAIMED,
  USER_REMINDER_STATUS.FAILED,
  USER_REMINDER_STATUS.UNKNOWN,
]);
const ALL_STATUSES = new Set(Object.values(USER_REMINDER_STATUS));
const DEFAULT_TIMEZONE = process.env.BOT_TIMEZONE || 'Asia/Shanghai';
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_CLAIM_LEASE_MS = 5 * 60 * 1000;

let ensured = false;

function reminderError(code, message) {
  return Object.assign(new Error(message || code), { code });
}

function requiredText(value, field, maxLength = 1000) {
  const text = String(value || '').trim();
  if (!text) throw reminderError('MISSING_REQUIRED', `${field} 不能为空`);
  if (text.length > maxLength) throw reminderError('INVALID_INPUT', `${field} 过长`);
  return text;
}

function optionalText(value, maxLength = 4000) {
  const text = String(value || '').trim();
  if (text.length > maxLength) throw reminderError('INVALID_INPUT', '文本过长');
  return text;
}

function validTimezone(value) {
  const timezone = String(value || DEFAULT_TIMEZONE).trim();
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
    return timezone;
  } catch {
    throw reminderError('INVALID_TIMEZONE', `无效时区：${timezone}`);
  }
}

function isoTime(value, field) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw reminderError('INVALID_TIME', `${field} 不是有效时间`);
  return date.toISOString();
}

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function safeJson(value, fallback = null) {
  if (value == null) return fallback;
  try {
    return JSON.stringify(value);
  } catch {
    throw reminderError('INVALID_INPUT', '扩展数据不能序列化');
  }
}

function parseJson(value, fallback) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function ensureUserReminderSchema() {
  if (ensured) return getDb();
  const db = getDb();
  execWithBusyRetry(db, `
    CREATE TABLE IF NOT EXISTS user_reminders (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'memo',
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      entity_type TEXT,
      entity_id TEXT,
      remind_at TEXT NOT NULL,
      timezone TEXT NOT NULL,
      recurrence_json TEXT,
      status TEXT NOT NULL DEFAULT 'SCHEDULED',
      source_json TEXT,
      source_turn_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      sent_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      claim_token TEXT,
      claimed_by TEXT,
      lease_until TEXT,
      delivery_ref TEXT,
      last_error TEXT,
      last_sent_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      cancelled_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_user_reminders_idempotency
      ON user_reminders(owner_user_id, scope_key, idempotency_key);
    CREATE INDEX IF NOT EXISTS idx_user_reminders_due
      ON user_reminders(status, next_attempt_at, remind_at);
    CREATE INDEX IF NOT EXISTS idx_user_reminders_owner_scope
      ON user_reminders(owner_user_id, scope_key, status, remind_at);
  `);
  ensured = true;
  return db;
}

/** 启动时可显式调用的迁移入口；业务函数内部也会惰性调用。 */
export function migrateUserReminderSchema() {
  return ensureUserReminderSchema();
}

function normalizeRecurrence(value) {
  if (value == null || value === '' || value === 'once') return null;
  if (typeof value === 'string') {
    const alias = value.trim().toLowerCase();
    if (['daily', 'day', '每天', '每日'].includes(alias)) return { frequency: 'daily', interval: 1 };
    if (['weekly', 'week', '每周', '每星期'].includes(alias)) return { frequency: 'weekly', interval: 1 };
    if (['monthly', 'month', '每月'].includes(alias)) return { frequency: 'monthly', interval: 1 };
    if (['yearly', 'annually', 'year', '每年'].includes(alias)) return { frequency: 'yearly', interval: 1 };
    throw reminderError('INVALID_RECURRENCE', `不支持的周期：${value}`);
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw reminderError('INVALID_RECURRENCE', 'recurrence 必须是对象或周期名称');
  }
  const rawFrequency = String(value.frequency || value.unit || '').toLowerCase();
  const frequencies = {
    day: 'daily',
    days: 'daily',
    daily: 'daily',
    week: 'weekly',
    weeks: 'weekly',
    weekly: 'weekly',
    month: 'monthly',
    months: 'monthly',
    monthly: 'monthly',
    year: 'yearly',
    years: 'yearly',
    yearly: 'yearly',
  };
  const frequency = frequencies[rawFrequency];
  if (!frequency) throw reminderError('INVALID_RECURRENCE', '周期仅支持 daily/weekly/monthly/yearly');
  const interval = Number(value.interval ?? value.every ?? 1);
  if (!Number.isInteger(interval) || interval < 1 || interval > 365) {
    throw reminderError('INVALID_RECURRENCE', '周期间隔必须是 1–365 的整数');
  }
  const normalized = { frequency, interval };
  if (value.until != null) normalized.until = isoTime(value.until, 'recurrence.until');
  if (value.count != null) {
    const count = Number(value.count);
    if (!Number.isInteger(count) || count < 1 || count > 10000) {
      throw reminderError('INVALID_RECURRENCE', '重复次数必须是 1–10000 的整数');
    }
    normalized.count = count;
  }
  return normalized;
}

function requestHash(payload) {
  return sha256(JSON.stringify([
    payload.ownerUserId,
    payload.scopeKey,
    payload.kind,
    payload.title,
    payload.content,
    payload.entityType,
    payload.entityId,
    payload.remindAt,
    payload.timezone,
    payload.recurrence,
    payload.sourceTurnId,
  ]));
}

function hydrateReminder(row) {
  if (!row) return null;
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    ownerUserId: row.owner_user_id,
    scopeKey: row.scope_key,
    kind: row.kind,
    title: row.title,
    content: row.content,
    entityType: row.entity_type || null,
    entityId: row.entity_id || null,
    remindAt: row.remind_at,
    timezone: row.timezone,
    recurrence: parseJson(row.recurrence_json, null),
    status: row.status,
    source: parseJson(row.source_json, null),
    sourceTurnId: row.source_turn_id || null,
    attempts: Number(row.attempts || 0),
    sentCount: Number(row.sent_count || 0),
    nextAttemptAt: row.next_attempt_at || null,
    claimedBy: row.claimed_by || null,
    leaseUntil: row.lease_until || null,
    deliveryRef: row.delivery_ref || null,
    lastError: row.last_error || null,
    lastSentAt: row.last_sent_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at || null,
    cancelledAt: row.cancelled_at || null,
    claimToken: row.claim_token || null,
  };
}

function withImmediateTransaction(db, operation) {
  execWithBusyRetry(db, 'BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* transaction may already be closed */
    }
    throw error;
  }
}

function assertOwnerScope(ownerUserId, scopeKey, actorUserId = ownerUserId) {
  const owner = requiredText(ownerUserId, 'ownerUserId', 200);
  if (String(actorUserId || '') !== owner) {
    throw reminderError('FORBIDDEN', '只能管理本人的提醒');
  }
  return {
    ownerUserId: owner,
    scopeKey: requiredText(scopeKey, 'scopeKey', 300),
  };
}

/**
 * 创建一次性或周期提醒。相同 owner+scope+idempotencyKey 只创建一次；同键但内容
 * 不同会返回 IDEMPOTENCY_CONFLICT，不静默覆盖。
 */
export function createReminder(input = {}) {
  const db = ensureUserReminderSchema();
  const { ownerUserId, scopeKey } = assertOwnerScope(
    input.ownerUserId,
    input.scopeKey,
    input.actorUserId,
  );
  const kind = String(input.kind || USER_REMINDER_KIND.MEMO).trim();
  if (!Object.values(USER_REMINDER_KIND).includes(kind)) {
    throw reminderError('INVALID_KIND', `不支持的提醒类型：${kind}`);
  }
  const title = requiredText(input.title, 'title', 240);
  const content = optionalText(input.content);
  const remindAt = isoTime(input.remindAt, 'remindAt');
  const timezone = validTimezone(input.timezone);
  const recurrence = normalizeRecurrence(input.recurrence);
  const idempotencyKey = requiredText(input.idempotencyKey, 'idempotencyKey', 300);
  const entityType = optionalText(input.entityType, 80) || null;
  const entityId = optionalText(input.entityId, 240) || null;
  const sourceTurnId = optionalText(input.sourceTurnId, 240) || null;
  const sourceJson = safeJson(input.source ?? {
    type: 'user_request',
    turnId: sourceTurnId,
  });
  const normalized = {
    ownerUserId,
    scopeKey,
    kind,
    title,
    content,
    entityType,
    entityId,
    remindAt,
    timezone,
    recurrence,
    sourceTurnId,
  };
  const hash = requestHash(normalized);
  const ts = nowSql();
  const insert = db.prepare(`
    INSERT INTO user_reminders (
      id, idempotency_key, request_hash, owner_user_id, scope_key, kind, title,
      content, entity_type, entity_id, remind_at, timezone, recurrence_json,
      status, source_json, source_turn_id, attempts, sent_count, next_attempt_at,
      created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,?,?)
    ON CONFLICT(owner_user_id, scope_key, idempotency_key) DO NOTHING
  `);
  const result = insert.run(
    randomUUID(), idempotencyKey, hash, ownerUserId, scopeKey, kind, title,
    content, entityType, entityId, remindAt, timezone,
    recurrence ? JSON.stringify(recurrence) : null,
    USER_REMINDER_STATUS.SCHEDULED, sourceJson, sourceTurnId, remindAt, ts, ts,
  );
  if (Number(result.changes) > 0) {
    const inserted = db.prepare(
      'SELECT * FROM user_reminders WHERE owner_user_id=? AND scope_key=? AND idempotency_key=?',
    ).get(ownerUserId, scopeKey, idempotencyKey);
    return { ok: true, created: true, reminder: hydrateReminder(inserted) };
  }
  const existing = db.prepare(
    'SELECT * FROM user_reminders WHERE owner_user_id=? AND scope_key=? AND idempotency_key=?',
  ).get(ownerUserId, scopeKey, idempotencyKey);
  if (!existing) throw reminderError('IDEMPOTENCY_LOOKUP_FAILED', '无法读取幂等提醒');
  if (existing.request_hash !== hash) {
    throw reminderError('IDEMPOTENCY_CONFLICT', '同一幂等键对应了不同的提醒内容');
  }
  return { ok: true, created: false, reminder: hydrateReminder(existing) };
}

export function getReminder({
  id,
  ownerUserId,
  scopeKey,
  actorUserId = ownerUserId,
} = {}) {
  const ownerScope = assertOwnerScope(ownerUserId, scopeKey, actorUserId);
  const reminderId = requiredText(id, 'id', 200);
  const row = ensureUserReminderSchema().prepare(
    'SELECT * FROM user_reminders WHERE id=? AND owner_user_id=? AND scope_key=?',
  ).get(reminderId, ownerScope.ownerUserId, ownerScope.scopeKey);
  return hydrateReminder(row);
}

function normalizeStatusFilter(status) {
  if (status == null || status === '') return null;
  const values = Array.isArray(status) ? status : String(status).split(',');
  const normalized = values.map((value) => String(value).trim().toUpperCase()).filter(Boolean);
  const invalid = normalized.find((value) => !ALL_STATUSES.has(value));
  if (invalid) throw reminderError('INVALID_STATUS', `不支持的提醒状态：${invalid}`);
  return normalized.length ? normalized : null;
}

export function listReminders({
  ownerUserId,
  scopeKey,
  status = null,
  dueBefore = null,
  limit = 100,
  actorUserId = ownerUserId,
} = {}) {
  const ownerScope = assertOwnerScope(ownerUserId, scopeKey, actorUserId);
  const statuses = normalizeStatusFilter(status);
  const cap = Math.min(500, Math.max(1, Number(limit) || 100));
  const clauses = ['owner_user_id=?', 'scope_key=?'];
  const params = [ownerScope.ownerUserId, ownerScope.scopeKey];
  if (statuses) {
    clauses.push(`status IN (${statuses.map(() => '?').join(',')})`);
    params.push(...statuses);
  }
  if (dueBefore != null) {
    clauses.push('remind_at<=?');
    params.push(isoTime(dueBefore, 'dueBefore'));
  }
  params.push(cap);
  return ensureUserReminderSchema().prepare(`
    SELECT * FROM user_reminders
    WHERE ${clauses.join(' AND ')}
    ORDER BY remind_at ASC, created_at ASC
    LIMIT ?
  `).all(...params).map(hydrateReminder);
}

export function listDueReminders({
  asOf = nowSql(),
  ownerUserId = null,
  scopeKey = null,
  limit = 100,
  actorUserId = ownerUserId,
} = {}) {
  const at = isoTime(asOf, 'asOf');
  const cap = Math.min(500, Math.max(1, Number(limit) || 100));
  const clauses = [
    "status='SCHEDULED'",
    'remind_at<=?',
    'COALESCE(next_attempt_at, remind_at)<=?',
  ];
  const params = [at, at];
  if (ownerUserId != null || scopeKey != null) {
    const ownerScope = assertOwnerScope(ownerUserId, scopeKey, actorUserId);
    clauses.push('owner_user_id=?', 'scope_key=?');
    params.push(ownerScope.ownerUserId, ownerScope.scopeKey);
  }
  params.push(cap);
  return ensureUserReminderSchema().prepare(`
    SELECT * FROM user_reminders
    WHERE ${clauses.join(' AND ')}
    ORDER BY remind_at ASC, created_at ASC
    LIMIT ?
  `).all(...params).map(hydrateReminder);
}

/**
 * worker 原子领取到期提醒。租约过期后允许其他 worker 重新领取。
 */
export function claimDueReminders({
  asOf = nowSql(),
  limit = 20,
  leaseMs = DEFAULT_CLAIM_LEASE_MS,
  workerId = `worker-${process.pid}`,
} = {}) {
  const db = ensureUserReminderSchema();
  const at = isoTime(asOf, 'asOf');
  const nowMs = Date.now();
  const leaseUntil = new Date(nowMs + Math.max(1000, Number(leaseMs) || DEFAULT_CLAIM_LEASE_MS)).toISOString();
  const cap = Math.min(100, Math.max(1, Number(limit) || 20));
  const worker = requiredText(workerId, 'workerId', 240);
  return withImmediateTransaction(db, () => {
    const candidates = db.prepare(`
      SELECT id FROM user_reminders
      WHERE (
        (status='SCHEDULED' AND remind_at<=? AND COALESCE(next_attempt_at, remind_at)<=?)
        OR (status='CLAIMED' AND lease_until IS NOT NULL AND lease_until<=?)
      )
      ORDER BY remind_at ASC, created_at ASC
      LIMIT ?
    `).all(at, at, at, cap);
    const claimed = [];
    const update = db.prepare(`
      UPDATE user_reminders
      SET status='CLAIMED', claim_token=?, claimed_by=?, lease_until=?,
          attempts=attempts+1, updated_at=?
      WHERE id=? AND (
        (status='SCHEDULED' AND remind_at<=? AND COALESCE(next_attempt_at, remind_at)<=?)
        OR (status='CLAIMED' AND lease_until IS NOT NULL AND lease_until<=?)
      )
    `);
    const load = db.prepare('SELECT * FROM user_reminders WHERE id=?');
    for (const candidate of candidates) {
      const claimToken = randomUUID();
      const changed = update.run(
        claimToken, worker, leaseUntil, nowSql(), candidate.id, at, at, at,
      );
      if (Number(changed.changes) > 0) claimed.push(hydrateReminder(load.get(candidate.id)));
    }
    return claimed;
  });
}

function localParts(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const result = {};
  for (const part of parts) {
    if (part.type !== 'literal') result[part.type] = Number(part.value);
  }
  return result;
}

function zonedLocalToUtc(parts, timezone) {
  const targetAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  let candidate = targetAsUtc;
  for (let index = 0; index < 4; index += 1) {
    const current = localParts(new Date(candidate), timezone);
    const currentAsUtc = Date.UTC(
      current.year,
      current.month - 1,
      current.day,
      current.hour,
      current.minute,
      current.second,
    );
    const delta = targetAsUtc - currentAsUtc;
    if (delta === 0) break;
    candidate += delta;
  }
  return new Date(candidate);
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function nextRecurringTime(remindAt, recurrence, timezone = DEFAULT_TIMEZONE) {
  const normalized = normalizeRecurrence(recurrence);
  if (!normalized) return null;
  const source = new Date(isoTime(remindAt, 'remindAt'));
  const parts = localParts(source, validTimezone(timezone));
  const calendar = new Date(Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  ));
  const interval = normalized.interval;
  if (normalized.frequency === 'daily') calendar.setUTCDate(calendar.getUTCDate() + interval);
  if (normalized.frequency === 'weekly') calendar.setUTCDate(calendar.getUTCDate() + interval * 7);
  if (normalized.frequency === 'monthly') {
    const targetMonthIndex = calendar.getUTCMonth() + interval;
    const targetYear = calendar.getUTCFullYear() + Math.floor(targetMonthIndex / 12);
    const targetMonth = ((targetMonthIndex % 12) + 12) % 12;
    const day = Math.min(calendar.getUTCDate(), daysInMonth(targetYear, targetMonth + 1));
    calendar.setUTCFullYear(targetYear, targetMonth, day);
  }
  if (normalized.frequency === 'yearly') {
    const targetYear = calendar.getUTCFullYear() + interval;
    const day = Math.min(calendar.getUTCDate(), daysInMonth(targetYear, calendar.getUTCMonth() + 1));
    calendar.setUTCFullYear(targetYear, calendar.getUTCMonth(), day);
  }
  return zonedLocalToUtc({
    year: calendar.getUTCFullYear(),
    month: calendar.getUTCMonth() + 1,
    day: calendar.getUTCDate(),
    hour: calendar.getUTCHours(),
    minute: calendar.getUTCMinutes(),
    second: calendar.getUTCSeconds(),
  }, validTimezone(timezone)).toISOString();
}

export function markReminderSent(id, {
  claimToken,
  deliveryRef = null,
  sentAt = nowSql(),
} = {}) {
  const db = ensureUserReminderSchema();
  const reminderId = requiredText(id, 'id', 200);
  const token = requiredText(claimToken, 'claimToken', 200);
  const sent = isoTime(sentAt, 'sentAt');
  return withImmediateTransaction(db, () => {
    const row = db.prepare(
      "SELECT * FROM user_reminders WHERE id=? AND status='CLAIMED' AND claim_token=?",
    ).get(reminderId, token);
    if (!row) return { ok: false, code: 'CLAIM_NOT_FOUND', message: '提醒领取已失效或已被处理' };
    const recurrence = parseJson(row.recurrence_json, null);
    const nextSentCount = Number(row.sent_count || 0) + 1;
    let nextAt = recurrence ? nextRecurringTime(row.remind_at, recurrence, row.timezone) : null;
    const countExhausted = recurrence?.count && nextSentCount >= Number(recurrence.count);
    const untilExhausted = recurrence?.until && nextAt && nextAt > recurrence.until;
    if (countExhausted || untilExhausted) nextAt = null;
    if (nextAt) {
      db.prepare(`
        UPDATE user_reminders
        SET status='SCHEDULED', remind_at=?, next_attempt_at=?, sent_count=?,
            last_sent_at=?, delivery_ref=?, claim_token=NULL, claimed_by=NULL,
            lease_until=NULL, last_error=NULL, updated_at=?
        WHERE id=?
      `).run(nextAt, nextAt, nextSentCount, sent, deliveryRef && String(deliveryRef), nowSql(), reminderId);
    } else {
      db.prepare(`
        UPDATE user_reminders
        SET status='SENT', sent_count=?, last_sent_at=?, delivery_ref=?,
            claim_token=NULL, claimed_by=NULL, lease_until=NULL, next_attempt_at=NULL,
            last_error=NULL, updated_at=?
        WHERE id=?
      `).run(nextSentCount, sent, deliveryRef && String(deliveryRef), nowSql(), reminderId);
    }
    return {
      ok: true,
      reminder: hydrateReminder(db.prepare('SELECT * FROM user_reminders WHERE id=?').get(reminderId)),
      recurring: Boolean(nextAt),
      nextAt,
    };
  });
}

export function markReminderFailed(id, {
  claimToken,
  error = 'DELIVERY_FAILED',
  retryAt = null,
  unknown = false,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
} = {}) {
  const db = ensureUserReminderSchema();
  const reminderId = requiredText(id, 'id', 200);
  const token = requiredText(claimToken, 'claimToken', 200);
  return withImmediateTransaction(db, () => {
    const row = db.prepare(
      "SELECT * FROM user_reminders WHERE id=? AND status='CLAIMED' AND claim_token=?",
    ).get(reminderId, token);
    if (!row) return { ok: false, code: 'CLAIM_NOT_FOUND', message: '提醒领取已失效或已被处理' };
    const canRetry = retryAt != null && Number(row.attempts || 0) < Math.max(1, Number(maxAttempts) || DEFAULT_MAX_ATTEMPTS);
    if (canRetry) {
      const retry = isoTime(retryAt, 'retryAt');
      db.prepare(`
        UPDATE user_reminders
        SET status='SCHEDULED', next_attempt_at=?, last_error=?,
            claim_token=NULL, claimed_by=NULL, lease_until=NULL, updated_at=?
        WHERE id=?
      `).run(retry, String(error).slice(0, 800), nowSql(), reminderId);
    } else {
      const status = unknown ? USER_REMINDER_STATUS.UNKNOWN : USER_REMINDER_STATUS.FAILED;
      db.prepare(`
        UPDATE user_reminders
        SET status=?, next_attempt_at=NULL, last_error=?,
            claim_token=NULL, claimed_by=NULL, lease_until=NULL, updated_at=?
        WHERE id=?
      `).run(status, String(error).slice(0, 800), nowSql(), reminderId);
    }
    return { ok: true, reminder: hydrateReminder(db.prepare('SELECT * FROM user_reminders WHERE id=?').get(reminderId)) };
  });
}

function ownedReminder(db, { id, ownerUserId, scopeKey, actorUserId }) {
  const ownerScope = assertOwnerScope(ownerUserId, scopeKey);
  if (String(actorUserId || '') !== ownerScope.ownerUserId) {
    return { ok: false, code: 'FORBIDDEN', message: '只能管理本人的提醒' };
  }
  const row = db.prepare(
    'SELECT * FROM user_reminders WHERE id=? AND owner_user_id=? AND scope_key=?',
  ).get(requiredText(id, 'id', 200), ownerScope.ownerUserId, ownerScope.scopeKey);
  if (!row) return { ok: false, code: 'NOT_FOUND', message: '提醒不存在' };
  return { ok: true, row };
}

export function rescheduleReminder({
  id,
  ownerUserId,
  scopeKey,
  actorUserId = ownerUserId,
  remindAt,
} = {}) {
  const db = ensureUserReminderSchema();
  const owned = ownedReminder(db, { id, ownerUserId, scopeKey, actorUserId });
  if (!owned.ok) return owned;
  if (!ACTIVE_STATUSES.has(owned.row.status) || owned.row.status === USER_REMINDER_STATUS.CLAIMED) {
    return { ok: false, code: 'INVALID_STATUS', message: `当前状态 ${owned.row.status} 不能改期` };
  }
  const next = isoTime(remindAt, 'remindAt');
  db.prepare(`
    UPDATE user_reminders
    SET remind_at=?, next_attempt_at=?, status='SCHEDULED', last_error=NULL,
        completed_at=NULL, cancelled_at=NULL, updated_at=?
    WHERE id=? AND owner_user_id=? AND scope_key=?
  `).run(next, next, nowSql(), owned.row.id, ownerUserId, scopeKey);
  return { ok: true, reminder: getReminder({ id: owned.row.id, ownerUserId, scopeKey }) };
}

function closeOwnedReminder({
  id,
  ownerUserId,
  scopeKey,
  actorUserId = ownerUserId,
  status,
  timestampColumn,
}) {
  const db = ensureUserReminderSchema();
  const owned = ownedReminder(db, { id, ownerUserId, scopeKey, actorUserId });
  if (!owned.ok) return owned;
  if ([USER_REMINDER_STATUS.DONE, USER_REMINDER_STATUS.CANCELLED].includes(owned.row.status)) {
    return { ok: true, changed: false, reminder: hydrateReminder(owned.row) };
  }
  if (owned.row.status === USER_REMINDER_STATUS.CLAIMED) {
    return { ok: false, code: 'DELIVERY_IN_PROGRESS', message: '提醒正在处理中，请稍后重试' };
  }
  const ts = nowSql();
  db.prepare(`
    UPDATE user_reminders
    SET status=?, ${timestampColumn}=?, next_attempt_at=NULL, claim_token=NULL,
        claimed_by=NULL, lease_until=NULL, updated_at=?
    WHERE id=? AND owner_user_id=? AND scope_key=?
  `).run(status, ts, ts, owned.row.id, ownerUserId, scopeKey);
  return { ok: true, changed: true, reminder: getReminder({ id: owned.row.id, ownerUserId, scopeKey }) };
}

export function completeReminder(input = {}) {
  return closeOwnedReminder({
    ...input,
    status: USER_REMINDER_STATUS.DONE,
    timestampColumn: 'completed_at',
  });
}

export function cancelReminder(input = {}) {
  return closeOwnedReminder({
    ...input,
    status: USER_REMINDER_STATUS.CANCELLED,
    timestampColumn: 'cancelled_at',
  });
}

/**
 * 通用触发入口。deliver 由调用方接到企微/outbox；该函数只记录“发送方已接受”，
 * 不代表真实企微已送达或已读。
 */
export async function runDueReminderBatch({
  deliver,
  asOf = nowSql(),
  limit = 20,
  leaseMs = DEFAULT_CLAIM_LEASE_MS,
  workerId = `worker-${process.pid}`,
  retryDelayMs = 60 * 1000,
} = {}) {
  if (typeof deliver !== 'function') throw reminderError('MISSING_DELIVER', 'runDueReminderBatch 需要 deliver 回调');
  const claimed = claimDueReminders({ asOf, limit, leaseMs, workerId });
  const summary = {
    claimed: claimed.length,
    accepted: 0,
    sent: 0,
    recurringRescheduled: 0,
    retried: 0,
    failed: 0,
    unknown: 0,
    results: [],
  };
  for (const reminder of claimed) {
    try {
      const delivered = await deliver(reminder);
      if (delivered === false || delivered?.ok === false) {
        throw reminderError(delivered?.code || 'DELIVERY_REJECTED', delivered?.message || 'deliver 返回失败');
      }
      const deliveryRef = typeof delivered === 'string'
        ? delivered
        : delivered?.deliveryRef || delivered?.id || null;
      const marked = markReminderSent(reminder.id, {
        claimToken: reminder.claimToken,
        deliveryRef,
        sentAt: nowSql(),
      });
      if (marked.ok) summary.accepted += 1;
      if (marked.ok && marked.recurring) summary.recurringRescheduled += 1;
      else if (marked.ok) summary.sent += 1;
      summary.results.push({ reminderId: reminder.id, ok: marked.ok, recurring: Boolean(marked.recurring), nextAt: marked.nextAt || null });
    } catch (error) {
      const unknown = /timeout|timed out|ECONNRESET|UNKNOWN/i.test(String(error?.message || error));
      const marked = markReminderFailed(reminder.id, {
        claimToken: reminder.claimToken,
        error: error?.message || String(error),
        retryAt: new Date(Date.now() + Math.max(1000, Number(retryDelayMs) || 60000)).toISOString(),
        unknown,
      });
      if (marked.reminder?.status === USER_REMINDER_STATUS.SCHEDULED) summary.retried += 1;
      else if (unknown) summary.unknown += 1;
      else summary.failed += 1;
      summary.results.push({ reminderId: reminder.id, ok: false, code: error?.code || 'DELIVERY_FAILED', status: marked.reminder?.status });
    }
  }
  return summary;
}

function followupInput(kind, entityType, input = {}) {
  const record = input.record || {};
  const entityId = requiredText(input.entityId || input[`${entityType}Id`] || record.id, `${entityType}Id`, 240);
  const name = optionalText(
    input.entityName || input[`${entityType}Name`] || record.name || record.title || entityId,
    240,
  );
  const remindAtValue = input.remindAt
    || input.dueAt
    || input.nextFollowupAt
    || input.nextContactAt
    || record.nextFollowupAt
    || record.next_followup_at
    || record.nextContactAt
    || record.next_contact_at;
  const remindAt = isoTime(remindAtValue, 'remindAt');
  return {
    ownerUserId: input.ownerUserId,
    scopeKey: input.scopeKey,
    actorUserId: input.actorUserId || input.ownerUserId,
    idempotencyKey: input.idempotencyKey || `${kind}:${entityId}:${remindAt}`,
    kind,
    title: input.title || `${entityType === 'opportunity' ? '商机' : '联系人'}跟进：${name}`,
    content: input.content || `跟进${entityType === 'opportunity' ? '商机' : '联系人'}「${name}」`,
    entityType,
    entityId,
    remindAt,
    timezone: input.timezone,
    recurrence: input.recurrence,
    sourceTurnId: input.sourceTurnId,
    source: {
      type: `${kind}_adapter`,
      entityType,
      entityId,
      recordUpdatedAt: record.updatedAt || record.updated_at || null,
      ...(input.source || {}),
    },
  };
}

export function createOpportunityFollowupReminder(input = {}) {
  return createReminder(followupInput(
    USER_REMINDER_KIND.OPPORTUNITY_FOLLOWUP,
    'opportunity',
    input,
  ));
}

export function createContactFollowupReminder(input = {}) {
  return createReminder(followupInput(
    USER_REMINDER_KIND.CONTACT_FOLLOWUP,
    'contact',
    input,
  ));
}

export function createFollowupReminderFromRecord(input = {}) {
  const entityType = String(input.entityType || input.record?.entityType || '').toLowerCase();
  if (entityType === 'opportunity') return createOpportunityFollowupReminder(input);
  if (entityType === 'contact' || entityType === 'person') return createContactFollowupReminder(input);
  throw reminderError('INVALID_ENTITY_TYPE', 'entityType 仅支持 opportunity/contact');
}

/** 供 outbox/通知模板使用的稳定数据形状，不负责实际外发。 */
export function reminderNotificationPayload(reminder) {
  return {
    event: 'user_reminder.due',
    recipientUserId: reminder.ownerUserId,
    dedupeKey: `user-reminder:${reminder.id}:${reminder.remindAt}`,
    payload: {
      reminderId: reminder.id,
      kind: reminder.kind,
      title: reminder.title,
      content: reminder.content,
      remindAt: reminder.remindAt,
      timezone: reminder.timezone,
      entityType: reminder.entityType,
      entityId: reminder.entityId,
    },
  };
}

export function __resetUserRemindersForTest() {
  const db = ensureUserReminderSchema();
  db.exec('DELETE FROM user_reminders;');
}
