/**
 * 独立线索的最小真实模型与资格转换编排。
 *
 * 设计边界：
 *   · 历史商机 LEAD 不会被自动拆分或改写。
 *   · 线索保存在本协作库，来源、作者、负责人和跟进历史不依赖 Twenty。
 *   · 转客户/联系人/商机复用现有 CRM 服务；所有远端写都带稳定 operationKey。
 *   · 转换运行先落库再调用远端，逐步保存已成功对象 ID。失败后同 operationKey
 *     重试可继续原结果，不重复创建已成功对象。
 */
import { createHash } from 'node:crypto';
import { ensureCollab, uid, nowSql } from './schema.js';
import {
  asObjectAdmin,
  canDoAction,
  canReadField,
  identityEntry,
} from '../authz.js';
import {
  canAccessCompany,
  scopeFor,
} from '../crm/permissions.js';
import {
  createCompany as createCompanyWithAccess,
  createPerson,
  listPeopleByCompany,
  searchCompanies,
} from '../crm/interactions.js';
import {
  addFollowup,
} from '../crm.js';
import {
  createOpportunityRecord,
  findCrmRecordByRemoteOperationKey,
  ownerMappingOf,
} from '../repo.js';
import {
  setMembers,
  upsertProfile,
  verifyOwnerUserid,
} from './opportunityProfile.js';

const TENANT_DEFAULT = 'demo';
const LEAD_STATUSES = new Set(['NEW', 'CONTACTED', 'QUALIFIED', 'CONVERTED', 'VOID']);
const LIST_SCOPES = new Set(['all', 'mine', 'department', 'converted']);
const MAX_PAGE_SIZE = 200;
const STALE_EXECUTING_MS = 5 * 60 * 1000;

function ok(extra = {}) {
  return { ok: true, ...extra };
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function tenantOf(user) {
  return String(user?.tenantId || user?.tenant || TENANT_DEFAULT);
}

function roleOf(user) {
  return String(user?.roleCode || user?.role || '');
}

function isGlobal(user) {
  return Number(user?.level || 0) >= 100 || ['admin', 'partner', 'commerce'].includes(roleOf(user));
}

function departmentOf(user) {
  return String(user?.dept || user?.department || identityEntry(user?.userid)?.dept || '').trim();
}

function requireLeadReader(user) {
  if (!user?.userid) return fail('FORBIDDEN', '缺少已认证的用户身份');
  return null;
}

function requireLeadWriter(user) {
  if (!user?.userid) return fail('FORBIDDEN', '缺少已认证的用户身份');
  if (!canDoAction(user, 'crm.write')) {
    return fail('FORBIDDEN', '当前岗位无权维护线索');
  }
  return null;
}

function normalizeText(value, { field, max = 500, required = false } = {}) {
  const text = String(value ?? '').trim();
  if (required && !text) return fail('VALIDATION_ERROR', `${field}不能为空`, { field });
  if (text.length > max) return fail('VALIDATION_ERROR', `${field}不能超过${max}个字符`, { field });
  return ok({ value: text || null });
}

function normalizeRequestKey(value, field = 'requestId') {
  const key = String(value ?? '').trim();
  if (!key) return fail('REQUEST_ID_REQUIRED', `${field}不能为空`);
  if (key.length > 160) return fail('INVALID_REQUEST_ID', `${field}不能超过160个字符`);
  return ok({ value: key });
}

function normalizeDate(value, { field, required = false } = {}) {
  if (value == null || String(value).trim() === '') {
    return required
      ? fail('VALIDATION_ERROR', `${field}不能为空`, { field })
      : ok({ value: null });
  }
  const text = String(value).trim();
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) return fail('INVALID_DATE', `${field}不是有效日期`, { field });
  return ok({ value: new Date(parsed).toISOString() });
}

function normalizeAmountFen(value, { field = 'estimatedAmountFen' } = {}) {
  if (value == null || String(value).trim() === '') return ok({ value: null });
  let amount;
  try {
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
      amount = BigInt(value.trim());
    } else if (Number.isSafeInteger(value)) {
      amount = BigInt(value);
    } else {
      throw new Error('not integer');
    }
  } catch {
    return fail('INVALID_AMOUNT', `${field}必须是整数分`, { field });
  }
  if (amount < 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    return fail('INVALID_AMOUNT', `${field}超出系统可精确存储范围`, { field });
  }
  return ok({ value: Number(amount) });
}

