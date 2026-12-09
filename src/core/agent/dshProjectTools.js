import {
  cancelConfirmation,
  confirmExecution,
  prepareConfirmation,
  presentConfirmation,
} from './confirmations.js';
import { ensureAgentSchema } from './store.js';
import { canDoAction } from '../authz.js';
import { PROJECT_NUMBER_TYPES } from '../collab/projectNumbers.js';

const PROJECT_NUMBER_TASK_PREFIX = 'dsh-project-number:';
const PRIVATE_SCOPE_RE = /^(?:single|private|dm):/i;

function envelope(status, fields = {}) {
  return { status, ...fields };
}

function failed(code, message, extra = {}) {
  return envelope('failed', {
    ok: false,
    code,
    message,
    ...extra,
  });
}

function forbidden(message = '无权执行该操作。') {
  return envelope('forbidden', {
    ok: false,
    code: 'TOOL_FORBIDDEN',
    message,
  });
}

function noMatch(objectType, message) {
  return envelope('no_match', {
    ok: false,
    code: 'TOOL_NO_MATCH',
    objectType,
    message,
  });
}

function cancelled() {
  return envelope('cancelled', {
    ok: false,
    code: 'TOOL_CANCELLED',
    message: '任务已取消。',
  });
}

function isPrivateScope(scopeKey) {
  return PRIVATE_SCOPE_RE.test(String(scopeKey || '').trim());
}

function requirePrivateScope(scopeKey) {
  return isPrivateScope(scopeKey)
    ? null
    : failed(
      'PRIVATE_SCOPE_REQUIRED',
      '项目与项目编号包含个人权限数据，请在企业微信私聊或网页个人会话中操作。',
    );
}

function text(value, maxLength) {
  return String(value == null ? '' : value).trim().slice(0, maxLength);
}

function safeOwnerMap(value) {
  const owners = value && typeof value === 'object' ? value : {};
  return {
    business: text(owners.business, 200) || null,
    technical: text(owners.technical, 200) || null,
    commerce: text(owners.commerce, 200) || null,
    finance: text(owners.finance, 200) || null,
  };
}

function safeProject(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    id: text(value.id, 200) || null,
    projectNumber: text(value.projectNumber, 80) || null,
    name: text(value.name, 300) || null,
    stage: text(value.stage, 80) || null,
    stageLabel: text(value.stageLabel, 120) || null,
    businessType: text(value.businessType, 120) || null,
    workshop: text(value.workshop, 200) || null,
    requirement: text(value.requirement, 4000) || null,
    company: text(value.company, 300) || null,
    companyId: text(value.companyId, 200) || null,
    deliveryDate: text(value.deliveryDate, 40) || null,
    ownerMemberId: text(value.ownerMemberId, 200) || null,
    ownerUserId: text(value.ownerUserId, 200) || null,
    owners: safeOwnerMap(value.owners),
    health: text(value.health, 40) || null,
    overdue: value.overdue === true,
    updatedAt: text(value.updatedAt, 80) || null,
  };
}

function safeProjectNumberItem(value) {
  if (!value || typeof value !== 'object' || !value.number) return null;
  return {
    id: text(value.id, 200) || null,
    number: text(value.number, 80),
    name: text(value.name, 300) || null,
    businessType: text(value.businessType, 120) || null,
    source: text(value.source, 80) || null,
  };
}

function payloadOf(result) {
  if (!result || result.ok === false) return null;
  if (result.result && typeof result.result === 'object') {
    return result.result.result && typeof result.result.result === 'object'
      ? result.result.result
      : result.result;
  }
  return result;
}

function classifyCapabilityFailure(result, objectType) {
  const code = String(result?.code || result?.result?.code || '').toUpperCase();
  if (/FORBIDDEN|UNAUTHORIZED|NOT_ALLOWED/.test(code)) return forbidden();
  if (/AMBIGUOUS/.test(code)) {
    return envelope('ambiguous', {
      ok: false,
      code: 'TOOL_AMBIGUOUS',
      objectType,
      message: '匹配到多个有权查看的项目，请补充项目编号或更具体的项目名称。',
    });
  }
  if (/NOT_FOUND|NO_MATCH/.test(code)) {
    return noMatch(objectType, '没有找到当前员工有权查看的匹配记录。');
  }
  return failed(
    'TOOL_EXECUTION_FAILED',
    '项目数据暂时读取失败，请稍后重试。',
  );
}

