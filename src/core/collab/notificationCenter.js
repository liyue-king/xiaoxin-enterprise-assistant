/**
 * 站内通知中心与协作收件箱（H04/H05）。
 *
 * 边界约定：
 * - workspace_notifications 表示站内消息；
 * - workspace_notification_reads 只表示某个接收人是否打开过；
 * - outbox.status/sent_at 只表示外部渠道投递状态；
 * - markNotificationRead 永不修改 outbox。
 *
 * H04 的“待我审批”和“我发起”只映射已有 change_drafts、stage_handoffs。
 * 当前没有明确的 @我 / 抄送我数据源时返回 SOURCE_NOT_AVAILABLE，不用任务数量冒充。
 */
import { randomUUID } from 'node:crypto';
import { legacyWorkspacePath, objectDeepLink } from '../workbenchLinks.js';
import { execWithBusyRetry } from '../conv/db.js';
import { listPending } from './changeDraft.js';
import { ensureCollab, nowSql, uid } from './schema.js';
import { canApproveHandoff } from './stageHandoff.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const DEFAULT_TENANT = 'demo';
const TYPE_PATTERN = /^[a-z0-9_.:-]{1,80}$/;

let ensured = false;

function notificationError(code, message, extra = {}) {
  return Object.assign(new Error(message || code), { code, extra });
}

function fail(error) {
  return {
    ok: false,
    code: error?.code || 'INTERNAL_ERROR',
    message: error?.message || '通知操作失败',
    ...(error?.extra || {}),
  };
}

function requiredText(value, field, maxLength = 4000) {
  const text = String(value ?? '').trim();
  if (!text) throw notificationError('MISSING_REQUIRED', `${field} 不能为空`);
  if (text.length > maxLength) throw notificationError('INVALID_INPUT', `${field} 过长`);
  return text;
}

function optionalText(value, maxLength = 4000) {
  const text = String(value ?? '').trim();
  if (text.length > maxLength) throw notificationError('INVALID_INPUT', '文本过长');
  return text;
}

function optionalId(value, field, maxLength = 240) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) {
    throw notificationError('INVALID_INPUT', `${field} 无效`);
  }
  return text;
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
    throw notificationError('INVALID_INPUT', '扩展数据不能序列化');
  }
}

function actorContext(user) {
  const userid = String(user?.userid || user?.userId || user?.id || '').trim();
  if (!userid) throw notificationError('UNAUTHENTICATED', '缺少已认证用户');
  return {
    userid,
    tenantId: String(user?.tenantId || user?.tenant || DEFAULT_TENANT).trim() || DEFAULT_TENANT,
    roleCode: String(user?.roleCode || user?.role || '').trim().toLowerCase(),
    level: Number(user?.level || 0),
  };
}

function normalizedType(value) {
  if (value == null || value === '') return null;
  const type = String(value).trim().toLowerCase();
  if (!TYPE_PATTERN.test(type)) {
    throw notificationError('INVALID_TYPE', `不支持的通知类型：${type}`);
  }
  return type;
}

function normalizedTypes(value) {
  if (value == null || value === '' || value === 'all') return null;
  const values = Array.isArray(value) ? value : String(value).split(',');
  const types = values.map(normalizedType).filter(Boolean);
  return types.length ? [...new Set(types)] : null;
}

function safeInternalLink(value) {
  const link = String(value ?? '').trim();
  if (!link || link.length > 600) return null;
  if (!link.startsWith('/') || link.startsWith('//')) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(link)) return null;
  if (!(
    link.startsWith('/workspace-v2')
    || link.startsWith('/m/workspace-v2')
    || link.startsWith('/?')
  )) return null;
  return link;
}

function deepLinkFor({ deepLink, entityType, entityId }) {
  const explicit = safeInternalLink(deepLink);
  if (explicit && explicit !== '/workspace-v2#/home') {
    return legacyWorkspacePath(explicit) || explicit;
  }
  if (entityType && entityId) {
    const link = objectDeepLink({ objectType: entityType, id: entityId });
    if (link?.path) return link.path;
  }
  return explicit ? (legacyWorkspacePath(explicit) || explicit) : '/workspace-v2#/home';
}

