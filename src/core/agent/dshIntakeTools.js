/**
 * DSH-facing opportunity intake adapter.
 *
 * This module does not implement intake itself. It narrows the existing
 * CAP-031..CAP-034 services to one DSH conversation scope and adds a stable,
 * replay-safe request boundary. The DSH model never supplies audit identity;
 * toolGateway must pass the already resolved actor.
 */
import { createHash, randomUUID } from 'node:crypto';

import { findUserByName, resolveUser } from '../authz.js';
import { executeCapability } from '../capabilities/index.js';
import { cancel as cancelChangeDraft } from '../collab/changeDraft.js';
import {
  confirmIntake,
  createIntakeDraft,
  getIntakeView,
  reconcileIntakeRemoteSuccess,
  updateIntakeDraft,
} from '../collab/opportunityIntake.js';
import {
  createCompany,
  createPerson,
  findOpportunityContactLink,
  linkVerifiedOpportunityContact,
  listPeople,
  searchCompanies,
} from '../crm/interactions.js';
import { findCrmRecordByRemoteOperationKey } from '../repo.js';
import { ensureCollab, nowSql } from '../collab/schema.js';
import {
  DRAFT_CONFIRMATION_TICKET_DEFAULTS,
  issueDraftConfirmationTicket,
  verifyDraftConfirmationTicket,
} from './toolTicket.js';

export const DSH_INTAKE_TARGET_TYPE = 'opportunity_intake';
export const DSH_INTAKE_CARD_OBJECT_TYPE = 'dsh_opportunity_intake';

const REQUEST_TABLE = 'dsh_intake_tool_requests';
const OPERATION_TABLE = 'dsh_intake_tool_operations';
const PRESENTATION_TABLE = 'dsh_intake_presentations';
const MAX_USERID_LENGTH = 200;
const MAX_SCOPE_LENGTH = 512;
const MAX_REQUEST_KEY_LENGTH = 200;
const MAX_DRAFT_ID_LENGTH = 200;
const MAX_TENANT_LENGTH = 100;
const OPERATION_TYPES = Object.freeze(['company', 'contact', 'opportunity', 'link']);
const CONFIRMABLE_DRAFT_STATUSES = new Set([
  'COLLECTING',
  'READY',
  'PENDING_CONFIRM',
]);

const PREPARE_FIELDS = new Set([
  'name',
  'customer',
  'entityId',
  'businessType',
  'industry',
  'amountYuan',
  'amount',
  'source',
  'contact',
  'closeDate',
  'requirement',
  'nextStep',
  'region',
  'maintenanceOwner',
  'decisionOwner',
  'maintenanceOwnerUserid',
  'decisionOwnerUserid',
  'collaboratorUserids',
  'approverUserid',
  'approverName',
  'approver',
]);

const PATCH_FIELDS = new Set([
  'name',
  'customer',
  'entityId',
  'businessType',
  'amountYuan',
  'amount',
  'source',
  'contact',
  'closeDate',
  'requirement',
  'nextStep',
  'region',
  'maintenanceOwner',
  'decisionOwner',
  'maintenanceOwnerUserid',
  'decisionOwnerUserid',
  'clearMaintenanceOwner',
  'clearDecisionOwner',
  'collaboratorUserids',
  'roleSlots',
]);

const VIEW_FIELDS = [
  'name',
  'customer',
  'entityId',
  'businessType',
  'categoryCode',
  'amountYuan',
  'source',
  'contact',
  'closeDate',
  'requirement',
  'nextStep',
  'region',
  'maintenanceOwnerUserid',
  'decisionOwnerUserid',
  'collaboratorUserids',
  'roleSlots',
];

const SAFE_MESSAGES = Object.freeze({
  BAD_ARGUMENT: '请求参数无效。',
  MISSING_ACTOR: '缺少可信操作人。',
  MISSING_SCOPE: '缺少会话作用域。',
  MISSING_DRAFT_ID: '缺少商机草稿 ID。',
  MISSING_REQUEST_KEY: '缺少幂等请求键。',
  EXPECTED_REVISION_REQUIRED: '修改或确认时必须提供草稿版本。',
  USER_CONFIRMATION_REQUIRED: '需要用户本轮明确确认后才能执行此操作。',
  MISSING_CUSTOMER: '缺少客户名称。',
  NOT_FOUND: '商机草稿不存在或不属于当前会话。',
  FORBIDDEN: '无权操作当前会话中的商机草稿。',
  STALE_REVISION: '草稿版本已变化，请读取最新版本后重试。',
  CONFIRMATION_NOT_PRESENTED: '当前草稿尚未向用户展示，不能确认。',
  STALE_CONFIRMATION: '草稿在展示后已变化，请重新查看并确认最新版本。',
  CONFIRMATION_EXPIRED: '本次草稿确认已过期，请重新查看后再确认。',
  CONFIRMATION_INVALID: '草稿确认凭据无效，请重新查看后再确认。',
  CONFIRMATION_CONSUMED: '该草稿版本的确认已使用，不能再次提交。',
  CONFIRMATION_IN_PROGRESS: '该草稿版本正在确认，请稍后核对结果。',
  AMBIGUOUS_CONFIRMATION: '当前会话有多份待确认草稿，请先明确要确认或取消哪一份。',
  REQUEST_CONFLICT: '同一请求键已用于不同操作或不同内容。',
  REQUEST_IN_PROGRESS: '同一请求正在处理中。',
  BAD_STATE: '草稿当前状态不允许此操作。',
  CATEGORY_REQUIRED: '商机类别尚未补齐，不能确认建档。',
  OWNER_UNVERIFIED: '负责人未通过企业身份认证。',
  AMBIGUOUS_COMPANY: '存在多个同名客户，无法安全确定建档对象。',
  AMBIGUOUS_CONTACT: '该公司下存在多个同名联系人，无法安全确定联系人。',
  NO_CHANGE: '没有可更新的草稿字段。',
  IN_PROGRESS: '商机草稿正在执行，请稍后读取最新状态。',
  REMOTE_FAILED: '远端写入失败，请使用同一请求核对并重试。',
  REMOTE_UNKNOWN: '远端写入结果尚未确认，请先人工核对并使用原请求恢复。',
  OUTCOME_UNKNOWN: '操作结果尚未确认，请先读取草稿或业务记录，并使用原请求恢复。',
  NOT_ENABLED: '当前版本未开放该能力。',
  PARTIAL_SUCCESS: '操作仅部分完成，请读取草稿核对。',
  INTERNAL_ERROR: '操作暂时不可用，请稍后重试。',
});