function findConfirmationByTask(taskId) {
  return ensureAgentSchema().prepare(
    'SELECT * FROM agent_confirmations WHERE task_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1',
  ).get(String(taskId)) || null;
}

function confirmationPayload(row) {
  try {
    return JSON.parse(String(row?.payload_json || '{}'));
  } catch {
    return {};
  }
}

function confirmationPresentation(row) {
  try {
    return JSON.parse(String(row?.presentation_json || '{}'));
  } catch {
    return {};
  }
}

function activeProjectNumberTaskId(runId) {
  return PROJECT_NUMBER_TASK_PREFIX + String(runId || '').trim().slice(0, 160);
}

function expireOldConfirmations({ actorUserId, scopeKey, now = new Date().toISOString() }) {
  const db = ensureAgentSchema();
  db.prepare(
    `UPDATE agent_confirmations
        SET status='EXPIRED'
      WHERE task_id LIKE ?
        AND actor_user_id=?
        AND scope_key=?
        AND status IN ('PREPARED','PRESENTED')
        AND expires_at<=?`,
  ).run(
    `${PROJECT_NUMBER_TASK_PREFIX}%`,
    String(actorUserId),
    String(scopeKey),
    now,
  );
}

function pendingProjectNumberRows({ actorUserId, scopeKey }) {
  expireOldConfirmations({ actorUserId, scopeKey });
  return ensureAgentSchema().prepare(
    `SELECT *
       FROM agent_confirmations
      WHERE task_id LIKE ?
        AND capability_id='CAP-118'
        AND actor_user_id=?
        AND scope_key=?
        AND status='PRESENTED'
      ORDER BY created_at DESC`,
  ).all(
    `${PROJECT_NUMBER_TASK_PREFIX}%`,
    String(actorUserId),
    String(scopeKey),
  );
}

function safePendingConfirmation(row) {
  const payload = confirmationPayload(row);
  return {
    name: text(payload.name, 200) || null,
    businessType: text(payload.businessType, 120) || null,
    expiresAt: text(row?.expires_at, 80) || null,
  };
}

function normalizeProjectNumberType(value) {
  const normalized = String(value || '')
    .normalize('NFKC')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
  const withoutDisplayCode = normalized
    .replace(/[（(](IV|AI|SP|AGV)[）)]$/, '');
  return PROJECT_NUMBER_TYPES.find((type) => (
    [type.code, type.name, ...(type.aliases || [])]
      .some((candidate) => String(candidate || '')
        .normalize('NFKC')
        .trim()
        .toUpperCase()
        .replace(/\s+/g, '') === withoutDisplayCode)
  )) || null;
}

/**
 * Safe context for the DSH prompt. The confirmation ID stays server-side.
 */
export function pendingProjectNumberForContext({
  actorUserId,
  scopeKey,
} = {}) {
  if (!isPrivateScope(scopeKey)) return null;
  const rows = pendingProjectNumberRows({ actorUserId, scopeKey });
  if (!rows.length) return null;
  return {
    count: rows.length,
    ambiguous: rows.length > 1,
    preview: safePendingConfirmation(rows[0]),
  };
}

/**
 * Card metadata for a DSH run that prepared a project-number confirmation.
 */
