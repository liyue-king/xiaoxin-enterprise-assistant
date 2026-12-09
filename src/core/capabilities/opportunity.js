/**
 * 商机领域业务能力（CAP-030 ~ CAP-042、CAP-108 ~ CAP-109）
 *
 * 定位：Bot 与网页共用同一套业务服务，本文件只做「参数整形 → 调真实服务 → 结果归一」，
 *       不直接拼 SQL、不冒充成功、不绕过权限与 HITL。
 *
 * 真实服务映射（只读核对线上 src/core 与 src/core/collab）：
 *   CAP-030  listOpportunitiesRaw({user}) / getOpportunityById / visibility.canSeeOpportunity
 *   CAP-031  opportunityIntake.createIntakeDraft（草稿，不发号不建档）
 *   CAP-032  opportunityIntake.checkIntakeDraftAccess + getIntakeView
 *   CAP-033  opportunityIntake.updateIntakeDraft（+ changeDraft.patchDraft 处理角色槽）
 *   CAP-034  opportunityIntake.confirmIntake（幂等发号 + 写 Twenty）
 *   CAP-035  fieldDictionary.getFields/getOptions + fieldPolicy.canRead/canWrite/stageGate
 *   CAP-036  opportunityProposal.proposeOpportunityChange（只生成 changeDraft）
 *   CAP-037  opportunityProposal.confirmProposal（整单确认 + changeExecutor 白名单执行）
 *   CAP-038  oppExtras.saveOppExtras（固定字段白名单）
 *   CAP-039  changeDraft.createDraft/submitForConfirm（opportunity_assignment 草稿）
 *   CAP-040  stageAction.changeOpportunityStage（幂等 / 远端失败不假装成功）
 *   CAP-041  crm.addFollowup(user, opp, text)
 *   CAP-042  opportunityConvert.convertOpportunityToProject
 *   CAP-108  oppExtras.getOppExtras + fieldDictionary/fieldPolicy
 *   CAP-109  opportunityConvert.conversionOf + repo.getProjectById
 *
 * 约定：
 *   · handler(user, params) 必传 user；参数缺失抛 MISSING_*（由统一 registry 捕获）。
 *   · 服务返回 {ok:false,...} 时原样向上返回，不包装成成功。
 *   · 没有真实服务支撑的子能力（如转项目附件迁移）显式返回 NOT_IMPLEMENTED。
 */

import { STAGES_CN, STAGE_CODE, addFollowup } from '../crm.js';
import {
  getOpportunityById,
  listOpportunitiesRaw,
  listOpportunitiesPageRaw,
  getProjectById,
  findProjectBySourceMarker,
  ownerMappingOf,
  wecomOfMember,
} from '../repo.js';
import { asObjectAdmin, canDoAction, canReadField, nameOfUserid, identityEntry, listVerifiedUsers } from '../authz.js';
import {
  canSeeOpportunity,
  canSeeOpportunityStrict,
  objectAdminUserForOpportunity,
} from '../collab/visibility.js';
import { ensureCollab } from '../collab/schema.js';
import {
  createIntakeDraft,
  confirmIntake,
  getIntakeView,
  updateIntakeDraft,
  checkIntakeDraftAccess,
} from '../collab/opportunityIntake.js';
import { getProfile, listMembers, verifyOwnerUserid } from '../collab/opportunityProfile.js';
import { saveOppExtras, getOppExtras } from '../collab/oppExtras.js';
import { proposeOpportunityChange, confirmProposal } from '../collab/opportunityProposal.js';
import { convertOpportunityToProject, conversionOf } from '../collab/opportunityConvert.js';
import { changeOpportunityStage } from '../collab/stageAction.js';
import { getFields, getOptions } from '../collab/fieldDictionary.js';
import { canRead, canWrite, stageGate } from '../collab/fieldPolicy.js';
import { createDraft, submitForConfirm, patchDraft } from '../collab/changeDraft.js';
import { getAction } from '../collab/actions.js';
import { isTestOpportunityRecord } from '../collab/testData.js';

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });

// ============================================================
// 参数与通用工具
// ============================================================
function missing(label, code) {
  const err = new Error(`缺少参数：${label}`);
  err.code = code || `MISSING_${String(label).toUpperCase()}`;
  throw err;
}

function requireText(params, key, code, label) {
  const v = params ? params[key] : undefined;
  if (v == null || String(v).trim() === '') missing(label || key, code);
  return String(v).trim();
}

function optionalText(params, key) {
  const v = params ? params[key] : undefined;
  if (v == null) return undefined;
  const s = String(v).trim();
  return s === '' ? undefined : s;
}

function asLimit(value, fallback = 100, max = 200) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

function isGlobalUser(user) {
  return Boolean(user) && (Number(user.level || 0) >= 100 || user.roleCode === 'admin' || user.roleCode === 'partner');
}

function amountReadable(user) {
  if (!user) return false;
  if (Number(user.level || 0) >= 100) return true;
  try { return canReadField(user, 'opportunity.amount'); } catch { return false; }
}

function amountYuanOf(opp) {
  const micros = opp?.amount?.amountMicros;
  if (micros == null) return null;
  const n = Number(micros);
  if (!Number.isFinite(n)) return null;
  return Math.round(n / 10_000) / 100; // micros → 元，保留两位
}

function amountFenOf(opp) {
  const micros = opp?.amount?.amountMicros;
  if (micros == null) return null;
  const n = Number(micros);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n / 10_000); // 1 分 = 10,000 micros
}

/** 中文/英文阶段名 → 阶段码；非法返回 null（绝不默认猜测）。 */
function normalizeStage(value) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return null;
  if (STAGE_CODE[s]) return STAGE_CODE[s];
  const up = s.toUpperCase();
  if (STAGES_CN[up]) return up;
  const aliases = { 方案: 'PROPOSAL', 方案阶段: 'PROPOSAL', 商务: 'NEGOTIATION', 签单: 'SIGNED', 赢单: 'SIGNED' };
  return aliases[s] || null;
}

function stageNameOf(code) {
  return STAGES_CN[code] || code || null;
}

function userNameOf(userid) {
  return userid ? (nameOfUserid(String(userid)) || String(userid)) : null;
}

/**
 * 按 Twenty id 找本地商机档案。
 * 注意：opportunityProfile.getProfile 只按 local_id / number 查，Twenty id 与 local_id 不等；
 * 这里先走服务，再经 schema 只读补一次 twenty_id 映射（只读取，不写）。
 */
function findProfileForOpportunity(opportunityId) {
  const key = String(opportunityId || '');
  if (!key) return null;
  const direct = getProfile(key);
  if (direct) return direct;
  try {
    const db = ensureCollab();
    const row = db.prepare('SELECT local_id FROM opportunity_profiles WHERE twenty_id=? LIMIT 1').get(key);
    return row?.local_id ? getProfile(row.local_id) : null;
  } catch {
    return null;
  }
}

/**
 * 组装业务上下文：Twenty 原始值 + 本地档案 + 成员。
 * 返回 {ok:false,code} 时调用方直接回传，不继续写。
 */
