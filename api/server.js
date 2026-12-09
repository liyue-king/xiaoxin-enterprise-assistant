/**
 * Xiaoxin · 个人工作台只读 API（真实数据，来自 Twenty + 本地协作库）
 *
 * 无第三方框架，用 Node 内置 http。仅只读，不写业务数据。
 * 身份：生产应由企微网页授权换取；此处支持 X-User / ?user= 指定企微 userid，
 * 缺省用管理员（仅演示）。响应按岗位权限裁剪。
 *
 * 路由：
 *   GET /api/me
 *   GET /api/workbench       —— 首页聚合：kpis、decisions、projects、handoffs、tasks
 *   GET /api/projects         —— 项目列表（按范围）
 *   GET /api/projects/:id     —— 项目详情（含四负责人/最近日报/进度）
 *   GET /api/my-tasks         —— 本人任务（真实）
 *   GET /api/opportunities    —— 商机（金额按权限）
 *   GET /api/org              —— 组织架构
 * 静态：/ 与 /assets/* 服务 web/ 目录（Vue 前端）
 */
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, stat, access } from 'node:fs/promises';
import { existsSync, constants as fsConstants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';
import { config } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import {
  resolveUser,
  resolveUserByEmail,
  listVerifiedUsers,
  organizationDirectory,
  canAccessProject,
  canReadField,
  canDoAction,
} from '../src/core/authz.js';
import {
  listProjectsRaw,
  getProjectById,
  getOpportunityById,
  findProjectsRaw,
  listMyTasks,
  listOpportunitiesRaw,
  ownerMappingOf,
  wecomOfMember,
} from '../src/core/repo.js';
import { getProfile, listMembers } from '../src/core/collab/opportunityProfile.js';
import { canSeeOpportunityStrict } from '../src/core/collab/visibility.js';
import { hasTestDataMarker, isTestOpportunityRecord } from '../src/core/collab/testData.js';
import { getOwners } from '../src/core/conv/projectOwners.js';
import { getProjectMembers, setProjectMemberRole } from '../src/core/collab/projectMembers.js';
import { proposalForUser } from '../src/core/projectView.js';
import { latestProposal } from '../src/core/store.js';
import { reportsForProject, archiveReport, normalizeDaily, extractDaily } from '../src/core/daily.js';
import { scanTaskAlerts, aggregateMyTasks } from '../src/core/tasks.js';
import { listPending } from '../src/core/kbworkflow.js';
import { listSuggestions } from '../src/core/rules.js';
import * as A from '../src/core/collab/actions.js';
import { createAndDispatch } from '../src/core/collab/intakeService.js';
import { getIntakeExtras } from '../src/core/collab/intakeExtras.js';
import { getOppExtras, saveOppExtras } from '../src/core/collab/oppExtras.js';
import { listSkills } from '../src/core/kb/skills.js';
import * as PS from '../src/core/collab/proposalService.js';
import * as storeMod from '../src/core/store.js';
import * as FL from '../src/core/collab/financeLedger.js';
import * as KB from '../src/core/collab/knowledge.js';
import * as HR from '../src/core/collab/hrAssets.js';
import * as OAUTH from '../src/core/authz/wecomOAuth.js';
import * as sessionMod from '../src/core/authz/session.js';
import * as BOT_HANDOFF from '../src/core/authz/botHandoff.js';
import * as CD from '../src/core/collab/changeDraft.js';
import { responseFromDshRun } from '../src/core/agent/dshEngine.js';
import { executeConfirmedDraft } from '../src/core/collab/changeExecutor.js';
import { destinationPath, legacyWorkspacePath } from '../src/core/workbenchLinks.js';
import * as OPC from '../src/core/collab/opportunityConvert.js';
import {
  buildExecutionResponse,
  createCrmCompanyResponse,
  handleServiceRoutes,
  failToHttp as failToHttpSvc,
} from './routes-service.js';
import * as CRM from '../src/core/crm/interactions.js';
import * as IDENT from '../src/core/identity/service.js';
import { handleAdminWecomBindDecision } from './identityBindingRoutes.js';
import * as EMAILAUTH from '../src/core/identity/emailAuth.js';
import * as REM from '../src/core/crm/reminders.js';
import * as OCCURRENCE from '../src/core/reminders/occurrence.js';
import { scanOpportunityReminders } from '../src/core/reminders/opportunityScanner.js';
import { buildRelationshipDraft } from '../src/core/crm/relationshipCards.js';
import * as OB from '../src/core/crm/outbox.js';
import * as FILES from '../src/core/files/store.js';
import { parseMultipart } from '../src/core/files/multipart.js';
import {
  featureDisabled,
  getReleaseInfo,
  isApiAllowed,
  isFullRelease,
} from '../src/core/releaseProfile.js';

const log = createLogger(config.app.logLevel);
const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, '..', 'web');
const DATA_DIR = process.env.DATA_DIR || join(__dirname, '..', 'data');
const PORT = Number(process.env.WORKBENCH_PORT || 8090);

async function recordDshAttachmentEvent({
  userid,
  scopeKey,
  source,
  chattype = 'single',
  chatid = '',
  messageId,
  requestKey,
  filename = null,
  attachmentType = 'file',
  attachmentId = null,
  declaredSize = null,
  actualSize = null,
  supportStatus,
  reasonCode = null,
  response,
}) {
  try {
    const { recordDshInboundEvent } = await import('../src/core/agent/dshInboundEvent.js');
    const safeFilename = filename == null ? null : String(filename).slice(0, 255);
    return await recordDshInboundEvent({
      userid,
      scopeKey,
      source,
      chattype,
      chatid,
      messageId,
      requestKey,
      text: safeFilename ? `[附件] ${safeFilename}` : '[附件]',
      response,
      kind: 'attachment',
      attachment: {
        type: attachmentType,
        filename: safeFilename,
        ...(attachmentId ? { attachmentId: String(attachmentId) } : {}),
        declaredSize,
        actualSize,
        supportStatus,
        ...(reasonCode ? { reasonCode: String(reasonCode).slice(0, 120) } : {}),
      },
      onError: (error) => log.warn(`${source || 'inbound'} 附件 DSH 事件记录失败`, error),
    });
  } catch (error) {
    log.warn(`${source || 'inbound'} 附件 DSH 事件记录失败`, error);
    return null;
  }
}

const DEFAULT_UID = process.env.WORKBENCH_DEFAULT_USER || 'wo-demo-user';
const ROLE_CN = { admin: '企业负责人', partner: '高级合伙人', sales: '业务专员', solution: '方案工程师', rd: '研发工程师', commerce: '商务专员', finance: '财务经理' };
const STAGE_CN = { DRAFT:'草稿',COLLECTING:'信息收集',PROPOSAL:'方案编制',REVIEW:'商务审核',REVISION:'方案修改',QUOTING:'商务跟进',NEGOTIATION:'商务谈判',DELIVERING:'交付',ACCEPTANCE:'验收',DONE:'已完成',CLOSED:'关闭取消',DESIGNING:'方案设计',COMMERCIAL:'商务阶段',FIELD_TEST:'现场测试',SHELVED:'项目搁置',REQ_COLLECTING:'收集需求',BIDDING:'项目招标' };

function stageCn(s){ return STAGE_CN[s] || s || '-'; }
// 早会行动项/会议：DB snake_case → 前端 camelCase 映射（V2 §5）
function mapActionItem(it) {
  return {
    id: it.id, meetingId: it.meeting_id, text: it.text,
    ownerName: it.owner_name || null, ownerUserid: it.owner_userid || null,
    dueDate: it.due_date || null, projectId: it.project_id || null,
    evidence: it.evidence || null, status: it.status, taskId: it.task_id || null,
    reason: it.reason || null, updatedAt: it.updated_at || null,
  };
}
function mapMeeting(m) {
  return {
    id: m.id, bizDate: m.biz_date, organizerName: m.organizer_name || null,
    organizerUserid: m.organizer_userid || null, source: m.source, status: m.status,
    rawText: m.raw_text || '', itemCount: m.itemCount != null ? m.itemCount : undefined,
    createdAt: m.created_at || null,
  };
}
function fmtMoney(amount) {
  if (!amount?.amountMicros) return null;
  const y = Number(amount.amountMicros) / 1_000_000;
  return y >= 10000 ? (y / 10000).toFixed(1) + ' 万' : y.toLocaleString() + ' 元';
}

function userNameOfRecord(userid) {
  if (!userid) return null;
  try {
    return resolveUser(userid)?.name || String(userid);
  } catch {
    return String(userid);
  }
}

function opportunityAssignment(o) {
  const profile = getProfile(o.id);
  const maintenanceOwnerUserid = profile?.maintenance_owner_userid || null;
  const decisionOwnerUserid = profile?.decision_owner_userid || null;
  const upstreamOwnerUserid = o.ownerMemberId ? wecomOfMember(o.ownerMemberId) : null;
  const ownerUserid = maintenanceOwnerUserid || upstreamOwnerUserid;
  const ownerMemberId = o.ownerMemberId || ownerMappingOf(ownerUserid).memberId || null;
  const ownerSyncStatus = !ownerUserid
    ? 'UNASSIGNED'
    : (ownerMemberId ? 'SYNCED' : 'LOCAL_ONLY');
  let collaboratorUserids = [];
  if (profile?.local_id) {
    try {
      collaboratorUserids = listMembers(profile.local_id)
        .filter((member) => member.role === 'collaborator')
        .map((member) => member.userid);
    } catch { /* keep empty when the optional member table is unavailable */ }
  }
  return {
    ownerUserid,
    ownerName: userNameOfRecord(ownerUserid),
    ownerMemberId,
    ownerSyncStatus,
    ownerSyncReason: ownerSyncStatus === 'LOCAL_ONLY' ? 'TWENTY_MEMBER_NOT_MAPPED' : null,
    upstreamOwnerUserid,
    maintenanceOwnerUserid,
    maintenanceOwnerName: userNameOfRecord(maintenanceOwnerUserid),
    decisionOwnerUserid,
    decisionOwnerName: userNameOfRecord(decisionOwnerUserid),
    collaboratorUserids,
  };
}

function userFromReq(req, url) {
  // 1) 服务端签发的会话 Cookie（真实登录态，身份由令牌决定）
  const { tokenFromCookie, verifySession } = sessionMod;
  const tok = tokenFromCookie(req.headers['cookie']);
  const sess = tok ? verifySession(tok) : null;
  if (sess) {
    try { return resolveUser(sess.uid); } catch { /* fallthrough */ }
  }
  // 2) 未登录：仅当开启 dev 登录且显式传 X-User / ?user 时接受（供 API 脚本/测试）；
  //    不自动回退默认账号，浏览器必须走登录页拿 Cookie
  if (sessionMod.DEV_LOGIN) {
    const uid = req.headers['x-user'] || url.searchParams.get('user');
    if (uid) { try { return resolveUser(uid); } catch { return null; } }
  }
  return null; // 未认证
}

/** 项目视图 → 前端卡片模型（含权限裁剪） */
function projectWithLocalMembers(project) {
  if (!project) return project;
  let members = {};
  try { members = getProjectMembers(project.id) || {}; } catch { members = {}; }
  const memberUserIds = Object.values(members)
    .map((member) => member?.userid)
    .filter(Boolean);
  return {
    ...project,
    memberUserIds: [...new Set([
      ...(Array.isArray(project.memberUserIds) ? project.memberUserIds : []),
      ...memberUserIds,
    ].map(String))],
  };
}

function projectCard(user, p) {
  let owners = {};
  try { owners = getProjectMembers(p.id) || getOwners(p.id) || {}; } catch { owners = getOwners(p.id) || {}; }
  return {
    id: p.id,
    number: p.projectNumber,
    name: p.name,
    stage: stageCn(p.stage),
    stageCode: p.stage,
    businessType: p.businessType,
    workshop: p.workshop,
    requirement: p.requirement,
    deliveryDate: p.deliveryDate ? String(p.deliveryDate).slice(0, 10) : null,
    company: p.company?.name || null,
    owners,
    ownerAssigned: Boolean(p.ownerMemberId || owners.business || owners.technical || owners.commerce || owners.finance),
    updatedAt: p.updatedAt || null,
  };
}

async function buildCrmWorkbench(user) {
  let opportunities = [];
  let projects = [];
  let tasks = [];
  let degraded = false;
  try {
    opportunities = await listOpportunitiesRaw({ limit: 100, user });
  } catch (e) {
    degraded = true;
    log.warn('CRM workbench opportunities: ' + e.message);
  }
  let openProjects = [];
  try {
    const all = (await listProjectsRaw({ limit: 300 })).map(projectWithLocalMembers);
    const inScope = all.filter((p) => canAccessProject(user, p, { stageRoles: true, strictVisibility: true }));
    openProjects = inScope.filter((p) => !['DONE', 'CLOSED'].includes(p.stage));
    projects = openProjects
      .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))
      .slice(0, 12)
      .map((p) => projectCard(user, p));
  } catch (e) {
    log.warn('CRM workbench projects: ' + e.message);
  }
  let alerts = { overdue: [], dueToday: [], dueTomorrow: [] };
  try {
    alerts = await scanTaskAlerts();
  } catch (e) {
    log.warn('CRM workbench tasks: ' + e.message);
  }
  const mine = (arr) => arr.filter((t) => t.assigneeName === user.name);
  const myOverdue = mine(alerts.overdue);
  const myToday = mine(alerts.dueToday);
  const myTomorrow = mine(alerts.dueTomorrow);
  tasks = [
    ...myOverdue.map((t) => ({ ...t, bucket: 'overdue' })),
    ...myToday.map((t) => ({ ...t, bucket: 'dueToday' })),
    ...myTomorrow.map((t) => ({ ...t, bucket: 'dueTomorrow' })),
  ];
  const active = opportunities
    .filter((o) => !isTestOpportunityRecord(o))
    .filter((o) => !['LOST', 'CLOSED'].includes(String(o.stage || '').toUpperCase()));
  const silentBefore = Date.now() - 14 * 24 * 60 * 60 * 1000;
  const silent = active.filter((o) => {
    const updated = Date.parse(o.updatedAt || '');
    return Number.isFinite(updated) && updated < silentBefore;
  });
  const canAmount = canReadField(user, 'opportunity.amount');
  const recent = active.slice(0, 12).map((o) => ({
    id: o.id,
    name: o.name,
    stage: stageCn(o.stage),
    stageCode: o.stage,
    company: o.company?.name || null,
    closeDate: o.closeDate ? String(o.closeDate).slice(0, 10) : null,
    amount: canAmount ? fmtMoney(o.amount) : null,
    amountHidden: !canAmount,
    updatedAt: o.updatedAt || null,
  }));
  return {
    me: { name: user.name, role: user.roleCode, roleName: ROLE_CN[user.roleCode] || user.roleCode },
    kpis: {
      openProjects: openProjects.length,
      myTasks: tasks.length,
      overdue: myOverdue.length,
      decisions: 0,
      activeOpportunities: active.length,
      silentOpportunities: silent.length,
    },
    decisions: [],
    projects,
    tasks,
    opportunities: recent,
    crm: {
      activeOpportunities: active.length,
      silentOpportunities: silent.length,
      recent,
      degraded,
    },
    dataTime: new Date().toISOString(),
  };
}

function visibleCrmRows(items, user, url) {
  const includeTests = user?.roleCode === 'admin'
    && url.searchParams.get('includeTests') === '1';
  if (includeTests) return items;
  return items.filter((item) => {
    const names = [item?.name, ...(Array.isArray(item?.memberNames) ? item.memberNames : [])];
    return !names.some((name) => hasTestDataMarker(name));
  });
}

async function buildWorkbench(user) {
  if (!isFullRelease()) return buildCrmWorkbench(user);
    const all = (await listProjectsRaw({ limit: 300 })).map(projectWithLocalMembers);
  const inScope = all.filter((p) => canAccessProject(user, p, { stageRoles: true, strictVisibility: true }));
  const openProjects = inScope.filter((p) => !['DONE', 'CLOSED'].includes(p.stage));

  // 任务（真实）：scanTaskAlerts 已按姓名前缀/assignee 归属
  let alerts = { overdue: [], dueToday: [], dueTomorrow: [] };
  try { alerts = await scanTaskAlerts(); } catch (e) { log.warn('scanTaskAlerts: ' + e.message); }
  const mine = (arr) => arr.filter((t) => t.assigneeName === user.name);
  const myOverdue = mine(alerts.overdue), myToday = mine(alerts.dueToday), myTomorrow = mine(alerts.dueTomorrow);

  // 待决策（管理员/合伙人视角；来自本地真实队列）
  const decisions = [];
  if (['admin'].includes(user.roleCode)) {
    const kb = listPending().length;
    if (kb) decisions.push({ id: 'kb', title: `知识入库审批`, detail: `${kb} 份资料待审`, kind: 'kb' });
    const sug = listSuggestions('PENDING').length;
    if (sug) decisions.push({ id: 'rule', title: `规则建议待审`, detail: `${sug} 条`, kind: 'rule' });
  }
  if (['admin', 'partner'].includes(user.roleCode) && alerts.overdue.length) {
    decisions.push({ id: 'overdue', title: `逾期任务 ${alerts.overdue.length} 项`, detail: '需关注并协调', kind: 'overdue' });
  }

  const projects = openProjects
    .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))
    .slice(0, 12)
    .map((p) => projectCard(user, p));

  return {
    me: { name: user.name, role: user.roleCode, roleName: ROLE_CN[user.roleCode] || user.roleCode },
    kpis: {
      openProjects: openProjects.length,
      myTasks: myOverdue.length + myToday.length + myTomorrow.length,
      overdue: myOverdue.length,
      decisions: decisions.length,
    },
    decisions,
    projects,
    tasks: [
      ...myOverdue.map((t) => ({ ...t, bucket: 'overdue' })),
      ...myToday.map((t) => ({ ...t, bucket: 'dueToday' })),
      ...myTomorrow.map((t) => ({ ...t, bucket: 'dueTomorrow' })),
    ],
    dataTime: new Date().toISOString(),
  };
}