export function projectNumberConfirmationForRun(runId) {
  const taskId = activeProjectNumberTaskId(runId);
  const row = findConfirmationByTask(taskId);
  if (!row || row.capability_id !== 'CAP-118' || row.status !== 'PRESENTED') return null;
  if (Date.parse(String(row.expires_at || '')) <= Date.now()) return null;
  const payload = confirmationPayload(row);
  const presentation = confirmationPresentation(row);
  return {
    confirmationId: String(row.id),
    actorUserId: String(row.actor_user_id),
    scopeKey: String(row.scope_key),
    title: text(presentation.title, 160) || '待确认 · 项目编号',
    summary: text(presentation.summary, 600)
      || `请核对项目名称和类型。确认后登记项目编号，未确认不会占用序号。`,
    fields: Array.isArray(presentation.fields)
      ? presentation.fields.slice(0, 12).map((field) => ({
        label: text(field?.label, 80),
        value: text(field?.value, 400),
      })).filter((field) => field.label && field.value)
      : [
        { label: '项目名称', value: text(payload.name, 200) },
        { label: '项目类型', value: text(payload.businessType, 120) },
      ],
  };
}

async function readCapability({
  capabilityExecutor,
  capabilityId,
  actor,
  arguments: args,
  signal,
  objectType,
}) {
  let result;
  try {
    result = await capabilityExecutor(capabilityId, actor, args, { signal });
  } catch {
    return failed('TOOL_RESULT_UNKNOWN', '项目数据读取结果未知，请稍后核对。');
  }
  if (signal?.aborted) return cancelled();
  if (!result || result.ok === false) {
    return classifyCapabilityFailure(result, objectType);
  }
  const payload = payloadOf(result);
  if (!payload || typeof payload !== 'object') {
    return failed('TOOL_RESULT_INVALID', '项目工具返回格式异常，未把结果当作空列表。');
  }
  return payload;
}

async function listProjects({
  capabilityExecutor,
  actor,
  arguments: args,
  signal,
}) {
  const payload = await readCapability({
    capabilityExecutor,
    capabilityId: 'CAP-003',
    actor,
    arguments: args,
    signal,
    objectType: 'project',
  });
  if (payload.status) return payload;
  const items = Array.isArray(payload.items)
    ? payload.items.map(safeProject).filter(Boolean)
    : [];
  if (!items.length) return noMatch('project', '没有找到当前员工有权查看的匹配项目。');
  return envelope('ok', {
    ok: true,
    objectType: 'project',
    source: 'projects',
    total: Number.isFinite(Number(payload.total)) ? Number(payload.total) : items.length,
    returned: items.length,
    healthCounts: payload.healthCounts && typeof payload.healthCounts === 'object'
      ? {
        normal: Number(payload.healthCounts.normal) || 0,
        watch: Number(payload.healthCounts.watch) || 0,
        block: Number(payload.healthCounts.block) || 0,
      }
      : null,
    items,
  });
}

async function getProject({
  capabilityExecutor,
  actor,
  arguments: args,
  signal,
}) {
  const payload = await readCapability({
    capabilityExecutor,
    capabilityId: 'CAP-004',
    actor,
    arguments: args,
    signal,
    objectType: 'project',
  });
  if (payload.status) return payload;
  const project = safeProject(payload.project);
  if (!project?.id) {
    return failed('TOOL_RESULT_INVALID', '项目详情返回格式异常，未展示部分记录。');
  }
  return envelope('ok', {
    ok: true,
    objectType: 'project',
    source: 'projects',
    project,
    proposal: payload.proposal && typeof payload.proposal === 'object'
      ? {
        version: text(payload.proposal.version, 80) || null,
        status: text(payload.proposal.status, 80) || null,
        submitter: text(payload.proposal.submitter, 200) || null,
        submittedAt: text(payload.proposal.submittedAt, 80) || null,
      }
      : null,
    reports: Array.isArray(payload.reports)
      ? payload.reports.slice(0, 5).map((report) => ({
        date: text(report?.date, 40) || null,
        userName: text(report?.userName, 200) || null,
        done: Array.isArray(report?.done) ? report.done.slice(0, 20).map((item) => text(item, 500)).filter(Boolean) : [],
        blockers: Array.isArray(report?.blockers) ? report.blockers.slice(0, 20).map((item) => text(item, 500)).filter(Boolean) : [],
        plan: Array.isArray(report?.plan) ? report.plan.slice(0, 20).map((item) => text(item, 500)).filter(Boolean) : [],
      }))
      : [],
    warnings: Array.isArray(payload.warnings)
      ? payload.warnings.slice(0, 10).map((warning) => text(warning, 500)).filter(Boolean)
      : [],
  });
}