async function loadOpportunityContext(opportunityId) {
  const id = String(opportunityId || '');
  let raw = null;
  let upstreamError = null;
  let invalidInput = false;
  try {
    raw = await getOpportunityById(id);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (/Invalid UUID|invalid.*uuid|not a valid uuid|syntax error/i.test(msg)) invalidInput = true;
    else upstreamError = msg;
  }
  const profile = findProfileForOpportunity(id);
  if (upstreamError) return fail('REMOTE_FAILED', `读取商机上游失败：${upstreamError}`);
  if (invalidInput && !profile) return fail('NOT_FOUND', `商机ID非法或不存在：${id}`);
  if (!raw && !profile) return fail('NO_OPPORTUNITY', `商机不存在：${id}`);

  const members = profile ? listMembers(profile.local_id || id) : [];
  const collaboratorUserids = members.filter((m) => m.role === 'collaborator').map((m) => m.userid);
  const opportunity = {
    id,
    stage: raw?.stage || profile?.stage || null,
    maintenanceOwnerUserid: profile?.maintenance_owner_userid || null,
    decisionOwnerUserid: profile?.decision_owner_userid || null,
    collaboratorUserids,
  };
  return ok({ raw, profile, members, opportunity, stage: opportunity.stage });
}

function canViewOpportunity(user, ctx) {
  if (isGlobalUser(user)) return true;
  return canSeeOpportunityStrict(user, ctx.raw || { id: ctx.opportunity?.id });
}

function serializeOpportunity(user, opp, profileView = null) {
  const profile = profileView && typeof profileView === 'object' ? profileView : null;
  const profileMaintenanceOwner = profile?.maintenanceOwnerUserid || profile?.maintenance_owner_userid || null;
  const effectiveUser = profileMaintenanceOwner
    && String(profileMaintenanceOwner) === String(user?.userid || '')
    ? asObjectAdmin(user)
    : user;
  const showAmount = amountReadable(effectiveUser);
  const upstreamOwnerUserid = opp?.ownerMemberId ? wecomOfMember(opp.ownerMemberId) : null;
  const maintenanceOwnerUserid = profile?.maintenanceOwnerUserid || null;
  const decisionOwnerUserid = profile?.decisionOwnerUserid || null;
  const ownerUserid = maintenanceOwnerUserid || upstreamOwnerUserid;
  const ownerMapping = ownerMappingOf(ownerUserid);
  const ownerMemberId = opp?.ownerMemberId || ownerMapping.memberId || null;
  const ownerSyncStatus = !ownerUserid
    ? 'UNASSIGNED'
    : (ownerMemberId && String(ownerMemberId) === String(ownerMapping.memberId || '')
      ? 'SYNCED'
      : 'LOCAL_ONLY');
  return {
    id: opp.id,
    name: opp.name,
    projectNumber: profile?.projectNumber || profile?.project_number || null,
    stage: opp.stage,
    stageName: stageNameOf(opp.stage),
    rawStage: opp.rawStage || null,
    stageProjectionUncertain: opp.stageProjectionUncertain === true,
    company: opp.company?.name || null,
    companyId: opp.company?.id || null,
    closeDate: opp.closeDate ? String(opp.closeDate).slice(0, 10) : null,
    createdAt: opp.createdAt || null,
    updatedAt: opp.updatedAt || null,
    ownerUserid,
    ownerName: userNameOf(ownerUserid),
    ownerMemberId,
    ownerSyncStatus,
    ownerSyncReason: ownerSyncStatus === 'LOCAL_ONLY' ? 'TWENTY_MEMBER_NOT_MAPPED' : null,
    upstreamOwnerUserid,
    maintenanceOwnerUserid,
    maintenanceOwnerName: userNameOf(maintenanceOwnerUserid),
    decisionOwnerUserid,
    decisionOwnerName: userNameOf(decisionOwnerUserid),
    amountYuan: showAmount ? amountYuanOf(opp) : null,
    amountHidden: !showAmount,
  };
}

function serializeProfile(profile, members) {
  if (!profile) return null;
  return {
    localId: profile.local_id || null,
    number: profile.number || null,
    projectNumber: profile.project_number || null,
    categoryCode: profile.category_code || null,
    status: profile.status || null,
    maintenanceOwnerUserid: profile.maintenance_owner_userid || null,
    maintenanceOwnerName: userNameOf(profile.maintenance_owner_userid),
    decisionOwnerUserid: profile.decision_owner_userid || null,
    decisionOwnerName: userNameOf(profile.decision_owner_userid),
    collaboratorUserids: (members || []).filter((m) => m.role === 'collaborator').map((m) => m.userid),
    members: (members || []).map((m) => ({
      userid: m.userid,
      role: m.role,
      name: m.name || userNameOf(m.userid),
      createdAt: m.createdAt || null,
    })),
  };
}

function listVerifiedPeople() {
  return listVerifiedUsers().map((u) => ({
    userid: u.userid,
    name: u.name || u.userid,
    role: u.role || null,
    dept: u.dept || '',
  }));
}

/**
 * 字段目录视图（只返回当前用户可读字段；不可读字段不泄露 options）。
 * opportunity 为空 → 角色级目录；否则叠加对象范围 + 阶段状态规则。
 */
function buildFieldViews(user, opportunity, stage) {
  const effectiveUser = objectAdminUserForOpportunity(user, opportunity);
  const out = [];
  for (const f of getFields()) {
    const readCtx = opportunity ? { opportunity } : { memberScope: 'global' };
    const read = canRead(effectiveUser, f.key, readCtx);
    if (!read.ok) continue;
    const write = canWrite(effectiveUser, f.key, opportunity
      ? { opportunity, stage }
      : { memberScope: 'global', stage: null });
    const view = {
      key: f.key,
      label: f.label,
      type: f.type,
      optionSource: f.optionSource || null,
      requiredAtStage: f.requiredAtStage || {},
      readable: true,
      writable: write.ok === true,
    };
    if (f.optionSource) {
      const opts = getOptions(f.optionSource);
      if (opts) view.options = opts;
      else if (f.optionSource === 'user') view.options = listVerifiedPeople();
    }
    out.push(view);
  }
  return out;
}

/**
 * 收集字段当前值（Twenty + profile + ext）。
 * 金额按权限裁剪；值为 null 也保留键，便于 stageGate 判断缺失。
 */
function collectFieldValues(user, fieldDefs, ctx) {
  const effectiveUser = objectAdminUserForOpportunity(user, ctx.opportunity);
  const values = {};
  let amountHidden = false;
  const amountAllowed = amountReadable(effectiveUser);
  for (const f of fieldDefs) {
    const key = f.key;
    if (!canRead(effectiveUser, key, { opportunity: ctx.opportunity }).ok) {
      if (key === 'amount') amountHidden = true;
      continue;
    }
    let v = null;
    switch (key) {
      case 'opportunityNumber': v = ctx.profile?.project_number || ctx.profile?.number || null; break;
      case 'name': v = ctx.raw?.name ?? null; break;
      case 'customerId': v = ctx.raw?.company?.id ?? null; break;
      case 'categoryCode': v = ctx.profile?.category_code ?? null; break;
      case 'maintenanceOwnerUserid': v = ctx.profile?.maintenance_owner_userid ?? null; break;
      case 'decisionOwnerUserid': v = ctx.profile?.decision_owner_userid ?? null; break;
      case 'collaboratorUserids': v = ctx.opportunity?.collaboratorUserids || []; break;
      case 'stage': v = ctx.stage ?? null; break;
      case 'closeDate': v = ctx.raw?.closeDate ? String(ctx.raw.closeDate).slice(0, 10) : null; break;
      case 'nextFollowupAt': v = ctx.profile?.next_followup_at ?? null; break;
      case 'amount':
        if (!amountAllowed) { amountHidden = true; v = null; break; }
        v = amountFenOf(ctx.raw);
        break;
      case 'sourceCode':
        v = ctx.profile?.sourceCode ?? ctx.profile?.source ?? null;
        break;
      case 'requirementSummary':
        v = ctx.profile?.requirementSummary ?? ctx.profile?.requirement ?? null;
        break;
      case 'contactIds': {
        const contacts = ctx.profile?.contactIds ?? ctx.profile?.contact ?? [];
        v = Array.isArray(contacts) ? contacts : (contacts ? [contacts] : []);
        break;
      }
      default:
        v = ctx.profile && Object.prototype.hasOwnProperty.call(ctx.profile, key) ? ctx.profile[key] : null;
        break;
    }
    values[key] = v == null ? null : v;
  }
  return { values, amountHidden };
}