// 员工今日工作（§7 / F06）：复用统一聚合 aggregateMyTasks（task_work + twenty 双源去重、
// Asia/Shanghai 时区、上游失败 ok:false 不冒充 0），todayOf 与机器人 listMyTasks 同一口径。
async function todayOf(user) {
  let agg;
  try {
    agg = await aggregateMyTasks(user);
  } catch (e) {
    log.warn('assistant/today aggregate: ' + e.message);
    return { ok: false, code: 'UPSTREAM', message: '任务数据暂不可用：' + e.message };
  }
  if (!agg || agg.ok === false) {
    return { ok: false, code: 'UPSTREAM', message: (agg && agg.error) || '任务数据暂不可用' };
  }
  // 今日工作视图保留原字段名（前端兼容）：tasks 显示「今日到期/逾期未完成」，
  // pendingChanges 保留待确认。数字口径以聚合的 dueToday 为准。
  const tasks = [...agg.dueToday, ...agg.overdue].map((t) => ({
    taskId: t.taskId, title: t.title, dueAt: t.dueAt, status: t.status, projectNumber: t.projectNumber,
  }));
  const pendingChanges = agg.pendingConfirm.map((d) => ({
    draftId: d.draftId, confirmNo: d.confirmNo,
    summary: `${d.targetType || '变更'}·${d.targetId || d.draftId}${d.itemCount != null ? `（${d.itemCount}项）` : ''}`,
  }));
  return {
    ok: true,
    date: agg.date,
    tasks,
    pendingChanges,
    // 口径明确的四类计数（前端「今日待办」用 dueTodayCount，不是数组长度）
    counts: {
      dueToday: agg.dueToday.length,
      overdue: agg.overdue.length,
      open: agg.open.length,
      pendingConfirm: agg.pendingConfirm.length,
    },
    partial: !!agg.partial,
    errors: agg.errors || [],
  };
}

async function projectDetail(user, id) {
  const p = projectWithLocalMembers(await getProjectById(id));
  if (!p) return null;
  if (!canAccessProject(user, p, { stageRoles: true, strictVisibility: true })) return { forbidden: true };
  let owners = {};
  try { owners = getProjectMembers(id) || getOwners(id) || {}; } catch { owners = getOwners(id) || {}; }
  const prop = latestProposal(id);
  const reports = reportsForProject(id, 5);
  return {
    ...projectCard(user, p),
    owners,
    proposal: proposalForUser(user, prop),
    reports: reports.map((r) => ({ date: r.date, user: r.userName, done: r.done.map((i) => i.what), blockers: r.blockers.map((i) => i.what) })),
  };
}

// 项目进度（V2 §4）：读取已归档日报，按业务日期倒序分页；不从文字猜完成百分比。
async function projectProgress(user, id, { limit, offset }) {
  const p = await getProjectById(id);
  if (!p) return { notFound: true };
  if (!canAccessProject(user, p, { stageRoles: true, strictVisibility: true })) return { forbidden: true };
  const raw = reportsForProject(id, 100000) || [];
  const items = raw
    .map((r) => ({
      reportId: r.id || null,
      date: r.date || '未填写',
      submitter: r.userName || '未填写',
      done: Array.isArray(r.done) ? r.done.map((i) => (i && i.what !== undefined ? i.what : i)).filter((x) => x !== undefined && x !== null && x !== '') : [],
      blockers: Array.isArray(r.blockers) ? r.blockers.map((i) => (i && i.what !== undefined ? i.what : i)).filter((x) => x !== undefined && x !== null && x !== '') : [],
      next: Array.isArray(r.plan) ? r.plan.map((i) => (i && i.what !== undefined ? i.what : i)).filter((x) => x !== undefined && x !== null && x !== '') : [],
      source: r.source || 'daily',
    }))
    .sort((a, b) => {
      const da = a.date === '未填写' ? '' : String(a.date);
      const db = b.date === '未填写' ? '' : String(b.date);
      return db.localeCompare(da);
    });
  const total = items.length;
  const l = Math.max(0, Math.min(500, Number(limit) || 20));
  const o = Math.max(0, Number(offset) || 0);
  const page = items.slice(o, o + l);
  let updatedAt = p.updatedAt || null;
  if (!updatedAt) updatedAt = raw[0]?.confirmedAt || null;
  return { ok: true, projectId: id, stage: stageCn(p.stage), updatedAt, page: { limit: l, offset: o, total }, items: page };
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
  res.end(body);
}

function healthPayload() {
  return {
    ok: true,
    status: 'ok',
    profile: getReleaseInfo().profile,
    buildCodeHash: String(process.env.BUILD_CODE_HASH || 'dev'),
  };
}

function publicAgentRun(run, artifactEvent = null) {
  const artifactId = String(artifactEvent?.payload?.artifactId || '');
  const validArtifactId = /^art-[A-Za-z0-9_-]+$/.test(artifactId)
    ? artifactId
    : '';
  const inputText = String(run.metadata?.input?.text || '').trim().slice(0, 50000);
  const inputMessageId = String(run.metadata?.input?.messageId || '').trim();
  const reply = isDshTerminalStatus(run.status)
    ? publicAssistantReply(responseFromDshRun(run).response)
    : null;
  return {
    id: run.id,
    status: run.status,
    taskId: run.task_id,
    engine: run.engine,
    engineVersion: run.engine_version,
    errorCode: run.error_code,
    result: run.result,
    inputText,
    inputMessageId: inputMessageId || null,
    dshSessionId: run.dsh_session_id,
    usageSource: run.usageSource,
    provider: run.provider,
    model: run.model,
    inputTokens: run.input_tokens,
    outputTokens: run.output_tokens,
    cacheReadTokens: run.cache_read_tokens,
    cacheWriteTokens: run.cache_write_tokens,
    reasoningTokens: run.reasoning_tokens,
    totalTokens: run.total_tokens,
    usage: run.usage,
    reply,
    ...(run.status === 'COMPLETED' && validArtifactId ? {
      artifactIds: [validArtifactId],
      objectRef: {
        type: 'artifact',
        id: validArtifactId,
      },
      actions: [{
        type: 'open_file',
        label: '下载文件',
        objectType: 'artifact',
        objectId: validArtifactId,
      }],
    } : {}),
    createdAt: run.created_at,
    updatedAt: run.updated_at,
  };
}

function isDshTerminalStatus(status) {
  return ['COMPLETED', 'AWAITING_INPUT', 'FAILED', 'UNKNOWN', 'CANCELLED']
    .includes(String(status || '').toUpperCase());
}

function publicAssistantReply(response) {
  if (!response || typeof response !== 'object') return null;
  const actions = Array.isArray(response.actions)
    ? response.actions.map((action) => {
      if (!action || typeof action !== 'object') return action;
      const {
        token: _token,
        ownerUserid: _ownerUserid,
        ...publicAction
      } = action;
      return publicAction;
    })
    : [];
  return { ...response, actions };
}

function hasDshIntakeConfirmationAction(reply) {
  return Boolean(
    reply
    && reply.status === 'awaiting_confirmation'
    && Array.isArray(reply.actions)
    && reply.actions.some((action) => (
      action?.type === 'confirm_draft'
      && (action.objectType === 'dsh_opportunity_intake' || action.draftId)
    )),
  );
}

function withoutDshIntakeConfirmationActions(reply, reason) {
  if (!reply || typeof reply !== 'object') return reply;
  return {
    ...reply,
    actions: Array.isArray(reply.actions)
      ? reply.actions.filter((action) => !(
        action?.type === 'confirm_draft'
        || action?.type === 'cancel_draft'
        || action?.objectType === 'dsh_opportunity_intake'
      ))
      : [],
    summary: [reply.summary, reason].filter(Boolean).join('\n'),
  };
}

async function markDshReplyPresented(reply) {
  if (!hasDshIntakeConfirmationAction(reply)) return reply;
  const runId = String(reply.runId || '').trim();
  if (!runId) {
    return withoutDshIntakeConfirmationActions(
      reply,
      '确认卡缺少运行标识，请重新查看草稿。',
    );
  }
  const { markPresentedForRun } = await import('../src/core/agent/dshIntakeTools.js');
  const marked = markPresentedForRun({ runId });
  if (marked.ok) return reply;
  if (marked.code === 'CONFIRMATION_NOT_PRESENTED') {
    const action = reply.actions.find((candidate) => (
      candidate?.type === 'confirm_draft'
      && (candidate.objectType === 'dsh_opportunity_intake' || candidate.draftId)
    ));
    if (
      action?.draftId
      && Number.isInteger(Number(action.expectedRevision))
      && action.expectedRevision >= 0
    ) {
      try {
        const { getDb } = await import('../src/core/conv/db.js');
        const delivered = getDb().prepare(
          `SELECT 1
           FROM dsh_intake_presentations
           WHERE run_id=? AND draft_id=? AND revision=? AND status='PRESENTED'
             AND (expires_at IS NULL OR expires_at>?)
           ORDER BY created_at DESC
           LIMIT 1`,
        ).get(
          runId,
          String(action.draftId),
          Number(action.expectedRevision),
          new Date().toISOString(),
        );
        if (delivered) return reply;
      } catch { /* missing presentation metadata falls through to fail closed */ }
    }
  }
  return withoutDshIntakeConfirmationActions(
    reply,
    marked.code === 'STALE_CONFIRMATION'
      ? '草稿在展示后已变化，请重新查询最新草稿。'
      : '确认卡已失效，请重新查看草稿后再确认。',
  );
}

async function publicDeliveredReply(reply) {
  const response = reply?.response && typeof reply.response === 'object'
    ? {
      ...reply.response,
      runId: reply.response.runId || reply.meta?.runId || null,
      requestId: reply.response.requestId || reply.meta?.requestKey || null,
    }
    : reply;
  return publicAssistantReply(await markDshReplyPresented(response));
}

async function publicAgentRunForWeb(run, artifactEvent = null) {
  const output = publicAgentRun(run, artifactEvent);
  output.reply = await markDshReplyPresented(output.reply);
  return output;
}

async function runMatchesConversationScope(run, user, conversationId) {
  const source = String(run?.metadata?.input?.source || '').trim().toLowerCase();
  if (source !== 'web') return true;
  const requestedConversation = String(conversationId || '').trim();
  if (!requestedConversation) return false;
  const { buildWebAssistantScope } = await import('../src/core/agent/webAssistant.js');
  const scope = buildWebAssistantScope({
    actorUserId: user.userid,
    conversationId: requestedConversation,
  });
  return Boolean(scope.ok && scope.scopeKey === run.scope_key);
}

async function readinessPayload() {
  const checks = { database: 'fail', dataDir: 'fail', twenty: 'fail' };

  try {
    const { ensureCollab } = await import('../src/core/collab/schema.js');
    const row = ensureCollab().prepare('SELECT 1 AS ok').get();
    if (Number(row?.ok) === 1) checks.database = 'ok';
  } catch { /* readiness reports the failed component without leaking details */ }

  try {
    const info = await stat(DATA_DIR);
    await access(DATA_DIR, fsConstants.R_OK);
    if (info.isDirectory()) checks.dataDir = 'ok';
  } catch { /* readiness reports the failed component without leaking details */ }

  try {
    const base = new URL(config.twenty.baseUrl);
    const probe = new URL('/healthz', base);
    const response = await fetch(probe, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(3000),
    });
    if (response.status < 500) checks.twenty = 'ok';
  } catch { /* readiness reports the failed component without leaking details */ }

  const ok = Object.values(checks).every((value) => value === 'ok');
  return {
    ok,
    status: ok ? 'ready' : 'not_ready',
    profile: getReleaseInfo().profile,
    buildCodeHash: String(process.env.BUILD_CODE_HASH || 'dev'),
    checks,
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const EMAIL_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const EMAIL_LOGIN_MAX_ATTEMPTS = 20;
const emailLoginAttempts = new Map();

function requestIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket?.remoteAddress || 'unknown';
}

function requestUsesHttps(req) {
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return forwarded === 'https' || req.socket?.encrypted === true;
}

function sessionCookie(req, token, maxAge = 12 * 3600) {
  return `sid=${encodeURIComponent(token)}; HttpOnly;${requestUsesHttps(req) ? ' Secure;' : ''} Path=/; SameSite=Lax; Max-Age=${maxAge}`;
}

function emailLoginLimit(req, email) {
  const now = Date.now();
  if (emailLoginAttempts.size > 5000) {
    for (const [key, value] of emailLoginAttempts) {
      if (value.resetAt <= now) emailLoginAttempts.delete(key);
    }
  }
  const keys = [`ip:${requestIp(req)}`, `email:${String(email || '').trim().toLowerCase()}`];
  for (const key of keys) {
    const current = emailLoginAttempts.get(key);
    if (current && current.resetAt > now && current.count >= EMAIL_LOGIN_MAX_ATTEMPTS) {
      return { limited: true, retryAfter: Math.max(1, Math.ceil((current.resetAt - now) / 1000)) };
    }
  }
  return { limited: false };
}

function recordEmailLoginFailure(req, email) {
  const now = Date.now();
  const keys = [`ip:${requestIp(req)}`, `email:${String(email || '').trim().toLowerCase()}`];
  for (const key of keys) {
    const current = emailLoginAttempts.get(key);
    if (!current || current.resetAt <= now) {
      emailLoginAttempts.set(key, { count: 1, resetAt: now + EMAIL_LOGIN_WINDOW_MS });
    } else {
      current.count += 1;
    }
  }
}

function clearEmailLoginLimit(email) {
  emailLoginAttempts.delete(`email:${String(email || '').trim().toLowerCase()}`);
}

/** 服务层失败码 → HTTP 状态（未列出的按 BAD_* → 400） */
function codeToHttp(code) {
  if (!code) return 400;
  if (code === 'FORBIDDEN' || code === 'UNAUTHORIZED' || code === 'CONFIRMER_FORBIDDEN') return 403;
  if (code === 'NOT_FOUND' || code === 'NO_OPPORTUNITY' || code === 'NO_ITEMS' || code === 'NO_CONFIRMERS'
    || code === 'NO_ITEM' || code === 'NO_OWNER' || code === 'NO_MEETING') return 404;
  if (/^STALE_/.test(code)) return 409;
  if (code === 'REMOTE_FAILED') return 502;
  if (code === 'REMOTE_UNKNOWN' || code === 'REMOTE_DIVERGED') return 202;
  if (code === 'EXPIRED') return 409;
  return 400;
}

/**
 * S3 存疑项失败透传：服务层返回 {ok:false,blocked:true,code,blockers} 时，
 * 既有路由（accept/submit/meetings/daily 等）不得回 200，须按 code 映射 4xx。
 * 返回 null 表示该结果无需拦截（正常放行 / 兼容旧语义）。
 */
function s3Status(r) {
  if (!r || typeof r !== 'object') return null;
  if (r.ok !== false) return null;
  if (r.blocked === true || Array.isArray(r.blockers)) {
    return failToHttpSvc(r.code); // CONTRACT_* → 409、FORBIDDEN → 403 等
  }
  return null;
}

function canAccessFileAsset(user, asset) {
  if (!user || !asset) return false;
  if (user.roleCode === 'admin') return true;
  if (asset.uploader && String(asset.uploader) === String(user.userid)) return true;
  const linkedType = String(asset.linked_type || '').toLowerCase();
  const linkedId = String(asset.linked_id || '');
  if (!linkedId) return false;
  if (linkedType === 'opportunity' || linkedType === 'opportunities') {
    return canSeeOpportunityStrict(user, { id: linkedId });
  }
  if (linkedType === 'contract' || linkedType === 'finance') {
    return canDoAction(user, 'finance.view');
  }
  if (linkedType === 'project') {
    return canDoAction(user, 'project.advance');
  }
  if (linkedType === 'customer' || linkedType === 'company') {
    return canDoAction(user, 'crm.write');
  }
  return false;
}

/**
 * 本地执行器：把 changeDraft.confirm 返回的 executionList 落到真实业务。
 * 逐项 markItemResult(SUCCEEDED/FAILED/UNKNOWN)，全部后 markDone；返回真实结果。
 */

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

function isMobileWorkspaceRequest(req) {
  const ua = String(req.headers['user-agent'] || '');
  return /iPhone|iPad|iPod|Android|Mobile/i.test(ua);
}

/**
 * Bot 票据由私聊生成时无法预知点击设备；兑换时按 User-Agent 把桌面入口
 * 切到移动入口，避免手机打开 /workspace-v2 后被移动端隐藏而出现空白页。
 */
function mobileWorkspaceTarget(req, target) {
  const legacy = legacyWorkspacePath(target);
  const value = legacy || String(target || '/');
  if (!isMobileWorkspaceRequest(req)) return value;
  if (value.startsWith('/m/workspace-v2')) return value;
  if (value.startsWith('/workspace-v2')) {
    return `/m/workspace-v2${value.slice('/workspace-v2'.length)}`;
  }
  try {
    const url = new URL(value, 'http://workspace.local');
    if (url.pathname === '/') {
      const module = url.searchParams.get('module');
      const mapped = module ? destinationPath(`view:${module}`) : '/workspace-v2#/home';
      if (mapped.startsWith('/workspace-v2')) {
        return `/m/workspace-v2${mapped.slice('/workspace-v2'.length)}`;
      }
    }
  } catch {
    // keep the original same-origin target when it is not a parseable path
  }
  return value;
}

