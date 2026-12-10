/**
 * S4a 服务层 HTTP 路由挂载（商机接入 / 合同 / 实施门禁 / 执行器白名单）。
 *
 * 只做「参数整形 + 调用服务层 + 失败码→HTTP 状态」三件事：
 *   · 身份一律用会话 user（不信任 body 的 actor/role）
 *   · 服务层返回 {ok:false,code,...} → 按 failToHttp 映射为 4xx/5xx（绝不 200）
 *   · 金额/附件等敏感字段按 canReadField / canDoAction 裁剪
 *
 * 由 api/server.js 在「已认证」分支内调用：
 *   const handled = await handleServiceRoutes(ctx);
 *   if (handled) return; // ctx.res 已写出
 *
 * ctx = { req, url, p, user, body, send }
 */
import * as AUTHZ from '../src/core/authz.js';
import * as INTAKE from '../src/core/collab/opportunityIntake.js';
import * as PROFILE from '../src/core/collab/opportunityProfile.js';
import * as FL from '../src/core/collab/financeLedger.js';
import * as GATE from '../src/core/collab/implementationGate.js';
import * as CONTRACT_PARTIES from '../src/core/collab/contractParties.js';
import * as EXEC from '../src/core/collab/projectExecution.js';
import * as CD from '../src/core/collab/changeDraft.js';
import * as OPC from '../src/core/collab/opportunityConvert.js';
import * as FD from '../src/core/collab/fieldDictionary.js';
import * as FP from '../src/core/collab/fieldPolicy.js';
import * as OPP_PROPOSAL from '../src/core/collab/opportunityProposal.js';
import * as SH from '../src/core/collab/stageHandoff.js';
import * as STAGE_ACTION from '../src/core/collab/stageAction.js';
import * as SALES_ANALYTICS from '../src/core/collab/salesAnalytics.js';
import * as WORKSPACE_LIST from '../src/core/collab/listWorkspace.js';
import * as QUOTATIONS from '../src/core/collab/quotations.js';
import * as FOLLOW_PLANS from '../src/core/collab/followPlans.js';
import * as NOTIFICATIONS from '../src/core/collab/notificationCenter.js';
import * as LEADS from '../src/core/collab/leadIntake.js';
import * as CUSTOMER_WORKSPACE from '../src/core/collab/customerWorkspace.js';
import * as WORKBENCH_OVERVIEW from '../src/core/collab/workbenchOverview.js';
import * as PROJECT_BOARD from '../src/core/collab/projectBoard.js';
import * as IMPORT_EXPORT from '../src/core/collab/importExportWorkspace.js';
import * as BUSINESS_TYPES from '../src/core/collab/businessTypes.js';
import * as IDENTITY from '../src/core/identity/service.js';
import * as GLOBAL_SEARCH from '../src/core/collab/globalSearch.js';
import * as ACTIONS from '../src/core/collab/actions.js';
import { getProjectMembers } from '../src/core/collab/projectMembers.js';
import {
  canSeeOpportunityStrict,
  isGlobalVisibilityUser,
  objectAdminUserForOpportunity,
} from '../src/core/collab/visibility.js';
import { listArtifactsByOwner } from '../src/core/collab/fileImportStore.js';
import { authorizeArtifactRead } from '../src/core/collab/artifactAccess.js';
import { verifyArtifactDownloadToken } from '../src/core/collab/artifactDownloadToken.js';
import {
  listOpportunitiesPageRaw,
  listOpportunitiesRaw,
  getOpportunityById,
  getProjectById,
} from '../src/core/repo.js';
import { getProfile } from '../src/core/collab/opportunityProfile.js';
import * as CRM from '../src/core/crm/interactions.js';
import { hasTestDataMarker, isTestOpportunityRecord } from '../src/core/collab/testData.js';

// ============================================================
// 商机扁平维护 · 字段/提案路由（T4）
// ============================================================
/**
 * 取某商机当前阶段（Twenty 优先，退化到本地档案）。
 * @returns {Promise<{opportunity:object|null, stage:string|null, raw:object|null}>}
 */
async function loadOpportunityContext(id) {
  // 1) 本地档案（编号/人员/ext 合并）
  const profile = PROFILE.getProfile(id);
  // 2) Twenty 当前值：按 ID 精确读取（不扫描 limit500）；上游故障与不存在分开
  let raw = null;
  let upstreamError = null;
  let invalidInput = false;
  try {
    raw = await getOpportunityById(id);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    // 非法 UUID / 校验错误 → 视为输入非法（→404 不存在），非上游故障
    if (/Invalid UUID|invalid.*uuid|not a valid uuid|syntax error/i.test(msg)) invalidInput = true;
    else upstreamError = msg;
    raw = null;
  }
  const stage = raw?.stage || profile?.stage || null;
  // 组装 fieldPolicy 需要的对象范围上下文（成员）
  const members = profile ? PROFILE.listMembers(profile.local_id || id) : [];
  const collabIds = members.filter((m) => m.role === 'collaborator').map((m) => m.userid);
  const opportunity = {
    id,
    stage,
    maintenanceOwnerUserid: profile?.maintenance_owner_userid || null,
    decisionOwnerUserid: profile?.decision_owner_userid || null,
    collaboratorUserids: collabIds,
  };
  return { opportunity, stage, raw, profile, members, upstreamError, invalidInput };
}

/**
 * 聚合字段当前值 values（Twenty + profile + ext）。
 * 关键来源：
 *   · name/stage/closeDate/amount → Twenty 原始节点
 *   · number/category_code/maintenance/decision/next_followup → opportunity_profiles
 *   · crm_opp_meta_ext 扩展字段 → getProfile 已在行上合并（entityId/dealType/...）
 * 金额/预算等敏感值按 canRead 权限裁剪（无权限 → 不返回值，置 amountHidden）。
 */
function collectValues(user, fieldDefs, ctx) {
  const { raw, profile, opportunity } = ctx;
  const effectiveUser = objectAdminUserForOpportunity(user, raw || opportunity);
  const values = {};
  let amountHidden = false;
  const amountAllowed = AUTHZ.canReadField(effectiveUser, 'opportunity.amount');
  const amountFenOf = () => {
    const micros = raw?.amount?.amountMicros;
    if (micros == null) return null;
    const amount = Math.round(Number(micros) / 10000);
    return Number.isFinite(amount) ? amount : null;
  };
  for (const f of fieldDefs) {
    const key = f.key;
    // 逐字段读权限（对象范围 + 角色）；无权字段即便有值也不回
    const canR = FP.canRead(effectiveUser, key, { opportunity });
    if (!canR.ok) {
      // 金额类额外标记隐藏（不污染 values）
      if (f.type === 'amount' || key === 'amount') { amountHidden = true; }
      continue;
    }
    let v;
    switch (key) {
      case 'opportunityNumber': v = profile?.project_number || profile?.number || null; break;
      case 'name': v = raw?.name ?? null; break;
      case 'customerId': v = raw?.company?.id ?? null; break;
      case 'categoryCode': v = profile?.category_code ?? null; break;
      case 'maintenanceOwnerUserid': v = profile?.maintenance_owner_userid ?? null; break;
      case 'decisionOwnerUserid': v = profile?.decision_owner_userid ?? null; break;
      case 'collaboratorUserids': v = (opportunity.collaboratorUserids || []); break;
      case 'stage': v = ctx.stage ?? null; break;
      case 'closeDate': v = raw?.closeDate ? String(raw.closeDate).slice(0, 10) : null; break;
      case 'nextFollowupAt': v = profile?.next_followup_at ?? null; break;
      case 'amount': {
        if (!amountAllowed) { amountHidden = true; v = null; break; }
        // Legacy field API contract stores amount in fen. The write adapter
        // converts this value to yuan before calling Twenty.
        v = amountFenOf();
        break;
      }
      case 'sourceCode':
        v = profile?.sourceCode ?? profile?.source ?? null;
        break;
      case 'requirementSummary':
        v = profile?.requirementSummary ?? profile?.requirement ?? null;
        break;
      case 'contactIds': {
        const contacts = profile?.contactIds ?? profile?.contact ?? [];
        v = Array.isArray(contacts) ? contacts : (contacts ? [contacts] : []);
        break;
      }
      default:
        // ext / profile 合并字段：getProfile 已把 ext 摊平到行上
        v = profile && Object.prototype.hasOwnProperty.call(profile, key) ? profile[key] : null;
        break;
    }
    values[key] = v == null ? null : v;
  }
  return { values, amountHidden };
}

/** 角色级可读（目录视图无对象范围时用；空 readRoles=所有岗位可读，管理员恒可读） */
function roleReadable(user, f) {
  if (user && (user.roleCode === 'admin' || Number(user.level || 0) >= 100)) return true;
  const roles = Array.isArray(f.readRoles) ? f.readRoles : [];
  if (roles.length === 0) return true;
  return roles.includes(user?.roleCode);
}

/** 角色级可写（目录视图无对象范围时用；派生只读/空 writeRoles=不可写，管理员恒可写） */
function roleWritable(user, f) {
  if (f.readonly === true) return false;
  const roles = Array.isArray(f.writeRoles) ? f.writeRoles : [];
  if (roles.length === 0) return false;
  if (user && (user.roleCode === 'admin' || Number(user.level || 0) >= 100)) return true;
  return roles.includes(user?.roleCode);
}

/** 字段目录 → 对外字段定义（带 options/requiredAtStage/readable/writable） */
function fieldView(user, f, opportunity) {
  // opportunity 传 null 即目录视图（无对象范围）→ 用角色级判定；
  // 传 opportunity 时用 fieldPolicy.canRead/canWrite（对象范围 + 角色）。
  const effectiveUser = opportunity ? objectAdminUserForOpportunity(user, opportunity) : user;
  const canR = opportunity ? FP.canRead(effectiveUser, f.key, { opportunity }) : { ok: roleReadable(user, f) };
  const controlAction = f.key === 'stage'
    ? 'opportunity.change_stage'
    : (f.key === 'customerId' || f.key === 'contactIds' ? 'opportunity.change_relation' : null);
  const canW = controlAction
    ? { ok: false }
    : (opportunity ? FP.canWrite(effectiveUser, f.key, { opportunity }) : { ok: roleWritable(user, f) });
  const out = {
    key: f.key,
    label: f.label,
    type: f.type,
    optionSource: f.optionSource || null,
    requiredAtStage: f.requiredAtStage || {},
    readable: canR.ok === true,
    writable: canW.ok === true,
  };
  if (controlAction) out.controlAction = controlAction;
  if (f.optionSource) {
    const opts = f.optionSource === 'user'
      ? AUTHZ.listVerifiedUsers()
        .filter((item) => item?.userid && item?.name)
        .map((item) => ({
          code: item.userid,
          label: item.name,
          role: item.role || null,
          dept: item.dept || null,
        }))
      : FD.getOptions(f.optionSource);
    if (opts) out.options = opts;
  }
  return out;
}


// ============================================================
// 失败码 → HTTP 状态（任务书指定映射；未列出的 BAD_* → 400）
// ============================================================
export function failToHttp(code) {
  const c = String(code || '');
  if (!c) return 400;
  // 403
  if ([
    'FORBIDDEN',
    'UNAUTHORIZED',
    'CONFIRMER_FORBIDDEN',
    'PREFLIGHT_ACTOR_MISMATCH',
    'ATTACHMENT_FORBIDDEN',
    'FORBIDDEN_DEPARTMENT',
  ].includes(c)) return 403;
  // 400（无变更/无可执行项等属请求问题，非资源不存在）
  if ([
    'NO_EXECUTABLE_CHANGE', 'NO_CHANGES', 'NO_ITEMS', 'WRONG_TARGET',
    'OWNER_UNVERIFIED', 'DEPARTMENT_REQUIRED',
  ].includes(c)) return 400;
  if (c === 'FILE_TOO_LARGE') return 413;
  if (c === 'IMPORT_EXPIRED') return 410;
  if (c === 'IMPORT_ADAPTER_REQUIRED') return 501;
  if (c === 'EVENT_WRITE_FAILED') return 500;
  if (c === 'EXPORT_ARTIFACT_FAILED') return 500;
  if (/^UPSTREAM_/.test(c)) return 502;
  // 404
  if (/^NO_/.test(c) || ['NOT_FOUND', 'ATTACHMENT_NOT_FOUND'].includes(c)) return 404;
  // 409（并发/状态冲突/实施前置）
  if (/^STALE_/.test(c)) return 409;
  if ([
    'CONTRACT_REQUIRED', 'CONTRACT_NOT_VERIFIED', 'CONTRACT_SCOPE_MISMATCH',
    'CONTRACT_OPPORTUNITY_SCOPE_MISMATCH', 'CONTRACT_NOT_EFFECTIVE',
    'CONTRACT_VOIDED', 'OWNER_REQUIRED', 'ALREADY_STARTED', 'ALREADY_VERIFIED', 'PROJECT_NOT_OPEN',
    'EXPIRED', 'BAD_STATE', 'IN_PROGRESS', 'PREFLIGHT_EXPIRED', 'BATCH_IN_PROGRESS',
    'REQUEST_ID_CONFLICT', 'CONFLICT', 'NOT_LOST', 'ALREADY_DECIDED', 'INVALID_STATUS',
    'REQUEST_FAILED',
    'IMPORT_IN_PROGRESS', 'OPERATION_IN_PROGRESS', 'OBJECT_ALREADY_BOUND',
    'REQUEST_STATE_INVALID',
  ].includes(c)) return 409;
  // 502 / 202
  if (c === 'REMOTE_FAILED') return 502;
  if (
    c === 'REMOTE_UNKNOWN'
    || c === 'REMOTE_DIVERGED'
    || c === 'OPERATION_UNKNOWN'
  ) return 202;
  // 其它（BAD_* / EVIDENCE_REQUIRED / CATEGORY_REQUIRED / …）→ 400
  return 400;
}

/** 统一回包：成功 200；失败按 failToHttp。 */
function reply(send, r, { okCode = 200 } = {}) {
  if (r && r.ok) return send(okCode, r);
  return send(failToHttp(r && r.code), r || { ok: false, code: 'UNKNOWN' });
}

export function buildExecutionResponse({
  id = null,
  status,
  results = [],
  ok = null,
  code = null,
  ...extra
} = {}) {
  const normalizedStatus = String(status || 'FAILED');
  const terminalFailure = ['FAILED', 'PARTIAL', 'UNKNOWN'].includes(normalizedStatus);
  const succeeded = !terminalFailure
    && (ok === true || (ok == null && normalizedStatus === 'SUCCEEDED'));
  const responseCode = succeeded
    ? null
    : String(code || normalizedStatus || 'EXECUTION_FAILED');
  return {
    httpStatus: normalizedStatus === 'UNKNOWN' ? 202 : 200,
    body: {
      ok: succeeded,
      ...(responseCode ? { code: responseCode } : {}),
      id,
      status: normalizedStatus,
      partial: normalizedStatus === 'PARTIAL',
      results: Array.isArray(results) ? results : [],
      ...extra,
    },
    failed: !succeeded,
    terminalFailure,
  };
}

export function sendExecutionResponse(send, outcome) {
  const response = buildExecutionResponse(outcome);
  return send(response.httpStatus, response.body);
}

function requestIdFrom(req, body = {}) {
  const header = req?.headers?.['idempotency-key']
    || req?.headers?.['x-request-id']
    || req?.headers?.['x-idempotency-key'];
  return String(body?.requestId || body?.operationKey || header || '').trim();
}