// 扩展字段中英文标签（saveOppExtras 的固定白名单）
const EXTRA_LABELS = Object.freeze({
  budgetYuan: '预算（元）',
  winRate: '赢率（%）',
  grade: '商机分级',
  feasibility: '技术可行性',
  deliveryMode: '交付方式',
  competition: '竞品情况',
  decisionMaker: '决策人',
  needClear: '需求是否明确',
  capabilityMatch: '能力匹配度',
  feasiblePlan: '可行方案',
  profitable: '是否有利可图',
  procurementProcess: '采购流程',
  competitorStatus: '竞争态势',
  remark: '备注',
});
const EXTRA_KEYS = Object.keys(EXTRA_LABELS);

function extrasView(record) {
  const data = record?.data || {};
  return {
    data,
    updatedAt: record?.updatedAt || null,
    items: Object.keys(data).map((key) => ({
      key,
      label: EXTRA_LABELS[key] || key,
      value: data[key],
    })),
  };
}

// ============================================================
// CAP-030 商机列表、维护列表与详情
// ============================================================
async function listOpportunityCapability(user, params = {}) {
  const id = optionalText(params, 'id') || optionalText(params, 'opportunityId');
  if (id) {
    const ctx = await loadOpportunityContext(id);
    if (!ctx.ok) return ctx;
    if (!canViewOpportunity(user, ctx)) return fail('FORBIDDEN', '无权查看该商机');
    const profileView = serializeProfile(ctx.profile, ctx.members);
    return ok({
      opportunity: serializeOpportunity(
        user,
        ctx.raw || { id, name: ctx.profile?.name || id, stage: ctx.stage },
        profileView,
      ),
      profile: profileView,
      members: ctx.members.map((m) => ({ ...m, name: m.name || userNameOf(m.userid) })),
    });
  }

  const limit = asLimit(params.limit, 100);
  const cursor = optionalText(params, 'cursor') || null;
  let page;
  try {
    page = await listOpportunitiesPageRaw({ limit, cursor, user });
  } catch (e) {
    return fail('REMOTE_FAILED', `读取商机列表失败：${e?.message || e}`);
  }

  const keyword = (optionalText(params, 'keyword') || '').toLowerCase();
  let stageFilter = null;
  if (params.stage != null && params.stage !== '') {
    stageFilter = normalizeStage(params.stage);
    if (!stageFilter) return fail('BAD_STAGE', `不认识的商机阶段「${params.stage}」`);
  }
  const mine = params.mine === true || params.scope === 'mine';
  const items = [];
  for (const opp of page.items) {
    if (isTestOpportunityRecord(opp)) continue;
    const profile = findProfileForOpportunity(opp.id);
    if (!canSeeOpportunityStrict(user, opp)) continue;
    if (keyword) {
      const hay = `${opp.name || ''} ${opp.company?.name || ''}`.toLowerCase();
      if (!hay.includes(keyword)) continue;
    }
    if (stageFilter && String(opp.stage) !== stageFilter) continue;
    if (mine) {
      const uid = String(user?.userid || '');
      const isMine = profile && (
        String(profile.maintenance_owner_userid || '') === uid
        || String(profile.decision_owner_userid || '') === uid
        || listMembers(profile.local_id).some((m) => m.role === 'collaborator' && String(m.userid) === uid)
      );
      if (!isMine) continue;
    }
    items.push(serializeOpportunity(
      user,
      opp,
      serializeProfile(profile, profile ? listMembers(profile.local_id) : []),
    ));
  }
  return ok({
    items,
    count: items.length,
    pageInfo: page.pageInfo,
    coverage: page.pageInfo?.hasNextPage ? 'PARTIAL' : 'FULL',
    hasMore: page.pageInfo?.hasNextPage === true,
    nextCursor: page.pageInfo?.hasNextPage ? page.pageInfo?.endCursor || null : null,
    scope: mine ? 'mine' : 'visible',
    amountHidden: !amountReadable(user),
  });
}

// ============================================================
// CAP-031 新建商机（只生成接入草稿，不发号不建档）
// ============================================================
function createOpportunityCapability(user, params = {}) {
  const customer = requireText(params, 'customer', 'MISSING_CUSTOMER', 'customer（客户名称）');
  const businessType = optionalText(params, 'businessType') || optionalText(params, 'industry');
  const explicitCollaborators = Array.isArray(params.collaboratorUserids)
    ? params.collaboratorUserids.map(String)
    : [];

  const input = {
    name: optionalText(params, 'name') || optionalText(params, 'opportunityName'),
    customer,
    entityId: optionalText(params, 'entityId'),
    businessType,
    industry: businessType,
    requirement: optionalText(params, 'requirement'),
    nextStep: optionalText(params, 'nextStep'),
    source: optionalText(params, 'source'),
    contact: optionalText(params, 'contact'),
    closeDate: optionalText(params, 'closeDate'),
    amountYuan: params.amountYuan != null ? params.amountYuan : params.amount,
    region: optionalText(params, 'region'),
    explicitMaintenance: optionalText(params, 'maintenanceOwnerUserid'),
    explicitDecision: optionalText(params, 'decisionOwnerUserid'),
    explicitCollaborators,
    channelType: 'bot',
    channelId: optionalText(params, 'channelId') || null,
    approverUserid: optionalText(params, 'approverUserid') || optionalText(params, 'approver'),
  };
  const r = createIntakeDraft(user, input);
  if (!r.ok) return r;
  return ok({
    ...r,
    draft: {
      draftId: r.draftId,
      name: input.name || null,
      customer,
      businessType: businessType || null,
      requirement: input.requirement || null,
      nextStep: input.nextStep || null,
      amountYuan: input.amountYuan ?? null,
      closeDate: input.closeDate || null,
      status: r.status,
      missing: r.missing || [],
      pending: r.pending === true,
    },
  });
}

// ============================================================
// CAP-032 商机接入草稿详情
// ============================================================
function getIntakeDraftCapability(user, params = {}) {
  const draftId = requireText(params, 'draftId', 'MISSING_DRAFT_ID', 'draftId（接入草稿ID）');
  const access = checkIntakeDraftAccess(draftId, user);
  if (!access.ok) {
    if (access.code === 'NOT_FOUND') return fail('NOT_FOUND', '草稿不存在');
    return fail('FORBIDDEN', '无权查看该商机草稿');
  }
  const view = getIntakeView(draftId);
  if (!view.ok) return view;
  if (params.expectedRevision != null && Number(params.expectedRevision) !== Number(view.revision)) {
    return fail('STALE_REVISION', '草稿已有更新，请查看最新版本', { currentRevision: view.revision });
  }
  return ok({
    draftId,
    targetId: view.targetId,
    revision: view.revision,
    status: view.draftStatus,
    view: view.view,
    missing: view.missing || [],
    pending: view.pending === true,
    people: view.people || [],
  });
}