export function ensureNotificationSchema() {
  const db = ensureCollab();
  if (ensured) return db;
  execWithBusyRetry(db, `
    CREATE TABLE IF NOT EXISTS workspace_notifications (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'demo',
      recipient_user_id TEXT NOT NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      entity_type TEXT,
      entity_id TEXT,
      source_type TEXT NOT NULL,
      source_id TEXT,
      outbox_id TEXT,
      deep_link TEXT NOT NULL,
      payload_json TEXT,
      dedupe_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_workspace_notification_dedupe
      ON workspace_notifications(tenant_id, recipient_user_id, dedupe_key);
    CREATE INDEX IF NOT EXISTS idx_workspace_notification_recipient
      ON workspace_notifications(tenant_id, recipient_user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_workspace_notification_type
      ON workspace_notifications(tenant_id, recipient_user_id, type, created_at);
    CREATE INDEX IF NOT EXISTS idx_workspace_notification_outbox
      ON workspace_notifications(outbox_id);

    CREATE TABLE IF NOT EXISTS workspace_notification_reads (
      notification_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      read_at TEXT NOT NULL,
      PRIMARY KEY (notification_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_notification_read_user
      ON workspace_notification_reads(tenant_id, user_id, read_at);
  `);
  ensured = true;
  return db;
}

function hydrateNotification(row) {
  if (!row) return null;
  const externalState = row.outbox_id
    ? String(row.outbox_status || 'UNKNOWN')
    : 'NOT_QUEUED';
  const payload = parseJson(row.payload_json, null);
  const payloadDraftId = payload && typeof payload === 'object' ? payload.draftId : null;
  const deepLink = row.deep_link === '/workspace-v2#/home' && payloadDraftId
    ? deepLinkFor({ entityType: 'change_draft', entityId: payloadDraftId })
    : row.deep_link;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    recipientUserId: row.recipient_user_id,
    type: row.type,
    title: row.title,
    summary: row.summary || '',
    entityType: row.entity_type || null,
    entityId: row.entity_id || null,
    sourceType: row.source_type,
    sourceId: row.source_id || null,
    deepLink,
    payload,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    readAt: row.read_at || null,
    unread: !row.read_at,
    externalDelivery: {
      state: externalState,
      attempts: row.outbox_id ? Number(row.outbox_attempts || 0) : 0,
      deliveredAt: row.outbox_sent_at || null,
    },
  };
}

function notificationSelectSql(whereClause = '') {
  return `
    SELECT
      n.*,
      r.read_at,
      o.status AS outbox_status,
      o.attempts AS outbox_attempts,
      o.sent_at AS outbox_sent_at
    FROM workspace_notifications n
    LEFT JOIN workspace_notification_reads r
      ON r.notification_id=n.id AND r.user_id=n.recipient_user_id AND r.tenant_id=n.tenant_id
    LEFT JOIN outbox o ON o.id=n.outbox_id
    ${whereClause}
  `;
}

/**
 * 内部创建站内通知。sourceId/dedupeKey 用于业务事件幂等；不要对外暴露任意
 * recipientUserId 的写入接口，服务端应从已认证事件或 outbox 推导接收人。
 */
export function createNotification(input = {}) {
  try {
    const db = ensureNotificationSchema();
    const tenantId = String(input.tenantId || DEFAULT_TENANT).trim() || DEFAULT_TENANT;
    const recipientUserId = requiredText(
      input.recipientUserId || input.recipientUserid,
      'recipientUserId',
      200,
    );
    const type = normalizedType(input.type);
    if (!type) throw notificationError('INVALID_TYPE', 'type 不能为空');
    const payload = input.payload == null ? null : input.payload;
    const title = requiredText(safeOutboxSummary(input.title, payload), 'title', 240);
    const summary = optionalText(safeOutboxSummary(input.summary, payload), 4000);
    const entityType = optionalText(input.entityType, 80).toLowerCase() || null;
    const entityId = optionalId(input.entityId, 'entityId');
    const sourceType = normalizedType(input.sourceType || 'system');
    const sourceId = optionalId(input.sourceId, 'sourceId', 240);
    const outboxId = optionalId(input.outboxId, 'outboxId', 240);
    if (outboxId) {
      const outbox = db.prepare(
        'SELECT * FROM outbox WHERE id=?',
      ).get(outboxId);
      if (!outbox) throw notificationError('OUTBOX_NOT_FOUND', '关联的 outbox 不存在');
      if (outbox.recipient_user_id && outbox.recipient_user_id !== recipientUserId) {
        throw notificationError('OUTBOX_RECIPIENT_MISMATCH', 'outbox 接收人与通知接收人不一致');
      }
    }
    const dedupeKey = optionalText(
      input.dedupeKey
        || (sourceType && sourceId ? `${sourceType}:${sourceId}:${type}` : null)
        || `notification:${randomUUID()}`,
      300,
    );
    const deepLink = deepLinkFor({
      deepLink: input.deepLink,
      entityType,
      entityId,
    });
    const ts = nowSql();
    const id = uid('ntf');
    const inserted = db.prepare(`
      INSERT INTO workspace_notifications (
        id, tenant_id, recipient_user_id, type, title, summary,
        entity_type, entity_id, source_type, source_id, outbox_id,
        deep_link, payload_json, dedupe_key, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(tenant_id, recipient_user_id, dedupe_key) DO NOTHING
    `).run(
      id,
      tenantId,
      recipientUserId,
      type,
      title,
      summary,
      entityType,
      entityId,
      sourceType,
      sourceId,
      outboxId,
      deepLink,
      payload == null ? null : safeJson(payload),
      dedupeKey,
      ts,
      ts,
    );
    const row = db.prepare(notificationSelectSql(
      'WHERE n.tenant_id=? AND n.recipient_user_id=? AND n.dedupe_key=?',
    )).get(tenantId, recipientUserId, dedupeKey);
    return {
      ok: true,
      created: Number(inserted.changes) > 0,
      notification: hydrateNotification(row),
    };
  } catch (error) {
    return fail(error);
  }
}