async function listProjectNumbers({
  capabilityExecutor,
  actor,
  arguments: args,
  signal,
}) {
  const payload = await readCapability({
    capabilityExecutor,
    capabilityId: 'CAP-117',
    actor,
    arguments: args,
    signal,
    objectType: 'project_number',
  });
  if (payload.status) return payload;
  const items = Array.isArray(payload.items)
    ? payload.items.map(safeProjectNumberItem).filter(Boolean)
    : [];
  return envelope(items.length ? 'ok' : 'no_match', {
    ok: items.length > 0,
    ...(items.length ? {} : { code: 'TOOL_NO_MATCH' }),
    objectType: 'project_number',
    source: 'projects',
    types: Array.isArray(payload.types)
      ? payload.types.slice(0, 20).map((type) => ({
        code: text(type?.code, 20),
        name: text(type?.name, 80),
      })).filter((type) => type.code && type.name)
      : [],
    canGenerate: payload.canGenerate === true,
    items,
  });
}

function previewProjectNumber({
  actor,
  scopeKey,
  runId,
  arguments: args,
} = {}) {
  const actorUserId = text(actor?.userid, 200);
  const taskId = activeProjectNumberTaskId(runId);
  const name = text(args?.name, 200);
  const businessType = text(args?.businessType, 120);
  if (!actorUserId || !runId) {
    return failed('TOOL_PRINCIPAL_MISSING', '缺少可信员工或运行标识。');
  }
  if (!name || !businessType) {
    return failed('MISSING_PROJECT_FIELDS', '请提供完整项目名称和项目类型。');
  }
  if (!canDoAction(actor, 'project.create')) {
    return forbidden('当前岗位无权生成项目编号。');
  }
  const normalizedType = normalizeProjectNumberType(businessType);
  if (!normalizedType) {
    return failed(
      'INVALID_BUSINESS_TYPE',
      '项目类型只能选择工业视觉 IV、AI智慧视觉 AI、智慧园区 SP 或 AGV集成。',
    );
  }

  const payload = {
    name,
    businessType: normalizedType.code,
    requestId: `dsh-project-number:${runId}`,
  };
  expireOldConfirmations({ actorUserId, scopeKey });
  let existing = findConfirmationByTask(taskId);
  if (existing) {
    const existingPayload = confirmationPayload(existing);
    if (
      existingPayload.name !== payload.name
      || existingPayload.businessType !== payload.businessType
    ) {
      return failed('REQUEST_CONFLICT', '同一次运行不能生成不同内容的项目编号确认。');
    }
    if (existing.status === 'SUCCEEDED') {
      const execution = ensureAgentSchema().prepare(
        'SELECT result_json FROM agent_executions WHERE confirmation_id=? LIMIT 1',
      ).get(String(existing.id));
      let result = null;
      try {
        result = execution?.result_json ? JSON.parse(execution.result_json) : null;
      } catch {
        result = null;
      }
      const completed = payloadOf(result);
      return envelope('ok', {
        ok: true,
        status: 'SUCCEEDED',
        replayed: true,
        number: text(completed?.number, 80) || null,
        name: text(completed?.name, 200) || payload.name,
        businessType: text(completed?.businessType, 120) || payload.businessType,
      });
    }
    if (existing.status === 'PRESENTED') {
      return envelope('confirmation_required', {
        ok: true,
        replayed: true,
        preview: safePendingConfirmation(existing),
      });
    }
    if (existing.status === 'PREPARED') {
      const presented = presentConfirmation(existing.id, {
        actorUserId,
        scopeKey,
      });
      if (presented?.ok) {
        return envelope('confirmation_required', {
          ok: true,
          replayed: true,
          preview: safePendingConfirmation(existing),
        });
      }
    }
    if (existing.status === 'EXECUTING') {
      return envelope('processing', {
        ok: false,
        code: 'IN_PROGRESS',
        message: '该项目的编号正在登记，请稍后查询结果。',
      });
    }
    if (existing.status === 'UNKNOWN') {
      return envelope('unknown', {
        ok: false,
        code: 'RESULT_UNKNOWN',
        message: '该项目编号的登记结果待核对，请勿直接重复提交。',
      });
    }
  }

  const db = ensureAgentSchema();
  db.prepare(
    `UPDATE agent_confirmations
        SET status='SUPERSEDED'
      WHERE task_id LIKE ?
        AND actor_user_id=?
        AND scope_key=?
        AND id<>?
        AND status IN ('PREPARED','PRESENTED')`,
  ).run(
    `${PROJECT_NUMBER_TASK_PREFIX}%`,
    actorUserId,
    String(scopeKey),
    String(existing?.id || ''),
  );

  existing = findConfirmationByTask(taskId);
  const prepared = prepareConfirmation({
    scopeKey,
    actorUserId,
    taskId,
    taskRevision: 1,
    capabilityId: 'CAP-118',
    payload,
    presentation: {
      title: '待确认 · 项目编号',
      summary: '确认后生成正式项目编号。预检不占号，重复提交只会返回同一编号。',
      fields: [
        { label: '项目名称', value: name },
        { label: '项目类型', value: `${normalizedType.name}（${normalizedType.code}）` },
        { label: '编号规则', value: '类型-两位年份-三位序号，例如 AI-26-001' },
      ],
    },
  });
  if (!prepared?.ok) {
    return failed(
      prepared?.message || 'PROJECT_NUMBER_CONFIRMATION_FAILED',
      '项目编号确认单创建失败，请稍后重试。',
    );
  }
  const presented = presentConfirmation(prepared.confirmationId, {
    actorUserId,
    scopeKey,
  });
  if (!presented?.ok) {
    return failed(
      presented?.code || 'PROJECT_NUMBER_CONFIRMATION_FAILED',
      '项目编号确认单展示失败，请重新发起。',
    );
  }
  return envelope('confirmation_required', {
    ok: true,
    preview: { name, businessType: normalizedType.code },
  });
}