// ============================================================
// CAP-033 补全商机草稿和选负责人
// ============================================================
function updateIntakeDraftCapability(user, params = {}) {
  const draftId = requireText(params, 'draftId', 'MISSING_DRAFT_ID', 'draftId（接入草稿ID）');
  const access = checkIntakeDraftAccess(draftId, user);
  if (!access.ok) {
    if (access.code === 'NOT_FOUND') return fail('NOT_FOUND', '草稿不存在');
    return fail('FORBIDDEN', '无权修改该商机草稿');
  }

  const base = {};
  const copy = (from, to = from) => {
    if (params[from] !== undefined) base[to] = params[from];
  };
  copy('name');
  copy('customer');
  copy('entityId');
  copy('businessType');
  copy('amountYuan');
  if (params.amount !== undefined && base.amountYuan === undefined) base.amountYuan = params.amount;
  copy('source');
  copy('contact');
  copy('closeDate');
  copy('requirement');
  copy('nextStep');
  copy('region');
  if (params.maintenanceOwnerUserid !== undefined) base.maintenanceOwnerUserid = params.maintenanceOwnerUserid;
  if (params.decisionOwnerUserid !== undefined) base.decisionOwnerUserid = params.decisionOwnerUserid;
  if (params.clearMaintenanceOwner === true) base.maintenanceOwnerUserid = '';
  if (params.clearDecisionOwner === true) base.decisionOwnerUserid = '';

  const extraItems = [];
  if (params.collaboratorUserids !== undefined) {
    if (!Array.isArray(params.collaboratorUserids)) {
      return fail('BAD_PARAM', 'collaboratorUserids 必须是数组');
    }
    for (const uid of params.collaboratorUserids) {
      if (uid == null || uid === '') continue;
      const v = verifyOwnerUserid(String(uid));
      if (!v.ok) return fail('OWNER_UNVERIFIED', `协作人「${uid}」未通过认证（${v.reason}）`, { field: 'collaboratorUserids', reason: v.reason });
    }
    extraItems.push({
      field: 'collaboratorUserids',
      oldValue: null,
      newValue: JSON.stringify(params.collaboratorUserids.map(String)),
      op: 'opportunity.assign_owner',
    });
  }
  if (params.roleSlots !== undefined) {
    if (!params.roleSlots || typeof params.roleSlots !== 'object' || Array.isArray(params.roleSlots)) {
      return fail('BAD_PARAM', 'roleSlots 必须是对象');
    }
    for (const [role, uid] of Object.entries(params.roleSlots)) {
      if (uid == null || uid === '') continue;
      const v = verifyOwnerUserid(String(uid));
      if (!v.ok) return fail('OWNER_UNVERIFIED', `角色「${role}」人员「${uid}」未通过认证（${v.reason}）`, { field: `roleSlots.${role}`, reason: v.reason });
    }
    extraItems.push({
      field: 'roleSlots',
      oldValue: null,
      newValue: JSON.stringify(params.roleSlots),
      op: 'opportunity.assign_owner',
    });
  }

  if (Object.keys(base).length === 0 && extraItems.length === 0) {
    missing('至少一个可补全字段', 'MISSING_PATCH');
  }

  let revision = access.row.revision;
  let status = access.row.status;
  if (Object.keys(base).length > 0) {
    const r = updateIntakeDraft(user, draftId, {
      ...base,
      ...(params.expectedRevision != null ? { expectedRevision: params.expectedRevision } : {}),
    });
    if (!r.ok) return r;
    revision = r.revision;
    status = r.draftStatus || status;
  }
  if (extraItems.length > 0) {
    const r = patchDraft(user, draftId, { expectedRevision: revision, patch: extraItems });
    if (!r.ok) return r;
    revision = r.revision;
    status = r.status || status;
  }

  const view = getIntakeView(draftId);
  return ok({
    draftId,
    revision,
    status,
    view: view.ok ? view.view : null,
    missing: view.ok ? view.missing || [] : [],
    pending: view.ok ? view.pending === true : undefined,
  });
}

// ============================================================
// CAP-034 确认建档与打开结果
// ============================================================
async function confirmIntakeCapability(user, params = {}) {
  const draftId = requireText(params, 'draftId', 'MISSING_DRAFT_ID', 'draftId（接入草稿ID）');
  const access = checkIntakeDraftAccess(draftId, user);
  if (!access.ok) {
    if (access.code === 'NOT_FOUND') return fail('NOT_FOUND', '草稿不存在');
    return fail('FORBIDDEN', '你不是该商机草稿的授权确认人');
  }
  const r = await confirmIntake(user, draftId, {
    revision: params.revision,
    requestId: params.requestId != null ? String(params.requestId) : null,
  });
  if (!r.ok) return r;
  return ok({
    ...r,
    draftId,
    result: {
      number: r.number || null,
      twentyId: r.twentyId || null,
      status: r.status || null,
      replayed: r.replayed === true,
    },
  });
}

// ============================================================
// CAP-035 查看可维护字段与选项
// ============================================================
async function listOpportunityFieldsCapability(user, params = {}) {
  const id = optionalText(params, 'opportunityId') || optionalText(params, 'id');
  if (!id) {
    return ok({
      scope: 'catalog',
      fields: buildFieldViews(user, null, null),
    });
  }
  const ctx = await loadOpportunityContext(id);
  if (!ctx.ok) return ctx;
  if (!canViewOpportunity(user, ctx)) return fail('FORBIDDEN', '无权查看该商机字段');
  const defs = getFields();
  const fields = buildFieldViews(user, ctx.opportunity, ctx.stage);
  const { values, amountHidden } = collectFieldValues(user, defs, ctx);
  const gate = stageGate(ctx.stage || 'LEAD', values);
  const editable = fields.filter((f) => f.writable).map((f) => f.key);
  return ok({
    scope: 'opportunity',
    opportunityId: id,
    stage: ctx.stage || null,
    stageName: stageNameOf(ctx.stage),
    fields,
    values,
    editable,
    missingAtStage: gate.missing,
    amountHidden,
  });
}

// ============================================================
// CAP-036 提出字段修改（只生成变更草稿）
// ============================================================
async function proposeFieldChangeCapability(user, params = {}) {
  const id = requireText(params, 'opportunityId', 'MISSING_OPPORTUNITY_ID', 'opportunityId（商机ID）');
  const changes = Array.isArray(params.changes) ? params.changes : [];
  if (changes.length === 0) missing('changes（字段变更列表）', 'MISSING_CHANGES');
  const normalized = changes.map((c) => ({
    key: c && (c.key ?? c.field),
    oldValue: c ? c.oldValue : undefined,
    newValue: c ? (c.newValue !== undefined ? c.newValue : c.value) : undefined,
    evidence: c ? c.evidence : undefined,
  })).filter((c) => c.key);
  if (normalized.length === 0) missing('changes（字段变更列表）', 'MISSING_CHANGES');

  const ctx = await loadOpportunityContext(id);
  if (!ctx.ok) return ctx;
  if (!canViewOpportunity(user, ctx)) return fail('FORBIDDEN', '无权查看该商机');
  const actor = objectAdminUserForOpportunity(user, ctx.raw || ctx.opportunity);
  const r = proposeOpportunityChange(actor, {
    targetType: 'opportunity',
    targetId: id,
    opportunity: ctx.opportunity,
    stage: ctx.stage,
    changes: normalized,
    sourceMessageId: optionalText(params, 'sourceMessageId'),
    channel: optionalText(params, 'channel') || 'bot',
    channelId: optionalText(params, 'channelId') || null,
    currentValues: params.currentValues && typeof params.currentValues === 'object' ? params.currentValues : undefined,
    requestId: optionalText(params, 'requestId') || null,
  });
  return r;
}