function notificationEventType(event) {
  const name = String(event || '').toLowerCase();
  if (name.includes('reminder') || name.includes('follow')) return 'followup_reminder';
  if (name.includes('handoff')) return 'handoff';
  if (name.includes('extension') || name.includes('approval') || name.includes('confirm')) {
    return 'approval';
  }
  if (name.includes('contract') || name.includes('receipt')) return 'finance';
  if (name.includes('task')) return 'task';
  return 'system';
}

function safeOutboxSummary(text, payload) {
  const summary = String(text || '');
  const containsAmountKey = Object.keys(payload || {}).some((key) => (
    /^(amount|amountFen|amount_fen|price|quote|contractAmount)$/i.test(key)
  ));
  const containsVisibleAmount = /[¥￥]|(?:金额|报价|合同额)[:：]?\s*\d/i.test(summary);
  if (payload?.amountVisible === true || (!containsAmountKey && !containsVisibleAmount)) {
    return summary;
  }
  return summary
    .replace(/[¥￥]\s*\d[\d,]*(?:\.\d+)?/g, '[金额已隐藏]')
    .replace(/(?:人民币|RMB|CNY)\s*\d[\d,]*(?:\.\d+)?(?:\s*万元)?/gi, '[金额已隐藏]')
    .replace(/((?:金额|报价|合同额)[:：]?\s*)\d[\d,]*(?:\.\d+)?(?:\s*万元)?/gi, '$1[金额已隐藏]');
}

function outboxNotificationInput(row) {
  const payload = parseJson(row.payload, {}) || {};
  let entityType = optionalText(payload.entityType, 80).toLowerCase() || null;
  let entityId = optionalId(payload.entityId, 'entityId');
  if (!entityType && payload.draftId) {
    entityType = 'change_draft';
    entityId = optionalId(payload.draftId, 'draftId');
  }
  const title = optionalText(
    payload.title
      || payload.subject
      || ({
        followup_reminder: '跟进提醒',
        handoff: '交接待办',
        approval: '审批待办',
        finance: '财务提醒',
        task: '任务提醒',
      }[notificationEventType(row.event)] || '工作通知'),
    240,
  );
  const summary = optionalText(safeOutboxSummary(
    payload.summary
      || payload.content
      || payload.message
      || payload.note
      || row.event,
    payload,
  ),
    4000,
  );
  return {
    tenantId: payload.tenantId || DEFAULT_TENANT,
    recipientUserId: row.recipient_user_id,
    type: notificationEventType(row.event),
    title,
    summary,
    entityType,
    entityId,
    sourceType: 'outbox',
    sourceId: row.id,
    outboxId: row.id,
    deepLink: payload.deepLink,
    payload,
    dedupeKey: `outbox:${row.id}`,
  };
}

/**
 * 把 outbox 业务事件投影为站内通知。该函数不发送外部消息，也不改变 outbox 状态。
 */
export function syncFromOutbox({ limit = 100 } = {}) {
  try {
    const db = ensureNotificationSchema();
    const cap = Math.min(500, Math.max(1, Number(limit) || 100));
    const rows = db.prepare(`
      SELECT outbox.*
      FROM outbox
      WHERE recipient_user_id IS NOT NULL AND recipient_user_id<>''
        AND NOT EXISTS (
          SELECT 1 FROM workspace_notifications projected
          WHERE projected.outbox_id=outbox.id
        )
      ORDER BY outbox.created_at ASC, outbox.id ASC
      LIMIT ?
    `).all(cap);
    let created = 0;
    let replayed = 0;
    const failures = [];
    const notifications = [];
    for (const row of rows) {
      const result = createNotification(outboxNotificationInput(row));
      if (!result.ok) {
        failures.push({ outboxId: row.id, code: result.code, message: result.message });
        continue;
      }
      if (result.created) created += 1;
      else replayed += 1;
      notifications.push(result.notification);
    }
    return {
      ok: true,
      scanned: rows.length,
      created,
      replayed,
      failed: failures.length,
      failures,
      notifications,
    };
  } catch (error) {
    return fail(error);
  }
}