async function serveStatic(res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel === '/workspace-v2' || rel === '/workspace-v2/') {
    rel = '/v2-build/packages/web/index.html';
  }
  if (rel === '/m/workspace-v2' || rel === '/m/workspace-v2/') {
    rel = '/v2-build/packages/mobile/index.html';
  }
  const full = normalize(join(WEB_DIR, rel));
  if (!full.startsWith(WEB_DIR)) { res.writeHead(403); res.end('forbidden'); return; }
  if (!existsSync(full)) { res.writeHead(404); res.end('not found'); return; }
  const data = await readFile(full);
  const immutableAsset = rel.startsWith('/v2-build/assets/');
  res.writeHead(200, {
    'Content-Type': MIME[extname(full)] || 'application/octet-stream',
    'Cache-Control': immutableAsset
      ? 'public, max-age=31536000, immutable'
      : 'no-store',
  });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (req.method === 'OPTIONS') { send(res, 200, {}); return; }
    if (req.method === 'GET' && p === '/healthz') return send(res, 200, healthPayload());
    if (req.method === 'GET' && p === '/readyz') {
      const readiness = await readinessPayload();
      return send(res, readiness.ok ? 200 : 503, readiness);
    }
    const legacyModule = p === '/' ? url.searchParams.get('module') : null;
    const legacyV2Routes = {
      home: 'home',
      leads: 'leads',
      customers: 'customers',
      customerBoard: 'opportunities',
      opportunities: 'opportunities',
      contracts: 'contracts',
      projects: 'projects',
      approvals: 'projects',
      number: 'numbers',
      pending: 'pending',
      tasks: 'tasks',
      files: 'home',
    };
    if (
      req.method === 'GET'
      && p === '/'
      && (!url.search || Object.hasOwn(legacyV2Routes, String(legacyModule || '')))
      && userFromReq(req, url)
    ) {
      const target = legacyV2Routes[String(legacyModule || 'home')] || 'home';
      res.writeHead(302, {
        Location: `/workspace-v2#/${target}`,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }
    if (p === '/mcp') {
      const { handleMcpPilotRequest } = await import('../src/core/agent/mcpPilotServer.js');
      await handleMcpPilotRequest(req, res);
      return;
    }
    if (p.startsWith('/api/')) {
      // 匿名端点：登录/登出/可用账号/OAuth
      if (p === '/api/login/bot-handoff' && req.method === 'GET') {
        const handoff = BOT_HANDOFF.consumeBotHandoff(url.searchParams.get('ticket'));
        if (!handoff.ok) {
          const location = `/?authError=${encodeURIComponent(handoff.code || 'HANDOFF_INVALID')}`;
          res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        res.writeHead(302, {
          'Set-Cookie': sessionCookie(req, handoff.token),
          Location: mobileWorkspaceTarget(req, handoff.returnTo || '/'),
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
      if (p === '/api/oauth/status') {
        const { config: cfg } = await import('../src/config.js');
        return send(res, 200, { configured: cfg.wecomApp.ready, redirectUri: cfg.wecomApp.redirectUri || null });
      }
      if (p === '/api/oauth/start') {
        const destination = url.searchParams.get('state') || 'home';
        const state = randomBytes(18).toString('hex') + '~' + (destinationPath(destination) === '/' ? 'home' : destination);
        const r = OAUTH.buildAuthorizeUrl({ state });
        if (!r.ok) return send(res, 400, r);
        res.setHeader('Set-Cookie', `oauth_state=${encodeURIComponent(state)}; HttpOnly; Secure; Path=/api/oauth; SameSite=Lax; Max-Age=600`);
        res.writeHead(302, { Location: r.url }); res.end(); return;
      }
      if (p === '/api/oauth/callback') {
        const state = url.searchParams.get('state') || '';
        const cookieState = (req.headers.cookie || '').match(/(?:^|;\s*)oauth_state=([^;]+)/);
        if (!cookieState || decodeURIComponent(cookieState[1]) !== state) return send(res, 400, { error: '授权会话已失效，请重新打开企业微信授权登录' });
        const code = url.searchParams.get('code');
        const r = await OAUTH.exchangeCodeForSession(code);
        if (!r.ok) { res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(`<h3>登录失败</h3><p>${r.code}: ${r.message}</p>`); return; }
        const destination = state.slice(state.indexOf('~') + 1);
        const location = destinationPath(destination);
        res.writeHead(302, { 'Set-Cookie': [`sid=${encodeURIComponent(r.token)}; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=43200`, 'oauth_state=; HttpOnly; Secure; Path=/api/oauth; SameSite=Lax; Max-Age=0'], Location: location });
        res.end(); return;
      }
      if (p === '/api/login/email' && req.method === 'POST') {
        let eb = {}; try { eb = await readJsonBody(req); } catch { return send(res, 400, { error: 'invalid json' }); }
        const limit = emailLoginLimit(req, eb.email);
        if (limit.limited) {
          res.setHeader('Retry-After', String(limit.retryAfter));
          return send(res, 429, {
            ok: false,
            error: 'TOO_MANY_ATTEMPTS',
            message: `登录尝试过多，请 ${Math.ceil(limit.retryAfter / 60)} 分钟后再试`,
          });
        }
        const r = EMAILAUTH.verifyEmailPassword(eb.email, eb.password);
        if (!r.ok) {
          recordEmailLoginFailure(req, eb.email);
          const message = r.code === 'NO_USER'
            ? '该邮箱未开通密码登录'
            : (r.code === 'BAD_PASSWORD' ? '邮箱或密码错误' : '企业邮箱未绑定已认证人员');
          return send(res, r.code === 'EMAIL_NOT_REGISTERED' ? 403 : 401, { ok: false, error: r.code, message });
        }
        let canonical;
        try { canonical = resolveUserByEmail(eb.email); }
        catch { return send(res, 403, { ok: false, error: 'EMAIL_NOT_REGISTERED' }); }
        // 历史身份库曾把 liyue@... 指向管理员甲。密码校验后以邮箱名单为准，并修复旧关联。
        try { EMAILAUTH.repairCredentialIdentity(eb.email, { userid: canonical.userid, name: canonical.name }); }
        catch (e) { log.warn('repairCredentialIdentity: ' + e.message); }
        if (r.userid !== canonical.userid || r.name !== canonical.name) {
          log.warn(`email identity mismatch repaired: ${String(eb.email || '').toLowerCase()} old=${r.userid}/${r.name} canonical=${canonical.userid}/${canonical.name}`);
        }
        const sess = sessionMod.createSession(canonical.userid);
        if (!sess) return send(res, 403, { ok: false, error: 'ACCOUNT_NOT_ENABLED' });
        clearEmailLoginLimit(eb.email);
        res.setHeader('Set-Cookie', sessionCookie(req, sess.token));
        return send(res, 200, { ok: true, userid: canonical.userid, name: canonical.name, role: sess.role });
      }
      if (p === '/api/login' && req.method === 'POST') {
        let b = {}; try { b = await readJsonBody(req); } catch { return send(res, 400, { error: 'invalid json' }); }
        if (!sessionMod.DEV_LOGIN) return send(res, 403, { error: '请使用企业微信授权登录，正式环境不允许自选身份' });
        const sess = b.userid ? sessionMod.createSession(b.userid) : null;
        if (!sess) return send(res, 401, { error: '账号不可登录' });
        res.setHeader('Set-Cookie', sessionCookie(req, sess.token));
        return send(res, 200, { ok: true, name: sess.name, role: sess.role });
      }
      if (p === '/api/logout') {
        res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0');
        return send(res, 200, { ok: true });
      }
      if (p === '/api/accounts') {
        if (!sessionMod.DEV_LOGIN) return send(res, 200, []);
        const list = sessionMod.loggableAccounts().map((a) => ({ ...a, roleName: ROLE_CN[a.role] || a.role }));
        return send(res, 200, list);
      }
      // 开发便利：GET /api/devlogin?userid=&to=/ 设置会话并重定向（仅 DEV_LOGIN）
      if (p === '/api/devlogin' && sessionMod.DEV_LOGIN) {
        const uid = url.searchParams.get('userid') || sessionMod.loggableAccounts()[0]?.userid;
        const sess = uid ? sessionMod.createSession(uid) : null;
        if (!sess) { res.writeHead(400); res.end('no account'); return; }
        res.writeHead(302, { 'Set-Cookie': `sid=${encodeURIComponent(sess.token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=43200`, Location: url.searchParams.get('to') || '/' });
        res.end();
        return;
      }
      // 匿名登录态探测：始终 200，不触发 401（供登录页首屏判断是否已登录）
      if (p === '/api/session') {
        const u = userFromReq(req, url);
        return send(res, 200, u
          ? { loggedIn: true, userid: u.userid, name: u.name, role: u.roleCode, roleName: ROLE_CN[u.roleCode], release: getReleaseInfo() }
          : { loggedIn: false, release: getReleaseInfo() });
      }

      const user = userFromReq(req, url);
      if (!user) return send(res, 401, { error: '未登录', loginUrl: '/api/login' });
      if (!isApiAllowed(req.method, p)) return send(res, 410, featureDisabled('api', `${req.method} ${p}`));

      // ---- 文件上传（multipart，必须在通用 JSON body 解析之前）----
      if (p === '/api/files' && req.method === 'POST') {
        let uploadFilename = null;
        let uploadDeclaredSize = null;
        try {
          const mp = await parseMultipart(req);
          const f = (mp.files || [])[0];
          uploadFilename = f?.filename || null;
          uploadDeclaredSize = Number.isInteger(f?.buffer?.length) ? f.buffer.length : null;
          if (!f) {
            await recordDshAttachmentEvent({
              userid: user.userid,
              scopeKey: `web:${user.userid}:${user.userid}`,
              source: 'web',
              chatid: user.userid,
              messageId: `web-file:rejected:${randomBytes(6).toString('hex')}`,
              requestKey: `web-file:${user.userid}:rejected:${Date.now()}:${randomBytes(6).toString('hex')}`,
              supportStatus: 'FAILED',
              reasonCode: 'NO_FILE',
              response: '附件上传失败：请求中没有文件。',
            });
            return send(res, 400, { ok: false, code: 'NO_FILE' });
          }
          const r = FILES.saveFile({ filename: f.filename, mime: f.mime, buffer: f.buffer, uploader: user.userid, linkedType: mp.fields.linkedType || '', linkedId: mp.fields.linkedId || '' });
          if (!r.ok) {
            await recordDshAttachmentEvent({
              userid: user.userid,
              scopeKey: `web:${user.userid}:${user.userid}`,
              source: 'web',
              chatid: user.userid,
              messageId: `web-file:rejected:${randomBytes(6).toString('hex')}`,
              requestKey: `web-file:${user.userid}:rejected:${Date.now()}:${randomBytes(6).toString('hex')}`,
              filename: uploadFilename,
              declaredSize: uploadDeclaredSize,
              actualSize: uploadDeclaredSize,
              supportStatus: 'FAILED',
              reasonCode: r.code,
              response: `附件上传失败：${r.message || r.code || 'UNKNOWN'}`,
            });
            return send(res, 400, r);
          }
          if (r.parseStatus === 'PENDING') { try { await FILES.parseAsset(r.id); } catch (e) { /* parse optional */ } }
          await recordDshAttachmentEvent({
            userid: user.userid,
            scopeKey: `web:${user.userid}:${user.userid}`,
            source: 'web',
            chattype: 'single',
            chatid: user.userid,
            messageId: `web-file:${r.id}`,
            requestKey: `web-file:${user.userid}:${r.id}`,
            response: '文件已接收。当前支持文件解析兼容流程。',
            filename: f.filename,
            attachmentId: r.id,
            declaredSize: uploadDeclaredSize,
            actualSize: uploadDeclaredSize,
            supportStatus: 'COMPAT_PIPELINE',
          });
          return send(res, 200, r);
        } catch (e) {
          const code = e.message === 'TOO_LARGE' ? 'TOO_LARGE' : 'UPLOAD_FAILED';
          await recordDshAttachmentEvent({
            userid: user.userid,
            scopeKey: `web:${user.userid}:${user.userid}`,
            source: 'web',
            chatid: user.userid,
            messageId: `web-file:rejected:${randomBytes(6).toString('hex')}`,
            requestKey: `web-file:${user.userid}:failed:${Date.now()}:${randomBytes(6).toString('hex')}`,
            filename: uploadFilename,
            declaredSize: uploadDeclaredSize,
            actualSize: uploadDeclaredSize,
            supportStatus: 'FAILED',
            reasonCode: code,
            response: `附件上传失败：${e.message || code}`,
          });
          return send(res, code === 'TOO_LARGE' ? 413 : 400, { ok: false, code, message: e.message });
        }
      }

      // ---- 写动作（真实办理）----
      if (req.method === 'POST') {
        let body = {};
        try { body = await readJsonBody(req); } catch { return send(res, 400, { error: 'invalid json' }); }
        let mm;
        if ((mm = p.match(/^\/api\/agent\/runs\/([^/]+)\/cancel$/))) {
          const { getDshRun, cancelDshRun } = await import('../src/core/agent/dshRunStore.js');
          const runId = decodeURIComponent(mm[1]);
          const run = getDshRun(runId);
          if (
            !run
            || String(run.actor_user_id) !== String(user.userid)
            || !(await runMatchesConversationScope(run, user, body.conversationId))
          ) {
            return send(res, 404, { ok: false, code: 'RUN_NOT_FOUND' });
          }
          const result = cancelDshRun({
            runId,
            actorUserId: user.userid,
            scopeKey: run.scope_key,
            reason: 'USER_CANCELLED',
          });
          const cancelled = result.run.status === 'CANCELLED';
          return send(res, cancelled ? 200 : 409, {
            ok: cancelled,
            actorUserid: user.userid,
            cancelled,
            ...(cancelled ? {} : { code: 'RUN_ALREADY_TERMINAL' }),
            run: {
              id: result.run.id,
              status: result.run.status,
              updatedAt: result.run.updated_at,
            },
          });
        }
        // ---- S4a 服务层路由挂载（商机接入 / 合同 / 实施门禁 / 执行器白名单）----
        // 必须在既有写动作之前：这些路由返回值直接映射 4xx，不得被后面的兜底 200 覆盖。
        if (await handleServiceRoutes({ req, url, p, user, body, send: (c, o) => send(res, c, o), res })) return;
        if (p === '/api/intakes') {
          const r = await createAndDispatch(user, body);
          if (r && r.ok === false && r.code === 'FORBIDDEN') {
            const { createApprovalRequest } = await import('../src/core/collab/createApproval.js');
            const approval = createApprovalRequest(user, {
              kind: 'project',
              payload: body,
              approverUserid: body.approverUserid || body.approver || '',
              channelType: 'web',
              requestId: body.requestId ? `approval:${body.requestId}` : null,
            });
            return send(res, approval.ok === false ? 403 : 200, approval);
          }
          return send(res, r.ok ? 200 : (r.code === 'FORBIDDEN' ? 403 : 400), r);
        }
        if ((mm = p.match(/^\/api\/tasks\/(.+)\/accept$/))) {
          const r = A.acceptTask(user, decodeURIComponent(mm[1]), body.actionId);
          const s3 = s3Status(r);
          if (s3) return send(res, s3, r); // 实施门禁拦截透传 4xx（不 200）
          return send(res, r.ok === false && r.code === 'FORBIDDEN' ? 403 : 200, r);
        }
        if ((mm = p.match(/^\/api\/tasks\/(.+)\/progress$/))) return send(res, 200, A.reportProgress(user, decodeURIComponent(mm[1]), body));
        if ((mm = p.match(/^\/api\/tasks\/(.+)\/submit$/))) {
          const r = A.submitTask(user, decodeURIComponent(mm[1]), body);
          const s3 = s3Status(r);
          if (s3) return send(res, s3, r); // 实施门禁拦截透传 4xx（不 200）
          return send(res, r.ok === false && r.code === 'FORBIDDEN' ? 403 : 200, r);
        }
        if ((mm = p.match(/^\/api\/tasks\/(.+)\/review$/))) { const r = A.reviewTask(user, decodeURIComponent(mm[1]), body); return send(res, r.ok === false && r.code === 'FORBIDDEN' ? 403 : 200, r); }
        if ((mm = p.match(/^\/api\/tasks\/(.+)\/extension$/))) return send(res, 200, A.requestExtension(user, decodeURIComponent(mm[1]), body));
        if ((mm = p.match(/^\/api\/extensions\/(.+)\/decision$/))) return send(res, 200, A.decideExtension(user, decodeURIComponent(mm[1]), body));
        if ((mm = p.match(/^\/api\/projects\/(.+)\/proposals$/))) return send(res, 200, await PS.submitProposalVersionFor(decodeURIComponent(mm[1]), user, body));
        if ((mm = p.match(/^\/api\/proposals\/(.+)$/))) { const b = await PS.decideProposalVersionFor(decodeURIComponent(mm[1]), user, body); return send(res, b.ok === false && b.code === 'FORBIDDEN' ? 403 : 200, b); }
        if (p === '/api/finance/contracts') return send(res, 200, FL.createContract(user, body));
        if (p === '/api/finance/receivables') return send(res, 200, FL.addReceivable(user, body.contractId, body));
        if (p === '/api/finance/invoices') return send(res, 200, FL.addInvoice(user, body));
        if (p === '/api/finance/receipts') return send(res, 200, FL.addReceipt(user, body));
        if (p === '/api/finance/allocations') return send(res, 200, FL.allocate(user, body));
        if (p === '/api/kb/docs') return send(res, 200, KB.addDocument(user, body));
        if ((mm = p.match(/^\/api\/kb\/docs\/(.+)\/publish$/))) return send(res, 200, KB.publishDoc(user, decodeURIComponent(mm[1])));
        if ((mm = p.match(/^\/api\/kb\/docs\/(.+)\/reject$/))) return send(res, 200, KB.rejectDoc(user, decodeURIComponent(mm[1]), body.reason));
        if ((mm = p.match(/^\/api\/kb\/docs\/(.+)\/retract$/))) return send(res, 200, KB.retractDoc(user, decodeURIComponent(mm[1])));
        if ((mm = p.match(/^\/api\/kb\/docs\/(.+)\/version$/))) return send(res, 200, KB.addNewVersion(user, decodeURIComponent(mm[1]), body));
        if (p === '/api/hr/profiles') return send(res, 200, HR.upsertProfile(user, body));
        // 重发失败通知（企业补真实 userid 后恢复；仅管理员）
        if (p === '/api/outbox/requeue') {
          if (!['admin'].includes(user.roleCode)) return send(res, 403, { error: 'only admin' });
          const { requeueFailedOutbox } = await import('../src/core/collab/notifyWorker.js');
          return send(res, 200, { ok: true, ...requeueFailedOutbox() });
        }
        // 网页端提交日报（V2 §4 三入口连续办理：Bot/网页同源归档 → 项目进度时间线）
        if ((mm = p.match(/^\/api\/projects\/([^/]+)\/daily$/))) {
          const pid = decodeURIComponent(mm[1]);
          const proj = projectWithLocalMembers(await getProjectById(pid));
          if (!proj) return send(res, 404, { ok: false, code: 'NOT_FOUND', message: '项目不存在' });
          if (!canAccessProject(user, proj, { stageRoles: true })) return send(res, 403, { ok: false, code: 'FORBIDDEN', message: '无权对该项目提交日报' });
          let report = body && (body.done || body.plan || body.blockers) ? normalizeDaily(body) : null;
          if (!report) {
            if (!body || !body.text || String(body.text).trim().length < 4) return send(res, 400, { ok: false, code: 'TEXT_REQUIRED', message: '请填写日报内容' });
            report = await extractDaily(String(body.text).trim());
            if (!report) {
              const lines = String(body.text).split(/[\n；;，,]+/).map((s) => s.trim()).filter(Boolean);
              const planLines = lines.filter((l) => /明天|明日|明早|计划|待办|下一步|后续/.test(l));
              const doneLines = lines.filter((l) => !planLines.includes(l));
              report = normalizeDaily({ done: doneLines.map((w) => ({ what: w })), plan: planLines.map((w) => ({ what: w })) });
            }
          }
          const rec = archiveReport({ user, report, project: proj, requestId: body.requestId, advanceImplementation: body.advanceImplementation === true });
          const s3 = s3Status(rec); // 实施门禁拦截（日报推进实施类）→ 4xx 透传，不 200
          if (s3) return send(res, s3, rec);
          return send(res, 200, { ok: true, reportId: rec.id, date: rec.date, projectNumber: rec.projectNumber, replayed: rec.replayed === true });
        }
        if (p === '/api/hr/pay') return send(res, 200, HR.addPayRecord(user, body));
        if (p === '/api/assets') return send(res, 200, HR.createAsset(user, body));
        if ((mm = p.match(/^\/api\/assets\/(.+)\/action$/))) return send(res, 200, HR.assetAction(user, decodeURIComponent(mm[1]), body));
        if (p === '/api/rules/draft') return send(res, 200, (await import('../src/core/rules.js')).createRuleDraft(user, body));
        if (p === '/api/rules/test') return send(res, 200, (await import('../src/core/rules.js')).testRuleDraft(user, body.id, body));
        if (p === '/api/rules/publish') return send(res, 200, (await import('../src/core/rules.js')).publishRuleRelease(user, body.id));
        if (p === '/api/rules/rollback') return send(res, 200, (await import('../src/core/rules.js')).rollbackRuleRelease(user, body.id));
        // ---- 客户档案/拜访（V2 §3）创建动作 ----
        {
          const C = await import('../src/core/collab/customers.js');
          if (p === '/api/customers') { const r = await C.createCustomer(user, body); return send(res, r.ok ? 200 : (r.code === 'FORBIDDEN' ? 403 : 400), r); }
          if ((mm = p.match(/^\/api\/customers\/([^/]+)\/entities$/))) {
            const r = await C.createEntity(user, Object.assign({}, body, { customerId: decodeURIComponent(mm[1]) }));
            return send(res, r.ok ? 200 : (r.code === 'FORBIDDEN' ? 403 : 400), r);
          }
          if ((mm = p.match(/^\/api\/entities\/([^/]+)\/contacts$/))) {
            const r = await C.createContact(user, Object.assign({}, body, { entityId: decodeURIComponent(mm[1]) }));
            return send(res, r.ok ? 200 : (r.code === 'FORBIDDEN' ? 403 : 400), r);
          }
          if (p === '/api/visits') {
            if (body && body.companyId) {
              try {
                const r = await CRM.createInteraction(user, { companyId: body.companyId, interactionType: body.interactionType || '拜访', occurredAt: body.occurredAt || body.visitedAt, summary: body.summary, needStatus: body.needStatus, nextAction: body.nextAction, externalKey: body.requestId, requestId: body.requestId, participants: Array.isArray(body.participants) ? body.participants : [] });
                return send(res, 200, r.ok ? Object.assign({}, r, { visitId: r.id, interactionId: r.id }) : r);
              } catch (e) { return send(res, e.code === 'FORBIDDEN' ? 403 : (e.code === 'MISSING_REQUIRED' ? 400 : 502), { ok: false, code: e.code || 'DEPENDENCY_UNAVAILABLE', message: e.message }); }
            }
            const r = await C.createVisit(user, body);
            return send(res, r.ok ? 200 : (r.code === 'FORBIDDEN' ? 403 : (r.code === 'NO_CUSTOMER' || r.code === 'NO_CONTACT' || r.code === 'NO_ENTITY' ? 404 : 400)), r);
          }
        }
        // ---- 关系维护记录（Phase B：普通单位走访，不建商机）----
        if (p === '/api/crm/companies' && req.method === 'POST') {
          const result = await createCrmCompanyResponse({ user, body, req });
          return send(res, result.httpStatus, result.body);
        }
        if (p === '/api/crm/interactions') {
          try {
            const r = await CRM.createInteraction(user, { companyId: body.companyId, interactionType: body.interactionType || '拜访', occurredAt: body.occurredAt, summary: body.summary, needStatus: body.needStatus, nextAction: body.nextAction, nextContactAt: body.nextContactAt, handlerUserId: body.handlerUserId || user.userid, sourceType: 'web', externalKey: body.externalKey, participants: Array.isArray(body.participants) ? body.participants : [] });
            return send(res, 200, r);
          } catch (e) { return send(res, e.code === 'FORBIDDEN' ? 403 : (e.code === 'MISSING_REQUIRED' ? 400 : 502), { ok: false, code: e.code || 'DEPENDENCY_UNAVAILABLE', message: e.message }); }
        }
        if (p === '/api/crm/people') {
          try { const r = await CRM.createPerson(user, body); return send(res, 200, r); }
          catch (e) {
            if (e.code === 'FORBIDDEN') {
              const { createApprovalRequest } = await import('../src/core/collab/createApproval.js');
              const approval = createApprovalRequest(user, {
                kind: 'contact',
                payload: {
                  name: body.name,
                  companyId: body.companyId,
                  jobTitle: body.jobTitle || '',
                  phone: body.phone || '',
                  email: body.email || '',
                },
                approverUserid: body.approverUserid || body.approver || '',
                channelType: 'web',
                requestId: body.requestId ? `approval:${body.requestId}` : null,
              });
              return send(res, approval.ok === false ? 403 : 200, approval);
            }
            return send(res, e.code === 'MISSING_REQUIRED' ? 400 : 502, { ok: false, code: e.code || 'DEPENDENCY_UNAVAILABLE', message: e.message });
          }
        }
        if (p.startsWith('/api/bot/trace/')) {
          if (process.env.BOT_SIMULATION !== '1' && !(user && user.roleCode === 'admin')) return send(res, 404, { ok: false, code: 'NOT_ENABLED' });
          if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' });
          const { publicTrace } = await import('../src/core/agent/trace.js');
          const tr = publicTrace(decodeURIComponent(p.slice('/api/bot/trace/'.length)));
          return tr ? send(res, 200, { ok: true, trace: tr }) : send(res, 404, { ok: false, code: 'TRACE_NOT_FOUND' });
        }
        if (p === '/api/crm/accounts') {
          try { const r = await CRM.createAccount(user, body); return send(res, 200, r); }
          catch (e) { return send(res, e.code === 'FORBIDDEN' ? 403 : (e.code === 'MISSING_REQUIRED' ? 400 : 502), { ok: false, code: e.code || 'DEPENDENCY_UNAVAILABLE', message: e.message }); }
        }
        if (p === '/api/onboarding/register') { const v = IDENT.verifyIdentity(body.provider || 'test', body.externalId, body.name); if (!v.ok) return send(res, 400, { ok: false, code: v.code }); const r = IDENT.submitRegistration(v.identity, { requestedRole: body.requestedRole || 'sales' }); return send(res, r.code === 'ALREADY_USER' ? 409 : 200, r); }
        { const md = p.match(/^\/api\/admin\/registration-requests\/([^/]+)\/decision$/); if (md) { if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' }); const r = IDENT.decideRequest(decodeURIComponent(md[1]), { approve: body.approve !== false, role: body.role, actorRole: user.roleCode, actorId: user.userid, note: body.note }); return send(res, r.ok ? 200 : 400, r); } }
        { const mu = p.match(/^\/api\/admin\/users\/([^/]+)\/disable$/); if (mu) { if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' }); const r = IDENT.disableUser(decodeURIComponent(mu[1]), { actorId: user.userid }); return send(res, r.ok ? 200 : 404, r); } }
        if (p === '/api/admin/migrate-static-users') { if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' }); const r = IDENT.migrateStaticUsers(Array.isArray(body.users) ? body.users : []); return send(res, 200, { ok: true, ...r }); }
        { const mb = p.match(/^\/api\/admin\/wecom-binds\/([^/]+)\/decision$/); if (mb) { const decision = handleAdminWecomBindDecision({ user, requestId: decodeURIComponent(mb[1]), approve: body.approve !== false }); return send(res, decision.status, decision.body); } }
        if (p === '/api/me/bot-binding/challenge') { const r = IDENT.createBindChallenge(body.appUserId || ''); return send(res, r.ok ? 200 : 400, r); }
        if (p === '/api/me/bot-binding/consume') { const r = IDENT.consumeBindChallenge(body.code); return send(res, r.ok ? 200 : 400, r); }
        if (p === '/api/crm/relationship-draft') { try { const r = buildRelationshipDraft(Object.assign({}, body, { user })); return send(res, 200, r); } catch (e) { return send(res, e.code === 'INVALID_INTENT' ? 400 : 500, { ok: false, code: e.code || 'ERR', message: e.message }); } }
        if (p === '/api/admin/reminder-rules') {
          if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' });
          try {
            const r = OCCURRENCE.upsertReminderRule(user, body);
            return send(res, 200, r);
          } catch (e) {
            return send(res, e.code === 'FORBIDDEN' ? 403 : 400, { ok: false, code: e.code || 'INVALID_RULE', message: e.message });
          }
        }
        if (p === '/api/admin/reminders/enqueue-due') { if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' }); try { const r = OB.enqueueDueReminders(); return send(res, 200, { ok: true, ...r }); } catch (e) { return send(res, 502, { ok: false, code: 'DEPENDENCY_UNAVAILABLE', message: e.message }); } }
        if (p === '/api/admin/reminders/scan-opportunities') {
          if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' });
          try {
            const r = await scanOpportunityReminders({ actor: user });
            return send(res, r.ok ? 200 : 502, r);
          } catch (e) {
            return send(res, 502, { ok: false, code: 'REMINDER_SCAN_FAILED', message: e.message });
          }
        }
        {
          const m = p.match(/^\/api\/files\/([^/]+)\/parse$/);
          if (m) {
            const asset = FILES.getAsset(decodeURIComponent(m[1]));
            if (!asset) return send(res, 404, { ok: false, code: 'NOT_FOUND' });
            if (!canAccessFileAsset(user, asset)) return send(res, 403, { ok: false, code: 'FILE_FORBIDDEN' });
            try {
              const r = await FILES.parseAsset(asset.id);
              return send(res, r.ok ? 200 : 400, r);
            } catch (e) {
              return send(res, 500, { ok: false, message: e.message });
            }
          }
        }
        {
          const m = p.match(/^\/api\/files\/([^/]+)\/link$/);
          if (m) {
            const asset = FILES.getAsset(decodeURIComponent(m[1]));
            if (!asset) return send(res, 404, { ok: false, code: 'NOT_FOUND' });
            if (!canAccessFileAsset(user, asset)) return send(res, 403, { ok: false, code: 'FILE_FORBIDDEN' });
            const r = FILES.linkAsset(asset.id, body.linkedType, body.linkedId);
            return send(res, r.ok ? 200 : 404, r);
          }
        }
        if (p.startsWith('/api/bot/trace/')) {
          if (process.env.BOT_SIMULATION !== '1' && !(user && user.roleCode === 'admin')) return send(res, 404, { ok: false, code: 'NOT_ENABLED' });
          if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' });
          const { publicTrace } = await import('../src/core/agent/trace.js');
          const tr = publicTrace(decodeURIComponent(p.slice('/api/bot/trace/'.length)));
          return tr ? send(res, 200, { ok: true, trace: tr }) : send(res, 404, { ok: false, code: 'TRACE_NOT_FOUND' });
        }
        if (p === '/api/bot/simulate') {
          if (process.env.BOT_SIMULATION !== '1' && !(user && user.roleCode === 'admin')) return send(res, 404, { ok: false, code: 'NOT_ENABLED' });
          if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' });
          const content = String((body && body.content) || '').trim();
          if (
            !content
            && !(body && body.button && (body.button.eventKey || body.button.event_key))
            && !(body && body.file && body.file.filename)
          ) return send(res, 400, { ok: false, code: 'EMPTY' });
          try {
            const { handleText, handleFile } = await import('../src/router.js');
            let actor = String((body && body.actorUserId) || user.userid).trim();
            if (actor.includes('@')) {
              try {
                actor = resolveUserByEmail(actor).userid;
              } catch {
                // Keep the original value so handleText returns the canonical
                // unregistered-identity response for unknown email actors.
              }
            }
            const chattype = String((body && body.chattype) || 'single');
            const chatid = String((body && body.chatid) || '');
            const messageId = String((body && body.msgid) || 'sim-' + Date.now());
            const requestKey = String(
              (body && body.requestKey)
              || `sim:${actor}:${chattype}:${chatid}:${messageId}`,
            );
            if (body && body.fault && Number(body.fault.beforeMs) > 0) await new Promise((r) => setTimeout(r, Number(body.fault.beforeMs)));
            if (body && body.fault && body.fault.failBefore === true) return send(res, 504, { ok: false, code: 'SIMULATED_TIMEOUT_BEFORE_WRITE', message: '模拟写入前超时' });
            if (body && body.file && body.file.filename) {
              const buf = Buffer.from(String(body.file.contentBase64 || ''), 'base64');
              const fileName = String(body.file.filename);
              const fileMessageId = `${messageId}:file`;
              let out;
              let supportStatus = 'COMPAT_PIPELINE';
              let reasonCode = null;
              try {
                out = await handleFile(user, actor, fileName, buf, {
                  chatid: body.chatid || '',
                  messageId: fileMessageId,
                });
              } catch (error) {
                supportStatus = 'FAILED';
                reasonCode = 'FILE_PROCESS_FAILED';
                await recordDshAttachmentEvent({
                  userid: actor,
                  scopeKey: `${chattype}:${chatid || actor}:${actor}`,
                  source: 'simulation',
                  chattype,
                  chatid,
                  messageId: fileMessageId,
                  requestKey: `${requestKey}:file`,
                  response: '附件处理失败。',
                  filename: fileName,
                  declaredSize: buf.length,
                  actualSize: buf.length,
                  supportStatus,
                  reasonCode,
                });
                throw error;
              }
              await recordDshAttachmentEvent({
                userid: actor,
                scopeKey: `${chattype}:${chatid || actor}:${actor}`,
                source: 'simulation',
                chattype,
                chatid,
                messageId: fileMessageId,
                requestKey: `${requestKey}:file`,
                response: '附件已交由兼容处理流程。',
                filename: fileName,
                declaredSize: buf.length,
                actualSize: buf.length,
                supportStatus,
                reasonCode,
              });
              return send(res, 200, { ok: true, response: out });
            }
            if (body && body.button && (body.button.eventKey || body.button.event_key)) {
              const eventKey = String(body.button.eventKey || body.button.event_key);
              const { resolveAction } = await import('../src/core/botOutput/actionRegistry.js');
              const resolved = await resolveAction(eventKey);
              if (!resolved.ok) {
                return send(res, 409, {
                  ok: false,
                  code: resolved.code || 'ACTION_UNAVAILABLE',
                  message: '该按钮已失效或已处理，请重新发起。',
                });
              }
              if (resolved.ownerUserid && String(resolved.ownerUserid) !== actor) {
                return send(res, 403, {
                  ok: false,
                  code: 'ACTION_FORBIDDEN',
                  message: '该操作不属于当前模拟用户。',
                });
              }
              const { dispatchCardCallback } = await import('../src/core/botOutput/callbackDispatcher.js');
              const fake = { updateTemplateCard: async () => ({ ok: true }), replyStream: async () => ({ ok: true }), sendMessage: async () => ({ ok: true }) };
              const frame = {
                body: {
                  chatid,
                  event: {
                    event_key: eventKey,
                    task_id: body.button.taskId || '',
                  },
                  from: { userid: actor },
                },
              };
              const out = await dispatchCardCallback(fake, frame);
              return send(res, 200, { ok: true, response: out });
            }
            const { runWithTrace, newTraceId, setTraceRoute } = await import('../src/core/agent/trace.js');
            const traceId = String((body && body.traceId) || newTraceId());
            const confirmationId = String((body && body.confirmationId) || '').trim();
            const confirmationAction = String((body && body.confirmationAction) || '').trim();
            const confirmationRevision = Number(body && body.confirmationRevision);
            const confirmationRunId = String((body && body.confirmationRunId) || '').trim();
            const dshDraftConfirmation = confirmationId.startsWith('cd-');
            if (
              confirmationId
              && (
                !confirmationAction
                || (
                  dshDraftConfirmation
                  && (
                    !Number.isInteger(confirmationRevision)
                    || !confirmationRunId
                  )
                )
              )
            ) {
              return send(res, 400, {
                ok: false,
                code: 'INCOMPLETE_CONFIRMATION_TARGET',
                message: '草稿确认缺少版本或来源信息，请重新查看草稿后再确认。',
              });
            }
            const confirmationTarget = (
              dshDraftConfirmation
              && confirmationAction
              && Number.isInteger(confirmationRevision)
              && confirmationRunId
            )
              ? {
                draftId: confirmationId,
                expectedRevision: confirmationRevision,
                runId: confirmationRunId || null,
              }
              : null;
            const rawOut = await runWithTrace({ traceId, source: 'simulation', route: 'legacy', codeHash: String(process.env.BUILD_CODE_HASH || 'dev') }, async () => {
              setTraceRoute('legacy');
              return handleText({
                userid: actor,
                content,
                chattype,
                chatid,
                msgid: messageId,
                msgTime: new Date(),
                mode: body.mode || null,
                requestKey,
                confirmationId: confirmationId || null,
                confirmationAction: confirmationAction || null,
                confirmationTarget,
              });
            });
            const out = await publicDeliveredReply(rawOut);
            if (body && body.fault && body.fault.dropAfterWrite === true) return send(res, 504, { ok: false, code: 'SIMULATED_TIMEOUT_AFTER_WRITE', message: '模拟写入成功但响应丢失' });
            return send(res, 200, { ok: true, response: out, meta: { traceId } });
          } catch (e) { return send(res, 500, { ok: false, code: 'SIM_FAILED', message: e.message }); }
        }
        // 发布冒烟专用本地状态清理。只接受固定的 release-smoke runId、
        // 当前管理员和当前构建，不放宽通用 fixture。
        if (p === '/api/bot/release-smoke-cleanup') {
          if (process.env.BOT_RELEASE_SMOKE_CLEANUP !== '1') return send(res, 404, { ok: false, code: 'NOT_ENABLED' });
          if (getReleaseInfo().profile !== 'crm_opportunity_bot') {
            return send(res, 409, { ok: false, code: 'NOT_RELEASE_PROFILE' });
          }
          if (!(user && user.roleCode === 'admin')) {
            return send(res, 403, { ok: false, code: 'FORBIDDEN' });
          }
          const expectedHash = String(process.env.BUILD_CODE_HASH || '');
          if (!expectedHash || String(body.buildCodeHash || '') !== expectedHash) {
            return send(res, 409, { ok: false, code: 'BUILD_HASH_MISMATCH' });
          }
          try {
            const { cleanupReleaseSmokeState } = await import('../src/core/agent/releaseSmokeCleanup.js');
            const result = cleanupReleaseSmokeState({
              runId: body.runId,
              actorUserId: user.userid,
              opportunityIds: body.opportunityIds,
              companyIds: body.companyIds,
            });
            return send(res, 200, result);
          } catch (error) {
            const status = /^INVALID_RELEASE_SMOKE_/.test(String(error?.code || '')) ? 400 : 500;
            return send(res, status, {
              ok: false,
              code: error?.code || 'RELEASE_SMOKE_CLEANUP_FAILED',
              message: String(error?.message || error),
            });
          }
        }
        // 仅模拟测试容器：创建/清理 ZZ 夹具（不暴露于生产 API）
        if (p === '/api/bot/fixture') {
          if (process.env.BOT_SIMULATION !== '1') return send(res, 404, { ok: false, code: 'NOT_ENABLED' });
          if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' });
          const base = process.env.TWENTY_BASE_URL, key = process.env.TWENTY_API_KEY;
          const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key };
          const action = String(body.action || '');
          const call = async (path, method = 'GET', payload) => {
            const r = await fetch(base + path, { method, headers, body: payload ? JSON.stringify(payload) : undefined });
            return { status: r.status, json: await r.json().catch(() => ({})) };
          };
          if (action === 'create_company') {
            const r = await call('/rest/companies', 'POST', { name: String(body.name || '') });
            return send(res, r.status < 300 ? 200 : 502, { ok: r.status < 300, id: r.json?.data?.createCompany?.id || r.json?.id, name: body.name });
          }
          if (action === 'create_account') {
            const r = await call('/rest/customerAccounts', 'POST', { name: String(body.name || '') });
            return send(res, r.status < 300 ? 200 : 502, { ok: r.status < 300, id: r.json?.data?.createCustomerAccount?.id || r.json?.id, name: body.name });
          }
          if (action === 'add_account_company') {
            const r = await call('/rest/accountCompanyMemberships', 'POST', { name: 'member-' + String(body.companyId || '').slice(0, 8), accountId: body.accountId, companyId: body.companyId, relationType: body.relationType || '母公司' });
            return send(res, r.status < 300 ? 200 : 502, { ok: r.status < 300, id: r.json?.data?.createAccountCompanyMembership?.id || r.json?.id });
          }
          if (action === 'create_person') {
            if (!body.companyId) return send(res, 400, { ok: false, code: 'MISSING_COMPANY' });
            const r = await call('/rest/people', 'POST', { name: { firstName: body.name || '', lastName: '' }, jobTitle: body.jobTitle || '', companyId: body.companyId });
            return send(res, r.status < 300 ? 200 : 502, { ok: r.status < 300, id: r.json?.data?.createPerson?.id || r.json?.id });
          }
          if (action === 'create_opportunity') {
            try {
              const C2 = await import('../src/core/crm.js');
              const r = await C2.createOpportunity(user, { customer: body.customer, name: body.name, amountYuan: body.amountYuan, closeDate: body.closeDate });
              return send(res, r && r.ok === false ? 400 : 200, { ok: r.ok !== false, id: r.opportunity?.id, name: body.name, result: r });
            } catch (e) { return send(res, 502, { ok: false, message: e.message }); }
          }
          if (action === 'set_opportunity_fields') {
            try {
              const opportunityId = String(body.id || '');
              if (!opportunityId) return send(res, 400, { ok: false, code: 'MISSING_ID' });
              const { ensureCollab } = await import('../src/core/collab/schema.js');
              const PROFILE = await import('../src/core/collab/opportunityProfile.js');
              const db = ensureCollab();
              const existing = db.prepare(
                'SELECT local_id FROM opportunity_profiles WHERE twenty_id=? OR local_id=? LIMIT 1',
              ).get(opportunityId, opportunityId);
              const localId = existing?.local_id || opportunityId;
              const fields = body.fields && typeof body.fields === 'object' ? body.fields : {};
              const result = PROFILE.upsertProfile({
                localId,
                twentyId: opportunityId,
                ...fields,
              });
              return send(res, result.ok ? 200 : 400, { ...result, localId });
            } catch (e) { return send(res, 500, { ok: false, message: e.message }); }
          }
          if (action === 'cleanup_opportunity_local_data') {
            try {
              const opportunityId = String(body.id || '');
              if (!opportunityId) return send(res, 400, { ok: false, code: 'MISSING_ID' });
              const { ensureCollab } = await import('../src/core/collab/schema.js');
              const CRM = await import('../src/core/crm.js');
              CRM.ensureCrmSchema();
              const db = ensureCollab();
              const profile = db.prepare(
                'SELECT local_id FROM opportunity_profiles WHERE twenty_id=? OR local_id=? LIMIT 1',
              ).get(opportunityId, opportunityId);
              const localId = String(profile?.local_id || opportunityId);
              const draftIds = db.prepare(
                'SELECT id FROM change_drafts WHERE target_id IN (?, ?)',
              ).all(opportunityId, localId).map((row) => row.id);
              db.exec('BEGIN IMMEDIATE');
              try {
                for (const draftId of draftIds) {
                  db.prepare('DELETE FROM change_confirm_tasks WHERE draft_id=?').run(draftId);
                  db.prepare('DELETE FROM change_draft_items WHERE draft_id=?').run(draftId);
                  db.prepare('DELETE FROM change_drafts WHERE id=?').run(draftId);
                }
                for (const id of [opportunityId, localId]) {
                  db.prepare('DELETE FROM crm_followups WHERE opportunity_id=?').run(id);
                  db.prepare('DELETE FROM crm_opportunity_meta WHERE opportunity_id=?').run(id);
                  db.prepare('DELETE FROM crm_stage_history WHERE opportunity_id=?').run(id);
                  db.prepare('DELETE FROM crm_opp_meta WHERE opportunity_id=?').run(id);
                  db.prepare('DELETE FROM crm_opp_meta_ext WHERE opportunity_id=?').run(id);
                  db.prepare('DELETE FROM opportunity_members WHERE opportunity_id=?').run(id);
                  db.prepare('DELETE FROM business_numbers WHERE local_opportunity_id=?').run(id);
                  db.prepare('DELETE FROM opportunity_profiles WHERE local_id=?').run(id);
                  db.prepare('DELETE FROM actions WHERE target_id=?').run(id);
                }
                db.exec('COMMIT');
              } catch (error) {
                try { db.exec('ROLLBACK'); } catch { /* ignore */ }
                throw error;
              }
              return send(res, 200, { ok: true, opportunityId, localId, draftIds });
            } catch (e) { return send(res, 500, { ok: false, message: e.message }); }
          }
          if (action === 'delete_opportunity') {
            const r = await call('/rest/opportunities/' + String(body.id || ''), 'DELETE');
            return send(res, r.status < 300 ? 200 : 502, { ok: r.status < 300 });
          }
          if (action === 'delete_company_by_name') {
            const name = String(body.name || '');
            const list = await call('/rest/companies?limit=2000');
            const hits = (list.json?.data?.companies || []).filter((c) => c.name === name);
            for (const c of hits) {
              const ppl = await call('/rest/people?limit=2000');
              for (const p of (ppl.json?.data?.people || []).filter((x) => x.companyId === c.id)) await call('/rest/people/' + p.id, 'DELETE');
              await call('/rest/companies/' + c.id, 'DELETE');
            }
            return send(res, 200, { ok: true, deleted: hits.length });
          }
          if (action === 'upload_file') {
            try {
              const fs = await import('node:fs/promises');
              const path = await import('node:path');
              const crypto = await import('node:crypto');
              const dir = '/tmp/dsh-sim-uploads';
              await fs.mkdir(dir, { recursive: true });
              const filename = String(body.filename || 'sim-upload.pdf').replace(/[^\w.\-\u4e00-\u9fa5]/g, '_');
              const bytes = body.contentBase64 ? Buffer.from(String(body.contentBase64), 'base64') : Buffer.from(String(body.content || 'simulated contract file'), 'utf8');
              const id = 'file-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
              const full = path.join(dir, id + '_' + filename);
              await fs.writeFile(full, bytes);
              return send(res, 200, { ok: true, fileId: id, filename, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), path: full });
            } catch (e) { return send(res, 500, { ok: false, message: e.message }); }
          }
          if (action === 'create_contract') {
            try {
              const FL = await import('../src/core/collab/financeLedger.js');
              const r = FL.createContractDraft(user, {
                projectId: body.projectId, projectNumber: body.projectNumber,
                customer: body.customer, entityId: body.entityId, contractNo: body.contractNo,
                amountYuan: body.amountYuan, terms: body.terms,
                attachmentFileId: body.fileId || body.attachmentFileId,
              });
              return send(res, r.ok ? 200 : 400, r);
            } catch (e) { return send(res, 502, { ok: false, message: e.message }); }
          }
          if (action === 'set_project_owners') {
            try {
              const { ensureCollab, uid, nowSql } = await import('../src/core/collab/schema.js');
              const db = ensureCollab();
              const wanted = { business: '管理员乙', technical: '研发工程师示例', commerce: '商务专员示例', finance: '财务专员示例' };
              const out = {};
              for (const [role, name] of Object.entries(wanted)) {
                const hit = listVerifiedUsers().find((u) => u.name === name);
                if (!hit) { out[role] = null; continue; }
                db.prepare('DELETE FROM project_members WHERE project_id=? AND role=? AND active=1').run(String(body.projectId), role);
                db.prepare('INSERT INTO project_members (id, project_id, userid, role, active, revision, created_at) VALUES (?,?,?,?,1,0,?)').run(uid('pm'), String(body.projectId), hit.userid, role, nowSql());
                out[role] = { userid: hit.userid, name };
              }
              return send(res, 200, { ok: true, owners: out });
            } catch (e) { return send(res, 502, { ok: false, message: e.message }); }
          }
          if (action === 'delete_contract') {
            try {
              const { ensureCollab } = await import('../src/core/collab/schema.js');
              const db = ensureCollab();
              db.prepare('DELETE FROM fin_contracts WHERE id=?').run(String(body.id || ''));
              return send(res, 200, { ok: true });
            } catch (e) { return send(res, 500, { ok: false, message: e.message }); }
          }
          if (action === 'stale_topic') {
            try {
              const { getDb } = await import('../src/core/conv/db.js');
              const { channelIdOf } = await import('../src/core/conv/store.js');
              const db = getDb();
              const ch = channelIdOf({ userid: String(body.userid || user.userid), chattype: body.chattype || 'single', chatid: body.chatid || '' });
              const old = new Date(Date.now() - 31 * 60 * 1000).toISOString();
              const r = db.prepare("UPDATE topics SET last_active_at=?, updated_at=? WHERE channel_id=? AND status='active'").run(old, old, ch);
              return send(res, 200, { ok: true, changed: r.changes, channelId: ch, lastActiveAt: old });
            } catch (e) { return send(res, 500, { ok: false, message: e.message }); }
          }
          if (action === 'start_implementation') {
            try {
              const IG = await import('../src/core/collab/implementationGate.js');
              const REPO = await import('../src/core/repo.js');
              const project = await REPO.getProjectById(String(body.projectId || ''));
              const r = IG.startImplementation(user, String(body.projectId || ''), {
                requestId: body.requestId || ('sim-start-' + Date.now()),
                contractId: body.contractId || undefined,
                project,
              });
              return send(res, 200, { ok: r.ok !== false, result: r });
            } catch (e) { return send(res, 502, { ok: false, message: e.message }); }
          }
          if (action === 'create_project') {
            try {              const REPO = await import('../src/core/repo.js');
              const p = await REPO.createProjectRecord({
                name: body.name, projectNumber: body.projectNumber,
                businessType: body.businessType || 'OTHER', workshop: body.workshop || '测试车间',
                requirement: body.requirement || '测试需求', source: body.source || 'BANK',
                deliveryDate: body.deliveryDate || new Date().toISOString(),
                stage: body.stage || 'PROPOSAL',
                companyId: body.companyId || undefined,
                ownerId: body.ownerUserid ? (await import('../src/core/repo.js')).memberIdOf(body.ownerUserid) || undefined : undefined,
              });
              if (body.companyId) {
                await call('/rest/projects/' + p.id, 'PATCH', { companyId: body.companyId });
              }
              return send(res, 200, { ok: true, id: p.id, name: p.name, projectNumber: p.projectNumber });
            } catch (e) { return send(res, 502, { ok: false, message: e.message }); }
          }
          if (action === 'create_task') {
            const A = await import('../src/core/collab/actions.js'); A.seedTaskFromTwenty({ id: body.id, title: body.title || 'D7测试任务', assigneeUserId: body.assigneeUserId, assigneeName: body.assigneeName || '管理员甲', creatorUserId: body.creatorUserId || body.assigneeUserId, reviewerUserId: body.reviewerUserId || body.assigneeUserId, dueAt: body.dueAt || '2026-12-31' }); return send(res, 200, { ok: true, id: body.id });
          }
          if (action === 'delete_task') { const A = await import('../src/core/collab/actions.js'); return send(res, 200, A.deleteTaskWorkForTest(body.id)); }
          if (action === 'delete_asset') { const { deleteAsset } = await import('../src/core/collab/hrAssets.js'); const r = deleteAsset(user, body.id); return send(res, r.ok ? 200 : (r.code === 'FORBIDDEN' ? 403 : 404), r); }
        if (action === 'delete_project') {
            const r = await call('/rest/projects/' + String(body.id || ''), 'DELETE');
            return send(res, r.status < 300 ? 200 : 502, { ok: r.status < 300 });
          }
          if (action === 'participant_fail') {
            globalThis.__BOT_TEST_PARTICIPANT_FAIL__ = true;
            return send(res, 200, { ok: true, enabled: true });
          }
          if (action === 'get_project_members') {
            try {
              const PM = await import('../src/core/collab/projectMembers.js');
              return send(res, 200, { ok: true, members: PM.getProjectMembers(String(body.projectId || '')) });
            } catch (e) { return send(res, 500, { ok: false, message: e.message }); }
          }
          if (action === 'download_file') {
            try {
              const fs = await import('node:fs/promises');
              const crypto = await import('node:crypto');
              const p = String(body.path || '');
              if (!p.startsWith('/tmp/dsh-sim-uploads/')) return send(res, 400, { ok: false, message: 'invalid path' });
              const buf = await fs.readFile(p);
              return send(res, 200, { ok: true, sha256: crypto.createHash('sha256').update(buf).digest('hex'), base64: buf.toString('base64'), size: buf.length });
            } catch (e) { return send(res, 404, { ok: false, message: e.message }); }
          }
          if (action === 'list_followups') {
            try {
              const CRM = await import('../src/core/crm.js');
              return send(res, 200, { ok: true, items: CRM.listFollowups(String(body.opportunityId || '')) });
            } catch (e) { return send(res, 500, { ok: false, message: e.message }); }
          }
          if (action === 'cleanup_prefix') {
            const prefix = String(body.prefix || 'ZZ_BANK_');
            const comps = (await call('/rest/companies?limit=2000')).json?.data?.companies || [];
            const projects = (await call('/rest/projects?limit=2000')).json?.data?.projects || [];
            const opps = (await call('/rest/opportunities?limit=2000')).json?.data?.opportunities || [];
            let deleted = 0;
            for (const p of projects.filter((x) => String(x.projectNumber || '').startsWith(prefix) || String(x.name || '').startsWith(prefix))) {
              await call('/rest/projects/' + p.id, 'DELETE'); deleted++;
            }
            for (const o of opps.filter((x) => String(x.name || '').startsWith(prefix))) {
              await call('/rest/opportunities/' + o.id, 'DELETE'); deleted++;
            }
            for (const c of comps.filter((x) => String(x.name || '').startsWith(prefix))) {
              const ints = (await call('/rest/interactions?limit=2000')).json?.data?.interactions || [];
              for (const i of ints.filter((x) => x.companyId === c.id)) { await call('/rest/interactions/' + i.id, 'DELETE'); deleted++; }
              const ppl = (await call('/rest/people?limit=2000')).json?.data?.people || [];
              for (const p of ppl.filter((x) => x.companyId === c.id)) { await call('/rest/people/' + p.id, 'DELETE'); deleted++; }
              await call('/rest/companies/' + c.id, 'DELETE'); deleted++;
            }
            return send(res, 200, { ok: true, deleted });
          }
          if (action === 'delete_company') {
            const pid = String(body.id || '');
            const people = await call('/rest/people?limit=2000');
            for (const p2 of (people.json?.data?.people || []).filter((x) => x.companyId === pid)) await call('/rest/people/' + p2.id, 'DELETE');
            const r = await call('/rest/companies/' + pid, 'DELETE');
            return send(res, r.status < 300 ? 200 : 502, { ok: r.status < 300 });
          }
          return send(res, 400, { ok: false, code: 'UNKNOWN_ACTION' });
        }
        {
          const m = p.match(/^\/api\/opportunities\/([^/]+)\/extras$/);
          if (m) {
            const opportunityId = decodeURIComponent(m[1]);
            if (!['admin','partner','sales'].includes(user.roleCode)
                || !canSeeOpportunityStrict(user, { id: opportunityId })) {
              return send(res, 403, { ok: false, code: 'FORBIDDEN' });
            }
            const r = saveOppExtras(opportunityId, body || {});
            return send(res, r.ok ? 200 : 400, r);
          }
        }
        {
          const m = p.match(/^\/api\/capabilities\/([^/]+)\/execute$/);
          if (m) {
            if (!(user && user.roleCode === 'admin')) {
              return send(res, 403, { ok: false, code: 'FORBIDDEN' });
            }
            const C = await import('../src/core/capabilities/index.js');
            const capability = C.getCapability(decodeURIComponent(m[1]));
            if (!capability) {
              return send(res, 404, { ok: false, code: 'CAPABILITY_NOT_FOUND' });
            }
            if (capability.mode !== 'READ') {
              return send(res, 403, {
                ok: false,
                code: 'CAPABILITY_REQUIRES_DEDICATED_ENDPOINT',
                message: '写能力必须走专用 HITL 入口',
              });
            }
            const r = await C.executeCapability(capability.id, user, body || {});
            return send(res, 200, r);
          }
        }
        if (p === '/api/opportunities') {
          return send(res, 409, {
            ok: false,
            code: 'HITL_REQUIRED',
            message: '新建商机必须先生成草稿并明确确认，请使用 /api/opportunity-intakes',
          });
        }
        if (p === '/api/me/change-password') {
          if (!user || !user.userid) return send(res, 401, { ok: false, error: '未登录' });
          const credential = EMAILAUTH.findCredentialEmailByUserid(user.userid);
          const email = credential?.email || '';
          const oldp = body.oldPassword, newp = body.newPassword;
          if (!newp || String(newp).length < 8) return send(res, 400, { ok: false, error: '新密码至少 8 位' });
          if (!email) return send(res, 400, { ok: false, error: '该账号未开通邮箱密码登录' });
          const v = EMAILAUTH.verifyEmailPassword(email, oldp);
          if (!v.ok) return send(res, 401, { ok: false, error: v.code === 'NO_USER' ? '该账号未开通邮箱密码登录' : '原密码错误' });
          EMAILAUTH.upsertCredential({ email, userid: user.userid, name: user.name, password: newp });
          return send(res, 200, { ok: true });
        }
        {
          const rm = p.match(/^\/api\/crm\/reminders\/([^/]+)\/(cancel|complete)$/);
          if (rm) {
            const iid = decodeURIComponent(rm[1]);
            const r = rm[2] === 'cancel'
              ? REM.cancelReminder(iid, user)
              : REM.completeReminder(iid, user);
            const status = r.code === 'FORBIDDEN' ? 403 : (r.code === 'NOT_FOUND' ? 404 : 200);
            return send(res, status, r);
          }
        }
        if (p === '/api/crm/opportunity-contacts') { try { const r = await CRM.linkOpportunityContact(user, body); return send(res, 200, r); } catch (e) { return send(res, e.code === 'FORBIDDEN' ? 403 : (e.code === 'MISSING_REQUIRED' ? 400 : (e.code === 'NOT_FOUND' ? 404 : 502)), { ok: false, code: e.code || 'DEPENDENCY_UNAVAILABLE', message: e.message }); } }
        { const am = p.match(/^\/api\/crm\/accounts\/([^/]+)\/companies$/); if (am) { try { const r = await CRM.addAccountCompany(user, decodeURIComponent(am[1]), body.companyId, body.relationType); return send(res, 200, r); } catch (e) { return send(res, e.code === 'MISSING_REQUIRED' ? 400 : (e.code === 'CONFLICT' ? 409 : 502), { ok: false, code: e.code || 'DEPENDENCY_UNAVAILABLE', message: e.message }); } } }
        // ---- 商机阶段变更 / 跟进（V2 §3）----
        {
          let om;
          // 阶段变更统一走 CAP-040：Bot、按钮和网页共用目标阶段门禁。
          if ((om = p.match(/^\/api\/opportunities\/([^/]+)\/stage$/))) {
            const id = decodeURIComponent(om[1]);
            const C = await import('../src/core/capabilities/index.js');
            const exec = await C.executeCapability('CAP-040', user, {
              opportunityId: id,
              toStage: body.toStage,
              requestId: body.requestId ? String(body.requestId) : null,
              note: body.note,
              expectedFromStage: body.fromStage,
            });
            const r = exec?.result && typeof exec.result === 'object'
              ? { ...exec.result, capabilityId: exec.capabilityId, message: exec.message ?? exec.result.message }
              : exec;
            if (r.ok) return send(res, 200, r);
            // 状态码映射：FORBIDDEN→403；NOT_FOUND→404；冲突→409；核对中→202；其余→400
            const statusMap = {
              FORBIDDEN: 403,
              NOT_FOUND: 404,
              STALE_FROM: 409,
              REMOTE_FAILED: 409,
              REMOTE_DIVERGED: 409,
              REMOTE_UNKNOWN: 202,
              BAD_STAGE: 400,
              STAGE_GATE_BLOCKED: 400,
            };
            return send(res, statusMap[r.code] || 400, r);
          }
          // 阶段动作恢复（重启后可补记遗留 PENDING_SYNC/UNKNOWN）；仅管理员
          // 生产可在启动钩子调度 recoverPendingStageActions()，此处仅经 API 暴露。
          if (p === '/api/stage-actions/recover') {
            if (!['admin'].includes(user.roleCode)) return send(res, 403, { ok: false, code: 'FORBIDDEN', message: '仅管理员可执行恢复' });
            const SA = await import('../src/core/collab/stageAction.js');
            return send(res, 200, await SA.recoverPendingStageActions());
          }
          // 跟进写入：调用 crm.addFollowup(user, opp, text)，并做 requestId 幂等
          if ((om = p.match(/^\/api\/opportunities\/([^/]+)\/followup$/))) {
            const id = decodeURIComponent(om[1]);
            const requestId = body.requestId ? String(body.requestId) : null;
            const text = String(body.text || '').trim();
            if (!text) return send(res, 400, { ok: false, code: 'EMPTY', message: '跟进内容为空' });
            if (requestId) {
              const dup = A.getAction(`oppfu:${id}:${requestId}`);
              if (dup && dup.status === 'DONE') return send(res, 200, { ok: true, replayed: true });
            }
            const all = await listOpportunitiesRaw({ limit: 500, user });
            const o = all.find((x) => x.id === id);
            if (!o) return send(res, 404, { error: 'not found' });
            const CRM = await import('../src/core/crm.js');
            const r = await CRM.addFollowup(user, o, text, { requestId });
            if (!r || r.ok === false) return send(res, 400, r || { ok: false });
            // 幂等标记：写一条 actions 记录防重复点击
            if (requestId) {
              try {
                const { ensureCollab } = await import('../src/core/collab/schema.js');
                const db = ensureCollab();
                // recordAction 非导出，直接写 actions 表
                db.prepare('INSERT OR REPLACE INTO actions (id,actor,type,target_id,payload,status,result,created_at) VALUES (?,?,?,?,?,?,?,?)').run(
                  `oppfu:${id}:${requestId}`, user.name, 'opp.followup', id, JSON.stringify({ text }), 'DONE', JSON.stringify({ ok: true }), new Date().toISOString(),
                );
              } catch (e) { log.warn('followup idempotency: ' + e.message); }
            }
            return send(res, 200, { ok: true });
          }
        }
        // ---- 丢单 / 回捞（销售分析，子智能体 2 提供 src/core/collab/salesAnalytics.js）----
        {
          let sm;
          const SA = await import('../src/core/collab/salesAnalytics.js');
          const lostCodeMap = { NOT_LOST: 409, BAD_REASON: 400, FORBIDDEN: 403, NO_OPPORTUNITY: 400, NOT_FOUND: 404 };
          if ((sm = p.match(/^\/api\/opportunities\/([^/]+)\/lost$/))) {
            const id = decodeURIComponent(sm[1]);
            const r = await SA.markLost(user, {
              opportunityId: id,
              reason: body.reason,
              note: body.note,
              lostDate: body.lostDate,
            });
            if (r && r.ok === false) return send(res, lostCodeMap[r.code] || 400, r);
            return send(res, 200, r);
          }
          if ((sm = p.match(/^\/api\/opportunities\/([^/]+)\/revive$/))) {
            const id = decodeURIComponent(sm[1]);
            const r = await SA.reviveLost(user, {
              opportunityId: id,
              restoreStage: body.restoreStage,
              note: body.note,
            });
            if (r && r.ok === false) return send(res, lostCodeMap[r.code] || 400, r);
            return send(res, 200, r);
          }
        }
        // ---- 早会纪要 / 行动项 / 派单（子智能体 A 提供 src/core/collab/meeting.js）----
        {
          const M = await import('../src/core/collab/meeting.js');
          if (p === '/api/meetings') {
            const r = await M.parseMeeting(user, body);
            const s3 = s3Status(r);
            if (s3) return send(res, s3, r);
            return send(res, 200, r); // parseMeeting 返回的 items 已是 camelCase
          }
          if ((mm = p.match(/^\/api\/meeting-items\/([^/]+)\/assign$/))) {
            const id = decodeURIComponent(mm[1]);
            const r = await M.assignActionItem(user, id, body);
            if (r && r.ok === false) {
              const codeMap = { FORBIDDEN: 403, NOT_FOUND: 404, NO_ITEM: 404, NO_OWNER: 400, BAD_DATE: 400, BAD_DUE: 400, VALIDATION: 400 };
              const code = codeMap[r.code] || 400;
              return send(res, code, r);
            }
            return send(res, 200, r);
          }
        }
        // ---- 变更草稿（确认中心 §9）写动作 ----
        {
          let dm;
          if (p === '/api/change-drafts') {
            const r = CD.createDraft(user, body);
            return send(res, r.ok ? 200 : codeToHttp(r.code), r);
          }
          if ((dm = p.match(/^\/api\/change-drafts\/([^/]+)\/submit$/))) {
            const r = CD.submitForConfirm(user, decodeURIComponent(dm[1]), body);
            return send(res, r.ok ? 200 : codeToHttp(r.code), r);
          }
          if ((dm = p.match(/^\/api\/change-drafts\/([^/]+)\/confirm$/))) {
            const id = decodeURIComponent(dm[1]);
            const r = CD.confirm(user, id, {
              revision: body.revision,
              itemIds: Array.isArray(body.itemIds) ? body.itemIds : null,
              requestId: body.requestId != null ? String(body.requestId) : null,
              expectedPayloadHash: body.expectedPayloadHash,
            });
            if (!r.ok) return send(res, codeToHttp(r.code), r);
            // 幂等重放：已过确认态（非 CONFIRMED）→ 直接回执，不重复执行
            if (r.replayed && ['SUCCEEDED', 'PARTIAL', 'UNKNOWN', 'FAILED', 'EXECUTING'].includes(r.status)) {
              const replay = buildExecutionResponse({
                ...r,
                id,
                status: r.status,
                results: r.results,
                ok: !['FAILED', 'PARTIAL', 'UNKNOWN'].includes(r.status),
              });
              return send(res, replay.httpStatus, replay.body);
            }
            const exec = await executeConfirmedDraft(user, id, r.executionList || []);
            const response = buildExecutionResponse({
              id,
              status: exec.draftStatus,
              results: exec.results || [],
              ...(exec.ok === false ? { ok: false, code: exec.code } : {}),
            });
            return send(res, response.httpStatus, response.body);
          }
          if ((dm = p.match(/^\/api\/change-drafts\/([^/]+)\/reject$/))) {
            const r = CD.reject(user, decodeURIComponent(dm[1]), { reason: body.reason, requestId: body.requestId != null ? String(body.requestId) : null });
            return send(res, r.ok ? 200 : codeToHttp(r.code), r);
          }
          if ((dm = p.match(/^\/api\/change-drafts\/([^/]+)\/cancel$/))) {
            const r = CD.cancel(user, decodeURIComponent(dm[1]), {
              expectedRevision: body.expectedRevision,
            });
            return send(res, r.ok ? 200 : codeToHttp(r.code), r);
          }
        }
        // ---- 商机转项目（P0）----
        {
          let om;
          if ((om = p.match(/^\/api\/opportunities\/([^/]+)\/convert$/))) {
            const id = decodeURIComponent(om[1]);
            const opts = {};
            if (body.ownerUserid) opts.ownerUserid = String(body.ownerUserid);
            if (body.owners && typeof body.owners === 'object') opts.owners = body.owners;
            const r = await OPC.convertOpportunityToProject(user, id, opts);
            if (r.ok) return send(res, 200, r);
            const map = { FORBIDDEN: 403, NO_OPPORTUNITY: 404, NOT_FOUND: 404, REMOTE_FAILED: 502 };
            return send(res, map[r.code] || 400, r);
          }
        }
        // ---- 员工今日工作 / 网页对话（§7）写动作：turn ----
        if (p === '/api/assistant/turn') {
          const { buildWebAssistantTurn } = await import('../src/core/agent/webAssistant.js');
          const turn = buildWebAssistantTurn({ actorUserId: user.userid, body });
          if (!turn.ok) {
            const status = turn.code === 'ACTOR_OVERRIDE_FORBIDDEN' ? 403 : 400;
            return send(res, status, turn);
          }
          try {
            const { handleText } = await import('../src/router.js');
            const { runWithTrace, newTraceId } = await import('../src/core/agent/trace.js');
            const traceId = newTraceId();
            const rawReply = await runWithTrace({ traceId, source: 'web', route: 'agent', codeHash: String(process.env.BUILD_CODE_HASH || 'dev') }, async () => handleText({
              userid: user.userid,
              content: turn.text,
              chattype: 'single',
              chatid: turn.channelId,
              msgid: turn.messageId,
              msgTime: new Date().toISOString(),
              source: 'web',
              requestKey: turn.requestKey,
              confirmationId: turn.confirmationId,
              confirmationAction: turn.confirmationAction,
              confirmationTarget: turn.confirmationTarget,
            }));
            const reply = await publicDeliveredReply(rawReply);
            return send(res, 200, {
              ok: true,
              actorUserid: user.userid,
              reply,
              meta: {
                actorUserid: user.userid,
                traceId,
                conversationId: turn.conversationId,
                messageId: turn.messageId,
                requestId: reply?.requestId || turn.requestKey,
                runId: reply?.runId || null,
                status: reply?.status || 'unknown',
              },
            });
          } catch (e) {
            log.warn('assistant/turn: ' + e.message);
            return send(res, 500, { ok: false, code: 'TURN_FAILED', message: e.message });
          }
        }
        return send(res, 404, { error: 'unknown api' });
      }

      // ---- 变更草稿 PATCH（确认中心 §9）----
      if (req.method === 'PATCH') {
        let body = {};
        try { body = await readJsonBody(req); } catch { return send(res, 400, { error: 'invalid json' }); }
        // S4a 服务层 PATCH（商机接入草稿补全 §E07/E08）：命中即按 failToHttp 映射 4xx/200
        if (await handleServiceRoutes({ req, url, p, user, body, send: (c, o) => send(res, c, o), res })) return;
        let dm;
        if ((dm = p.match(/^\/api\/change-drafts\/([^/]+)$/))) {
          const r = CD.patchDraft(user, decodeURIComponent(dm[1]), {
            expectedRevision: body.expectedRevision,
            patch: Array.isArray(body.patch) ? body.patch : [],
            requestId: body.requestId != null ? String(body.requestId) : null,
          });
          return send(res, r.ok ? 200 : codeToHttp(r.code), r);
        }
        const memberPatch = p.match(/^\/api\/projects\/([^/]+)\/members$/);
        if (memberPatch) {
          const pid = decodeURIComponent(memberPatch[1]);
          const project = projectWithLocalMembers(await getProjectById(pid));
          if (!project) return send(res, 404, { ok: false, code: 'NOT_FOUND', message: '项目不存在' });
          if (!canAccessProject(user, project, { stageRoles: true, strictVisibility: true })) {
            return send(res, 403, { ok: false, code: 'FORBIDDEN', message: '无权访问该项目' });
          }
          if (!canDoAction(user, 'project.assign_owner') && Number(user?.level || 0) < 100) {
            return send(res, 403, { ok: false, code: 'FORBIDDEN', message: '只有管理员可以分配项目负责人' });
          }
          const updates = body.owners && typeof body.owners === 'object'
            ? body.owners
            : { [String(body.role || '')]: String(body.userid || '') };
          const changed = [];
          for (const [role, userid] of Object.entries(updates)) {
            if (!['business', 'technical', 'commerce', 'finance'].includes(role)) continue;
            if (!String(userid || '').trim()) {
              const { ensureCollab } = await import('../src/core/collab/schema.js');
              ensureCollab().prepare('DELETE FROM project_members WHERE project_id=? AND role=? AND active=1').run(pid, role);
              changed.push({ role, userid: null, name: null });
              continue;
            }
            const r = setProjectMemberRole(pid, role, userid);
            if (!r.ok) return send(res, 400, { ok: false, ...r });
            changed.push({ role, ...r.member });
            if (r.member?.userid) {
              const existing = A.listTaskWork(user, { projectId: pid }).find((task) => (
                String(task.assignee_user_id) === String(r.member.userid)
                && String(task.title || '').includes(`项目职责：${role}`)
                && task.status !== 'DONE'
              ));
              if (!existing) {
                A.createTaskWork(user, {
                  title: `项目职责：${role === 'business' ? '业务' : role === 'technical' ? '技术' : role === 'commerce' ? '商务' : '财务'}负责人 · ${project.name || project.projectNumber || pid}`,
                  assigneeUserId: r.member.userid,
                  projectId: pid,
                  projectNumber: project.projectNumber || project.number || null,
                  dueAt: project.deliveryDate || project.delivery_date || null,
                  deliverable: '按项目职责推进并更新项目进展',
                });
              }
            }
          }
          return send(res, 200, { ok: true, members: getProjectMembers(pid), changed });
        }
        return send(res, 404, { error: 'unknown api' });
      }

      {
        if (p === '/api/agent/runs/latest' && req.method === 'GET') {
          const { buildWebAssistantScope } = await import('../src/core/agent/webAssistant.js');
          const scope = buildWebAssistantScope({
            actorUserId: user.userid,
            conversationId: url.searchParams.get('conversationId'),
          });
          if (!scope.ok) return send(res, 400, scope);

          const {
            getLatestDshRun,
            getLatestDshRunEvent,
            listDshRunEvents,
          } = await import('../src/core/agent/dshRunStore.js');
          const { getLatestAgentTurnForScope } = await import('../src/core/agent/store.js');
          const run = getLatestDshRun({
            tenant: 'demo',
            scopeKey: scope.scopeKey,
            actorUserId: user.userid,
          });
          if (!run) {
            const latestTurn = getLatestAgentTurnForScope(scope.scopeKey, user.userid);
            const updatedAt = Date.parse(String(latestTurn?.updated_at || ''));
            const recovering = latestTurn?.status === 'PROCESSING'
              && Number.isFinite(updatedAt)
              && Date.now() - updatedAt < 30_000;
            return send(res, 200, {
              ok: true,
              actorUserid: user.userid,
              run: null,
              recovering,
              retryAfterMs: recovering ? 500 : null,
              events: [],
            });
          }
          const artifactEvent = run.status === 'COMPLETED'
            ? getLatestDshRunEvent(run.id, 'artifact.created')
            : null;
          return send(res, 200, {
            ok: true,
            actorUserid: user.userid,
            run: await publicAgentRunForWeb(run, artifactEvent),
            events: listDshRunEvents(run.id).map((event) => ({
              seq: event.seq,
              type: event.event_type,
              payload: event.payload,
              createdAt: event.created_at,
            })),
          });
        }

        const runMatch = p.match(/^\/api\/agent\/runs\/([^/]+)$/);
        if (runMatch && req.method === 'GET') {
          const {
            getDshRun,
            getLatestDshRunEvent,
            listDshRunEvents,
          } = await import('../src/core/agent/dshRunStore.js');
          const run = getDshRun(decodeURIComponent(runMatch[1]));
          if (
            !run
            || String(run.actor_user_id) !== String(user.userid)
            || !(await runMatchesConversationScope(
              run,
              user,
              url.searchParams.get('conversationId'),
            ))
          ) {
            return send(res, 404, { ok: false, code: 'RUN_NOT_FOUND' });
          }
          const artifactEvent = run.status === 'COMPLETED'
            ? getLatestDshRunEvent(run.id, 'artifact.created')
            : null;
          return send(res, 200, {
            ok: true,
            actorUserid: run.actor_user_id,
            run: await publicAgentRunForWeb(run, artifactEvent),
            events: listDshRunEvents(run.id).map((event) => ({
              seq: event.seq,
              type: event.event_type,
              payload: event.payload,
              createdAt: event.created_at,
            })),
          });
        }
      }

      // ---- S4a 服务层 GET 路由（商机档案 / 合同 / 门禁 / 执行态）----
      // 放在 GET 阅读区最前分派，命中即返回；未命中返回 false 继续既有路由。
      if (await handleServiceRoutes({ req, url, p, user, body: {}, send: (c, o) => send(res, c, o), res })) return;
      {
        const followupsMatch = p.match(/^\/api\/opportunities\/([^/]+)\/followups$/);
        if (followupsMatch && req.method === 'GET') {
          const { executeCapability } = await import('../src/core/capabilities/index.js');
          const readable = await executeCapability('CAP-030', user, { id: decodeURIComponent(followupsMatch[1]) });
          if (!readable.ok) return send(res, 403, { ok: false, code: 'FORBIDDEN' });
          const CRM = await import('../src/core/crm.js');
          return send(res, 200, {
            ok: true,
            items: CRM.listFollowups(decodeURIComponent(followupsMatch[1])),
          });
        }
      }
      if (p.startsWith('/api/bot/trace/')) {
        if (process.env.BOT_SIMULATION !== '1' && !(user && user.roleCode === 'admin')) return send(res, 404, { ok: false, code: 'NOT_ENABLED' });
        if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' });
        const { publicTrace } = await import('../src/core/agent/trace.js');
        const tr = publicTrace(decodeURIComponent(p.slice('/api/bot/trace/'.length)));
        return tr ? send(res, 200, { ok: true, trace: tr }) : send(res, 404, { ok: false, code: 'TRACE_NOT_FOUND' });
      }
      if (p === '/api/me') return send(res, 200, {
        actorUserid: user.userid,
        name: user.name,
        role: user.roleCode,
        roleName: ROLE_CN[user.roleCode],
        userid: user.userid,
        release: getReleaseInfo(),
      });
      if (p === '/api/workbench') return send(res, 200, await buildWorkbench(user));
      // ---- 变更草稿（确认中心 §9）读取 ----
      if (p === '/api/change-drafts') {
        const channelId = url.searchParams.get('channelId') || undefined;
        let r;
        try {
          r = CD.listPending(user, { channelId });
        } catch (e) {
          // 服务层 listPending(channelId) 存在别名缺陷（executed 查询用未定义别名 d），
          // 不修改服务源文件：退化为全量后再按 channelId 过滤，保持路由可用。
          log.warn('listPending(channelId) fallback: ' + e.message);
          const all = CD.listPending(user, {});
          const byCh = (arr) => (channelId ? arr.filter((x) => String(x.channelId || '') === String(channelId)) : arr);
          r = { toConfirm: byCh(all.toConfirm), mine: byCh(all.mine), executed: byCh(all.executed) };
        }
        return send(res, 200, { ok: true, ...r });
      }
      {
        const dgm = p.match(/^\/api\/change-drafts\/([^/]+)$/);
        if (dgm && req.method === 'GET') {
          const r = CD.getDraft(decodeURIComponent(dgm[1]), user);
          return send(res, r.ok ? 200 : codeToHttp(r.code), r);
        }
      }
      // ---- 商机转项目：转换查询 / 项目→商机（P0）----
      {
        const cvm = p.match(/^\/api\/opportunities\/([^/]+)\/conversion$/);
        if (cvm && req.method === 'GET') {
          const conv = OPC.conversionOf(decodeURIComponent(cvm[1]));
          return send(res, 200, { ok: true, conversion: conv || null });
        }
        const pom = p.match(/^\/api\/projects\/([^/]+)\/opportunity$/);
        if (pom && req.method === 'GET') {
          const opp = OPC.opportunityOfProject(decodeURIComponent(pom[1]));
          return send(res, 200, { ok: true, opportunity: opp || null });
        }
      }
      // ---- 员工今日工作（§7，Bot/网页共用）----
      if (p === '/api/assistant/today') {
        const today = await todayOf(user);
        return send(res, today.ok === false ? 503 : 200, today);
      }
      // 任务协作（真实 task_work）
      if (p === '/api/taskwork') {
        if (req.method === 'POST') {
          if (!canDoAction(user, 'task.assign')) {
            return send(res, 403, { ok: false, code: 'FORBIDDEN', message: '当前岗位没有分配任务的权限' });
          }
          let body = {};
          try { body = await readJsonBody(req); } catch { return send(res, 400, { ok: false, code: 'INVALID_JSON', message: '请求内容不是有效 JSON' }); }
          const result = A.createTaskWork(user, body || {});
          return send(res, result.ok ? 201 : 400, result);
        }
        const list = A.listTaskWork(user, { assigneeUserId: url.searchParams.get('mine') ? user.userid : undefined, projectId: url.searchParams.get('projectId') || undefined, status: url.searchParams.get('status') || undefined });
        return send(res, 200, list);
      }
      let twm = p.match(/^\/api\/taskwork\/(.+)$/);
      if (twm) { const t = A.getTaskWork(decodeURIComponent(twm[1])); return send(res, t ? 200 : 404, t || { error: 'not found' }); }
      const extensionDetail = p.match(/^\/api\/extensions\/(ext-[0-9]+-[0-9]+)$/);
      if (extensionDetail && req.method === 'GET') {
        if (user.roleCode !== 'admin') return send(res, 403, { error: '无权查看延期审批' });
        const { ensureCollab } = await import('../src/core/collab/schema.js');
        const record = ensureCollab().prepare('SELECT e.*, t.title FROM extensions e LEFT JOIN task_work t ON t.task_id=e.task_id WHERE e.id=?').get(extensionDetail[1]);
        return send(res, record ? 200 : 404, record || { error: '未找到该延期申请' });
      }
      if (p === '/api/extensions') {
        if (!['admin'].includes(user.roleCode)) return send(res, 403, { error: 'only admin' });
        return send(res, 200, A.pendingExtensions());
      }
      if (p === '/api/outbox') {
        if (!['admin'].includes(user.roleCode)) return send(res, 403, { error: 'only admin' });
        const { ensureCollab } = await import('../src/core/collab/schema.js');
        const rows = ensureCollab().prepare('SELECT id,event,recipient_user_id,status,attempts,created_at,sent_at,payload FROM outbox ORDER BY created_at DESC LIMIT 100').all();
        return send(res, 200, rows);
      }
      if (p.startsWith('/api/finance/')) {
        // 财务台账按 finance.view 动作（admin/finance/partner，与 authz 一致）；研发/方案/商务不可读金额明细
        if (!canDoAction(user, 'finance.view')) return send(res, 403, { error: '仅财务/管理员/合伙人可查看财务台账' });
      }
      if (p === '/api/finance/data-quality') return send(res, 200, FL.dataQuality());
      if (p === '/api/finance/contracts') {
        return send(res, 200, FL.listContracts().map((contract) => ({
          ...contract,
          summary: FL.contractSummary(contract.id),
        })));
      }
      if (p === '/api/finance/receivables') return send(res, 200, FL.listReceivables(url.searchParams.get('contractId') || undefined));
      if (p === '/api/finance/invoices') return send(res, 200, FL.listInvoices(url.searchParams.get('contractId') || undefined));
      if (p === '/api/finance/receipts') return send(res, 200, FL.listReceipts(url.searchParams.get('contractId') || undefined));
      if (p === '/api/finance/summary') return send(res, 200, FL.contractSummary(url.searchParams.get('contractId')) || {});
      if (p === '/api/finance/allocations') return send(res, 200, FL.listAllocationsByContractOrReceivable({ contractId: url.searchParams.get('contractId') || undefined, receivableId: url.searchParams.get('receivableId') || undefined }));
      if (p === '/api/kb/docs') return send(res, 200, KB.listDocs({ status: url.searchParams.get('status') || undefined }));
      if (p === '/api/kb/search') return send(res, 200, KB.searchDocs(user, url.searchParams.get('q') || ''));
      if (p === '/api/hr/profiles') return send(res, 200, HR.listProfiles(user));
      if (p === '/api/assets') return send(res, 200, HR.listAssets());
      let am = p.match(/^\/api\/assets\/(.+)$/);
      if (am) { const a = HR.getAsset(decodeURIComponent(am[1])); return send(res, a ? 200 : 404, a || {}); }
      if (p === '/api/rules/releases') {
        if (user.roleCode !== 'admin') return send(res, 403, { error: 'only admin' });
        return send(res, 200, (await import('../src/core/rules.js')).listRuleReleases());
      }
      let actm = p.match(/^\/api\/actions\/(.+)$/);
      if (actm) { const a = A.getAction(decodeURIComponent(actm[1])); return send(res, a ? 200 : 404, a || { error: 'not found' }); }
      // ---- 客户档案/拜访（V2 §3）读取 ----
      {
        const C = await import('../src/core/collab/customers.js');
        if (p === '/api/customers') {
          const r = await C.listCustomers(user, { limit: Number(url.searchParams.get('limit')) || 20, offset: Number(url.searchParams.get('offset')) || 0 });
          return send(res, 200, r);
        }
        let cm = p.match(/^\/api\/customers\/([^/]+)$/);
        if (cm) {
          const r = await C.getCustomer(user, decodeURIComponent(cm[1]));
          const code = (r && r.ok === false) ? (r.code === 'FORBIDDEN' ? 403 : (r.code === 'NO_CUSTOMER' ? 404 : 200)) : 200;
          return send(res, code, r);
        }
        let cvm = p.match(/^\/api\/contacts\/([^/]+)\/visits$/);
        if (cvm) {
          const r = await C.getContactVisits(user, decodeURIComponent(cvm[1]), { limit: Number(url.searchParams.get('limit')) || 20, offset: Number(url.searchParams.get('offset')) || 0 });
          return send(res, 200, r);
        }
      }
      // ---- 早会纪要 / 行动项 / 派单（子智能体 A 提供 src/core/collab/meeting.js）----
      {
        const M = await import('../src/core/collab/meeting.js');
        if (p === '/api/meetings') {
          const r = await M.listMeetings(user, { limit: Number(url.searchParams.get('limit')) || 20, offset: Number(url.searchParams.get('offset')) || 0 });
          return send(res, 200, { ...r, items: (r.items || []).map((m) => ({ ...mapMeeting(m), itemCount: m.itemCount != null ? m.itemCount : (m.item_count != null ? m.item_count : 0) })) });
        }
        if (p === '/api/my-actions') {
          const r = await M.listMyActions(user);
          return send(res, 200, { ...r, items: (r.items || []).map(mapActionItem) });
        }
        let mm2 = p.match(/^\/api\/meetings\/([^/]+)\/items$/);
        if (mm2) { const r = await M.listMeetingItems(user, { meetingId: decodeURIComponent(mm2[1]) }); return send(res, 200, { ...r, items: (r.items || []).map(mapActionItem) }); }
        mm2 = p.match(/^\/api\/meetings\/([^/]+)$/);
        if (mm2) {
          const r = await M.getMeeting(decodeURIComponent(mm2[1]));
          if (!r || r.ok === false) return send(res, 404, r || { error: 'not found' });
          return send(res, 200, { ok: true, meeting: mapMeeting(r.meeting), items: (r.items || []).map(mapActionItem) });
        }
      }
      if (p === '/api/projects') {
        const all = (await listProjectsRaw({ limit: 300 })).map(projectWithLocalMembers);
        const list = all.filter((x) => canAccessProject(user, x, { stageRoles: true, strictVisibility: true })).map((x) => projectCard(user, x));
        if (url.searchParams.has('limit') || url.searchParams.has('offset')) {
          const { paginate } = await import('../src/core/collab/paginate.js');
          return send(res, 200, paginate(list, { limit: url.searchParams.get('limit'), offset: url.searchParams.get('offset') }));
        }
        return send(res, 200, list);
      }
      const memberMatch = p.match(/^\/api\/projects\/([^/]+)\/members$/);
      if (memberMatch) {
        const pid = decodeURIComponent(memberMatch[1]);
        const project = projectWithLocalMembers(await getProjectById(pid));
        if (!project) return send(res, 404, { ok: false, code: 'NOT_FOUND', message: '项目不存在' });
        if (!canAccessProject(user, project, { stageRoles: true, strictVisibility: true })) {
          return send(res, 403, { ok: false, code: 'FORBIDDEN', message: '无权访问该项目' });
        }
        if (req.method === 'GET') {
          return send(res, 200, { ok: true, members: getProjectMembers(pid), roles: ['business', 'technical', 'commerce', 'finance'] });
        }
        if (req.method === 'PATCH') {
          if (!canDoAction(user, 'project.assign_owner') && Number(user?.level || 0) < 100) {
            return send(res, 403, { ok: false, code: 'FORBIDDEN', message: '只有管理员可以分配项目负责人' });
          }
          let body = {};
          try { body = await readJsonBody(req); } catch { return send(res, 400, { ok: false, code: 'INVALID_JSON', message: '请求内容不是有效 JSON' }); }
          const updates = body.owners && typeof body.owners === 'object'
            ? body.owners
            : { [String(body.role || '')]: String(body.userid || '') };
          const changed = [];
          for (const [role, userid] of Object.entries(updates)) {
            if (!['business', 'technical', 'commerce', 'finance'].includes(role)) continue;
            if (!String(userid || '').trim()) {
              const { ensureCollab } = await import('../src/core/collab/schema.js');
              ensureCollab().prepare('DELETE FROM project_members WHERE project_id=? AND role=? AND active=1').run(pid, role);
              changed.push({ role, userid: null, name: null });
              continue;
            }
            const r = setProjectMemberRole(pid, role, userid);
            if (!r.ok) return send(res, 400, { ok: false, ...r });
            changed.push({ role, ...r.member });
            if (r.member?.userid) {
              const existing = A.listTaskWork(user, { projectId: pid }).find((task) => (
                String(task.assignee_user_id) === String(r.member.userid)
                && String(task.title || '').includes(`项目职责：${role}`)
                && task.status !== 'DONE'
              ));
              if (!existing) {
                A.createTaskWork(user, {
                  title: `项目职责：${role === 'business' ? '业务' : role === 'technical' ? '技术' : role === 'commerce' ? '商务' : '财务'}负责人 · ${project.name || project.projectNumber || pid}`,
                  assigneeUserId: r.member.userid,
                  projectId: pid,
                  projectNumber: project.projectNumber || project.number || null,
                  dueAt: project.deliveryDate || project.delivery_date || null,
                  deliverable: '按项目职责推进并更新项目进展',
                });
              }
            }
          }
          return send(res, 200, { ok: true, members: getProjectMembers(pid), changed });
        }
        return send(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
      }
      let m = p.match(/^\/api\/projects\/(.+)\/proposals$/);
      if (m && req.method === 'GET') {
        const pid = decodeURIComponent(m[1]);
        const h = PS.proposalHistory(pid);
        return send(res, 200, h);
      }
      m = p.match(/^\/api\/projects\/([^/]+)\/progress$/);
      if (m && req.method === 'GET') {
        const r = await projectProgress(user, decodeURIComponent(m[1]), { limit: url.searchParams.get('limit'), offset: url.searchParams.get('offset') });
        return send(res, r.notFound ? 404 : (r.forbidden ? 403 : 200), r.notFound ? { error: 'not found' } : r);
      }
      m = p.match(/^\/api\/projects\/([^/]+)\/extras$/);
      if (m) { const ex = getIntakeExtras(decodeURIComponent(m[1])); return send(res, 200, ex ? { ok: true, ...ex } : { ok: true, projectId: decodeURIComponent(m[1]), data: {}, attachmentId: '' }); }
      m = p.match(/^\/api\/projects\/(.+)$/);
      if (m) { const d = await projectDetail(user, decodeURIComponent(m[1])); return d ? send(res, d.forbidden ? 403 : 200, d) : send(res, 404, { error: 'not found' }); }
      if (p === '/api/my-tasks') {
        const r = await listMyTasks(user, { limit: 50 });
        return send(res, 200, { tasks: r.tasks, byName: r.byName || false });
      }
      {
        const m = p.match(/^\/api\/opportunities\/([^/]+)\/extras$/);
        if (m) {
          const opportunityId = decodeURIComponent(m[1]);
          if (!canSeeOpportunityStrict(user, { id: opportunityId })) {
            return send(res, 403, { ok: false, code: 'FORBIDDEN' });
          }
          const ex = getOppExtras(opportunityId);
          return send(res, 200, ex ? { ok: true, ...ex } : { ok: true, opportunityId, data: {} });
        }
      }
      if (p === '/api/kb/skills') return send(res, 200, listSkills());
      if (p === '/api/capabilities') {
        const C = await import('../src/core/capabilities/index.js');
        return send(res, 200, { ok: true, count: C.registeredCount, items: C.listCapabilities() });
      }
      if (p === '/api/opportunities') {
        const requestedLimit = Number(url.searchParams.get('limit') || 100);
        const limit = Number.isFinite(requestedLimit)
          ? Math.max(1, Math.min(500, Math.floor(requestedLimit)))
          : 100;
        const all = await listOpportunitiesRaw({ limit, user });
        const canAmount = canReadField(user, 'opportunity.amount');
        const list = all
          .filter((o) => url.searchParams.get('includeTests') === '1' || !isTestOpportunityRecord(o))
          .map((o) => ({
          id: o.id,
          name: o.name,
          stage: o.stage,
          rawStage: o.rawStage || null,
          stageProjectionUncertain: o.stageProjectionUncertain === true,
          company: o.company?.name || null,
          companyId: o.company?.id || null,
          amount: canAmount ? fmtMoney(o.amount) : null,
          amountFen: canAmount && o.amount?.amountMicros != null
            ? Math.round(Number(o.amount.amountMicros) / 10000)
            : null,
          amountYuan: canAmount && o.amount?.amountMicros != null
            ? Number(o.amount.amountMicros) / 1_000_000
            : null,
          amountHidden: !canAmount,
          nextStep: getProfile(o.id)?.next_step || null,
          nextActionOwnerUserid: getProfile(o.id)?.next_action_owner_userid || null,
          nextActionOwnerName: userNameOfRecord(getProfile(o.id)?.next_action_owner_userid),
          nextFollowupAt: getProfile(o.id)?.next_followup_at || null,
          ...opportunityAssignment(o),
          }));
        return send(res, 200, list);
      }
      // 商业漏斗快照/同期群（V2 §3）——子智能体 A 提供 src/core/collab/funnel.js
      if (p === '/api/analytics/funnel') {
        const FN = await import('../src/core/collab/funnel.js');
        const r = await FN.funnelSnapshot(user, {
          mode: url.searchParams.get('mode') || 'snapshot',
          createdFrom: url.searchParams.get('createdFrom') || undefined,
          createdTo: url.searchParams.get('createdTo') || undefined,
          observeDate: url.searchParams.get('observeDate') || undefined,
          ownerUserid: url.searchParams.get('ownerUserid') || undefined,
          currency: url.searchParams.get('currency') || undefined,
        });
        return send(res, 200, r);
      }
      // 销售分析（丢单复盘/成交统计/沉默预警/加权预测）——子智能体 2 提供 src/core/collab/salesAnalytics.js
      if (p === '/api/analytics/lost-review') {
        const SA = await import('../src/core/collab/salesAnalytics.js');
        const r = await SA.lostReview(user, {
          ownerUserid: url.searchParams.get('ownerUserid') || undefined,
          from: url.searchParams.get('from') || undefined,
          to: url.searchParams.get('to') || undefined,
        });
        return send(res, 200, r);
      }
      if (p === '/api/analytics/deal-stats') {
        const SA = await import('../src/core/collab/salesAnalytics.js');
        const r = await SA.dealStats(user, {
          from: url.searchParams.get('from') || undefined,
          to: url.searchParams.get('to') || undefined,
          ownerUserid: url.searchParams.get('ownerUserid') || undefined,
        });
        return send(res, 200, r);
      }
      if (p === '/api/analytics/silent-warning') {
        const SA = await import('../src/core/collab/salesAnalytics.js');
        const td = url.searchParams.get('thresholdDays');
        const r = await SA.silentWarning(user, {
          thresholdDays: td != null && td !== '' ? Number(td) : undefined,
          ownerUserid: url.searchParams.get('ownerUserid') || undefined,
        });
        return send(res, 200, r);
      }
      if (p === '/api/analytics/forecast') {
        const SA = await import('../src/core/collab/salesAnalytics.js');
        const r = await SA.weightedForecast(user, {
          ownerUserid: url.searchParams.get('ownerUserid') || undefined,
        });
        return send(res, 200, r);
      }
      // 商机详情（含阶段历史/金额按权限）——须在列表之后、且用 ([^/]+) 收紧
      {
        const odm = p.match(/^\/api\/opportunities\/([^/]+)$/);
        if (odm) {
          const id = decodeURIComponent(odm[1]);
          let o = null;
          try {
            o = await getOpportunityById(id);
          } catch {
            o = null;
          }
          if (!o) return send(res, 404, { error: 'not found' });
          const FN = await import('../src/core/collab/funnel.js');
          // 可见性校验（与漏斗 owner 过滤一致）：非 admin/合伙人且非本人归属 → 403
          // 商机无归属信息(hasOwnerInfo=false)时，除 admin/合伙人外一律保守拒绝，避免越权读取他人商机实体与历史
          const meta = FN.metaOf(id);
          const vis = FN.visibilityOf(user, o, meta);
          const isGlobal = ['admin', 'partner'].includes(user.roleCode);
          if (!vis.visible || (!vis.hasOwnerInfo && !isGlobal)) return send(res, 403, { ok: false, code: 'FORBIDDEN', message: '无权查看该商机' });
          let history = [];
          try { history = FN.getOpportunityHistory(id) || []; } catch { history = []; }
          const canAmount = canReadField(user, 'opportunity.amount');
          // 金额口径与漏斗统一：优先 crm_opp_meta.amount_fen，否则 Twenty micros 换算（分=micros/10000）
          const amountFen = canAmount ? FN.amountFenOf(o, meta) : null;
          const { STAGES_CN } = await import('../src/core/crm.js');
          const opportunity = {
            id: o.id,
            name: o.name,
            stage: o.stage,
            rawStage: o.rawStage || null,
            stageProjectionUncertain: o.stageProjectionUncertain === true,
            stageName: STAGES_CN[o.stage] || STAGE_CN[o.stage] || o.stage || '-',
            amountFen,
            amountYuan: amountFen == null ? null : amountFen / 100,
            amountHidden: !canAmount,
            currency: o.amount?.currencyCode || null,
            company: o.company?.name || null,
            closeDate: o.closeDate ? String(o.closeDate).slice(0, 10) : null,
            ...opportunityAssignment(o),
          };
          return send(res, 200, { ok: true, opportunity, history });
        }
      }
      if (p === '/api/crm/opportunity-contacts') {
        if (req.method === 'DELETE') {
          const contactId = url.searchParams.get('contactId') || url.searchParams.get('id');
          if (!contactId) return send(res, 400, { ok: false, code: 'MISSING_CONTACT_ID', message: '缺少要移除的联系人 ID' });
          const r = await CRM.removeOpportunityContact(user, contactId);
          return send(res, r.ok ? 200 : (r.code === 'FORBIDDEN' ? 403 : 404), r);
        }
        return send(res, 200, { ok: true, items: await CRM.listOpportunityContacts(user, url.searchParams.get('opportunityId') || undefined) });
      }
      { const oc = p.match(/^\/api\/crm\/opportunity-contacts\/([^/]+)$/); if (oc && req.method === 'DELETE') { const r = await CRM.removeOpportunityContact(user, decodeURIComponent(oc[1])); return send(res, r.ok ? 200 : 404, r); } }
      { const dc = p.match(/^\/api\/crm\/accounts\/([^/]+)\/companies\/([^/]+)$/); if (dc && req.method === 'DELETE') { if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' }); try { const r = await CRM.removeAccountCompany(user, decodeURIComponent(dc[1]), decodeURIComponent(dc[2])); return send(res, r.ok ? 200 : 404, r); } catch (e) { return send(res, e.code === 'FORBIDDEN' ? 403 : 502, { ok: false, code: e.code || 'DEPENDENCY_UNAVAILABLE', message: e.message }); } } }
      if (p === '/api/admin/crm/orphan-audit') { if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' }); try { const r = await CRM.auditOrphans(user); return send(res, 200, { ok: true, ...r }); } catch (e) { return send(res, e.code === 'FORBIDDEN' ? 403 : 502, { ok: false, code: e.code || 'DEPENDENCY_UNAVAILABLE', message: e.message }); } }
      if (p.startsWith('/api/files/')) {
        const rest = decodeURIComponent(p.slice('/api/files/'.length));
        if (rest.endsWith('/meta')) {
          const id = rest.slice(0, -5);
          const a = FILES.getAsset(id);
          if (!a) return send(res, 404, { ok: false, code: 'NOT_FOUND' });
          if (!canAccessFileAsset(user, a)) return send(res, 403, { ok: false, code: 'FILE_FORBIDDEN' });
          return send(res, 200, { ok: true, id: a.id, name: a.original_name, size: a.size, mime: a.mime, parseStatus: a.parse_status, parseError: a.parse_error, text: String(a.extracted_text || '').slice(0, 4000), linkedType: a.linked_type, linkedId: a.linked_id });
        }
        const r = FILES.readAsset(rest);
        if (!r) return send(res, 404, { ok: false, code: 'NOT_FOUND' });
        if (!canAccessFileAsset(user, r.asset)) return send(res, 403, { ok: false, code: 'FILE_FORBIDDEN' });
        const fn = encodeURIComponent(r.asset.original_name || 'file');
        res.writeHead(200, { 'Content-Type': r.asset.mime || 'application/octet-stream', 'Content-Disposition': "attachment; filename*=UTF-8''" + fn, 'Cache-Control': 'no-store' });
        return res.end(r.buffer);
      }
      if (p === '/api/crm/reminders/due') {
        return send(res, 200, { ok: true, items: REM.listDue(null, user) });
      }
      if (p === '/api/admin/reminder-rules') {
        if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' });
        return send(res, 200, {
          ok: true,
          items: OCCURRENCE.listReminderRules({
            enabledOnly: url.searchParams.get('enabled') === 'true',
          }),
        });
      }
      if (p === '/api/admin/registration-requests') { if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' }); return send(res, 200, { ok: true, items: IDENT.listRequests(url.searchParams.get('status') || 'PENDING') }); }
      if (p === '/api/admin/wecom-binds') { if (!(user && user.roleCode === 'admin')) return send(res, 403, { ok: false, code: 'FORBIDDEN' }); return send(res, 200, { ok: true, items: IDENT.listWecomBindRequests(url.searchParams.get('status') || 'PENDING') }); }
      if (p.startsWith('/api/crm/accounts/')) {
        const aid = decodeURIComponent(p.slice('/api/crm/accounts/'.length));
        const account = await CRM.getAccount(user, aid);
        if (!account) {
          return send(res, 404, { ok: false, code: 'NOT_FOUND' });
        }
        // CRM.getAccount intentionally reads the company graph to build the
        // account view, but it must not become a second opportunity
        // visibility path. Re-use the canonical list projection so ownership
        // rules and field-level amount permissions remain identical.
        const visible = await listOpportunitiesRaw({ limit: 500, user });
        const accountOpportunityIds = new Set(
          (account.opportunities || []).map((item) => String(item.id)),
        );
        const canAmount = canReadField(user, 'opportunity.amount');
        const opportunities = visible
          .filter((item) => accountOpportunityIds.has(String(item.id)))
          .map((item) => ({
            id: item.id,
            name: item.name,
            stage: item.stage,
            rawStage: item.rawStage || null,
            stageProjectionUncertain: item.stageProjectionUncertain === true,
            company: item.company?.name || null,
            companyId: item.company?.id || null,
            amountFen: canAmount && item.amount?.amountMicros != null
              ? Math.round(Number(item.amount.amountMicros) / 10000)
              : null,
            amountYuan: canAmount && item.amount?.amountMicros != null
              ? Number(item.amount.amountMicros) / 1_000_000
              : null,
            amountHidden: !canAmount,
            closeDate: item.closeDate ? String(item.closeDate).slice(0, 10) : null,
            ...opportunityAssignment(item),
          }));
        return send(res, 200, { ok: true, ...account, opportunities });
      }
      if (p === '/api/crm/accounts') {
        const items = await CRM.listAccounts(user, url.searchParams.get('q') || '');
        return send(res, 200, { ok: true, items: visibleCrmRows(items, user, url) });
      }
      if (p.startsWith('/api/crm/interactions/')) { const iid = decodeURIComponent(p.slice('/api/crm/interactions/'.length)); const it = await CRM.getInteraction(user, iid); return send(res, it ? 200 : 404, it ? { ok: true, item: it } : { ok: false, code: 'NOT_FOUND' }); }
      if (p === '/api/crm/companies') {
        const items = await CRM.searchCompanies(user, url.searchParams.get('q') || '');
        return send(res, 200, { ok: true, items: visibleCrmRows(items, user, url) });
      }
      if (p.startsWith('/api/crm/people/')) { const pid2 = decodeURIComponent(p.slice('/api/crm/people/'.length)); const pr = await CRM.getPerson(user, pid2); return send(res, pr ? 200 : 404, pr ? { ok: true, ...pr } : { ok: false, code: 'NOT_FOUND' }); }
      if (p === '/api/crm/people') return send(res, 200, { ok: true, items: await CRM.listPeople(user, url.searchParams.get('q') || '', url.searchParams.get('companyId') || url.searchParams.get('accountId') || undefined) });
      if (p === '/api/crm/interactions') return send(res, 200, { ok: true, items: await CRM.listInteractions(user, url.searchParams.get('companyId') || undefined, { offset: url.searchParams.get('offset'), limit: url.searchParams.get('limit') }) });
      if (p === '/api/people') {
        // 人员候选（仅已验证人员）供草稿补全页「可搜索人员列表」使用；不暴露 pending/未认证
        const byName = new Map();
        for (const u of listVerifiedUsers()) {
          if (!u?.name || byName.has(u.name)) continue;
          byName.set(u.name, { userid: u.userid, name: u.name, dept: u.dept || '', role: u.role || '' });
        }
        const people = [...byName.values()];
        return send(res, 200, { ok: true, people });
      }
      if (p === '/api/org') {
        return send(res, 200, { roles: organizationDirectory() });
      }
    return send(res, 404, { error: 'unknown api' });
  }
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const legacy = legacyWorkspacePath(`${p}${url.search}`);
      // 只在已有会话时把旧链接送进 v2；未登录仍交给登录壳处理，
      // 避免 v2 未登录跳回 ?returnTo=... 时形成重定向环。
      if (legacy && userFromReq(req, url)) {
        res.writeHead(302, {
          Location: legacy,
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
      // 老根页面只保留未登录时的登录壳；已有会话一律进入 v2，避免从收藏、
      // 历史消息或旧链接再次落到老工作台。
      if (userFromReq(req, url)) {
        res.writeHead(302, {
          Location: '/workspace-v2#/home',
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
    }
    if (req.method === 'GET' && (p === '/workspace-v2' || p === '/workspace-v2/') && isMobileWorkspaceRequest(req)) {
      res.writeHead(302, {
        Location: `/m/workspace-v2${url.search || ''}`,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }
    // 静态
    return await serveStatic(res, p);
  } catch (err) {
    log.error('workbench api error', err);
    send(res, 500, { error: err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  log.info(`个人工作台 API/前端已启动：http://0.0.0.0:${PORT}`);
  console.log(`Workbench listening on :${PORT}`);
  try {
    const mins = Number(process.env.REMINDER_SCAN_MINUTES || 0);
    if (mins > 0) {
      const t = setInterval(() => { try { const r = OB.enqueueDueReminders(); if (r.enqueued) log.info('[reminder-scan] enqueued=' + r.enqueued); } catch (e) { log.warn('[reminder-scan] ' + e.message); } }, mins * 60000);
      if (t.unref) t.unref();
      log.info('[reminder-scan] started every ' + mins + ' min');
    }
  } catch (e) { /* 定时扫描可选 */ }
});