// ============================================================
// CAP-037 确认字段修改
// ============================================================
async function confirmFieldChangeCapability(user, params = {}) {
  const id = requireText(params, 'opportunityId', 'MISSING_OPPORTUNITY_ID', 'opportunityId（商机ID）');
  const draftId = requireText(params, 'draftId', 'MISSING_DRAFT_ID', 'draftId（变更草稿ID）');
  const ctx = await loadOpportunityContext(id);
  if (!ctx.ok) return ctx;
  if (!canViewOpportunity(user, ctx)) return fail('FORBIDDEN', '无权确认该商机变更');
  const actor = objectAdminUserForOpportunity(user, ctx.raw || ctx.opportunity);
  const r = await confirmProposal(actor, draftId, {
    revision: params.revision,
    requestId: params.requestId != null ? String(params.requestId) : null,
    opportunity: ctx.opportunity,
    stage: ctx.stage,
  });
  if (!r.ok) return r;
  // confirmProposal 的 ok 表示“已走完确认执行”；PARTIAL/FAILED/UNKNOWN 仍需按失败回执，不能假成功。
  if (['PARTIAL', 'FAILED', 'UNKNOWN'].includes(String(r.status || ''))) {
    return fail(
      r.status === 'UNKNOWN' ? 'UNKNOWN' : r.status === 'PARTIAL' ? 'PARTIAL_EXECUTION' : 'EXECUTION_FAILED',
      r.status === 'PARTIAL' ? '部分字段变更执行失败' : `字段变更执行未完成（${r.status}）`,
      { draftId, status: r.status, results: r.results || [], auditId: r.auditId || null },
    );
  }
  return r;
}

// ============================================================
// CAP-038 补充商机业务扩展信息
// ============================================================
async function saveOpportunityExtrasCapability(user, params = {}) {
  const id = requireText(params, 'opportunityId', 'MISSING_OPPORTUNITY_ID', 'opportunityId（商机ID）');
  const source = params.extras && typeof params.extras === 'object' && !Array.isArray(params.extras)
    ? params.extras
    : (params.data && typeof params.data === 'object' && !Array.isArray(params.data) ? params.data : null);
  const input = {};
  if (source) {
    for (const [k, v] of Object.entries(source)) input[k] = v;
  } else {
    for (const k of EXTRA_KEYS) if (params[k] !== undefined) input[k] = params[k];
  }
  const unknown = Object.keys(input).filter((k) => !EXTRA_KEYS.includes(k));
  if (unknown.length > 0) {
    return fail('BAD_FIELD', `不支持写入的扩展字段：${unknown.join('、')}；仅支持：${EXTRA_KEYS.join('、')}`);
  }
  const badType = Object.entries(input).filter(([, v]) => v != null && !['string', 'number', 'boolean'].includes(typeof v));
  if (badType.length > 0) {
    return fail('BAD_FIELD', `扩展字段只接受字符串/数字/布尔值，禁止任意 JSON：${badType.map(([k]) => k).join('、')}`);
  }
  if (Object.keys(input).length === 0) missing('extras（扩展字段）', 'MISSING_EXTRAS');

  const ctx = await loadOpportunityContext(id);
  if (!ctx.ok) return ctx;
  const actor = objectAdminUserForOpportunity(user, ctx.raw || ctx.opportunity);
  if (!canViewOpportunity(user, ctx)) return fail('FORBIDDEN', '无权修改该商机扩展信息');
  if (!canDoAction(actor, 'opportunity.manage')) return fail('FORBIDDEN', '只有业务/合伙人/管理员可修改商机扩展信息');

  const r = saveOppExtras(id, input);
  if (!r || r.ok === false) return r || fail('SAVE_FAILED', '扩展信息保存失败');
  return ok({
    opportunityId: id,
    saved: r.saved === true,
    data: r.data || {},
    items: Object.keys(r.data || {}).map((key) => ({ key, label: EXTRA_LABELS[key] || key, value: r.data[key] })),
  });
}

// ============================================================
// CAP-039 调整维护人决策人及协同人（生成调整草稿）
// ============================================================
async function saveOpportunityPeopleCapability(user, params = {}) {
  const id = requireText(params, 'opportunityId', 'MISSING_OPPORTUNITY_ID', 'opportunityId（商机ID）');
  const ctx = await loadOpportunityContext(id);
  if (!ctx.ok) return ctx;
  if (!canViewOpportunity(user, ctx)) return fail('FORBIDDEN', '无权调整该商机人员');
  const actor = objectAdminUserForOpportunity(user, ctx.raw || ctx.opportunity);
  if (!canDoAction(actor, 'opportunity.manage')) {
    return fail('FORBIDDEN', '无商机人员管理权限（需 opportunity.manage：管理员/合伙人/业务）');
  }

  const payload = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(params, key) && params[key] !== undefined;
  if (has('maintenanceOwnerUserid')) payload.maintenanceOwnerUserid = params.maintenanceOwnerUserid;
  if (has('decisionOwnerUserid')) payload.decisionOwnerUserid = params.decisionOwnerUserid;
  if (has('collaboratorUserids')) {
    if (!Array.isArray(params.collaboratorUserids)) return fail('BAD_PARAM', 'collaboratorUserids 必须是数组');
    payload.collaboratorUserids = params.collaboratorUserids.map(String);
  }
  if (has('roleSlots')) {
    if (!params.roleSlots || typeof params.roleSlots !== 'object' || Array.isArray(params.roleSlots)) {
      return fail('BAD_PARAM', 'roleSlots 必须是对象');
    }
    payload.roleSlots = params.roleSlots;
  }
  if (Object.keys(payload).length === 0) missing('人员调整字段', 'MISSING_PEOPLE');

  const unverified = [];
  const check = (uid, field) => {
    if (uid == null || uid === '') return;
    const v = verifyOwnerUserid(String(uid));
    if (!v.ok) unverified.push({ userid: String(uid), reason: v.reason, field });
  };
  check(payload.maintenanceOwnerUserid, 'maintenanceOwnerUserid');
  check(payload.decisionOwnerUserid, 'decisionOwnerUserid');
  for (const uid of payload.collaboratorUserids || []) check(uid, 'collaboratorUserids');
  for (const [role, uid] of Object.entries(payload.roleSlots || {})) check(uid, `roleSlots.${role}`);
  if (unverified.length > 0) {
    return fail('OWNER_UNVERIFIED', '存在未认证/未登记人员，不能作为可执行负责人', { unverified });
  }

  // 执行器按 local_id 写 opportunity_profiles，这里必须用档案 local_id（不是 Twenty id）。
  const targetId = ctx.profile?.local_id || id;
  const created = createDraft(user, {
    channelType: 'bot',
    channelId: optionalText(params, 'channelId') || null,
    targetType: 'opportunity_assignment',
    targetId,
    items: [{
      field: 'people',
      oldValue: null,
      newValue: JSON.stringify(payload),
      op: 'opportunity.assign_owner',
    }],
  });
  if (!created.ok) return created;

  // 优先交给决策负责人确认；若其岗位不具备商机管理权限，则退回给发起人（发起人已过权限校验）。
  const decisionUserId = payload.decisionOwnerUserid || ctx.profile?.decision_owner_userid || user.userid;
  const decisionRole = identityEntry(decisionUserId)?.role;
  const confirmer = canDoAction({ roleCode: decisionRole, level: 0 }, 'opportunity.manage')
    ? decisionUserId
    : user.userid;
  const sub = submitForConfirm(user, created.id, { confirmers: [{ userid: String(confirmer), scope: [] }] });
  if (!sub.ok) return sub;
  return ok({
    draftId: created.id,
    revision: sub.revision ?? created.revision,
    payloadHash: created.payloadHash,
    status: sub.status || 'PENDING_CONFIRM',
    submittedTo: confirmer,
    targetId,
    payload,
  });
}