export async function createCrmCompanyResponse({
  user,
  body = {},
  req = {},
  createCompany = CRM.createCompany,
} = {}) {
  const operationKey = requestIdFrom(req, body);
  if (!operationKey) {
    return {
      httpStatus: 400,
      body: {
        ok: false,
        code: 'REQUEST_ID_REQUIRED',
        message: '新增客户必须提供 requestId 或 Idempotency-Key',
      },
    };
  }
  if (operationKey.length > 160) {
    return {
      httpStatus: 400,
      body: {
        ok: false,
        code: 'INVALID_REQUEST_ID',
        message: 'requestId 不能超过 160 个字符',
      },
    };
  }
  try {
    const result = await createCompany(user, body.name, {
      relationTag: body.relationTag,
      operationKey,
      ownerUserid: body.ownerUserid || undefined,
    });
    return { httpStatus: 200, body: result };
  } catch (error) {
    if (error?.code === 'FORBIDDEN') {
      const { createApprovalRequest } = await import('../src/core/collab/createApproval.js');
      const approval = createApprovalRequest(user, {
        kind: 'customer',
        payload: { name: body.name, relationTag: body.relationTag || '', ownerUserid: body.ownerUserid || '' },
        approverUserid: body.approverUserid || body.approver || '',
        channelType: 'web',
        requestId: `approval:${operationKey}`,
      });
      return { httpStatus: approval.ok === false ? 403 : 200, body: approval };
    }
    const httpStatus = error?.code === 'MISSING_REQUIRED'
      ? 400
      : (error?.code === 'FORBIDDEN'
        ? 403
        : (error?.code === 'OPERATION_KEY_CONFLICT' ? 409 : 502));
    return {
      httpStatus,
      body: {
        ok: false,
        code: error?.code || 'DEPENDENCY_UNAVAILABLE',
        message: error?.message,
      },
    };
  }
}

function requireRequestId(req, body = {}) {
  const requestId = requestIdFrom(req, body);
  if (!requestId) {
    return {
      ok: false,
      code: 'REQUEST_ID_REQUIRED',
      message: '写操作必须提供 requestId 或 Idempotency-Key',
    };
  }
  if (requestId.length > 160) {
    return { ok: false, code: 'INVALID_REQUEST_ID', message: 'requestId 不能超过 160 个字符' };
  }
  return { ok: true, requestId };
}

function requireExpectedRevision(body = {}) {
  if (body.expectedRevision == null || body.expectedRevision === '') {
    return {
      ok: false,
      code: 'REVISION_REQUIRED',
      message: '写操作必须携带 expectedRevision',
    };
  }
  const revision = Number(body.expectedRevision);
  if (!Number.isInteger(revision) || revision < 0) {
    return { ok: false, code: 'BAD_REVISION', message: 'expectedRevision 必须是非负整数' };
  }
  return { ok: true, revision };
}

function requireContractAttachment(user, fileId, {
  projectId = null,
  contractId = null,
} = {}) {
  return FL.authorizeContractAttachment(user, fileId, { projectId, contractId });
}

// ============================================================
// 金额/附件裁剪
// ============================================================
/** 合同 → 对外视图（金额/附件按权限裁剪）。 */
function contractView(user, c) {
  if (!c) return null;
  const canAmount = AUTHZ.canReadField(user, 'project.quotation');
  const canView = AUTHZ.canDoAction(user, 'finance.view') || AUTHZ.canDoAction(user, 'finance.record');
  return {
    id: c.id,
    projectId: c.project_id || null,
    projectNumber: c.project_number || null,
    customer: c.customer || null,
    customerId: c.customer_id || null,
    opportunityId: c.opportunity_id || null,
    contractNo: c.contract_no || null,
    amountFen: canAmount ? Number(c.amount_fen || 0) : null,
    amountHidden: !canAmount,
    currency: c.currency || 'CNY',
    taxMode: c.tax_mode || null,
    terms: c.terms || null,
    verificationStatus: c.verification_status,
    status: c.status,
    entityId: c.entity_id || null,
    signedAt: c.signed_at || null,
    effectiveFrom: c.effective_from || null,
    effectiveTo: c.effective_to || null,
    noExpiry: Number(c.no_expiry || 0) === 1,
    revision: Number(c.revision || 0),
    // 附件/凭据仅财务/管理员可见
    attachmentId: canView ? (c.attachment_id || null) : null,
    evidenceHidden: !canView,
    verifiedBy: c.verified_by || null,
    verifiedAt: c.verified_at || null,
    createdBy: c.created_by || null,
    createdAt: c.created_at || null,
  };
}

async function requireValidContractParty(user, {
  customerId = null,
  accountId = null,
  companyId = null,
  entityId = null,
  project = null,
} = {}) {
  return CONTRACT_PARTIES.validateContractPartySelection(user, {
    customerId,
    accountId,
    companyId,
    entityId,
    projectCompanyId: project?.company?.id || project?.entityId || null,
  });
}

function projectWithLocalMembers(project, projectId) {
  if (!project) return null;
  let localMembers = [];
  try {
    localMembers = getProjectMembers(projectId);
  } catch {
    localMembers = [];
  }
  const localMemberUserids = Object.values(localMembers || {})
    .map((member) => member?.userid)
    .filter(Boolean);
  return {
    ...project,
    memberUserIds: [...new Set([
      ...(Array.isArray(project.memberUserIds) ? project.memberUserIds : []),
      ...localMemberUserids,
    ].map(String))],
  };
}

function projectLoadFailure(error) {
  const message = String(error?.message || '项目读取失败');
  return /Invalid UUID|invalid.*uuid|not a valid uuid|syntax error/i.test(message)
    ? { ok: false, code: 'NO_PROJECT', message: '项目ID无效或不存在' }
    : { ok: false, code: 'UPSTREAM_PROJECT_UNAVAILABLE', message };
}

function canReadContractsForProject(user, project) {
  return AUTHZ.canAccessProject(user, project, { stageRoles: true })
    || AUTHZ.canDoAction(user, 'finance.view')
    || AUTHZ.canDoAction(user, 'finance.record')
    || Number(user?.level || 0) >= 100;
}

function canAccessProjectObject(user, project) {
  if (
    Number(user?.level || 0) >= 100
    || String(user?.roleCode || user?.role || '') === 'admin'
  ) return true;
  const userid = String(user?.userid || '').trim();
  if (!userid) return false;
  return [
    project?.ownerUserId,
    ...(Array.isArray(project?.memberUserIds) ? project.memberUserIds : []),
  ].some((member) => String(member || '').trim() === userid);
}

function contractScopeIds({ project, party, customerId = null }) {
  return [...new Set([
    project?.company?.id,
    party?.customerId,
    party?.companyId,
    party?.accountId,
    party?.entityId,
    customerId,
  ].map((value) => String(value || '').trim()).filter(Boolean))];
}

function opportunityScopeIds(opportunity, profile) {
  return [...new Set([
    opportunity?.company?.id,
    profile?.customer_id,
    profile?.entity_id,
  ].map((value) => String(value || '').trim()).filter(Boolean))];
}

async function validateContractOpportunity(user, {
  opportunityId = null,
  project = null,
  party = null,
  customerId = null,
} = {}) {
  const id = String(opportunityId || '').trim();
  if (!id) return { ok: true, opportunity: null };

  let opportunity = null;
  try {
    opportunity = await getOpportunityById(id);
  } catch (error) {
    const message = String(error?.message || '商机上游读取失败');
    if (/Invalid UUID|invalid.*uuid|not a valid uuid|syntax error/i.test(message)) {
      return { ok: false, code: 'NO_OPPORTUNITY', message: '关联商机ID无效或不存在' };
    }
    return {
      ok: false,
      code: 'UPSTREAM_OPPORTUNITY_UNAVAILABLE',
      message,
    };
  }
  if (!opportunity) {
    return { ok: false, code: 'NO_OPPORTUNITY', message: '关联商机不存在' };
  }
  if (!canSeeOpportunityStrict(user, opportunity)) {
    return { ok: false, code: 'FORBIDDEN', message: '无权访问关联商机' };
  }

  const profile = getProfile(id);
  const projectCompanyId = String(project?.company?.id || project?.entityId || '').trim();
  const opportunityIds = opportunityScopeIds(opportunity, profile);
  const contractIds = contractScopeIds({ project, party, customerId });
  if (projectCompanyId) {
    const opportunityCompanyId = String(opportunity?.company?.id || '').trim();
    const projectMatched = opportunityCompanyId
      ? opportunityCompanyId === projectCompanyId
      : (
        String(profile?.entity_id || '') === projectCompanyId
        || String(profile?.customer_id || '') === String(party?.customerId || '')
      );
    if (!projectMatched) {
      return {
        ok: false,
        code: 'CONTRACT_OPPORTUNITY_SCOPE_MISMATCH',
        message: '关联商机的客户/公司范围与项目不一致',
        projectCompanyId,
        opportunityScopeIds: opportunityIds,
      };
    }
  } else if (!opportunityIds.some((idValue) => contractIds.includes(idValue))) {
    return {
      ok: false,
      code: 'CONTRACT_OPPORTUNITY_SCOPE_MISMATCH',
      message: '关联商机的客户/公司范围与合同不一致',
      contractScopeIds: contractIds,
      opportunityScopeIds: opportunityIds,
    };
  }
  return { ok: true, opportunity };
}

/** 商机档案 → 对外视图（金额按 canReadField 裁剪）。 */
function profileView(user, profile, members) {
  if (!profile) return null;
  const canAmount = AUTHZ.canReadField(user, 'opportunity.amount');
  return {
    localId: profile.local_id,
    number: profile.number || null,
    projectNumber: profile.project_number || null,
    categoryCode: profile.category_code || null,
    maintenanceOwner: profile.maintenance_owner_userid || null,
    decisionOwner: profile.decision_owner_userid || null,
    collaborators: (members || []).filter((m) => m.role === 'collaborator').map((m) => m.userid),
    members: members || [],
    status: profile.status || null,
    revision: Number(profile.revision || 0),
    // 金额：档案本身不含金额口径时，仅当有权限才附（此处保守默认隐藏，除非后续扩展）
    amountHidden: !canAmount,
  };
}

// ============================================================
// 商机接入草稿：input 整形（只取白名单字段，不让 body 任意透传 actor/role）
// ============================================================
function intakeInput(body = {}, requestId = null) {
  return {
    name: body.name,
    customer: body.customer,
    entityId: body.entityId ?? body.entity,
    industry: body.industry,
    businessType: body.businessType,
    requirement: body.requirement,
    source: body.source,
    contact: body.contact,
    contactId: body.contactId,
    contactPhone: body.contactPhone,
    closeDate: body.closeDate,
    amountYuan: body.amountYuan,
    region: body.region,
    explicitMaintenance: body.maintenanceOwnerUserid ?? body.explicitMaintenance,
    explicitDecision: body.decisionOwnerUserid ?? body.explicitDecision,
    explicitCollaborators: Array.isArray(body.collaboratorUserids) ? body.collaboratorUserids
      : (Array.isArray(body.explicitCollaborators) ? body.explicitCollaborators : []),
    approverUserid: body.approverUserid || body.approver || null,
    approverName: body.approverName || null,
    createCustomer: body.createCustomer !== false,
    channelType: 'web',
    channelId: body.channelId || null,
    requestId,
  };
}

// ============================================================
// 商机接入草稿：PATCH 受控字段白名单（不信任 body.actor / 任意透传）
// ============================================================
const INTAKE_PATCH_FIELDS = [
  'name', 'customer', 'businessType', 'amountYuan', 'closeDate', 'source',
  'contact', 'contactId', 'contactPhone', 'requirement', 'region', 'entityId',
  'maintenanceOwnerUserid', 'decisionOwnerUserid',
  'createCustomer',
];
function intakePatchBody(body = {}) {
  const out = {};
  for (const k of INTAKE_PATCH_FIELDS) {
    if (body[k] !== undefined) out[k] = body[k];
  }
  return out;
}

const WORKSPACE_LIST_MODULES = new Set(['leads', 'customers', 'opportunities', 'contracts']);

