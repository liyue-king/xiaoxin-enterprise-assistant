/**
 * 变更草稿与确认协议（《企微机器人与双端工作台 - DS详细实施方案》§4）
 *
 * 纯服务层：不直接写远端（Twenty/企微），只把「一组字段差异」组织成草稿、
 * 走确认协议、并在确认后产出「执行清单」交由注入的 executor 真实写入。
 *
 * 数据模型（复用 conv.db，见 collab/schema.js）：
 *   change_drafts        草稿主表（状态机 + revision 乐观锁 + payloadHash）
 *   change_draft_items   字段差异项
 *   change_confirm_tasks 确认任务（角色/人 + items 范围）
 *
 * 状态机（§4.1）：
 *   COLLECTING → READY → PENDING_CONFIRM → CONFIRMED → EXECUTING → SUCCEEDED
 *   分支：REJECTED / CANCELLED / EXPIRED / PARTIAL / UNKNOWN / FAILED
 *
 * 关键约束：
 *   ① revision 乐观锁：patch 必须带 expectedRevision；版本变化使旧确认失效
 *   ② payloadHash = hash(items 规范 JSON)；confirm 校验 hash 一致（防旧卡执行旧 payload）
 *   ③ 确认人必须对目标业务动作有权限（canDoAction）
 *   ④ confirm 只做校验 + 置 CONFIRMED + 返回执行清单；真实写入由 executor 回填
 *
 * 返回统一为 {ok:true,...} / {ok:false,code,message}。
 */
import { createHash } from 'node:crypto';
import { ensureCollab, uid, nowSql } from './schema.js';
import { canDoAction, canReadField, identityEntry, listVerifiedUsers } from '../authz.js';
import { FEATURE_DISABLED_MESSAGE, isChangeDraftTargetTypeAllowed } from '../releaseProfile.js';
import { canSeeOpportunity, isGlobalVisibilityUser } from './visibility.js';

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });

const DEFAULT_TTL_MS = 30 * 60 * 1000; // 30 分钟

// ============================================================
// 1. 目标类型 → 业务动作映射（校验确认人必须具对应权限）
// ============================================================
/**
 * targetType → 默认 canDoAction 键（authz.ACTIONS 中的键）。
 * 具体字段位可覆盖（见 OPS_BY_FIELD），例如「转项目」→ project.create。
 */
export const TARGET_ACTION = {
  opportunity: 'opportunity.manage',
  opportunity_intake: 'opportunity.manage',
  project: 'project.advance',
  project_intake: 'project.create',
  task: 'task.report_progress',
  customer: 'crm.write',
  customer_intake: 'crm.write',
  contact_intake: 'crm.write',
  proposal: 'proposal.submit',
  finance: 'finance.record',
  contract: 'finance.record',
};

/** 字段级动作覆盖（field 名包含关键字 → 具体 action 键） */
const FIELD_ACTION_HINTS = [
  [/转项目|convert.*project|to_project/i, 'project.create'],
  [/阶段|stage/i, 'opportunity.manage'],
  [/金额|amount|报价|quotation/i, 'opportunity.manage'],
  [/任务|task/i, 'task.report_progress'],
  [/验收|acceptance/i, 'acceptance.submit'],
  [/财务|发票|回款|invoice|payment/i, 'finance.record'],
];

/**
 * 解析某项/某草稿应校验的动作键。
 * item.op 显式给出 → 直接用（op 存 action 键）；否则按 field 关键字 → 再否则按 targetType 默认。
 */
export function actionForTarget(targetType, field, op) {
  if (op && typeof op === 'string' && op.includes('.')) return op; // op 已是 action 键
  if (field) {
    for (const [re, act] of FIELD_ACTION_HINTS) {
      if (re.test(String(field))) return act;
    }
  }
  return TARGET_ACTION[targetType] || null;
}

/**
 * 执行清单 op（changeExecutor 白名单码，如 opportunity.update_fields/assign_owner）
 * → 岗位授权动作键（authz.ACTIONS 认识，如 opportunity.manage）。
 * 白名单码不是 canDoAction 的键，直接拿去做岗位校验会误判无权；此处归一。
 */
const WHITELIST_OP_TO_ACTION = {
  'opportunity.update_fields': 'opportunity.manage',
  'opportunity.assign_owner': 'opportunity.manage',
  'opportunity.intake_confirm': 'opportunity.manage',
  'project.intake_create': 'project.create',
  'customer.create': 'crm.write',
  'contact.create': 'crm.write',
  'project.convert': 'project.create',
  'contract.verify': 'finance.record',
  'project.start_implementation': 'delivery.submit',
};
export function policyActionOf(action) {
  return WHITELIST_OP_TO_ACTION[action] || action;
}

// ============================================================
// 2. 内部工具
// ============================================================
function hashItems(items) {
  // 规范化：按 field 排序 + 固定键顺序，使同一组差异恒得同一 hash
  const norm = (items || [])
    .map((it) => ({
      field: it.field ?? '',
      oldValue: it.oldValue ?? null,
      newValue: it.newValue ?? null,
      evidence: it.evidence ?? null,
      op: it.op ?? null,
    }))
    .sort((a, b) => String(a.field).localeCompare(String(b.field)));
  return createHash('sha256').update(JSON.stringify(norm)).digest('hex').slice(0, 16);
}

function getDraftRow(db, id) {
  return db.prepare('SELECT * FROM change_drafts WHERE id=?').get(id);
}

function itemsOf(db, draftId) {
  return db.prepare('SELECT * FROM change_draft_items WHERE draft_id=? ORDER BY created_at, field').all(draftId);
}

const TEST_DATA_MARKER = /(?:^|[^A-Z0-9])(?:ZZ_BOT_|ZZ+BOT_|ZZ_AUTO_|E2E_)/i;
const TEST_CHANNEL_MARKER = /^(?:release-smoke-|e2e-)/i;
const TARGET_LABELS = Object.freeze({
  opportunity: '商机',
  opportunity_intake: '新增商机',
  opportunity_assignment: '商机人员',
  project: '项目',
  project_intake: '新增项目',
  task: '任务',
  customer: '客户',
  customer_intake: '新增客户',
  contact_intake: '新增联系人',
  stage_handoff: '阶段交接',
  contract: '合同',
});

function containsTestMarker(value) {
  return TEST_DATA_MARKER.test(String(value || ''));
}

function isTestDraft(row, db) {
  if (!row) return false;
  if (TEST_CHANNEL_MARKER.test(String(row.channel_id || ''))) return true;
  if ([row.target_id, row.channel_id, row.initiator_userid, row.initiator_name].some(containsTestMarker)) {
    return true;
  }
  return itemsOf(db, row.id).some((item) => [
    item.field,
    item.old_value,
    item.new_value,
    item.evidence,
  ].some(containsTestMarker));
}