// ============================================================
// CAP-040 阶段推进和看板拖拽等价动作
// ============================================================
async function changeOpportunityStageCapability(user, params = {}) {
  const id = requireText(params, 'opportunityId', 'MISSING_OPPORTUNITY_ID', 'opportunityId（商机ID）');
  const rawToStage = requireText(params, 'toStage', 'MISSING_TO_STAGE', 'toStage（目标阶段）');
  const toStage = normalizeStage(rawToStage);
  if (!toStage) return fail('BAD_STAGE', `不认识的商机阶段「${rawToStage}」；可选：${Object.values(STAGES_CN).join('、')}`);
  const ctx = await loadOpportunityContext(id);
  if (!ctx.ok) return ctx;
  if (!canViewOpportunity(user, ctx)) return fail('FORBIDDEN', '无权推进该商机');
  const actor = objectAdminUserForOpportunity(user, ctx.raw || ctx.opportunity);
  if (!canDoAction(actor, 'opportunity.manage')) {
    return fail('FORBIDDEN', '无商机阶段推进权限（需 opportunity.manage：管理员/合伙人/业务）');
  }

  // 阶段门禁：按 fieldPolicy.stageGate 检查目标阶段前的必填字段，不绕过规则。
  const defs = getFields();
  const { values } = collectFieldValues(actor, defs, ctx);
  const gate = stageGate(toStage, values);
  if (!gate.ok) {
    const missingLabels = [...new Set(gate.missing.map((item) => item.label || item.key))];
    return fail(
      'STAGE_GATE_BLOCKED',
      `推进到「${stageNameOf(toStage)}」前还缺必填字段：${missingLabels.join('、')}`,
      { stage: toStage, missing: gate.missing },
    );
  }

  let expectedFromStage = optionalText(params, 'expectedFromStage') || null;
  if (expectedFromStage) expectedFromStage = normalizeStage(expectedFromStage) || expectedFromStage;
  const r = await changeOpportunityStage(actor, id, toStage, {
    requestId: optionalText(params, 'requestId') || null,
    note: optionalText(params, 'note') || null,
    expectedFromStage,
  });
  if (!r.ok) return r;
  return ok({
    ...r,
    opportunityId: id,
    stage: toStage,
    stageName: stageNameOf(toStage),
  });
}

// ============================================================
// CAP-041 记录跟进
// ============================================================
async function addFollowupCapability(user, params = {}) {
  const id = requireText(params, 'opportunityId', 'MISSING_OPPORTUNITY_ID', 'opportunityId（商机ID）');
  const text = requireText(params, 'text', 'MISSING_TEXT', 'text（跟进内容）');
  const requestId = optionalText(params, 'requestId') || null;
  const actionId = requestId ? `oppfu:${id}:${requestId}` : null;

  const ctx = await loadOpportunityContext(id);
  if (!ctx.ok) return ctx;
  if (!canViewOpportunity(user, ctx)) return fail('FORBIDDEN', '无权记录该商机跟进');

  if (actionId) {
    try {
      const prev = getAction(actionId);
      if (prev && prev.status === 'DONE') {
        return ok({ opportunityId: id, replayed: true, message: '该跟进已记录（幂等重放）' });
      }
    } catch { /* 幂等查询失败不阻断正常记录 */ }
  }

  const r = addFollowup(user, ctx.raw || { id }, text, { requestId });
  if (!r || r.ok === false) return r || fail('FOLLOWUP_FAILED', '跟进记录失败');

  if (actionId) {
    try {
      const db = ensureCollab();
      db.prepare('INSERT OR REPLACE INTO actions (id,actor,type,target_id,payload,status,result,created_at) VALUES (?,?,?,?,?,?,?,?)').run(
        actionId,
        user?.name || user?.userid || null,
        'opp.followup',
        id,
        JSON.stringify({ text }),
        'DONE',
        JSON.stringify({ ok: true }),
        new Date().toISOString(),
      );
    } catch { /* 审计失败不改变业务结果，但重试可能重复记录，交由上层提示 */ }
  }
  return ok({ opportunityId: id, message: r.message, text, at: new Date().toISOString() });
}

// ============================================================
// CAP-042 商机转项目
// ============================================================
async function convertOpportunityCapability(user, params = {}) {
  const id = requireText(params, 'opportunityId', 'MISSING_OPPORTUNITY_ID', 'opportunityId（商机ID）');

  // 附件迁移没有真实服务：明确返回 NOT_IMPLEMENTED，且不执行半截转换。
  const attachments = params.attachments || params.attachmentIds;
  if (Array.isArray(attachments) && attachments.length > 0) {
    return fail(
      'NOT_IMPLEMENTED',
      '商机转项目的附件迁移暂无真实服务（fileImportStore 未提供商机→项目附件绑定），本次未执行转换，避免丢失附件',
      { opportunityId: id, attachments },
    );
  }

  const ctx = await loadOpportunityContext(id);
  if (!ctx.ok) return ctx;
  if (!canViewOpportunity(user, ctx)) return fail('FORBIDDEN', '无权转换该商机');

  const opts = {};
  if (params.owners && typeof params.owners === 'object' && !Array.isArray(params.owners)) {
    opts.owners = params.owners;
  }
  if (optionalText(params, 'ownerUserid')) {
    opts.owners = { ...(opts.owners || {}), business: optionalText(params, 'ownerUserid') };
  }
  const r = await convertOpportunityToProject(user, id, opts);
  if (!r.ok) return r;
  return ok({
    ...r,
    opportunityId: id,
    notice: '商机已转项目；商机阶段未自动推进（与线上服务一致）',
  });
}

// ============================================================
// CAP-108 读取扩展信息与动态字段字典
// ============================================================
async function getOpportunityExtrasCapability(user, params = {}) {
  const id = optionalText(params, 'opportunityId') || optionalText(params, 'id');
  if (!id) {
    return ok({
      scope: 'catalog',
      extras: null,
      fields: buildFieldViews(user, null, null),
      extraLabels: EXTRA_LABELS,
    });
  }
  const ctx = await loadOpportunityContext(id);
  if (!ctx.ok) return ctx;
  if (!canViewOpportunity(user, ctx)) return fail('FORBIDDEN', '无权查看该商机扩展信息');
  if (!['admin','partner','sales'].includes(user.roleCode)) return fail('FORBIDDEN', '无权查看商机预算/赢率等敏感扩展字段');
  const record = getOppExtras(id);
  return ok({
    scope: 'opportunity',
    opportunityId: id,
    extras: extrasView(record),
    fields: buildFieldViews(user, ctx.opportunity, ctx.stage),
    extraLabels: EXTRA_LABELS,
  });
}