export function listNotifications(user, {
  type = null,
  unreadOnly = false,
  limit = DEFAULT_LIMIT,
  offset = 0,
} = {}) {
  try {
    const actor = actorContext(user);
    const db = ensureNotificationSchema();
    const types = normalizedTypes(type);
    const clauses = ['n.tenant_id=?', 'n.recipient_user_id=?'];
    const params = [actor.tenantId, actor.userid];
    if (types) {
      clauses.push(`n.type IN (${types.map(() => '?').join(',')})`);
      params.push(...types);
    }
    if (unreadOnly) clauses.push('r.read_at IS NULL');
    const safeLimit = Math.min(MAX_LIMIT, Math.max(1, Number(limit) || DEFAULT_LIMIT));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const where = `WHERE ${clauses.join(' AND ')}`;
    const total = Number(db.prepare(`
      SELECT COUNT(*) AS count
      FROM workspace_notifications n
      LEFT JOIN workspace_notification_reads r
        ON r.notification_id=n.id AND r.user_id=n.recipient_user_id AND r.tenant_id=n.tenant_id
      ${where}
    `).get(...params)?.count || 0);
    const items = db.prepare(`${notificationSelectSql(where)}
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT ? OFFSET ?
    `).all(...params, safeLimit, safeOffset).map(hydrateNotification);
    return {
      ok: true,
      items,
      page: { total, limit: safeLimit, offset: safeOffset },
      summary: notificationSummary(user),
    };
  } catch (error) {
    return fail(error);
  }
}

export function markNotificationRead(user, notificationId) {
  try {
    const actor = actorContext(user);
    const db = ensureNotificationSchema();
    const id = requiredText(notificationId, 'notificationId', 200);
    const row = db.prepare(notificationSelectSql(
      'WHERE n.id=? AND n.tenant_id=? AND n.recipient_user_id=?',
    )).get(id, actor.tenantId, actor.userid);
    if (!row) throw notificationError('NOT_FOUND', '通知不存在');
    const inserted = db.prepare(`
      INSERT INTO workspace_notification_reads (
        notification_id, tenant_id, user_id, read_at
      ) VALUES (?,?,?,?)
      ON CONFLICT(notification_id, user_id) DO NOTHING
    `).run(id, actor.tenantId, actor.userid, nowSql());
    const updated = db.prepare(notificationSelectSql(
      'WHERE n.id=? AND n.tenant_id=? AND n.recipient_user_id=?',
    )).get(id, actor.tenantId, actor.userid);
    return {
      ok: true,
      changed: Number(inserted.changes) > 0,
      notification: hydrateNotification(updated),
    };
  } catch (error) {
    return fail(error);
  }
}

export function markAllNotificationsRead(user, { type = null } = {}) {
  try {
    const actor = actorContext(user);
    const db = ensureNotificationSchema();
    const types = normalizedTypes(type);
    const clauses = [
      'n.tenant_id=?',
      'n.recipient_user_id=?',
      'r.read_at IS NULL',
    ];
    const params = [actor.tenantId, actor.userid];
    if (types) {
      clauses.push(`n.type IN (${types.map(() => '?').join(',')})`);
      params.push(...types);
    }
    const rows = db.prepare(`
      SELECT n.id
      FROM workspace_notifications n
      LEFT JOIN workspace_notification_reads r
        ON r.notification_id=n.id AND r.user_id=n.recipient_user_id AND r.tenant_id=n.tenant_id
      WHERE ${clauses.join(' AND ')}
    `).all(...params);
    execWithBusyRetry(db, 'BEGIN IMMEDIATE');
    try {
      const insert = db.prepare(`
        INSERT INTO workspace_notification_reads (
          notification_id, tenant_id, user_id, read_at
        ) VALUES (?,?,?,?)
        ON CONFLICT(notification_id, user_id) DO NOTHING
      `);
      const ts = nowSql();
      let changed = 0;
      for (const row of rows) {
        changed += Number(insert.run(row.id, actor.tenantId, actor.userid, ts).changes || 0);
      }
      db.exec('COMMIT');
      return { ok: true, changed };
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* transaction may already be closed */
      }
      throw error;
    }
  } catch (error) {
    return fail(error);
  }
}