function pendingConfirmation({
  actorUserId,
  scopeKey,
}) {
  return pendingProjectNumberRows({ actorUserId, scopeKey });
}

async function confirmProjectNumber({
  actor,
  scopeKey,
  runId,
} = {}) {
  const taskConfirmation = findConfirmationByTask(activeProjectNumberTaskId(runId));
  if (
    taskConfirmation
    && String(taskConfirmation.actor_user_id) === String(actor?.userid || '')
    && String(taskConfirmation.scope_key) === String(scopeKey || '')
    && ['SUCCEEDED', 'EXECUTING', 'UNKNOWN'].includes(taskConfirmation.status)
  ) {
    const result = await confirmExecution({
      confirmationId: taskConfirmation.id,
      actor,
      scopeKey,
      requestKey: `${runId}:project.number.confirm`,
    });
    if (result?.ok) {
      const payload = payloadOf(result);
      return envelope('ok', {
        ok: true,
        objectType: 'project_number',
        id: text(payload?.id, 200) || null,
        number: text(payload?.number, 80) || null,
        name: text(payload?.name, 200) || null,
        businessType: text(payload?.businessType, 120) || null,
        source: text(payload?.source, 80) || null,
        reused: payload?.reused === true,
        replayed: true,
      });
    }
    return envelope(
      result?.code === 'UNKNOWN'
        ? 'unknown'
        : result?.code === 'IN_PROGRESS'
          ? 'processing'
          : 'failed',
      {
        ok: false,
        code: result?.code || 'PROJECT_NUMBER_CONFIRM_FAILED',
        message: result?.code === 'UNKNOWN'
          ? '项目编号执行结果待核对，可能已经登记，请勿直接重复提交。'
          : result?.code === 'IN_PROGRESS'
            ? '项目编号正在登记，请稍后查询结果。'
            : (result?.message || '项目编号登记未完成。'),
      },
    );
  }
  const rows = pendingConfirmation({
    actorUserId: String(actor?.userid || ''),
    scopeKey,
  });
  if (!rows.length) {
    return noMatch('project_number', '没有待确认的项目编号。');
  }
  if (rows.length > 1) {
    return envelope('ambiguous', {
      ok: false,
      code: 'TOOL_AMBIGUOUS',
      message: '当前有多个待确认项目编号，请打开对应确认卡操作。',
    });
  }
  const [row] = rows;
  const result = await confirmExecution({
    confirmationId: row.id,
    actor,
    scopeKey,
    requestKey: `${runId}:project.number.confirm`,
  });
  if (!result?.ok) {
    const code = String(result?.code || 'PROJECT_NUMBER_CONFIRM_FAILED');
    const status = ['UNKNOWN', 'IN_PROGRESS'].includes(code)
      ? (code === 'UNKNOWN' ? 'unknown' : 'processing')
      : 'failed';
    return envelope(status, {
      ok: false,
      code,
      message: status === 'unknown'
        ? '项目编号执行结果待核对，可能已经登记，请勿直接重复提交。'
        : code === 'IN_PROGRESS'
          ? '项目编号正在登记，请稍后查询结果。'
          : (result?.message || '项目编号登记未完成。'),
    });
  }
  const payload = payloadOf(result);
  const number = text(payload?.number, 80);
  return envelope('ok', {
    ok: true,
    objectType: 'project_number',
    id: text(payload?.id, 200) || null,
    number: number || null,
    name: text(payload?.name, 200) || null,
    businessType: text(payload?.businessType, 120) || null,
    source: text(payload?.source, 80) || null,
    reused: payload?.reused === true,
    replayed: payload?.replayed === true || result?.replayed === true,
  });
}