// ============================================================
// CAP-109 商机转项目结果查询
// ============================================================
async function getOpportunityConversionCapability(user, params = {}) {
  const id = requireText(params, 'opportunityId', 'MISSING_OPPORTUNITY_ID', 'opportunityId（商机ID）');
  const ctx = await loadOpportunityContext(id);
  if (!ctx.ok) return ctx;
  if (!canViewOpportunity(user, ctx)) return fail('FORBIDDEN', '无权查看该商机转换结果');

  let conversion = conversionOf(id);
  let conversionSource = 'mapping';
  if (!conversion) {
    // 本地映射缺失时的幂等兜底：转项目时 source 会写入 [opp:<id>] 标记。
    try {
      const remote = await findProjectBySourceMarker(`[opp:${id}]`);
      if (remote && remote.id) {
        conversion = { projectId: remote.id, projectNumber: remote.projectNumber || null, createdBy: null };
        conversionSource = 'remote_marker';
      }
    } catch { /* 远端查询失败时仍按未转换返回，不虚构结果 */ }
  }
  if (!conversion) {
    return ok({ opportunityId: id, conversion: null, converted: false, conversionSource: null });
  }
  let project = null;
  let projectReadError = null;
  try {
    project = await getProjectById(conversion.projectId);
  } catch (e) {
    projectReadError = e?.message || String(e);
  }
  return ok({
    opportunityId: id,
    converted: true,
    conversionSource,
    conversion: {
      ...conversion,
      projectNumber: conversion.projectNumber || project?.projectNumber || null,
      projectName: project?.name || null,
      projectStage: project?.stage || null,
      projectMissing: !project,
      projectReadError,
    },
  });
}

// ============================================================
// 能力清单
// ============================================================
const rawCapabilities = [
  {
    id: 'CAP-030',
    name: 'opportunity.list',
    description: '查询当前用户可见的商机列表、维护列表与单条商机详情（金额与角色字段按权限裁剪）。',
    intentExamples: ['我负责的商机有哪些', '看下在谈的商机列表', '打开这个商机的详情', '查一下深能集团的商机'],
    params: {
      id: { type: 'string', required: false, description: '商机ID；传入则返回详情' },
      keyword: { type: 'string', required: false, description: '按商机名称或客户名称模糊筛选' },
      stage: { type: 'string', required: false, description: '阶段码或中文阶段名，如 PROPOSAL / 方案阶段' },
      mine: { type: 'boolean', required: false, description: '仅看我负责/参与维护的商机' },
      limit: { type: 'number', required: false, description: '列表条数，默认100，最大200' },
      cursor: { type: 'string', required: false, description: '分页游标；使用上一页返回的 pageInfo.endCursor' },
    },
    handler: listOpportunityCapability,
  },
  {
    id: 'CAP-031',
    name: 'opportunity.create',
    description: '新建商机接入草稿：只生成待确认草稿，不发号、不写正式记录，保留编号、人员分配与待补字段。',
    intentExamples: ['建个商机，客户XX，需求是表计采集', '新开一个商机，客户是深能集团', '帮我录一条商机线索'],
    params: {
      customer: { type: 'string', required: true, description: '客户名称（真实公司/抬头，必要时先消歧）' },
      entityId: { type: 'string', required: false, description: '已建档客户单位 ID；传入时优先于按客户名称消歧' },
      name: { type: 'string', required: false, description: '商机名称；未提供时按“客户-商机”生成' },
      businessType: { type: 'string', required: false, description: '业务类型/类别，如 工业视觉、AGV、SOP' },
      requirement: { type: 'string', required: false, description: '需求描述' },
      nextStep: { type: 'string', required: false, description: '下一步动作，例如下周三发方案' },
      amountYuan: { type: 'number', required: false, description: '预估金额（元）' },
      closeDate: { type: 'string', required: false, description: '预计成交/落地日期 YYYY-MM-DD' },
      contact: { type: 'string', required: false, description: '联系人' },
      source: { type: 'string', required: false, description: '来源' },
      maintenanceOwnerUserid: { type: 'string', required: false, description: '主维护人 userid（必须已认证）' },
      decisionOwnerUserid: { type: 'string', required: false, description: '决策负责人 userid（必须已认证）' },
      collaboratorUserids: { type: 'array', required: false, description: '协作人 userid 数组' },
      approverUserid: { type: 'string', required: false, description: '无商机创建权限时选择的审核人 userid/姓名' },
    },
    handler: createOpportunityCapability,
  },
  {
    id: 'CAP-032',
    name: 'opportunity.draft.get',
    description: '读取商机接入草稿详情、当前版本与缺失字段（仅发起人/授权确认人/管理员可见）。',
    intentExamples: ['我刚才那条商机还缺什么', '看下商机草稿现在什么状态', '刚才录的商机到哪一步了'],
    params: {
      draftId: { type: 'string', required: true, description: '接入草稿ID' },
      expectedRevision: { type: 'number', required: false, description: '可选的版本校验，不一致返回 STALE_REVISION' },
    },
    handler: getIntakeDraftCapability,
  },
  {
    id: 'CAP-033',
    name: 'opportunity.draft.update',
    description: '补全或修改商机接入草稿字段与负责人，保持同一草稿、版本递增，人员先做真实身份校验。',
    intentExamples: ['技术负责人选方案工程师示例', '商机金额改成25万', '把这条草稿的主维护人改成外部合伙人', '客户名称改成深能环保'],
    params: {
      draftId: { type: 'string', required: true, description: '接入草稿ID' },
      name: { type: 'string', required: false, description: '商机名称' },
      customer: { type: 'string', required: false, description: '客户名称' },
      entityId: { type: 'string', required: false, description: '已建档客户单位 ID' },
      businessType: { type: 'string', required: false, description: '业务类型/类别' },
      amountYuan: { type: 'number', required: false, description: '预估金额（元）' },
      closeDate: { type: 'string', required: false, description: '预计成交/落地日期' },
      contact: { type: 'string', required: false, description: '联系人' },
      source: { type: 'string', required: false, description: '来源' },
      requirement: { type: 'string', required: false, description: '需求描述' },
      nextStep: { type: 'string', required: false, description: '下一步动作' },
      region: { type: 'string', required: false, description: '区域' },
      maintenanceOwnerUserid: { type: 'string', required: false, description: '主维护人 userid' },
      decisionOwnerUserid: { type: 'string', required: false, description: '决策负责人 userid' },
      collaboratorUserids: { type: 'array', required: false, description: '协作人 userid 数组' },
      roleSlots: { type: 'object', required: false, description: '岗位负责人，如 { technical: userid }' },
      expectedRevision: { type: 'number', required: false, description: '草稿版本，不一致返回 STALE_REVISION' },
    },
    handler: updateIntakeDraftCapability,
  },
  {
    id: 'CAP-034',
    name: 'opportunity.draft.confirm',
    description: '确认商机接入草稿并真实建档：发号、写 Twenty、落档案与成员，requestId 幂等防重复。',
    intentExamples: ['确认创建这条商机', '就按这个草稿建档', '把这条商机正式创建出来'],
    params: {
      draftId: { type: 'string', required: true, description: '接入草稿ID' },
      revision: { type: 'number', required: false, description: '草稿版本' },
      requestId: { type: 'string', required: false, description: '幂等请求ID；同ID重试不重复发号' },
    },
    handler: confirmIntakeCapability,
  },
  {
    id: 'CAP-035',
    name: 'opportunity.fields',
    description: '查看商机动态字段目录与当前值、选项、可编辑字段和阶段缺失项；字段权限按角色与对象范围裁剪。',
    intentExamples: ['这个商机哪些信息我能维护', '商机字段有哪些可选项', '看下这个商机还缺哪些必填项'],
    params: {
      opportunityId: { type: 'string', required: false, description: '商机ID；不传则返回全局字段目录' },
    },
    handler: listOpportunityFieldsCapability,
  },
  {
    id: 'CAP-036',
    name: 'opportunity.field.propose',
    description: '提出商机字段修改，生成 HITL 变更草稿；不直接写正式记录，绑定字段类型、版本与权限校验。',
    intentExamples: ['预计成交日改成月底', '商机金额改成30万', '把商机名称改一下'],
    params: {
      opportunityId: { type: 'string', required: true, description: '商机ID' },
      changes: { type: 'array', required: true, description: '变更列表 [{key,newValue,oldValue?,evidence?}]' },
      sourceMessageId: { type: 'string', required: false, description: '来源消息ID' },
      channelId: { type: 'string', required: false, description: '渠道ID' },
      requestId: { type: 'string', required: false, description: '幂等请求ID；同ID同载荷重试回放同一变更草稿' },
    },
    handler: proposeFieldChangeCapability,
  },
  {
    id: 'CAP-037',
    name: 'opportunity.field.confirm',
    description: '确认商机字段变更提案：按 revision 校验后整单确认并执行白名单写入，返回逐项结果与审计ID。',
    intentExamples: ['确认这次字段变更', '批准这个商机字段修改', '就按这个提案执行'],
    params: {
      opportunityId: { type: 'string', required: true, description: '商机ID' },
      draftId: { type: 'string', required: true, description: '变更提案ID' },
      revision: { type: 'number', required: false, description: '提案版本，不一致返回 STALE_REVISION' },
      requestId: { type: 'string', required: false, description: '幂等请求ID' },
    },
    handler: confirmFieldChangeCapability,
  },
  {
    id: 'CAP-038',
    name: 'opportunity.extras.save',
    description: '补充商机业务扩展信息（预算、赢率、分级、可行性等固定白名单字段），禁止任意 JSON 写入。',
    intentExamples: ['补一下商机关键情况', '这个商机预算八十万，赢率六成', '补录商机分级和竞品情况'],
    params: {
      opportunityId: { type: 'string', required: true, description: '商机ID' },
      extras: { type: 'object', required: false, description: '扩展字段对象；支持 budgetYuan/winRate/grade/feasibility/deliveryMode/competition/decisionMaker/needClear/capabilityMatch/feasiblePlan/profitable' },
    },
    handler: saveOpportunityExtrasCapability,
  },
  {
    id: 'CAP-039',
    name: 'opportunity.people.save',
    description: '调整商机主维护人、决策负责人、协作人与岗位负责人：校验真实人员后生成人员调整草稿，不直接改正式档案。',
    intentExamples: ['把商机维护人改成外部合伙人', '这个商机的决策负责人换成管理员甲', '给商机加两个协作人'],
    params: {
      opportunityId: { type: 'string', required: true, description: '商机ID' },
      maintenanceOwnerUserid: { type: 'string', required: false, description: '主维护人 userid；传空字符串可清空' },
      decisionOwnerUserid: { type: 'string', required: false, description: '决策负责人 userid；传空字符串可清空' },
      collaboratorUserids: { type: 'array', required: false, description: '协作人 userid 数组（整体替换）' },
      roleSlots: { type: 'object', required: false, description: '岗位负责人，如 { technical, commerce, finance }' },
    },
    handler: saveOpportunityPeopleCapability,
  },
  {
    id: 'CAP-040',
    name: 'opportunity.stage.change',
    description: '推进商机阶段（等价看板拖拽）：先过阶段必填门禁，再走带幂等与远端回读的一致性服务，失败不假装成功。',
    intentExamples: ['这个商机推进到方案阶段', '把商机从需求确认推到方案阶段', '这条商机进入商务谈判'],
    params: {
      opportunityId: { type: 'string', required: true, description: '商机ID' },
      toStage: { type: 'string', required: true, description: '目标阶段码或中文阶段名' },
      expectedFromStage: { type: 'string', required: false, description: '期望当前阶段，用于并发冲突校验' },
      requestId: { type: 'string', required: false, description: '幂等请求ID' },
      note: { type: 'string', required: false, description: '备注' },
    },
    handler: changeOpportunityStageCapability,
  },
  {
    id: 'CAP-041',
    name: 'opportunity.followup.add',
    description: '记录商机跟进（仅记录，不改变阶段），可选 requestId 幂等防重复。',
    intentExamples: ['客户今天确认了需求，记条跟进', '给这个商机记一条跟进：下周报价', '今天拜访客户，记录一下'],
    params: {
      opportunityId: { type: 'string', required: true, description: '商机ID' },
      text: { type: 'string', required: true, description: '跟进内容' },
      requestId: { type: 'string', required: false, description: '幂等请求ID' },
    },
    handler: addFollowupCapability,
  },
  {
    id: 'CAP-042',
    name: 'opportunity.convert',
    description: '把商机转成项目：真实创建 Twenty 项目并落唯一转换关系，支持幂等重放与责任人记录；附件迁移暂无真实服务。',
    intentExamples: ['把这个商机转成立项', '商机转项目', '这条商机可以建项目了'],
    params: {
      opportunityId: { type: 'string', required: true, description: '商机ID' },
      ownerUserid: { type: 'string', required: false, description: '项目负责人 userid（会作为业务负责人记录）' },
      owners: { type: 'object', required: false, description: '四负责人 { business, technical, commerce, finance }' },
      attachments: { type: 'array', required: false, description: '附件列表；当前无真实迁移服务，传非空会返回 NOT_IMPLEMENTED' },
    },
    handler: convertOpportunityCapability,
  },
  {
    id: 'CAP-108',
    name: 'opportunity.extras.get',
    description: '读取商机业务扩展信息与动态字段字典（含选项），字段按当前用户角色与对象范围裁剪。',
    intentExamples: ['这个商机的关键字段和可选项', '看下这个商机的扩展信息', '商机字段字典有哪些'],
    params: {
      opportunityId: { type: 'string', required: false, description: '商机ID；不传则只返回角色级字段字典' },
    },
    handler: getOpportunityExtrasCapability,
  },
  {
    id: 'CAP-109',
    name: 'opportunity.conversion.get',
    description: '查询商机转项目结果与唯一转换关系（含项目编号/名称/阶段），无转换时明确返回未转换。',
    intentExamples: ['这条商机已经转成哪个项目', '商机转项目的结果查一下', '这个商机建项目了吗'],
    params: {
      opportunityId: { type: 'string', required: true, description: '商机ID' },
    },
    handler: getOpportunityConversionCapability,
  },
];