function readableDraftSummary(row, items) {
  const byField = new Map((items || []).map((item) => [String(item.field || ''), item.new_value]));
  const name = byField.get('name') || byField.get('opportunityName') || '';
  const customer = byField.get('customer') || byField.get('company') || byField.get('customerName') || '';
  const target = TARGET_LABELS[row.target_type] || '业务变更';
  if (name && customer && name !== customer) return `${customer} · ${name}`;
  if (name) return String(name);
  if (customer) return `${customer} · ${target}`;
  return target;
}

function confirmTasksOf(db, draftId) {
  return db.prepare('SELECT * FROM change_confirm_tasks WHERE draft_id=? ORDER BY created_at').all(draftId);
}

function parseJsonSafe(s, dflt) {
  if (s == null) return dflt;
  try { return JSON.parse(s); } catch { return dflt; }
}

/** 写一条差异项（旧值/新值统一存文本，evidence/op 存原样） */
function insertItem(db, draftId, it) {
  const id = uid('cdi');
  db.prepare(
    'INSERT INTO change_draft_items (id,draft_id,field,old_value,new_value,evidence,op,exec_status,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
  ).run(
    id, draftId, String(it.field ?? ''), toText(it.oldValue), toText(it.newValue),
    toText(it.evidence), it.op ?? null, 'PENDING', nowSql(),
  );
  return id;
}