function normalizeStatus(value, { allowConverted = false } = {}) {
  const status = String(value || 'NEW').trim().toUpperCase();
  if (!LEAD_STATUSES.has(status)) return fail('INVALID_STATUS', '线索状态无效');
  if (!allowConverted && status === 'CONVERTED') {
    return fail('INVALID_STATUS', '已转客户状态只能由转换服务写入');
  }
  return ok({ value: status });
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${stableStringify(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digest(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function parseJson(value, fallback = null) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

function ensureLeadSchema() {
  const db = ensureCollab();
  db.exec(`
    CREATE TABLE IF NOT EXISTS lead_records (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      author_userid TEXT NOT NULL,
      author_name TEXT,
      owner_userid TEXT NOT NULL,
      owner_name TEXT,
      owner_department TEXT,
      title TEXT NOT NULL,
      company_name TEXT,
      contact_name TEXT,
      contact_phone TEXT,
      contact_email TEXT,
      source_channel TEXT,
      source_message TEXT,
      requirement TEXT,
      estimated_amount_fen INTEGER,
      expected_close_date TEXT,
      next_followup_at TEXT,
      priority TEXT,
      status TEXT NOT NULL DEFAULT 'NEW',
      target_customer_id TEXT,
      target_contact_id TEXT,
      target_opportunity_id TEXT,
      converted_at TEXT,
      create_request_id TEXT,
      create_payload_hash TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_lead_create_request
      ON lead_records(tenant_id, author_userid, create_request_id)
      WHERE create_request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_lead_owner
      ON lead_records(tenant_id, owner_userid, status, updated_at);
    CREATE INDEX IF NOT EXISTS idx_lead_department
      ON lead_records(tenant_id, owner_department, status, updated_at);

    CREATE TABLE IF NOT EXISTS lead_activities (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      actor_userid TEXT NOT NULL,
      actor_name TEXT,
      activity_type TEXT NOT NULL,
      content TEXT NOT NULL,
      source_channel TEXT,
      source_message_id TEXT,
      request_id TEXT,
      occurred_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_lead_activity_request
      ON lead_activities(tenant_id, lead_id, actor_userid, request_id)
      WHERE request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_lead_activity_lead
      ON lead_activities(tenant_id, lead_id, occurred_at);

    CREATE TABLE IF NOT EXISTS lead_owner_history (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      from_owner_userid TEXT,
      from_owner_name TEXT,
      to_owner_userid TEXT NOT NULL,
      to_owner_name TEXT,
      actor_userid TEXT NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lead_owner_history
      ON lead_owner_history(tenant_id, lead_id, created_at);

    CREATE TABLE IF NOT EXISTS lead_change_history (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      actor_userid TEXT NOT NULL,
      change_type TEXT NOT NULL,
      diff_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lead_change_history
      ON lead_change_history(tenant_id, lead_id, created_at);

    CREATE TABLE IF NOT EXISTS lead_conversion_runs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      actor_userid TEXT NOT NULL,
      plan_hash TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      status TEXT NOT NULL,
      step TEXT NOT NULL,
      customer_id TEXT,
      contact_id TEXT,
      opportunity_id TEXT,
      result_json TEXT,
      error_json TEXT,
      attempts INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lead_conversion_lead
      ON lead_conversion_runs(tenant_id, lead_id, updated_at);
  `);
  const leadColumns = db.prepare('PRAGMA table_info(lead_records)').all()
    .map((item) => item.name);
  if (!leadColumns.includes('create_payload_hash')) {
    db.exec('ALTER TABLE lead_records ADD COLUMN create_payload_hash TEXT;');
  }
  return db;
}

function leadRow(row, user) {
  if (!row) return null;
  const effectiveUser = String(row.owner_userid || '') === String(user?.userid || '')
    ? asObjectAdmin(user)
    : user;
  const amountVisible = canReadField(effectiveUser, 'opportunity.amount');
  const phoneVisible = canReadField(effectiveUser, 'crm.contact.phone');
  const emailVisible = canReadField(effectiveUser, 'crm.contact.email');
  return {
    id: row.id,
    tenantId: row.tenant_id,
    authorUserid: row.author_userid,
    authorName: row.author_name,
    ownerUserid: row.owner_userid,
    ownerName: row.owner_name,
    ownerDepartment: row.owner_department,
    title: row.title,
    companyName: row.company_name,
    contactName: row.contact_name,
    contactPhone: phoneVisible ? row.contact_phone : null,
    contactPhoneHidden: !phoneVisible,
    contactEmail: emailVisible ? row.contact_email : null,
    contactEmailHidden: !emailVisible,
    sourceChannel: row.source_channel,
    sourceMessage: row.source_message,
    requirement: row.requirement,
    estimatedAmountHidden: !amountVisible,
    estimatedAmountFen: amountVisible ? row.estimated_amount_fen : null,
    expectedCloseDate: row.expected_close_date,
    nextFollowupAt: row.next_followup_at,
    priority: row.priority,
    status: row.status,
    converted: row.status === 'CONVERTED',
    conversion: {
      customerId: row.target_customer_id,
      contactId: row.target_contact_id,
      opportunityId: row.target_opportunity_id,
      convertedAt: row.converted_at,
    },
    revision: Number(row.revision || 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function canAccessLead(user, row) {
  if (!user?.userid || !row) return false;
  if (String(row.tenant_id) !== tenantOf(user)) return false;
  if (isGlobal(user)) return true;
  if (String(row.owner_userid) === String(user.userid)) return true;
  if (String(row.author_userid) === String(user.userid)) return true;
  const dept = departmentOf(user);
  return Boolean(dept && String(row.owner_department || '') === dept);
}

function canManageLead(user, row) {
  if (!canAccessLead(user, row)) return false;
  if (isGlobal(user)) return true;
  return String(row.owner_userid) === String(user.userid);
}

function appendChange(db, { leadId, tenantId, actor, type, diff, at }) {
  db.prepare(
    `INSERT INTO lead_change_history
      (id,tenant_id,lead_id,actor_userid,change_type,diff_json,created_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(
    uid('lchange'),
    tenantId,
    leadId,
    String(actor),
    type,
    JSON.stringify(diff || {}),
    at,
  );
}

function activityRow(row) {
  return {
    id: row.id,
    leadId: row.lead_id,
    actorUserid: row.actor_userid,
    actorName: row.actor_name,
    type: row.activity_type,
    content: row.content,
    sourceChannel: row.source_channel,
    sourceMessageId: row.source_message_id,
    requestId: row.request_id,
    occurredAt: row.occurred_at,
    createdAt: row.created_at,
  };
}

function conversionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    leadId: row.lead_id,
    status: row.status,
    step: row.step,
    customerId: row.customer_id,
    contactId: row.contact_id,
    opportunityId: row.opportunity_id,
    attempts: Number(row.attempts || 1),
    result: parseJson(row.result_json, null),
    error: parseJson(row.error_json, null),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeCreateInput(user, input = {}) {
  const title = normalizeText(input.title ?? input.name, {
    field: '线索名称',
    max: 200,
    required: true,
  });
  if (!title.ok) return title;
  const companyName = normalizeText(input.companyName ?? input.customer, {
    field: '客户名称',
    max: 300,
  });
  if (!companyName.ok) return companyName;
  const contactName = normalizeText(input.contactName ?? input.contact, {
    field: '联系人',
    max: 120,
  });
  if (!contactName.ok) return contactName;
  const contactPhone = normalizeText(input.contactPhone, { field: '联系电话', max: 80 });
  if (!contactPhone.ok) return contactPhone;
  const contactEmail = normalizeText(input.contactEmail, { field: '联系邮箱', max: 200 });
  if (!contactEmail.ok) return contactEmail;
  const sourceChannel = normalizeText(input.sourceChannel ?? input.source, {
    field: '来源渠道',
    max: 80,
  });
  if (!sourceChannel.ok) return sourceChannel;
  const sourceMessage = normalizeText(input.sourceMessage ?? input.message, {
    field: '原始消息',
    max: 20_000,
  });
  if (!sourceMessage.ok) return sourceMessage;
  const requirement = normalizeText(input.requirement ?? input.need, {
    field: '需求摘要',
    max: 4000,
  });
  if (!requirement.ok) return requirement;
  const priority = normalizeText(input.priority, { field: '优先级', max: 30 });
  if (!priority.ok) return priority;
  const amount = normalizeAmountFen(input.estimatedAmountFen);
  if (!amount.ok) return amount;
  const closeDate = normalizeDate(input.expectedCloseDate, { field: '预计成交日' });
  if (!closeDate.ok) return closeDate;
  const nextFollowup = normalizeDate(input.nextFollowupAt, { field: '下次跟进时间' });
  if (!nextFollowup.ok) return nextFollowup;
  const status = normalizeStatus(input.status);
  if (!status.ok) return status;
  const requestKey = input.requestId == null
    ? ok({ value: null })
    : normalizeRequestKey(input.requestId);
  if (!requestKey.ok) return requestKey;
  return ok({
    value: {
      title: title.value,
      companyName: companyName.value,
      contactName: contactName.value,
      contactPhone: contactPhone.value,
      contactEmail: contactEmail.value,
      sourceChannel: sourceChannel.value,
      sourceMessage: sourceMessage.value,
      requirement: requirement.value,
      estimatedAmountFen: amount.value,
      expectedCloseDate: closeDate.value,
      nextFollowupAt: nextFollowup.value,
      priority: priority.value,
      status: status.value,
      createRequestId: requestKey.value,
    },
  });
}

export function createLead(user, input = {}) {
  const authError = requireLeadWriter(user);
  if (authError) return authError;
  const normalized = normalizeCreateInput(user, input);
  if (!normalized.ok) return normalized;
  const value = normalized.value;
  const db = ensureLeadSchema();
  const tenantId = tenantOf(user);
  const payloadHash = digest(stableStringify({
    title: value.title,
    companyName: value.companyName,
    contactName: value.contactName,
    contactPhone: value.contactPhone,
    contactEmail: value.contactEmail,
    sourceChannel: value.sourceChannel,
    sourceMessage: value.sourceMessage,
    requirement: value.requirement,
    estimatedAmountFen: value.estimatedAmountFen,
    expectedCloseDate: value.expectedCloseDate,
    nextFollowupAt: value.nextFollowupAt,
    priority: value.priority,
    status: value.status,
  }));
  if (value.createRequestId) {
    const existing = db.prepare(
      `SELECT * FROM lead_records
       WHERE tenant_id=? AND author_userid=? AND create_request_id=?`,
    ).get(tenantId, String(user.userid), value.createRequestId);
    if (existing) {
      if (existing.create_payload_hash
        && String(existing.create_payload_hash) !== payloadHash) {
        return fail('REQUEST_ID_CONFLICT', '同一 requestId 已用于其他线索内容');
      }
      return ok({
        lead: leadRow(existing, user),
        replayed: true,
      });
    }
  }
  const id = uid('lead');
  const at = nowSql();
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare(
      `INSERT INTO lead_records
        (id,tenant_id,author_userid,author_name,owner_userid,owner_name,
         owner_department,title,company_name,contact_name,contact_phone,
         contact_email,source_channel,source_message,requirement,
         estimated_amount_fen,expected_close_date,next_followup_at,priority,
         status,create_request_id,create_payload_hash,revision,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`,
    ).run(
      id,
      tenantId,
      String(user.userid),
      user.name || null,
      String(user.userid),
      user.name || null,
      departmentOf(user) || null,
      value.title,
      value.companyName,
      value.contactName,
      value.contactPhone,
      value.contactEmail,
      value.sourceChannel,
      value.sourceMessage,
      value.requirement,
      value.estimatedAmountFen,
      value.expectedCloseDate,
      value.nextFollowupAt,
      value.priority,
      value.status,
      value.createRequestId,
      payloadHash,
      at,
      at,
    );
    if (value.sourceMessage || value.requirement) {
      db.prepare(
        `INSERT INTO lead_activities
          (id,tenant_id,lead_id,actor_userid,actor_name,activity_type,content,
           source_channel,source_message_id,request_id,occurred_at,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        uid('lact'),
        tenantId,
        id,
        String(user.userid),
        user.name || null,
        'capture',
        value.sourceMessage || value.requirement,
        value.sourceChannel,
        input.sourceMessageId || null,
        null,
        at,
        at,
      );
    }
    appendChange(db, {
      leadId: id,
      tenantId,
      actor: user.userid,
      type: 'created',
      diff: { status: value.status, ownerUserid: user.userid },
      at,
    });
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
    if (/UNIQUE constraint failed/i.test(String(error?.message || error))) {
      const existing = value.createRequestId
        ? db.prepare(
          `SELECT * FROM lead_records
           WHERE tenant_id=? AND author_userid=? AND create_request_id=?`,
        ).get(tenantId, String(user.userid), value.createRequestId)
        : null;
      if (existing) {
        if (existing.create_payload_hash
          && String(existing.create_payload_hash) !== payloadHash) {
          return fail('REQUEST_ID_CONFLICT', '同一 requestId 已用于其他线索内容');
        }
        return ok({
          lead: leadRow(existing, user),
          replayed: true,
        });
      }
      return fail('DUPLICATE_REQUEST', '同一请求已创建线索');
    }
    return fail('LEAD_CREATE_FAILED', '线索创建失败，请稍后重试');
  }
  const row = db.prepare('SELECT * FROM lead_records WHERE id=?').get(id);
  return ok({ lead: leadRow(row, user), replayed: false });
}

export function getLead(user, leadId) {
  const authError = requireLeadReader(user);
  if (authError) return authError;
  const db = ensureLeadSchema();
  const row = db.prepare(
    'SELECT * FROM lead_records WHERE tenant_id=? AND id=?',
  ).get(tenantOf(user), String(leadId || ''));
  if (!row || !canAccessLead(user, row)) return fail('NOT_FOUND', '线索不存在或无权访问');
  const activities = db.prepare(
    `SELECT * FROM lead_activities
     WHERE tenant_id=? AND lead_id=? ORDER BY occurred_at,created_at`,
  ).all(row.tenant_id, row.id).map(activityRow);
  const ownerHistory = db.prepare(
    `SELECT * FROM lead_owner_history
     WHERE tenant_id=? AND lead_id=? ORDER BY created_at`,
  ).all(row.tenant_id, row.id).map((item) => ({
    id: item.id,
    fromOwnerUserid: item.from_owner_userid,
    fromOwnerName: item.from_owner_name,
    toOwnerUserid: item.to_owner_userid,
    toOwnerName: item.to_owner_name,
    actorUserid: item.actor_userid,
    reason: item.reason,
    createdAt: item.created_at,
  }));
  const changes = db.prepare(
    `SELECT * FROM lead_change_history
     WHERE tenant_id=? AND lead_id=? ORDER BY created_at`,
  ).all(row.tenant_id, row.id).map((item) => ({
    id: item.id,
    actorUserid: item.actor_userid,
    type: item.change_type,
    diff: parseJson(item.diff_json, {}),
    createdAt: item.created_at,
  }));
  const conversions = db.prepare(
    `SELECT * FROM lead_conversion_runs
     WHERE tenant_id=? AND lead_id=? ORDER BY updated_at DESC`,
  ).all(row.tenant_id, row.id).map(conversionRow);
  return ok({
    lead: leadRow(row, user),
    activities,
    ownerHistory,
    changes,
    conversions,
  });
}

export function listLeads(user, {
  scope = 'all',
  status = null,
  ownerUserId = null,
  q = '',
  page = 1,
  pageSize = 20,
} = {}) {
  const authError = requireLeadReader(user);
  if (authError) return authError;
  const normalizedScope = String(scope || 'all').toLowerCase();
  if (!LIST_SCOPES.has(normalizedScope)) return fail('INVALID_SCOPE', '线索列表范围无效');
  const normalizedStatus = status ? String(status).toUpperCase() : null;
  if (normalizedStatus && !LEAD_STATUSES.has(normalizedStatus)) {
    return fail('INVALID_STATUS', '线索状态无效');
  }
  const db = ensureLeadSchema();
  let rows = db.prepare(
    'SELECT * FROM lead_records WHERE tenant_id=? ORDER BY updated_at DESC',
  ).all(tenantOf(user)).filter((row) => canAccessLead(user, row));
  if (normalizedScope === 'mine') {
    rows = rows.filter((row) => String(row.owner_userid) === String(user.userid));
  } else if (normalizedScope === 'department') {
    const dept = departmentOf(user);
    rows = dept
      ? rows.filter((row) => String(row.owner_department || '') === dept)
      : [];
  } else if (normalizedScope === 'converted') {
    rows = rows.filter((row) => row.status === 'CONVERTED');
  }
  if (normalizedStatus) rows = rows.filter((row) => row.status === normalizedStatus);
  if (ownerUserId) {
    rows = rows.filter((row) => String(row.owner_userid) === String(ownerUserId));
  }
  const keyword = String(q || '').trim().toLocaleLowerCase('zh-CN');
  if (keyword) {
    rows = rows.filter((row) => [
      row.title,
      row.company_name,
      row.contact_name,
      row.requirement,
      row.source_message,
    ].some((value) => String(value || '').toLocaleLowerCase('zh-CN').includes(keyword)));
  }
  const total = rows.length;
  const size = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(Number(pageSize) || 20)));
  const current = Math.max(1, Math.floor(Number(page) || 1));
  const offset = (current - 1) * size;
  return ok({
    items: rows.slice(offset, offset + size).map((row) => leadRow(row, user)),
    page: current,
    pageSize: size,
    total,
    pageCount: Math.ceil(total / size),
    hasMore: offset + size < total,
  });
}

const UPDATABLE_FIELDS = Object.freeze({
  title: 'title',
  companyName: 'company_name',
  contactName: 'contact_name',
  contactPhone: 'contact_phone',
  contactEmail: 'contact_email',
  sourceChannel: 'source_channel',
  sourceMessage: 'source_message',
  requirement: 'requirement',
  estimatedAmountFen: 'estimated_amount_fen',
  expectedCloseDate: 'expected_close_date',
  nextFollowupAt: 'next_followup_at',
  priority: 'priority',
  status: 'status',
});

function normalizeLeadPatch(input = {}) {
  const columns = [];
  const values = [];
  const normalizedPublic = {};
  for (const [publicKey, column] of Object.entries(UPDATABLE_FIELDS)) {
    if (input[publicKey] === undefined) continue;
    let normalized;
    if (['estimatedAmountFen'].includes(publicKey)) {
      normalized = normalizeAmountFen(input[publicKey]);
    } else if (['expectedCloseDate', 'nextFollowupAt'].includes(publicKey)) {
      normalized = normalizeDate(input[publicKey], { field: publicKey });
    } else if (publicKey === 'status') {
      normalized = normalizeStatus(input[publicKey]);
    } else {
      normalized = normalizeText(input[publicKey], {
        field: publicKey,
        max: publicKey === 'sourceMessage' ? 20_000 : 4000,
        required: publicKey === 'title',
      });
    }
    if (!normalized.ok) return normalized;
    columns.push(column);
    values.push(normalized.value);
    normalizedPublic[publicKey] = normalized.value;
  }
  if (!columns.length) return fail('NO_CHANGES', '没有可保存的字段');
  return ok({ columns, values, normalizedPublic });
}

export function updateLead(user, leadId, input = {}) {
  const db = ensureLeadSchema();
  const row = db.prepare(
    'SELECT * FROM lead_records WHERE tenant_id=? AND id=?',
  ).get(tenantOf(user), String(leadId || ''));
  if (!row || !canManageLead(user, row)) return fail('FORBIDDEN', '无权修改该线索');
  if (input.expectedRevision != null
    && Number(input.expectedRevision) !== Number(row.revision)) {
    return fail('STALE_REVISION', '线索已更新，请刷新后重试', {
      currentRevision: Number(row.revision),
    });
  }
  const patch = normalizeLeadPatch(input);
  if (!patch.ok) return patch;
  const at = nowSql();
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare(
      `UPDATE lead_records SET ${patch.columns.map((column) => `${column}=?`).join(',')},
       revision=revision+1,updated_at=? WHERE tenant_id=? AND id=?`,
    ).run(...patch.values, at, row.tenant_id, row.id);
    appendChange(db, {
      leadId: row.id,
      tenantId: row.tenant_id,
      actor: user.userid,
      type: 'updated',
      diff: patch.normalizedPublic,
      at,
    });
    db.exec('COMMIT');
  } catch {
    try { db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
    return fail('LEAD_UPDATE_FAILED', '线索更新失败，请稍后重试');
  }
  return getLead(user, row.id);
}

export function transferLead(user, leadId, {
  toOwnerUserid,
  toOwnerName = null,
  reason = null,
  expectedRevision = null,
} = {}) {
  const db = ensureLeadSchema();
  const row = db.prepare(
    'SELECT * FROM lead_records WHERE tenant_id=? AND id=?',
  ).get(tenantOf(user), String(leadId || ''));
  if (!row || !canManageLead(user, row)) return fail('FORBIDDEN', '无权转交该线索');
  if (expectedRevision != null && Number(expectedRevision) !== Number(row.revision)) {
    return fail('STALE_REVISION', '线索已更新，请刷新后重试', {
      currentRevision: Number(row.revision),
    });
  }
  const target = normalizeText(toOwnerUserid, {
    field: '接收负责人',
    max: 200,
    required: true,
  });
  if (!target.ok) return target;
  if (String(target.value) === String(row.owner_userid)) {
    return ok({ lead: leadRow(row, user), replayed: true });
  }
  const targetIdentity = identityEntry(target.value);
  if (!targetIdentity || targetIdentity.verified !== true) {
    return fail('OWNER_UNVERIFIED', '接收负责人未登记或未通过认证');
  }
  const at = nowSql();
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare(
      `UPDATE lead_records
       SET owner_userid=?,owner_name=?,owner_department=?,revision=revision+1,updated_at=?
       WHERE tenant_id=? AND id=? AND revision=?`,
    ).run(
      target.value,
      targetIdentity.name || toOwnerName || null,
      targetIdentity.dept || null,
      at,
      row.tenant_id,
      row.id,
      row.revision,
    );
    db.prepare(
      `INSERT INTO lead_owner_history
        (id,tenant_id,lead_id,from_owner_userid,from_owner_name,
         to_owner_userid,to_owner_name,actor_userid,reason,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      uid('low'),
      row.tenant_id,
      row.id,
      row.owner_userid,
      row.owner_name,
      target.value,
      targetIdentity.name || toOwnerName || null,
      String(user.userid),
      reason || null,
      at,
    );
    appendChange(db, {
      leadId: row.id,
      tenantId: row.tenant_id,
      actor: user.userid,
      type: 'transferred',
      diff: { from: row.owner_userid, to: target.value, reason: reason || null },
      at,
    });
    db.exec('COMMIT');
  } catch {
    try { db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
    return fail('LEAD_TRANSFER_FAILED', '线索转交失败，请稍后重试');
  }
  return getLead(user, row.id);
}

export function addLeadActivity(user, leadId, {
  requestId,
  type = 'followup',
  content,
  sourceChannel = null,
  sourceMessageId = null,
  occurredAt = null,
} = {}) {
  const requestKey = normalizeRequestKey(requestId);
  if (!requestKey.ok) return requestKey;
  const body = normalizeText(content, {
    field: '跟进内容',
    max: 10_000,
    required: true,
  });
  if (!body.ok) return body;
  const occurrence = normalizeDate(occurredAt, { field: '跟进时间' });
  if (!occurrence.ok) return occurrence;
  const db = ensureLeadSchema();
  const row = db.prepare(
    'SELECT * FROM lead_records WHERE tenant_id=? AND id=?',
  ).get(tenantOf(user), String(leadId || ''));
  if (!row || !canManageLead(user, row)) return fail('FORBIDDEN', '无权维护该线索');
  const existing = db.prepare(
    `SELECT * FROM lead_activities
     WHERE tenant_id=? AND lead_id=? AND actor_userid=? AND request_id=?`,
  ).get(row.tenant_id, row.id, String(user.userid), requestKey.value);
  if (existing) return ok({ activity: activityRow(existing), replayed: true });
  const at = occurrence.value || nowSql();
  const id = uid('lact');
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare(
      `INSERT INTO lead_activities
        (id,tenant_id,lead_id,actor_userid,actor_name,activity_type,content,
         source_channel,source_message_id,request_id,occurred_at,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      row.tenant_id,
      row.id,
      String(user.userid),
      user.name || null,
      String(type || 'followup').slice(0, 40),
      body.value,
      sourceChannel,
      sourceMessageId,
      requestKey.value,
      at,
      nowSql(),
    );
    db.prepare(
      'UPDATE lead_records SET revision=revision+1,updated_at=? WHERE tenant_id=? AND id=?',
    ).run(nowSql(), row.tenant_id, row.id);
    appendChange(db, {
      leadId: row.id,
      tenantId: row.tenant_id,
      actor: user.userid,
      type: 'activity_added',
      diff: { activityId: id, type },
      at: nowSql(),
    });
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
    if (/UNIQUE constraint failed/i.test(String(error?.message || error))) {
      const replay = db.prepare(
        `SELECT * FROM lead_activities
         WHERE tenant_id=? AND lead_id=? AND actor_userid=? AND request_id=?`,
      ).get(row.tenant_id, row.id, String(user.userid), requestKey.value);
      if (replay) return ok({ activity: activityRow(replay), replayed: true });
    }
    return fail('LEAD_ACTIVITY_FAILED', '线索跟进保存失败，请稍后重试');
  }
  return ok({
    activity: activityRow(db.prepare('SELECT * FROM lead_activities WHERE id=?').get(id)),
    replayed: false,
  });
}

function normalizeConversionPlan(lead, input = {}) {
  const customerModeRaw = String(
    input.customerMode || (input.customerId ? 'existing' : 'new'),
  ).toLowerCase();
  const customerMode = ['existing', 'new'].includes(customerModeRaw)
    ? customerModeRaw
    : null;
  if (!customerMode) return fail('INVALID_CUSTOMER_MODE', '客户处理方式必须是 existing 或 new');
  const customerId = normalizeText(input.customerId, { field: '客户ID', max: 200 });
  if (!customerId.ok) return customerId;
  const customerName = normalizeText(
    input.customerName ?? lead.company_name,
    { field: '客户名称', max: 300, required: customerMode === 'new' },
  );
  if (!customerName.ok) return customerName;

  const contactId = normalizeText(input.contactId, { field: '联系人ID', max: 200 });
  if (!contactId.ok) return contactId;
  const contactName = normalizeText(
    input.contactName ?? lead.contact_name,
    { field: '联系人姓名', max: 120 },
  );
  if (!contactName.ok) return contactName;
  const contactJobTitle = normalizeText(input.contactJobTitle, {
    field: '联系人职位',
    max: 120,
  });
  if (!contactJobTitle.ok) return contactJobTitle;
  const contactMode = contactId.value
    ? 'existing'
    : contactName.value
      ? 'new'
      : 'none';

  const createOpportunity = input.createOpportunity === true;
  const opportunityNameRaw = input.opportunityName
    ?? (createOpportunity ? `${customerName.value || lead.title}-${lead.title}` : null);
  const opportunityName = normalizeText(opportunityNameRaw, {
    field: '商机名称',
    max: 200,
    required: createOpportunity,
  });
  if (!opportunityName.ok) return opportunityName;
  const amount = input.opportunityAmountFen === undefined
    ? ok({ value: lead.estimated_amount_fen })
    : normalizeAmountFen(input.opportunityAmountFen, { field: '商机金额' });
  if (!amount.ok) return amount;
  const closeDate = input.expectedCloseDate === undefined
    ? ok({ value: lead.expected_close_date })
    : normalizeDate(input.expectedCloseDate, { field: '预计成交日' });
  if (!closeDate.ok) return closeDate;
  const stage = String(input.opportunityStage || 'QUALIFIED').toUpperCase();
  if (!['LEAD', 'CONTACTED', 'QUALIFIED', 'PROPOSAL', 'NEGOTIATION'].includes(stage)) {
    return fail('INVALID_OPPORTUNITY_STAGE', '转商机阶段无效');
  }
  if (createOpportunity && amount.value != null && !canReadField(input.user, 'opportunity.amount')) {
    return fail('FORBIDDEN', '当前岗位不能写入商机金额');
  }
  return ok({
    plan: {
      customerMode,
      customerId: customerId.value,
      customerName: customerName.value,
      contactMode,
      contactId: contactId.value,
      contactName: contactName.value,
      contactJobTitle: contactJobTitle.value,
      createOpportunity,
      opportunityName: opportunityName.value,
      opportunityAmountFen: amount.value,
      expectedCloseDate: closeDate.value,
      opportunityStage: stage,
      preserveSourceAsFollowup: input.preserveSourceAsFollowup !== false,
    },
  });
}

function sameText(left, right) {
  return String(left || '').trim().toLocaleLowerCase('zh-CN')
    === String(right || '').trim().toLocaleLowerCase('zh-CN');
}

async function authorizedCompanyById(user, companyId, options = {}) {
  if (!companyId) return null;
  if (!canAccessCompany(scopeFor(user), String(companyId))) return null;
  const companies = await searchCompanies(user, '', options);
  return companies.find((item) => String(item.id) === String(companyId)) || null;
}

async function exactAuthorizedCompanies(user, name, options = {}) {
  const companies = await searchCompanies(user, name, options);
  return companies
    .filter((item) => sameText(item.name, name))
    .map((item) => ({ id: item.id, name: item.name }));
}

export async function previewLeadConversion(user, leadId, input = {}) {
  const db = ensureLeadSchema();
  const lead = db.prepare(
    'SELECT * FROM lead_records WHERE tenant_id=? AND id=?',
  ).get(tenantOf(user), String(leadId || ''));
  if (!lead || !canManageLead(user, lead)) return fail('FORBIDDEN', '无权转换该线索');
  if (lead.status === 'CONVERTED') {
    return fail('ALREADY_CONVERTED', '该线索已经转换', {
      customerId: lead.target_customer_id,
      contactId: lead.target_contact_id,
      opportunityId: lead.target_opportunity_id,
    });
  }
  if (lead.status === 'VOID') {
    return fail('INVALID_STATUS', '已作废线索不能转换');
  }
  const effectiveUser = String(lead.owner_userid || '') === String(user?.userid || '')
    ? asObjectAdmin(user)
    : user;
  const normalized = normalizeConversionPlan(lead, { ...input, user: effectiveUser });
  if (!normalized.ok) return normalized;
  const plan = normalized.plan;
  const blockers = [];
  let selectedCustomer = null;
  let companyCandidates = [];
  let contactCandidates = [];

  try {
    if (plan.customerMode === 'existing') {
      if (!plan.customerId) {
        blockers.push({
          code: 'CUSTOMER_ID_REQUIRED',
          message: '请明确选择已有客户，系统不会按同名自动选择第一条',
        });
      } else {
        selectedCustomer = await authorizedCompanyById(user, plan.customerId, input.options);
        if (!selectedCustomer) {
          blockers.push({
            code: 'CUSTOMER_NOT_ACCESSIBLE',
            message: '所选客户不存在、不属于当前租户或超出数据范围',
          });
        }
      }
    } else {
      companyCandidates = await exactAuthorizedCompanies(user, plan.customerName, input.options);
      if (companyCandidates.length) {
        blockers.push({
          code: 'CUSTOMER_CANDIDATES_REQUIRE_SELECTION',
          message: '已有同名客户，请明确选择客户ID；系统不会自动复用或新建重复客户',
          candidates: companyCandidates,
        });
      }
    }

    const customerReadyId = selectedCustomer?.id || null;
    if (plan.contactMode === 'existing') {
      if (!customerReadyId) {
        blockers.push({
          code: 'KNOWN_CUSTOMER_REQUIRED',
          message: '关联已有联系人前必须先选定已有客户',
        });
      } else {
        const people = await listPeopleByCompany(user, customerReadyId, input.options);
        const selected = people.find((item) => String(item.id) === String(plan.contactId));
        if (!selected) {
          blockers.push({
            code: 'CONTACT_NOT_ACCESSIBLE',
            message: '所选联系人不属于该客户或超出数据范围',
          });
        }
      }
    } else if (plan.contactMode === 'new' && customerReadyId) {
      const people = await listPeopleByCompany(user, customerReadyId, input.options);
      contactCandidates = people
        .filter((item) => sameText(item.name, plan.contactName))
        .map((item) => ({
          id: item.id,
          name: item.name,
          jobTitle: item.jobTitle || '',
        }));
      if (contactCandidates.length) {
        blockers.push({
          code: 'CONTACT_CANDIDATES_REQUIRE_SELECTION',
          message: '客户下已有同名联系人，请明确选择联系人ID',
          candidates: contactCandidates,
        });
      }
    }
  } catch (error) {
    return fail('CRM_PREVIEW_FAILED', `客户或联系人预检失败：${error?.message || error}`);
  }

  if (plan.createOpportunity) {
    const owner = verifyOwnerUserid(String(user.userid));
    if (!owner.ok) {
      blockers.push({
        code: 'OWNER_UNVERIFIED',
        message: '当前账号未认证，不能创建可执行的商机负责人',
      });
    }
  }

  return ok({
    lead: leadRow(lead, user),
    plan,
    selectedCustomer,
    companyCandidates,
    contactCandidates,
    blockers,
    canConfirm: blockers.length === 0,
    impact: {
      createCustomer: plan.customerMode === 'new',
      reuseCustomer: plan.customerMode === 'existing',
      createContact: plan.contactMode === 'new',
      reuseContact: plan.contactMode === 'existing',
      createOpportunity: plan.createOpportunity,
      preserveSourceAsFollowup: plan.preserveSourceAsFollowup,
    },
  });
}

function conversionKey(tenantId, actorUserid, requestKey) {
  return `lcr_${digest(`${tenantId}\0${actorUserid}\0${requestKey}`).slice(0, 36)}`;
}

function claimConversion(user, lead, requestKey, plan) {
  const db = ensureLeadSchema();
  const tenantId = tenantOf(user);
  const id = conversionKey(tenantId, user.userid, requestKey);
  const planHash = digest(stableStringify(plan));
  const at = nowSql();
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db.prepare('SELECT * FROM lead_conversion_runs WHERE id=?').get(id);
    if (!existing) {
      const other = db.prepare(
        `SELECT * FROM lead_conversion_runs
         WHERE tenant_id=? AND lead_id=? AND id<>?
         ORDER BY updated_at DESC LIMIT 1`,
      ).get(tenantId, lead.id, id);
      if (other) {
        db.exec('ROLLBACK');
        if (other.status === 'SUCCEEDED') {
          return fail('ALREADY_CONVERTED', '该线索已经由其他转换请求完成');
        }
        if (other.status === 'EXECUTING') {
          return fail('CONVERSION_IN_PROGRESS', '该线索已有转换请求正在执行');
        }
        if (other.customer_id || other.contact_id || other.opportunity_id) {
          return fail(
            'CONVERSION_RECOVERY_REQUIRED',
            '该线索存在部分完成的转换，必须使用原 operationKey 重试',
            { existingConversionId: other.id },
          );
        }
      }
      db.prepare(
        `INSERT INTO lead_conversion_runs
          (id,tenant_id,lead_id,actor_userid,plan_hash,plan_json,status,step,
           customer_id,contact_id,opportunity_id,result_json,error_json,
           attempts,created_at,updated_at)
         VALUES (?,?,?,?,?,?,'EXECUTING','START',NULL,NULL,NULL,NULL,NULL,1,?,?)`,
      ).run(
        id,
        tenantId,
        lead.id,
        String(user.userid),
        planHash,
        JSON.stringify(plan),
        at,
        at,
      );
      db.exec('COMMIT');
      return ok({
        claimed: true,
        row: db.prepare('SELECT * FROM lead_conversion_runs WHERE id=?').get(id),
      });
    }
    if (String(existing.tenant_id) !== tenantId
      || String(existing.actor_userid) !== String(user.userid)
      || String(existing.lead_id) !== String(lead.id)
      || String(existing.plan_hash) !== planHash) {
      db.exec('ROLLBACK');
      return fail('OPERATION_KEY_CONFLICT', '同一 operationKey 已绑定其他线索或转换内容');
    }
    if (existing.status === 'SUCCEEDED') {
      db.exec('ROLLBACK');
      return ok({
        claimed: false,
        replayed: true,
        row: existing,
        result: parseJson(existing.result_json, null),
      });
    }
    if (existing.status === 'EXECUTING') {
      const age = Date.now() - Date.parse(existing.updated_at);
      if (Number.isFinite(age) && age < STALE_EXECUTING_MS) {
        db.exec('ROLLBACK');
        return fail('CONVERSION_IN_PROGRESS', '该线索正在转换，请先查询执行结果');
      }
    }
    db.prepare(
      `UPDATE lead_conversion_runs
       SET status='EXECUTING',error_json=NULL,attempts=attempts+1,updated_at=?
       WHERE id=?`,
    ).run(at, id);
    db.exec('COMMIT');
    return ok({
      claimed: true,
      retrying: true,
      row: db.prepare('SELECT * FROM lead_conversion_runs WHERE id=?').get(id),
    });
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
    return fail('CONVERSION_CLAIM_FAILED', `转换任务领取失败：${error?.message || error}`);
  }
}

function updateConversionStep(runId, fields = {}) {
  const db = ensureLeadSchema();
  const assignments = [];
  const values = [];
  for (const [key, column] of Object.entries({
    step: 'step',
    customerId: 'customer_id',
    contactId: 'contact_id',
    opportunityId: 'opportunity_id',
  })) {
    if (fields[key] !== undefined) {
      assignments.push(`${column}=?`);
      values.push(fields[key]);
    }
  }
  assignments.push('updated_at=?');
  values.push(nowSql(), runId);
  db.prepare(
    `UPDATE lead_conversion_runs SET ${assignments.join(',')} WHERE id=?`,
  ).run(...values);
}

function failConversion(runId, code, message, extra = {}) {
  const db = ensureLeadSchema();
  const error = { code, message, ...extra };
  db.prepare(
    `UPDATE lead_conversion_runs
     SET status='FAILED',error_json=?,updated_at=? WHERE id=?`,
  ).run(JSON.stringify(error), nowSql(), runId);
  return error;
}

function finishConversion(user, lead, runId, ids) {
  const db = ensureLeadSchema();
  const at = nowSql();
  const result = {
    ok: true,
    status: 'SUCCEEDED',
    leadId: lead.id,
    customerId: ids.customerId || null,
    contactId: ids.contactId || null,
    opportunityId: ids.opportunityId || null,
    completedAt: at,
  };
  db.exec('BEGIN IMMEDIATE');
  try {
    const currentLead = db.prepare(
      'SELECT * FROM lead_records WHERE tenant_id=? AND id=?',
    ).get(lead.tenant_id, lead.id);
    if (!currentLead || currentLead.status === 'VOID') {
      const error = new Error('线索已作废，转换结果未应用到线索主档');
      error.code = 'LEAD_VOIDED';
      throw error;
    }
    if (currentLead.status !== 'CONVERTED') {
      db.prepare(
        `UPDATE lead_records
         SET status='CONVERTED',target_customer_id=?,target_contact_id=?,
             target_opportunity_id=?,converted_at=?,revision=revision+1,updated_at=?
         WHERE tenant_id=? AND id=?`,
      ).run(
        ids.customerId || null,
        ids.contactId || null,
        ids.opportunityId || null,
        at,
        at,
        lead.tenant_id,
        lead.id,
      );
      appendChange(db, {
        leadId: lead.id,
        tenantId: lead.tenant_id,
        actor: user.userid,
        type: 'converted',
        diff: {
          customerId: ids.customerId || null,
          contactId: ids.contactId || null,
          opportunityId: ids.opportunityId || null,
        },
        at,
      });
    }
    db.prepare(
      `UPDATE lead_conversion_runs
       SET status='SUCCEEDED',step='DONE',customer_id=?,contact_id=?,
           opportunity_id=?,result_json=?,error_json=NULL,updated_at=?
       WHERE id=?`,
    ).run(
      ids.customerId || null,
      ids.contactId || null,
      ids.opportunityId || null,
      JSON.stringify(result),
      at,
      runId,
    );
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
    throw error;
  }
  return result;
}

async function resolveCompanyForConversion(user, lead, plan, run, options) {
  if (run.customer_id) return run.customer_id;
  updateConversionStep(run.id, { step: 'CUSTOMER' });
  if (plan.customerMode === 'existing') {
    const company = await authorizedCompanyById(user, plan.customerId, options);
    if (!company) {
      const error = new Error('所选客户不可访问');
      error.code = 'CUSTOMER_NOT_ACCESSIBLE';
      throw error;
    }
    updateConversionStep(run.id, { customerId: company.id });
    return company.id;
  }
  const operationKey = `${run.id}:customer`;
  try {
    const recovered = await findCrmRecordByRemoteOperationKey('company', operationKey);
    if (recovered?.id) {
      // A previous process may have created the remote company and died before
      // persisting customer_id. The operation key proves this is the same write.
      const replay = await createCompanyWithAccess(user, plan.customerName, {
        operationKey,
      });
      if (replay?.id) {
        updateConversionStep(run.id, { customerId: replay.id });
        return replay.id;
      }
    }
  } catch {
    // A normal first attempt has no operation-key record. A real provider
    // failure is still surfaced by the exact-match check or create below.
  }
  const exact = await exactAuthorizedCompanies(user, plan.customerName, options);
  if (exact.length) {
    const error = new Error('已有同名客户，必须先选择客户ID');
    error.code = 'CUSTOMER_CANDIDATES_REQUIRE_SELECTION';
    error.candidates = exact;
    throw error;
  }
  const created = await createCompanyWithAccess(user, plan.customerName, {
    operationKey,
  });
  if (!created?.id) {
    const error = new Error('客户创建后未返回稳定ID');
    error.code = 'CUSTOMER_ID_MISSING';
    throw error;
  }
  updateConversionStep(run.id, { customerId: created.id });
  return created.id;
}

async function resolveContactForConversion(user, plan, customerId, run, options) {
  if (run.contact_id) return run.contact_id;
  if (plan.contactMode === 'none') return null;
  updateConversionStep(run.id, { step: 'CONTACT' });
  const people = await listPeopleByCompany(user, customerId, options);
  if (plan.contactMode === 'existing') {
    const existing = people.find((item) => String(item.id) === String(plan.contactId));
    if (!existing) {
      const error = new Error('所选联系人不属于该客户或不可访问');
      error.code = 'CONTACT_NOT_ACCESSIBLE';
      throw error;
    }
    updateConversionStep(run.id, { contactId: existing.id });
    return existing.id;
  }
  const operationKey = `${run.id}:contact`;
  try {
    const recovered = await findCrmRecordByRemoteOperationKey('person', operationKey);
    if (recovered?.id) {
      const replay = await createPerson(user, {
        name: plan.contactName,
        companyId: customerId,
        jobTitle: plan.contactJobTitle || '',
        operationKey,
      });
      if (replay?.id) {
        updateConversionStep(run.id, { contactId: replay.id });
        return replay.id;
      }
    }
  } catch {
    // Continue with same-name detection and the normal create path.
  }
  const sameName = people.filter((item) => sameText(item.name, plan.contactName));
  if (sameName.length) {
    const error = new Error('客户下已有同名联系人，必须先选择联系人ID');
    error.code = 'CONTACT_CANDIDATES_REQUIRE_SELECTION';
    error.candidates = sameName;
    throw error;
  }
  const created = await createPerson(user, {
    name: plan.contactName,
    companyId: customerId,
    jobTitle: plan.contactJobTitle || '',
    operationKey,
  });
  if (!created?.id) {
    const error = new Error('联系人创建后未返回稳定ID');
    error.code = 'CONTACT_ID_MISSING';
    throw error;
  }
  updateConversionStep(run.id, { contactId: created.id });
  return created.id;
}

async function reconcileOpportunity(operationKey, error) {
  try {
    const existing = await findCrmRecordByRemoteOperationKey('opportunity', operationKey);
    if (existing) return existing;
  } catch {
    // Preserve the original provider failure below.
  }
  throw error;
}

async function resolveOpportunityForConversion(user, lead, plan, customerId, run) {
  if (run.opportunity_id) return run.opportunity_id;
  if (!plan.createOpportunity) return null;
  updateConversionStep(run.id, { step: 'OPPORTUNITY' });
  const owner = verifyOwnerUserid(String(user.userid));
  if (!owner.ok) {
    const error = new Error('当前账号未认证，不能创建商机负责人');
    error.code = 'OWNER_UNVERIFIED';
    throw error;
  }
  const operationKey = `${run.id}:opportunity`;
  const ownerMapping = ownerMappingOf(user.userid);
  let opportunity;
  try {
    opportunity = await createOpportunityRecord({
      name: plan.opportunityName,
      stage: plan.opportunityStage,
      amountYuan: plan.opportunityAmountFen == null
        ? undefined
        : plan.opportunityAmountFen / 100,
      closeDate: plan.expectedCloseDate || undefined,
      companyId: customerId,
      ownerMemberId: ownerMapping.memberId || undefined,
      operationKey,
    });
  } catch (error) {
    opportunity = await reconcileOpportunity(operationKey, error);
  }
  if (!opportunity?.id) {
    const error = new Error('商机创建后未返回稳定ID');
    error.code = 'OPPORTUNITY_ID_MISSING';
    throw error;
  }
  const profile = upsertProfile({
    localId: opportunity.id,
    twentyId: opportunity.id,
    customerId,
    entityId: customerId,
    maintenanceOwnerUserid: user.userid,
    decisionOwnerUserid: user.userid,
    status: 'ACTIVE',
    sourceChannel: 'lead_conversion',
  });
  if (!profile.ok) {
    const error = new Error(profile.message || '商机档案写入失败');
    error.code = profile.code || 'OPPORTUNITY_PROFILE_FAILED';
    throw error;
  }
  const members = setMembers(opportunity.id, {
    maintenanceOwnerUserid: user.userid,
    decisionOwnerUserid: user.userid,
    collaboratorUserids: [],
  });
  if (!members.ok) {
    const error = new Error(members.message || '商机人员写入失败');
    error.code = members.code || 'OPPORTUNITY_MEMBERS_FAILED';
    throw error;
  }
  updateConversionStep(run.id, { opportunityId: opportunity.id });
  return opportunity.id;
}

export async function convertLead(user, leadId, input = {}) {
  const requestKey = normalizeRequestKey(input.operationKey ?? input.requestId, 'operationKey');
  if (!requestKey.ok) return requestKey;
  const db = ensureLeadSchema();
  const lead = db.prepare(
    'SELECT * FROM lead_records WHERE tenant_id=? AND id=?',
  ).get(tenantOf(user), String(leadId || ''));
  if (!lead || !canManageLead(user, lead)) return fail('FORBIDDEN', '无权转换该线索');
  const effectiveUser = String(lead.owner_userid || '') === String(user?.userid || '')
    ? asObjectAdmin(user)
    : user;
  const normalized = normalizeConversionPlan(lead, { ...input, user: effectiveUser });
  if (!normalized.ok) return normalized;
  const plan = normalized.plan;
  const claim = claimConversion(user, lead, requestKey.value, plan);
  if (!claim.ok) return claim;
  if (claim.replayed) {
    return {
      ...(claim.result || ok()),
      replayed: true,
      conversionId: claim.row.id,
    };
  }
  let run = claim.row;
  const effectivePlan = run.customer_id
    ? {
      ...plan,
      customerMode: 'existing',
      customerId: run.customer_id,
      ...(run.contact_id
        ? {
          contactMode: 'existing',
          contactId: run.contact_id,
        }
        : {}),
    }
    : {
      ...plan,
      ...(run.contact_id
        ? {
          contactMode: 'existing',
          contactId: run.contact_id,
        }
        : {}),
    };
  const preview = await previewLeadConversion(user, lead.id, {
    ...input,
    ...effectivePlan,
    customerMode: effectivePlan.customerMode,
    customerId: effectivePlan.customerId,
    requestId: undefined,
    operationKey: undefined,
  });
  if (!preview.ok) {
    const error = failConversion(run.id, preview.code, preview.message, preview);
    return { ok: false, partial: Boolean(run.customer_id), conversionId: run.id, ...error };
  }
  if (!preview.canConfirm) {
    const blocker = preview.blockers[0];
    const error = failConversion(run.id, blocker.code, blocker.message, { blockers: preview.blockers });
    return { ok: false, partial: Boolean(run.customer_id), conversionId: run.id, ...error };
  }

  let customerId = run.customer_id || null;
  let contactId = run.contact_id || null;
  let opportunityId = run.opportunity_id || null;
  try {
    customerId = await resolveCompanyForConversion(
      user,
      lead,
      effectivePlan,
      run,
      input.options,
    );
    run = db.prepare('SELECT * FROM lead_conversion_runs WHERE id=?').get(run.id);
    contactId = await resolveContactForConversion(
      user,
      effectivePlan,
      customerId,
      { ...run, contact_id: contactId },
      input.options,
    );
    run = db.prepare('SELECT * FROM lead_conversion_runs WHERE id=?').get(run.id);
    opportunityId = await resolveOpportunityForConversion(
      user,
      lead,
      effectivePlan,
      customerId,
      { ...run, opportunity_id: opportunityId },
    );
    if (opportunityId && plan.preserveSourceAsFollowup) {
      updateConversionStep(run.id, { step: 'FOLLOWUP' });
      const content = lead.source_message || lead.requirement || lead.title;
      try {
        addFollowup(user, { id: opportunityId }, content, {
          requestId: `${run.id}:followup`,
        });
      } catch {
        // 原始内容仍保存在线索活动和来源字段中；跟进同步失败不回滚已创建对象。
      }
    }
    const result = finishConversion(user, lead, run.id, {
      customerId,
      contactId,
      opportunityId,
    });
    return {
      ...result,
      conversionId: run.id,
      conversation: {
        leadId: lead.id,
        customerId,
        contactId,
        opportunityId,
      },
      replayed: false,
    };
  } catch (error) {
    const code = error?.code || 'CONVERSION_FAILED';
    const message = error?.message || '线索转换失败';
    const errorResult = failConversion(run.id, code, message, {
      candidates: error?.candidates || undefined,
    });
    return {
      ok: false,
      partial: Boolean(customerId || contactId || opportunityId),
      status: customerId || contactId || opportunityId ? 'PARTIAL' : 'FAILED',
      conversionId: run.id,
      customerId,
      contactId,
      opportunityId,
      ...errorResult,
      retryable: true,
    };
  }
}

export function getLeadConversion(user, leadId, operationKey) {
  const authError = requireLeadReader(user);
  if (authError) return authError;
  const requestKey = normalizeRequestKey(operationKey, 'operationKey');
  if (!requestKey.ok) return requestKey;
  const db = ensureLeadSchema();
  const lead = db.prepare(
    'SELECT * FROM lead_records WHERE tenant_id=? AND id=?',
  ).get(tenantOf(user), String(leadId || ''));
  if (!lead || !canAccessLead(user, lead)) return fail('NOT_FOUND', '线索不存在或无权访问');
  const id = conversionKey(tenantOf(user), user.userid, requestKey.value);
  const row = db.prepare(
    'SELECT * FROM lead_conversion_runs WHERE tenant_id=? AND id=? AND lead_id=?',
  ).get(tenantOf(user), id, lead.id);
  if (!row) return fail('NOT_FOUND', '未找到该转换请求');
  const conversion = conversionRow(row);
  if (conversion.status === 'EXECUTING'
    && Date.now() - Date.parse(row.updated_at) >= STALE_EXECUTING_MS) {
    conversion.status = 'UNKNOWN';
  }
  return ok({ conversion });
}

/** 仅测试使用：清空本模块表，不影响其他业务表。 */
export function __resetLeadIntakeForTest() {
  const db = ensureLeadSchema();
  db.exec(`
    DELETE FROM lead_conversion_runs;
    DELETE FROM lead_change_history;
    DELETE FROM lead_owner_history;
    DELETE FROM lead_activities;
    DELETE FROM lead_records;
  `);
  return db;
}
