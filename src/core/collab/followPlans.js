/**
 * 独立跟进计划（H03/G08）。
 *
 * 跟进计划不是商机字段的历史快照，也不是一条普通跟进文本。它有自己的身份、
 * 状态、完成结果和改期历史；创建计划时同步建立 user_reminders 记录，由现有提醒
 * worker 负责后续投递。
 *
 * 权限口径：
 * - 普通用户只能读写本人计划；
 * - 管理员（level >= 100 或 roleCode=admin）可查看和协助办理同租户计划；
 * - 所有查询都绑定 tenant_id，跨租户不可见。
 *
 * 写操作统一要求 requestId。同 plan + requestId 重放原结果，同键不同内容返回
 * REQUEST_ID_CONFLICT。
 */
import { createHash } from 'node:crypto';
import { execWithBusyRetry } from '../conv/db.js';
import {
  cancelReminder,
  completeReminder,
  createReminder,
  ensureUserReminderSchema,
  USER_REMINDER_KIND,
} from '../reminders/userReminders.js';
import { ensureCollab, nowSql, uid } from './schema.js';

export const FOLLOW_PLAN_STATUS = Object.freeze({
  SCHEDULED: 'SCHEDULED',
  DONE: 'DONE',
  CANCELLED: 'CANCELLED',
});

export const FOLLOW_PLAN_GROUP = Object.freeze({
  OVERDUE: 'overdue',
  TODAY: 'today',
  UPCOMING: 'upcoming',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
});

const ACTIVE_STATUSES = new Set([FOLLOW_PLAN_STATUS.SCHEDULED]);
const ALL_STATUSES = new Set(Object.values(FOLLOW_PLAN_STATUS));
const DEFAULT_TIMEZONE = process.env.BOT_TIMEZONE || 'Asia/Shanghai';
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

let ensured = false;

function planError(code, message, extra = {}) {
  return Object.assign(new Error(message || code), { code, extra });
}

function fail(error) {
  return {
    ok: false,
    code: error?.code || 'INTERNAL_ERROR',
    message: error?.message || '跟进计划操作失败',
    ...(error?.extra || {}),
  };
}

function requiredText(value, field, maxLength = 4000) {
  const text = String(value ?? '').trim();
  if (!text) throw planError('MISSING_REQUIRED', `${field} 不能为空`);
  if (text.length > maxLength) throw planError('INVALID_INPUT', `${field} 过长`);
  return text;
}

function optionalText(value, maxLength = 4000) {
  const text = String(value ?? '').trim();
  if (text.length > maxLength) throw planError('INVALID_INPUT', '文本过长');
  return text;
}

function optionalId(value, field, maxLength = 240) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) {
    throw planError('INVALID_INPUT', `${field} 无效`);
  }
  return text;
}

function isoTime(value, field = 'remindAt') {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw planError('INVALID_TIME', `${field} 不是有效时间`);
  return date.toISOString();
}

function validTimezone(value) {
  const timezone = String(value || DEFAULT_TIMEZONE).trim();
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
    return timezone;
  } catch {
    throw planError('INVALID_TIMEZONE', `无效时区：${timezone}`);
  }
}

function parseJson(value, fallback = null) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function safeJson(value) {
  try {
    return JSON.stringify(value ?? null);
  } catch {
    throw planError('INVALID_INPUT', '扩展数据不能序列化');
  }
}

function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function isAdmin(user) {
  return Number(user?.level || 0) >= 100
    || ['admin', 'super_admin'].includes(String(user?.roleCode || user?.role || '').toLowerCase());
}