function ensureRequestSchema() {
  const db = ensureCollab();
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${REQUEST_TABLE} (
      actor_userid TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      request_key TEXT NOT NULL,
      operation TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      draft_id TEXT,
      status TEXT NOT NULL,
      response_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (actor_userid, scope_key, request_key)
    );
    CREATE INDEX IF NOT EXISTS idx_dsh_intake_request_draft
      ON ${REQUEST_TABLE}(draft_id);
    CREATE TABLE IF NOT EXISTS ${OPERATION_TABLE} (
      actor_userid TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      request_key TEXT NOT NULL,
      operation_key TEXT NOT NULL,
      item_type TEXT NOT NULL,
      status TEXT NOT NULL,
      remote_id TEXT,
      error_code TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (actor_userid, scope_key, request_key, item_type),
      UNIQUE (actor_userid, scope_key, operation_key)
    );
    CREATE INDEX IF NOT EXISTS idx_dsh_intake_operation_request
      ON ${OPERATION_TABLE}(actor_userid, scope_key, request_key);
    CREATE TABLE IF NOT EXISTS ${PRESENTATION_TABLE} (
      presentation_id TEXT PRIMARY KEY,
      tenant TEXT NOT NULL,
      actor_userid TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      draft_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      content_json TEXT NOT NULL,
      preview_json TEXT NOT NULL,
      status TEXT NOT NULL,
      run_id TEXT,
      confirmation_run_id TEXT,
      request_key TEXT,
      token TEXT,
      execution_revision INTEGER,
      execution_hash TEXT,
      expires_at TEXT,
      presented_at TEXT,
      consumed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_dsh_intake_presentation_scope
      ON ${PRESENTATION_TABLE}(tenant, actor_userid, scope_key, draft_id, status);
    CREATE INDEX IF NOT EXISTS idx_dsh_intake_presentation_run
      ON ${PRESENTATION_TABLE}(run_id, status);
  `);
  const presentationColumns = new Set(
    db.prepare(`PRAGMA table_info(${PRESENTATION_TABLE})`)
      .all()
      .map((column) => String(column.name || '')),
  );
  if (!presentationColumns.has('confirmation_run_id')) {
    db.exec(
      `ALTER TABLE ${PRESENTATION_TABLE} ADD COLUMN confirmation_run_id TEXT`,
    );
  }
  return db;
}

function fail(code, extra = {}) {
  return {
    ok: false,
    status: statusForCode(code),
    code,
    message: SAFE_MESSAGES[code] || '操作未完成。',
    ...extra,
  };
}

function statusForCode(code) {
  if (['FORBIDDEN'].includes(code)) return 'forbidden';
  if (['NOT_FOUND'].includes(code)) return 'not_found';
  if (['STALE_REVISION', 'STALE_CONFIRMATION', 'CONFIRMATION_EXPIRED'].includes(code)) {
    return 'stale';
  }
  if ([
    'REQUEST_CONFLICT',
    'REQUEST_IN_PROGRESS',
    'IN_PROGRESS',
    'CONFIRMATION_IN_PROGRESS',
    'CONFIRMATION_CONSUMED',
    'AMBIGUOUS_CONFIRMATION',
    'AMBIGUOUS_COMPANY',
    'AMBIGUOUS_CONTACT',
    'OPERATION_KEY_CONFLICT',
  ].includes(code)) return 'conflict';
  if (code.startsWith('MISSING_') || code.startsWith('EXPECTED_') || code === 'BAD_ARGUMENT') {
    return 'invalid';
  }
  if (['USER_CONFIRMATION_REQUIRED', 'CONFIRMATION_NOT_PRESENTED'].includes(code)) {
    return 'confirmation_required';
  }
  if (code === 'CONFIRMATION_INVALID') return 'forbidden';
  if (['REMOTE_UNKNOWN', 'OUTCOME_UNKNOWN'].includes(code)) return 'unknown';
  return 'failed';
}

function requiredText(value, code, maxLength) {
  if (typeof value !== 'string') return { ok: false, code };
  const text = value.trim();
  if (!text || text.length > maxLength) return { ok: false, code };
  return { ok: true, value: text };
}

function optionalText(value, field, maxLength = 4000) {
  if (value == null) return { ok: true, value: undefined };
  if (typeof value !== 'string') return { ok: false, code: 'BAD_ARGUMENT', field };
  const text = value.trim();
  if (text.length > maxLength) return { ok: false, code: 'BAD_ARGUMENT', field };
  return { ok: true, value: text };
}

function normalizeContext(
  { actor, scopeKey, tenantId } = {},
  { requireRequestKey = false, requestKey } = {},
) {
  const actorId = requiredText(actor?.userid, 'MISSING_ACTOR', MAX_USERID_LENGTH);
  if (!actorId.ok) return actorId;
  const scope = requiredText(scopeKey, 'MISSING_SCOPE', MAX_SCOPE_LENGTH);
  if (!scope.ok) return scope;
  const tenant = requiredText(
    tenantId || actor?.tenantId || 'demo',
    'BAD_ARGUMENT',
    MAX_TENANT_LENGTH,
  );
  if (!tenant.ok) return tenant;
  if (!requireRequestKey) {
    return {
      ok: true,
      actor,
      actorUserId: actorId.value,
      scopeKey: scope.value,
      tenantId: tenant.value,
    };
  }
  const request = requiredText(requestKey, 'MISSING_REQUEST_KEY', MAX_REQUEST_KEY_LENGTH);
  if (!request.ok) return request;
  return {
    ok: true,
    actor,
    actorUserId: actorId.value,
    scopeKey: scope.value,
    tenantId: tenant.value,
    requestKey: request.value,
  };
}

function normalizeDraftId(value) {
  return requiredText(value, 'MISSING_DRAFT_ID', MAX_DRAFT_ID_LENGTH);
}

function normalizeRevision(value, field = 'expectedRevision') {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    return { ok: false, code: 'EXPECTED_REVISION_REQUIRED', field };
  }
  return { ok: true, value };
}

function requireConfirmationIntent(value, expected) {
  if (typeof value === 'string' && value.trim().toLowerCase() === expected) {
    return { ok: true, value: expected };
  }
  return { ok: false, code: 'USER_CONFIRMATION_REQUIRED' };
}

function verifiedOwnerReference(value, field) {
  const parsed = optionalText(value, field, MAX_USERID_LENGTH);
  if (!parsed.ok) return parsed;
  if (!parsed.value) return { ok: true, value: undefined };
  const byName = findUserByName(parsed.value);
  if (byName?.userid) {
    return { ok: true, value: String(byName.userid) };
  }
  try {
    const byUserid = resolveUser(parsed.value);
    if (byUserid?.userid) {
      return { ok: true, value: String(byUserid.userid) };
    }
  } catch {
    // The caller receives one safe validation error below.
  }
  return { ok: false, code: 'OWNER_UNVERIFIED', field };
}

function resolvedOwnerFields(raw, { allowClear = false } = {}) {
  const output = {};
  for (const [nameField, useridField] of [
    ['maintenanceOwner', 'maintenanceOwnerUserid'],
    ['decisionOwner', 'decisionOwnerUserid'],
  ]) {
    const nameValue = raw[nameField];
    const useridValue = raw[useridField];
    const resolvedName = verifiedOwnerReference(nameValue, nameField);
    if (!resolvedName.ok) return resolvedName;
    const parsedUserid = optionalText(useridValue, useridField, MAX_USERID_LENGTH);
    if (!parsedUserid.ok) return parsedUserid;
    if (
      resolvedName.value
      && parsedUserid.value
      && resolvedName.value !== parsedUserid.value
    ) {
      return { ok: false, code: 'BAD_ARGUMENT', field: nameField };
    }
    const resolved = resolvedName.value || parsedUserid.value;
    if (resolved) {
      output[useridField] = resolved;
    } else if (
      allowClear
      && (raw[nameField] === '' || raw[useridField] === '')
    ) {
      output[useridField] = '';
    }
  }
  return { ok: true, output };
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function rejectUnknownFields(value, allowed) {
  return Object.keys(value).find((key) => !allowed.has(key)) || null;
}

function sanitizePrepareInput(rawInput) {
  if (!isPlainObject(rawInput)) return { ok: false, code: 'BAD_ARGUMENT', field: 'input' };
  const unknown = rejectUnknownFields(rawInput, PREPARE_FIELDS);
  if (unknown) return { ok: false, code: 'BAD_ARGUMENT', field: unknown };

  const customer = requiredText(rawInput.customer, 'MISSING_CUSTOMER', 200);
  if (!customer.ok) return customer;

  const output = { customer: customer.value };
  const textFields = [
    ['name', 300],
    ['entityId', 200],
    ['source', 120],
    ['contact', 200],
    ['closeDate', 40],
    ['requirement', 8000],
    ['nextStep', 2000],
    ['region', 120],
    ['approverUserid', 200],
    ['approverName', 200],
  ];
  for (const [field, maxLength] of textFields) {
    const parsed = optionalText(rawInput[field], field, maxLength);
    if (!parsed.ok) return parsed;
    if (parsed.value !== undefined && parsed.value !== '') output[field] = parsed.value;
  }
  if (!output.approverUserid && rawInput.approver) {
    const approver = optionalText(rawInput.approver, 'approver', 200);
    if (!approver.ok) return approver;
    if (approver.value) output.approverUserid = approver.value;
  }

  const businessType = rawInput.businessType ?? rawInput.industry;
  const normalizedBusinessType = optionalText(businessType, 'businessType', 120);
  if (!normalizedBusinessType.ok) return normalizedBusinessType;
  if (normalizedBusinessType.value) output.businessType = normalizedBusinessType.value;

  const owners = resolvedOwnerFields(rawInput);
  if (!owners.ok) return owners;
  Object.assign(output, owners.output);

  const amount = rawInput.amountYuan ?? rawInput.amount;
  if (amount != null) {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || amount > 1e13) {
      return { ok: false, code: 'BAD_ARGUMENT', field: 'amountYuan' };
    }
    output.amountYuan = amount;
  }

  if (rawInput.collaboratorUserids != null) {
    if (!Array.isArray(rawInput.collaboratorUserids) || rawInput.collaboratorUserids.length > 50) {
      return { ok: false, code: 'BAD_ARGUMENT', field: 'collaboratorUserids' };
    }
    const ids = [];
    for (const value of rawInput.collaboratorUserids) {
      const id = requiredText(value, 'BAD_ARGUMENT', MAX_USERID_LENGTH);
      if (!id.ok) return { ...id, field: 'collaboratorUserids' };
      if (!ids.includes(id.value)) ids.push(id.value);
    }
    output.collaboratorUserids = ids;
  }

  return { ok: true, input: output };
}

function sanitizePatchInput(rawPatch) {
  if (!isPlainObject(rawPatch)) return { ok: false, code: 'BAD_ARGUMENT', field: 'patch' };
  const unknown = rejectUnknownFields(rawPatch, PATCH_FIELDS);
  if (unknown) return { ok: false, code: 'BAD_ARGUMENT', field: unknown };

  const output = {};
  const textFields = [
    ['name', 300],
    ['customer', 200],
    ['entityId', 200],
    ['businessType', 120],
    ['source', 120],
    ['contact', 200],
    ['closeDate', 40],
    ['requirement', 8000],
    ['nextStep', 2000],
    ['region', 120],
  ];
  for (const [field, maxLength] of textFields) {
    if (!Object.prototype.hasOwnProperty.call(rawPatch, field)) continue;
    if (rawPatch[field] == null || rawPatch[field] === '') {
      output[field] = '';
      continue;
    }
    const parsed = optionalText(rawPatch[field], field, maxLength);
    if (!parsed.ok) return parsed;
    output[field] = parsed.value;
  }

  const owners = resolvedOwnerFields(rawPatch, { allowClear: true });
  if (!owners.ok) return owners;
  Object.assign(output, owners.output);

  const amount = rawPatch.amountYuan ?? rawPatch.amount;
  if (amount != null) {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || amount > 1e13) {
      return { ok: false, code: 'BAD_ARGUMENT', field: 'amountYuan' };
    }
    output.amountYuan = amount;
  }

  for (const field of ['clearMaintenanceOwner', 'clearDecisionOwner']) {
    if (rawPatch[field] !== undefined) {
      if (typeof rawPatch[field] !== 'boolean') {
        return { ok: false, code: 'BAD_ARGUMENT', field };
      }
      output[field] = rawPatch[field];
    }
  }

  if (rawPatch.collaboratorUserids !== undefined) {
    if (!Array.isArray(rawPatch.collaboratorUserids) || rawPatch.collaboratorUserids.length > 50) {
      return { ok: false, code: 'BAD_ARGUMENT', field: 'collaboratorUserids' };
    }
    const ids = [];
    for (const value of rawPatch.collaboratorUserids) {
      const id = requiredText(value, 'BAD_ARGUMENT', MAX_USERID_LENGTH);
      if (!id.ok) return { ...id, field: 'collaboratorUserids' };
      if (!ids.includes(id.value)) ids.push(id.value);
    }
    output.collaboratorUserids = ids;
  }

  if (rawPatch.roleSlots !== undefined) {
    if (!isPlainObject(rawPatch.roleSlots) || Object.keys(rawPatch.roleSlots).length > 30) {
      return { ok: false, code: 'BAD_ARGUMENT', field: 'roleSlots' };
    }
    const slots = {};
    for (const [role, value] of Object.entries(rawPatch.roleSlots)) {
      if (!role || role.length > 80) return { ok: false, code: 'BAD_ARGUMENT', field: 'roleSlots' };
      if (value == null || value === '') continue;
      const id = requiredText(value, 'BAD_ARGUMENT', MAX_USERID_LENGTH);
      if (!id.ok) return { ...id, field: `roleSlots.${role}` };
      slots[role] = id.value;
    }
    output.roleSlots = slots;
  }

  if (Object.keys(output).length === 0) return { ok: false, code: 'NO_CHANGE' };
  return { ok: true, patch: output };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value);
}

function requestHash(operation, payload) {
  return createHash('sha256')
    .update(canonicalJson({ operation, payload }))
    .digest('hex');
}

function normalizedAssignmentContent(view, people) {
  const names = new Map(
    (Array.isArray(people) ? people : [])
      .map((person) => [
        String(person?.userid || '').trim(),
        String(person?.name || '').trim(),
      ])
      .filter(([userid, name]) => userid && name),
  );
  const person = (rawUserid, field) => {
    const userid = String(rawUserid || '').trim();
    if (!userid) return { ok: true, value: null };
    const name = names.get(userid);
    if (!name) return { ok: false, code: 'OWNER_UNVERIFIED', field };
    return { ok: true, value: { userid, name } };
  };

  const maintenanceOwner = person(view?.maintenanceOwnerUserid, 'maintenanceOwnerUserid');
  if (!maintenanceOwner.ok) return maintenanceOwner;
  const decisionOwner = person(view?.decisionOwnerUserid, 'decisionOwnerUserid');
  if (!decisionOwner.ok) return decisionOwner;
  const collaborators = [];
  for (const rawUserid of Array.isArray(view?.collaboratorUserids)
    ? view.collaboratorUserids
    : []) {
    const collaborator = person(rawUserid, 'collaboratorUserids');
    if (!collaborator.ok) return collaborator;
    if (collaborator.value) collaborators.push(collaborator.value);
  }
  const roleSlots = [];
  for (const [role, rawUserid] of Object.entries(
    view?.roleSlots && typeof view.roleSlots === 'object' ? view.roleSlots : {},
  )) {
    const slot = person(rawUserid, `roleSlots.${role}`);
    if (!slot.ok) return slot;
    if (slot.value) roleSlots.push({ role: String(role).trim(), ...slot.value });
  }
  return {
    ok: true,
    value: {
      maintenanceOwner: maintenanceOwner.value,
      decisionOwner: decisionOwner.value,
      collaborators,
      roleSlots,
    },
  };
}

function normalizedContent(view, missing = [], pending = false, people = []) {
  const safe = safeView(view);
  for (const [field, value] of Object.entries(safe)) {
    if (typeof value === 'string') safe[field] = value.trim();
  }
  const assignments = normalizedAssignmentContent(safe, people);
  if (!assignments.ok) return assignments;
  return {
    ok: true,
    content: {
      view: safe,
      assignments: assignments.value,
      missing: normalizeMissingItems(missing),
      pending: pending === true,
    },
  };
}

function confirmationContentHash(content) {
  return createHash('sha256')
    .update(canonicalJson(content))
    .digest('hex');
}

function confirmationPreview(content) {
  const view = content.view || {};
  const amount = Number(view.amountYuan);
  const fields = [
    ['客户', view.customer],
    ['联系人', view.contact],
    ['商机', view.name],
    ['业务类型', view.businessType],
    ['金额', Number.isFinite(amount) ? `${amount} 元` : null],
    ['预计成交', view.closeDate],
    ['需求', view.requirement],
    ['下一步', view.nextStep],
    ['主维护人', content.assignments?.maintenanceOwner?.name],
    ['决策负责人', content.assignments?.decisionOwner?.name],
    [
      '协作人',
      (content.assignments?.collaborators || [])
        .map((person) => person.name)
        .filter(Boolean)
        .join('、'),
    ],
    [
      '岗位负责人',
      (content.assignments?.roleSlots || [])
        .map((slot) => `${slot.role}：${slot.name}`)
        .join('；'),
    ],
  ]
    .filter(([, value]) => value != null && String(value).trim() !== '')
    .map(([label, value]) => ({ label, value: String(value).trim() }));
  const missing = Array.isArray(content.missing) ? content.missing : [];
  if (missing.length) {
    fields.push({ label: '待补', value: missing.join('、') });
  }
  return {
    title: '待确认 · 商机草稿',
    summary: `草稿版本 v${content.revision ?? ''}，请核对后回复“确认”或“取消”。`,
    fields,
    missing,
    pending: content.pending === true,
  };
}

function operationKeyFor(context, itemType) {
  return `confirm:${context.requestKey}:${itemType}`;
}

function ensureOperationRows(db, context) {
  const now = nowSql();
  const statement = db.prepare(
    `INSERT OR IGNORE INTO ${OPERATION_TABLE}
      (actor_userid,scope_key,request_key,operation_key,item_type,status,remote_id,error_code,created_at,updated_at)
     VALUES (?,?,?,?,?,'PENDING',NULL,NULL,?,?)`,
  );
  for (const itemType of OPERATION_TYPES) {
    statement.run(
      context.actorUserId,
      context.scopeKey,
      context.requestKey,
      operationKeyFor(context, itemType),
      itemType,
      now,
      now,
    );
  }
}

function operationRows(db, context) {
  return db.prepare(
    `SELECT item_type,operation_key,status,remote_id,error_code,updated_at
       FROM ${OPERATION_TABLE}
      WHERE actor_userid=? AND scope_key=? AND request_key=?
      ORDER BY CASE item_type
        WHEN 'company' THEN 1 WHEN 'contact' THEN 2
        WHEN 'opportunity' THEN 3 WHEN 'link' THEN 4 ELSE 5 END`,
  ).all(context.actorUserId, context.scopeKey, context.requestKey);
}

function safeOperations(db, context) {
  try {
    return operationRows(db, context).map((row) => ({
      type: row.item_type,
      operationKey: row.operation_key,
      status: row.status,
      remoteId: row.remote_id || null,
      errorCode: row.error_code || null,
      updatedAt: row.updated_at,
    }));
  } catch {
    return [];
  }
}

function operationRow(db, context, itemType) {
  return db.prepare(
    `SELECT * FROM ${OPERATION_TABLE}
      WHERE actor_userid=? AND scope_key=? AND request_key=? AND item_type=?`,
  ).get(context.actorUserId, context.scopeKey, context.requestKey, itemType) || null;
}

function setOperation(db, context, itemType, status, { remoteId = null, errorCode = null } = {}) {
  try {
    const updated = db.prepare(
      `UPDATE ${OPERATION_TABLE}
          SET operation_key=?, status=?, remote_id=?, error_code=?, updated_at=?
        WHERE actor_userid=? AND scope_key=? AND request_key=? AND item_type=?`,
    ).run(
      operationKeyFor(context, itemType),
      status,
      remoteId,
      errorCode,
      nowSql(),
      context.actorUserId,
      context.scopeKey,
      context.requestKey,
      itemType,
    );
    return updated.changes === 1;
  } catch {
    return false;
  }
}

function claimOperation(db, context, itemType) {
  try {
    const claimed = db.prepare(
      `UPDATE ${OPERATION_TABLE}
          SET operation_key=?, status='IN_PROGRESS', remote_id=NULL, error_code=NULL, updated_at=?
        WHERE actor_userid=? AND scope_key=? AND request_key=? AND item_type=?
          AND status IN ('PENDING','FAILED','BLOCKED','IN_PROGRESS','UNKNOWN')`,
    ).run(
      operationKeyFor(context, itemType),
      nowSql(),
      context.actorUserId,
      context.scopeKey,
      context.requestKey,
      itemType,
    );
    if (claimed.changes === 1) return { ok: true, claimed: true };
    const current = operationRow(db, context, itemType);
    if (current?.status === 'SUCCEEDED' && current.remote_id) {
      return { ok: true, claimed: false, remoteId: current.remote_id };
    }
    return { ok: false, status: current?.status || 'UNKNOWN' };
  } catch {
    return { ok: false, status: 'UNKNOWN' };
  }
}

function blockDependentOperations(db, context, itemType, { includeSelf = false } = {}) {
  const start = OPERATION_TYPES.indexOf(itemType) + (includeSelf ? 0 : 1);
  for (const dependent of OPERATION_TYPES.slice(Math.max(0, start))) {
    const row = operationRow(db, context, dependent);
    if (!row || row.status === 'SUCCEEDED' || row.status === 'SKIPPED') continue;
    setOperation(db, context, dependent, 'BLOCKED', { errorCode: 'DEPENDENCY_NOT_RESOLVED' });
  }
}

function requestRow(db, context) {
  return db.prepare(
    `SELECT * FROM ${REQUEST_TABLE}
      WHERE actor_userid=? AND scope_key=? AND request_key=?`,
  ).get(context.actorUserId, context.scopeKey, context.requestKey);
}

function requestMismatch(row, operation, hash) {
  return row.operation !== operation || row.request_hash !== hash;
}

function parseJson(value, fallback = null) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function safeStoredResponse(row) {
  const response = parseJson(row.response_json, null);
  if (!response || typeof response !== 'object') return null;
  return {
    ...response,
    idempotent: response.ok === true,
    replayed: true,
  };
}

function storedRequestStatus(response) {
  if (response.ok) return 'COMPLETED';
  if ([
    'REMOTE_FAILED',
    'REMOTE_UNKNOWN',
    'OUTCOME_UNKNOWN',
    'IN_PROGRESS',
  ].includes(response.code) || response.partialSuccess === true) {
    return 'UNKNOWN';
  }
  return 'COMPLETED';
}

function persistResponse(db, context, draftId, response) {
  try {
    const status = storedRequestStatus(response);
    const responseJson = JSON.stringify(response);
    const updated = db.prepare(
      `UPDATE ${REQUEST_TABLE}
          SET draft_id=COALESCE(?, draft_id), status=?, response_json=?, updated_at=?
        WHERE actor_userid=? AND scope_key=? AND request_key=?`,
    ).run(
      draftId || null,
      status,
      responseJson,
      nowSql(),
      context.actorUserId,
      context.scopeKey,
      context.requestKey,
    );
    if (updated.changes !== 1) return false;
    const stored = db.prepare(
      `SELECT status,response_json FROM ${REQUEST_TABLE}
        WHERE actor_userid=? AND scope_key=? AND request_key=?`,
    ).get(context.actorUserId, context.scopeKey, context.requestKey);
    return stored?.status === status && stored.response_json === responseJson;
  } catch {
    return false;
  }
}

function persistOrUnknown(db, context, draftId, response) {
  if (persistResponse(db, context, draftId, response)) return response;
  const operations = safeOperations(db, context);
  const extra = {
    draftId,
    operations,
    partialSuccess: operations.some((operation) => operation.status === 'SUCCEEDED'),
    persistFailed: true,
    recoveryAction: '请先读取草稿和业务记录核对，使用同一请求恢复。',
  };
  if (typeof response.number === 'string') extra.number = response.number;
  if (typeof response.twentyId === 'string') extra.twentyId = response.twentyId;
  if (typeof response.businessStatus === 'string') extra.businessStatus = response.businessStatus;
  if (typeof response.draftStatus === 'string') extra.draftStatus = response.draftStatus;
  if (Number.isInteger(response.revision)) extra.revision = response.revision;
  for (const field of ['companyId', 'contactId', 'personId', 'opportunityId', 'linkId']) {
    if (typeof response[field] === 'string') extra[field] = response[field];
  }
  return fail('OUTCOME_UNKNOWN', extra);
}

function claimRequest(db, context, operation, hash, draftId = null) {
  try {
    const existing = requestRow(db, context);
    if (existing) {
      if (requestMismatch(existing, operation, hash)) return { kind: 'conflict' };
      return { kind: existing.status === 'COMPLETED' ? 'completed' : 'resume', row: existing };
    }
    const now = nowSql();
    db.prepare(
      `INSERT INTO ${REQUEST_TABLE}
        (actor_userid,scope_key,request_key,operation,request_hash,draft_id,status,response_json,created_at,updated_at)
       VALUES (?,?,?,?,?,?, 'IN_PROGRESS', NULL, ?, ?)`,
    ).run(
      context.actorUserId,
      context.scopeKey,
      context.requestKey,
      operation,
      hash,
      draftId,
      now,
      now,
    );
    return { kind: 'claimed' };
  } catch {
    try {
      const raced = requestRow(db, context);
      if (!raced) return { kind: 'error' };
      if (requestMismatch(raced, operation, hash)) return { kind: 'conflict' };
      return { kind: raced.status === 'COMPLETED' ? 'completed' : 'resume', row: raced };
    } catch {
      return { kind: 'error' };
    }
  }
}

function rollbackQuietly(db) {
  try {
    db.exec('ROLLBACK');
  } catch {
    // Preserve the original failure.
  }
}

function migrateExpiredDraftRow(db, row, nowMs = Date.now()) {
  if (
    !row
    || !CONFIRMABLE_DRAFT_STATUSES.has(String(row.status || ''))
    || !row.expires_at
  ) {
    return { ok: true, row };
  }
  const expiresAt = Date.parse(row.expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt > Number(nowMs)) {
    return { ok: true, row };
  }
  const ts = new Date(Number(nowMs)).toISOString();
  try {
    db.exec('BEGIN IMMEDIATE');
    const fresh = db.prepare('SELECT * FROM change_drafts WHERE id=?').get(row.id);
    if (!fresh) {
      db.exec('COMMIT');
      return { ok: true, row: null };
    }
    const freshExpiresAt = Date.parse(fresh.expires_at || '');
    if (
      CONFIRMABLE_DRAFT_STATUSES.has(String(fresh.status || ''))
      && Number.isFinite(freshExpiresAt)
      && freshExpiresAt <= Number(nowMs)
    ) {
      db.prepare(
        `UPDATE change_drafts
            SET status='EXPIRED', updated_at=?
          WHERE id=? AND status=? AND revision=?`,
      ).run(ts, fresh.id, fresh.status, fresh.revision);
      db.prepare(
        "UPDATE change_confirm_tasks SET status='EXPIRED' WHERE draft_id=? AND status='PENDING'",
      ).run(fresh.id);
      db.prepare(
        `UPDATE ${PRESENTATION_TABLE}
            SET status='SUPERSEDED', updated_at=?
          WHERE tenant=? AND actor_userid=? AND scope_key=? AND draft_id=?
            AND status IN ('PREPARED','PRESENTED')`,
      ).run(
        ts,
        row.tenant,
        row.initiator_userid,
        row.channel_id,
        fresh.id,
      );
    }
    const migrated = db.prepare('SELECT * FROM change_drafts WHERE id=?').get(fresh.id);
    db.exec('COMMIT');
    return { ok: true, row: migrated || null };
  } catch {
    rollbackQuietly(db);
    return { ok: false };
  }
}

function invalidateStalePresentations(db, context, draftId, nowMs = Date.now()) {
  const ts = new Date(Number(nowMs)).toISOString();
  try {
    db.exec('BEGIN IMMEDIATE');
    const consuming = db.prepare(
      `SELECT 1 FROM ${PRESENTATION_TABLE}
        WHERE tenant=? AND actor_userid=? AND scope_key=? AND draft_id=?
          AND status='CONSUMING'
        LIMIT 1`,
    ).get(context.tenantId, context.actorUserId, context.scopeKey, draftId);
    if (consuming) {
      db.exec('ROLLBACK');
      return fail('CONFIRMATION_IN_PROGRESS');
    }
    db.prepare(
      `UPDATE ${PRESENTATION_TABLE}
          SET status='SUPERSEDED', updated_at=?
        WHERE tenant=? AND actor_userid=? AND scope_key=? AND draft_id=?
          AND status IN ('PREPARED','PRESENTED')`,
    ).run(ts, context.tenantId, context.actorUserId, context.scopeKey, draftId);
    db.exec('COMMIT');
    return { ok: true };
  } catch {
    rollbackQuietly(db);
    return fail('INTERNAL_ERROR');
  }
}

function loadOwnedDraft(context, rawDraftId) {
  const draftId = normalizeDraftId(rawDraftId);
  if (!draftId.ok) return draftId;
  try {
    const db = ensureRequestSchema();
    let row = db.prepare('SELECT * FROM change_drafts WHERE id=?').get(draftId.value);
    if (
      !row
      || row.target_type !== DSH_INTAKE_TARGET_TYPE
      || String(row.tenant || '') !== context.tenantId
    ) {
      return fail('NOT_FOUND');
    }
    if (String(row.initiator_userid || '') !== context.actorUserId) {
      return fail('FORBIDDEN');
    }
    if (String(row.channel_id || '') !== context.scopeKey || row.channel_type !== 'dsh') {
      return fail('FORBIDDEN');
    }
    const migrated = migrateExpiredDraftRow(db, row);
    if (!migrated.ok) return fail('INTERNAL_ERROR');
    row = migrated.row;
    if (!row) return fail('NOT_FOUND');
    return { ok: true, row, draftId: draftId.value };
  } catch {
    return fail('INTERNAL_ERROR');
  }
}

function missingItemLabel(item) {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object') return '';
  return String(item.label || item.name || item.key || '').trim();
}

function normalizeMissingItems(value) {
  const labels = Array.isArray(value) ? value.map(missingItemLabel).filter(Boolean) : [];
  return [...new Set(labels)];
}

function safeView(view) {
  const output = {};
  if (!view || typeof view !== 'object') return output;
  for (const field of VIEW_FIELDS) {
    if (view[field] === undefined) continue;
    if (field === 'amountYuan') {
      const amount = Number(view[field]);
      output[field] = Number.isFinite(amount) ? amount : view[field];
      continue;
    }
    if (field === 'collaboratorUserids') {
      output[field] = [...new Set(
        (Array.isArray(view[field]) ? view[field] : [])
          .map((value) => String(value || '').trim())
          .filter(Boolean),
      )].slice(0, 50);
      continue;
    }
    if (field === 'roleSlots') {
      output[field] = Object.fromEntries(
        Object.entries(view[field] && typeof view[field] === 'object' ? view[field] : {})
          .map(([role, userid]) => [
            String(role || '').trim(),
            String(userid || '').trim(),
          ])
          .filter(([role, userid]) => role && userid)
          .slice(0, 30),
      );
      continue;
    }
    output[field] = view[field];
  }
  return output;
}

function normalizeStringList(value) {
  return normalizeMissingItems(value);
}

function presentationContext(row) {
  return {
    ok: true,
    actor: { userid: row.actor_userid, tenantId: row.tenant },
    actorUserId: row.actor_userid,
    scopeKey: row.scope_key,
    tenantId: row.tenant,
  };
}

function loadPresentation(db, presentationId) {
  return db.prepare(`SELECT * FROM ${PRESENTATION_TABLE} WHERE presentation_id=?`)
    .get(String(presentationId || '')) || null;
}

function expirePresentations(db, nowMs = Date.now()) {
  const now = new Date(Number(nowMs)).toISOString();
  db.prepare(
    `UPDATE ${PRESENTATION_TABLE}
        SET status='EXPIRED', updated_at=?
      WHERE status='PRESENTED'
        AND expires_at IS NOT NULL AND expires_at<=?`,
  ).run(now, now);
}

function currentPresentationContent(context, draftId, { revision, view, missing, pending } = {}) {
  const owned = loadOwnedDraft(context, draftId);
  if (!owned.ok) return owned;
  if (revision != null && Number(owned.row.revision) !== Number(revision)) {
    return fail('STALE_CONFIRMATION', { currentRevision: owned.row.revision });
  }
  const viewResult = getIntakeView(owned.draftId);
  if (!viewResult.ok) return serviceFailure(viewResult);
  const normalized = normalizedContent(
    view ?? viewResult.view,
    missing ?? viewResult.missing,
    pending ?? viewResult.pending,
    viewResult.people,
  );
  if (!normalized.ok) return normalized;
  const content = normalized.content;
  content.revision = Number(viewResult.revision ?? owned.row.revision);
  return {
    ok: true,
    owned,
    revision: content.revision,
    content,
    contentHash: confirmationContentHash(content),
  };
}

function stagePresentation({
  context,
  draftId,
  revision,
  view,
  missing,
  pending,
  runId = null,
  now = Date.now(),
}) {
  const current = currentPresentationContent(context, draftId, {
    revision,
    view,
    missing,
    pending,
  });
  if (!current.ok) return current;
  if (!CONFIRMABLE_DRAFT_STATUSES.has(String(current.owned.row.status || ''))) {
    return fail(
      current.owned.row.status === 'EXPIRED'
        ? 'CONFIRMATION_EXPIRED'
        : 'BAD_STATE',
      { currentStatus: current.owned.row.status },
    );
  }
  const db = ensureRequestSchema();
  const presentationId = `prs-${randomUUID()}`;
  const ts = new Date(Number(now)).toISOString();
  const preview = confirmationPreview(current.content);
  db.prepare(
    `UPDATE ${PRESENTATION_TABLE}
        SET status='SUPERSEDED', updated_at=?
      WHERE tenant=? AND actor_userid=? AND scope_key=? AND draft_id=?
        AND status='PREPARED' AND COALESCE(run_id,'')=?`,
  ).run(ts, context.tenantId, context.actorUserId, current.owned.draftId, runId || '');
  db.prepare(
    `INSERT INTO ${PRESENTATION_TABLE}
      (presentation_id,tenant,actor_userid,scope_key,draft_id,revision,content_hash,
       content_json,preview_json,status,run_id,request_key,token,execution_revision,
       execution_hash,expires_at,presented_at,consumed_at,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?, 'PREPARED',?,NULL,NULL,NULL,NULL,NULL,NULL,NULL,?,?)`,
  ).run(
    presentationId,
    context.tenantId,
    context.actorUserId,
    context.scopeKey,
    current.owned.draftId,
    current.revision,
    current.contentHash,
    JSON.stringify(current.content),
    JSON.stringify(preview),
    runId || null,
    ts,
    ts,
  );
  return {
    ok: true,
    presentationId,
    draftId: current.owned.draftId,
    revision: current.revision,
    contentHash: current.contentHash,
    preview,
  };
}

export function stageResponseForRun(response, context, runId, now = Date.now()) {
  if (!response?.ok || !runId) return response;
  stagePresentation({
    context,
    draftId: response.draftId,
    revision: response.revision,
    view: response.view,
    missing: response.missing,
    pending: response.pending,
    runId,
    now,
  });
  return response;
}

function hasConfirmationAttempt(db, runId) {
  return Boolean(db.prepare(
    `SELECT 1 FROM ${REQUEST_TABLE}
      WHERE request_key=? LIMIT 1`,
  ).get(`${runId}:crm.intake.confirm`));
}

/**
 * Return the deterministic draft content staged during a DSH run. The bot and
 * web renderers use this instead of model-authored draft fields.
 */
export function presentationForRun(runId) {
  const id = String(runId || '').trim();
  if (!id) return null;
  try {
    const db = ensureRequestSchema();
    const row = db.prepare(
      `SELECT * FROM ${PRESENTATION_TABLE}
        WHERE run_id=? AND status IN ('PREPARED','PRESENTED')
        ORDER BY created_at DESC LIMIT 1`,
    ).get(id);
    if (!row) return null;
    const preview = parseJson(row.preview_json, null);
    if (!preview || typeof preview !== 'object') return null;
    return {
      presentationId: row.presentation_id,
      draftId: row.draft_id,
      revision: Number(row.revision),
      contentHash: row.content_hash,
      fields: Array.isArray(preview.fields) ? preview.fields : [],
      missing: Array.isArray(preview.missing) ? preview.missing : [],
      pending: preview.pending === true,
      title: String(preview.title || '待确认 · 商机草稿'),
      summary: String(preview.summary || '请核对草稿后确认。'),
    };
  } catch {
    return null;
  }
}

function markPresentationPresented(db, row, { now = Date.now(), secret } = {}) {
  const context = presentationContext(row);
  const current = currentPresentationContent(context, row.draft_id, {
    revision: row.revision,
  });
  if (!current.ok) return current;
  if (current.contentHash !== row.content_hash) {
    db.prepare(
      `UPDATE ${PRESENTATION_TABLE}
          SET status='STALE', updated_at=? WHERE presentation_id=? AND status='PREPARED'`,
    ).run(new Date(Number(now)).toISOString(), row.presentation_id);
    return fail('STALE_CONFIRMATION', { currentRevision: current.revision });
  }
  const issued = issueDraftConfirmationTicket({
    tenantId: row.tenant,
    actorUserId: row.actor_userid,
    scopeKey: row.scope_key,
    draftId: row.draft_id,
    revision: Number(row.revision),
    contentHash: row.content_hash,
    ttlSeconds: DRAFT_CONFIRMATION_TICKET_DEFAULTS.ttlSeconds,
    secret,
    now,
    nonce: row.presentation_id,
  });
  const presentedAt = new Date(Number(now)).toISOString();
  const expiresAt = new Date(Number(issued.claims.exp) * 1000).toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `UPDATE ${PRESENTATION_TABLE}
          SET status='SUPERSEDED', updated_at=?
        WHERE tenant=? AND actor_userid=? AND scope_key=? AND draft_id=?
          AND presentation_id<>? AND status='PRESENTED'`,
    ).run(
      presentedAt,
      row.tenant,
      row.actor_userid,
      row.scope_key,
      row.draft_id,
      row.presentation_id,
    );
    const changed = db.prepare(
      `UPDATE ${PRESENTATION_TABLE}
          SET status='PRESENTED', token=?, expires_at=?, presented_at=?, updated_at=?
        WHERE presentation_id=? AND status='PREPARED' AND content_hash=?`,
    ).run(
      issued.token,
      expiresAt,
      presentedAt,
      presentedAt,
      row.presentation_id,
      row.content_hash,
    );
    if (changed.changes !== 1) {
      db.exec('ROLLBACK');
      return fail('CONFIRMATION_NOT_PRESENTED');
    }
    db.exec('COMMIT');
  } catch {
    try { db.exec('ROLLBACK'); } catch {}
    return fail('INTERNAL_ERROR');
  }
  return {
    ok: true,
    presentationId: row.presentation_id,
    draftId: row.draft_id,
    revision: Number(row.revision),
    contentHash: row.content_hash,
    expiresAt,
    confirmationToken: issued.token,
  };
}

/**
 * Mark the deterministic snapshot for a successfully delivered DSH response
 * as presented. WeCom calls this after the transport acknowledges send; web
 * calls it when the response is exposed by the server.
 */
export function markPresentedForRun({ runId, now = Date.now(), secret } = {}) {
  const id = String(runId || '').trim();
  if (!id) return fail('CONFIRMATION_NOT_PRESENTED');
  try {
    const db = ensureRequestSchema();
    if (hasConfirmationAttempt(db, id)) return fail('CONFIRMATION_IN_PROGRESS');
    const row = db.prepare(
      `SELECT * FROM ${PRESENTATION_TABLE}
        WHERE run_id=? AND status='PREPARED'
        ORDER BY created_at DESC LIMIT 1`,
    ).get(id);
    if (!row) return fail('CONFIRMATION_NOT_PRESENTED');
    return markPresentationPresented(db, row, { now, secret });
  } catch {
    return fail('INTERNAL_ERROR');
  }
}

/**
 * Capture and present the current draft in one server-side operation. This is
 * exported for trusted renderers and tests; it must never be exposed as a
 * model-callable tool argument.
 */
export function present({
  actor,
  tenantId,
  scopeKey,
  draftId,
  expectedRevision,
  runId = null,
  now = Date.now(),
  secret,
} = {}) {
  const context = normalizeContext({ actor, scopeKey, tenantId });
  if (!context.ok) return fail(context.code);
  const revision = normalizeRevision(expectedRevision);
  if (!revision.ok) return fail(revision.code);
  let db;
  try {
    db = ensureRequestSchema();
  } catch {
    return fail('INTERNAL_ERROR');
  }
  const staged = stagePresentation({
    context,
    draftId,
    revision: revision.value,
    runId,
    now,
  });
  if (!staged.ok) return staged;
  const row = loadPresentation(db, staged.presentationId);
  if (!row) return fail('INTERNAL_ERROR');
  return markPresentationPresented(db, row, { now, secret });
}

export function resolvePresentedConfirmation({
  actor,
  tenantId,
  scopeKey,
  draftId,
  expectedRevision,
  now = Date.now(),
} = {}) {
  const context = normalizeContext({ actor, scopeKey, tenantId });
  if (!context.ok) return fail(context.code);
  const revision = normalizeRevision(expectedRevision);
  if (!revision.ok) return fail(revision.code);
  const owned = loadOwnedDraft(context, draftId);
  if (!owned.ok) return owned;
  if (owned.row.status === 'EXPIRED') return fail('CONFIRMATION_EXPIRED');
  let db;
  try {
    db = ensureRequestSchema();
    expirePresentations(db, now);
  } catch {
    return fail('INTERNAL_ERROR');
  }
  const rows = db.prepare(
    `SELECT * FROM ${PRESENTATION_TABLE}
      WHERE tenant=? AND actor_userid=? AND scope_key=? AND draft_id=?
        AND (revision=? OR execution_revision=?)
        AND status IN ('PRESENTED','CONSUMING','CONSUMED')
      ORDER BY presented_at DESC, created_at DESC`,
  ).all(
    context.tenantId,
    context.actorUserId,
    context.scopeKey,
    owned.draftId,
    revision.value,
    revision.value,
  );
  if (!rows.length) return fail('CONFIRMATION_NOT_PRESENTED');
  const row = rows[0];
  const verified = verifyDraftConfirmationTicket(row.token, {
    tenantId: context.tenantId,
    actorUserId: context.actorUserId,
    scopeKey: context.scopeKey,
    draftId: owned.draftId,
    revision: row.revision,
    contentHash: row.content_hash,
    now,
  });
  if (!verified.ok) {
    return fail(
      verified.code === 'DRAFT_CONFIRMATION_EXPIRED'
        ? 'CONFIRMATION_EXPIRED'
        : 'CONFIRMATION_INVALID',
    );
  }
  return {
    ok: true,
    presentationId: row.presentation_id,
    confirmationToken: row.token,
    contentHash: row.content_hash,
    expiresAt: row.expires_at,
  };
}

/**
 * Resolve a confirmation that was not tied to a signed button target. The
 * server, not the model, must choose from currently valid presentations.
 */
export function resolveUniquePresentedConfirmation({
  actor,
  tenantId,
  scopeKey,
  now = Date.now(),
} = {}) {
  const context = normalizeContext({ actor, tenantId, scopeKey });
  if (!context.ok) return fail(context.code);
  let db;
  try {
    db = ensureRequestSchema();
    expirePresentations(db, now);
  } catch {
    return fail('INTERNAL_ERROR');
  }
  const rows = db.prepare(
    `SELECT * FROM ${PRESENTATION_TABLE}
      WHERE tenant=? AND actor_userid=? AND scope_key=?
        AND status='PRESENTED'
        AND expires_at IS NOT NULL AND expires_at>?
      ORDER BY presented_at DESC, created_at DESC`,
  ).all(
    context.tenantId,
    context.actorUserId,
    context.scopeKey,
    new Date(Number(now)).toISOString(),
  );
  const byDraft = new Map();
  let sawExpiredDraft = false;
  for (const row of rows) {
    const current = currentPresentationContent(context, row.draft_id, {
      revision: row.revision,
    });
    if (!current.ok) {
      if (current.code === 'CONFIRMATION_EXPIRED') sawExpiredDraft = true;
      continue;
    }
    if (current.owned.row.status === 'EXPIRED') {
      sawExpiredDraft = true;
      continue;
    }
    if (!CONFIRMABLE_DRAFT_STATUSES.has(String(current.owned.row.status || ''))) continue;
    if (current.contentHash !== row.content_hash) continue;
    if (!byDraft.has(String(row.draft_id))) {
      byDraft.set(String(row.draft_id), {
        draftId: String(row.draft_id),
        expectedRevision: Number(row.revision),
      });
    }
  }
  if (!byDraft.size) {
    return fail(sawExpiredDraft ? 'CONFIRMATION_EXPIRED' : 'CONFIRMATION_NOT_PRESENTED');
  }
  if (byDraft.size > 1) return fail('AMBIGUOUS_CONFIRMATION');
  const [target] = byDraft.values();
  const resolved = resolvePresentedConfirmation({
    actor,
    tenantId,
    scopeKey,
    draftId: target.draftId,
    expectedRevision: target.expectedRevision,
    now,
  });
  if (!resolved.ok) return resolved;
  return {
    ...resolved,
    draftId: target.draftId,
    expectedRevision: target.expectedRevision,
  };
}

function loadPendingPresentationForRequest(db, context, draftId) {
  return db.prepare(
    `SELECT * FROM ${PRESENTATION_TABLE}
      WHERE tenant=? AND actor_userid=? AND scope_key=? AND draft_id=?
        AND request_key=? AND status IN ('CONSUMING','CONSUMED')
      ORDER BY presented_at DESC, created_at DESC
      LIMIT 1`,
  ).get(
    context.tenantId,
    context.actorUserId,
    context.scopeKey,
    draftId,
    context.requestKey,
  ) || null;
}

function frozenPresentationContent(row) {
  const content = parseJson(row?.content_json, null);
  if (
    !content
    || typeof content !== 'object'
    || Number(content.revision) !== Number(row.revision)
    || confirmationContentHash(content) !== String(row.content_hash || '')
  ) {
    return null;
  }
  return content;
}

function presentationTokenRow(db, confirmationToken) {
  const token = String(confirmationToken || '').trim();
  if (!token) return null;
  return db.prepare(
    `SELECT * FROM ${PRESENTATION_TABLE} WHERE token=? LIMIT 1`,
  ).get(token) || null;
}

function presentationBindingMatches(row, context, draftId, revision) {
  return Boolean(
    row
    && String(row.tenant) === context.tenantId
    && String(row.actor_userid) === context.actorUserId
    && String(row.scope_key) === context.scopeKey
    && String(row.draft_id) === String(draftId)
    && Number(row.revision) === Number(revision),
  );
}

function claimPresentationForConfirmation({
  db,
  context,
  row,
  draftId,
  revision,
  confirmationToken,
  contentHash,
  presentationId,
  now,
  confirmationRunId,
}) {
  if (!presentationBindingMatches(row, context, draftId, revision)) {
    return fail('CONFIRMATION_INVALID');
  }
  if (
    (presentationId && String(presentationId) !== String(row.presentation_id))
    || (contentHash && String(contentHash).toLowerCase() !== String(row.content_hash))
  ) {
    return fail('CONFIRMATION_INVALID');
  }
  const verified = verifyDraftConfirmationTicket(confirmationToken, {
    tenantId: context.tenantId,
    actorUserId: context.actorUserId,
    scopeKey: context.scopeKey,
    draftId: row.draft_id,
    revision,
    contentHash: row.content_hash,
    now,
  });
  if (!verified.ok) {
    return fail(
      verified.code === 'DRAFT_CONFIRMATION_EXPIRED'
        ? 'CONFIRMATION_EXPIRED'
        : 'CONFIRMATION_INVALID',
    );
  }
  if (row.status === 'EXPIRED') return fail('CONFIRMATION_EXPIRED');
  if (row.status === 'CONSUMING') return fail('CONFIRMATION_IN_PROGRESS');
  if (row.status === 'CONSUMED') return fail('CONFIRMATION_CONSUMED');
  if (row.status === 'SUPERSEDED') return fail('STALE_CONFIRMATION');
  if (row.status !== 'PRESENTED') return fail('CONFIRMATION_NOT_PRESENTED');

  const current = currentPresentationContent(context, row.draft_id, { revision });
  if (!current.ok) return current.code === 'STALE_CONFIRMATION'
    ? fail('STALE_CONFIRMATION', { currentRevision: current.currentRevision })
    : current;
  if (current.contentHash !== row.content_hash) {
    return fail('STALE_CONFIRMATION', { currentRevision: current.revision });
  }

  const ts = new Date(Number(now)).toISOString();
  let changed;
  try {
    changed = db.prepare(
      `UPDATE ${PRESENTATION_TABLE}
          SET status='CONSUMING',request_key=?,confirmation_run_id=?,execution_revision=?,
              execution_hash=?,updated_at=?
        WHERE presentation_id=? AND status='PRESENTED' AND token=?
          AND content_hash=? AND expires_at>?`,
    ).run(
      context.requestKey,
      String(confirmationRunId || '').trim() || null,
      Number(row.revision),
      row.content_hash,
      ts,
      row.presentation_id,
      String(confirmationToken || '').trim(),
      row.content_hash,
      ts,
    );
  } catch {
    return fail('INTERNAL_ERROR');
  }
  if (changed.changes !== 1) {
    const currentRow = loadPresentation(db, row.presentation_id);
    if (currentRow?.status === 'CONSUMING') return fail('CONFIRMATION_IN_PROGRESS');
    if (currentRow?.status === 'CONSUMED') return fail('CONFIRMATION_CONSUMED');
    if (currentRow?.status === 'EXPIRED') return fail('CONFIRMATION_EXPIRED');
    return fail('CONFIRMATION_INVALID');
  }
  return { ok: true, row: loadPresentation(db, row.presentation_id) };
}

function bindPresentationConfirmationRun(db, presentation, confirmationRunId) {
  const runId = String(confirmationRunId || '').trim();
  if (!runId || !presentation?.presentation_id) return false;
  try {
    return db.prepare(
      `UPDATE ${PRESENTATION_TABLE}
          SET confirmation_run_id=?,updated_at=?
        WHERE presentation_id=? AND status IN ('CONSUMING','CONSUMED')`,
    ).run(
      runId,
      new Date().toISOString(),
      presentation.presentation_id,
    ).changes === 1;
  } catch {
    return false;
  }
}

function updatePresentationExecution(db, presentation, revision, contentHash, now) {
  try {
    const changed = db.prepare(
      `UPDATE ${PRESENTATION_TABLE}
          SET execution_revision=?,execution_hash=?,updated_at=?
        WHERE presentation_id=? AND status IN ('CONSUMING','CONSUMED')`,
    ).run(
      Number(revision),
      String(contentHash),
      new Date(Number(now)).toISOString(),
      presentation.presentation_id,
    );
    if (changed.changes === 1) {
      presentation.execution_revision = Number(revision);
      presentation.execution_hash = String(contentHash);
    }
    return changed.changes === 1;
  } catch {
    return false;
  }
}

function presentationExecutionWritable({
  db,
  context,
  presentation,
  now = Date.now(),
  allowProgressed = false,
}) {
  const fresh = loadPresentation(db, presentation?.presentation_id);
  if (!fresh || !presentationBindingMatches(
    fresh,
    context,
    fresh.draft_id,
    fresh.revision,
  )) {
    return fail('CONFIRMATION_INVALID');
  }
  if (fresh.status === 'EXPIRED') return fail('CONFIRMATION_EXPIRED');
  if (fresh.status === 'SUPERSEDED') return fail('STALE_CONFIRMATION');
  if (!['CONSUMING', 'CONSUMED'].includes(String(fresh.status || ''))) {
    return fail('CONFIRMATION_NOT_PRESENTED');
  }
  if (fresh.request_key && String(fresh.request_key) !== context.requestKey) {
    return fail('CONFIRMATION_INVALID');
  }
  const current = currentPresentationContent(context, fresh.draft_id, {
    revision: fresh.execution_revision ?? fresh.revision,
  });
  if (!current.ok) return current;
  const draftStatus = String(current.owned.row.status || '');
  const expiresAt = Date.parse(current.owned.row.expires_at || '');
  if (Number.isFinite(expiresAt) && expiresAt <= Number(now)) {
    return fail('CONFIRMATION_EXPIRED');
  }
  const active = CONFIRMABLE_DRAFT_STATUSES.has(draftStatus);
  const progressed = new Set([
    'CONFIRMED',
    'EXECUTING',
    'SUCCEEDED',
    'PARTIAL',
    'UNKNOWN',
    'FAILED',
  ]).has(draftStatus);
  if ((!active && !(allowProgressed && progressed)) || draftStatus === 'EXPIRED') {
    return fail(
      draftStatus === 'EXPIRED' ? 'CONFIRMATION_EXPIRED' : 'BAD_STATE',
      { currentStatus: draftStatus },
    );
  }
  const executionRevision = Number(fresh.execution_revision ?? fresh.revision);
  const executionHash = String(fresh.execution_hash || fresh.content_hash || '');
  if (
    current.revision !== executionRevision
    || current.contentHash !== executionHash
  ) {
    return fail('STALE_CONFIRMATION', { currentRevision: current.revision });
  }
  return { ok: true, presentation: fresh, current };
}

function markPresentationConsumed(db, presentation, now = Date.now()) {
  try {
    const ts = new Date(Number(now)).toISOString();
    db.prepare(
      `UPDATE ${PRESENTATION_TABLE}
          SET status='CONSUMED',consumed_at=COALESCE(consumed_at,?),updated_at=?
        WHERE presentation_id=? AND status IN ('CONSUMING','CONSUMED')`,
    ).run(ts, ts, presentation.presentation_id);
  } catch {
    // The confirmation request remains replayable from its frozen presentation row.
  }
}

function successFromDraft(operation, owned, viewResult, { idempotent = false, business = {} } = {}) {
  const view = viewResult?.ok ? viewResult.view : null;
  return {
    ok: true,
    status: 'ok',
    operation,
    draftId: owned.draftId,
    revision: Number(viewResult?.revision ?? owned.row.revision),
    draftStatus: String(viewResult?.draftStatus ?? owned.row.status),
    targetId: viewResult?.targetId || owned.row.target_id,
    view: safeView(view),
    missing: normalizeStringList(viewResult?.missing),
    pending: viewResult?.pending === true,
    idempotent,
    ...business,
  };
}

function serviceFailure(result) {
  const code = String(result?.result?.code || result?.code || 'INTERNAL_ERROR').toUpperCase();
  const nested = result?.result || {};
  const source = result?.result || result || {};
  const extra = {};
  if (Number.isInteger(source.currentRevision ?? nested.currentRevision)) {
    extra.currentRevision = source.currentRevision ?? nested.currentRevision;
  }
  if (typeof (source.retryable ?? nested.retryable) === 'boolean') {
    extra.retryable = source.retryable ?? nested.retryable;
  }
  const number = source.number ?? nested.number;
  if (typeof number === 'string' && /^[A-Z0-9-]{1,40}$/.test(number)) {
    extra.number = number;
  }
  return fail(code, extra);
}

function intakeViewSuccess(operation, owned, viewResult, options) {
  if (!viewResult.ok) return serviceFailure(viewResult);
  return successFromDraft(operation, owned, viewResult, options);
}

function findPreparedDraft(db, context) {
  const rows = db.prepare(
    `SELECT * FROM change_drafts
      WHERE initiator_userid=? AND channel_type='dsh' AND channel_id=?
        AND target_type=? AND tenant=?
      ORDER BY created_at DESC
      LIMIT 100`,
  ).all(
    context.actorUserId,
    context.scopeKey,
    DSH_INTAKE_TARGET_TYPE,
    context.tenantId,
  );
  return rows.find((row) => {
    const sources = parseJson(row.source_ids, []);
    return Array.isArray(sources) && sources.some((source) => (
      source
      && source.type === 'dsh_intake_request'
      && source.requestKey === context.requestKey
      && source.scopeKey === context.scopeKey
      && source.actorUserid === context.actorUserId
    ));
  }) || null;
}

function replayCompletedRequest(context, row) {
  if (row.status === 'COMPLETED') {
    const response = safeStoredResponse(row);
    if (response) return response;
  }
  return null;
}

function prepareRecovery(context) {
  const db = ensureRequestSchema();
  const recovered = findPreparedDraft(db, context);
  if (!recovered) return fail('REQUEST_IN_PROGRESS');
  const owned = loadOwnedDraft(context, recovered.id);
  if (!owned.ok) return owned;
  const response = intakeViewSuccess('prepare', owned, getIntakeView(recovered.id), {
    idempotent: true,
  });
  return persistOrUnknown(db, context, recovered.id, response);
}

/**
 * Create or replay a draft. No number is allocated and no CRM object is written.
 */
export function prepare({ actor, tenantId, scopeKey, requestKey, input } = {}) {
  const context = normalizeContext(
    { actor, tenantId, scopeKey },
    { requireRequestKey: true, requestKey },
  );
  if (!context.ok) return fail(context.code);
  const parsed = sanitizePrepareInput(input);
  if (!parsed.ok) return fail(parsed.code, parsed.field ? { field: parsed.field } : {});

  let db;
  try {
    db = ensureRequestSchema();
  } catch {
    return fail('INTERNAL_ERROR');
  }
  const hash = requestHash('prepare', parsed.input);
  let claim;
  try {
    claim = claimRequest(db, context, 'prepare', hash);
  } catch {
    return fail('INTERNAL_ERROR');
  }
  if (claim.kind === 'error') return fail('INTERNAL_ERROR');
  if (claim.kind === 'conflict') return fail('REQUEST_CONFLICT');
  if (claim.kind === 'completed') return replayCompletedRequest(context, claim.row) || fail('NOT_FOUND');
  if (claim.kind === 'resume') return prepareRecovery(context);

  const sourceMarker = {
    type: 'dsh_intake_request',
    requestKey: context.requestKey,
    scopeKey: context.scopeKey,
    actorUserid: context.actorUserId,
  };
  let created;
  try {
    created = createIntakeDraft(actor, {
      ...parsed.input,
      industry: parsed.input.businessType,
      explicitMaintenance: parsed.input.maintenanceOwnerUserid,
      explicitDecision: parsed.input.decisionOwnerUserid,
      explicitCollaborators: parsed.input.collaboratorUserids || [],
      channelType: 'dsh',
      channelId: context.scopeKey,
      sourceIds: [sourceMarker],
    });
  } catch {
    const recovered = findPreparedDraft(db, context);
    if (recovered) {
      const owned = loadOwnedDraft(context, recovered.id);
      if (owned.ok) {
        const response = intakeViewSuccess('prepare', owned, getIntakeView(recovered.id), {
          idempotent: true,
        });
        return persistOrUnknown(db, context, recovered.id, response);
      }
    }
    db.prepare(
      `DELETE FROM ${REQUEST_TABLE} WHERE actor_userid=? AND scope_key=? AND request_key=?`,
    ).run(context.actorUserId, context.scopeKey, context.requestKey);
    return fail('INTERNAL_ERROR');
  }
  if (!created.ok) {
    db.prepare(
      `DELETE FROM ${REQUEST_TABLE} WHERE actor_userid=? AND scope_key=? AND request_key=?`,
    ).run(context.actorUserId, context.scopeKey, context.requestKey);
    return serviceFailure(created);
  }

  const owned = loadOwnedDraft(context, created.draftId);
  if (!owned.ok) {
    db.prepare(
      `DELETE FROM ${REQUEST_TABLE} WHERE actor_userid=? AND scope_key=? AND request_key=?`,
    ).run(context.actorUserId, context.scopeKey, context.requestKey);
    return owned;
  }
  const response = intakeViewSuccess('prepare', owned, getIntakeView(created.draftId));
  return persistOrUnknown(db, context, created.draftId, response);
}

/**
 * Read a draft owned by the exact actor and conversation scope.
 */
export function get({ actor, tenantId, scopeKey, draftId, expectedRevision } = {}) {
  const context = normalizeContext({ actor, tenantId, scopeKey });
  if (!context.ok) return fail(context.code);
  const owned = loadOwnedDraft(context, draftId);
  if (!owned.ok) return owned;
  if (expectedRevision != null && Number(expectedRevision) !== Number(owned.row.revision)) {
    return fail('STALE_REVISION', { currentRevision: owned.row.revision });
  }
  return intakeViewSuccess('get', owned, getIntakeView(owned.draftId));
}

/**
 * Patch only draft fields. The underlying CAP-033 service keeps revision
 * semantics and owner identity checks.
 */
export async function patch({
  actor,
  tenantId,
  scopeKey,
  draftId,
  expectedRevision,
  requestKey,
  patch: rawPatch,
} = {}) {
  const context = normalizeContext(
    { actor, tenantId, scopeKey },
    { requireRequestKey: true, requestKey },
  );
  if (!context.ok) return fail(context.code);
  const revision = normalizeRevision(expectedRevision);
  if (!revision.ok) return fail(revision.code);
  const parsed = sanitizePatchInput(rawPatch);
  if (!parsed.ok) return fail(parsed.code, parsed.field ? { field: parsed.field } : {});
  const owned = loadOwnedDraft(context, draftId);
  if (!owned.ok) return owned;

  const db = ensureRequestSchema();
  const hash = requestHash('patch', {
    draftId: owned.draftId,
    expectedRevision: revision.value,
    patch: parsed.patch,
  });
  const claim = claimRequest(db, context, 'patch', hash, owned.draftId);
  if (claim.kind === 'error') return fail('INTERNAL_ERROR');
  if (claim.kind === 'conflict') return fail('REQUEST_CONFLICT');
  if (claim.kind === 'completed') return replayCompletedRequest(context, claim.row) || fail('NOT_FOUND');
  if (Number(owned.row.revision) !== revision.value) {
    const response = fail('STALE_REVISION', { currentRevision: owned.row.revision });
    return persistOrUnknown(db, context, owned.draftId, response);
  }
  if (!CONFIRMABLE_DRAFT_STATUSES.has(String(owned.row.status || ''))) {
    const response = fail(
      owned.row.status === 'EXPIRED' ? 'STALE_CONFIRMATION' : 'BAD_STATE',
      { currentStatus: owned.row.status },
    );
    return persistOrUnknown(db, context, owned.draftId, response);
  }
  const invalidated = invalidateStalePresentations(db, context, owned.draftId);
  if (!invalidated.ok) {
    return persistOrUnknown(db, context, owned.draftId, invalidated);
  }

  let response;
  try {
    const result = await executeCapability('CAP-033', actor, {
      draftId: owned.draftId,
      expectedRevision: revision.value,
      ...parsed.patch,
    });
    if (!result.ok) {
      response = serviceFailure(result);
    } else {
      const drafted = result.result || {};
      response = {
        ok: true,
        status: 'ok',
        operation: 'patch',
        draftId: owned.draftId,
        revision: Number(drafted.revision),
        draftStatus: String(drafted.status || 'READY'),
        view: safeView(drafted.view),
        missing: normalizeStringList(drafted.missing),
        pending: drafted.pending === true,
        idempotent: false,
      };
    }
  } catch {
    response = fail('OUTCOME_UNKNOWN');
  }
  return persistOrUnknown(db, context, owned.draftId, response);
}

function normalizedExactName(value) {
  return String(value || '').trim().toLowerCase();
}

function exactNameMatches(items, name, field = 'name') {
  const wanted = normalizedExactName(name);
  if (!wanted) return [];
  const byId = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (normalizedExactName(item?.[field]) !== wanted || !item?.id) continue;
    byId.set(String(item.id), item);
  }
  return [...byId.values()];
}

function remoteErrorCode(error, fallback = 'REMOTE_UNKNOWN') {
  const code = String(error?.code || '').toUpperCase();
  return ['FORBIDDEN', 'OPERATION_KEY_CONFLICT'].includes(code) ? code : fallback;
}

function failureWithOperations(db, context, response, extra = {}) {
  const operations = safeOperations(db, context);
  return {
    ...response,
    operations,
    partialSuccess: operations.some((operation) => operation.status === 'SUCCEEDED'),
    ...extra,
  };
}

async function reconcileExactCompany(actor, customer) {
  const candidates = await searchCompanies(actor, customer);
  return exactNameMatches(candidates, customer);
}

async function reconcileExactContact(actor, contactName, companyId) {
  const candidates = await listPeople(actor, contactName, companyId);
  return exactNameMatches(
    candidates.filter((candidate) => String(candidate.companyId || '') === String(companyId)),
    contactName,
  );
}

function remoteOpportunityMatches(remote, { name, customer, amountYuan, companyId }) {
  const expectedName = String(name || `${customer || '商机'}-商机`).trim();
  if (String(remote?.name || '').trim() !== expectedName) return false;

  const remoteCompanyId = remote?.company?.id || remote?.companyId;
  if (companyId && String(remoteCompanyId || '') !== String(companyId)) return false;

  if (amountYuan != null && amountYuan !== '') {
    const remoteYuan = Number(remote?.amount?.amountMicros) / 1_000_000;
    if (!Number.isFinite(remoteYuan) || remoteYuan !== Number(amountYuan)) return false;
  }
  return true;
}

async function resolveCompanyOperation(db, context, actor, customer, { beforeWrite } = {}) {
  const existing = operationRow(db, context, 'company');
  if (existing?.status === 'SUCCEEDED' && existing.remote_id) {
    return { ok: true, id: existing.remote_id, reused: true };
  }

  const operationKey = operationKeyFor(context, 'company');
  if (existing?.status === 'IN_PROGRESS' || existing?.status === 'UNKNOWN') {
    let remoteRecord;
    try {
      remoteRecord = await findCrmRecordByRemoteOperationKey('company', operationKey);
    } catch (error) {
      const code = remoteErrorCode(error);
      setOperation(db, context, 'company', 'UNKNOWN', { errorCode: code });
      blockDependentOperations(db, context, 'company');
      return {
        ok: false,
        response: failureWithOperations(db, context, fail(code)),
      };
    }
    if (remoteRecord) {
      if (typeof beforeWrite === 'function') {
        const guarded = await beforeWrite();
        if (!guarded?.ok) return { ok: false, response: guarded };
      }
      const operationClaim = claimOperation(db, context, 'company');
      if (!operationClaim.ok) {
        blockDependentOperations(db, context, 'company');
        return {
          ok: false,
          response: failureWithOperations(db, context, fail('REMOTE_UNKNOWN')),
        };
      }
      let replayed;
      try {
        replayed = await createCompany(actor, customer, { operationKey });
      } catch (error) {
        const code = remoteErrorCode(error);
        setOperation(db, context, 'company', code === 'FORBIDDEN' ? 'BLOCKED' : 'UNKNOWN', {
          errorCode: code,
        });
        blockDependentOperations(db, context, 'company');
        return {
          ok: false,
          response: failureWithOperations(db, context, fail(code)),
        };
      }
      if (!replayed?.id) {
        setOperation(db, context, 'company', 'UNKNOWN', { errorCode: 'REMOTE_UNKNOWN' });
        blockDependentOperations(db, context, 'company');
        return {
          ok: false,
          response: failureWithOperations(db, context, fail('REMOTE_UNKNOWN')),
        };
      }
      const companyId = String(replayed.id);
      setOperation(db, context, 'company', 'SUCCEEDED', { remoteId: companyId });
      return { ok: true, id: companyId, reused: true, reconciled: true };
    }
  }

  let candidates;
  try {
    candidates = await reconcileExactCompany(actor, customer);
  } catch (error) {
    const code = remoteErrorCode(error);
    setOperation(db, context, 'company', code === 'FORBIDDEN' ? 'BLOCKED' : 'UNKNOWN', {
      errorCode: code,
    });
    blockDependentOperations(db, context, 'company');
    return {
      ok: false,
      response: failureWithOperations(db, context, fail(code)),
    };
  }

  if (candidates.length > 1) {
    setOperation(db, context, 'company', 'BLOCKED', { errorCode: 'AMBIGUOUS_COMPANY' });
    blockDependentOperations(db, context, 'company');
    return {
      ok: false,
      response: failureWithOperations(db, context, fail('AMBIGUOUS_COMPANY')),
    };
  }
  if (candidates.length === 1) {
    const companyId = String(candidates[0].id);
    setOperation(db, context, 'company', 'SUCCEEDED', { remoteId: companyId });
    return { ok: true, id: companyId, reused: true };
  }

  if (typeof beforeWrite === 'function') {
    const guarded = await beforeWrite();
    if (!guarded?.ok) return { ok: false, response: guarded };
  }
  const operationClaim = claimOperation(db, context, 'company');
  if (!operationClaim.ok) {
    if (operationClaim.remoteId) {
      return { ok: true, id: operationClaim.remoteId, reused: true };
    }
    blockDependentOperations(db, context, 'company');
    setOperation(db, context, 'company', 'UNKNOWN', { errorCode: 'REMOTE_UNKNOWN' });
    return {
      ok: false,
      response: failureWithOperations(db, context, fail('REMOTE_UNKNOWN')),
    };
  }

  let created;
  try {
    created = await createCompany(actor, customer, {
      operationKey: operationKeyFor(context, 'company'),
    });
  } catch (error) {
    let reconciled;
    try {
      reconciled = await reconcileExactCompany(actor, customer);
    } catch {
      reconciled = [];
    }
    if (reconciled.length === 1) {
      const companyId = String(reconciled[0].id);
      setOperation(db, context, 'company', 'SUCCEEDED', { remoteId: companyId });
      return { ok: true, id: companyId, reused: true, reconciled: true };
    }
    const code = remoteErrorCode(error);
    setOperation(db, context, 'company', code === 'FORBIDDEN' ? 'BLOCKED' : 'UNKNOWN', {
      errorCode: code === 'FORBIDDEN' ? code : 'REMOTE_UNKNOWN',
    });
    blockDependentOperations(db, context, 'company');
    return {
      ok: false,
      response: failureWithOperations(db, context, fail(code === 'FORBIDDEN' ? code : 'REMOTE_UNKNOWN')),
    };
  }

  if (!created?.id) {
    let reconciled;
    try {
      reconciled = await reconcileExactCompany(actor, customer);
    } catch {
      reconciled = [];
    }
    if (reconciled.length === 1) {
      const companyId = String(reconciled[0].id);
      setOperation(db, context, 'company', 'SUCCEEDED', { remoteId: companyId });
      return { ok: true, id: companyId, reused: true, reconciled: true };
    }
    setOperation(db, context, 'company', 'UNKNOWN', { errorCode: 'REMOTE_UNKNOWN' });
    blockDependentOperations(db, context, 'company');
    return {
      ok: false,
      response: failureWithOperations(db, context, fail('REMOTE_UNKNOWN')),
    };
  }

  const companyId = String(created.id);
  setOperation(db, context, 'company', 'SUCCEEDED', { remoteId: companyId });
  return { ok: true, id: companyId, reused: created.reused === true };
}

async function resolveContactOperation(
  db,
  context,
  actor,
  contactName,
  companyId,
  { create = false, beforeWrite } = {},
) {
  if (!contactName) {
    setOperation(db, context, 'contact', 'SKIPPED');
    setOperation(db, context, 'link', 'SKIPPED');
    return { ok: true, id: null, skipped: true };
  }

  const existing = operationRow(db, context, 'contact');
  if (existing?.status === 'SUCCEEDED' && existing.remote_id) {
    return { ok: true, id: existing.remote_id, reused: true };
  }

  const operationKey = operationKeyFor(context, 'contact');
  if (existing?.status === 'IN_PROGRESS' || existing?.status === 'UNKNOWN') {
    let remoteRecord;
    try {
      remoteRecord = await findCrmRecordByRemoteOperationKey('person', operationKey);
    } catch (error) {
      const code = remoteErrorCode(error);
      setOperation(db, context, 'contact', 'UNKNOWN', { errorCode: code });
      blockDependentOperations(db, context, 'contact');
      return {
        ok: false,
        response: failureWithOperations(db, context, fail(code)),
      };
    }
    if (remoteRecord) {
      if (typeof beforeWrite === 'function') {
        const guarded = await beforeWrite();
        if (!guarded?.ok) return { ok: false, response: guarded };
      }
      const operationClaim = claimOperation(db, context, 'contact');
      if (!operationClaim.ok) {
        blockDependentOperations(db, context, 'contact');
        return {
          ok: false,
          response: failureWithOperations(db, context, fail('REMOTE_UNKNOWN')),
        };
      }
      let replayed;
      try {
        replayed = await createPerson(actor, {
          name: contactName,
          companyId,
          operationKey,
        });
      } catch (error) {
        const code = remoteErrorCode(error);
        setOperation(db, context, 'contact', code === 'FORBIDDEN' ? 'BLOCKED' : 'UNKNOWN', {
          errorCode: code,
        });
        blockDependentOperations(db, context, 'contact');
        return {
          ok: false,
          response: failureWithOperations(db, context, fail(code)),
        };
      }
      if (!replayed?.id) {
        setOperation(db, context, 'contact', 'UNKNOWN', { errorCode: 'REMOTE_UNKNOWN' });
        blockDependentOperations(db, context, 'contact');
        return {
          ok: false,
          response: failureWithOperations(db, context, fail('REMOTE_UNKNOWN')),
        };
      }
      const personId = String(replayed.id);
      setOperation(db, context, 'contact', 'SUCCEEDED', { remoteId: personId });
      return { ok: true, id: personId, reused: true, reconciled: true };
    }
  }

  let candidates;
  try {
    candidates = await reconcileExactContact(actor, contactName, companyId);
  } catch (error) {
    const code = remoteErrorCode(error);
    setOperation(db, context, 'contact', code === 'FORBIDDEN' ? 'BLOCKED' : 'UNKNOWN', {
      errorCode: code,
    });
    blockDependentOperations(db, context, 'contact');
    return {
      ok: false,
      response: failureWithOperations(db, context, fail(code)),
    };
  }

  if (candidates.length > 1) {
    setOperation(db, context, 'contact', 'BLOCKED', { errorCode: 'AMBIGUOUS_CONTACT' });
    blockDependentOperations(db, context, 'contact');
    return {
      ok: false,
      response: failureWithOperations(db, context, fail('AMBIGUOUS_CONTACT')),
    };
  }
  if (candidates.length === 1) {
    const personId = String(candidates[0].id);
    setOperation(db, context, 'contact', 'SUCCEEDED', { remoteId: personId });
    return { ok: true, id: personId, reused: true };
  }

  if (!create) {
    return { ok: true, id: null, needsCreate: true };
  }

  if (typeof beforeWrite === 'function') {
    const guarded = await beforeWrite();
    if (!guarded?.ok) return { ok: false, response: guarded };
  }
  const operationClaim = claimOperation(db, context, 'contact');
  if (!operationClaim.ok) {
    if (operationClaim.remoteId) {
      return { ok: true, id: operationClaim.remoteId, reused: true };
    }
    blockDependentOperations(db, context, 'contact');
    setOperation(db, context, 'contact', 'UNKNOWN', { errorCode: 'REMOTE_UNKNOWN' });
    return {
      ok: false,
      response: failureWithOperations(db, context, fail('REMOTE_UNKNOWN')),
    };
  }

  let created;
  try {
    created = await createPerson(actor, {
      name: contactName,
      companyId,
      operationKey: operationKeyFor(context, 'contact'),
    });
  } catch (error) {
    let reconciled;
    try {
      reconciled = await reconcileExactContact(actor, contactName, companyId);
    } catch {
      reconciled = [];
    }
    if (reconciled.length === 1) {
      const personId = String(reconciled[0].id);
      setOperation(db, context, 'contact', 'SUCCEEDED', { remoteId: personId });
      return { ok: true, id: personId, reused: true, reconciled: true };
    }
    const code = remoteErrorCode(error);
    setOperation(db, context, 'contact', code === 'FORBIDDEN' ? 'BLOCKED' : 'UNKNOWN', {
      errorCode: code === 'FORBIDDEN' ? code : 'REMOTE_UNKNOWN',
    });
    blockDependentOperations(db, context, 'contact');
    return {
      ok: false,
      response: failureWithOperations(db, context, fail(code === 'FORBIDDEN' ? code : 'REMOTE_UNKNOWN')),
    };
  }

  if (!created?.id) {
    let reconciled;
    try {
      reconciled = await reconcileExactContact(actor, contactName, companyId);
    } catch {
      reconciled = [];
    }
    if (reconciled.length === 1) {
      const personId = String(reconciled[0].id);
      setOperation(db, context, 'contact', 'SUCCEEDED', { remoteId: personId });
      return { ok: true, id: personId, reused: true, reconciled: true };
    }
    setOperation(db, context, 'contact', 'UNKNOWN', { errorCode: 'REMOTE_UNKNOWN' });
    blockDependentOperations(db, context, 'contact');
    return {
      ok: false,
      response: failureWithOperations(db, context, fail('REMOTE_UNKNOWN')),
    };
  }

  const personId = String(created.id);
  setOperation(db, context, 'contact', 'SUCCEEDED', { remoteId: personId });
  return { ok: true, id: personId, reused: false };
}

async function ensureDraftCompanyId(
  db,
  context,
  actor,
  owned,
  companyId,
  presentation,
  now = Date.now(),
) {
  const viewResult = getIntakeView(owned.draftId);
  if (!viewResult.ok) return { ok: false, response: serviceFailure(viewResult) };
  const executionRevision = Number(
    presentation.execution_revision ?? presentation.revision,
  );
  if (String(viewResult.view?.entityId || '') === String(companyId)) {
    return {
      ok: true,
      owned,
      revision: executionRevision,
    };
  }
  if (Number(viewResult.revision) !== executionRevision) {
    return {
      ok: false,
      response: fail('STALE_CONFIRMATION', {
        currentRevision: viewResult.revision,
      }),
    };
  }

  let result;
  try {
    result = updateIntakeDraft(
      actor,
      owned.draftId,
      {
        expectedRevision: executionRevision,
        entityId: companyId,
      },
      { allowWhileConsuming: true },
    );
  } catch {
    return { ok: false, response: fail('OUTCOME_UNKNOWN') };
  }
  if (!result.ok) return { ok: false, response: serviceFailure(result) };

  const refreshed = loadOwnedDraft(context, owned.draftId);
  if (!refreshed.ok) return { ok: false, response: refreshed };
  if (!CONFIRMABLE_DRAFT_STATUSES.has(String(refreshed.row.status || ''))) {
    return {
      ok: false,
      response: fail(
        refreshed.row.status === 'EXPIRED' ? 'CONFIRMATION_EXPIRED' : 'BAD_STATE',
        { currentStatus: refreshed.row.status },
      ),
    };
  }
  const latest = getIntakeView(refreshed.draftId);
  if (!latest.ok) return { ok: false, response: serviceFailure(latest) };
  const normalized = normalizedContent(
    latest.view,
    latest.missing,
    latest.pending,
    latest.people,
  );
  if (!normalized.ok) return { ok: false, response: normalized };
  const content = normalized.content;
  content.revision = Number(latest.revision ?? result.revision);
  const persisted = updatePresentationExecution(
    db,
    presentation,
    content.revision,
    confirmationContentHash(content),
    now,
  );
  if (!persisted) {
    return {
      ok: false,
      response: fail('OUTCOME_UNKNOWN', {
        currentRevision: content.revision,
      }),
    };
  }
  return {
    ok: true,
    owned: refreshed,
    revision: content.revision,
  };
}

async function linkContactOperation(
  db,
  context,
  actor,
  remoteOpportunityId,
  personId,
  { beforeWrite } = {},
) {
  if (!personId) {
    setOperation(db, context, 'link', 'SKIPPED');
    return { ok: true, id: null, skipped: true };
  }

  const existing = operationRow(db, context, 'link');
  if (existing?.status === 'SUCCEEDED' && existing.remote_id) {
    return { ok: true, id: existing.remote_id, replayed: true };
  }
  if (existing && ['IN_PROGRESS', 'UNKNOWN'].includes(existing.status)) {
    let reconciled;
    try {
      reconciled = await findOpportunityContactLink(actor, {
        opportunityId: remoteOpportunityId,
        personId,
        contactRole: 'PRIMARY',
      });
    } catch {
      setOperation(db, context, 'link', 'UNKNOWN', {
        errorCode: 'REMOTE_UNKNOWN',
      });
      return { ok: false, response: fail('REMOTE_UNKNOWN') };
    }
    if (reconciled?.id) {
      const linkId = String(reconciled.id);
      if (!setOperation(db, context, 'link', 'SUCCEEDED', { remoteId: linkId })) {
        return { ok: false, response: fail('OUTCOME_UNKNOWN') };
      }
      return { ok: true, id: linkId, replayed: true, reconciled: true };
    }
  }
  if (typeof beforeWrite === 'function') {
    const guarded = await beforeWrite();
    if (!guarded?.ok) return { ok: false, response: guarded };
  }
  const operationClaim = claimOperation(db, context, 'link');
  if (!operationClaim.ok) {
    if (operationClaim.remoteId) {
      return { ok: true, id: operationClaim.remoteId, replayed: true };
    }
    return { ok: false, response: fail('REMOTE_UNKNOWN') };
  }

  let result;
  try {
    result = await linkVerifiedOpportunityContact(actor, {
      opportunityId: remoteOpportunityId,
      personId,
      contactRole: 'PRIMARY',
      isPrimary: true,
      source: 'dsh_intake_confirmation',
    });
  } catch (error) {
    const code = remoteErrorCode(error);
    if (code !== 'FORBIDDEN') {
      let reconciled;
      try {
        reconciled = await findOpportunityContactLink(actor, {
          opportunityId: remoteOpportunityId,
          personId,
          contactRole: 'PRIMARY',
        });
      } catch {
        reconciled = null;
      }
      if (reconciled?.id) {
        const linkId = String(reconciled.id);
        if (!setOperation(db, context, 'link', 'SUCCEEDED', { remoteId: linkId })) {
          return { ok: false, response: fail('OUTCOME_UNKNOWN') };
        }
        return { ok: true, id: linkId, replayed: true, reconciled: true };
      }
    }
    setOperation(db, context, 'link', code === 'FORBIDDEN' ? 'BLOCKED' : 'UNKNOWN', {
      errorCode: code === 'FORBIDDEN' ? code : 'REMOTE_UNKNOWN',
    });
    return {
      ok: false,
      response: fail(code === 'FORBIDDEN' ? code : 'REMOTE_UNKNOWN'),
    };
  }

  if (!result?.id) {
    setOperation(db, context, 'link', 'UNKNOWN', { errorCode: 'REMOTE_UNKNOWN' });
    return { ok: false, response: fail('REMOTE_UNKNOWN') };
  }
  const linkId = String(result.id);
  if (!setOperation(db, context, 'link', 'SUCCEEDED', { remoteId: linkId })) {
    return { ok: false, response: fail('OUTCOME_UNKNOWN') };
  }
  return { ok: true, id: linkId, replayed: result.replayed === true };
}

/**
 * Confirm through the existing confirmIntake service. The adapter only adds
 * ownership, revision and replay boundaries around it.
 */
export async function confirm({
  actor,
  tenantId,
  scopeKey,
  runId,
  draftId,
  expectedRevision,
  requestKey,
  confirmationIntent,
  confirmationToken,
  presentationId,
  contentHash,
} = {}) {
  const context = normalizeContext(
    { actor, scopeKey, tenantId },
    { requireRequestKey: true, requestKey },
  );
  if (!context.ok) return fail(context.code);
  const intent = requireConfirmationIntent(confirmationIntent, 'confirm');
  if (!intent.ok) return fail(intent.code);
  const revision = normalizeRevision(expectedRevision);
  if (!revision.ok) return fail(revision.code);
  const owned = loadOwnedDraft(context, draftId);
  if (!owned.ok) return owned;

  let db;
  try {
    db = ensureRequestSchema();
  } catch {
    return fail('INTERNAL_ERROR');
  }
  const hash = requestHash('confirm', {
    draftId: owned.draftId,
  });
  const existingRequest = requestRow(db, context);
  if (existingRequest && requestMismatch(existingRequest, 'confirm', hash)) {
    return fail('REQUEST_CONFLICT');
  }
  if (existingRequest?.status === 'COMPLETED') {
    return replayCompletedRequest(context, existingRequest) || fail('NOT_FOUND');
  }

  let presentation = null;
  let claim;
  if (existingRequest) {
    presentation = loadPendingPresentationForRequest(db, context, owned.draftId);
    if (!presentation || !frozenPresentationContent(presentation)) {
      return fail('CONFIRMATION_INVALID');
    }
    bindPresentationConfirmationRun(db, presentation, runId);
    claim = claimRequest(db, context, 'confirm', hash, owned.draftId);
  } else {
    expirePresentations(db);
    const row = presentationTokenRow(db, confirmationToken);
    if (!row) return fail('CONFIRMATION_NOT_PRESENTED');
    const claimedPresentation = claimPresentationForConfirmation({
      db,
      context,
      row,
      draftId: owned.draftId,
      revision: revision.value,
      confirmationToken,
      contentHash,
      presentationId,
      now: Date.now(),
      confirmationRunId: runId,
    });
    if (!claimedPresentation.ok) return claimedPresentation;
    presentation = claimedPresentation.row;
    claim = claimRequest(db, context, 'confirm', hash, owned.draftId);
  }
  if (claim.kind === 'error') {
    markPresentationConsumed(db, presentation);
    return fail('INTERNAL_ERROR');
  }
  if (claim.kind === 'conflict') {
    markPresentationConsumed(db, presentation);
    return fail('REQUEST_CONFLICT');
  }
  if (claim.kind === 'completed') {
    return replayCompletedRequest(context, claim.row) || fail('NOT_FOUND');
  }
  try {
    ensureOperationRows(db, context);
  } catch {
    markPresentationConsumed(db, presentation);
    return fail('INTERNAL_ERROR');
  }

  const frozen = frozenPresentationContent(presentation);
  if (!frozen) {
    markPresentationConsumed(db, presentation);
    return fail('CONFIRMATION_INVALID');
  }
  const executionRevision = Number(
    presentation.execution_revision ?? presentation.revision,
  );
  if (!Number.isInteger(executionRevision) || executionRevision < 0) {
    markPresentationConsumed(db, presentation);
    return fail('CONFIRMATION_INVALID');
  }
  const finish = (response) => {
    markPresentationConsumed(db, presentation);
    return persistOrUnknown(db, context, owned.draftId, response);
  };
  const beforeWrite = () => presentationExecutionWritable({
    db,
    context,
    presentation,
    now: Date.now(),
    allowProgressed: true,
  });
  const initialWriteState = await beforeWrite();
  if (!initialWriteState.ok) {
    return finish(failureWithOperations(db, context, initialWriteState));
  }
  const liveView = getIntakeView(owned.draftId);
  if (!liveView.ok) {
    return finish(failureWithOperations(db, context, serviceFailure(liveView)));
  }
  if (Number(liveView.revision) !== executionRevision) {
    const response = failureWithOperations(db, context, fail('STALE_REVISION', {
      currentRevision: liveView.revision,
    }));
    markPresentationConsumed(db, presentation);
    return persistOrUnknown(db, context, owned.draftId, response);
  }

  if (!frozen.view?.categoryCode) {
    return finish(failureWithOperations(db, context, fail('CATEGORY_REQUIRED')));
  }
  const customer = String(frozen.view?.customer || '').trim();
  if (!customer) {
    return finish(failureWithOperations(db, context, fail('MISSING_CUSTOMER')));
  }
  const contactName = String(frozen.view?.contact || '').trim();

  const company = await resolveCompanyOperation(
    db,
    context,
    actor,
    customer,
    { beforeWrite },
  );
  if (!company.ok) {
    return finish(company.response);
  }

  const contact = await resolveContactOperation(
    db,
    context,
    actor,
    contactName,
    company.id,
    { create: false },
  );
  if (!contact.ok) {
    return finish(contact.response);
  }

  const prepared = await ensureDraftCompanyId(
    db,
    context,
    actor,
    owned,
    company.id,
    presentation,
  );
  if (!prepared.ok) {
    setOperation(db, context, 'opportunity', 'BLOCKED', {
      errorCode: prepared.response.code || 'DEPENDENCY_NOT_RESOLVED',
    });
    blockDependentOperations(db, context, 'opportunity');
    return finish(failureWithOperations(
      db,
      context,
      prepared.response,
      {
        companyId: company.id,
        contactId: contact.id,
        personId: contact.id,
      },
    ));
  }

  const opportunityOperation = operationRow(db, context, 'opportunity');
  const priorOpportunityStatus = opportunityOperation?.status || 'PENDING';
  if (priorOpportunityStatus !== 'SUCCEEDED'
      && !setOperation(db, context, 'opportunity', 'IN_PROGRESS')) {
    blockDependentOperations(db, context, 'opportunity');
    return finish(failureWithOperations(db, context, fail('OUTCOME_UNKNOWN'), {
        companyId: company.id,
        contactId: contact.id,
        personId: contact.id,
      }));
  }

  let result;
  let remoteOpportunityRecord = null;
  if (priorOpportunityStatus === 'IN_PROGRESS' || priorOpportunityStatus === 'UNKNOWN') {
    try {
      remoteOpportunityRecord = await findCrmRecordByRemoteOperationKey(
        'opportunity',
        operationKeyFor(context, 'opportunity'),
      );
    } catch {
      setOperation(db, context, 'opportunity', 'UNKNOWN', { errorCode: 'REMOTE_UNKNOWN' });
      blockDependentOperations(db, context, 'opportunity');
      return finish(failureWithOperations(db, context, fail('REMOTE_UNKNOWN'), {
        companyId: company.id,
        contactId: contact.id,
        personId: contact.id,
      }));
    }
  }

  if (opportunityOperation?.status === 'SUCCEEDED'
      && opportunityOperation.remote_id) {
    try {
      result = await reconcileIntakeRemoteSuccess(
        actor,
        prepared.owned.draftId,
        {
          revision: prepared.revision,
          requestId: context.requestKey,
          remoteId: opportunityOperation.remote_id,
          beforeRemoteWrite: beforeWrite,
        },
      );
    } catch {
      result = fail('OUTCOME_UNKNOWN');
    }
  } else if (opportunityOperation?.status === 'SUCCEEDED') {
    result = fail('OUTCOME_UNKNOWN');
  } else if (remoteOpportunityRecord) {
    if (!remoteOpportunityMatches(remoteOpportunityRecord, {
      name: frozen.view?.name,
      customer,
      amountYuan: frozen.view?.amountYuan ?? frozen.view?.amount,
      companyId: company.id,
    })) {
      result = fail('OPERATION_KEY_CONFLICT');
    } else {
      try {
        result = await reconcileIntakeRemoteSuccess(
          actor,
          prepared.owned.draftId,
          {
            revision: prepared.revision,
            requestId: context.requestKey,
            remoteId: remoteOpportunityRecord.id,
            beforeRemoteWrite: beforeWrite,
          },
        );
      } catch {
        result = fail('OUTCOME_UNKNOWN');
      }
    }
  } else {
    try {
      result = await confirmIntake(actor, prepared.owned.draftId, {
        revision: prepared.revision,
        requestId: context.requestKey,
        beforeRemoteWrite: beforeWrite,
      });
    } catch {
      result = fail('REMOTE_UNKNOWN');
    }
  }
  if (!result.ok) {
    const response = serviceFailure(result);
    let operationStatus = 'FAILED';
    if (['REMOTE_UNKNOWN', 'OUTCOME_UNKNOWN'].includes(response.code)) {
      operationStatus = 'UNKNOWN';
    } else if (response.code === 'OPERATION_KEY_CONFLICT') {
      operationStatus = 'BLOCKED';
    }
    setOperation(db, context, 'opportunity', operationStatus, { errorCode: response.code });
    blockDependentOperations(db, context, 'opportunity');
    return finish(failureWithOperations(
      db,
      context,
      response,
      {
        companyId: company.id,
        contactId: contact.id,
        personId: contact.id,
        businessStatus: response.number ? 'CREATING' : 'UNKNOWN',
      },
    ));
  }

  const remoteOpportunityId = typeof result.twentyId === 'string' ? result.twentyId : null;
  if (!remoteOpportunityId) {
    setOperation(db, context, 'opportunity', 'UNKNOWN', { errorCode: 'REMOTE_UNKNOWN' });
    blockDependentOperations(db, context, 'opportunity');
    return finish(failureWithOperations(
      db,
      context,
      fail('REMOTE_UNKNOWN', typeof result.number === 'string' ? { number: result.number } : {}),
      {
        companyId: company.id,
        contactId: contact.id,
        personId: contact.id,
        businessStatus: 'UNKNOWN',
      },
    ));
  }
  if (!setOperation(db, context, 'opportunity', 'SUCCEEDED', { remoteId: remoteOpportunityId })) {
    return finish(failureWithOperations(db, context, fail('OUTCOME_UNKNOWN', {
        number: result.number || null,
        twentyId: remoteOpportunityId,
      }), {
        companyId: company.id,
        contactId: contact.id,
        personId: contact.id,
        businessStatus: 'ACTIVE',
      }));
  }

  const resolvedContact = await resolveContactOperation(
    db,
    context,
    actor,
    contactName,
    company.id,
    { create: true, beforeWrite },
  );
  if (!resolvedContact.ok) {
    return finish(failureWithOperations(
      db,
      context,
      resolvedContact.response,
      {
        companyId: company.id,
        opportunityId: prepared.owned.row.target_id || null,
        twentyId: remoteOpportunityId,
        number: typeof result.number === 'string' ? result.number : null,
        businessStatus: 'ACTIVE',
      },
    ));
  }

  const link = await linkContactOperation(
    db,
    context,
    actor,
    remoteOpportunityId,
    resolvedContact.id,
    { beforeWrite },
  );
  if (!link.ok) {
    return finish(failureWithOperations(
      db,
      context,
      link.response,
      {
        companyId: company.id,
        contactId: resolvedContact.id,
        personId: resolvedContact.id,
        opportunityId: prepared.owned.row.target_id || null,
        twentyId: remoteOpportunityId,
        number: typeof result.number === 'string' ? result.number : null,
        businessStatus: 'ACTIVE',
      },
    ));
  }

  const latest = getIntakeView(prepared.owned.draftId);
  if (!latest.ok) {
    return finish(failureWithOperations(
      db,
      context,
      fail('OUTCOME_UNKNOWN', {
        companyId: company.id,
        contactId: resolvedContact.id,
        personId: resolvedContact.id,
        opportunityId: prepared.owned.row.target_id || null,
        twentyId: remoteOpportunityId,
        number: typeof result.number === 'string' ? result.number : null,
      }),
      { businessStatus: 'ACTIVE' },
    ));
  }

  const response = {
    ok: true,
    status: 'ok',
    operation: 'confirm',
    draftId: prepared.owned.draftId,
    revision: Number(latest.revision ?? prepared.owned.row.revision),
    draftStatus: String(latest.draftStatus ?? prepared.owned.row.status),
    targetId: latest.targetId || prepared.owned.row.target_id,
    view: safeView(latest.view),
    missing: normalizeStringList(latest.missing),
    pending: latest.pending === true,
    companyId: company.id,
    contactId: resolvedContact.id || null,
    personId: resolvedContact.id || null,
    opportunityId: prepared.owned.row.target_id || null,
    twentyId: remoteOpportunityId,
    linkId: link.id || null,
    number: typeof result.number === 'string' ? result.number : null,
    businessStatus: result.status === 'ACTIVE' ? 'ACTIVE' : String(result.status || 'UNKNOWN'),
    operations: safeOperations(db, context),
    idempotent: result.replayed === true || link.replayed === true,
    replayed: result.replayed === true,
  };
  return finish(response);
}

/**
 * Resolve the exact presentation the user saw, then confirm that snapshot.
 * Trusted adapters use this helper so the model never supplies the proof.
 */
export async function confirmPresentedDraft({
  actor,
  tenantId,
  scopeKey,
  draftId,
  expectedRevision,
  requestKey,
  confirmationIntent,
  now,
} = {}) {
  const resolved = resolvePresentedConfirmation({
    actor,
    tenantId,
    scopeKey,
    draftId,
    expectedRevision,
    now,
  });
  if (!resolved.ok) return resolved;
  return confirm({
    actor,
    tenantId,
    scopeKey,
    draftId,
    expectedRevision,
    requestKey,
    confirmationIntent,
    confirmationToken: resolved.confirmationToken,
    presentationId: resolved.presentationId,
    contentHash: resolved.contentHash,
  });
}

/**
 * Card callback bridge for DSH-created draft cards. The action token is
 * resolved by the central dispatcher before this handler runs; this function
 * only resolves the trusted actor and the persisted presentation snapshot.
 */
export async function handleDshIntakeCardClick(
  _client,
  _frame,
  { actorUserid, resolved } = {},
) {
  if (!resolved?.ok || resolved.action !== 'confirm_draft') {
    return {
      handled: true,
      action: 'confirm_draft',
      result: {
        ok: false,
        code: 'CONFIRMATION_INVALID',
        message: SAFE_MESSAGES.CONFIRMATION_INVALID,
      },
    };
  }
  let actor;
  try {
    actor = resolveUser(actorUserid);
  } catch {
    return {
      handled: true,
      action: 'confirm_draft',
      result: {
        ok: false,
        code: 'FORBIDDEN',
        message: SAFE_MESSAGES.FORBIDDEN,
      },
    };
  }
  const result = await confirmPresentedDraft({
    actor,
    tenantId: 'demo',
    scopeKey: resolved.requestId,
    draftId: resolved.draftId,
    expectedRevision: resolved.expectedRevision,
    requestKey: `dsh-card:${resolved.token}`,
    confirmationIntent: 'confirm',
  });
  return {
    handled: true,
    action: 'confirm_draft',
    result,
  };
}

/**
 * Cancel through the existing changeDraft cancellation service. This changes
 * draft state only and never removes a company, contact or opportunity.
 */
export function cancel({
  actor,
  tenantId,
  scopeKey,
  draftId,
  expectedRevision,
  requestKey,
  confirmationIntent,
} = {}) {
  const context = normalizeContext(
    { actor, tenantId, scopeKey },
    { requireRequestKey: true, requestKey },
  );
  if (!context.ok) return fail(context.code);
  const intent = requireConfirmationIntent(confirmationIntent, 'cancel');
  if (!intent.ok) return fail(intent.code);
  const revision = normalizeRevision(expectedRevision);
  if (!revision.ok) return fail(revision.code);
  const owned = loadOwnedDraft(context, draftId);
  if (!owned.ok) return owned;
  if (owned.row.status === 'EXPIRED') return fail('CONFIRMATION_EXPIRED');
  if (!CONFIRMABLE_DRAFT_STATUSES.has(String(owned.row.status || ''))
    && owned.row.status !== 'CANCELLED') {
    return fail('BAD_STATE', { currentStatus: owned.row.status });
  }
  if (Number(owned.row.revision) !== revision.value) {
    return fail('STALE_REVISION', { currentRevision: owned.row.revision });
  }

  const db = ensureRequestSchema();
  const hash = requestHash('cancel', {
    draftId: owned.draftId,
    expectedRevision: revision.value,
  });
  const claim = claimRequest(db, context, 'cancel', hash, owned.draftId);
  if (claim.kind === 'error') return fail('INTERNAL_ERROR');
  if (claim.kind === 'conflict') return fail('REQUEST_CONFLICT');
  if (claim.kind === 'completed') return replayCompletedRequest(context, claim.row) || fail('NOT_FOUND');

  if (claim.kind === 'resume' && owned.row.status === 'CANCELLED') {
    const response = {
      ok: true,
      status: 'ok',
      operation: 'cancel',
      draftId: owned.draftId,
      revision: Number(owned.row.revision),
      draftStatus: 'CANCELLED',
      idempotent: true,
      replayed: true,
    };
    return persistOrUnknown(db, context, owned.draftId, response);
  }
  const invalidated = invalidateStalePresentations(db, context, owned.draftId);
  if (!invalidated.ok) {
    return persistOrUnknown(db, context, owned.draftId, invalidated);
  }

  let response;
  try {
    const result = cancelChangeDraft(actor, owned.draftId, {
      expectedRevision: revision.value,
    });
    response = result.ok
      ? {
        ok: true,
        status: 'ok',
        operation: 'cancel',
        draftId: owned.draftId,
        revision: Number(owned.row.revision),
        draftStatus: String(result.status || 'CANCELLED'),
        idempotent: result.replayed === true,
        replayed: result.replayed === true,
      }
      : serviceFailure(result);
  } catch {
    response = fail('OUTCOME_UNKNOWN');
  }
  return persistOrUnknown(db, context, owned.draftId, response);
}

/** Test isolation only. This removes adapter request metadata, not business data. */
export function __resetDshIntakeToolsForTest() {
  const db = ensureRequestSchema();
  db.exec(`
    DELETE FROM ${PRESENTATION_TABLE};
    DELETE FROM ${OPERATION_TABLE};
    DELETE FROM ${REQUEST_TABLE};
  `);
}