function toText(v) {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

function setStatus(db, id, status, extra = {}) {
  const cols = ['status=?', 'updated_at=?'];
  const args = [status, nowSql()];
  for (const [k, v] of Object.entries(extra)) { cols.push(`${k}=?`); args.push(v); }
  args.push(id);
  db.prepare(`UPDATE change_drafts SET ${cols.join(', ')} WHERE id=?`).run(...args);
}

function isInitiator(user, row) {
  return String(user?.userid || '') === String(row?.initiator_userid || '');
}
function isAdmin(user) {
  return Number(user?.level || 0) >= 100 || String(user?.roleCode || user?.role || '') === 'admin';
}

function opportunityProfileFor(targetId) {
  const db = ensureCollab();
  const key = String(targetId || '');
  if (!key) return null;
  return db.prepare(
    'SELECT * FROM opportunity_profiles WHERE twenty_id=? OR local_id=? OR number=? LIMIT 1',
  ).get(key, key, key) || null;
}

function tableExists(db, tableName) {
  return Boolean(db.prepare(
    "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?",
  ).get(String(tableName)));
}

function projectExistsLocally(db, projectId) {
  const projectKey = String(projectId || '');
  const checks = [
    ['project_members', 'project_id'],
    ['project_execution', 'project_id'],
    ['opportunity_projects', 'project_id'],
    ['cust_entity_projects', 'project_id'],
    ['fin_contracts', 'project_id'],
    ['stage_assignments', 'object_id'],
    ['stage_handoffs', 'object_id'],
  ];
  return checks.some(([tableName, column]) => {
    if (!tableExists(db, tableName)) return false;
    if (['stage_assignments', 'stage_handoffs'].includes(tableName)) {
      return Boolean(db.prepare(
        `SELECT 1 AS ok FROM ${tableName} WHERE object_type='project' AND ${column}=? LIMIT 1`,
      ).get(projectKey));
    }
    return Boolean(db.prepare(
      `SELECT 1 AS ok FROM ${tableName} WHERE ${column}=? LIMIT 1`,
    ).get(projectKey));
  });
}

function canAccessLocalProject(db, user, projectId) {
  const projectKey = String(projectId || '');
  if (!projectKey || !projectExistsLocally(db, projectKey)) {
    return fail('NO_PROJECT', '项目不存在或没有可验证的本地对象记录');
  }
  if (isAdmin(user)) return ok();
  const member = db.prepare(
    'SELECT 1 AS ok FROM project_members WHERE project_id=? AND userid=? AND active=1 LIMIT 1',
  ).get(projectKey, String(user?.userid || ''));
  if (!member) return fail('FORBIDDEN', '无权访问该项目');
  return ok();
}

function canAccessLocalCustomer(db, user, customerId) {
  const customerKey = String(customerId || '');
  const customer = customerKey
    ? db.prepare('SELECT * FROM cust_customers WHERE id=?').get(customerKey)
    : null;
  if (!customer) return fail('NO_CUSTOMER', '客户不存在');
  if (isAdmin(user)) return ok();
  const userid = String(user?.userid || '');
  if (userid && String(customer.owner_userid || '') === userid) return ok();
  const collaborator = userid && tableExists(db, 'customer_collaborators')
    ? db.prepare(
      'SELECT 1 AS ok FROM customer_collaborators WHERE customer_id=? AND userid=? LIMIT 1',
    ).get(customerKey, userid)
    : null;
  if (!collaborator) return fail('FORBIDDEN', '无权访问该客户');
  return ok();
}

function canAccessLocalContract(db, user, contractId) {
  if (!tableExists(db, 'fin_contracts')) {
    return fail('NO_CONTRACT', '合同不存在');
  }
  const contract = db.prepare(
    'SELECT * FROM fin_contracts WHERE id=?',
  ).get(String(contractId || ''));
  if (!contract) return fail('NO_CONTRACT', '合同不存在');
  if (isAdmin(user)) return ok();
  if (contract.project_id) return canAccessLocalProject(db, user, contract.project_id);
  if (contract.customer_id) return canAccessLocalCustomer(db, user, contract.customer_id);
  return fail('FORBIDDEN', '合同没有可验证的客户或项目范围');
}

function requireTargetAccess(user, row) {
  const targetType = String(row?.target_type || '');
  if (['opportunity', 'opportunity_assignment'].includes(targetType)) {
    if (!canSeeOpportunity(user, { id: row?.target_id })) {
      return fail('FORBIDDEN', '无权办理该商机');
    }
    return ok();
  }
  const db = ensureCollab();
  if (targetType === 'project') return canAccessLocalProject(db, user, row?.target_id);
  if (targetType === 'customer') return canAccessLocalCustomer(db, user, row?.target_id);
  if (targetType === 'contract') return canAccessLocalContract(db, user, row?.target_id);
  return ok();
}

/**
 * 商机确认人必须由当前正式对象负责人推导。调用方只能提交草稿，不能自选确认人。
 * 全局角色可作为附加确认人，但仍须通过确认阶段的岗位和对象校验。
 */
function opportunityTargetConfirmers(user, row) {
  const profile = opportunityProfileFor(row.target_id);
  const userids = [];
  if (profile?.decision_owner_userid) userids.push(String(profile.decision_owner_userid));
  if (profile?.maintenance_owner_userid) userids.push(String(profile.maintenance_owner_userid));
  if (isGlobalVisibilityUser(user) && user?.userid) userids.push(String(user.userid));
  return [...new Set(userids)].map((userid) => {
    const identity = identityEntry(userid);
    const role = identity?.role
      || (String(userid) === String(user?.userid || '') ? (user?.roleCode ?? user?.role ?? null) : null);
    return { userid, scope: [], ...(role ? { role } : {}) };
  });
}

/** 计算某用户对某条确认任务是否「授权覆盖」（role/userid 命中 + scope 覆盖 itemIds） */
function taskCoversUser(task, user, itemIds) {
  const userRole = user?.roleCode ?? user?.role;
  const roleHit = task.required_role && task.required_role === userRole;
  const userHit = task.required_userid && task.required_userid === user?.userid;
  if (task.required_userid ? !userHit : !roleHit) return false;
  const scope = parseJsonSafe(task.scope, null);
  if (!Array.isArray(itemIds) || itemIds.length === 0) return true; // 无具体 item 限制 → 全部
  if (!Array.isArray(scope)) return true; // 任务无 scope → 覆盖全部
  return itemIds.every((id) => scope.includes(id));
}

// ============================================================
// 3. createDraft
// ============================================================
/**
 * 建草稿 + items。status=COLLECTING，revision=0。
 * items[]: {field, oldValue, newValue, evidence, op}
 */
export function createDraft(user, opts = {}) {
  return createDraftInternal(user, opts, false);
}

/**
 * Internal-only entry for callers that already loaded and authorized a remote
 * object immediately before creating the local draft. Do not expose this option
 * through the generic HTTP draft endpoint.
 */
export function createDraftWithVerifiedTarget(user, opts = {}) {
  return createDraftInternal(user, opts, true);
}

function createDraftInternal(user, opts = {}, targetAccessVerified = false) {
  const db = ensureCollab();
  const {
    channelType = 'group', channelId = null, targetType, targetId,
    expectedVersion = null, items = [], sourceIds = [], visibilityScope = null, expiresInMs,
    requestId = null, approverUserid = null, approverName = null,
  } = opts;
  if (!targetType || !targetId) return fail('INVALID_INPUT', '缺少 targetType / targetId');
  if (!Array.isArray(items) || items.length === 0) return fail('NO_ITEMS', '草稿至少需要一个变更项');
  if (!isChangeDraftTargetTypeAllowed(targetType)) return fail('FEATURE_DISABLED', FEATURE_DISABLED_MESSAGE);
  const normalizedRequestId = String(requestId ?? '').trim();
  if (normalizedRequestId.length > 160) {
    return fail('INVALID_REQUEST_ID', 'requestId 不能超过 160 个字符');
  }
  const access = targetAccessVerified
    ? ok()
    : requireTargetAccess(user, { target_type: targetType, target_id: targetId });
  if (!access.ok) return access;

  const id = uid('cd');
  const ts = nowSql();
  const hash = hashItems(items);
  const ttl = Number(expiresInMs) > 0 ? Number(expiresInMs) : DEFAULT_TTL_MS;
  const expiresAt = new Date(Date.now() + ttl).toISOString();

  const replayCreateRequest = (requestRow) => {
    const mismatch = String(requestRow.initiator_userid ?? '') !== String(user?.userid ?? '')
      || String(requestRow.target_type) !== String(targetType)
      || String(requestRow.target_id) !== String(targetId)
      || String(requestRow.payload_hash) !== String(hash);
    if (mismatch) {
      return fail('REQUEST_ID_CONFLICT', '同一 requestId 已用于不同的建草稿请求');
    }
    const replayDraft = getDraftRow(db, requestRow.draft_id);
    if (!replayDraft) {
      return fail('REQUEST_STATE_INVALID', '建草稿幂等记录关联的草稿不存在');
    }
    return ok({
      id: replayDraft.id,
      targetId: replayDraft.target_id,
      revision: Number(replayDraft.revision),
      payloadHash: replayDraft.payload_hash,
      status: replayDraft.status,
      expiresAt: replayDraft.expires_at,
      replayed: true,
    });
  };

  db.exec('BEGIN IMMEDIATE');
  try {
    if (normalizedRequestId) {
      const prior = db.prepare(
        'SELECT * FROM change_draft_create_requests WHERE request_id=?',
      ).get(normalizedRequestId);
      if (prior) {
        db.exec('ROLLBACK');
        return replayCreateRequest(prior);
      }
    }
    db.prepare(
      `INSERT INTO change_drafts
        (id,tenant,channel_type,channel_id,initiator_userid,initiator_name,source_ids,target_type,target_id,
         expected_version,status,revision,payload_hash,expires_at,request_id,result_refs,visibility_scope,
         approver_userid,approver_name,confirm_no_seq,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?, 'COLLECTING', 0, ?, ?, NULL, NULL, ?, ?, ?, 0, ?, ?)`,
    ).run(
      id, 'demo', channelType, channelId, user?.userid || null, user?.name || null,
      JSON.stringify(sourceIds || []), targetType, targetId, expectedVersion,
      hash, expiresAt, visibilityScope != null ? JSON.stringify(visibilityScope) : null,
      approverUserid ? String(approverUserid) : null, approverName ? String(approverName) : null, ts, ts,
    );
    for (const it of items) insertItem(db, id, it);
    if (normalizedRequestId) {
      db.prepare(
        `INSERT INTO change_draft_create_requests
          (request_id,initiator_userid,target_type,target_id,draft_id,payload_hash,created_at)
         VALUES (?,?,?,?,?,?,?)`,
      ).run(
        normalizedRequestId,
        user?.userid || null,
        String(targetType),
        String(targetId),
        id,
        hash,
        ts,
      );
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    if (normalizedRequestId && /unique constraint failed: change_draft_create_requests/i.test(String(e?.message || ''))) {
      const prior = db.prepare(
        'SELECT * FROM change_draft_create_requests WHERE request_id=?',
      ).get(normalizedRequestId);
      if (prior) return replayCreateRequest(prior);
    }
    throw e;
  }
  return ok({
    id,
    targetId: String(targetId),
    revision: 0,
    payloadHash: hash,
    status: 'COLLECTING',
    expiresAt,
    ...(normalizedRequestId ? { requestId: normalizedRequestId } : {}),
  });
}

// ============================================================
// 4. patchDraft
// ============================================================
/**
 * 合并 items、revision+1、重算 payloadHash。
 * expectedRevision 不符 → STALE_REVISION。revision 变化 → 旧确认任务失效。
 */
export function patchDraft(user, draftId, opts = {}) {
  const db = ensureCollab();
  const { expectedRevision, patch = [], requestId = null } = opts;
  const row = getDraftRow(db, draftId);
  if (!row) return fail('NOT_FOUND', '草稿不存在');
  if (!isChangeDraftTargetTypeAllowed(row.target_type)) return fail('FEATURE_DISABLED', FEATURE_DISABLED_MESSAGE);
  const access = requireTargetAccess(user, row);
  if (!access.ok) return access;
  if (!isInitiator(user, row) && !isAdmin(user)) return fail('FORBIDDEN', '只有发起人可修改草稿');
  if (!['COLLECTING', 'READY', 'PENDING_CONFIRM'].includes(row.status)) {
    return fail('BAD_STATE', `当前状态「${row.status}」不可修改`);
  }
  if (expectedRevision == null || Number(expectedRevision) !== Number(row.revision)) {
    return fail('STALE_REVISION', '草稿已被修改，请基于最新版本操作', { currentRevision: row.revision });
  }

  // 幂等：同 requestId 且已记录 → 直接返回当前视图
  if (requestId && row.request_id && row.request_id === requestId) {
    return ok({ id: draftId, revision: row.revision, payloadHash: row.payload_hash, replayed: true, status: row.status });
  }

  db.exec('BEGIN');
  try {
    for (const p of patch) {
      if (!p || p.field == null) continue;
      const existing = db.prepare(
        'SELECT * FROM change_draft_items WHERE draft_id=? AND field=? ORDER BY created_at DESC LIMIT 1',
      ).get(draftId, String(p.field));
      if (existing) {
        // 合并：更新新值/证据/旧值（若未给出旧值保留原旧值）
        const oldVal = p.oldValue !== undefined ? toText(p.oldValue) : existing.old_value;
        db.prepare('UPDATE change_draft_items SET old_value=?, new_value=?, evidence=?, op=?, exec_status=? WHERE id=?').run(
          oldVal,
          toText(p.newValue),
          p.evidence !== undefined ? toText(p.evidence) : existing.evidence,
          p.op !== undefined ? p.op : existing.op,
          'PENDING',
          existing.id,
        );
      } else {
        insertItem(db, draftId, p);
      }
    }
    const items = itemsOf(db, draftId);
    const hash = hashItems(items.map((it) => ({
      field: it.field, oldValue: it.old_value, newValue: it.new_value, evidence: it.evidence, op: it.op,
    })));
    const newRev = Number(row.revision) + 1;
    // 使旧确认失效：PENDING 的确认任务标记 EXPIRED（revision 已变，旧卡不能确认）
    db.prepare("UPDATE change_confirm_tasks SET status='EXPIRED' WHERE draft_id=? AND status='PENDING'").run(draftId);
    const newStatus = items.length > 0 ? 'READY' : 'COLLECTING';
    db.prepare(
      "UPDATE change_drafts SET revision=?, payload_hash=?, status=?, request_id=?, updated_at=? WHERE id=?",
    ).run(newRev, hash, normalizePatchStatus(row.status, newStatus), requestId, nowSql(), draftId);
    db.exec('COMMIT');
    return ok({ id: draftId, revision: newRev, payloadHash: hash, status: normalizePatchStatus(row.status, newStatus) });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

/** patch 后状态：COLLECTING→READY；READY 保持；PENDING_CONFIRM 因版本变回 READY（需重新提交确认） */
function normalizePatchStatus(prevStatus, baseStatus) {
  if (prevStatus === 'PENDING_CONFIRM') return 'READY';
  return baseStatus;
}

// ============================================================
// 5. submitForConfirm
// ============================================================
/**
 * 提交确认：校验操作者；status→PENDING_CONFIRM；生成 confirm_tasks；校验确认人权限。
 * confirmers: [{role?, userid?, scope: itemIds?}]
 */
export function submitForConfirm(user, draftId, opts = {}) {
  const db = ensureCollab();
  const { confirmers = [], expiresInMs } = opts;
  const row = getDraftRow(db, draftId);
  if (!row) return fail('NOT_FOUND', '草稿不存在');
  if (!isChangeDraftTargetTypeAllowed(row.target_type)) return fail('FEATURE_DISABLED', FEATURE_DISABLED_MESSAGE);
  const access = requireTargetAccess(user, row);
  if (!access.ok) return access;
  if (!isInitiator(user, row) && !isAdmin(user)) return fail('FORBIDDEN', '只有发起人可提交确认');
  if (!['COLLECTING', 'READY', 'PENDING_CONFIRM'].includes(row.status)) {
    return fail('BAD_STATE', `当前状态「${row.status}」不可提交确认`);
  }
  let effectiveConfirmers = confirmers;
  if (['opportunity', 'opportunity_assignment'].includes(String(row.target_type))) {
    effectiveConfirmers = opportunityTargetConfirmers(user, row);
    if (effectiveConfirmers.length === 0) {
      return fail('NO_CONFIRMERS', '未找到该商机当前负责人，不能生成确认任务');
    }
  }
  if (!Array.isArray(effectiveConfirmers) || effectiveConfirmers.length === 0) return fail('NO_CONFIRMERS', '需指定确认人');
  const items = itemsOf(db, draftId);
  if (items.length === 0) return fail('NO_ITEMS', '草稿无变更项');

  // 校验每个确认人必须具对应业务动作权限
  for (const c of effectiveConfirmers) {
    if (c.role) {
      const probe = { userid: c.userid || null, roleCode: c.role, level: roleLevel(c.role) };
      const act = actionForTarget(row.target_type, null, c.op);
      if (act && !canDoAction(probe, policyActionOf(act))) {
        return fail('CONFIRMER_FORBIDDEN', `角色 ${c.role} 无「${act}」权限，不能作为确认人`, { action: act, role: c.role });
      }
    } else if (c.userid) {
      const u = identityEntry(c.userid);
      const probe = u
        ? { userid: c.userid, name: u.name, roleCode: u.role, level: roleLevel(u.role) }
        : { userid: c.userid, roleCode: null, level: 0 };
      const act = actionForTarget(row.target_type, null, c.op);
      if (act && !canDoAction(probe, policyActionOf(act))) {
        return fail('CONFIRMER_FORBIDDEN', `用户 ${c.userid} 无「${act}」权限，不能作为确认人`, { action: act, userId: c.userid });
      }
    } else {
      return fail('INVALID_CONFIRMER', '确认人需给出 role 或 userid');
    }
  }

  const ttl = Number(expiresInMs) > 0 ? Number(expiresInMs) : DEFAULT_TTL_MS;
  const expiresAt = new Date(Date.now() + ttl).toISOString();
  const allItemIds = items.map((it) => it.id);

  db.exec('BEGIN');
  try {
    // 重新提交：清掉旧的 PENDING 确认任务
    db.prepare("UPDATE change_confirm_tasks SET status='EXPIRED' WHERE draft_id=? AND status='PENDING'").run(draftId);
    let seq = Number(row.confirm_no_seq) || 0;
    const created = [];
    for (const c of effectiveConfirmers) {
      seq += 1;
      const tid = uid('cct');
      const no = `D${String(seq).padStart(3, '0')}`;
      const scope = Array.isArray(c.scope) && c.scope.length ? c.scope : allItemIds;
      db.prepare(
        `INSERT INTO change_confirm_tasks (id,draft_id,confirm_no,required_role,required_userid,scope,status,created_at)
         VALUES (?,?,?,?,?,?, 'PENDING', ?)`,
      ).run(tid, draftId, no, c.role || null, c.userid || null, JSON.stringify(scope), nowSql());
      created.push({ id: tid, confirmNo: no, requiredRole: c.role || null, requiredUserid: c.userid || null, scope });
      // 仅给已核实的收件人派发私聊卡；未绑定账号不冒充送达。
      const recipients = c.userid
        ? [c.userid]
        : listVerifiedUsers().filter((u) => u.role === c.role).map((u) => u.userid);
      for (const recipient of recipients) {
        const recipientIdentity = identityEntry(recipient);
        const notificationPayload = {
          draftId,
          targetType: row.target_type,
          targetId: row.target_id,
          revision: row.revision,
          payloadHash: row.payload_hash,
          initiatorUserid: row.initiator_userid || null,
          initiatorName: row.initiator_name || null,
          approverUserid: row.approver_userid || c.userid || recipient,
          approverName: row.approver_name || recipientIdentity?.name || null,
          targetLabel: TARGET_LABELS[row.target_type] || '业务变更',
          title: `${TARGET_LABELS[row.target_type] || '业务变更'}审核`,
          summary: `${TARGET_LABELS[row.target_type] || '业务变更'}申请：${readableDraftSummary(row, items)}`,
        };
        db.prepare('INSERT OR IGNORE INTO outbox (id,event,recipient_user_id,payload,status,attempts,dedupe_key,created_at) VALUES (?,?,?,?,?,0,?,?)').run(
          uid('notify'), 'change.requested', recipient,
          JSON.stringify(notificationPayload),
          'PENDING', `change:${draftId}:${row.revision}:${tid}:${recipient}`, nowSql(),
        );
      }
    }
    db.prepare('UPDATE change_drafts SET status=?, expires_at=?, confirm_no_seq=?, reject_reason=NULL, updated_at=? WHERE id=?').run(
      'PENDING_CONFIRM', expiresAt, seq, nowSql(), draftId,
    );
    db.exec('COMMIT');
    return ok({ id: draftId, status: 'PENDING_CONFIRM', expiresAt, confirmTasks: created, revision: row.revision });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

const ROLE_LEVEL = { admin: 100, partner: 90, sales: 50, solution: 40, rd: 40, commerce: 40, finance: 40 };
function roleLevel(role) { return ROLE_LEVEL[role] ?? 0; }

// ============================================================
// 6. 列表
// ============================================================
function draftSummary(row, db) {
  const items = itemsOf(db, row.id);
  return {
    id: row.id, targetType: row.target_type, targetId: row.target_id, status: row.status,
    revision: row.revision, channelType: row.channel_type, channelId: row.channel_id,
    initiatorUserid: row.initiator_userid, initiatorName: row.initiator_name,
    approverUserid: row.approver_userid || null, approverName: row.approver_name || null,
    itemCount: items.length, expiresAt: row.expires_at,
    updatedAt: row.updated_at, summary: readableDraftSummary(row, items),
    targetLabel: TARGET_LABELS[row.target_type] || '业务变更',
    rejectReason: row.reject_reason || null,
  };
}

/** 按群/渠道列出草稿（确认中心 §9）。channelId 可空=全部；bucket: pending|mine|executed */
export function listByGroup(user, { channelId } = {}) {
  const db = ensureCollab();
  const args = [];
  let where = '1=1';
  if (channelId) { where += ' AND channel_id=?'; args.push(channelId); }
  const rows = db.prepare(`SELECT * FROM change_drafts WHERE ${where} ORDER BY updated_at DESC LIMIT 200`).all(...args);
  return rows.filter((row) => !isTestDraft(row, db)).map((row) => draftSummary(row, db));
}

/** 待我确认 / 我发起 / 已执行（确认中心 §9） */
export function listPending(user, { channelId } = {}) {
  const db = ensureCollab();
  const base = channelId ? 'AND d.channel_id=?' : '';
  const baseArgs = channelId ? [channelId] : [];

  // 待我确认：PENDING_CONFIRM 且存在覆盖我的 PENDING 确认任务
  const pendingRows = db.prepare(
    `SELECT d.* FROM change_drafts d WHERE d.status='PENDING_CONFIRM' ${base} ORDER BY d.updated_at DESC LIMIT 200`,
  ).all(...baseArgs);
  const toConfirm = [];
  for (const d of pendingRows) {
    const tasks = confirmTasksOf(db, d.id).filter((t) => t.status === 'PENDING');
    if (tasks.some((t) => taskCoversUser(t, user, null)) && !isTestDraft(d, db)) {
      toConfirm.push(draftSummary(d, db));
    }
  }

  // 我发起
  const mine = db.prepare(
    `SELECT * FROM change_drafts
      WHERE initiator_userid=? AND status IN ('COLLECTING','READY','PENDING_CONFIRM')
      ${channelId ? 'AND channel_id=?' : ''}
      ORDER BY updated_at DESC LIMIT 200`,
  ).all(user?.userid || '', ...baseArgs)
    .filter((d) => !isTestDraft(d, db))
    .map((d) => draftSummary(d, db));

  // 已执行（SUCCEEDED/PARTIAL/UNKNOWN/FAILED 等终态）
  const executed = db.prepare(
    `SELECT d.* FROM change_drafts d WHERE d.status IN ('SUCCEEDED','PARTIAL','UNKNOWN','FAILED','CONFIRMED','EXECUTING') ${base} ORDER BY d.updated_at DESC LIMIT 200`,
  ).all(...baseArgs)
    .filter(d => !isTestDraft(d, db))
    .filter(d => isAdmin(user) || isInitiator(user, d) || confirmTasksOf(db, d.id).some(t => taskCoversUser(t, user, null)))
    .map((d) => draftSummary(d, db));

  const visible = (rows) => rows.filter((row) => isChangeDraftTargetTypeAllowed(row.targetType));
  return { toConfirm: visible(toConfirm), mine: visible(mine), executed: visible(executed) };
}

// ============================================================
// 7. confirm（§4.4 执行授权）
// ============================================================
/**
 * 校验 + 置 CONFIRMED + 返回执行清单。真实写入由 executor 回填 markExecuting/markItemResult/markDone。
 * 幂等：同 requestId 或已 SUCCEEDED → replayed:true。
 */
export function confirm(user, draftId, opts = {}) {
  const db = ensureCollab();
  const { revision, itemIds = null, requestId = null } = opts;
  const row = getDraftRow(db, draftId);
  if (!row) return fail('NOT_FOUND', '草稿不存在');
  if (!isChangeDraftTargetTypeAllowed(row.target_type)) return fail('FEATURE_DISABLED', FEATURE_DISABLED_MESSAGE);
  const access = requireTargetAccess(user, row);
  if (!access.ok) return access;

  // 重放也必须先校验身份，不得用 requestId 绕过授权读取执行结果。
  if (!confirmTasksOf(db, draftId).some(t => taskCoversUser(t, user, null))) return fail('UNAUTHORIZED', '你不是该草稿的授权确认人');
  // 幂等重放
  if (requestId && row.request_id === requestId && ['CONFIRMED', 'EXECUTING', 'SUCCEEDED', 'PARTIAL', 'UNKNOWN', 'FAILED'].includes(row.status)) {
    return ok({
      id: draftId,
      status: row.status,
      replayed: true,
      executionList: buildExecutionList(db, row),
      results: buildExecutionResults(db, row),
    });
  }
  if (row.status === 'SUCCEEDED') {
    return ok({
      id: draftId,
      status: 'SUCCEEDED',
      replayed: true,
      executionList: buildExecutionList(db, row),
      results: buildExecutionResults(db, row),
    });
  }
  // 已过期
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
    setStatus(db, draftId, 'EXPIRED');
    db.prepare("UPDATE change_confirm_tasks SET status='EXPIRED' WHERE draft_id=? AND status='PENDING'").run(draftId);
    return fail('EXPIRED', '草稿已过期，请重新发起');
  }
  if (row.status !== 'PENDING_CONFIRM') return fail('BAD_STATE', `当前状态「${row.status}」不在待确认`);
  if (revision == null || Number(revision) !== Number(row.revision)) {
    return fail('STALE_REVISION', '版本已变，请基于最新草稿确认', { currentRevision: row.revision });
  }

  // 授权：user 必须是某 PENDING 确认任务的授权人，且 scope 覆盖 itemIds
  const tasks = confirmTasksOf(db, draftId).filter((t) => t.status === 'PENDING');
  const allItems = itemsOf(db, draftId);
  const allIds = allItems.map(it => it.id);
  // 本版采用单人整单确认；部分授权不能放行整单，须拆成独立草稿。
  if (itemIds && (itemIds.length !== allIds.length || !allIds.every(id => itemIds.includes(id)))) return fail('PARTIAL_CONFIRM_UNSUPPORTED', '请拆分草稿后逐项确认，本次未执行');
  const authorizedTask = tasks.find((t) => taskCoversUser(t, user, allIds));
  if (!authorizedTask) return fail('UNAUTHORIZED', '你不是该草稿的授权确认人');
  for (const it of allItems) {
    const action = actionForTarget(row.target_type, it.field, it.op);
    if (!action || !canDoAction(user, policyActionOf(action))) return fail('FORBIDDEN', '当前权限不允许执行该变更');
  }

  // payloadHash 一致性（防旧卡执行旧 payload）：由调用方传入 expectedPayloadHash 时校验
  if (opts.expectedPayloadHash != null && String(opts.expectedPayloadHash) !== String(row.payload_hash)) {
    return fail('STALE_PAYLOAD', '数据已更新，原确认卡失效，请重新确认最新内容', { currentRevision: row.revision });
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const locked = getDraftRow(db, draftId);
    if (locked.status !== 'PENDING_CONFIRM' || locked.revision !== row.revision || locked.payload_hash !== row.payload_hash) {
      db.exec('ROLLBACK');
      return fail('STALE_REVISION', '草稿状态已变化，请刷新后重试');
    }
    db.prepare("UPDATE change_confirm_tasks SET status='DONE', decided_by=?, decided_at=? WHERE id=?").run(
      user?.userid || user?.name || null, nowSql(), authorizedTask.id,
    );
    const restPending = db.prepare("SELECT COUNT(*) c FROM change_confirm_tasks WHERE draft_id=? AND status='PENDING'").get(draftId).c;
    // 简单策略：任一必须确认人确认即视为 CONFIRMED 可执行（如需「全部确认」，可要求 restPending===0）
    db.prepare("UPDATE change_drafts SET status=?, request_id=?, updated_at=? WHERE id=?").run(
      'CONFIRMED', requestId, nowSql(), draftId,
    );
    db.exec('COMMIT');
    const fresh = getDraftRow(db, draftId);
    return ok({
      id: draftId, status: 'CONFIRMED', remainingConfirmers: restPending,
      executionList: buildExecutionList(db, fresh), revision: fresh.revision,
    });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

/** 生成执行清单（交给 executor 真实写入远端） */
function buildExecutionList(db, row) {
  const items = itemsOf(db, row.id);
  return items.map((it) => ({
    itemId: it.id,
    draftId: row.id,
    revision: Number(row.revision),
    targetType: row.target_type,
    targetId: row.target_id,
    field: it.field,
    oldValue: parseJsonSafe(it.old_value, it.old_value),
    newValue: parseJsonSafe(it.new_value, it.new_value),
    op: it.op || actionForTarget(row.target_type, it.field, null),
    evidence: it.evidence,
  }));
}

function buildExecutionResults(db, row) {
  const refs = parseJsonSafe(row?.result_refs, {}) || {};
  return itemsOf(db, row.id).map((it) => {
    const ref = refs[it.id] && typeof refs[it.id] === 'object' ? refs[it.id] : {};
    const execStatus = String(it.exec_status || 'PENDING');
    return {
      itemId: it.id,
      targetType: row.target_type,
      targetId: row.target_id,
      field: it.field,
      status: execStatus === 'DONE' ? 'SUCCEEDED' : execStatus,
      ...(ref.code ? { code: ref.code } : {}),
      ...(ref.error ? { reason: ref.error } : {}),
      ...(ref.error == null && ref.code == null && Object.keys(ref).length
        ? { result: ref }
        : {}),
    };
  });
}

// ============================================================
// 8. 执行层回填（executor 注入的真实写入由此回填）
// ============================================================
export function markExecuting(user, draftId) {
  const db = ensureCollab();
  const row = getDraftRow(db, draftId);
  if (!row) return fail('NOT_FOUND', '草稿不存在');
  if (!isChangeDraftTargetTypeAllowed(row.target_type)) return fail('FEATURE_DISABLED', FEATURE_DISABLED_MESSAGE);
  if (row.status !== 'CONFIRMED') return fail('BAD_STATE', `当前状态「${row.status}」不能置执行中`);
  const claimed = db.prepare("UPDATE change_drafts SET status='EXECUTING',updated_at=? WHERE id=? AND status='CONFIRMED'").run(nowSql(), draftId);
  if (!claimed.changes) return fail('BAD_STATE', '该草稿已由其他请求处理');
  return ok({ id: draftId, status: 'EXECUTING' });
}

/** 回填单条 item 的执行结果：DONE|FAILED|UNKNOWN */
export function markItemResult(user, draftId, itemId, { status, resultRef } = {}) {
  const db = ensureCollab();
  const row = getDraftRow(db, draftId);
  if (!row) return fail('NOT_FOUND', '草稿不存在');
  const item = db.prepare('SELECT * FROM change_draft_items WHERE id=? AND draft_id=?').get(itemId, draftId);
  if (!item) return fail('NOT_FOUND', '变更项不存在');
  const st = ['DONE', 'FAILED', 'UNKNOWN'].includes(status) ? status : 'UNKNOWN';
  db.prepare('UPDATE change_draft_items SET exec_status=? WHERE id=?').run(st, itemId);
  if (resultRef != null) {
    const refs = parseJsonSafe(row.result_refs, {}) || {};
    refs[itemId] = resultRef;
    db.prepare('UPDATE change_drafts SET result_refs=?, updated_at=? WHERE id=?').run(JSON.stringify(refs), nowSql(), draftId);
  }
  return ok({ id: draftId, itemId, execStatus: st });
}

/**
 * 终态收敛：按各 item 执行状态汇总主状态。
 *   全 DONE → SUCCEEDED；有 FAILED → FAILED；有 UNKNOWN → UNKNOWN；部分完成(部分DONE 部分PENDING) → PARTIAL
 */
export function markDone(user, draftId) {
  const db = ensureCollab();
  const row = getDraftRow(db, draftId);
  if (!row) return fail('NOT_FOUND', '草稿不存在');
  if (!['CONFIRMED', 'EXECUTING'].includes(row.status)) return fail('BAD_STATE', `当前状态「${row.status}」不能收敛`);
  const items = itemsOf(db, draftId);
  const statuses = items.map((it) => it.exec_status);
  const allDone = statuses.every((s) => s === 'DONE');
  const anyFailed = statuses.includes('FAILED');
  const anyUnknown = statuses.includes('UNKNOWN');
  const anyDone = statuses.includes('DONE');
  let final = 'PARTIAL';
  if (allDone) final = 'SUCCEEDED';
  else if (anyFailed) final = anyDone ? 'PARTIAL' : 'FAILED';
  else if (anyUnknown) final = 'UNKNOWN';
  else if (!anyDone) final = 'FAILED';
  setStatus(db, draftId, final);
  return ok({ id: draftId, status: final, execStatuses: statuses });
}

// ============================================================
// 9. reject / cancel / expire / sweepExpired
// ============================================================
export function reject(user, draftId, { reason, requestId = null } = {}) {
  const db = ensureCollab();
  const row = getDraftRow(db, draftId);
  if (!row) return fail('NOT_FOUND', '草稿不存在');
  if (!isChangeDraftTargetTypeAllowed(row.target_type)) return fail('FEATURE_DISABLED', FEATURE_DISABLED_MESSAGE);
  const access = requireTargetAccess(user, row);
  if (!access.ok) return access;
  if (requestId && row.request_id === requestId && row.status === 'REJECTED') {
    return ok({ id: draftId, status: 'REJECTED', replayed: true });
  }
  if (!['PENDING_CONFIRM', 'CONFIRMED'].includes(row.status)) return fail('BAD_STATE', `当前状态「${row.status}」不能拒绝`);
  // 拒绝权：确认人（有确认任务）或管理员
  const tasks = confirmTasksOf(db, draftId);
  const canReject = isAdmin(user) || tasks.some((t) => t.status === 'PENDING' && taskCoversUser(t, user, null));
  if (!canReject) return fail('FORBIDDEN', '只有授权确认人可拒绝');
  if (!reason || !String(reason).trim()) return fail('REASON_REQUIRED', '拒绝需填写原因');
  const returnedToInitiator = row.target_type === 'opportunity_intake';
  const nextStatus = returnedToInitiator ? 'READY' : 'REJECTED';
  setStatus(db, draftId, nextStatus, {
    reject_reason: String(reason).trim(),
    request_id: returnedToInitiator ? null : requestId,
  });
  db.prepare("UPDATE change_confirm_tasks SET status='REJECTED', decided_by=?, decided_at=? WHERE draft_id=? AND status='PENDING'").run(
    user?.userid || user?.name || null, nowSql(), draftId,
  );
  return ok({ id: draftId, status: nextStatus, returned: returnedToInitiator, rejectReason: String(reason).trim() });
}

/** 执行失败时把接入草稿退回发起人，供其修正后重新提交审核。 */
export function markReturnedForResubmit(draftId, reason) {
  const db = ensureCollab();
  const row = getDraftRow(db, draftId);
  if (!row) return fail('NOT_FOUND', '草稿不存在');
  if (row.target_type !== 'opportunity_intake') return fail('WRONG_TARGET', '该草稿不是商机接入草稿');
  setStatus(db, draftId, 'READY', {
    reject_reason: String(reason || '执行失败，请检查后重新提交').trim(),
    request_id: null,
  });
  db.prepare("UPDATE change_confirm_tasks SET status='REJECTED' WHERE draft_id=? AND status='PENDING'").run(draftId);
  return ok({ id: draftId, status: 'READY', rejectReason: row.reject_reason || reason || null });
}

export function cancel(user, draftId, { expectedRevision } = {}) {
  const db = ensureCollab();
  const row = getDraftRow(db, draftId);
  if (!row) return fail('NOT_FOUND', '草稿不存在');
  if (!isChangeDraftTargetTypeAllowed(row.target_type)) return fail('FEATURE_DISABLED', FEATURE_DISABLED_MESSAGE);
  const access = requireTargetAccess(user, row);
  if (!access.ok) return access;
  if (!isInitiator(user, row) && !isAdmin(user)) return fail('FORBIDDEN', '只有发起人可取消');
  if (!['COLLECTING', 'READY', 'PENDING_CONFIRM'].includes(row.status)) {
    return fail('BAD_STATE', `当前状态「${row.status}」不可取消`);
  }
  const revision = expectedRevision == null ? Number(row.revision) : Number(expectedRevision);
  if (!Number.isInteger(revision) || revision < 0) {
    return fail('STALE_REVISION', '草稿版本无效', { currentRevision: row.revision });
  }
  if (Number(row.revision) !== revision) {
    return fail('STALE_REVISION', '草稿已更新，请刷新后重试', {
      currentRevision: row.revision,
    });
  }
  try {
    db.exec('BEGIN IMMEDIATE');
    const fresh = getDraftRow(db, draftId);
    if (
      !fresh
      || !['COLLECTING', 'READY', 'PENDING_CONFIRM'].includes(fresh.status)
      || Number(fresh.revision) !== revision
    ) {
      db.exec('ROLLBACK');
      return fail(
        fresh ? 'STALE_REVISION' : 'NOT_FOUND',
        fresh ? '草稿已更新，请刷新后重试' : '草稿不存在',
        fresh ? { currentRevision: fresh.revision } : {},
      );
    }
    const changed = db.prepare(
      `UPDATE change_drafts SET status='CANCELLED',updated_at=?
        WHERE id=? AND revision=? AND status IN ('COLLECTING','READY','PENDING_CONFIRM')`,
    ).run(nowSql(), draftId, revision);
    if (changed.changes !== 1) {
      const current = getDraftRow(db, draftId);
      db.exec('ROLLBACK');
      return fail('STALE_REVISION', '草稿已更新，请刷新后重试', {
        currentRevision: current?.revision ?? revision,
      });
    }
    db.prepare(
      "UPDATE change_confirm_tasks SET status='EXPIRED' WHERE draft_id=? AND status='PENDING'",
    ).run(draftId);
    db.exec('COMMIT');
    return ok({ id: draftId, status: 'CANCELLED' });
  } catch {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    return fail('INTERNAL_ERROR', '取消失败，请稍后重试');
  }
}

export function expire(draftId) {
  const db = ensureCollab();
  const row = getDraftRow(db, draftId);
  if (!row) return fail('NOT_FOUND', '草稿不存在');
  if (['SUCCEEDED', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(row.status)) {
    return ok({ id: draftId, status: row.status, skipped: true });
  }
  setStatus(db, draftId, 'EXPIRED');
  db.prepare("UPDATE change_confirm_tasks SET status='EXPIRED' WHERE draft_id=? AND status='PENDING'").run(draftId);
  return ok({ id: draftId, status: 'EXPIRED' });
}

/** 扫描并处理所有过期草稿（供定时任务/worker 调用） */
export function sweepExpired() {
  const db = ensureCollab();
  const now = nowSql();
  const rows = db.prepare(
    "SELECT id FROM change_drafts WHERE status IN ('COLLECTING','READY','PENDING_CONFIRM') AND expires_at IS NOT NULL AND expires_at < ?",
  ).all(now);
  let count = 0;
  for (const r of rows) { const res = expire(r.id); if (!res.skipped) count += 1; }
  return ok({ expired: count, ids: rows.map((r) => r.id) });
}

// ============================================================
// 10. getDraft（按 viewer 权限裁剪）
// ============================================================
/**
 * 返回含 items/confirm_tasks/状态的视图。
 *  · 确认人（hasConfirm）→ 见差异明细
 *  · 非确认人 → 仅摘要 + 「待确认」
 *  · 群受众 → 摘要，金额字段按 canReadField 裁剪（visibilityScope 可加字段级限制）
 */
export function getDraft(draftId, viewer) {
  const db = ensureCollab();
  const row = getDraftRow(db, draftId);
  if (!row) return fail('NOT_FOUND', '草稿不存在');
  if (!isChangeDraftTargetTypeAllowed(row.target_type)) return fail('FEATURE_DISABLED', FEATURE_DISABLED_MESSAGE);
  const access = requireTargetAccess(viewer, row);
  if (!access.ok) return access;
  const items = itemsOf(db, draftId);
  const tasks = confirmTasksOf(db, draftId);
  const hasConfirm = tasks.some((t) => taskCoversUser(t, viewer, null));
  const isInitiatorViewer = isInitiator(viewer, row);
  const summary = {
    id: row.id, targetType: row.target_type, targetId: row.target_id, status: row.status,
    revision: row.revision, payloadHash: row.payload_hash, channelType: row.channel_type,
    channelId: row.channel_id, initiatorUserid: row.initiator_userid, initiatorName: row.initiator_name,
    approverUserid: row.approver_userid || null, approverName: row.approver_name || null,
    expiresAt: row.expires_at, itemCount: items.length, updatedAt: row.updated_at,
    summary: readableDraftSummary(row, items), targetLabel: TARGET_LABELS[row.target_type] || '业务变更',
    rejectReason: row.reject_reason || null,
  };

  // 非确认人且非发起人且非管理员：只给摘要 + 待确认提示
  if (!hasConfirm && !isInitiatorViewer && !isAdmin(viewer)) {
    return ok({
      draft: { ...summary, view: 'SUMMARY' },
      items: null,
      confirmTasks: tasks.map((t) => ({ confirmNo: t.confirm_no, status: t.status, required_role: t.required_role })),
      hint: row.status === 'PENDING_CONFIRM'
        ? '该变更待确认'
        : (row.reject_reason ? `审核退回：${row.reject_reason}` : undefined),
      hasConfirm: false,
    });
  }

  // 见差异：确认人 / 发起人 / 管理员。金额字段按 canReadField 裁剪
  const scope = parseJsonSafe(row.visibility_scope, null);
  const fieldAllowed = (field) => {
    const act = actionForTarget(row.target_type, field, null);
    // 复用 canReadField：用 SENSITIVE_FIELDS 映射前的字段名不方便，这里按 sensitivity 判断
    if (!looksSensitive(field)) return true;
    return canReadField(viewer, fieldKeyFor(field));
  };
  const visibleItems = items
    .filter((it) => fieldAllowed(it.field))
    .map((it) => ({
      id: it.id, field: it.field, oldValue: it.old_value, newValue: it.new_value,
      evidence: it.evidence, op: it.op, execStatus: it.exec_status,
      result: parseJsonSafe(row.result_refs, {})?.[it.id] || null,
    }));
  const hiddenFields = items.filter((it) => !fieldAllowed(it.field)).map((it) => it.field);

  return ok({
    draft: { ...summary, view: 'FULL' },
    items: visibleItems,
    hiddenFields,
    hint: row.reject_reason ? `审核退回：${row.reject_reason}` : undefined,
    confirmTasks: tasks.map((t) => ({
      confirmNo: t.confirm_no, status: t.status, required_role: t.required_role,
      required_userid: t.required_userid, scope: parseJsonSafe(t.scope, []),
      decided_by: t.decided_by,
    })),
    hasConfirm,
    visibilityScope: scope,
  });
}

const SENSITIVE_FIELD_KEYS = [
  [/金额|amount|estAmount/i, 'opportunity.amount'],
  [/成本|cost/i, 'project.cost'],
  [/报价|quotation/i, 'project.quotation'],
  [/毛利|grossMargin|gross_margin/i, 'project.gross_margin'],
  [/底价|floorPrice|floor_price/i, 'project.floor_price'],
  [/工时|workHours|work_hours/i, 'project.work_hours'],
  [/技术方案|techSolution|tech_solution/i, 'project.tech_solution'],
  [/现场|siteDetail|site_detail/i, 'project.site_detail'],
];
function looksSensitive(field) {
  return SENSITIVE_FIELD_KEYS.some(([re]) => re.test(String(field)));
}
function fieldKeyFor(field) {
  for (const [re, key] of SENSITIVE_FIELD_KEYS) if (re.test(String(field))) return key;
  return null;
}

// ============================================================
// 11. 测试重置
// ============================================================
export function __resetChangeDraftForTest() {
  const db = ensureCollab();
  db.exec('DELETE FROM change_draft_create_requests; DELETE FROM change_draft_items; DELETE FROM change_confirm_tasks; DELETE FROM change_drafts;');
  return db;
}