function actorContext(user) {
  const userid = String(user?.userid || user?.userId || user?.id || '').trim();
  if (!userid) throw planError('UNAUTHENTICATED', '缺少已认证用户');
  const tenantId = String(user?.tenantId || user?.tenant || 'demo').trim() || 'demo';
  return {
    userid,
    tenantId,
    scopeKey: `single:${userid}`,
    roleCode: String(user?.roleCode || user?.role || '').trim().toLowerCase(),
    level: Number(user?.level || 0),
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

export function ensureFollowPlanSchema() {
  const db = ensureCollab();
  if (ensured) return db;
  execWithBusyRetry(db, `
    CREATE TABLE IF NOT EXISTS workspace_follow_plans (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'demo',
      owner_user_id TEXT NOT NULL,
      created_by_user_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      entity_type TEXT,
      entity_id TEXT,
      remind_at TEXT NOT NULL,
      timezone TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'SCHEDULED',
      result TEXT,
      source_json TEXT,
      linked_reminder_id TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      cancelled_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_workspace_follow_plan_request
      ON workspace_follow_plans(tenant_id, owner_user_id, idempotency_key);
    CREATE INDEX IF NOT EXISTS idx_workspace_follow_plan_owner
      ON workspace_follow_plans(tenant_id, owner_user_id, status, remind_at);
    CREATE INDEX IF NOT EXISTS idx_workspace_follow_plan_entity
      ON workspace_follow_plans(tenant_id, entity_type, entity_id, remind_at);

    CREATE TABLE IF NOT EXISTS workspace_follow_plan_events (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      actor_user_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT,
      before_json TEXT,
      after_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_workspace_follow_plan_actor_request
      ON workspace_follow_plan_events(tenant_id, actor_user_id, request_id);
    CREATE INDEX IF NOT EXISTS idx_workspace_follow_plan_event
      ON workspace_follow_plan_events(plan_id, created_at);
  `);
  ensured = true;
  return db;
}

function hydratePlan(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    ownerUserId: row.owner_user_id,
    createdByUserId: row.created_by_user_id,
    scopeKey: row.scope_key,
    title: row.title,
    description: row.description || '',
    entityType: row.entity_type || null,
    entityId: row.entity_id || null,
    remindAt: row.remind_at,
    timezone: row.timezone,
    status: row.status,
    result: row.result || null,
    source: parseJson(row.source_json, null),
    linkedReminderId: row.linked_reminder_id || null,
    revision: Number(row.revision || 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at || null,
    cancelledAt: row.cancelled_at || null,
  };
}

function normalizeStatusFilter(status) {
  if (status == null || status === '') return null;
  const values = Array.isArray(status) ? status : String(status).split(',');
  const normalized = values.map((value) => String(value).trim().toUpperCase()).filter(Boolean);
  const invalid = normalized.find((value) => !ALL_STATUSES.has(value));
  if (invalid) throw planError('INVALID_STATUS', `不支持的跟进计划状态：${invalid}`);
  return normalized.length ? [...new Set(normalized)] : null;
}

function planRowById(db, id, tenantId) {
  return db.prepare(
    'SELECT * FROM workspace_follow_plans WHERE id=? AND tenant_id=?',
  ).get(requiredText(id, 'planId', 200), tenantId);
}

function assertPlanAccess(actor, row) {
  if (!row) throw planError('NOT_FOUND', '跟进计划不存在');
  if (row.tenant_id !== actor.tenantId) throw planError('NOT_FOUND', '跟进计划不存在');
  if (!isAdmin(actor) && row.owner_user_id !== actor.userid) {
    throw planError('FORBIDDEN', '只能查看或办理本人的跟进计划');
  }
  return row;
}

function requestHash(action, payload) {
  return hash([action, payload]);
}

function eventReplay(db, actor, planId, requestId, expectedHash, row) {
  const event = db.prepare(
    `SELECT * FROM workspace_follow_plan_events
     WHERE tenant_id=? AND actor_user_id=? AND request_id=?`,
  ).get(actor.tenantId, actor.userid, requestId);
  if (!event) return null;
  if (event.plan_id !== planId || event.request_hash !== expectedHash) {
    throw planError('REQUEST_ID_CONFLICT', '同一请求号已用于不同的计划操作');
  }
  return { ok: true, replayed: true, plan: hydratePlan(row) };
}

function appendEvent(db, {
  actor, planId, eventType, requestId, requestHashValue,
  fromStatus, toStatus, before, after,
}) {
  db.prepare(`
    INSERT INTO workspace_follow_plan_events (
      id, tenant_id, plan_id, actor_user_id, event_type, request_id,
      request_hash, from_status, to_status, before_json, after_json, created_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    uid('fpe'),
    actor.tenantId,
    planId,
    actor.userid,
    eventType,
    requestId,
    requestHashValue,
    fromStatus || null,
    toStatus,
    safeJson(before || null),
    safeJson(after || null),
    nowSql(),
  );
}

function reminderKindFor(entityType) {
  if (entityType === 'opportunity') return USER_REMINDER_KIND.OPPORTUNITY_FOLLOWUP;
  if (entityType === 'contact' || entityType === 'person') return USER_REMINDER_KIND.CONTACT_FOLLOWUP;
  return USER_REMINDER_KIND.MEMO;
}

function createLinkedReminder({
  ownerUserId,
  scopeKey,
  planId,
  idempotencyKey,
  title,
  description,
  entityType,
  entityId,
  remindAt,
  timezone,
  source,
}) {
  return createReminder({
    ownerUserId,
    scopeKey,
    actorUserId: ownerUserId,
    idempotencyKey,
    kind: reminderKindFor(entityType),
    title,
    content: description || `跟进计划：${title}`,
    entityType,
    entityId,
    remindAt,
    timezone,
    source: {
      type: 'workspace_follow_plan',
      planId,
      ...source,
    },
  }).reminder;
}

/**
 * 创建独立跟进计划。
 *
 * @returns {{ok:true,created:boolean,replayed?:boolean,plan:object}|{ok:false,code,message}}
 */
export function createFollowPlan(user, input = {}) {
  try {
    const actor = actorContext(user);
    const db = ensureFollowPlanSchema();
    ensureUserReminderSchema();

    const requestedOwner = optionalId(input.ownerUserId || input.ownerUserid, 'ownerUserId', 200);
    const ownerUserId = requestedOwner || actor.userid;
    if (!isAdmin(actor) && ownerUserId !== actor.userid) {
      throw planError('FORBIDDEN', '普通用户只能创建本人的跟进计划');
    }

    const requestId = requiredText(
      input.requestId || input.idempotencyKey,
      'requestId',
      300,
    );
    const title = requiredText(input.title, 'title', 240);
    const description = optionalText(input.description ?? input.content ?? input.note);
    const remindAt = isoTime(
      input.remindAt ?? input.dueAt ?? input.nextFollowupAt,
      'remindAt',
    );
    const timezone = validTimezone(input.timezone);
    const entityType = optionalText(input.entityType, 80).toLowerCase() || null;
    const entityId = optionalId(input.entityId, 'entityId');
    if (Boolean(entityType) !== Boolean(entityId)) {
      throw planError('INVALID_ENTITY', 'entityType 与 entityId 必须同时提供');
    }
    const source = input.source && typeof input.source === 'object' ? input.source : null;
    const normalized = {
      tenantId: actor.tenantId,
      ownerUserId,
      title,
      description,
      entityType,
      entityId,
      remindAt,
      timezone,
      source,
    };
    const idempotencyHash = hash(['follow-plan.create', normalized]);
    const ownerScope = `single:${ownerUserId}`;

    const result = withImmediateTransaction(db, () => {
      const existing = db.prepare(`
        SELECT * FROM workspace_follow_plans
        WHERE tenant_id=? AND owner_user_id=? AND idempotency_key=?
      `).get(actor.tenantId, ownerUserId, requestId);
      if (existing) {
        if (existing.request_hash !== idempotencyHash) {
          throw planError('REQUEST_ID_CONFLICT', '同一请求号已用于不同的跟进计划');
        }
        return { created: false, replayed: true, row: existing };
      }

      const planId = uid('fp');
      const ts = nowSql();
      db.prepare(`
        INSERT INTO workspace_follow_plans (
          id, tenant_id, owner_user_id, created_by_user_id, scope_key,
          idempotency_key, request_hash, title, description, entity_type,
          entity_id, remind_at, timezone, status, result, source_json,
          linked_reminder_id, revision, created_at, updated_at,
          completed_at, cancelled_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'SCHEDULED',NULL,?,?,1,?,?,NULL,NULL)
      `).run(
        planId,
        actor.tenantId,
        ownerUserId,
        actor.userid,
        ownerScope,
        requestId,
        idempotencyHash,
        title,
        description,
        entityType,
        entityId,
        remindAt,
        timezone,
        source ? safeJson(source) : null,
        null,
        ts,
        ts,
      );

      const reminder = createLinkedReminder({
        ownerUserId,
        scopeKey: ownerScope,
        planId,
        idempotencyKey: `follow-plan:${planId}:v1`,
        title,
        description,
        entityType,
        entityId,
        remindAt,
        timezone,
        source,
      });
      db.prepare(
        'UPDATE workspace_follow_plans SET linked_reminder_id=?, updated_at=? WHERE id=?',
      ).run(reminder.id, ts, planId);

      appendEvent(db, {
        actor,
        planId,
        eventType: 'created',
        requestId,
        requestHashValue: idempotencyHash,
        fromStatus: null,
        toStatus: FOLLOW_PLAN_STATUS.SCHEDULED,
        before: null,
        after: normalized,
      });
      return {
        created: true,
        row: db.prepare('SELECT * FROM workspace_follow_plans WHERE id=?').get(planId),
      };
    });

    return {
      ok: true,
      created: result.created,
      ...(result.replayed ? { replayed: true } : {}),
      plan: hydratePlan(result.row),
    };
  } catch (error) {
    return fail(error);
  }
}

export function getFollowPlan(user, planId) {
  try {
    const actor = actorContext(user);
    const db = ensureFollowPlanSchema();
    const row = planRowById(db, planId, actor.tenantId);
    assertPlanAccess(actor, row);
    return { ok: true, plan: hydratePlan(row) };
  } catch (error) {
    return fail(error);
  }
}

function dateKey(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]),
  );
  return `${values.year}-${values.month}-${values.day}`;
}

function classifyPlan(plan, now, defaultTimezone) {
  if (plan.status === FOLLOW_PLAN_STATUS.DONE) return FOLLOW_PLAN_GROUP.COMPLETED;
  if (plan.status === FOLLOW_PLAN_STATUS.CANCELLED) return FOLLOW_PLAN_GROUP.CANCELLED;
  const targetDate = dateKey(new Date(plan.remindAt), plan.timezone || defaultTimezone);
  const today = dateKey(now, defaultTimezone);
  if (targetDate < today) return FOLLOW_PLAN_GROUP.OVERDUE;
  if (targetDate === today) return FOLLOW_PLAN_GROUP.TODAY;
  return FOLLOW_PLAN_GROUP.UPCOMING;
}

/**
 * 列表默认按逾期、今天、未来、已完成、已取消分组。
 * 普通用户即使传入 ownerUserId=他人也返回 FORBIDDEN；管理员可查全租户。
 */
export function listFollowPlans(user, {
  ownerUserId = null,
  entityType = null,
  entityId = null,
  status = null,
  from = null,
  to = null,
  group = null,
  limit = DEFAULT_LIMIT,
  offset = 0,
  now = new Date(),
  timezone = DEFAULT_TIMEZONE,
} = {}) {
  try {
    const actor = actorContext(user);
    const db = ensureFollowPlanSchema();
    const requestedOwner = optionalId(ownerUserId, 'ownerUserId', 200);
    if (requestedOwner && !isAdmin(actor) && requestedOwner !== actor.userid) {
      throw planError('FORBIDDEN', '普通用户只能查看本人的跟进计划');
    }
    const statuses = normalizeStatusFilter(status);
    const clauses = ['tenant_id=?'];
    const params = [actor.tenantId];
    if (requestedOwner) {
      clauses.push('owner_user_id=?');
      params.push(requestedOwner);
    } else if (!isAdmin(actor)) {
      clauses.push('owner_user_id=?');
      params.push(actor.userid);
    }
    const normalizedEntityType = optionalText(entityType, 80).toLowerCase() || null;
    const normalizedEntityId = optionalId(entityId, 'entityId');
    if (normalizedEntityType) {
      clauses.push('entity_type=?');
      params.push(normalizedEntityType);
    }
    if (normalizedEntityId) {
      clauses.push('entity_id=?');
      params.push(normalizedEntityId);
    }
    if (statuses) {
      clauses.push(`status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
    }
    if (from != null) {
      clauses.push('remind_at>=?');
      params.push(isoTime(from, 'from'));
    }
    if (to != null) {
      clauses.push('remind_at<=?');
      params.push(isoTime(to, 'to'));
    }
    const rows = db.prepare(`
      SELECT * FROM workspace_follow_plans
      WHERE ${clauses.join(' AND ')}
      ORDER BY remind_at ASC, created_at ASC
      LIMIT 2000
    `).all(...params);
    const tz = validTimezone(timezone);
    const asOf = now instanceof Date ? now : new Date(now);
    if (!Number.isFinite(asOf.getTime())) throw planError('INVALID_TIME', 'now 不是有效时间');
    const grouped = Object.fromEntries(
      Object.values(FOLLOW_PLAN_GROUP).map((key) => [key, []]),
    );
    for (const row of rows) {
      const plan = hydratePlan(row);
      grouped[classifyPlan(plan, asOf, tz)].push(plan);
    }
    const selectedGroup = group == null || group === ''
      ? null
      : String(group).trim().toLowerCase();
    if (selectedGroup && !Object.values(FOLLOW_PLAN_GROUP).includes(selectedGroup)) {
      throw planError('INVALID_GROUP', `不支持的跟进计划分组：${selectedGroup}`);
    }
    const allItems = selectedGroup ? grouped[selectedGroup] : rows.map(hydratePlan);
    const safeOffset = Math.max(0, Number(offset) || 0);
    const safeLimit = Math.min(MAX_LIMIT, Math.max(1, Number(limit) || DEFAULT_LIMIT));
    const items = allItems.slice(safeOffset, safeOffset + safeLimit);
    const counts = Object.fromEntries(
      Object.entries(grouped).map(([key, values]) => [key, values.length]),
    );
    counts.all = rows.length;
    return {
      ok: true,
      items,
      groups: grouped,
      counts,
      page: { limit: safeLimit, offset: safeOffset, total: allItems.length },
      asOf: asOf.toISOString(),
      timezone: tz,
    };
  } catch (error) {
    return fail(error);
  }
}

function mutationInput(planId, action, requestId, payload = {}) {
  const rid = requiredText(requestId, 'requestId', 300);
  return {
    requestId: rid,
    requestHash: requestHashValueFor(action, { planId, ...payload }),
  };
}

function requestHashValueFor(action, payload) {
  return hash([action, payload]);
}

function ensureMutableStatus(row) {
  if (!ACTIVE_STATUSES.has(row.status)) {
    throw planError('INVALID_STATUS', `当前状态 ${row.status} 不能办理`);
  }
}

function runReminderMutation(result, code = 'REMINDER_OPERATION_FAILED') {
  if (!result?.ok) {
    throw planError(
      result?.code || code,
      result?.message || '关联提醒操作失败',
    );
  }
  return result;
}

export function completeFollowPlan(user, planId, {
  result,
  requestId,
} = {}) {
  try {
    const actor = actorContext(user);
    const db = ensureFollowPlanSchema();
    ensureUserReminderSchema();
    const resultText = requiredText(result, 'result');
    const mutation = mutationInput(planId, 'complete', requestId, { result: resultText });

    const plan = withImmediateTransaction(db, () => {
      const row = assertPlanAccess(actor, planRowById(db, planId, actor.tenantId));
      const replay = eventReplay(
        db,
        actor,
        row.id,
        mutation.requestId,
        mutation.requestHash,
        row,
      );
      if (replay) return replay;
      ensureMutableStatus(row);

      if (row.linked_reminder_id) {
        runReminderMutation(completeReminder({
          id: row.linked_reminder_id,
          ownerUserId: row.owner_user_id,
          scopeKey: row.scope_key,
          actorUserId: row.owner_user_id,
        }));
      }
      const ts = nowSql();
      db.prepare(`
        UPDATE workspace_follow_plans
        SET status='DONE', result=?, completed_at=?, cancelled_at=NULL,
            revision=revision+1, updated_at=?
        WHERE id=? AND tenant_id=?
      `).run(resultText, ts, ts, row.id, actor.tenantId);
      const updated = planRowById(db, row.id, actor.tenantId);
      appendEvent(db, {
        actor,
        planId: row.id,
        eventType: 'completed',
        requestId: mutation.requestId,
        requestHashValue: mutation.requestHash,
        fromStatus: row.status,
        toStatus: updated.status,
        before: {
          status: row.status,
          remindAt: row.remind_at,
          result: row.result || null,
        },
        after: {
          status: updated.status,
          remindAt: updated.remind_at,
          result: updated.result,
          completedAt: updated.completed_at,
        },
      });
      return { ok: true, replayed: false, plan: hydratePlan(updated) };
    });
    return plan;
  } catch (error) {
    return fail(error);
  }
}

export function rescheduleFollowPlan(user, planId, {
  remindAt,
  timezone = null,
  requestId,
} = {}) {
  try {
    const actor = actorContext(user);
    const db = ensureFollowPlanSchema();
    ensureUserReminderSchema();
    const nextRemindAt = isoTime(remindAt, 'remindAt');
    const nextTimezone = validTimezone(timezone || DEFAULT_TIMEZONE);
    const mutation = mutationInput(planId, 'reschedule', requestId, {
      remindAt: nextRemindAt,
      timezone: nextTimezone,
    });

    const plan = withImmediateTransaction(db, () => {
      const row = assertPlanAccess(actor, planRowById(db, planId, actor.tenantId));
      const replay = eventReplay(
        db,
        actor,
        row.id,
        mutation.requestId,
        mutation.requestHash,
        row,
      );
      if (replay) return replay;
      ensureMutableStatus(row);

      if (row.linked_reminder_id) {
        runReminderMutation(cancelReminder({
          id: row.linked_reminder_id,
          ownerUserId: row.owner_user_id,
          scopeKey: row.scope_key,
          actorUserId: row.owner_user_id,
        }));
      }
      const nextRevision = Number(row.revision || 1) + 1;
      const reminder = createLinkedReminder({
        ownerUserId: row.owner_user_id,
        scopeKey: row.scope_key,
        planId: row.id,
        idempotencyKey: `follow-plan:${row.id}:v${nextRevision}`,
        title: row.title,
        description: row.description,
        entityType: row.entity_type,
        entityId: row.entity_id,
        remindAt: nextRemindAt,
        timezone: nextTimezone,
        source: parseJson(row.source_json, null),
      });
      const ts = nowSql();
      db.prepare(`
        UPDATE workspace_follow_plans
        SET remind_at=?, timezone=?, status='SCHEDULED', linked_reminder_id=?,
            revision=revision+1, updated_at=?
        WHERE id=? AND tenant_id=?
      `).run(nextRemindAt, nextTimezone, reminder.id, ts, row.id, actor.tenantId);
      const updated = planRowById(db, row.id, actor.tenantId);
      appendEvent(db, {
        actor,
        planId: row.id,
        eventType: 'rescheduled',
        requestId: mutation.requestId,
        requestHashValue: mutation.requestHash,
        fromStatus: row.status,
        toStatus: updated.status,
        before: { remindAt: row.remind_at, timezone: row.timezone },
        after: { remindAt: updated.remind_at, timezone: updated.timezone },
      });
      return { ok: true, replayed: false, plan: hydratePlan(updated) };
    });
    return plan;
  } catch (error) {
    return fail(error);
  }
}

export function cancelFollowPlan(user, planId, {
  reason = '',
  requestId,
} = {}) {
  try {
    const actor = actorContext(user);
    const db = ensureFollowPlanSchema();
    ensureUserReminderSchema();
    const cancelReason = optionalText(reason, 1000);
    const mutation = mutationInput(planId, 'cancel', requestId, { reason: cancelReason });

    const plan = withImmediateTransaction(db, () => {
      const row = assertPlanAccess(actor, planRowById(db, planId, actor.tenantId));
      const replay = eventReplay(
        db,
        actor,
        row.id,
        mutation.requestId,
        mutation.requestHash,
        row,
      );
      if (replay) return replay;
      ensureMutableStatus(row);

      if (row.linked_reminder_id) {
        runReminderMutation(cancelReminder({
          id: row.linked_reminder_id,
          ownerUserId: row.owner_user_id,
          scopeKey: row.scope_key,
          actorUserId: row.owner_user_id,
        }));
      }
      const ts = nowSql();
      db.prepare(`
        UPDATE workspace_follow_plans
        SET status='CANCELLED', cancelled_at=?, revision=revision+1, updated_at=?
        WHERE id=? AND tenant_id=?
      `).run(ts, ts, row.id, actor.tenantId);
      const updated = planRowById(db, row.id, actor.tenantId);
      appendEvent(db, {
        actor,
        planId: row.id,
        eventType: 'cancelled',
        requestId: mutation.requestId,
        requestHashValue: mutation.requestHash,
        fromStatus: row.status,
        toStatus: updated.status,
        before: { status: row.status, remindAt: row.remind_at },
        after: { status: updated.status, cancelledAt: updated.cancelled_at, reason: cancelReason || null },
      });
      return { ok: true, replayed: false, plan: hydratePlan(updated) };
    });
    return plan;
  } catch (error) {
    return fail(error);
  }
}

export function listFollowPlanHistory(user, planId) {
  try {
    const actor = actorContext(user);
    const db = ensureFollowPlanSchema();
    const row = assertPlanAccess(actor, planRowById(db, planId, actor.tenantId));
    const items = db.prepare(`
      SELECT * FROM workspace_follow_plan_events
      WHERE plan_id=? AND tenant_id=?
      ORDER BY created_at ASC, id ASC
    `).all(row.id, actor.tenantId).map((event) => ({
      id: event.id,
      eventType: event.event_type,
      requestId: event.request_id,
      actorUserId: event.actor_user_id,
      fromStatus: event.from_status || null,
      toStatus: event.to_status,
      before: parseJson(event.before_json, null),
      after: parseJson(event.after_json, null),
      createdAt: event.created_at,
    }));
    return { ok: true, items };
  } catch (error) {
    return fail(error);
  }
}

/** API 接入时可直接作为稳定别名。 */
export const createPlan = createFollowPlan;
export const listPlans = listFollowPlans;
export const getPlan = getFollowPlan;
export const completePlan = completeFollowPlan;
export const reschedulePlan = rescheduleFollowPlan;
export const cancelPlan = cancelFollowPlan;

export function __resetFollowPlansForTest() {
  const db = ensureFollowPlanSchema();
  db.exec('DELETE FROM workspace_follow_plan_events; DELETE FROM workspace_follow_plans;');
}