function boolValue(value, fallback = false) {
  if (value == null || value === '') return fallback;
  return value === true || ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function safeUserName(userid) {
  if (!userid) return null;
  try {
    return AUTHZ.resolveUser(userid)?.name || String(userid);
  } catch {
    return String(userid);
  }
}

async function loadAllVisibleOpportunities(user) {
  const items = [];
  let cursor = null;
  const seenCursors = new Set();
  for (let page = 0; page < 100; page += 1) {
    const result = await listOpportunitiesPageRaw({ limit: 200, cursor, user });
    items.push(...(result.items || []));
    const hasNextPage = result.pageInfo?.hasNextPage === true;
    const nextCursor = result.pageInfo?.endCursor || null;
    if (!hasNextPage) return items;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      const error = new Error('商机分页游标异常');
      error.code = 'UPSTREAM_PAGINATION_INVALID';
      throw error;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  const error = new Error('商机列表超过单次安全读取上限');
  error.code = 'UPSTREAM_RESULT_TOO_LARGE';
  throw error;
}

async function loadAllIndependentLeads(user) {
  const items = [];
  const seen = new Set();
  for (let page = 1; page <= 100; page += 1) {
    const result = LEADS.listLeads(user, {
      scope: 'all',
      page,
      pageSize: 200,
    });
    if (!result.ok) {
      const error = new Error(result.message || '线索读取失败');
      error.code = result.code || 'LEADS_UNAVAILABLE';
      throw error;
    }
    for (const item of result.items || []) {
      if (!seen.has(String(item.id))) {
        seen.add(String(item.id));
        items.push(item);
      }
    }
    if (!result.hasMore) return items;
  }
  const error = new Error('线索列表超过单次安全读取上限');
  error.code = 'UPSTREAM_RESULT_TOO_LARGE';
  throw error;
}

function leadWorkspaceRow(user, item) {
  const amountVisible = !item.estimatedAmountHidden;
  return {
    id: item.id,
    name: item.title,
    title: item.title,
    company: item.companyName || null,
    companyName: item.companyName || null,
    source: item.sourceChannel || null,
    sourceChannel: item.sourceChannel || null,
    stage: item.status,
    status: item.status,
    stageName: item.status,
    ownerUserid: item.ownerUserid || null,
    ownerName: item.ownerName || null,
    maintenanceOwnerUserid: item.ownerUserid || null,
    maintenanceOwnerName: item.ownerName || null,
    estimatedAmountFen: amountVisible ? item.estimatedAmountFen : null,
    amountFen: amountVisible ? item.estimatedAmountFen : null,
    amountHidden: !amountVisible,
    nextFollowupAt: item.nextFollowupAt || null,
    converted: item.converted === true,
    revision: item.revision,
    createdAt: item.createdAt || null,
    updatedAt: item.updatedAt || null,
  };
}

function opportunityWorkspaceRow(user, item) {
  let profile = null;
  let members = [];
  try {
    profile = getProfile(item.id);
    members = PROFILE.listMembers(profile?.local_id || item.id);
  } catch {
    profile = null;
    members = [];
  }
  const amountVisible = AUTHZ.canReadField(user, 'opportunity.amount');
  const amountFen = amountVisible && item.amount?.amountMicros != null
    ? Math.round(Number(item.amount.amountMicros) / 10000)
    : null;
  const maintenanceOwnerUserid = profile?.maintenance_owner_userid || null;
  const nextActionOwnerUserid = profile?.next_action_owner_userid || null;
  const collaboratorUserids = members
    .filter((member) => member.role === 'collaborator' && member.userid)
    .map((member) => String(member.userid));
  return {
    id: item.id,
    name: item.name,
    company: item.company?.name || null,
    companyId: item.company?.id || null,
    stage: item.stage,
    stageName: item.stageName || item.stage || null,
    stageProjectionUncertain: item.stageProjectionUncertain === true,
    source: profile?.source || profile?.sourceCode || null,
    converted: false,
    ownerUserid: maintenanceOwnerUserid || null,
    ownerName: safeUserName(maintenanceOwnerUserid),
    maintenanceOwnerUserid,
    maintenanceOwnerName: safeUserName(maintenanceOwnerUserid),
    nextActionOwnerUserid,
    nextActionOwnerName: safeUserName(nextActionOwnerUserid),
    collaboratorUserids,
    collaborationLabel: user && collaboratorUserids.includes(String(user.userid))
      ? '与我协作'
      : null,
    amountFen,
    amountYuan: amountFen == null ? null : amountFen / 100,
    amountHidden: !amountVisible,
    closeDate: item.closeDate ? String(item.closeDate).slice(0, 10) : null,
    nextFollowupAt: profile?.next_followup_at || null,
    createdAt: item.createdAt || null,
    updatedAt: item.updatedAt || null,
  };
}

async function loadWorkspaceRows(user, module, { includeTests = false } = {}) {
  if (!WORKSPACE_LIST_MODULES.has(module)) {
    return { ok: false, code: 'UNKNOWN_MODULE', message: '不支持的列表模块' };
  }
  const allowTestRows = Boolean(includeTests && AUTHZ.canDoAction(user, 'finance.record'));
  if (module === 'contracts') {
    if (!AUTHZ.canDoAction(user, 'finance.view')) {
      return { ok: false, code: 'FORBIDDEN', message: '当前岗位无权查看合同列表' };
    }
    const items = FL.listContracts().filter((row) => {
      if (allowTestRows) return true;
      return !hasTestDataMarker(row.contract_no)
        && !hasTestDataMarker(row.customer)
        && !hasTestDataMarker(row.project_number);
    });
    return { ok: true, items };
  }
  if (module === 'customers') {
    const firstPage = await CUSTOMER_WORKSPACE.listCustomerWorkspaceWithCrm(user, {
      scope: 'all', page: 1, pageSize: 200,
    });
    if (!firstPage.ok) return firstPage;
    const rows = [...firstPage.items];
    for (let page = 2; page <= firstPage.pageCount; page += 1) {
      const next = CUSTOMER_WORKSPACE.listCustomerWorkspace(user, {
        scope: 'all', page, pageSize: 200,
      });
      if (!next.ok) return next;
      rows.push(...next.items);
    }
    const items = rows.map((row) => ({
      ...row,
      customerWorkspaceId: row.id,
      memberNames: (row.memberCompanies || []).map((company) => company.name),
    })).filter((row) => {
      if (allowTestRows) return true;
      return ![row.name, ...(Array.isArray(row.memberNames) ? row.memberNames : [])]
        .some((name) => hasTestDataMarker(name));
    });
    return { ok: true, items };
  }
  if (module === 'leads') {
    const items = (await loadAllIndependentLeads(user))
      .map((row) => leadWorkspaceRow(user, row));
    return { ok: true, items };
  }
  const opportunities = (await loadAllVisibleOpportunities(user))
    .filter((row) => allowTestRows || !isTestOpportunityRecord(row))
    .map((row) => opportunityWorkspaceRow(user, row));
  return { ok: true, items: opportunities };
}

function findWorkspaceView(user, module, viewId) {
  const views = WORKSPACE_LIST.listSavedViews(user, module);
  if (!views.ok) return views;
  const all = [
    ...(views.system || []),
    ...(views.mine || []),
    ...(views.shared || []),
  ];
  const view = all.find((item) => String(item.id) === String(viewId));
  if (!view) return { ok: false, code: 'NOT_FOUND', message: '保存视图不存在或无权访问' };
  return { ok: true, view, views };
}

function canUseWorkspaceBatchAction(user, module, action) {
  if (action === 'export') return true;
  if (action === 'delete') {
    return Number(user?.level || 0) >= 100 || String(user?.roleCode || '') === 'admin';
  }
  if (module === 'contracts') return AUTHZ.canDoAction(user, 'finance.record');
  if (module === 'customers' || module === 'leads') {
    return AUTHZ.canDoAction(user, 'crm.write');
  }
  return AUTHZ.canDoAction(user, 'opportunity.manage');
}

function workspaceBatchPreview(user, module, action, row) {
  if (!row) {
    return { ok: false, code: 'OBJECT_NOT_FOUND_OR_FORBIDDEN', message: '对象不存在或无权访问' };
  }
  if (!canUseWorkspaceBatchAction(user, module, action)) {
    return { ok: false, code: 'FORBIDDEN', message: '当前岗位无权执行该批量动作' };
  }
  return {
    ok: true,
    preview: {
      objectId: row.id,
      name: row.name || row.contract_no || row.contractNo || null,
      expectedRevision: row.revision ?? null,
      action,
      module,
      row: { ...row },
    },
  };
}

function workspaceImportExecutor() {
  return IMPORT_EXPORT.createWorkspaceImportExecutor({
    leads: ({ user, data, requestId }) => {
      const result = LEADS.createLead(user, {
        ...(data || {}),
        requestId,
      });
      return {
        ...result,
        objectId: result?.lead?.id || null,
      };
    },
    customers: async ({ user, data, requestId }) => {
      const unsupported = Object.keys(data || {}).filter((key) => key !== 'name');
      if (unsupported.length) {
        return {
          ok: false,
          code: 'IMPORT_UNSUPPORTED_FIELD',
          message: '当前客户写入接口尚不支持行业、地区、联系人等字段',
          fields: unsupported,
        };
      }
      try {
        const result = await CRM.createCompany(user, data?.name, {
          operationKey: requestId,
        });
        return {
          ...result,
          objectId: result?.id || null,
        };
      } catch (error) {
        return {
          ok: false,
          code: error?.code || 'CRM_WRITE_FAILED',
          message: error?.message || '客户写入失败',
        };
      }
    },
    opportunities: async ({ user, data, requestId }) => {
      const customerId = String(data?.customerId || '').trim();
      if (!customerId) {
        return {
          ok: false,
          code: 'CUSTOMER_ID_REQUIRED',
          message: '商机导入必须提供已经授权的稳定客户 ID，系统不会按同名客户自动选择',
          fields: ['customerId'],
          writes: 0,
        };
      }
      const draft = INTAKE.createIntakeDraft(user, {
        requestId,
        name: data?.name,
        customer: data?.company || customerId,
        entityId: customerId,
        businessType: data?.businessType,
        amountYuan: data?.amountFen == null ? null : Number(data.amountFen) / 100,
        closeDate: data?.closeDate,
        source: data?.source,
        requirement: data?.requirementSummary,
        maintenanceOwnerUserid: data?.maintenanceOwnerUserid,
        decisionOwnerUserid: data?.nextActionOwnerUserid,
        sourceIds: [{ source: 'workspace_import', requestId }],
        channelType: 'web_import',
        channelId: requestId,
      });
      if (!draft.ok) return draft;
      const confirmed = await INTAKE.confirmIntake(user, draft.draftId, {
        revision: draft.revision,
        requestId,
      });
      return {
        ...confirmed,
        objectId: confirmed?.twentyId
          || confirmed?.profile?.twenty_id
          || confirmed?.profile?.twentyId
          || null,
        draftId: draft.draftId,
        localId: confirmed?.profile?.local_id || draft.targetId || null,
      };
    },
    contracts: async ({ user, data, requestId }) => {
      const projectId = String(data?.projectId || '').trim();
      const attachmentFileId = String(data?.attachmentFileId || '').trim();
      const missing = [];
      if (!projectId) missing.push('projectId');
      if (!attachmentFileId) missing.push('attachmentFileId');
      if (missing.length) {
        return {
          ok: false,
          code: 'CONTRACT_ATTACHMENT_REQUIRED',
          message: '合同导入必须提供稳定项目 ID 和已经上传的合同附件',
          fields: missing,
          writes: 0,
        };
      }
      let project = null;
      try {
        project = await getProjectById(projectId);
      } catch (error) {
        return {
          ok: false,
          code: error?.code || 'PROJECT_READ_FAILED',
          message: error?.message || '项目读取失败',
        };
      }
      if (!project) {
        return {
          ok: false,
          code: 'PROJECT_NOT_FOUND',
          message: '关联项目不存在或无权访问',
        };
      }
      if (!AUTHZ.canAccessProject(user, project, { stageRoles: true })) {
        return {
          ok: false,
          code: 'FORBIDDEN',
          message: '无权访问关联项目',
        };
      }
      const attachment = requireContractAttachment(user, attachmentFileId, {
        projectId,
      });
      if (!attachment.ok) return attachment;
      const result = FL.createContractDraft(user, {
        projectId,
        projectNumber: data?.projectNumber || project.projectNumber || null,
        customer: data?.customerName || project?.company?.name || null,
        customerId: data?.customerId || project?.company?.id || null,
        opportunityId: data?.opportunityId || null,
        entityId: data?.entityId || null,
        contractNo: data?.contractNo,
        amountYuan: data?.amountFen == null ? null : Number(data.amountFen) / 100,
        attachmentFileId: attachment.asset.id,
        requestId,
      });
      return {
        ...result,
        objectId: result?.id || null,
      };
    },
  });
}

function workspaceImportFile(body = {}) {
  const decoded = IMPORT_EXPORT.decodeWorkspaceImportBase64(body.contentBase64);
  if (!decoded.ok) return decoded;
  return {
    ok: true,
    module: String(body.module || ''),
    filename: String(body.filename || '').trim(),
    mime: String(body.mime || '').trim(),
    mapping: body.mapping && typeof body.mapping === 'object' ? body.mapping : null,
    buffer: decoded.buffer,
  };
}

// ============================================================
// 主分派
// ============================================================
export async function handleServiceRoutes(ctx) {
  const { req, url, p, user, body, send, res } = ctx;
  const method = req.method;
  let m;

  // ---------------------------------------------------------
  // 工作总览 H01/H02：多周期聚合与个人快捷新建。
  // ---------------------------------------------------------
  if (method === 'GET' && p === '/api/workbench/overview') {
    const result = await WORKBENCH_OVERVIEW.getWorkbenchOverview(user, {
      scope: url.searchParams.get('scope') || 'department',
      department: url.searchParams.get('department') || null,
      dateField: url.searchParams.get('dateField') || 'createdAt',
    });
    reply(send, result);
    return true;
  }
  if (method === 'GET' && p === '/api/workbench/quick-create') {
    reply(send, WORKBENCH_OVERVIEW.getQuickCreatePreferences(user));
    return true;
  }
  if (method === 'POST' && p === '/api/workbench/quick-create') {
    reply(send, WORKBENCH_OVERVIEW.saveQuickCreatePreferences(user, body || {}));
    return true;
  }

  // ---------------------------------------------------------
  // 项目看板（项目清单 Excel 表结构）：所有登录用户可查看、可编辑。
  // 写操作保留修改前快照与操作人，不做岗位裁剪；任何登录用户都可维护。
  // ---------------------------------------------------------
  if (method === 'GET' && p === '/api/project-board') {
    reply(send, {
      ok: true,
      projects: PROJECT_BOARD.listProjectBoard(),
      columns: [
        '项目名', '项目编号', '项目联系人', '项目位置',
        '识别类型', '识别内容', '数量（套）', '是否已出方案',
      ],
    });
    return true;
  }
  if (method === 'POST' && p === '/api/project-board/projects') {
    reply(send, PROJECT_BOARD.createProjectBoardProject(user, body || {}), { okCode: 201 });
    return true;
  }
  if (method === 'PATCH' && (m = p.match(/^\/api\/project-board\/projects\/([^/]+)$/))) {
    reply(send, PROJECT_BOARD.updateProjectBoardProject(
      user,
      decodeURIComponent(m[1]),
      body || {},
      { expectedRevision: body?.expectedRevision ?? null },
    ));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/project-board\/projects\/([^/]+)\/delete$/))) {
    reply(send, PROJECT_BOARD.deleteProjectBoardProject(user, decodeURIComponent(m[1])));
    return true;
  }
  if (method === 'GET' && (m = p.match(/^\/api\/project-board\/projects\/([^/]+)\/audit$/))) {
    reply(send, {
      ok: true,
      items: PROJECT_BOARD.listProjectBoardAudit(decodeURIComponent(m[1]), {
        limit: url.searchParams.get('limit'),
      }),
    });
    return true;
  }

  // ---------------------------------------------------------
  // 公共导入导出 G06：文件先解码与限额校验，确认写逐行幂等。
  // 导出只读取服务端按当前用户权限重新加载的行，忽略 body.rows。
  // ---------------------------------------------------------
  if (method === 'GET' && p === '/api/workspace/import-export/options') {
    reply(send, IMPORT_EXPORT.getImportExportSchema(
      user,
      url.searchParams.get('module') || '',
    ));
    return true;
  }
  if (method === 'POST' && p === '/api/workspace/imports/inspect') {
    const file = workspaceImportFile(body);
    if (!file.ok) {
      reply(send, file);
      return true;
    }
    reply(send, IMPORT_EXPORT.inspectWorkspaceImport(user, file.module, {
      filename: file.filename,
      buffer: file.buffer,
      mapping: file.mapping,
    }));
    return true;
  }
  if (method === 'POST' && p === '/api/workspace/imports/preview') {
    const file = workspaceImportFile(body);
    if (!file.ok) {
      reply(send, file);
      return true;
    }
    const loaded = await loadWorkspaceRows(user, file.module);
    if (!loaded.ok) {
      reply(send, loaded);
      return true;
    }
    reply(send, IMPORT_EXPORT.previewWorkspaceImport(user, {
      module: file.module,
      filename: file.filename,
      buffer: file.buffer,
      mapping: file.mapping,
      existingRows: loaded.items,
    }));
    return true;
  }
  if (method === 'POST' && p === '/api/workspace/imports/template') {
    reply(send, IMPORT_EXPORT.buildImportTemplateCsv(
      user,
      String(body?.module || ''),
      { columns: body?.columns },
    ));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/workspace\/imports\/([^/]+)\/confirm$/))) {
    const request = requireRequestId(req, body || {});
    if (!request.ok) {
      reply(send, request);
      return true;
    }
    const result = await IMPORT_EXPORT.confirmWorkspaceImport(
      user,
      decodeURIComponent(m[1]),
      {
        requestId: request.requestId,
        executeRow: workspaceImportExecutor(),
      },
    );
    if (result?.batchId && Array.isArray(result.items)) {
      send(result.status === 'UNKNOWN' ? 202 : 200, result);
    } else {
      reply(send, result);
    }
    return true;
  }
  if (method === 'GET' && (m = p.match(/^\/api\/workspace\/imports\/([^/]+)\/runs\/([^/]+)$/))) {
    reply(send, IMPORT_EXPORT.getWorkspaceImportConfirmation(
      user,
      decodeURIComponent(m[1]),
      decodeURIComponent(m[2]),
    ));
    return true;
  }
  if (method === 'POST' && p === '/api/workspace/exports') {
    const module = String(body?.module || '');
    const loaded = await loadWorkspaceRows(user, module);
    if (!loaded.ok) {
      reply(send, loaded);
      return true;
    }
    reply(send, IMPORT_EXPORT.exportWorkspaceCsv(user, {
      module,
      rows: loaded.items,
      columns: body?.columns,
      range: body?.range || 'all',
      selectedIds: body?.selectedIds,
      page: body?.page,
      pageSize: body?.pageSize,
      filter: body?.filter || {},
      sort: body?.sort || [],
    }));
    return true;
  }

  // ---------------------------------------------------------
  // 独立线索（L01/L03/L04）：来源、跟进和转换记录与历史商机分离。
  // ---------------------------------------------------------
  if (method === 'GET' && p === '/api/leads') {
    reply(send, LEADS.listLeads(user, {
      scope: url.searchParams.get('scope') || 'all',
      status: url.searchParams.get('status') || null,
      ownerUserId: url.searchParams.get('ownerUserId') || null,
      q: url.searchParams.get('q') || '',
      page: url.searchParams.get('page'),
      pageSize: url.searchParams.get('pageSize'),
    }));
    return true;
  }
  if (method === 'POST' && p === '/api/leads') {
    reply(send, LEADS.createLead(user, body || {}), { okCode: 201 });
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/leads\/([^/]+)\/transfer$/))) {
    reply(send, LEADS.transferLead(user, decodeURIComponent(m[1]), body || {}));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/leads\/([^/]+)\/activities$/))) {
    reply(send, LEADS.addLeadActivity(user, decodeURIComponent(m[1]), body || {}));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/leads\/([^/]+)\/conversion-preview$/))) {
    reply(send, await LEADS.previewLeadConversion(
      user,
      decodeURIComponent(m[1]),
      body || {},
    ));
    return true;
  }
  if (method === 'GET' && (m = p.match(/^\/api\/leads\/([^/]+)\/conversions\/([^/]+)$/))) {
    reply(send, LEADS.getLeadConversion(
      user,
      decodeURIComponent(m[1]),
      decodeURIComponent(m[2]),
    ));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/leads\/([^/]+)\/convert$/))) {
    reply(send, await LEADS.convertLead(
      user,
      decodeURIComponent(m[1]),
      body || {},
    ));
    return true;
  }
  if (method === 'PATCH' && (m = p.match(/^\/api\/leads\/([^/]+)$/))) {
    reply(send, LEADS.updateLead(user, decodeURIComponent(m[1]), body || {}));
    return true;
  }
  if (method === 'GET' && (m = p.match(/^\/api\/leads\/([^/]+)$/))) {
    reply(send, LEADS.getLead(user, decodeURIComponent(m[1])));
    return true;
  }

  // ---------------------------------------------------------
  // 客户 360（C01-C04）：稳定对象绑定、负责人/协作、联系人、
  // 版本冲突、幂等操作恢复和从客户创建商机草稿。
  // ---------------------------------------------------------
  if (method === 'GET' && p === '/api/customers/workspace') {
    const workspaceOptions = {
      scope: url.searchParams.get('scope') || 'all',
      q: url.searchParams.get('q') || '',
      ownerUserId: url.searchParams.get('ownerUserId') || null,
      industry: url.searchParams.get('industry') || null,
      region: url.searchParams.get('region') || null,
      page: url.searchParams.get('page'),
      pageSize: url.searchParams.get('pageSize'),
    };
    reply(
      send,
      boolValue(url.searchParams.get('syncTwenty'), false)
        ? await CUSTOMER_WORKSPACE.listCustomerWorkspaceWithCrm(
          user,
          workspaceOptions,
        )
        : CUSTOMER_WORKSPACE.listCustomerWorkspace(user, workspaceOptions),
    );
    return true;
  }
  if (method === 'GET' && (m = p.match(/^\/api\/customers\/([^/]+)\/workspace$/))) {
    const customerId = decodeURIComponent(m[1]);
    const detailOptions = {
      includeDetached: boolValue(url.searchParams.get('includeDetached'), false),
    };
    reply(
      send,
      boolValue(url.searchParams.get('syncTwenty'), false)
        ? await CUSTOMER_WORKSPACE.getCustomerWorkspaceWithCrm(
          user,
          customerId,
          detailOptions,
          {
            sourceObjectType: url.searchParams.get('sourceObjectType') || '',
          },
        )
        : CUSTOMER_WORKSPACE.getCustomerWorkspace(user, customerId, detailOptions),
    );
    return true;
  }
  if (method === 'PATCH' && (m = p.match(/^\/api\/customers\/([^/]+)\/workspace$/))) {
    reply(send, CUSTOMER_WORKSPACE.updateCustomer(
      user,
      decodeURIComponent(m[1]),
      body || {},
    ));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/customers\/([^/]+)\/transfer$/))) {
    reply(send, CUSTOMER_WORKSPACE.transferCustomer(
      user,
      decodeURIComponent(m[1]),
      body || {},
    ));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/customers\/([^/]+)\/collaborators$/))) {
    reply(send, CUSTOMER_WORKSPACE.addCustomerCollaborator(
      user,
      decodeURIComponent(m[1]),
      body || {},
    ));
    return true;
  }
  if (method === 'DELETE' && (m = p.match(/^\/api\/customers\/([^/]+)\/collaborators\/([^/]+)$/))) {
    reply(send, CUSTOMER_WORKSPACE.removeCustomerCollaborator(
      user,
      decodeURIComponent(m[1]),
      {
        ...(body || {}),
        userid: decodeURIComponent(m[2]),
      },
    ));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/customers\/([^/]+)\/contacts$/))) {
    const result = CUSTOMER_WORKSPACE.createWorkspaceContact(user, {
      ...(body || {}),
      customerId: decodeURIComponent(m[1]),
    });
    if (result?.code === 'FORBIDDEN') {
      const { createApprovalRequest } = await import('../src/core/collab/createApproval.js');
      const approval = createApprovalRequest(user, {
        kind: 'contact',
        payload: {
          name: body?.name || '',
          companyId: body?.companyId || body?.entityId
            || (Array.isArray(body?.companyIds) ? body.companyIds[0] : '') || '',
          jobTitle: body?.title || body?.jobTitle || '',
        },
        approverUserid: body?.approverUserid || '',
        channelType: 'web',
        requestId: body?.requestId ? `approval:${body.requestId}` : null,
      });
      reply(send, approval);
      return true;
    }
    reply(send, result);
    return true;
  }
  if (method === 'PATCH' && (m = p.match(/^\/api\/customer-contacts\/([^/]+)$/))) {
    reply(send, CUSTOMER_WORKSPACE.updateWorkspaceContact(
      user,
      decodeURIComponent(m[1]),
      body || {},
    ));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/customer-contacts\/([^/]+)\/detach$/))) {
    reply(send, CUSTOMER_WORKSPACE.detachWorkspaceContact(
      user,
      decodeURIComponent(m[1]),
      body || {},
    ));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/customer-contacts\/([^/]+)\/reattach$/))) {
    reply(send, CUSTOMER_WORKSPACE.reattachWorkspaceContact(
      user,
      decodeURIComponent(m[1]),
      body || {},
    ));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/customers\/([^/]+)\/bindings$/))) {
    const result = await CUSTOMER_WORKSPACE.linkStableCustomerObject(
      user,
      decodeURIComponent(m[1]),
      body || {},
    );
    reply(send, result);
    return true;
  }
  if (method === 'GET' && (m = p.match(/^\/api\/customers\/([^/]+)\/history$/))) {
    reply(send, CUSTOMER_WORKSPACE.getCustomerHistory(
      user,
      decodeURIComponent(m[1]),
      { limit: url.searchParams.get('limit') },
    ));
    return true;
  }
  if (method === 'GET' && (m = p.match(/^\/api\/customer-operations\/([^/]+)$/))) {
    reply(send, CUSTOMER_WORKSPACE.getCustomerOperation(
      user,
      decodeURIComponent(m[1]),
    ));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/customers\/([^/]+)\/opportunity-drafts$/))) {
    reply(send, CUSTOMER_WORKSPACE.createCustomerOpportunityDraft(
      user,
      decodeURIComponent(m[1]),
      body || {},
    ));
    return true;
  }

  // ---------------------------------------------------------
  // 公共列表工作区（G01-G05）：保存视图、服务端查询、分页排序。
  // 所有数据源先走既有对象权限，再交给字段白名单筛选器。
  // ---------------------------------------------------------
  if (method === 'GET' && p === '/api/workspace/views') {
    const r = WORKSPACE_LIST.listSavedViews(user, url.searchParams.get('module') || '');
    reply(send, r);
    return true;
  }
  if (method === 'POST' && p === '/api/workspace/views') {
    const r = WORKSPACE_LIST.createSavedView(user, body || {});
    reply(send, r, { okCode: 201 });
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/workspace\/views\/([^/]+)\/duplicate$/))) {
    const r = WORKSPACE_LIST.duplicateSavedView(
      user,
      decodeURIComponent(m[1]),
      body?.name,
    );
    reply(send, r, { okCode: 201 });
    return true;
  }
  if (method === 'POST' && p === '/api/workspace/views/reorder') {
    const r = WORKSPACE_LIST.reorderSavedViews(
      user,
      body?.module,
      Array.isArray(body?.ids) ? body.ids : [],
    );
    reply(send, r);
    return true;
  }
  if (method === 'PATCH' && (m = p.match(/^\/api\/workspace\/views\/([^/]+)$/))) {
    const r = WORKSPACE_LIST.updateSavedView(
      user,
      decodeURIComponent(m[1]),
      body || {},
    );
    reply(send, r);
    return true;
  }
  if (method === 'DELETE' && (m = p.match(/^\/api\/workspace\/views\/([^/]+)$/))) {
    const expectedRevision = body?.expectedRevision
      ?? url.searchParams.get('expectedRevision');
    const r = WORKSPACE_LIST.deleteSavedView(
      user,
      decodeURIComponent(m[1]),
      { expectedRevision },
    );
    reply(send, r);
    return true;
  }
  if (method === 'POST' && p === '/api/workspace/query') {
    const module = String(body?.module || '');
    const loaded = await loadWorkspaceRows(user, module, {
      includeTests: boolValue(body?.includeTests, false),
    });
    if (!loaded.ok) {
      reply(send, loaded);
      return true;
    }
    let view = null;
    let viewLists = null;
    if (body?.viewId) {
      const found = findWorkspaceView(user, module, body.viewId);
      if (!found.ok) {
        reply(send, found);
        return true;
      }
      view = found.view;
      viewLists = found.views;
    } else {
      const listed = WORKSPACE_LIST.listSavedViews(user, module);
      if (!listed.ok) {
        reply(send, listed);
        return true;
      }
      viewLists = listed;
    }
    const viewConfig = view?.config || {};
    const r = WORKSPACE_LIST.queryList(module, loaded.items, {
      filter: body?.filter !== undefined ? body.filter : viewConfig.filter,
      sort: body?.sort !== undefined ? body.sort : viewConfig.sort,
      page: body?.page,
      pageSize: body?.pageSize,
      user,
    });
    if (!r.ok) {
      reply(send, r);
      return true;
    }
    send(200, {
      ...r,
      module,
      viewId: view?.id || null,
      columns: body?.columns !== undefined ? body.columns : viewConfig.columns,
      density: body?.density || viewConfig.density || 'standard',
      views: viewLists,
    });
    return true;
  }
  if (method === 'POST' && p === '/api/workspace/batch/preflight') {
    const module = String(body?.module || '');
    const action = String(body?.action || '');
    const objectIds = Array.isArray(body?.objectIds)
      ? body.objectIds.map((id) => String(id || '').trim()).filter(Boolean)
      : [];
    const loaded = await loadWorkspaceRows(user, module, {
      includeTests: boolValue(body?.includeTests, false),
    });
    if (!loaded.ok) {
      reply(send, loaded);
      return true;
    }
    const rowsById = new Map(loaded.items.map((row) => [String(row.id), row]));
    const r = await WORKSPACE_LIST.preflightBatch(user, {
      module,
      action,
      items: objectIds.map((objectId) => ({ objectId })),
      currentPageIds: Array.isArray(body?.currentPageIds)
        ? body.currentPageIds.map(String)
        : null,
      crossPage: boolValue(body?.crossPage, false),
      preview: async ({ objectId }) => workspaceBatchPreview(
        user,
        module,
        action,
        rowsById.get(String(objectId)),
      ),
    });
    reply(send, r);
    return true;
  }
  if (method === 'POST' && p === '/api/workspace/batch/execute') {
    // 服务端只执行当前已实现的安全适配器。转账/编辑/跟进需要业务专用入口，
    // 不能凭客户端 preview 对象伪造；逐项返回明确失败而非假成功。
    const r = await WORKSPACE_LIST.executeBatch(user, {
      preflightToken: body?.preflightToken,
      execute: async ({ module, action, objectId, preview }) => {
        if (action === 'export') {
          return {
            ok: true,
            objectId,
            module,
            exportRow: preview.row,
          };
        }
        return {
          ok: false,
          code: 'BATCH_EXECUTION_ADAPTER_REQUIRED',
          message: `批量 ${action} 必须走 ${module} 的专用确认办理入口`,
        };
      },
    });
    reply(send, r);
    return true;
  }
  if (method === 'GET' && (m = p.match(/^\/api\/workspace\/batch\/([^/]+)$/))) {
    reply(send, WORKSPACE_LIST.getBatchExecution(
      user,
      decodeURIComponent(m[1]),
    ));
    return true;
  }

  // ---------------------------------------------------------
  // 报价单（O03）：草稿/不可覆盖版本/审核/导出结构。金额始终由服务层重算。
  // ---------------------------------------------------------
  if (method === 'GET' && (m = p.match(/^\/api\/opportunities\/([^/]+)\/quotations$/))) {
    reply(send, QUOTATIONS.listQuotationsForOpportunity(
      user,
      decodeURIComponent(m[1]),
    ));
    return true;
  }
  if (method === 'POST' && p === '/api/quotations') {
    reply(send, QUOTATIONS.createQuotation(user, body || {}), { okCode: 201 });
    return true;
  }
  if (method === 'PATCH' && (m = p.match(/^\/api\/quotations\/([^/]+)$/))) {
    reply(send, QUOTATIONS.saveQuotationDraft(
      user,
      decodeURIComponent(m[1]),
      body || {},
    ));
    return true;
  }
  if (method === 'GET' && (m = p.match(/^\/api\/quotations\/([^/]+)\/versions$/))) {
    reply(send, QUOTATIONS.listQuotationVersions(user, decodeURIComponent(m[1])));
    return true;
  }
  if (method === 'GET' && (m = p.match(/^\/api\/quotations\/([^/]+)\/versions\/(\d+)\/pdf-data$/))) {
    reply(send, QUOTATIONS.buildQuotationPdfData(
      user,
      decodeURIComponent(m[1]),
      Number(m[2]),
    ));
    return true;
  }
  if (method === 'GET' && (m = p.match(/^\/api\/quotations\/([^/]+)\/versions\/(\d+)\/export$/))) {
    const r = QUOTATIONS.renderQuotationPdfHtml(
      user,
      decodeURIComponent(m[1]),
      Number(m[2]),
    );
    if (!r.ok) {
      reply(send, r);
      return true;
    }
    if (!res || typeof res.writeHead !== 'function' || typeof res.end !== 'function') {
      send(200, r);
      return true;
    }
    res.writeHead(200, {
      'Content-Type': r.mime,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(r.filename)}`,
      'Cache-Control': 'no-store',
    });
    res.end(r.html);
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/quotations\/([^/]+)\/versions\/(\d+)\/submit$/))) {
    reply(send, QUOTATIONS.submitQuotationVersion(user, {
      ...(body || {}),
      quotationId: decodeURIComponent(m[1]),
      version: Number(m[2]),
    }));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/quotations\/([^/]+)\/versions\/(\d+)\/decision$/))) {
    reply(send, QUOTATIONS.decideQuotationVersion(user, {
      ...(body || {}),
      quotationId: decodeURIComponent(m[1]),
      version: Number(m[2]),
    }));
    return true;
  }
  if (method === 'GET' && (m = p.match(/^\/api\/quotations\/([^/]+)$/))) {
    const version = url.searchParams.get('version');
    reply(send, QUOTATIONS.getQuotationVersion(
      user,
      decodeURIComponent(m[1]),
      version == null || version === '' ? null : Number(version),
    ));
    return true;
  }

  // ---------------------------------------------------------
  // 独立跟进计划（H03/G08）与站内通知/协作收件箱（H04/H05）。
  // 用户身份只取会话；ownerUserId 等仍由服务层再次鉴权。
  // ---------------------------------------------------------
  if (method === 'GET' && p === '/api/follow-plans') {
    reply(send, FOLLOW_PLANS.listFollowPlans(user, {
      ownerUserId: url.searchParams.get('ownerUserId') || null,
      entityType: url.searchParams.get('entityType') || null,
      entityId: url.searchParams.get('entityId') || null,
      status: url.searchParams.get('status') || null,
      from: url.searchParams.get('from') || null,
      to: url.searchParams.get('to') || null,
      group: url.searchParams.get('group') || null,
      limit: url.searchParams.get('limit'),
      offset: url.searchParams.get('offset'),
      timezone: url.searchParams.get('timezone') || undefined,
    }));
    return true;
  }
  if (method === 'POST' && p === '/api/follow-plans') {
    reply(send, FOLLOW_PLANS.createFollowPlan(user, body || {}), { okCode: 201 });
    return true;
  }
  if (method === 'GET' && (m = p.match(/^\/api\/follow-plans\/([^/]+)\/history$/))) {
    reply(send, FOLLOW_PLANS.listFollowPlanHistory(user, decodeURIComponent(m[1])));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/follow-plans\/([^/]+)\/complete$/))) {
    reply(send, FOLLOW_PLANS.completeFollowPlan(user, decodeURIComponent(m[1]), body || {}));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/follow-plans\/([^/]+)\/reschedule$/))) {
    reply(send, FOLLOW_PLANS.rescheduleFollowPlan(user, decodeURIComponent(m[1]), body || {}));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/follow-plans\/([^/]+)\/cancel$/))) {
    reply(send, FOLLOW_PLANS.cancelFollowPlan(user, decodeURIComponent(m[1]), body || {}));
    return true;
  }
  if (method === 'GET' && (m = p.match(/^\/api\/follow-plans\/([^/]+)$/))) {
    reply(send, FOLLOW_PLANS.getFollowPlan(user, decodeURIComponent(m[1])));
    return true;
  }
  if (method === 'GET' && p === '/api/notifications/summary') {
    reply(send, NOTIFICATIONS.notificationSummary(user));
    return true;
  }
  if (method === 'GET' && p === '/api/notifications') {
    // outbox → 站内通知只在服务端投影，不接受用户指定任意 outbox 查询。
    NOTIFICATIONS.syncFromOutbox({ limit: 100 });
    reply(send, NOTIFICATIONS.listNotifications(user, {
      type: url.searchParams.get('type') || null,
      unreadOnly: boolValue(url.searchParams.get('unreadOnly'), false),
      limit: url.searchParams.get('limit'),
      offset: url.searchParams.get('offset'),
    }));
    return true;
  }
  if (method === 'POST' && p === '/api/notifications/read-all') {
    reply(send, NOTIFICATIONS.markAllNotificationsRead(user, {
      type: body?.type || null,
    }));
    return true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/notifications\/([^/]+)\/read$/))) {
    reply(send, NOTIFICATIONS.markNotificationRead(user, decodeURIComponent(m[1])));
    return true;
  }
  if (method === 'GET' && p === '/api/collaboration/inbox') {
    reply(send, NOTIFICATIONS.listCollaborationInbox(user));
    return true;
  }

  if (p === '/api/business-types' && method === 'GET') {
    reply(send, BUSINESS_TYPES.listBusinessTypes());
    return true;
  }
  if (p === '/api/admin/business-types' && method === 'POST') {
    reply(send, BUSINESS_TYPES.createBusinessType(user, body || {}));
    return true;
  }
  if (p === '/api/admin/users' && method === 'GET') {
    if (String(user?.roleCode || user?.role || '') !== 'admin') {
      reply(send, { ok: false, code: 'FORBIDDEN', message: '只有管理员可以查看用户列表' });
      return true;
    }
    reply(send, IDENTITY.listAppUsers());
    return true;
  }
  if (p === '/api/search' && method === 'GET') {
    const result = await GLOBAL_SEARCH.searchWorkspace(user, {
      q: url.searchParams.get('q') || '',
      limit: Math.min(50, Number(url.searchParams.get('limit') || 30)),
    });
    reply(send, result);
    return true;
  }
  if (p === '/api/taskwork' && method === 'POST') {
    reply(send, ACTIONS.assignTask(user, body || {}));
    return true;
  }
  if (method === 'PATCH' && (m = p.match(/^\/api\/admin\/users\/([^/]+)\/role$/))) {
    reply(send, IDENTITY.setUserRole(user, decodeURIComponent(m[1]), body?.role));
    return true;
  }
  if (p === '/api/project-numbers' && method === 'GET') {
    const numbers = await import('../src/core/collab/projectNumbers.js');
    const result = await numbers.listProjectNumbers(user, { q: url.searchParams.get('q') || '' });
    send(result.ok ? 200 : result.code === 'FORBIDDEN' ? 403 : 400, result);
    return true;
  }
  if (p === '/api/project-numbers' && method === 'POST') {
    return send(409, {
      ok: false,
      code: 'HITL_REQUIRED',
      message: '登记项目编号需先预检并明确确认',
    }), true;
  }
  if (p === '/api/project-number-requests' && method === 'POST') {
    const numbers = await import('../src/core/collab/projectNumbers.js');
    const result = await numbers.previewProjectNumber(user, {
      name: body.name,
      businessType: body.businessType,
      requestId: body.requestId,
    });
    const status = result.ok
      ? 200
      : (result.code === 'FORBIDDEN' ? 403 : (result.code === 'IN_PROGRESS' ? 409 : 400));
    return send(status, result), true;
  }
  if (method === 'POST' && (m = p.match(/^\/api\/project-number-requests\/([^/]+)\/confirm$/))) {
    const numbers = await import('../src/core/collab/projectNumbers.js');
    const result = await numbers.confirmProjectNumber(user, {
      confirmationToken: decodeURIComponent(m[1]),
    });
    const status = result.ok
      ? 200
      : (result.code === 'FORBIDDEN' ? 403
        : (result.code === 'IN_PROGRESS' ? 409
          : (['CONFIRMATION_INVALID', 'CONFIRMATION_EXPIRED', 'CONFIRMATION_USED'].includes(result.code) ? 409 : 400)));
    return send(status, result), true;
  }

  // ---------------------------------------------------------
  // GET /api/files —— 文件中心：返回本人 artifacts 列表（登录态，只读）
  //   仅返回 owner_userid=本人 的产物；不暴露他人文件。可选 ?kind=export_excel 过滤。
  //   文件中心入口在网页端按 objectDeepLink({objectType:'artifact',id}) 打开。
  // ---------------------------------------------------------
  if (method === 'GET' && p === '/api/files') {
    const kind = (url && url.searchParams) ? (url.searchParams.get('kind') || '') : '';
    const rows = listArtifactsByOwner(user.userid, { kind: kind || undefined, limit: 200 });
    const files = rows.map((a) => ({
      id: a.id,
      kind: a.kind,
      filename: a.filename,
      mime: a.mime,
      size: a.size,
      objectType: a.objectType,
      objectId: a.objectId,
      createdAt: a.createdAt,
    }));
    return send(200, { ok: true, files }), true;
  }

  // GET /api/files/:id/download —— 文件下载（登录态；仅本人 artifact；回传二进制 attachment）
  if (method === 'GET' && (m = p.match(/^\/api\/files\/([^/]+)\/download$/))) {
    const artifactId = decodeURIComponent(m[1]);
    const access = authorizeArtifactRead(user, artifactId);
    if (!access.ok) {
      return send(403, { ok: false, code: 'FORBIDDEN', message: '无权下载该文件' }), true;
    }
    const downloadToken = url?.searchParams?.get('token') || '';
    if (downloadToken) {
      const verified = verifyArtifactDownloadToken(downloadToken, {
        artifactId,
        actorUserId: user.userid,
      });
      if (!verified.ok) {
        return send(403, { ok: false, code: 'FORBIDDEN', message: '下载凭证无效或已过期' }), true;
      }
    }
    const art = access.artifact;
    let buf;
    try { const fs = await import('node:fs'); buf = fs.readFileSync(art.storagePath); }
    catch { return send(404, { ok: false, code: 'NOT_FOUND', message: '文件实体缺失' }), true; }
    try {
      res.writeHead(200, {
        'Content-Type': art.mime || 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(art.filename || 'file')}`,
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
      });
      res.end(buf);
    } catch (e) { return send(500, { ok: false, code: 'IO_ERROR', message: String(e && e.message) }), true; }
    return true;
  }

  // ---------------------------------------------------------
  // POST /api/opportunity-intakes —— 生成接入草稿（不发号、不建档）
  // ---------------------------------------------------------
  if (method === 'POST' && p === '/api/opportunity-intakes') {
    const r = INTAKE.createIntakeDraft(user, intakeInput(body, requestIdFrom(req, body) || null));
    return reply(send, r), true;
  }

  // GET /api/opportunity-intakes/:draftId —— 草稿视图（先鉴权，再取裁剪视图 + 预填字段）
  // F02：先做归属/发起人/确认人鉴权，未授权→403/404（不泄露草稿存在/关键内容）。
  //       鉴权通过后才用 getIntakeView 补充预填 view/missing/people（getIntakeView 本身不裁权限）。
  if (method === 'GET' && (m = p.match(/^\/api\/opportunity-intakes\/([^/]+)$/))) {
    const draftId = decodeURIComponent(m[1]);
    const access = INTAKE.checkIntakeDraftAccess(draftId, user);
    if (!access.ok) {
      if (access.code === 'NOT_FOUND') {
        return send(404, { ok: false, code: 'NOT_FOUND', message: '草稿不存在' }), true;
      }
      // 未授权：不区分「存在/不存在」，统一 403，不暴露任何草稿内容
      return send(403, { ok: false, code: 'FORBIDDEN', message: '无权查看该草稿' }), true;
    }
    const v = INTAKE.getIntakeView(draftId);
    if (v && v.ok) return send(200, v), true;
    // 兜底：带 user 的权限裁剪版
    const r = INTAKE.getIntakeDraft(draftId, user);
    return reply(send, r), true;
  }

  // PATCH /api/opportunity-intakes/:draftId —— 补全/修改草稿受控字段（E07/E08）
  // 不信任 body.actor：操作人一律取会话 user；失败码由 reply→failToHttp 映射
  // F02：修改前先确认草稿归属/发起人/确认人权限（未授权→403/404，不泄露内容）。
  if (method === 'PATCH' && (m = p.match(/^\/api\/opportunity-intakes\/([^/]+)$/))) {
    const draftId = decodeURIComponent(m[1]);
    const access = INTAKE.checkIntakeDraftAccess(draftId, user);
    if (!access.ok) {
      if (access.code === 'NOT_FOUND') return send(404, { ok: false, code: 'NOT_FOUND', message: '草稿不存在' }), true;
      return send(403, { ok: false, code: 'FORBIDDEN', message: '无权修改该草稿' }), true;
    }
    const patch = intakePatchBody(body || {});
    if (body && body.expectedRevision != null) patch.expectedRevision = body.expectedRevision;
    const r = INTAKE.updateIntakeDraft(user, draftId, patch);
    return reply(send, r), true;
  }

  // POST /api/opportunity-intakes/:draftId/confirm —— 确认建档（发号 + 写 Twenty）
  if (method === 'POST' && (m = p.match(/^\/api\/opportunity-intakes\/([^/]+)\/confirm$/))) {
    const draftId = decodeURIComponent(m[1]);
    // F02：确认前先做发起人/确认人/管理员鉴权（不暴露非本人才看得见的草稿）
    const access = INTAKE.checkIntakeDraftAccess(draftId, user);
    if (!access.ok) {
      if (access.code === 'NOT_FOUND') return send(404, { ok: false, code: 'NOT_FOUND', message: '草稿不存在' }), true;
      return send(403, { ok: false, code: 'FORBIDDEN', message: '你不是该商机草稿的授权确认人' }), true;
    }
    const r = await INTAKE.confirmIntake(user, draftId, {
      revision: body.revision,
      requestId: body.requestId != null ? String(body.requestId) : null,
    });
    return reply(send, r), true;
  }

  // POST /api/opportunity-intakes/:draftId/submit-approval —— 发起人二次确认后提交审核
  if (method === 'POST' && (m = p.match(/^\/api\/opportunity-intakes\/([^/]+)\/submit-approval$/))) {
    const draftId = decodeURIComponent(m[1]);
    const access = INTAKE.checkIntakeDraftAccess(draftId, user);
    if (!access.ok) {
      if (access.code === 'NOT_FOUND') return send(404, { ok: false, code: 'NOT_FOUND', message: '草稿不存在' }), true;
      return send(403, { ok: false, code: 'FORBIDDEN', message: '无权提交该草稿' }), true;
    }
    const r = INTAKE.submitIntakeForApproval(user, draftId, {
      expectedRevision: body.expectedRevision ?? body.revision,
      approverUserid: body.approverUserid || null,
    });
    return reply(send, r), true;
  }

  // GET /api/opportunities/:id/profile —— 商机档案 + 成员（金额按权限裁剪）
  if (method === 'GET' && (m = p.match(/^\/api\/opportunities\/([^/]+)\/profile$/))) {
    const id = decodeURIComponent(m[1]);
    const profile = PROFILE.getProfile(id);
    if (!profile) return send(404, { ok: false, code: 'NOT_FOUND', message: '商机档案不存在' }), true;
    if (!canSeeOpportunityStrict(user, profile)) {
      return send(403, { ok: false, code: 'FORBIDDEN', message: '无权查看该商机' }), true;
    }
    const members = PROFILE.listMembers(profile.local_id || id);
    return send(200, { ok: true, profile: profileView(user, profile, members) }), true;
  }

  // ---------------------------------------------------------
  // 商机生命周期：统一审计、丢单/恢复幂等、只读阶段预检。
  // ---------------------------------------------------------
  if (method === 'GET' && (m = p.match(/^\/api\/opportunities\/([^/]+)\/history$/))) {
    const result = await SALES_ANALYTICS.listOpportunityAudit(
      user,
      decodeURIComponent(m[1]),
      { limit: url.searchParams.get('limit') },
    );
    reply(send, result);
    return true;
  }

  if (method === 'POST' && (m = p.match(/^\/api\/opportunities\/([^/]+)\/stage-preflight$/))) {
    const result = await STAGE_ACTION.preflightOpportunityStage(
      user,
      decodeURIComponent(m[1]),
      {
        toStage: body?.toStage,
        expectedFromStage: body?.expectedFromStage,
        proposedValues: body?.proposedValues,
      },
    );
    reply(send, result);
    return true;
  }

  if (method === 'POST' && (m = p.match(/^\/api\/opportunities\/([^/]+)\/lost$/))) {
    const request = requireRequestId(req, body);
    if (!request.ok) return reply(send, request), true;
    const result = await SALES_ANALYTICS.markLost(user, {
      opportunityId: decodeURIComponent(m[1]),
      reason: body?.reason,
      note: body?.note,
      lostDate: body?.lostDate,
      requestId: request.requestId,
    });
    return reply(send, result, {
      okCode: result?.replayed ? 200 : 201,
    }), true;
  }

  if (method === 'POST' && (m = p.match(/^\/api\/opportunities\/([^/]+)\/revive$/))) {
    const request = requireRequestId(req, body);
    if (!request.ok) return reply(send, request), true;
    const result = await SALES_ANALYTICS.reviveLost(user, {
      opportunityId: decodeURIComponent(m[1]),
      restoreStage: body?.restoreStage,
      note: body?.note,
      requestId: request.requestId,
    });
    return reply(send, result, {
      okCode: result?.replayed ? 200 : 201,
    }), true;
  }

  // ---------------------------------------------------------
  // 商机扁平维护（T4）：字段目录 / 字段值+可编辑 / 提案 / 确认
  // 说明：这些路径均在 `/api/opportunities/:id` 泛匹配（([^/]+)$ 详情）之前分派，
  //       且 server.js 先调用 handleServiceRoutes，命中即返回，不被 `/api/opportunities/(.+)` 吃掉。
  // ---------------------------------------------------------
  // GET /api/opportunity-fields —— 当前用户可读/可写字段目录（全局无对象范围）
  if (method === 'GET' && p === '/api/opportunity-fields') {
    const all = FD.getFields();
    const fields = all
      .filter((f) => roleReadable(user, f))
      .map((f) => fieldView(user, f, null));
    return send(200, { ok: true, fields }), true;
  }

  // GET /api/opportunities/:id/fields —— 字段值 + 可编辑 + 阶段缺失
  if (method === 'GET' && (m = p.match(/^\/api\/opportunities\/([^/]+)\/fields$/))) {
    const id = decodeURIComponent(m[1]);
    const ctx = await loadOpportunityContext(id);
    if (ctx.upstreamError) return send(502, { ok: false, code: 'UPSTREAM_ERROR', message: '读取商机上游失败：' + ctx.upstreamError }), true;
    if (ctx.invalidInput) return send(404, { ok: false, code: 'NOT_FOUND', message: '商机ID非法或不存在' }), true;
    if (!ctx.raw && !ctx.profile) {
      return send(404, { ok: false, code: 'NOT_FOUND', message: '商机不存在（无 Twenty 记录且无本地档案）' }), true;
    }
    if (!canSeeOpportunityStrict(user, ctx.raw || ctx.profile || { id })) {
      return send(403, { ok: false, code: 'FORBIDDEN', message: '无权查看该商机' }), true;
    }
    const all = FD.getFields();
    const effectiveUser = objectAdminUserForOpportunity(user, ctx.raw || ctx.opportunity);
    // 对象范围：先判断用户是否在该商机范围内（管理员全局；普通岗位需主维护/决策/协作）
    // 若既不在范围、又无任何可读字段——仍返回空视图，但 readonly/editable 按权限判定
    const { values, amountHidden } = collectValues(effectiveUser, all, ctx);
    const editable = FP.filterEditable(all, effectiveUser, { opportunity: ctx.opportunity, stage: ctx.stage });
    const readOnly = all
      .filter((f) => {
        const canR = FP.canRead(effectiveUser, f.key, { opportunity: ctx.opportunity });
        if (!canR.ok) return false; // 不可读字段不进 readOnly（直接隐藏）
        return !editable.includes(f.key); // 可读但不可写 → 只读
      })
      .map((f) => f.key);
    const gate = FP.stageGate(ctx.stage || 'LEAD', values);
    return send(200, {
      ok: true,
      values,
      editable,
      missingAtStage: gate.missing,
      stage: ctx.stage || null,
      readOnly,
      ...(amountHidden ? { amountHidden: true } : {}),
    }), true;
  }

  // POST /api/opportunities/:id/proposals —— 生成字段变更提案（不写正式值）
  if (method === 'POST' && (m = p.match(/^\/api\/opportunities\/([^/]+)\/proposals$/))) {
    const id = decodeURIComponent(m[1]);
    const ctx = await loadOpportunityContext(id);
    if (ctx.upstreamError) return send(502, { ok: false, code: 'UPSTREAM_ERROR', message: '读取商机上游失败：' + ctx.upstreamError }), true;
    if (ctx.invalidInput) return send(404, { ok: false, code: 'NOT_FOUND', message: '商机ID非法或不存在' }), true;
    if (!ctx.raw && !ctx.profile) {
      return send(404, { ok: false, code: 'NOT_FOUND', message: '商机不存在' }), true;
    }
    if (!canSeeOpportunityStrict(user, ctx.raw || ctx.profile || { id })) {
      return send(403, { ok: false, code: 'FORBIDDEN', message: '无权办理该商机' }), true;
    }
    const effectiveUser = objectAdminUserForOpportunity(user, ctx.raw || ctx.opportunity);
    const amountUnit = body.amountUnit === 'fen' ? 'fen' : 'yuan';
    const normalizeAmount = (value) => (
      value == null || value === ''
        ? value
        : Number(value) / 100
    );
    const changes = Array.isArray(body.changes)
      ? body.changes.map((c) => ({
          key: c.key,
          oldValue: c.key === 'amount' && amountUnit === 'fen'
            ? normalizeAmount(c.oldValue)
            : c.oldValue,
          newValue: c.key === 'amount' && amountUnit === 'fen'
            ? normalizeAmount(c.newValue)
            : c.newValue,
          evidence: c.evidence,
        }))
      : [];
    const r = OPP_PROPOSAL.proposeOpportunityChange(effectiveUser, {
      targetType: 'opportunity',
      targetId: id,
      opportunity: ctx.opportunity,
      stage: ctx.stage,
      changes,
      sourceMessageId: body.sourceMessageId != null ? String(body.sourceMessageId) : undefined,
      requestId: requestIdFrom(req, body) || null,
      channel: body.channel || 'web',
      currentValues: body.currentValues && typeof body.currentValues === 'object' ? body.currentValues : undefined,
    });
    if (!r.ok) return send(failToHttp(r.code), r), true;
    return send(200, {
      ok: true,
      draftId: r.draftId,
      revision: r.revision,
      payloadHash: r.payloadHash,
      status: r.status,
      proposed: r.proposed,
      missingAtTargetStage: r.missingAtTargetStage,
      unevaluable: r.unevaluable,
      replayed: r.replayed === true,
    }), true;
  }

  // POST /api/opportunities/:id/proposals/:draftId/confirm —— 确认提案（写正式值 + 审计）
  if (method === 'POST' && (m = p.match(/^\/api\/opportunities\/([^/]+)\/proposals\/([^/]+)\/confirm$/))) {
    const id = decodeURIComponent(m[1]);
    const draftId = decodeURIComponent(m[2]);
    const ctx = await loadOpportunityContext(id);
    if (ctx.upstreamError) return send(502, { ok: false, code: 'UPSTREAM_ERROR', message: '读取商机上游失败：' + ctx.upstreamError }), true;
    if (ctx.invalidInput) return send(404, { ok: false, code: 'NOT_FOUND', message: '商机ID非法或不存在' }), true;
    // 失败码映射：FORBIDDEN/FIELD_FORBIDDEN/CONFIRMER_FORBIDDEN→403；STALE_→409；NOT_FOUND/NO_→404；其余 400
    const effectiveUser = objectAdminUserForOpportunity(user, ctx.raw || ctx.opportunity);
    const r = await OPP_PROPOSAL.confirmProposal(effectiveUser, draftId, {
      revision: body.revision,
      requestId: body.requestId != null ? String(body.requestId) : null,
      opportunity: ctx.opportunity,
      stage: ctx.stage,
    });
    if (!r.ok) {
      // 确认阶段的 FIELD_FORBIDDEN（确认人不在对象范围/无写角色）语义为授权失败 → 403；
      // 其余仍按 failToHttp（UNKNOWN_FIELD/BAD_ENUM→400、STALE_*→409、NO_*/NOT_FOUND→404）。
      const status = (r.code === 'FIELD_FORBIDDEN') ? 403 : failToHttp(r.code);
      return send(status, r), true;
    }
    const status = r.status || 'SUCCEEDED';
    if (status === 'FAILED') {
      // 失败不伪装成功：200 + ok:false + status=FAILED（无 4xx 对应码，保持前端可读 executionList）
      return send(200, { ok: false, status, draftId, results: r.results, auditId: r.auditId }), true;
    }
    return send(200, {
      ok: true,
      status,
      partial: status === 'PARTIAL',
      draftId,
      results: r.results,
      auditId: r.auditId,
      executedCount: r.executedCount,
      totalCount: r.totalCount,
    }), true;
  }

  // ---------------------------------------------------------
  // POST /api/opportunities/:id/assignment-drafts —— 人员变更草稿
  //   先草稿、后确认（网页编辑同此路径），不直接 setMembers
  // ---------------------------------------------------------
  if (method === 'POST' && (m = p.match(/^\/api\/opportunities\/([^/]+)\/assignment-drafts$/))) {
    const id = decodeURIComponent(m[1]);
    const targetCtx = await loadOpportunityContext(id);
    if (targetCtx.upstreamError) {
      return send(502, { ok: false, code: 'UPSTREAM_ERROR', message: '读取商机上游失败' }), true;
    }
    if (!targetCtx.raw && !targetCtx.profile) {
      return send(404, { ok: false, code: 'NOT_FOUND', message: '商机不存在' }), true;
    }
    if (!canSeeOpportunityStrict(user, targetCtx.raw || { id })) {
      return send(403, { ok: false, code: 'FORBIDDEN', message: '无权调整该商机人员' }), true;
    }
    const effectiveUser = objectAdminUserForOpportunity(user, targetCtx.raw || targetCtx.opportunity);
    if (!AUTHZ.canDoAction(effectiveUser, 'opportunity.manage')) {
      return send(403, { ok: false, code: 'FORBIDDEN', message: '无商机人员管理权限' }), true;
    }
    // 校验人员合法性（不落库，仅预检），非法 → OWNER_UNVERIFIED → 400
    const items = [];
    const pushItem = (field, newValue) => {
      if (newValue == null || newValue === '') return;
      items.push({ field, oldValue: null, newValue: typeof newValue === 'object' ? JSON.stringify(newValue) : newValue, op: 'opportunity.manage' });
    };
    pushItem('maintenanceOwnerUserid', body.maintenanceOwnerUserid);
    pushItem('decisionOwnerUserid', body.decisionOwnerUserid);
    if (Array.isArray(body.collaboratorUserids) && body.collaboratorUserids.length) {
      pushItem('collaboratorUserids', body.collaboratorUserids.map(String));
    }
    if (body.roleSlots && typeof body.roleSlots === 'object') pushItem('roleSlots', body.roleSlots);
    if (items.length === 0) {
      return send(400, { ok: false, code: 'NO_ITEMS', message: '未提交任何人员变更' }), true;
    }
    // 预检人员（复用 verifyOwnerUserid 语义，通过 setMembers 的校验前置一次空写不可行，
    // 故在此直接校验，避免建出无法确认的草稿）
    const bad = [];
    const checkU = (uid2, label) => {
      if (!uid2) return;
      const v = PROFILE.verifyOwnerUserid(String(uid2));
      if (!v.ok) bad.push({ userid: uid2, reason: v.reason, field: label });
    };
    checkU(body.maintenanceOwnerUserid, 'maintenanceOwnerUserid');
    checkU(body.decisionOwnerUserid, 'decisionOwnerUserid');
    for (const u of body.collaboratorUserids || []) checkU(u, 'collaboratorUserids');
    for (const [role, u] of Object.entries(body.roleSlots || {})) if (u) checkU(u, `roleSlots.${role}`);
    if (bad.length) {
      return send(400, { ok: false, code: 'OWNER_UNVERIFIED', message: '存在未认证/未登记人员，不能作为可执行负责人', unverified: bad }), true;
    }

    const created = CD.createDraft(user, {
      channelType: 'web', channelId: body.channelId || null,
      targetType: 'opportunity_assignment', targetId: id, items,
      requestId: requestIdFrom(req, body) || null,
    });
    if (!created.ok) return reply(send, created), true;

    // 决策负责人 → 提交给其确认；若档案无决策负责人，则提交给当前发起人（管理员可确认）
    const profile = targetCtx.profile || PROFILE.getProfile(id);
    const decisionUserId = (profile && profile.decision_owner_userid)
      || (profile && profile.maintenance_owner_userid)
      || (isGlobalVisibilityUser(user) ? user.userid : null);
    let revision = created.revision;
    let status = created.status;
    if (decisionUserId) {
      const sub = CD.submitForConfirm(user, created.id, { confirmers: [{ userid: String(decisionUserId), scope: [] }] });
      if (sub.ok) { revision = sub.revision ?? revision; status = sub.status || 'PENDING_CONFIRM'; }
    }
    return send(200, { ok: true, draftId: created.id, revision, payloadHash: created.payloadHash, status, submittedTo: decisionUserId }), true;
  }

  // ---------------------------------------------------------
  // 合同：创建 / 列表 / 核验
  // ---------------------------------------------------------
  // GET /api/contract-parties —— 按客户对象权限查询可选择的签约主体。
  // 只接受具名查询参数，不把 URL 或数据库透传字段拼入返回。
  if (method === 'GET' && p === '/api/contract-parties') {
    const result = await CONTRACT_PARTIES.listContractParties(user, {
      customerId: url.searchParams.get('customerId'),
      companyId: url.searchParams.get('companyId'),
      accountId: url.searchParams.get('accountId'),
      projectCompanyId: url.searchParams.get('projectCompanyId'),
      selectedEntityId: url.searchParams.get('selectedEntityId'),
      q: url.searchParams.get('q'),
      page: url.searchParams.get('page'),
      pageSize: url.searchParams.get('pageSize'),
    });
    return reply(send, result), true;
  }

  // POST /api/finance/contracts —— 不依赖项目的合同草稿，也必须绑定真实附件
  if (method === 'POST' && p === '/api/finance/contracts') {
    if (!AUTHZ.canDoAction(user, 'finance.record') && Number(user?.level || 0) < 100) {
      return reply(send, { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员可登记合同' }), true;
    }
    const request = requireRequestId(req, body);
    if (!request.ok) return reply(send, request), true;
    const projectId = body.projectId ? String(body.projectId) : null;
    let project = null;
    if (projectId) {
      try {
        project = projectWithLocalMembers(await getProjectById(projectId), projectId);
      } catch (error) {
        return reply(send, projectLoadFailure(error)), true;
      }
      if (!project) {
        return reply(send, { ok: false, code: 'NO_PROJECT', message: '关联项目不存在或不可读' }), true;
      }
      if (!canAccessProjectObject(user, project)) {
        return reply(send, { ok: false, code: 'FORBIDDEN', message: '无权把合同关联到该项目' }), true;
      }
    }
    const customerId = body.customerId || project?.company?.id || null;
    const party = await requireValidContractParty(user, {
      customerId,
      accountId: body.accountId || null,
      companyId: body.companyId || project?.company?.id || null,
      entityId: body.entityId,
      project,
    });
    if (!party.ok) return reply(send, party), true;
    const opportunity = await validateContractOpportunity(user, {
      opportunityId: body.opportunityId,
      project,
      party: party.party,
      customerId,
    });
    if (!opportunity.ok) return reply(send, opportunity), true;
    const attachmentId = body.attachmentFileId || body.attachmentId;
    const access = requireContractAttachment(user, attachmentId, { projectId });
    if (!access.ok) return reply(send, access), true;
    const r = FL.createContractDraft(user, {
      projectId,
      projectNumber: body.projectNumber || project?.projectNumber || null,
      customer: body.customer || party.party.customerName || project?.company?.name || null,
      customerId: party.party.customerId,
      opportunityId: body.opportunityId || null,
      entityId: party.party.entityId,
      contractNo: body.contractNo,
      amountYuan: body.amountYuan != null
        ? body.amountYuan
        : (body.amountFen != null ? Number(body.amountFen) / 100 : undefined),
      taxMode: body.taxMode,
      terms: body.terms,
      attachmentFileId: access.asset.id,
      requestId: request.requestId,
    });
    return reply(send, r, { okCode: r?.replayed ? 200 : 201 }), true;
  }
  // POST /api/projects/:id/contracts
  if (method === 'POST' && (m = p.match(/^\/api\/projects\/([^/]+)\/contracts$/))) {
    if (!AUTHZ.canDoAction(user, 'finance.record') && Number(user?.level || 0) < 100) {
      return reply(send, { ok: false, code: 'FORBIDDEN', message: '仅财务/管理员可登记合同' }), true;
    }
    const pid = decodeURIComponent(m[1]);
    const request = requireRequestId(req, body);
    if (!request.ok) return reply(send, request), true;
    let project = null;
    try {
      project = projectWithLocalMembers(await getProjectById(pid), pid);
    } catch (error) {
      return reply(send, projectLoadFailure(error)), true;
    }
    if (!project) return reply(send, {
      ok: false,
      code: 'NO_PROJECT',
      message: '项目不存在或不可读',
    }), true;
    if (!canAccessProjectObject(user, project)) {
      return reply(send, { ok: false, code: 'FORBIDDEN', message: '无权访问该项目' }), true;
    }
    const customerId = body.customerId || project.company?.id || null;
    const party = await requireValidContractParty(user, {
      customerId,
      accountId: body.accountId || null,
      companyId: body.companyId || project?.company?.id || null,
      entityId: body.entityId,
      project,
    });
    if (!party.ok) return reply(send, party), true;
    const opportunity = await validateContractOpportunity(user, {
      opportunityId: body.opportunityId,
      project,
      party: party.party,
      customerId,
    });
    if (!opportunity.ok) return reply(send, opportunity), true;
    const attachmentId = body.attachmentFileId || body.attachmentId;
    const access = requireContractAttachment(user, attachmentId, { projectId: pid });
    if (!access.ok) return reply(send, access), true;
    const r = FL.createContractDraft(user, {
      projectId: pid,
      projectNumber: body.projectNumber || project?.projectNumber || null,
      customer: body.customer || party.party.customerName || project?.company?.name || null,
      customerId: party.party.customerId,
      opportunityId: body.opportunityId || null,
      entityId: party.party.entityId,
      contractNo: body.contractNo,
      amountYuan: body.amountYuan != null ? body.amountYuan : (body.amountFen != null ? Number(body.amountFen) / 100 : undefined),
      taxMode: body.taxMode,
      terms: body.terms,
      attachmentFileId: access.asset.id,
      requestId: request.requestId,
    });
    // createContractDraft 不写 signedAt/effective*（核验时补）；返回草稿 id
    return reply(send, r, { okCode: r?.replayed ? 200 : 201 }), true;
  }
  // GET /api/projects/:id/contracts
  if (method === 'GET' && (m = p.match(/^\/api\/projects\/([^/]+)\/contracts$/))) {
    const pid = decodeURIComponent(m[1]);
    let project = null;
    try {
      project = projectWithLocalMembers(await getProjectById(pid), pid);
    } catch (error) {
      return reply(send, projectLoadFailure(error)), true;
    }
    if (!project) {
      return reply(send, { ok: false, code: 'NO_PROJECT', message: '项目不存在或不可读' }), true;
    }
    if (!canReadContractsForProject(user, project)) {
      return reply(send, { ok: false, code: 'FORBIDDEN', message: '无权查看该项目合同' }), true;
    }
    const rows = FL.listContractsByProject(pid);
    return send(200, { ok: true, contracts: rows.map((c) => contractView(user, c)) }), true;
  }
  // PATCH /api/contracts/:id —— 编辑合同；附件以外的字段变更同样版本化
  if (method === 'PATCH' && (m = p.match(/^\/api\/contracts\/([^/]+)$/))) {
    const cid = decodeURIComponent(m[1]);
    const request = requireRequestId(req, body);
    if (!request.ok) return reply(send, request), true;
    const revision = requireExpectedRevision(body);
    if (!revision.ok) return reply(send, revision), true;
    const before = FL.getContract(cid);
    if (!before) return reply(send, { ok: false, code: 'NO_CONTRACT', message: '合同不存在' }), true;
    let project = null;
    if (before.project_id) {
      try {
        project = projectWithLocalMembers(
          await getProjectById(before.project_id),
          before.project_id,
        );
      } catch (error) {
        return reply(send, projectLoadFailure(error)), true;
      }
      if (!project) {
        return reply(send, { ok: false, code: 'NO_PROJECT', message: '关联项目不存在或不可读' }), true;
      }
      if (!canAccessProjectObject(user, project)) {
        return reply(send, { ok: false, code: 'FORBIDDEN', message: '无权编辑该项目合同' }), true;
      }
    }
    const customerId = body.customerId ?? before.customer_id;
    const party = await requireValidContractParty(user, {
      customerId,
      accountId: body.accountId || null,
      companyId: body.companyId || project?.company?.id || null,
      entityId: body.entityId ?? before.entity_id,
      project,
    });
    if (!party.ok) return reply(send, party), true;
    const opportunityId = body.opportunityId ?? before.opportunity_id;
    const opportunity = await validateContractOpportunity(user, {
      opportunityId,
      project,
      party: party.party,
      customerId,
    });
    if (!opportunity.ok) return reply(send, opportunity), true;
    const currentAttachment = before.attachment_id;
    const currentAccess = requireContractAttachment(user, currentAttachment, {
      projectId: before.project_id,
      contractId: cid,
    });
    if (!currentAccess.ok) return reply(send, currentAccess), true;
    const nextAttachment = body.attachmentFileId || body.attachmentId || null;
    const nextAccess = nextAttachment
      ? requireContractAttachment(user, nextAttachment, {
        projectId: before.project_id,
        contractId: cid,
      })
      : null;
    if (nextAccess && !nextAccess.ok) return reply(send, nextAccess), true;
    const r = FL.updateContractDraft(user, cid, {
      ...body,
      customer: body.customer || party.party.customerName || before.customer || null,
      customerId: party.party.customerId,
      opportunityId: opportunityId || null,
      entityId: party.party.entityId,
      requestId: request.requestId,
      expectedRevision: revision.revision,
      attachmentFileId: nextAccess?.asset?.id || null,
    });
    return reply(send, r), true;
  }
  // POST /api/contracts/:id/attachments —— 新附件版本并触发重新核验
  if (method === 'POST' && (m = p.match(/^\/api\/contracts\/([^/]+)\/attachments$/))) {
    const cid = decodeURIComponent(m[1]);
    const request = requireRequestId(req, body);
    if (!request.ok) return reply(send, request), true;
    const revision = requireExpectedRevision(body);
    if (!revision.ok) return reply(send, revision), true;
    const before = FL.getContract(cid);
    if (!before) return reply(send, { ok: false, code: 'NO_CONTRACT', message: '合同不存在' }), true;
    const attachmentId = body.attachmentFileId || body.attachmentId;
    const access = requireContractAttachment(user, attachmentId, {
      projectId: before.project_id,
      contractId: cid,
    });
    if (!access.ok) return reply(send, access), true;
    const r = FL.attachContractFile(user, cid, {
      attachmentFileId: access.asset.id,
      expectedRevision: revision.revision,
      requestId: request.requestId,
      changeReason: body.changeReason,
    });
    return reply(send, r, { okCode: r?.replayed ? 200 : 201 }), true;
  }
  // GET /api/contracts/:id/attachments
  if (method === 'GET' && (m = p.match(/^\/api\/contracts\/([^/]+)\/attachments$/))) {
    return reply(send, FL.listContractAttachments(user, decodeURIComponent(m[1]))), true;
  }
  // GET /api/contracts/:id/history
  if (method === 'GET' && (m = p.match(/^\/api\/contracts\/([^/]+)\/history$/))) {
    return reply(send, FL.listContractEvents(user, decodeURIComponent(m[1]))), true;
  }
  // GET /api/contracts/:id —— 合同详情（资料/附件/回款/到账/核销/发票/历史）
  if (method === 'GET' && (m = p.match(/^\/api\/contracts\/([^/]+)$/))) {
    const cid = decodeURIComponent(m[1]);
    const detail = FL.getContractDetail(user, cid);
    if (!detail.ok) return reply(send, detail), true;
    return send(200, {
      ok: true,
      contract: contractView(user, detail.contract),
      attachments: detail.attachments,
      events: detail.events,
      receivables: detail.receivables,
      invoices: detail.invoices,
      receipts: detail.receipts,
      allocations: detail.allocations,
      summary: detail.summary,
      partial: detail.partial,
    }), true;
  }
  // POST /api/contracts/:id/verification-drafts —— 仅提交核验（进入待核验 PENDING_REVIEW，不更新正式状态）
  if (method === 'POST' && (m = p.match(/^\/api\/contracts\/([^/]+)\/verification-drafts$/))) {
    const cid = decodeURIComponent(m[1]);
    const request = requireRequestId(req, body);
    if (!request.ok) return reply(send, request), true;
    const revision = requireExpectedRevision(body);
    if (!revision.ok) return reply(send, revision), true;
    const current = FL.getContract(cid);
    if (!current) return reply(send, { ok: false, code: 'NO_CONTRACT', message: '合同不存在' }), true;
    const attachment = requireContractAttachment(user, current.attachment_id, {
      projectId: current.project_id,
      contractId: cid,
    });
    if (!attachment.ok) return reply(send, attachment), true;
    const sub = FL.submitForVerification(user, cid, {
      expectedRevision: revision.revision,
      requestId: request.requestId,
    });
    return reply(send, sub), true;
  }
  // POST /api/contracts/:id/verify —— 授权核验通过（更新正式状态为 VERIFIED，需证据）
  if (method === 'POST' && (m = p.match(/^\/api\/contracts\/([^/]+)\/verify$/))) {
    const cid = decodeURIComponent(m[1]);
    const request = requireRequestId(req, body);
    if (!request.ok) return reply(send, request), true;
    const revision = requireExpectedRevision(body);
    if (!revision.ok) return reply(send, revision), true;
    const before = FL.getContract(cid);
    if (!before) return reply(send, { ok: false, code: 'NO_CONTRACT', message: '合同不存在' }), true;
    let project = null;
    if (before.project_id) {
      try {
        project = await getProjectById(before.project_id);
      } catch (error) {
        return reply(send, {
          ok: false,
          code: 'REMOTE_FAILED',
          message: error.message || '项目读取失败',
        }), true;
      }
    }
    const party = await requireValidContractParty(user, {
      customerId: before.customer_id,
      companyId: project?.company?.id || null,
      entityId: body.entityId || before.entity_id,
      project,
    });
    if (!party.ok) return reply(send, party), true;
    const attachmentId = body.attachmentId || before.attachment_id;
    const attachment = requireContractAttachment(user, attachmentId, {
      projectId: before.project_id,
      contractId: cid,
    });
    if (!attachment.ok) return reply(send, attachment), true;
    let expectedRevision = revision.revision;
    if (['DRAFT', 'REJECTED', 'LEGACY_UNVERIFIED'].includes(before.verification_status)) {
      const sub = FL.submitForVerification(user, cid, {
        expectedRevision,
        requestId: `${request.requestId}:submit`,
      });
      if (!sub.ok) return reply(send, sub), true;
      expectedRevision = FL.getContract(cid)?.revision;
    }
    const r = FL.verifyContract(user, cid, {
      evidence: body.evidence,
      attachmentId: attachment.asset.id,
      signedAt: body.signedAt,
      effectiveFrom: body.effectiveFrom,
      effectiveTo: body.effectiveTo,
      noExpiry: body.noExpiry,
      entityId: body.entityId,
      expectedRevision,
      requestId: request.requestId,
    });
    return reply(send, r), true;
  }
  // POST /api/contracts/:id/reject —— 核验驳回，原因必填
  if (method === 'POST' && (m = p.match(/^\/api\/contracts\/([^/]+)\/reject$/))) {
    const request = requireRequestId(req, body);
    if (!request.ok) return reply(send, request), true;
    const revision = requireExpectedRevision(body);
    if (!revision.ok) return reply(send, revision), true;
    const r = FL.rejectContract(user, decodeURIComponent(m[1]), body.reason, {
      expectedRevision: revision.revision,
      requestId: request.requestId,
    });
    return reply(send, r), true;
  }
  // POST /api/contracts/:id/void —— 作废，原因必填
  if (method === 'POST' && (m = p.match(/^\/api\/contracts\/([^/]+)\/void$/))) {
    const request = requireRequestId(req, body);
    if (!request.ok) return reply(send, request), true;
    const revision = requireExpectedRevision(body);
    if (!revision.ok) return reply(send, revision), true;
    if (!String(body.reason || '').trim()) {
      return reply(send, { ok: false, code: 'REASON_REQUIRED', message: '作废合同必须填写原因' }), true;
    }
    const r = FL.voidContract(user, decodeURIComponent(m[1]), body.reason, {
      expectedRevision: revision.revision,
      requestId: request.requestId,
    });
    return reply(send, r), true;
  }
  // POST /api/contracts/:id/expire —— 置过期
  if (method === 'POST' && (m = p.match(/^\/api\/contracts\/([^/]+)\/expire$/))) {
    const request = requireRequestId(req, body);
    if (!request.ok) return reply(send, request), true;
    const revision = requireExpectedRevision(body);
    if (!revision.ok) return reply(send, revision), true;
    const r = FL.expireContract(user, decodeURIComponent(m[1]), body.reason || '', {
      expectedRevision: revision.revision,
      requestId: request.requestId,
    });
    return reply(send, r), true;
  }
  // 财务写入在此统一映射业务错误码并透传 requestId；不得落到旧路由的 200 兜底。
  if (method === 'POST' && p === '/api/finance/receipts/preview') {
    const r = FL.previewReceipt(user, {
      contractId: body.contractId,
      amountYuan: body.amountYuan != null
        ? body.amountYuan
        : (body.amountFen != null ? Number(body.amountFen) / 100 : undefined),
    });
    return reply(send, r), true;
  }
  if (method === 'POST' && p === '/api/finance/allocations/preview') {
    const r = FL.previewAllocation(user, {
      receiptId: body.receiptId,
      receivableId: body.receivableId,
      amountYuan: body.amountYuan != null
        ? body.amountYuan
        : (body.amountFen != null ? Number(body.amountFen) / 100 : undefined),
    });
    return reply(send, r), true;
  }
  if (method === 'POST' && p === '/api/finance/receivables') {
    const request = requireRequestId(req, body);
    if (!request.ok) return reply(send, request), true;
    const r = FL.addReceivable(user, body.contractId, {
      seq: body.seq,
      condition: body.condition,
      amountYuan: body.amountYuan != null ? body.amountYuan : (body.amountFen != null ? Number(body.amountFen) / 100 : undefined),
      dueDate: body.dueDate,
      requestId: request.requestId,
    });
    return reply(send, r), true;
  }
  if (method === 'POST' && p === '/api/finance/invoices') {
    const request = requireRequestId(req, body);
    if (!request.ok) return reply(send, request), true;
    const r = FL.addInvoice(user, {
      contractId: body.contractId,
      receivableId: body.receivableId,
      invoiceNo: body.invoiceNo,
      amountYuan: body.amountYuan != null ? body.amountYuan : (body.amountFen != null ? Number(body.amountFen) / 100 : undefined),
      date: body.date,
      evidence: body.evidence,
      requestId: request.requestId,
    });
    return reply(send, r), true;
  }
  if (method === 'POST' && p === '/api/finance/receipts') {
    const request = requireRequestId(req, body);
    if (!request.ok) return reply(send, request), true;
    const r = FL.addReceipt(user, {
      contractId: body.contractId,
      amountYuan: body.amountYuan != null ? body.amountYuan : (body.amountFen != null ? Number(body.amountFen) / 100 : undefined),
      receivedDate: body.receivedDate,
      payer: body.payer,
      evidence: body.evidence,
      requestId: request.requestId,
    });
    return reply(send, r), true;
  }
  if (method === 'POST' && p === '/api/finance/allocations') {
    const request = requireRequestId(req, body);
    if (!request.ok) return reply(send, request), true;
    const r = FL.allocate(user, {
      receiptId: body.receiptId,
      receivableId: body.receivableId,
      amountYuan: body.amountYuan != null ? body.amountYuan : (body.amountFen != null ? Number(body.amountFen) / 100 : undefined),
      requestId: request.requestId,
    });
    return reply(send, r), true;
  }

  // ---------------------------------------------------------
  // 实施门禁 / 启动
  // ---------------------------------------------------------
  // 统一按 ID 精确加载项目（含鉴权）；不信任请求体中的 project，避免主体/负责人判断不完整
  const loadProjectForGate = async (pid) => {
    let project = null;
    try { project = await getProjectById(pid); } catch (e) { project = null; }
    return project;
  };
  // GET /api/projects/:id/implementation-gate
  if (method === 'GET' && (m = p.match(/^\/api\/projects\/([^/]+)\/implementation-gate$/))) {
    const pid = decodeURIComponent(m[1]);
    const project = await loadProjectForGate(pid);
    if (!project) return send(404, { ok: false, code: 'NOT_FOUND', message: '项目不存在或上游不可读' }), true;
    const gate = GATE.check(user, pid, GATE.IMPLEMENT_ACTIONS.START, { project });
    return send(200, gate), true;
  }
  // POST /api/projects/:id/start-drafts —— 生成启动草稿（目标=项目，字段=start_implementation）
  if (method === 'POST' && (m = p.match(/^\/api\/projects\/([^/]+)\/start-drafts$/))) {
    const pid = decodeURIComponent(m[1]);
    const project = await loadProjectForGate(pid);
    if (!project) return send(404, { ok: false, code: 'NOT_FOUND', message: '项目不存在或上游不可读' }), true;
    if (!AUTHZ.canAccessProject(user, project, { stageRoles: true }) && Number(user.level || 0) < 100) {
      return send(403, { ok: false, code: 'FORBIDDEN', message: '无权访问该项目或发起启动实施' }), true;
    }
    if (!AUTHZ.canDoAction(user, 'project.advance') && Number(user.level || 0) < 100) {
      return send(403, { ok: false, code: 'FORBIDDEN', message: '无权发起启动实施' }), true;
    }
    const created = CD.createDraftWithVerifiedTarget(user, {
      channelType: 'web', channelId: body.channelId || null,
      targetType: 'project', targetId: pid,
      items: [{ field: 'start_implementation', oldValue: null, newValue: body.contractId || null, op: 'project.advance' }],
      requestId: requestIdFrom(req, body) || null,
    });
    if (!created.ok) return reply(send, created), true;
    const sub = CD.submitForConfirm(user, created.id, { confirmers: [{ role: 'admin' }] });
    return send(200, {
      ok: true, draftId: created.id, revision: sub.ok ? (sub.revision ?? created.revision) : created.revision,
      status: sub.ok ? (sub.status || 'PENDING_CONFIRM') : created.status,
    }), true;
  }
  // POST /api/projects/:id/start-implementation —— 直接启动（负责人确认）
  if (method === 'POST' && (m = p.match(/^\/api\/projects\/([^/]+)\/start-implementation$/))) {
    const pid = decodeURIComponent(m[1]);
    const project = await loadProjectForGate(pid);
    if (!project) return send(404, { ok: false, code: 'NOT_FOUND', message: '项目不存在或上游不可读' }), true;
    const r = GATE.startImplementation(user, pid, {
      requestId: body.requestId != null ? String(body.requestId) : null,
      expectedRevision: body.expectedRevision,
      contractId: body.contractId || undefined,
      project,
    });
    if (r && r.ok) return send(200, r), true;
    return send(failToHttp(r && r.code), r || { ok: false, code: 'UNKNOWN' }), true;
  }
  // GET /api/projects/:id/execution —— 执行态
  if (method === 'GET' && (m = p.match(/^\/api\/projects\/([^/]+)\/execution$/))) {
    const pid = decodeURIComponent(m[1]);
    let project = null;
    try {
      project = projectWithLocalMembers(await getProjectById(pid), pid);
    } catch (error) {
      return reply(send, projectLoadFailure(error)), true;
    }
    if (!project) {
      return reply(send, { ok: false, code: 'NO_PROJECT', message: '项目不存在或上游不可读' }), true;
    }
    if (!canAccessProjectObject(user, project)) {
      return reply(send, { ok: false, code: 'FORBIDDEN', message: '无权查看该项目执行态' }), true;
    }
    const row = EXEC.getExecution(pid);
    return send(200, { ok: true, execution: row }), true;
  }

  // ---------------------------------------------------------
  // 兼容：执行已确认的变更草稿（供前端/白名单动作直接调用）
  //   POST /api/change-drafts/:id/execute —— 复用 changeExecutor（见 changeExecutor.js）
  //   注：既有 /api/change-drafts/:id/confirm 已内联执行；此路由保留薄入口。
  // ---------------------------------------------------------
  if (method === 'POST' && (m = p.match(/^\/api\/change-drafts\/([^/]+)\/execute$/))) {
    const id = decodeURIComponent(m[1]);
    const conf = CD.confirm(user, id, {
      revision: body.revision,
      itemIds: Array.isArray(body.itemIds) ? body.itemIds : null,
      requestId: body.requestId != null ? String(body.requestId) : null,
      expectedPayloadHash: body.expectedPayloadHash,
    });
    if (!conf.ok) return reply(send, conf), true;
    if (
      conf.replayed
      && ['EXECUTING', 'SUCCEEDED', 'PARTIAL', 'UNKNOWN', 'FAILED'].includes(conf.status)
    ) {
      const status = conf.status;
      return sendExecutionResponse(send, {
        id,
        status,
        results: conf.results || [],
        ok: !['FAILED', 'PARTIAL', 'UNKNOWN'].includes(status),
        replayed: true,
      }), true;
    }
    const { executeConfirmedDraft } = await import('../src/core/collab/changeExecutor.js');
    const exec = await executeConfirmedDraft(user, id, conf.executionList || []);
    return sendExecutionResponse(send, {
      id,
      status: exec.draftStatus,
      results: exec.results || [],
      ...(exec.ok === false ? { ok: false, code: exec.code } : {}),
    }), true;
  }

  // ---------------------------------------------------------
  // 阶段责任与交接机制（stageHandoff）
  //   仅做「参数整形 + 调服务层 + 失败码→HTTP」；身份一律用会话 user（不信任 body.actor）。
  //   getResponsibility / previewHandoff 只读不写；commitHandoff 为 async，必须 await。
  //   失败码走 failToHttp：FORBIDDEN→403、NOT_FOUND/NO_*→404、STALE_*/CONFLICT/BAD_STATE→409、
  //     TARGET_UNVERIFIED/CANDIDATE_REQUIRED/REASON_REQUIRED/BAD_ARGS→400；
  //     NEEDS_RECONCILIATION 明确映射（远端写入结果不确定 → 202，供前端核对，绝不伪装成功）。
  // ---------------------------------------------------------
  const handoffStatus = (code) => {
    if (code === 'NEEDS_RECONCILIATION') return 202;
    return failToHttp(code);
  };
  const replyHandoff = (r, okCode = 200) => {
    if (r && r.ok) return send(okCode, r);
    return send(handoffStatus(r && r.code), r || { ok: false, code: 'UNKNOWN' });
  };

  // GET /api/stage-responsibility?objectType=&objectId= —— 责任聚合读模型（只读，按权限裁剪）
  if (method === 'GET' && p === '/api/stage-responsibility') {
    const r = SH.getResponsibility(user, {
      objectType: url.searchParams.get('objectType') || '',
      objectId: url.searchParams.get('objectId') || '',
    });
    return replyHandoff(r), true;
  }

  // GET /api/stage-responsibility-history?objectType=&objectId= —— 交接历史（时间线）
  if (method === 'GET' && p === '/api/stage-responsibility-history') {
    const r = SH.listHandoffHistory(user, {
      objectType: url.searchParams.get('objectType') || '',
      objectId: url.searchParams.get('objectId') || '',
    });
    return replyHandoff(r), true;
  }

  // GET /api/rules/stage-assignments —— 阶段分工规则（只读；P38 展示）
  if (method === 'GET' && p === '/api/rules/stage-assignments') {
    if (!['admin'].includes(user.roleCode) && Number(user.level || 0) < 100) return send(403, { ok: false, code: 'FORBIDDEN', message: '仅管理员' }), true;
    const { ensureCollab } = await import('../src/core/collab/schema.js');
    let rows = [];
    try { rows = ensureCollab().prepare('SELECT * FROM assignment_rules WHERE enabled=1 ORDER BY priority DESC').all(); } catch { rows = []; }
    const oppStages = ['LEAD', 'CONTACTED', 'QUALIFIED', 'PROPOSAL', 'NEGOTIATION', 'SIGNED', 'LOST', 'CLOSED'];
    const projStages = ['DRAFT', 'COLLECTING', 'PROPOSAL', 'REVIEW', 'REVISION', 'QUOTING', 'NEGOTIATION', 'DELIVERING', 'ACCEPTANCE', 'DONE', 'CLOSED'];
    const builtin = [];
    for (const s of oppStages) { const x = SH.suggestStageOwnerRole('opportunity', s); builtin.push({ objectType: 'opportunity', stage: s, slots: x.slots, source: x.source }); }
    for (const s of projStages) { const x = SH.suggestStageOwnerRole('project', s); builtin.push({ objectType: 'project', stage: s, slots: x.slots, source: x.source }); }
    // 组装给前端展示的行：优先已发布规则；无则用内置默认（建议主办来源/批准人/超时/版本）
    const viewRows = rows.length
      ? rows.map((x) => ({ objectType: x.flow_type === 'project' ? 'project' : 'opportunity', stage: x.to_stage || x.from_stage || '', roleSelector: x.role_selector || '', approverAction: x.approver_action || '', dueHours: x.due_hours || '', version: x.version || '' }))
      : builtin.map((b) => ({ objectType: b.objectType, stage: b.stage, roleSelector: (b.slots || []).join('/'), approverAction: '按阶段规则', dueHours: '', version: '内置默认' }));
    return send(200, { ok: true, rows: viewRows, source: rows.length ? '已发布规则' : '内置默认（管理员可在阶段分工配置中覆盖）', rules: rows, builtinDefaults: builtin }), true;
  }

  // POST /api/stage-handoffs/preview —— 预览交接（只读，不写正式）
  if (method === 'POST' && p === '/api/stage-handoffs/preview') {
    const r = SH.previewHandoff(user, {
      objectType: body.objectType,
      objectId: body.objectId,
      toStage: body.toStage,
      candidateUserid: body.candidateUserid != null && body.candidateUserid !== '' ? String(body.candidateUserid) : undefined,
    });
    return replyHandoff(r), true;
  }

  // POST /api/stage-handoffs/escalate-overdue —— 逾期升级（admin）；须在 :id 泛匹配之前
  if (method === 'POST' && p === '/api/stage-handoffs/escalate-overdue') {
    if (!(user && (user.roleCode === 'admin' || Number(user.level || 0) >= 100))) {
      return send(403, { ok: false, code: 'FORBIDDEN', message: '仅管理员可触发逾期升级' }), true;
    }
    const r = SH.escalateOverdueHandoffs();
    return replyHandoff(r), true;
  }

  // GET /api/stage-handoffs/:id —— 单张交接单读取（服务层 getHandoffById，含权限裁剪）
  if (method === 'GET' && (m = p.match(/^\/api\/stage-handoffs\/([^/]+)$/))) {
    const hid = decodeURIComponent(m[1]);
    const r = SH.getHandoffById(user, hid);
    if (!r.ok) return replyHandoff(r), true;
    return send(200, r), true;
  }

  // POST /api/stage-handoffs —— 创建交接单（不提前改阶段/owner；同 requestId 幂等）
  if (method === 'POST' && p === '/api/stage-handoffs') {
    const r = SH.createHandoff(user, {
      objectType: body.objectType,
      objectId: body.objectId,
      toStage: body.toStage,
      toUserid: body.toUserid != null && body.toUserid !== '' ? String(body.toUserid) : undefined,
      fromUserid: body.fromUserid != null && body.fromUserid !== '' ? String(body.fromUserid) : undefined,
      handoffPayload: body.handoffPayload && typeof body.handoffPayload === 'object' ? body.handoffPayload : {},
      sourceRevision: body.sourceRevision,
      expectedAssignmentRevision: body.expectedAssignmentRevision,
      requestId: body.requestId != null && body.requestId !== '' ? String(body.requestId) : null,
    });
    return replyHandoff(r), true;
  }

  // POST /api/stage-handoffs/:id/approve —— 批准（PENDING_APPROVAL → PENDING_ACCEPT）
  if (method === 'POST' && (m = p.match(/^\/api\/stage-handoffs\/([^/]+)\/approve$/))) {
    const r = SH.approveHandoff(user, decodeURIComponent(m[1]));
    return replyHandoff(r), true;
  }

  // POST /api/stage-handoffs/:id/accept —— 接收（仅指定接收人；→ COMMITTING）
  if (method === 'POST' && (m = p.match(/^\/api\/stage-handoffs\/([^/]+)\/accept$/))) {
    const r = SH.acceptHandoff(user, decodeURIComponent(m[1]), {
      acceptedTerms: body.acceptedTerms && typeof body.acceptedTerms === 'object' ? body.acceptedTerms : undefined,
      revision: body.revision,
      requestId: body.requestId != null && body.requestId !== '' ? String(body.requestId) : null,
    });
    return replyHandoff(r), true;
  }

  // POST /api/stage-handoffs/:id/reject —— 退回（必填原因）
  if (method === 'POST' && (m = p.match(/^\/api\/stage-handoffs\/([^/]+)\/reject$/))) {
    const r = SH.rejectHandoff(user, decodeURIComponent(m[1]), { reason: body.reason });
    return replyHandoff(r), true;
  }

  // POST /api/stage-handoffs/:id/cancel —— 撤回（发起人/管理员）
  if (method === 'POST' && (m = p.match(/^\/api\/stage-handoffs\/([^/]+)\/cancel$/))) {
    const r = SH.cancelHandoff(user, decodeURIComponent(m[1]));
    return replyHandoff(r), true;
  }

  // POST /api/stage-handoffs/:id/commit —— 统一提交生效（async，必须 await；幂等 replayed）
  if (method === 'POST' && (m = p.match(/^\/api\/stage-handoffs\/([^/]+)\/commit$/))) {
    const r = await SH.commitHandoff(user, decodeURIComponent(m[1]), {
      requestId: body.requestId != null && body.requestId !== '' ? String(body.requestId) : null,
    });
    if (r && r.ok) return send(200, r), true;
    // 服务层 commitHandoff 在远端写入故障时已把交接单置 NEEDS_RECONCILIATION，
    // 但其 fail() 的 extra 会以远端原 code（REMOTE_*）覆盖 code 字段；
    // 语义上这属「需人工核对」（已标记待核对），统一回 202，不 502、不伪装成功。
    const code = r && r.code ? String(r.code) : '';
    if (code === 'NEEDS_RECONCILIATION' || /^REMOTE_/.test(code)) {
      return send(202, r || { ok: false, code: 'NEEDS_RECONCILIATION' }), true;
    }
    return send(failToHttp(code), r || { ok: false, code: 'UNKNOWN' }), true;
  }

  return false; // 未命中
}