function cancelProjectNumber({ actor, scopeKey } = {}) {
  const rows = pendingConfirmation({
    actorUserId: String(actor?.userid || ''),
    scopeKey,
  });
  if (!rows.length) {
    return noMatch('project_number', '没有待取消的项目编号。');
  }
  if (rows.length > 1) {
    return envelope('ambiguous', {
      ok: false,
      code: 'TOOL_AMBIGUOUS',
      message: '当前有多个待确认项目编号，请打开对应确认卡操作。',
    });
  }
  const [row] = rows;
  const result = cancelConfirmation({
    confirmationId: row.id,
    actor,
    scopeKey,
  });
  if (!result?.ok) {
    return failed(
      result?.code || 'PROJECT_NUMBER_CANCEL_FAILED',
      result?.code === 'ALREADY_SUCCEEDED'
        ? '该编号已经登记，不能取消。'
        : '项目编号确认单未取消。',
    );
  }
  return envelope('ok', {
    ok: true,
    objectType: 'project_number',
    confirmationStatus: 'CANCELLED',
    replayed: result.replayed === true,
  });
}

/**
 * Execute one narrow project tool. The model supplies only user data.
 */
export async function executeDshProjectTool({
  name,
  actor,
  scopeKey,
  runId,
  arguments: args = {},
  confirmationIntent = 'none',
  capabilityExecutor,
  signal,
} = {}) {
  const scopeError = requirePrivateScope(scopeKey);
  if (scopeError) return scopeError;
  if (signal?.aborted) return cancelled();

  if (name === 'projects.list') {
    return listProjects({ capabilityExecutor, actor, arguments: args, signal });
  }
  if (name === 'projects.get') {
    return getProject({ capabilityExecutor, actor, arguments: args, signal });
  }
  if (name === 'project.number.list') {
    return listProjectNumbers({ capabilityExecutor, actor, arguments: args, signal });
  }
  if (name === 'project.number.preview') {
    return previewProjectNumber({ actor, scopeKey, runId, arguments: args });
  }
  if (name === 'project.number.confirm') {
    if (String(confirmationIntent || '').toLowerCase() !== 'confirm') {
      return forbidden('只有用户本轮明确确认后才能登记项目编号。');
    }
    return confirmProjectNumber({ actor, scopeKey, runId });
  }
  if (name === 'project.number.cancel') {
    if (String(confirmationIntent || '').toLowerCase() !== 'cancel') {
      return forbidden('只有用户本轮明确取消后才能取消项目编号。');
    }
    return cancelProjectNumber({ actor, scopeKey });
  }
  return forbidden('未开放的项目工具。');
}