export function notificationSummary(user) {
  try {
    const actor = actorContext(user);
    const db = ensureNotificationSchema();
    const byType = db.prepare(`
      SELECT n.type, COUNT(*) AS total,
        SUM(CASE WHEN r.read_at IS NULL THEN 1 ELSE 0 END) AS unread
      FROM workspace_notifications n
      LEFT JOIN workspace_notification_reads r
        ON r.notification_id=n.id AND r.user_id=n.recipient_user_id AND r.tenant_id=n.tenant_id
      WHERE n.tenant_id=? AND n.recipient_user_id=?
      GROUP BY n.type
      ORDER BY n.type
    `).all(actor.tenantId, actor.userid).map((row) => ({
      type: row.type,
      total: Number(row.total || 0),
      unread: Number(row.unread || 0),
    }));
    return {
      ok: true,
      total: byType.reduce((sum, item) => sum + item.total, 0),
      unread: byType.reduce((sum, item) => sum + item.unread, 0),
      byType,
    };
  } catch (error) {
    return fail(error);
  }
}

function draftInboxItem(draft) {
  const entityType = draft.targetType || null;
  const entityId = draft.targetId || null;
  return {
    id: `change_draft:${draft.id}`,
    sourceType: 'change_draft',
    sourceId: draft.id,
    kind: 'approval',
    title: `${draft.targetLabel || '业务变更'}待确认`,
    summary: draft.summary || `${Number(draft.itemCount || 0)} 项变更待确认`,
    entityType,
    entityId,
    status: draft.status,
    deepLink: deepLinkFor({ entityType: 'change_draft', entityId: draft.id }),
    updatedAt: draft.updatedAt || null,
  };
}

function handoffInboxItem(row, kind) {
  return {
    id: `handoff:${row.id}`,
    sourceType: 'stage_handoff',
    sourceId: row.id,
    kind,
    title: `交接单 ${row.object_type} / ${row.to_stage}`,
    summary: row.status === 'PENDING_APPROVAL' ? '阶段交接待批准' : '我发起的阶段交接',
    entityType: 'handoff',
    entityId: row.id,
    status: row.status,
    deepLink: deepLinkFor({ entityType: 'handoff', entityId: row.id }),
    updatedAt: row.updated_at || null,
  };
}

/**
 * 协作收件箱四栏适配器。
 * 当前真实来源只覆盖待我审批和我发起；提到我/抄送我明确标记来源未接入。
 */
export function listCollaborationInbox(user) {
  try {
    const actor = actorContext(user);
    const db = ensureNotificationSchema();
    const drafts = listPending(user);
    const toApprove = drafts.toConfirm.map(draftInboxItem);
    const mine = drafts.mine.map(draftInboxItem);

    const pendingHandoffs = db.prepare(`
      SELECT * FROM stage_handoffs
      WHERE status='PENDING_APPROVAL'
      ORDER BY updated_at DESC
      LIMIT 200
    `).all();
    for (const row of pendingHandoffs) {
      if (canApproveHandoff(user, row, db)) toApprove.push(handoffInboxItem(row, 'approval'));
    }
    const initiatedHandoffs = db.prepare(`
      SELECT * FROM stage_handoffs
      WHERE from_userid=?
      ORDER BY updated_at DESC
      LIMIT 200
    `).all(actor.userid);
    for (const row of initiatedHandoffs) mine.push(handoffInboxItem(row, 'initiated'));

    const unique = (items) => {
      const seen = new Set();
      return items.filter((item) => {
        const key = `${item.sourceType}:${item.sourceId}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    };
    const groups = {
      toApprove: unique(toApprove),
      mentioned: [],
      mine: unique(mine),
      cc: [],
    };
    return {
      ok: true,
      groups,
      counts: {
        toApprove: groups.toApprove.length,
        mentioned: 0,
        mine: groups.mine.length,
        cc: 0,
      },
      sourceStatus: {
        toApprove: { available: true, sources: ['change_drafts', 'stage_handoffs'] },
        mine: { available: true, sources: ['change_drafts', 'stage_handoffs'] },
        mentioned: { available: false, code: 'SOURCE_NOT_AVAILABLE' },
        cc: { available: false, code: 'SOURCE_NOT_AVAILABLE' },
      },
    };
  } catch (error) {
    return fail(error);
  }
}

export function __resetNotificationCenterForTest() {
  const db = ensureNotificationSchema();
  db.exec('DELETE FROM workspace_notification_reads; DELETE FROM workspace_notifications;');
}