/** 统一身份守卫：缺少 user 时抛 MISSING_USER，避免服务退化为全量读取。 */
function requireUser(user) {
  if (!user || String(user.userid || '').trim() === '') missing('user（当前用户）', 'MISSING_USER');
}

function guardHandler(fn) {
  return async function guardedHandler(user, params = {}) {
    requireUser(user);
    const result = await fn(user, params || {});
    // 统一 registry.executeCapability 以「抛出 error.code」表达失败；
    // 服务返回 {ok:false,code,message} 时在此转成异常，绝不把失败包成成功。
    if (result && typeof result === 'object' && result.ok === false) {
      const err = new Error(result.message || result.code || 'CAPABILITY_FAILED');
      err.code = result.code || 'CAPABILITY_FAILED';
      Object.assign(err, result);
      throw err;
    }
    return result;
  };
}

const MODE_BY_ID = { 'CAP-030':'READ','CAP-031':'WRITE','CAP-032':'READ','CAP-033':'WRITE','CAP-034':'WRITE','CAP-035':'READ','CAP-036':'WRITE','CAP-037':'APPROVE','CAP-038':'WRITE','CAP-039':'WRITE','CAP-040':'WRITE','CAP-041':'WRITE','CAP-042':'WRITE','CAP-108':'READ','CAP-109':'READ' };
for (const c of rawCapabilities) { if (!c.mode) c.mode = MODE_BY_ID[c.id] || 'READ'; }export const capabilities = rawCapabilities.map((c) => Object.freeze({ ...c, handler: guardHandler(c.handler) }));
