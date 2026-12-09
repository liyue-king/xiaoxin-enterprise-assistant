/**
 * 小新 · 对话路由
 *
 * 两条通道：
 *   ① 规则匹配（快、免费、100% 确定）—— 先走这条
 *   ② LLM 意图解析（慢一点、花钱、能听懂人话）—— 规则不懂时才用
 *
 * 安全边界：
 *   LLM 只把「用户的自然语言」转成结构化指令，全程不接触业务数据。
 *   真正的查询和写入由本文件执行，权限裁剪在这里生效。
 */
import crypto from 'node:crypto';
import { config } from './config.js';
import { createLogger } from './logger.js';
import { workbenchUrl, objectDeepLink } from './core/workbenchLinks.js';
import { checkBotMessageLength, messageTooLongText } from './core/agent/messagePolicy.js';
import {
  FEATURE_DISABLED_MESSAGE,
  isBotIntentAllowed,
  isCapabilityEnabled,
  isFullRelease,
} from './core/releaseProfile.js';
const log = createLogger(config.app.logLevel);
import {
  listOpportunities,
  listProjects,
  formatOpportunities,
  formatProjects,
} from './business.js';
import { resolveUser, filterOutput, canReadField, DENIED_REPLY, Unauthorized, canAccessProject, canDoAction as canDoActionSafe, isGlobalRole } from './permission.js';
import {
  findOpportunities,
  findProjects,
  markFollowed,
  updateOpportunityStage,
  updateProject,
  appendRequirement,
  STAGE_MAP,
  PROJECT_STAGE_EVENT,
} from './write.js';
import { parseIntent, INTENTS } from './intent.js';
import { execExport, matchExportIntent } from './core/export/exportIntent.js';
import {
  createProject,
  advanceStage,
  BUSINESS_TYPES,
  STAGES,
} from './workflow.js';
import { query } from './twenty.js';
import { listProjectsRaw, findProjectsRaw } from './core/repo.js';
import { advanceProject } from './core/flow.js';
import { search as kbSearch, orgOverview, roleDuty, isReady as kbReady } from './core/kb.js';
import { scanTaskAlerts, aggregateMyTasks } from './core/tasks.js';
import { submitProposal, decideReview } from './core/flow.js';
import {
  extractDaily,
  normalizeDaily,
  matchProject,
  renderDailyPreview,
  archiveReport,
  renderArchiveReceipt,
  reportsForProject,
} from './core/daily.js';
import {
  submitMaterial,
  renderSubmitReceipt,
  listPending,
  findPending,
  approve as kbApprove,
  reject as kbReject,
  renderPendingList,
} from './core/kbworkflow.js';
import {
  submitSuggestion,
  listSuggestions,
  findSuggestion,
  adoptSuggestion,
  rejectSuggestion,
  enableTempRule,
  disableTempRule,
  currentTempRule,
  freezeRule,
  detectBypassAttempt,
  renderSuggestions,
} from './core/rules.js';
import {
  upsertFinance,
  markInvoiced,
  markReceived,
  renderLedger,
  renderQueue,
  findRecord as findFinanceRecord,
} from './core/finance.js';
import { buildDashboard, renderDashboard } from './core/dashboard.js';
import { handleTurn } from './core/conv/turn.js';
import {
  createOpportunity,
  addFollowup,
  changeStage as crmChangeStage,
} from './core/crm.js';
import {
  createIntakeDraft,
  confirmIntake as confirmOpportunityIntake,
  submitIntakeForApproval as submitOpportunityIntakeForApproval,
  getIntakeView,
  updateIntakeDraft as updateOpportunityIntakeDraft,
} from './core/collab/opportunityIntake.js';
import {
  buildCollectingCardView,
  buildReadyCardView,
  buildResultCardView,
  cardStatusOf,
  displayPerson,
} from './core/collab/intakePresentation.js';
import { proposeOpportunityChange, confirmProposal } from './core/collab/opportunityProposal.js';
import { getProfile as getOppProfile } from './core/collab/opportunityProfile.js';
import { STAGES_CN as OPP_STAGES_CN, STAGE_CODE as OPP_STAGE_CODE } from './core/crm.js';
import { findOpportunitiesRaw } from './core/repo.js';
import {
  extractTodos,
  stashPending,
  takePending,
  clearPending,
  renderPreview,
  commitTodos,
  renderCommitResult,
} from './todo.js';
import { parseMeeting, canAssign as canAssignMeeting, heuristicExtract } from './core/collab/meeting.js';
import { findUserByName } from './core/authz.js';
import { bindUserid, personExists } from './core/authz.js';

/**
 * 识别认证绑定消息："我是<姓名> [邮箱]xxx@xxx" / "我是<姓名> 邮箱<xxx>"
 * 例："我是财务专员示例 angshuyuan@example.com"、"我是商务专员示例 邮箱 xinyu@example.com"
 * 只认「我是」开头，姓名取中文姓名（2-4字），邮箱为 xxx@xxx。
 * @returns {{name:string,email:string}|null}
 */
function matchVerifyMessage(text) {
  const t = String(text || '').trim();
  // 必须是"我是"开头，避免误吞正常业务语句
  let m = t.match(/^我是\s*([\u4e00-\u9fa5·]{2,8})\s*(?:邮箱[：:]?\s*)?([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?\s*$/);
  if (!m) {
    // 兼容："认证 <姓名> [邮箱]" 也允许（老板口语）
    m = t.match(/^(?:认证|绑定)\s*([\u4e00-\u9fa5·]{2,8})\s*(?:邮箱[：:]?\s*)?([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?\s*$/);
  }
  if (!m) return null;
  const name = m[1];
  const email = m[2] || '';
  // 收紧：无邮箱时，姓名必须精确命中名单人员才认作认证（避免误吞"我是说商机"等正常句）；
  // 有邮箱时也要求姓名在名单（否则回"无此人"提示，帮助纠正）。
  if (!email && !personExists(name)) return null;
  return { name, email };
}

/**
 * 处理认证绑定：把当前真实企微 userid 绑到姓名对应人员。
 * 已绑定同一人 → 幂等提示；姓名不在名单/uid 已绑定他人 → 明确拒绝。
 */
async function handleVerifyBinding(userid, { name, email }) {
  const r = bindUserid(userid, name, { email });
  if (!r.ok) {
    if (r.code === 'NO_PERSON') return `⚠️ ${r.message}\n如姓名有误，请核对后重新发送：我是<你的姓名>`;
    if (r.code === 'EMAIL_REQUIRED') return `⚠️ ${r.message}`;
    if (r.code === 'EMAIL_MISMATCH' || r.code === 'EMAIL_NOT_REGISTERED') return `⚠️ ${r.message}\n请确认姓名与企业邮箱属于同一人。`;
    if (r.code === 'PERSIST_FAILED') return `⚠️ ${r.message}\n本次未完成认证，请稍后重试或联系管理员。`;
    return `⚠️ ${r.message}`;
  }
  return `✅ 认证成功：你已绑定为「${name}」。\n现在可以直接问：我的任务 / 工作台 / 商机 / 项目进度 等。`;
}

async function completeAgentTask(taskId) {
  if (!taskId) return;
  const { getAgentTask, updateAgentTask } = await import('./core/agent/store.js');
  const task = getAgentTask(taskId);
  if (!task || ['succeeded', 'cancelled', 'failed'].includes(String(task.status))) return;
  updateAgentTask({
    ...task,
    status: 'succeeded',
    revision: Number(task.revision || 1) + 1,
  });
}

async function scheduleConfirmedFollowupReminder({ user, confirmation }) {
  if (!confirmation || !['CAP-037', 'CAP-041'].includes(String(confirmation.capability_id || ''))) {
    return null;
  }
  let payload = {};
  try {
    payload = JSON.parse(confirmation.payload_json || '{}');
  } catch {
    return null;
  }
  const opportunityId = String(payload.opportunityId || '').trim();
  if (!opportunityId) return null;
  const { executeCapability } = await import('./core/capabilities/index.js');
  const detail = await executeCapability('CAP-030', user, { id: opportunityId });
  const opportunity = detail.ok ? detail.result?.opportunity : null;
  const rawDue = opportunity?.nextFollowupAt || opportunity?.next_followup_at;
  if (!rawDue) return null;
  let remindAt = String(rawDue);
  if (/^\d{4}-\d{2}-\d{2}$/.test(remindAt)) remindAt += 'T09:00:00+08:00';
  if (Date.parse(remindAt) <= Date.now()) return null;
  const { createOpportunityFollowupReminder } = await import('./core/reminders/userReminders.js');
  return createOpportunityFollowupReminder({
    ownerUserId: user.userid,
    actorUserId: user.userid,
    scopeKey: 'profile:' + user.userid,
    record: {
      id: opportunityId,
      name: opportunity?.name || opportunityId,
      nextFollowupAt: remindAt,
      updatedAt: opportunity?.updatedAt || opportunity?.updated_at,
    },
    idempotencyKey: `opportunity-followup:${opportunityId}:${remindAt}`,
  });
}

async function runReplayableAgentTurn({
  requestKey,
  scopeKey,
  actorUserId,
  text,
  inputSalt = '',
}, work) {
  const {
    claimTurn,
    finishTurn,
  } = await import('./core/agent/store.js');
  const inputHash = crypto
    .createHash('sha256')
    .update(`${String(text || '')}\n${String(inputSalt || '')}`)
    .digest('hex')
    .slice(0, 24);
  const traceId = crypto.randomUUID();
  const claim = claimTurn({
    requestKey,
    scopeKey,
    actorUserId,
    inputHash,
    traceId,
    codeHash: String(process.env.BUILD_CODE_HASH || 'dev'),
  });
  if (claim.kind === 'replay') {
    return claim.response || { title: '已处理', summary: '', status: 'ok' };
  }
  if (claim.kind === 'conflict') {
    return {
      title: '⚠️ 请求标识冲突',
      summary: '同一请求标识的身份、会话或正文不一致。',
      status: 'conflict',
    };
  }
  if (claim.kind === 'processing') {
    return {
      title: '处理中',
      summary: '该确认请求正在执行，请勿重复提交。',
      status: 'processing',
    };
  }
  try {
    const response = await work();
    const status = response?.status === 'awaiting_confirmation'
      ? 'AWAITING_INPUT'
      : response?.status === 'awaiting_input'
        ? 'AWAITING_INPUT'
        : response?.status === 'retryable_error'
          ? 'RETRYABLE_ERROR'
          : 'COMPLETED';
    finishTurn(requestKey, response, status);
    return response;
  } catch (error) {
    finishTurn(requestKey, {
      title: '确认请求未完成',
      summary: error.message || '请稍后重试',
      status: 'retryable_error',
    }, 'RETRYABLE_ERROR');
    throw error;
  }
}

function agentClarificationResponse({ title, summary, status = 'awaiting_confirmation', audience = { type: 'private' } }) {
  return makeResponse({
    kind: 'clarification',
    status,
    audience,
    title,
    summary,
  });
}

function agentResponseKind(response, status) {
  if (status === 'awaiting_confirmation') return 'confirmation';
  if (status === 'awaiting_input') return 'clarification';
  if (response?.kind) return String(response.kind);
  if (['failed', 'retryable_error', 'conflict', 'denied'].includes(status)) return 'error';
  if (status === 'awaiting_approval') return 'approval';
  return 'result';
}

export async function buildAgentBotResponse(out, {
  actorUserId = null,
  scopeKey = null,
  chatid = null,
  audience = { type: 'private' },
} = {}) {
  const response = out?.response && typeof out.response === 'object'
    ? out.response
    : { title: '没有可返回的结果', summary: '' };
  const status = String(response.status || out?.meta?.status || 'unknown');
  let actions = Array.isArray(response.actions) ? [...response.actions] : [];
  let links = Array.isArray(response.links) ? [...response.links] : [];

  if (status === 'awaiting_confirmation' && actorUserId && scopeKey) {
    const { listPendingConfirmations } = await import('./core/agent/confirmations.js');
    const pending = listPendingConfirmations(scopeKey, actorUserId);
    if (pending.length > 1) {
      return agentClarificationResponse({
        title: '待确认操作不唯一',
        summary: '当前有多个待确认操作，请先明确要办理哪一项。本次未执行任何操作。',
        status: 'awaiting_confirmation',
        audience,
      });
    }
    if (pending.length === 1) {
      const confirmation = pending[0];
      const token = await actionToken(ACTIONS.AGENT_CONFIRM, {
        ownerUserid: actorUserId,
        chatid,
        requestId: scopeKey,
        draftId: confirmation.id,
        objectType: 'agent_confirmation',
        objectId: confirmation.id,
      });
      actions = [
        ...actions.filter((action) => action?.type !== ACTIONS.AGENT_CONFIRM),
        {
          type: ACTIONS.AGENT_CONFIRM,
          label: ACTION_LABELS[ACTIONS.AGENT_CONFIRM],
          token,
          draftId: confirmation.id,
          objectType: 'agent_confirmation',
          objectId: confirmation.id,
        },
      ];
      const { botNavigationLink } = await import('./core/workbenchLinks.js');
      const pendingLink = botNavigationLink(actorUserId, 'pending', {
        chattype: audience.type === 'private' ? 'single' : 'group',
      });
      if (pendingLink?.url && !links.some((link) => link?.url === pendingLink.url)) {
        links = [{ title: '去确认中心处理', url: pendingLink.url }, ...links];
      }
    }
  }

  return makeResponse({
    ...response,
    kind: agentResponseKind(response, status),
    status,
    audience: response.audience || audience,
    actions,
    links,
    requestId: response.requestId ?? out?.meta?.requestKey ?? null,
  });
}

function cleanText(value) {
  return String(value == null ? '' : value).trim();
}

function plainMarkdownCell(value) {
  return cleanText(value)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_]/g, '')
    .replace(/\s*[（(]\s*ID\s*[:：]?\s*[0-9a-z_-]{8,}\s*[）)]\s*$/i, '')
    .trim();
}

function objectTargetFromText(value) {
  const text = cleanText(value);
  const id = text.match(/\bID\s*[:：]?\s*([0-9a-z_-]{8,})/i)?.[1] || '';
  const name = text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*]/g, '')
    .replace(/\s*[（(]\s*ID\s*[:：]?\s*[0-9a-z_-]{8,}\s*[）)]\s*$/i, '')
    .trim();
  return name || id ? { id, name } : null;
}

function objectTargetFromMessage(content, ordinal) {
  const lines = String(content || '').split(/\r?\n/);
  const numberedLine = lines.find((line) => new RegExp(`^\\s*${ordinal}\\.\\s+`).test(line));
  if (numberedLine) {
    return objectTargetFromText(
      numberedLine.replace(new RegExp(`^\\s*${ordinal}\\.\\s+`), '').split(/\s+\/\s+/)[0],
    );
  }

  const bulletTargets = lines
    .filter((line) => (
      /^\s*[-*]\s+/.test(line)
      && /(?:ID\s*[:：]?\s*[0-9a-z_-]{8,}|https?:\/\/)/i.test(line)
    ));
  const bulletLine = bulletTargets[Number(ordinal) - 1];
  if (bulletLine) {
    return objectTargetFromText(
      bulletLine.replace(/^\s*[-*]\s+/, '').split(/\s+\/\s+/)[0],
    );
  }

  const headerIndex = lines.findIndex((line, index) => (
    line.includes('|')
    && /商机|名称/.test(line)
    && /^\s*\|?\s*:?-{3,}/.test(lines[index + 1] || '')
  ));
  if (headerIndex < 0) return null;

  const cellsOf = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cleanText);
  const headers = cellsOf(lines[headerIndex]).map(plainMarkdownCell);
  const nameIndex = headers.findIndex((cell) => /商机|名称/.test(cell));
  if (nameIndex < 0) return null;
  const rows = lines.slice(headerIndex + 2)
    .filter((line) => line.includes('|'))
    .map(cellsOf)
    .filter((cells) => cells.length > nameIndex && !cells.every((cell) => /^:?-{3,}:?$/.test(cell)));
  return objectTargetFromText(rows[ordinal - 1]?.[nameIndex]);
}

import { getDb as getConvDb } from './core/conv/db.js';
import { extractDate } from './core/conv/turn.js';
// 统一输出协议（§4）：写意图返回结构化 BotResponse；旧字符串经 legacyTextAdapter 兼容
import { makeResponse, isBotResponse } from './core/botOutput/responseContract.js';
import { legacyTextAdapter } from './core/botOutput/renderer.js';
import { ACTIONS, ACTION_LABELS, makeAction, actionToken } from './core/botOutput/actionRegistry.js';

// 越权/绕过规则告警：写日志 + 记录审计（管理员可查）。escalate 钩子可接推送。
const BYPASS_LOG = [];
function logBypassAttempt(user, text) {
  const rec = { at: new Date().toISOString(), userid: user.userid, name: user.name, text: String(text).slice(0, 200) };
  BYPASS_LOG.push(rec);
  if (BYPASS_LOG.length > 200) BYPASS_LOG.shift();
  log.warn(`[越权告警] ${user.name} 试图绕过规则：${rec.text}`);
}
export function recentBypassAlerts() {
  return BYPASS_LOG.slice();
}

// Excel 导入依赖 xlsx（B 阶段功能，可按需安装）。
// 采用惰性加载：未安装 xlsx 时机器人主流程仍可启动，仅 Excel 功能不可用。
async function loadExcel() {
  return import('./excel.js');
}

// 日报待确认缓存：userid -> { report, project, at }
const DAILY_PENDING = new Map();
const DAILY_TTL = 15 * 60 * 1000;
function stashDailyPending(userid, payload) {
  DAILY_PENDING.set(userid, { ...payload, at: Date.now() });
}
function takeDailyPending(userid) {
  const p = DAILY_PENDING.get(userid);
  if (!p) return null;
  if (Date.now() - p.at > DAILY_TTL) {
    DAILY_PENDING.delete(userid);
    return null;
  }
  return p;
}
function clearDailyPending(userid) {
  DAILY_PENDING.delete(userid);
}

// 商机接入待确认草稿缓存：userid -> { draftId, revision, requestId, at }
// 用于 Bot「新增商机」→ 回执草稿 → 用户回「确认」→ confirmIntake 的统一链路。
const INTAKE_PENDING = new Map();
const INTAKE_TTL = 30 * 60 * 1000;
function stashIntakePending(userid, payload) {
  INTAKE_PENDING.set(userid, { ...payload, at: Date.now() });
}
function takeIntakePending(userid) {
  const p = INTAKE_PENDING.get(userid);
  if (!p) return null;
  if (Date.now() - p.at > INTAKE_TTL) { INTAKE_PENDING.delete(userid); return null; }
  return p;
}
function peekIntakePending(userid) {
  const p = INTAKE_PENDING.get(userid);
  if (!p) return null;
  if (Date.now() - p.at > INTAKE_TTL) { INTAKE_PENDING.delete(userid); return null; }
  return p;
}
function clearIntakePending(userid) {
  INTAKE_PENDING.delete(userid);
}
export function __resetIntakePendingForTest() {
  INTAKE_PENDING.clear();
}

// 商机字段更新提案待确认缓存：userid -> { draftId, revision, opportunity, stage, at }
// 「改商机字段/下一步/跟进日期/阶段」→ 生成提案草稿 → 回显差异 → 用户「确认」→ confirmProposal。
// 关键：任何 AI 通路（含用户首条就说「确认执行」）都先回显提案，第二次明确确认才执行（§五）。
const OPP_PROPOSAL_PENDING = new Map();
const OPP_PROPOSAL_TTL = 30 * 60 * 1000;
function stashOppProposal(userid, payload) {
  OPP_PROPOSAL_PENDING.set(userid, { ...payload, at: Date.now() });
}
function takeOppProposal(userid) {
  return takeOppProposalLike(userid, true);
}
function peekOppProposal(userid) {
  return takeOppProposalLike(userid, false);
}
function takeOppProposalLike(userid, consume) {
  const p = OPP_PROPOSAL_PENDING.get(userid);
  if (!p) return null;
  if (Date.now() - p.at > OPP_PROPOSAL_TTL) { OPP_PROPOSAL_PENDING.delete(userid); return null; }
  if (consume) OPP_PROPOSAL_PENDING.delete(userid);
  return p;
}
function clearOppProposal(userid) {
  OPP_PROPOSAL_PENDING.delete(userid);
}
export function __resetOppProposalPendingForTest() {
  OPP_PROPOSAL_PENDING.clear();
}

const STALL_THRESHOLD_DAYS = 2;

// ============================================================
// 群场景安全加固（最小改动）
// ============================================================
// ① 群上下文缺失：群聊且 chatid 为空 → 禁止创建类写动作（立项/商机/早会派单建单）。
//    返回 true 表示「命中拒绝」，调用方应直接回复 message 且不执行写入。
const GROUP_WRITE_INTENTS = new Set([INTENTS.CREATE_PROJECT, INTENTS.OPP_CREATE, INTENTS.MEETING_MINUTES]);
function guardGroupContext(cmd, chattype, chatid) {
  if (chattype === 'group' && !chatid && GROUP_WRITE_INTENTS.has(cmd?.intent)) {
    return '无法确认群上下文（缺少群 ID），为避免误建/串群，已拒绝本次操作。请重试或私聊小新。';
  }
  return null;
}

// ② msgid 去重（幂等）：同一 (chatid||userid + msgid) 只处理一次写动作，防同 msgid 二次进入建项目/商机。
//    关键：去重状态必须**持久化**到 conv.db，否则进程重启后内存 Set 清空 → 重复消息会再次建单（B10）。
//    用独立小表 seen_msgids（首次访问惰性建表），命中→true；未命中→写入并 false。
//    内存 Set 仅作热缓存，不再作为唯一真相；重启后仍能靠持久层判重。
const SEEN_MSGIDS = new Set();
let seenMsgidsTableReady = false;
function ensureSeenMsgidsTable(db) {
  if (seenMsgidsTableReady) return db;
  db.exec(`CREATE TABLE IF NOT EXISTS seen_msgids (
    key TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );`);
  seenMsgidsTableReady = true;
  return db;
}
export function isDuplicateMsg(key) {
  if (!key) return false;
  // ① 先查持久层（重启后仍命中）
  try {
    const db = ensureSeenMsgidsTable(getConvDb());
    const hit = db.prepare('SELECT 1 AS x FROM seen_msgids WHERE key=?').get(key);
    if (hit) {
      SEEN_MSGIDS.add(key);
      return true;
    }
    // 未命中：写入持久层（INSERT OR IGNORE 防并发双写），并同步热缓存
    db.prepare('INSERT OR IGNORE INTO seen_msgids (key,created_at) VALUES (?,?)').run(key, new Date().toISOString());
    SEEN_MSGIDS.add(key);
    // 热缓存防膨胀：仅清缓存，不影响持久层判定
    if (SEEN_MSGIDS.size > 2000) SEEN_MSGIDS.clear();
    return false;
  } catch {
    // 持久层不可用时退回内存 Set（尽力而为，不阻塞主流程）
    if (SEEN_MSGIDS.has(key)) return true;
    if (SEEN_MSGIDS.size > 2000) SEEN_MSGIDS.clear();
    SEEN_MSGIDS.add(key);
    return false;
  }
}
/** 测试用：清空内存热缓存（模拟进程重启；持久层数据保留以验证跨重启去重）。 */
export function __resetSeenMsgidsCacheForTest() {
  SEEN_MSGIDS.clear();
}

// ④ 跨人确认绑定（群场景）：待确认草稿必须由发起人本人确认。
//    键为群上下文（chatid 优先，其次 userid），值为 { initiatorUserid, kind, at }。
const GROUP_CONFIRM_PENDING = new Map();
const GROUP_CONFIRM_TTL = 30 * 60 * 1000;
const CONFIRM_WORD = /^(确认|确认建任务|就这样建|都建上|确认日报|确认导入)$/;
function stashGroupConfirm(key, payload) {
  if (!key) return;
  GROUP_CONFIRM_PENDING.set(key, { ...payload, at: Date.now() });
}
function getGroupConfirm(key) {
  const p = GROUP_CONFIRM_PENDING.get(key);
  if (!p) return null;
  if (Date.now() - p.at > GROUP_CONFIRM_TTL) {
    GROUP_CONFIRM_PENDING.delete(key);
    return null;
  }
  return p;
}
function clearGroupConfirm(key) {
  GROUP_CONFIRM_PENDING.delete(key);
}
/** 测试注入：模拟「某群已有待确认，由 initiator 发起」。 */
export function __setGroupConfirmPendingForTest(key, initiatorUserid, kind = 'meeting') {
  stashGroupConfirm(key, { initiatorUserid, kind });
}


//    敏感详情提示到工作台/私聊查看（复用 filterOutput 对个人权限的兜底）。
const SENSITIVE_DETAIL = /金额|价款|成本|毛利|利润|报价|回款|[\d,，.]+\s*(?:万|万元|元|块|k|K)(?![0-9])/;
function filterGroupReply(user, reply, chattype) {
  if (chattype !== 'group') return filterOutput(user, reply);
  // 管理员/全权限本人：仍按矩阵正常放行（与个人一致）
  if (user.level >= 100) return filterOutput(user, reply);
  const personal = filterOutput(user, reply);
  // filterOutput 已拦截 → 同样按群场景弱化为提示
  if (personal === DENIED_REPLY) {
    return '该结果含敏感信息，群内不便展示。请到工作台或私聊查看（详见工作台记录）。';
  }
  if (SENSITIVE_DETAIL.test(personal) && !canReadField(user, 'project.quotation') && !canReadField(user, 'opportunity.amount')) {
    return '办理结果已生成（敏感金额/成本详情略）。请到工作台或私聊查看完整明细。';
  }
  return personal;
}


export const HELP_TEXT = `**小新能做的事：**

**查**
- \`工作台\` — 我的首页：在办项目/待办/逾期/待决策/重点项目
- \`商机\` — 最近的商机
- \`新增商机 客户：… 行业：… 来源：… 联系人：… 金额：…万 落地：2026-12-01\` — 业务/合伙人录入
- \`跟进 <客户> 内容：…\` / \`商机详情 <客户>\` — 记录跟进 / 看商机卡
- \`停滞\` — 超过 ${STALL_THRESHOLD_DAYS} 天没跟进的商机
- \`项目\` — 项目列表
- \`我的任务\` — 待办任务

**立项 / 流转（老总重点）**
- \`立项 客户 工业视觉 冲压车间 需求描述 来源 2026-12-15\` — 六项齐全才能建
- \`XX 进入方案编制\` — 推进阶段并自动派单
- \`提交方案 XX 技术：<摘要> 商务：<摘要>\` — 方案师提交审核（双交付件）
- \`审核通过 XX\` / \`退回 XX 原因：<具体原因>\` — 商务审核
- \`我的逾期\` — 我的到期/逾期任务

**知识库 / 组织**
- \`组织架构\` / \`方案工程师示例负责什么\` — 岗位职责与权限
- \`知识库 AGV选型\` — 检索历史案例与技术资料

**日报 / 进度**
- \`日报 <今天做了什么、遇到问题、明天计划>\` — 提取后回复「确认日报」归档
- \`项目进度 XX\` — 汇总项目阶段与最近日报进展

**知识库提报（审核）**
- \`提报资料 【分类】-文档名-版本-日期-提交人 链接：<微盘> 说明：<简述>\` — 进入暂存区
- \`待审资料\` / \`审核资料通过 <文件>\` / \`审核资料驳回 <文件> 原因：<意见>\` — 管理员审核

**规则迭代**
- \`规则建议 <优化的规则与理由>\` — 提交建议给管理员
- 管理员：\`规则建议列表\` / \`采纳建议 <编号>\` / \`驳回建议 <编号> 原因：<意见>\`
- 管理员：\`临时规则 开启 <内容>\`（仅本会话）/ \`临时规则 关闭\` / \`固化规则 <内容>\`（全局生效）

**财务协作（仅财务/管理员）**
- \`登记合同 <项目> 客户：… 合同号：… 金额：… 税号：… 账期：…\`
- \`登记开票 <项目> 票号：…\` / \`确认收款 <项目>\`
- \`财务台账 <项目>\` / \`待开票\` / \`待收款\` / \`合同核对\` / \`资料缺项\`

**聊天转待办（老板要的）**
- 直接把聊天记录**合并转发**或**粘贴**给小新
- 或说 \`整理待办：<内容>\`
- 回复 \`确认建任务\` 才真正入库

**Excel 导入**
- 直接把 Excel 文件发给小新
- 小新识别列名、校验、预览
- 回复 \`确认导入\` 才写入

**写**
- \`已跟进 客户名\` — 标记今天已跟进（停滞计数清零）
- \`<客户名> 改到 方案阶段\` — 更新商机阶段
- \`记一下 <项目名> <内容>\` — 往项目需求追加记录

**也可以直接说人话：**
- 老张手上那几个案子怎么样了
- 德力那边我问过了
- 白云汽配推进到报价了

- \`提醒我\` / \`ping\` / \`帮助\``;

export const CRM_HELP_TEXT = `**小新现在能做的事：**

- \`查客户\` / \`客户档案\` — 查询客户、联系人与最近互动
- \`查商机\` / \`这个客户有哪些商机\` — 查询商机及跟进状态
- \`新增商机 …\` — 收集客户、需求、金额和预计成交日，确认后建档
- \`跟进 <客户> 内容：…\` — 记录拜访和下一步动作
- \`商业漏斗\` / \`丢单复盘\` / \`销售分析\` — 查看销售进展
- \`组织架构\` — 查询内部联系人与岗位职责

客户、商机的新增和修改会先给出确认摘要，只有回复「确认」后才正式执行。`;

function disambiguate(list) {
  return (
    `找到 ${list.length} 个，请说得更具体（可直接说编号）：\n\n` +
    list
      .map(
        (o, i) =>
          `${i + 1}. ${o.name || '（未命名）'}\n   ${o.projectNumber || o.company?.name || '-'}`,
      )
      .join('\n')
  );
}

// ============================================================
// 查询类卡片：中文字段 / 金额格式化 / 日期格式化 / 深链（不露内部字段/ID）
// ============================================================
const CN_STAGE = {
  LEAD: '线索', CONTACTED: '初步对接', QUALIFIED: '需求确认', PROPOSAL: '方案阶段',
  NEGOTIATION: '商务谈判', SIGNED: '合同签订', CLOSED: '项目关闭', LOST: '丢失',
  DRAFT: '草稿', COLLECTING: '信息收集', REVIEW: '商务审核', REVISION: '方案修改',
  QUOTING: '商务跟进', DELIVERING: '交付', ACCEPTANCE: '验收', DONE: '已完成',
  DESIGNING: '方案设计', COMMERCIAL: '商务阶段', FIELD_TEST: '现场测试',
  SHELVED: '项目搁置', REQ_COLLECTING: '收集需求', BIDDING: '项目招标',
};
function cnStage(stage) {
  return CN_STAGE[stage] || '待确认';
}
/** 金额（分）→ 中文可读；不可见/未知 →「按权限隐藏」或「未填」。 */
function fmtFen(fen, { hidden = false } = {}) {
  if (hidden) return '按岗位权限隐藏';
  if (fen == null) return '未填';
  const n = Number(fen);
  if (!Number.isFinite(n)) return '未填';
  if (n <= 0) return '未填';
  const yuan = n / 100;
  if (yuan >= 100_000_000) return (yuan / 100_000_000).toFixed(2).replace(/\.?0+$/, '') + ' 亿元';
  if (yuan >= 10_000) return (yuan / 10_000).toFixed(1).replace(/\.0$/, '') + ' 万';
  return yuan.toFixed(0) + ' 元';
}
/** micros（元 × 1_000_000）→ 分 */
function microsToFen(micros) {
  if (micros == null) return null;
  const n = Number(micros);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n / 10_000);
}
/** ISO/日期串 → YYYY-MM-DD（无效回空串，不编造）。 */
function fmtDate(d) {
  if (!d) return '';
  const t = new Date(d);
  if (Number.isNaN(t.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
}
/** 对象深链 → 中文「查看」动作 token（open 对应对象）；无法生成 → null。 */
function openActionFor(objectType, objectId, label) {
  const link = objectDeepLink({ objectType, id: objectId });
  if (!link || !link.path) return null;
  const type = objectType === 'opportunity' ? 'open_opportunity'
    : objectType === 'project' ? 'open_project'
      : 'open_task';
  return { type, label: label || '查看', token: actionToken(type, { objectType, objectId }) };
}

// ============================================================
// 执行层：接收结构化指令，真正干活
// ============================================================

async function execListOpportunities(user) {
  const list = await listOpportunities({ limit: 100 });
  return formatOpportunities(list, user);
}

async function execListProjects(user, keyword) {
  // 先取全部，再按项目范围过滤（管理员全局；普通岗位仅本项目）
  let list = await listProjectsRaw({ limit: 200 });
  list = list.filter((p) => canAccessProject(user, p, { stageRoles: true }));
  if (keyword) {
    const k = String(keyword).toLowerCase().trim();
    const filtered = list.filter(
      (p) =>
        (p.name || '').toLowerCase().includes(k) ||
        (p.company?.name || '').toLowerCase().includes(k) ||
        (p.projectNumber || '').toLowerCase().includes(k),
    );
    if (filtered.length) list = filtered;
    else return `没找到匹配「${keyword}」的项目（或无权限查看）。`;
  }
  if (!list.length) return '暂无你有权查看的项目。';
  return formatProjects(list);
}

/**
 * 停滞 / 漏斗摘要（C14）→ 结构化 list 卡片
 * 阶段数量 + 金额（按权限裁剪，canReadField）+ 停滞商机前三
 * actions：查看漏斗 / 查看商机（open 对应）
 */
async function execListStalled(user) {
  const amountVisible = canReadField(user, 'opportunity.amount');
  // 漏斗快照（金额已按权限置 null，带币种口径 CNY）
  let snap = null;
  try {
    const { funnelSnapshot } = await import('./core/collab/funnel.js');
    snap = await funnelSnapshot(user, {});
  } catch { snap = null; }

  // 停滞商机：从同一 repo 商机源计算（去重、权限安全），按可见性 + 超期天数取前三
  let stalled = [];
  try {
    const all = await listOpportunitiesRaw({ limit: 500 });
    const openStageSet = new Set(['LEAD', 'CONTACTED', 'QUALIFIED', 'PROPOSAL', 'NEGOTIATION']);
    stalled = all
      .filter((o) => openStageSet.has(o.stage))
      .map((o) => {
        const ts = o.updatedAt ? new Date(o.updatedAt).getTime() : null;
        const stalledDays = ts != null && Number.isFinite(ts) ? Math.max(0, Math.floor((Date.now() - ts) / 86_400_000)) : null;
        return { ...o, stalledDays };
      })
      .filter((o) => o.stalledDays != null && o.stalledDays >= STALL_THRESHOLD_DAYS)
      .sort((a, b) => b.stalledDays - a.stalledDays)
      .slice(0, 20);
  } catch { stalled = []; }

  const openStages = (snap && Array.isArray(snap.stages)) ? snap.stages.filter((s) => s.count > 0) : [];
  const totalCount = snap?.totals?.count ?? openStages.reduce((a, s) => a + (s.count || 0), 0);

  // 汇总数据都没有 → 无数据（不编造条数金额）
  if (!openStages.length && !stalled.length) {
    return makeResponse({
      kind: 'list', status: 'ok', audience: { type: 'private' },
      title: '漏斗 / 停滞商机',
      summary: '无数据：暂无可统计的在谈商机，也没有超期未跟进的商机。',
      fields: [], actions: [],
      detailRoute: { page: 'opportunities' },
    });
  }

  // 摘要：阶段总数 + 金额口径
  const stagePart = snap
    ? `在谈阶段共 ${openStages.length} 个，在谈商机 ${totalCount} 条`
    : `在谈商机 ${totalCount} 条`;
  const amtPart = amountVisible && snap?.totals?.amountFen != null
    ? `｜在谈总额 ${fmtFen(snap.totals.amountFen)}`
    : '｜金额按岗位权限隐藏';
  const summary = `${stagePart}${amtPart}；停滞（≥${STALL_THRESHOLD_DAYS}天未跟进）${stalled.length} 条。`;

  // fields：优先展示停滞前三；无停滞则展示阶段数量前三
  const fields = [];
  if (stalled.length) {
    for (const o of stalled.slice(0, 3)) {
      const stageName = CN_STAGE[o.stage] || cnStage(o.stage);
      const amt = amountVisible ? fmtFen(microsToFen(o.amount?.amountMicros)) : '按岗位权限隐藏';
      fields.push({ label: o.name || '（未命名商机）', after: `${stageName}｜${amt}｜已 ${o.stalledDays} 天未跟进` });
    }
  } else {
    for (const s of openStages.slice(0, 3)) {
      const amt = (amountVisible && s.amountFen != null) ? fmtFen(s.amountFen) : '按岗位权限隐藏';
      fields.push({ label: s.stageName || cnStage(s.stage), after: `${s.count} 条｜${amt}` });
    }
  }

  // actions：查看漏斗（opportunities 视图）+ 查看商机（首个停滞商机 open_opportunity）
  const actions = [];
  if (stalled[0]) {
    const openFirst = openActionFor('opportunity', stalled[0].id, '查看商机');
    if (openFirst) actions.push(openFirst);
  }
  actions.push({ type: 'open_opportunity', label: '查看漏斗', token: actionToken('open_opportunity', { objectType: 'opportunity', objectId: '__funnel__' }) });

  return makeResponse({
    kind: 'list', status: 'ok', audience: { type: 'private' },
    title: '漏斗 / 停滞商机',
    summary,
    fields,
    actions,
    objectRef: stalled[0] ? { type: 'opportunity', id: stalled[0].id } : null,
    detailRoute: { page: 'opportunities' },
  });
}

async function execMarkFollowed(user, keyword) {
  if (!keyword) return '请告诉我是哪个客户，例如：`已跟进 德力`';
  const list = await findOpportunities(keyword);
  if (!list.length) return `没找到匹配「${keyword}」的商机。`;
  if (list.length > 1) return disambiguate(list);

  const t = list[0];
  await markFollowed(user, t.id);
  return (
    `✅ 已记录跟进\n\n` +
    `**${t.name || '（未命名）'}**\n${t.company?.name ?? '-'}\n\n` +
    `停滞计数已清零，明天不会再提醒这条。`
  );
}

async function execChangeStage(user, keyword, stageText) {
  if (!keyword || !stageText) return '格式：`<客户名> 改到 <阶段>`';

  // ① 项目阶段：只能通过流转事件处理，禁止直接改 stage（清单第 4 项）
  //    前置条件（如提交审核需方案交付物、退回需原因）由 core 按真实数据校验，不在此放水。
  for (const [cn, event] of Object.entries(PROJECT_STAGE_EVENT)) {
    if (stageText.includes(cn)) {
      if (!isFullRelease()) return FEATURE_DISABLED_MESSAGE;
      const list = await findProjects(keyword);
      if (!list.length) return `没找到匹配「${keyword}」的项目。`;
      if (list.length > 1) return disambiguate(list);
      const p = list[0];
      const r = await advanceProject(user, p.projectNumber || p.id, event, {});
      return r.message;
    }
  }

  // ② 商机阶段：走销售事实（Twenty 商机）
  let stage = null;
  for (const [cn, code] of Object.entries(STAGE_MAP)) {
    if (stageText.includes(cn)) { stage = code; break; }
  }
  if (!stage) {
    return `不认识这个阶段：「${stageText}」\n（项目阶段请用「XX 进入方案编制/商务审核」等流转说法）`;
  }

  const list = await findOpportunities(keyword);
  if (!list.length) return `没找到匹配「${keyword}」的商机。`;
  if (list.length > 1) return disambiguate(list);
  const o = list[0];
  await updateOpportunityStage(user, o.id, stage);
  return `✅ 商机阶段已更新\n\n**${o.name || '（未命名）'}**\n→ ${stageText}`;
}

async function execAddNote(user, keyword, note) {
  if (!keyword || !note) return '格式：`记一下 <项目名> <内容>`';
  const list = await findProjects(keyword);
  if (!list.length) return `没找到匹配「${keyword}」的项目。`;
  if (list.length > 1) return disambiguate(list);
  const p = list[0];
  await appendRequirement(user, p.id, note);
  return `✅ 已追加到项目需求\n\n**${p.name}**\n> ${note}`;
}

/** 岗位职责 / 组织架构 / 制度规则（优先检索知识库《组织架构与岗位说明书》） */
async function execOrgInfo(user, keyword) {
  if (!kbReady()) return '⚠️ 知识库暂未加载。';
  // 有具体岗位/主题 → 先岗位职责，再通用检索
  if (keyword) {
    const duty = roleDuty(keyword);
    if (duty) return `📘 ${duty}`;
    const hits = kbSearch(keyword, user, { category: 'org', limit: 2 });
    if (hits.length) return renderKbHits(hits);
  }
  // 无关键词或泛指 → 组织架构总览
  const overview = orgOverview();
  if (overview) return `📘 ${overview}`;
  const hits = kbSearch(keyword || '组织架构 岗位 权限', user, { category: 'org', limit: 2 });
  return hits.length ? renderKbHits(hits) : '没找到相关组织架构或制度信息。';
}

/** 知识库检索（历史案例/技术资料/公司制度） */
async function execKbSearch(user, keyword) {
  if (!kbReady()) return '⚠️ 知识库暂未加载。';
  if (!keyword) return '请告诉我查什么，例如：`知识库 AGV选型`';
  const hits = kbSearch(keyword, user, { limit: 3 });
  if (!hits.length) return `知识库里没找到和「${keyword}」相关的资料（或超出你的岗位权限）。`;
  return renderKbHits(hits);
}

function renderKbHits(hits) {
  const catName = { org: '公司基础资料', cases: '历史项目案例库', tech: '技术&行业资料' };
  const parts = hits.map((h, i) => {
    const body = String(h.text || '').slice(0, 400);
    return `${i + 1}. **${h.title}**（${catName[h.category] || h.category}）\n${body}`;
  });
  return '📚 知识库检索结果：\n\n' + parts.join('\n\n') + '\n\n_来源：示例智能知识库_';
}

/** 我的到期/逾期任务 */
async function execListOverdue(user) {
  const { overdue, dueToday, dueTomorrow } = await scanTaskAlerts();
  const mine = (arr) => arr.filter((t) => t.assigneeName === user.name);
  const od = mine(overdue), td = mine(dueToday), tm = mine(dueTomorrow);
  if (!od.length && !td.length && !tm.length) return '✅ 你没有逾期的任务，也没有今明两天到期的任务。';
  const fmt = (arr, tag) => (arr.length ? `**${tag}（${arr.length}）**\n` + arr.map((t) => `· ${t.title}${t.project ? `（${t.project.projectNumber}）` : ''}`).join('\n') : null);
  return [fmt(od, '⚠️ 已逾期'), fmt(td, '⏰ 今天到期'), fmt(tm, '📅 明天到期')].filter(Boolean).join('\n\n');
}

/**
 * 我的任务（C05）→ 结构化 list 卡片
 * ★ F06：与网页/助手 todayOf 同一聚合口径（aggregateMyTasks：task_work + twenty 双源去重、
 *   Asia/Shanghai 时区、上游失败 ok:false 不冒充 0）。
 * fields = 前三项最高优先级任务（标题/项目/截止/状态），actions = open_task（每项）+ 查看全部(我的任务)
 */
async function execListTasks(user) {
  let agg;
  try {
    agg = await aggregateMyTasks(user);
  } catch (e) {
    return makeResponse({
      kind: 'error', status: 'failed', audience: { type: 'private' },
      title: '我的任务暂不可用',
      summary: '任务数据暂时无法获取，请稍后重试。',
      detailRoute: { page: 'tasks' },
    });
  }
  if (!agg || agg.ok === false) {
    return makeResponse({
      kind: 'error', status: 'failed', audience: { type: 'private' },
      title: '我的任务暂不可用',
      summary: '任务数据暂时无法获取（部分来源不可用），请稍后重试。',
      detailRoute: { page: 'tasks' },
    });
  }

  // 优先级：逾期 > 今天到期 > 有截止 > 无截止；同档按截止升序
  const now = Date.now();
  const decorated = [...agg.overdue, ...agg.dueToday, ...agg.open]
    .map((t) => {
      const dueTs = t.dueAt ? new Date(t.dueAt).getTime() : null;
      const dueValid = dueTs != null && Number.isFinite(dueTs);
      const overdue = agg.overdue.some((x) => x.taskId && x.taskId === t.taskId) && (dueValid ? dueTs < now : false);
      const dueToday = !overdue && agg.dueToday.some((x) => x.taskId && x.taskId === t.taskId);
      const rank = overdue ? 0 : dueToday ? 1 : dueValid ? 2 : 3;
      return { t, dueValid, dueTs, overdue, dueToday, title: t.title, rank };
    })
    // 去重（overdue/dueToday/open 可能重叠同一任务）
    .filter((d, i, arr) => arr.findIndex((x) => (x.t.taskId && x.t.taskId === d.t.taskId) || x.title === d.title) === i);
  decorated.sort((a, b) => (a.rank - b.rank) || ((a.dueTs ?? Infinity) - (b.dueTs ?? Infinity)));

  const total = agg.open.length;
  if (!total) {
    return makeResponse({
      kind: 'list', status: 'ok', audience: { type: 'private' },
      title: '我的任务',
      summary: agg.partial ? '部分数据暂不可用：当前可见范围内没有未完成的任务。' : '无数据：当前没有未完成的任务。',
      fields: [],
      actions: [],
      detailRoute: { page: 'tasks' },
    });
  }

  const dueTodayN = agg.dueToday.length;
  const overdueN = agg.overdue.length;

  const top = decorated.slice(0, 3);
  const fields = top.map((d) => {
    const projPart = d.t.projectNumber ? `｜项目：${d.t.projectNumber}` : '';
    const duePart = d.dueValid ? fmtDate(d.t.dueAt) : '无期限';
    const statusPart = d.overdue ? '已逾期' : d.dueToday ? '今天到期' : String(d.t.status || '待办') === 'DONE' ? '已完成' : '进行中';
    return { label: d.title, after: `截止 ${duePart}${projPart}｜${statusPart}` };
  });

  // actions：每项最高优先级任务一个 open_task（真实 token），再加「查看全部」→ 我的任务视图
  const actions = [];
  for (const d of top) {
    if (!d.t.taskId) continue;
    const a = openActionFor('task', d.t.taskId, '打开任务');
    if (a) actions.push({ ...a, label: `打开：${d.title.slice(0, 12)}` });
  }
  // 「查看全部」→ 我的任务列表视图（open_task 指向 tasks 视图）
  actions.push({ type: 'open_task', label: '查看全部', token: actionToken('open_task', { objectType: 'task', objectId: '__all__' }) });

  let summary = `共 ${total} 条，今日到期 ${dueTodayN} 条，逾期 ${overdueN} 条。`;
  if (agg.partial) summary += '（部分数据暂不可用）';

  return makeResponse({
    kind: 'list', status: agg.partial ? 'partial' : 'ok', audience: { type: 'private' },
    title: '我的任务',
    summary,
    fields,
    actions,
    objectRef: top[0] && top[0].t.taskId ? { type: 'task', id: top[0].t.taskId } : null,
    detailRoute: { page: 'tasks' },
  });
}

/** 提交方案（技术摘要 + 商务摘要两个交付件） */
async function execSubmitProposal(user, cmd) {
  if (!cmd.keyword) return '格式：`提交方案 <项目关键字> 技术：<技术摘要> 商务：<商务摘要>`';
  const r = await submitProposal(user, cmd.keyword, {
    technicalSummary: cmd.technical,
    estimateSummary: cmd.estimate,
  });
  return r.message ?? (r.ok ? '已提交。' : '提交失败。');
}

/** 商务审核：审核通过 / 退回 */
async function execReviewDecide(user, cmd) {
  if (!cmd.keyword) return '格式：`审核通过 <项目>` 或 `退回 <项目> 原因：<具体原因>`';
  const r = await decideReview(user, cmd.keyword, {
    decision: cmd.decision,
    reason: cmd.reason,
  });
  return r.message ?? (r.ok ? '已处理。' : '处理失败。');
}

/** 提交日报（结构化提取 → 关联项目 → 预览待确认） */
async function execDailyReport(user, userid, content) {
  if (!content) return '格式：`日报 <今天做了什么、遇到什么问题、明天计划>`';
  const text = content.trim();
  if (text.length < 6) return '日报内容太短，请补充具体进展。';

  // ① 结构化提取（LLM）；无 LLM 走简单行解析
  let report = await extractDaily(text);
  let projectKeyword = report?.project || '';
  if (!report) {
    // 兜底：首词作为项目关键字；含「明天/明早/明日/计划/待」的行归入 plan，其余归 done
    const tokens = text.split(/\s+/);
    projectKeyword = tokens.length > 1 ? tokens[0] : '';
    const body = tokens.length > 1 ? text.slice(tokens[0].length).trim() : text;
    const lines = body.split(/[\n；;，,]+/).map((s) => s.trim()).filter(Boolean);
    const planLines = lines.filter((l) => /明天|明日|明早|计划|待办|下一步|后续/.test(l));
    const doneLines = lines.filter((l) => !planLines.includes(l));
    report = normalizeDaily({
      project: projectKeyword,
      done: doneLines.map((w) => ({ what: w })),
      plan: planLines.map((w) => ({ what: w })),
    });
  }

  // ② 关联项目
  let project = null;
  let ambiguous = null;
  if (projectKeyword) {
    const projects = await listProjectsRaw({ limit: 300 });
    const m = matchProject(projectKeyword, projects);
    if (m.kind === 'unique') project = m.project;
    else if (m.kind === 'ambiguous') ambiguous = m.candidates;
  }

  // 多项目不明：要求选择，不硬绑
  if (ambiguous) {
    return (
      `⚠️ 匹配到 ${ambiguous.length} 个项目，请在日报开头写明项目关键字/编号以消歧：\n\n` +
      ambiguous.map((p, i) => `${i + 1}. ${p.name}（${p.projectNumber}）`).join('\n')
    );
  }

  stashDailyPending(userid, { report, project });
  return renderDailyPreview(report, project);
}

/**
 * 项目进度（C07）→ 结构化 detail 卡片
 * summary：阶段/主办/风险/更新时间；fields：关键项；actions：open_project + 提交日报（detail tab=daily）
 * 百分比进度无可靠来源 → 不编造，标「进度待确认」。
 */
async function execProjectProgress(user, keyword) {
  if (!keyword) {
    return makeResponse({
      kind: 'clarification', status: 'awaiting_confirmation', audience: { type: 'private' },
      title: '项目进度', summary: '请告诉我是哪个项目，例如：`项目进度 恒精密`。',
    });
  }
  const list = await findProjects(keyword);
  if (!list.length) {
    return makeResponse({
      kind: 'list', status: 'ok', audience: { type: 'private' },
      title: `项目进度：${keyword}`,
      summary: `无数据：没找到匹配「${keyword}」的项目。`,
      fields: [], actions: [],
    });
  }
  if (list.length > 1) {
    return makeResponse({
      kind: 'list', status: 'awaiting_confirmation', audience: { type: 'private' },
      title: `匹配到 ${list.length} 个项目，请更具体`,
      fields: list.slice(0, 3).map((p) => ({ label: p.name || '（未命名）', after: p.projectNumber || '-' })),
      actions: [],
      detailRoute: { page: 'projects' },
    });
  }
  const p = list[0];
  const reports = reportsForProject(p.id, 5);
  const stageName = STAGES[p.stage]?.name || cnStage(p.stage);
  const owner = p.ownerUserId ? displayPerson(p.ownerUserId) : '未指派';

  const blockers = reports.flatMap((r) => (r.blockers || []).map((b) => b.what)).filter(Boolean);
  const riskText = blockers.length ? `待关注阻塞 ${blockers.length} 项` : '无已知阻塞';
  const updated = fmtDate(p.updatedAt) || (reports[0]?.date ? String(reports[0].date) : '暂无记录');

  const summary = `阶段：${stageName}｜主办：${owner}｜风险：${riskText}｜更新：${updated}`;

  const fields = [];
  fields.push({ label: '项目编号', after: p.projectNumber || '-' });
  fields.push({ label: '客户', after: p.company?.name || '-' });
  const lastDone = reports[0] ? (reports[0].done || []).map((i) => i.what).filter(Boolean).join('；') : '';
  if (lastDone) fields.push({ label: '最近进展', after: lastDone });
  if (blockers.length) fields.push({ label: '阻塞', after: blockers.slice(0, 3).join('；') });
  // 百分比无可靠来源 → 显式「进度待确认」，不编造
  fields.push({ label: '完成度', after: '进度待确认（以日报与阶段为准）' });
  const cleanFields = fields;

  const actions = [];
  const openP = openActionFor('project', p.id, '查看项目');
  if (openP) actions.push(openP);
  // 提交日报：跳项目详情 daily tab（open detail tab=daily）
  const dailyLink = objectDeepLink({ objectType: 'project', id: p.id, tab: 'daily' });
  if (dailyLink && dailyLink.path) {
    actions.push({ type: 'open_project', label: '提交日报', token: actionToken('open_project', { objectType: 'project', objectId: p.id }) });
  }

  return makeResponse({
    kind: 'detail', status: 'ok', audience: { type: 'private' },
    title: `${p.name || '（未命名项目）'}（${p.projectNumber || '-'}）`,
    summary,
    fields: cleanFields,
    actions,
    objectRef: { type: 'project', id: p.id },
    detailRoute: { page: 'project', id: p.id },
  });
}

/**
 * 合同与实施门禁（C08）→ 结构化 detail 卡片。
 * 只读真实 implementationGate.check + 真实主合同数据；不编造、不写。
 * fields：主合同状态 / 核验状态 / 签约主体 / 有效期 / 阻断项（中文）
 * actions：open_project（查看合同/详情）；门禁 allowed → 附「启动实施」跳项目详情（无 start 回调 handler，故用 open 到详情）
 */
async function execContractGate(user, keyword) {
  if (!keyword) {
    return makeResponse({
      kind: 'clarification', status: 'awaiting_confirmation', audience: { type: 'private' },
      title: '合同与实施门禁', summary: '请告诉我是哪个项目，例如：`合同门禁 德力`。',
    });
  }
  let list = [];
  try {
    list = await findProjectsRaw(keyword, 10);
  } catch { list = []; }
  // 客户/名称/编号模糊兜底：再按全量过滤一次
  if (!list.length) {
    try {
      const all = await listProjectsRaw({ limit: 300 });
      const k = String(keyword).toLowerCase().trim();
      list = all.filter((p) =>
        (p.name || '').toLowerCase().includes(k) ||
        (p.company?.name || '').toLowerCase().includes(k) ||
        (p.projectNumber || '').toLowerCase().includes(k));
    } catch { list = []; }
  }
  if (!list.length) {
    return makeResponse({
      kind: 'list', status: 'ok', audience: { type: 'private' },
      title: `合同与实施：${keyword}`,
      summary: `无数据：没找到匹配「${keyword}」的项目。`,
      fields: [], actions: [],
    });
  }
  if (list.length > 1) {
    return makeResponse({
      kind: 'list', status: 'awaiting_confirmation', audience: { type: 'private' },
      title: `匹配到 ${list.length} 个项目，请更具体`,
      fields: list.slice(0, 3).map((p) => ({ label: p.name || '（未命名）', after: p.projectNumber || '-' })),
      actions: [],
      detailRoute: { page: 'projects' },
    });
  }

  const p = list[0];
  // 门禁真实判定（START）；无合同/未核验/缺负责人等都由 service 返回中文 blockers
  let gate;
  try {
    const { check: gateCheck, IMPLEMENT_ACTIONS } = await import('./core/collab/implementationGate.js');
    gate = gateCheck(user, p.id, IMPLEMENT_ACTIONS.START, { project: p });
  } catch (e) {
    gate = { allowed: false, blockers: [{ code: 'GATE_ERROR', message: '门禁服务暂不可用，请到详情核对' }], contractId: null };
  }

  // 主合同真实数据（未绑定 → 无合同）
  let contract = null;
  if (gate.contractId) {
    try {
      const { getContract } = await import('./core/collab/financeLedger.js');
      contract = getContract(gate.contractId);
    } catch { contract = null; }
  }

  const CONTRACT_STATUS_CN = {
    VERIFIED: '已核验', PENDING_REVIEW: '待核验', DRAFT: '草稿',
    REJECTED: '已驳回', VOIDED: '已作废', EXPIRED: '已过期', LEGACY_UNVERIFIED: '旧合同未核验',
  };
  const mainContract = contract
    ? (contract.contract_no || '主合同')
    : '未绑定主实施合同';
  const verifyStatus = contract
    ? (CONTRACT_STATUS_CN[contract.verification_status] || '待确认')
    : '无合同';
  const subject = contract?.entity_id ? (p.company?.name || '已登记') : (p.company?.name || '未登记');
  let validRange = '未设置';
  if (contract) {
    if (Number(contract.no_expiry || 0) === 1) validRange = `${fmtDate(contract.effective_from) || '—'} 起（长期）`;
    else if (contract.effective_from || contract.effective_to) {
      validRange = `${fmtDate(contract.effective_from) || '—'} ~ ${fmtDate(contract.effective_to) || '—'}`;
    }
  }
  const blockerText = (gate.blockers || []).length
    ? (gate.blockers || []).map((b) => b.message).filter(Boolean).join('；')
    : '无';

  const fields = [
    { label: '主合同', after: mainContract },
    { label: '核验状态', after: verifyStatus },
    { label: '签约主体', after: subject },
    { label: '有效期', after: validRange },
    { label: '阻断项', after: blockerText },
  ];

  const summary = gate.allowed
    ? '门禁通过：条件满足且有权限，可启动实施。'
    : '条件满足且有权限才可启动；当前有阻断项，见下方。';

  const actions = [];
  const openP = openActionFor('project', p.id, '查看合同/详情');
  if (openP) actions.push(openP);
  // 门禁通过：附加「启动实施」→ 跳项目详情由网页完成启动（不造无 handler 的 start_implementation 按钮）
  if (gate.allowed) {
    const startLink = objectDeepLink({ objectType: 'project', id: p.id });
    if (startLink && startLink.path) {
      actions.push({ type: 'open_project', label: '启动实施', token: actionToken('open_project', { objectType: 'project', objectId: p.id }) });
    }
  }

  return makeResponse({
    kind: 'detail', status: 'ok', audience: { type: 'private' },
    title: `${p.name || '（未命名项目）'} · 合同与实施`,
    summary,
    fields,
    actions,
    objectRef: { type: 'project', id: p.id },
    detailRoute: { page: 'project', id: p.id },
  });
}

/**
 * 任务验收（C06）→ 结构化 detail 卡片（查看）。
 * 只读 task_work 真实任务；不直接验收。actions：open_task（打开任务详情）。
 * 验收通过/拒绝在任务详情页（轻表单）完成——本轮 dispatcher 无 approve_task handler，故仅 open_task。
 */
async function execTaskAcceptance(user, keyword) {
  const kw = String(keyword || '').trim();
  if (!kw) {
    return makeResponse({ kind: 'clarification', status: 'awaiting_confirmation', audience: { type: 'private' }, title: '任务验收', summary: '格式：`验收 <任务标题关键字>`。' });
  }
  let task = null;
  let ambiguous = null;
  try {
    const { ensureCollab } = await import('./core/collab/schema.js');
    const db = ensureCollab();
    const rows = db.prepare('SELECT * FROM task_work WHERE title LIKE ? ORDER BY created_at DESC LIMIT 6').all(`%${kw}%`);
    const visible = rows.filter((r) => r.assignee_user_id === user.userid || r.creator_user_id === user.userid || r.reviewer_user_id === user.userid || Number(user.level || 0) >= 100);
    if (visible.length === 1) task = visible[0];
    else if (visible.length > 1) ambiguous = visible;
  } catch { /* ignore */ }

  if (ambiguous) {
    return makeResponse({
      kind: 'list', status: 'awaiting_confirmation', audience: { type: 'private' },
      title: `匹配到 ${ambiguous.length} 个任务，请更具体`,
      fields: ambiguous.slice(0, 3).map((r) => ({ label: String(r.title || '').replace(/^【.+?】/, '').trim() || '（未命名任务）', after: `状态 ${cnTaskStatus(r.status)}` })),
    });
  }
  if (!task) {
    return makeResponse({
      kind: 'list', status: 'ok', audience: { type: 'private' },
      title: `任务验收：${kw}`,
      summary: `无数据：没找到匹配「${kw}」且有权限处理的任务。`,
      fields: [], actions: [],
    });
  }

  const title = String(task.title || '').replace(/^【.+?】/, '').trim() || '（未命名任务）';
  let projectName = '-';
  if (task.project_id) {
    try {
      const { getProjectById } = await import('./core/repo.js');
      const proj = await getProjectById(task.project_id);
      if (proj) projectName = proj.name || proj.projectNumber || '-';
    } catch { /* ignore */ }
  }
  const submitter = task.assignee_name || task.assignee_user_id || '未指派';
  let evidence = '未提交';
  if (task.evidence) {
    try {
      const ev = JSON.parse(task.evidence);
      evidence = ev?.text ? String(ev.text).slice(0, 40) : '已提交';
    } catch { evidence = String(task.evidence).slice(0, 40); }
  }
  const due = task.due_at ? fmtDate(task.due_at) : '无期限';
  const statusCn = cnTaskStatus(task.status);

  const fields = [
    { label: '任务', after: title },
    { label: '项目', after: projectName },
    { label: '提交人', after: submitter },
    { label: '证据', after: evidence },
    { label: '截止', after: due },
  ];

  const canReview = Number(user.level || 0) >= 100 || (task.reviewer_user_id && task.reviewer_user_id === user.userid) || (!task.reviewer_user_id && task.creator_user_id && task.creator_user_id === user.userid);
  let summary;
  if (task.status !== 'IN_REVIEW') {
    summary = `当前状态「${statusCn}」不在待验收；提交交付物后进入待验收。`;
  } else if (canReview) {
    summary = `待你验收：通过后置为已完成；拒绝需填写原因。`;
  } else {
    summary = `待验收（你不是该任务验收人，仅可查看）。`;
  }

  const actions = [];
  const openT = openActionFor('task', task.task_id, '打开任务详情');
  if (openT) actions.push(openT);
  // 验收通过/拒绝的统一入口：跳任务详情页轻表单（dispatcher 无 approve_task handler，不造假按钮）

  return makeResponse({
    kind: 'detail', status: 'ok', audience: { type: 'private' },
    title: `任务验收：${title}`,
    summary,
    fields,
    actions,
    objectRef: { type: 'task', id: task.task_id },
    detailRoute: { page: 'task', id: task.task_id },
  });
}

/** task_work 状态 → 中文 */
function cnTaskStatus(s) {
  const m = { TODO: '待接单', IN_PROGRESS: '进行中', IN_REVIEW: '待验收', DONE: '已完成', BLOCKED: '受阻' };
  return m[String(s || '')] || '待确认';
}

/**
 * 提醒（C15）→ 结构化 list 卡片。
 * 口径独立、含团队时标注「含本人」、绝不相加：
 *   · 个人逾期：本人任务逾期数（scanTaskAlerts 按姓名过滤）
 *   · 团队逾期：可见项目内全部逾期任务数（含本人；仅管理员/合伙人展示团队口径）
 *   · 待跟进商机：silentWarning 触发数（权限过滤）
 * fields：优先前三风险项；actions：open_task（查看待办）/ open_opportunity（查看商机）
 */
async function execRemindList(user) {
  // 个人任务统计（真实 scanTaskAlerts）
  let alerts = { overdue: [], dueToday: [], dueTomorrow: [] };
  try { alerts = await scanTaskAlerts(); } catch { /* ignore */ }
  const mine = (arr) => arr.filter((t) => t.assigneeName === user.name);
  const myOverdue = mine(alerts.overdue);
  const myDueToday = mine(alerts.dueToday);

  // 团队逾期（含本人）：仅全局角色展示团队口径
  const isBoss = isGlobalRole(user);
  const teamOverdueCount = isBoss ? alerts.overdue.length : null;

  // 待跟进商机（silentWarning 触发数）
  let followCount = null;
  let followItems = [];
  try {
    const { silentWarning } = await import('./core/collab/salesAnalytics.js');
    const sw = await silentWarning(user, { thresholdDays: 14 });
    if (sw && sw.ok) {
      followCount = sw.triggered ?? sw.count ?? 0;
      followItems = (sw.items || []).filter((x) => x.daysSilent != null && x.daysSilent >= 14).slice(0, 3);
    }
  } catch { followCount = null; }

  // summary：各口径独立列出，绝不相加
  const parts = [`个人逾期 ${myOverdue.length}`];
  if (isBoss && teamOverdueCount != null) parts.push(`团队逾期 ${teamOverdueCount}（含本人）`);
  if (followCount != null) parts.push(`待跟进商机 ${followCount}`);
  const summary = parts.join('｜');

  // 无任何风险 → 无数据
  const hasAny = myOverdue.length || myDueToday.length || (teamOverdueCount || 0) > 0 || (followCount || 0) > 0;
  if (!hasAny) {
    return makeResponse({
      kind: 'list', status: 'ok', audience: { type: 'private' },
      title: '提醒',
      summary: '无数据：暂无个人逾期、今天到期任务或待跟进商机。',
      fields: [], actions: [],
      detailRoute: { page: 'home' },
    });
  }

  // fields：优先前三风险项（个人逾期 → 今天到期 → 待跟进商机），≤3
  const fields = [];
  for (const t of myOverdue.slice(0, 3)) {
    fields.push({ label: String(t.title || '').replace(/^【.+?】/, '').trim() || '（未命名任务）', after: `个人逾期${t.project?.name ? '｜项目：' + t.project.name : ''}` });
  }
  for (const t of myDueToday.slice(0, 3 - fields.length)) {
    fields.push({ label: String(t.title || '').replace(/^【.+?】/, '').trim() || '（未命名任务）', after: `今天到期${t.project?.name ? '｜项目：' + t.project.name : ''}` });
  }
  for (const o of followItems) {
    if (fields.length >= 3) break;
    fields.push({ label: o.name || '（未命名商机）', after: `已 ${o.daysSilent} 天未跟进｜${o.stageName || '待确认'}` });
  }

  // actions：查看待办 / 查看商机（真实 token）
  const actions = [];
  actions.push({ type: 'open_task', label: '查看待办', token: actionToken('open_task', { objectType: 'task', objectId: '__mytasks__' }) });
  if (followCount && followCount > 0) {
    actions.push({ type: 'open_opportunity', label: '查看商机', token: actionToken('open_opportunity', { objectType: 'opportunity', objectId: '__mystalled__' }) });
  }

  return makeResponse({
    kind: 'list', status: 'ok', audience: { type: 'private' },
    title: '提醒',
    summary,
    fields,
    actions,
    detailRoute: { page: 'home' },
  });
}

/** 交接包：按目标岗位生成（不含私聊原文）M28 */
async function execHandoff(user, cmd) {
  const list = await findProjects(cmd.keyword || '');
  if (!list.length) return `没找到匹配「${cmd.keyword}」的项目。`;
  if (list.length > 1) return disambiguate(list);
  const p = list[0];
  const roleMap = { 商务: 'commerce', 技术: 'solution', 研发: 'rd', 财务: 'finance', 业务: 'sales' };
  const targetRole = roleMap[cmd.target] || 'commerce';
  const { buildHandoff } = await import('./core/conv/handoff.js');
  const r = buildHandoff(p, targetRole, user);
  return r.text;
}

/** 提报资料（进入暂存区待审） */
async function execKbSubmit(user, cmd) {
  if (!cmd.fileName) {
    return '格式：`提报资料 【分类】-文档名称-版本号-日期-提交人 链接：<微盘链接> 说明：<简述>`\n分类：公司基础资料 / 历史项目案例库 / 技术&行业资料';
  }
  const rec = submitMaterial(user, {
    fileName: cmd.fileName,
    link: cmd.link,
    description: cmd.description,
    category: cmd.category,
  });
  return renderSubmitReceipt(rec);
}

/** 待审资料列表（管理员） */
async function execKbReviewList(user) {
  if (!canDoActionSafe(user, 'knowledge.review')) return '⛔ 只有管理员可查看待审队列。';
  return renderPendingList();
}

/** 审核通过 / 驳回（管理员） */
async function execKbReview(user, cmd) {
  if (!canDoActionSafe(user, 'knowledge.review')) return '⛔ 只有管理员管理员甲可审核资料。';
  const rec = findPending(cmd.keyword);
  if (!rec) return `没找到待审记录「${cmd.keyword}」。可先发「待审资料」查看。`;
  if (cmd.decision === 'approve') {
    const r = kbApprove(rec.id);
    return r.message;
  }
  const r = kbReject(rec.id, cmd.reason);
  return r.message;
}

/** 规则建议 / 迭代 */
async function execRuleSuggest(user, cmd) {
  if (!cmd.text) return '格式：`规则建议 <要优化的规则与理由>`';
  const r = submitSuggestion(user, cmd.text);
  return r.message;
}
async function execRuleList(user) {
  if (!canDoActionSafe(user, 'rule.edit')) return '⛔ 只有管理员可查看待审规则建议。';
  return renderSuggestions();
}
async function execRuleReview(user, cmd) {
  if (!canDoActionSafe(user, 'rule.edit')) return '⛔ 只有管理员可处理规则建议。';
  const s = findSuggestion(cmd.keyword);
  if (!s) return `没找到待审建议「${cmd.keyword}」。`;
  if (cmd.decision === 'adopt') return adoptSuggestion(s.id).message;
  return rejectSuggestion(s.id, cmd.reason).message;
}
async function execRuleTemp(user, cmd) {
  if (!canDoActionSafe(user, 'rule.edit')) return '⛔ 只有管理员可启用临时规则。';
  if (cmd.action === 'off') return disableTempRule(user.userid).message;
  return enableTempRule(user.userid, cmd.text).message;
}
async function execRuleFreeze(user, cmd) {
  if (!canDoActionSafe(user, 'rule.edit')) return '⛔ 只有管理员可固化规则。';
  if (!cmd.text) return '格式：`固化规则 <内容>`';
  const r = freezeRule(user, cmd.text);
  return r.message;
}

/** 财务协作（§5.8） */
async function execFinanceRecord(user, cmd) {
  const list = await findProjects(cmd.keyword || '');
  if (!list.length) return `没找到匹配「${cmd.keyword}」的项目。请先确定项目。`;
  if (list.length > 1) return disambiguate(list);
  const p = list[0];
  const r = upsertFinance(user, {
    projectId: p.id,
    projectNumber: p.projectNumber,
    projectName: p.name,
    customer: cmd.customer || p.company?.name,
    contractNo: cmd.contractNo,
    amount: cmd.amount,
    taxNo: cmd.taxNo,
    paymentTerms: cmd.paymentTerms,
    node: cmd.node,
    note: cmd.note,
  });
  return r.message;
}
async function execFinanceInvoice(user, cmd) {
  const r = markInvoiced(user, cmd.keyword, cmd.invoiceNo);
  return r.message;
}
async function execFinanceReceive(user, cmd) {
  const r = markReceived(user, cmd.keyword);
  return r.message;
}
async function execFinanceLedger(user, cmd) {
  return renderLedger(user, cmd.keyword);
}
async function execFinanceQueue(user, cmd) {
  return renderQueue(user, cmd.which || '待开票');
}

/**
 * 岗位工作台 / 经营简报（C13）→ 结构化 list 摘要卡片
 * 计数：在办项目 / 我的待办(逾期) / 待决策 / 待跟进；互不相加（各口径独立展示）。
 * 老板/管理员视角补「团队 N 人」标注（真实成员数，非估算）。
 * actions：查看待办（pending/tasks）、查看项目（projects）。
 */
async function execDashboard(user) {
  const d = await buildDashboard(user);
  const m = d.metrics || {};

  // 待跟进（真实）：silentWarning 按可见性/owner 过滤后的数量
  let followCount = null;
  try {
    const { silentWarning } = await import('./core/collab/salesAnalytics.js');
    const sw = await silentWarning(user, { thresholdDays: 14 });
    if (sw && sw.ok) followCount = sw.triggered ?? sw.count ?? 0;
  } catch { followCount = null; }

  const decisions = Array.isArray(d.decisions) ? d.decisions.length : (m.decisions || 0);
  const openProjects = m.openProjects || 0;
  const overdue = m.overdue || 0;
  const myTasks = m.myTasks || 0;

  // 计数各自独立，绝不相加（防止把 6 与 17 相加得出错误合计）
  const parts = [
    `在办项目 ${openProjects} 项`,
    `我的待办 ${myTasks} 条（逾期 ${overdue}）`,
    `待决策 ${decisions} 项`,
  ];
  if (followCount != null) parts.push(`待跟进商机 ${followCount} 项`);
  // 老板视角：团队人数标注（真实成员数）
  const isBoss = isGlobalRole(user) || user.roleCode === 'partner';
  if (isBoss) {
    try {
      const { listVerifiedUsers } = await import('./core/authz.js');
      parts.push(`团队 ${listVerifiedUsers().length} 人`);
    } catch { /* ignore */ }
  }

  const summary = `经营简报（${user.name} · ${user.roleName}）：` + parts.join('｜');

  // 前三重点：从聚焦项目取 3 个（阶段信息，非编造进度）
  const focus = Array.isArray(d.focusProjects) ? d.focusProjects.slice(0, 3) : [];
  const fields = focus.map((p) => ({
    label: p.name || '（未命名项目）',
    after: `${p.stage || '待确认'}｜${p.owner || '未指派'}｜交付 ${p.deliveryDate || '—'}${p.overdue ? '（已超期）' : ''}`,
  }));
  if (!fields.length) {
    // 无项目：给待办/待决策摘要行，避免空卡
    if (myTasks) fields.push({ label: '我的待办', after: `${myTasks} 条，逾期 ${overdue} 条` });
    if (decisions) fields.push({ label: '待决策', after: `${decisions} 项` });
  }

  const actions = [];
  // 查看待办 / 查看项目：真实 token + detailRoute 承载对应视图
  actions.push({ type: 'open_task', label: '查看待办', token: actionToken('open_task', { objectType: 'task', objectId: '__mytasks__' }) });
  actions.push({ type: 'open_project', label: '查看项目', token: actionToken('open_project', { objectType: 'project', objectId: '__projects__' }) });

  // 无任何指标与项目 → 无数据
  if (!openProjects && !myTasks && !decisions && !followCount && !fields.length) {
    return makeResponse({
      kind: 'list', status: 'ok', audience: { type: 'private' },
      title: '经营简报',
      summary: '无数据：暂无在办项目、待办或待决策事项。',
      fields: [], actions: [],
      detailRoute: { page: 'home' },
    });
  }

  return makeResponse({
    kind: 'list', status: 'ok', audience: { type: 'private' },
    title: '经营简报',
    summary,
    fields,
    actions,
    detailRoute: { page: 'home' },
  });
}

// 商机接入结构化结果包装（kind=confirmation/result）：
// 三段卡 —— 按草稿状态出卡（缺负责人→补全信息；就绪→确认建档），并生成真实 token/详情深链。
function oppIntakeConfirmResponse({ draftId, revision, stage, cardView, requestId, ownerUserid, chatid, submitOnly = false }) {
  const v = cardView || {};
  const title = v.title || '商机待补全';
  const summary = v.summary || '';
  const fields = v.fields || [];
  const view = v.view || {};

  // 动作只由「真实注册动作 + 服务器 token」生成（§一 根因 2/4）
  const actions = [];
  const tokenRef = {
    draftId,
    objectType: 'opportunity_draft',
    expectedRevision: revision,
    requestId,
    ownerUserid: ownerUserid ? String(ownerUserid) : null,
    chatid: chatid ? String(chatid) : null,
  };
  if (stage === 'collecting') {
    // 缺负责人（或信息未齐）→ 主动作「补全信息」(fill_draft)，次「查看/修改信息」(edit_draft)
    actions.push({ type: 'fill_draft', label: '补全信息', token: actionToken('fill_draft', tokenRef) });
    actions.push({ type: 'edit_draft', label: '查看/修改信息', token: actionToken('edit_draft', tokenRef) });
    actions.push({ type: 'cancel_draft', label: '取消', token: actionToken('cancel_draft', tokenRef) });
  } else if (stage === 'ready') {
    // 就绪 → 只一次最终确认：确认建档（confirm_draft）+ 修改信息（edit_draft）
    actions.push({
      type: 'confirm_draft',
      label: submitOnly ? '确认提交审核' : '确认建档',
      token: actionToken('confirm_draft', tokenRef),
    });
    actions.push({ type: 'edit_draft', label: '修改信息', token: actionToken('edit_draft', tokenRef) });
  }

  // 详情深链：草稿走独立 change_draft 路由（非 opportunity 详情），由 renderer 用 objectDeepLink 生成真实 url
  const detailRoute = draftId
    ? { page: 'pending', id: draftId }
    : null;

  return makeResponse({
    kind: stage === 'ready' ? 'confirmation' : 'confirmation',
    status: stage === 'ready' ? 'awaiting_confirmation' : 'collecting',
    audience: { type: 'private' },
    objectRef: draftId ? { type: 'opportunity_draft', id: draftId, revision } : null,
    title,
    summary,
    fields,
    actions,
    detailRoute,
    requestId,
  });
}

/**
 * 新增商机（§3.2）——统一接入：先出「待确认建档草稿」，确认后才发号建档。
 * 返回结构化 BotResponse（kind=confirmation），status 来自业务层真实结果。
 */
async function execOppCreate(user, cmd) {
  const chatid = cmd._ctx?.chatid || cmd.chatid || user.userid;
  const canManage = canDoActionSafe(user, 'opportunity.manage');
  if (!cmd.customer || !String(cmd.customer).trim()) {
    return makeResponse({
      kind: 'clarification', status: 'awaiting_confirmation', audience: { type: 'private' },
      title: '缺少客户名称', summary: '请用「新增商机 客户：X 金额：20万 …」格式录入。',
    });
  }

  // 向后兼容：明确说「直接建档」且提供七位号 / 管理员强确认 → 走原直接创建（§5 明确授权）
  const direct = cmd.direct === true;

  const businessType = cmd.businessType || cmd.industry;
  const draft = createIntakeDraft(user, {
    customer: cmd.customer,
    entityId: cmd.entityId,
    businessType,
    industry: cmd.industry,
    requirement: cmd.requirement,
    source: cmd.source,
    contact: cmd.contact,
    closeDate: cmd.closeDate,
    amountYuan: cmd.amountYuan,
    region: cmd.region,
    explicitMaintenance: cmd.explicitMaintenance,
    explicitDecision: cmd.explicitDecision,
    explicitCollaborators: cmd.explicitCollaborators,
    approverUserid: cmd.approverUserid || cmd.approver || cmd.approverName || null,
    approverName: cmd.approverName || null,
    channelType: 'single',
    channelId: chatid,
  });

  if (!draft.ok) {
    return makeResponse({
      kind: 'error', status: 'failed', audience: { type: 'private' },
      title: '建档草稿生成失败', summary: `生成建档草稿失败：${draft.message || draft.code || '未知原因'}`,
    });
  }

  const requestId = `intake:${draft.draftId}`;
  // 暂存待确认草稿（供用户回「确认」继续 confirmIntake）
  stashIntakePending(user.userid, {
    draftId: draft.draftId, revision: draft.revision, requestId, submitOnly: !canManage,
  });

  // 直接建档（明确授权）→ 立即 confirmIntake
  if (direct && canManage) {
    const r = await confirmOpportunityIntake(user, draft.draftId, { revision: draft.revision, requestId });
    clearIntakePending(user.userid);
    if (!r.ok) {
      if (r.code === 'CATEGORY_REQUIRED') {
        return makeResponse({
          kind: 'error', status: 'failed', audience: { type: 'private' },
          objectRef: { type: 'opportunity_draft', id: draft.draftId, revision: draft.revision },
          title: '商机类别未确认', summary: '商机类别未识别/未确认，暂不发号建档。请补充业务类型后重试（草稿已保留）。',
        });
      }
      return makeResponse({
        kind: 'error', status: 'unknown', audience: { type: 'private' },
        objectRef: { type: 'opportunity_draft', id: draft.draftId, revision: draft.revision },
        title: '建档未完成',
        summary: `建档未完成：${r.message || '请稍后重试'}` + (r.number ? `（已发号 ${r.number}，可重试，同请求幂等不会重复发号）` : ''),
        detailRoute: { page: 'pending', id: draft.draftId },
      });
    }
    // 结果卡（成功）：真实七位号 + 金额 + 负责人 + 查看/记录跟进按钮
    const rv = buildResultCardView('created', {
      number: r.number, amountYuan: cmd.amountYuan,
      maintenanceOwnerUserid: r.profile?.maintenance_owner_userid, customer: cmd.customer,
    });
    return makeResponse({
      kind: 'result', status: 'ok', audience: { type: 'private' },
      objectRef: { type: 'opportunity', id: r.twentyId || r.number },
      title: rv.title,
      summary: rv.summary,
      fields: rv.fields,
      actions: [
        { type: 'open_opportunity', label: '查看商机', token: actionToken('open_opportunity', { objectType: 'opportunity', objectId: r.twentyId || r.number }) },
        { type: 'open_task', label: '记录首次跟进', token: actionToken('open_task', { objectType: 'opportunity', objectId: r.twentyId || r.number }) },
      ],
      detailRoute: { page: 'opportunity', id: r.twentyId || r.number },
      requestId,
    });
  }

  // 默认：返回三段卡中的 ①②（collecting / ready），不发号、不建档。
  // 取草稿完整视图 → 中文展示（客户/业务类型/联系人/来源/金额/落地日 全展示，不机械截断）。
  const viewRes = getIntakeView(draft.draftId);
  const view = viewRes.ok ? viewRes.view : {
    customer: cmd.customer, businessType, categoryCode: draft.categoryCode,
    amountYuan: cmd.amountYuan, source: cmd.source, contact: cmd.contact,
    closeDate: cmd.closeDate,
    maintenanceOwnerUserid: draft.suggested?.maintenanceOwnerUserid,
    decisionOwnerUserid: draft.suggested?.decisionOwnerUserid,
  };
  // 缺负责人/未就绪 → collecting（补全信息）；否则 ready（请确认新商机）
  const stage = draft.pending || (draft.missing && draft.missing.length) ? 'collecting' : 'ready';
  const cardView = stage === 'ready'
    ? buildReadyCardView(view)
    : buildCollectingCardView({ ...view, missing: draft.missing });

  return oppIntakeConfirmResponse({
    draftId: draft.draftId,
    revision: draft.revision,
    stage,
    cardView,
    requestId,
    ownerUserid: user.userid,
    chatid,
    submitOnly: !canManage,
  });
}

/**
 * 补全商机草稿（fill_draft / edit_draft）：缺负责人 → 先补主维护/决策负责人。
 * 负责人采用显式指定的人（从文本里的人名解析）；补齐后若就绪 → 出「请确认新商机」就绪卡。
 */
async function execOppIntakeFill(user, cmd) {
  const chatid = cmd._ctx?.chatid || cmd.chatid || user.userid;
  const draftId = cmd.draftId;
  if (!draftId) return makeResponse({ kind: 'error', status: 'failed', audience: { type: 'private' }, title: '草稿已失效', summary: '请重新「新增商机」发起。' });
  const viewRes = getIntakeView(draftId);
  if (!viewRes.ok) option_throw(viewRes);
  const draftRow = viewRes.draftStatus;
  if (!['COLLECTING', 'READY', 'PENDING_CONFIRM'].includes(draftRow)) {
    return makeResponse({ kind: 'error', status: 'failed', audience: { type: 'private' }, objectRef: { type: 'opportunity_draft', id: draftId }, title: '草稿已不可补全', summary: '该草稿已结束，请重新发起「新增商机」。' });
  }

  // 解析负责人：文本里出现的人名 → 找到对应 userid；若为「补全信息」且无姓名 → 提示填写
  const patch = {};
  const ownerName = cmd.maintenanceName || cmd.ownerName;
  if (ownerName) {
    const u = findUserByName(ownerName);
    if (u) {
      // findUserByName 只返回已验证人员或已审批企微绑定。
      patch.explicitMaintenanceUserid = u.userid;
    }
  }
  // 若还有联系人/金额等随消息补
  if (cmd.amountYuan != null) patch.amountYuan = cmd.amountYuan;
  if (cmd.contact) patch.contact = cmd.contact;
  if (cmd.closeDate) patch.closeDate = cmd.closeDate;

  // 主维护人写入草稿：updateIntakeDraft 只接受受控字段，这里改走显式 assignment patch
  const upd = await applyIntakeOwnerPatch(user, draftId, patch);
  if (!upd.ok) {
    return makeResponse({ kind: 'error', status: 'failed', audience: { type: 'private' }, objectRef: { type: 'opportunity_draft', id: draftId }, title: '补全未完成', summary: upd.message || '补全失败，请重试。' });
  }

  const after = getIntakeView(draftId);
  const view = after.ok ? after.view : {};
  const missing = after.ok ? after.missing : [];
  const stage = (after.pending || (Array.isArray(missing) && missing.length)) ? 'collecting' : 'ready';
  const cardView = stage === 'ready' ? buildReadyCardView(view) : buildCollectingCardView({ ...view, missing });
  const requestId = `intake:${draftId}`;
  const submitOnly = !canDoActionSafe(user, 'opportunity.manage');
  stashIntakePending(user.userid, { draftId, revision: after.revision, requestId, submitOnly });
  return oppIntakeConfirmResponse({
    draftId, revision: after.revision, stage, cardView, requestId,
    ownerUserid: user.userid, chatid, submitOnly,
  });
}

/** 把负责人补/修改写进草稿 items（维护人/决策人），复用 changeDraft.patchDraft。 */
async function applyIntakeOwnerPatch(user, draftId, patch = {}) {
  try {
    const { patchDraft } = await import('./core/collab/changeDraft.js');
    const viewRes = getIntakeView(draftId);
    if (!viewRes.ok) return viewRes;
    const row = viewRes;
    const items = [];
    if (patch.explicitMaintenanceUserid !== undefined) {
      items.push({ field: 'maintenanceOwnerUserid', oldValue: null, newValue: patch.explicitMaintenanceUserid, op: 'opportunity.assign_owner' });
    }
    for (const k of ['amountYuan', 'contact', 'closeDate']) {
      if (patch[k] !== undefined) items.push({ field: k, oldValue: null, newValue: patch[k], op: 'opportunity.manage' });
    }
    if (!items.length) return { ok: true };
    const res = patchDraft(user, draftId, { expectedRevision: row.revision, patch: items });
    return res.ok ? res : { ok: false, message: res.message || res.code };
  } catch (e) {
    return { ok: false, message: e?.message || String(e) };
  }
}

/** 修改草稿信息（edit_draft）：更新金额等（「金额改成25万」）。 */
async function execOppIntakeEdit(user, cmd) {
  const chatid = cmd._ctx?.chatid || cmd.chatid || user.userid;
  const draftId = cmd.draftId;
  if (!draftId) return makeResponse({ kind: 'error', status: 'failed', audience: { type: 'private' }, title: '草稿已失效', summary: '请重新「新增商机」发起。' });
  const patch = {};
  if (cmd.amountYuan != null) patch.amountYuan = cmd.amountYuan;
  if (cmd.contact) patch.contact = cmd.contact;
  if (cmd.closeDate) patch.closeDate = cmd.closeDate;
  if (cmd.source) patch.source = cmd.source;
  if (Object.keys(patch).length) {
    const upd = updateOpportunityIntakeDraft(user, draftId, patch);
    if (!upd.ok) {
      return makeResponse({ kind: 'error', status: 'failed', audience: { type: 'private' }, objectRef: { type: 'opportunity_draft', id: draftId }, title: '修改未完成', summary: upd.message || '修改失败，请重试。' });
    }
  }
  return renderIntakeDraftCard(user, draftId, { chatid });
}

/** 读取草稿并渲染当前阶段三段卡（collecting/ready）。 */
function renderIntakeDraftCard(user, draftId, ctx = {}) {
  const chatid = ctx.chatid || user.userid;
  const after = getIntakeView(draftId);
  if (!after.ok) {
    return makeResponse({ kind: 'error', status: 'failed', audience: { type: 'private' }, objectRef: { type: 'opportunity_draft', id: draftId }, title: '草稿不可用', summary: '草稿不存在或已结束。' });
  }
  const view = after.view;
  const missing = after.missing;
  const stage = (after.pending || (Array.isArray(missing) && missing.length)) ? 'collecting' : 'ready';
  const cardView = stage === 'ready' ? buildReadyCardView(view) : buildCollectingCardView({ ...view, missing });
  const requestId = `intake:${draftId}`;
  const submitOnly = !canDoActionSafe(user, 'opportunity.manage');
  stashIntakePending(user.userid, { draftId, revision: after.revision, requestId, submitOnly });
  return oppIntakeConfirmResponse({
    draftId, revision: after.revision, stage, cardView, requestId,
    ownerUserid: user.userid, chatid, submitOnly,
  });
}

function option_throw(r) {
  if (!r || !r.ok) {
    const e = new Error(r?.message || '草稿操作失败');
    e.code = r?.code || 'DRAFT_ERROR';
    throw e;
  }
}

/**
 * 商机维护查看 / 记录跟进（C02）→ 结构化 detail 卡片（查看）/ result（记录跟进）
 * 查看：客户/当前阶段/维护人/下一步/跟进时间；actions：open_opportunity(objectDeepLink) + 记录跟进
 */
async function execOppFollow(user, cmd) {
  const list = await findOpportunitiesRaw(cmd.keyword);
  if (!list.length) {
    return makeResponse({
      kind: 'list', status: 'ok', audience: { type: 'private' },
      title: `商机：${cmd.keyword}`,
      summary: `无数据：没找到匹配「${cmd.keyword}」的商机。`,
      fields: [], actions: [],
    });
  }
  if (list.length > 1) {
    return makeResponse({
      kind: 'list', status: 'awaiting_confirmation', audience: { type: 'private' },
      title: `匹配到 ${list.length} 个商机，请更具体`,
      fields: list.slice(0, 3).map((o) => ({ label: o.name || '（未命名）', after: o.company?.name || '-' })),
      actions: [],
      detailRoute: { page: 'opportunities' },
    });
  }
  const o = list[0];

  // 记录跟进（文本）→ 结构化回执
  if (cmd.text) {
    const r = addFollowup(user, o, cmd.text);
    if (!r.ok) {
      return makeResponse({
        kind: 'error', status: 'failed', audience: { type: 'private' },
        objectRef: { type: 'opportunity', id: o.id },
        title: '记录跟进未完成', summary: r.message || '记录跟进失败。',
      });
    }
    const acts = [];
    const openO = openActionFor('opportunity', o.id, '查看商机');
    if (openO) acts.push(openO);
    acts.push({ type: 'open_task', label: '记录跟进', token: actionToken('open_task', { objectType: 'opportunity', objectId: o.id }) });
    return makeResponse({
      kind: 'result', status: 'ok', audience: { type: 'private' },
      objectRef: { type: 'opportunity', id: o.id },
      title: '已记录跟进',
      summary: `已为「${o.name || '商机'}」记录跟进：${String(cmd.text).slice(0, 60)}`,
      actions: acts,
      detailRoute: { page: 'opportunity', id: o.id },
    });
  }

  // 查看商机详情
  const profile = getOppProfile(o.id) || {};
  const stageName = OPP_STAGES_CN[o.stage] || cnStage(o.stage) || '待确认';
  const owner = profile.maintenance_owner_userid ? displayPerson(profile.maintenance_owner_userid) : '待分配';
  const nextFollow = fmtDate(profile.next_followup_at) || '未设置';
  const showAmount = canReadField(user, 'opportunity.amount');
  const fen = microsToFen(o.amount?.amountMicros);
  const amountText = showAmount ? fmtFen(fen) : '按岗位权限隐藏';

  const summary = `客户：${o.company?.name || '-'}｜阶段：${stageName}｜维护人：${owner}`;
  const fields = [
    { label: '当前阶段', after: stageName },
    { label: '维护人', after: owner },
    { label: '下一步', after: profile.next_step || '待补充' },
    { label: '下次跟进', after: nextFollow },
    { label: '金额', after: amountText },
  ];

  const actions = [];
  const openO = openActionFor('opportunity', o.id, '查看商机');
  if (openO) actions.push(openO);
  actions.push({ type: 'open_task', label: '记录跟进', token: actionToken('open_task', { objectType: 'opportunity', objectId: o.id }) });

  return makeResponse({
    kind: 'detail', status: 'ok', audience: { type: 'private' },
    title: o.name || '商机详情',
    summary,
    fields,
    actions,
    objectRef: { type: 'opportunity', id: o.id },
    detailRoute: { page: 'opportunity', id: o.id },
  });
}

// ============================================================
// 商机字段更新：AI proposal 通路（先回显提案，二次确认才执行，§五）
// ============================================================
/** 将 matchRule 解析出的 changes（含中/码值）规范为 propose 的 {key,newValue} */
function normalizeOppChanges(rawChanges) {
  const out = [];
  for (const c of rawChanges || []) {
    if (!c || !c.key) continue;
    if (c.key === 'stage') {
      const code = OPP_STAGE_CODE[c.raw] || (/^[A-Z_]+$/.test(String(c.raw)) ? c.raw : null);
      if (code) out.push({ key: 'stage', newValue: code });
    } else if (c.key === 'amount') {
      if (c.raw != null && c.raw !== '') out.push({ key: 'amount', newValue: Number(c.raw) });
    } else {
      out.push({ key: c.key, newValue: c.raw });
    }
  }
  return out;
}

/** 渲染提案回显（差异 + 确认提示） */
function renderProposalEcho(oppName, p) {
  const lines = [`📝 已生成商机修改提案（**未生效**）：${oppName}`];
  for (const it of p.proposed || []) {
    const oldTxt = it.oldValue == null || it.oldValue === '' ? '（空）' : String(it.oldValue);
    const newTxt = it.newValue == null ? '（空）' : String(it.newValue);
    const flag = it.executable === false ? ' ⛔不可执行' : '';
    lines.push(`· ${it.label || it.key}：${oldTxt} → ${newTxt}${flag}`);
  }
  if (p.unevaluable && p.unevaluable.length) {
    lines.push(`⚠️ 以下字段无权或非法，未纳入：${p.unevaluable.map((u) => u.label || u.key).join('、')}`);
  }
  if (p.notes && p.notes.length) for (const n of p.notes) lines.push(`↪ ${n.detail}`);
  if (p.missingAtTargetStage && p.missingAtTargetStage.missing.length) {
    lines.push(`⚠️ 目标阶段「${p.missingAtTargetStage.stage}」仍缺：${p.missingAtTargetStage.missing.map((m) => m.label).join('、')}`);
  }
  lines.push('');
  lines.push('回复「确认这份修改」执行；回复「取消」放弃。');
  return lines.join('\n');
}

/** 当前值（用于差异回显；缺省空） */
function currentValueOf(key, opp, profile) {
  const map = {
    name: opp.name,
    amount: opp.amount?.amountMicros ? Number(opp.amount.amountMicros) / 1_000_000 : null,
    closeDate: opp.closeDate,
    stage: opp.stage,
    customerId: opp.company?.name || opp.company?.id || null,
    categoryCode: profile.category_code || null,
    nextFollowupAt: profile.next_followup_at || null,
    maintenanceOwnerUserid: profile.maintenance_owner_userid || null,
    decisionOwnerUserid: profile.decision_owner_userid || null,
  };
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
}

/** 生成提案草稿并回显（不执行） */
async function execOppUpdate(user, cmd) {
  if (!canDoActionSafe(user, 'opportunity.manage')) {
    return '⛔ 只有业务/合伙人/管理员可修改商机字段。';
  }
  const changes = normalizeOppChanges(cmd.changes);
  if (!changes.length) {
    return '⚠️ 没识别出要修改的字段。请用「改商机 <客户> 下一步：… 跟进：2026-12-01 阶段：方案阶段 金额：20万」。';
  }
  const list = await findOpportunitiesRaw(cmd.keyword);
  if (!list.length) return `没找到匹配「${cmd.keyword}」的商机。`;
  if (list.length > 1) return `匹配到 ${list.length} 个商机，请更具体：\n` + list.map((o, i) => `${i + 1}. ${o.name}（${o.company?.name || '-'}）`).join('\n');
  const o = list[0];

  const profile = getOppProfile(o.id) || {};
  const opportunity = {
    id: o.id,
    stage: o.stage || 'LEAD',
    maintenanceOwnerUserid: profile.maintenance_owner_userid || null,
    decisionOwnerUserid: profile.decision_owner_userid || null,
    collaboratorUserids: [],
  };
  const stage = opportunity.stage;

  const enriched = changes.map((c) => ({ ...c, oldValue: currentValueOf(c.key, o, profile) }));

  const p = proposeOpportunityChange(user, {
    opportunityId: o.id,
    opportunity,
    stage,
    changes: enriched,
    sourceMessageId: cmd._ctx?.msgid || cmd.msgid || null,
    channel: cmd._ctx?.chattype === 'group' ? 'group' : 'single',
    channelId: cmd._ctx?.chatid || null,
  });
  if (!p.ok) {
    if (p.code === 'NO_EXECUTABLE_CHANGE') {
      const detail = (p.unevaluable || []).map((u) => `${u.label || u.key}(${u.code})`).join('、');
      return `⛔ 本次修改无权或非法，未生成提案：${detail || '无可用字段'}`;
    }
    return `⚠️ 生成提案失败：${p.message || p.code || '未知原因'}`;
  }

  stashOppProposal(user.userid, {
    draftId: p.draftId, revision: p.revision, opportunityId: o.id, opportunity, stage, name: o.name,
  });
  // 结构化：商机更新提案（先回显，未写入；确认后才执行）
  const fields = (p.proposed || []).slice(0, 3).map((it) => ({
    label: it.label || it.key,
    before: it.oldValue == null || it.oldValue === '' ? '（空）' : String(it.oldValue),
    after: it.newValue == null ? '（空）' : String(it.newValue),
  }));
  return makeResponse({
    kind: 'confirmation',
    status: 'awaiting_confirmation',
    audience: { type: 'private' },
    objectRef: { type: 'opportunity', id: o.id, revision: p.revision },
    title: `商机修改提案（未生效）：${o.name || '商机'}`,
    summary: '以下为拟修改字段，确认前源数据不变；回复「确认这份修改」执行，「取消」放弃。',
    fields,
    actions: [
      {
        type: 'confirm_draft',
        label: '确认修改',
        token: actionToken('confirm_draft', {
          draftId: p.draftId,
          objectType: 'opportunity',
          objectId: o.id,
          expectedRevision: p.revision,
          requestId: `opp-proposal:${p.draftId}:${p.revision}`,
          ownerUserid: user.userid,
          chatid: cmd._ctx?.chatid || cmd.chatid || user.userid,
        }),
      },
      {
        type: 'cancel',
        label: '取消',
        token: actionToken('cancel', {
          draftId: p.draftId,
          expectedRevision: p.revision,
          ownerUserid: user.userid,
          chatid: cmd._ctx?.chatid || cmd.chatid || user.userid,
        }),
      },
    ],
    detailRoute: { page: 'opportunity', id: o.id },
    requestId: `opp-proposal:${p.draftId}:${p.revision}`,
  });
}

/** 确认待生效的商机字段提案 → confirmProposal → 执行 */
async function execOppProposalConfirm(user, pending) {
  const c = await confirmProposal(user, pending.draftId, {
    revision: pending.revision,
    opportunity: pending.opportunity,
    stage: pending.stage,
    requestId: `opp-proposal:${pending.draftId}:${pending.revision}`,
  });
  if (!c.ok) {
    if (c.code === 'STALE_REVISION') {
      return `⚠️ 提案版本已变（当前 ${c.currentRevision ?? '?'}），请重新发起「改商机」。`;
    }
    return `⚠️ 确认执行失败（${c.code || '未知'}）：${c.message || ''}`;
  }
  const okCount = (c.results || []).filter((r) => r.status === 'SUCCEEDED').length;
  const total = (c.results || []).length;
  const lines = [`✅ 已执行商机修改（审计 ${c.auditId || '-'}）`];
  for (const r of c.results || []) {
    lines.push(`· ${r.field}：${r.status === 'SUCCEEDED' ? '已生效' : `未成功（${r.reason || r.status}）`}`);
  }
  lines.push(`\n共 ${total} 项，成功 ${okCount} 项。`);
  return lines.join('\n');
}

/**
 * 任务审批/接单（结构化 approval/result）：走 collab.actions 业务服务，返回 BotResponse。
 * status 来自业务层真实结果（成功 ok / 失败 failed / 无权 denied / 状态不允许 partial-unknown）。
 */
async function execTaskApproval(user, cmd, mode = 'approve') {
  const kw = String(cmd.keyword || '').trim();
  if (!kw) {
    return makeResponse({ kind: 'clarification', status: 'awaiting_confirmation', audience: { type: 'private' }, title: mode === 'accept' ? '请指定要接单的任务' : '请指定要审批的任务', summary: `格式：${mode === 'accept' ? '接单' : '任务审批'} <任务标题关键字>` });
  }
  let actions;
  try {
    actions = await import('./core/collab/actions.js');
  } catch {
    return makeResponse({ kind: 'error', status: 'failed', audience: { type: 'private' }, title: '任务服务不可用', summary: '任务协作服务暂未就绪，请稍后重试。' });
  }
  // 按标题关键字在 task_work 中定位本人相关的待办/待验收任务
  let task = null;
  try {
    const { ensureCollab } = await import('./core/collab/schema.js');
    const db = ensureCollab();
    const rows = db.prepare('SELECT * FROM task_work WHERE title LIKE ? ORDER BY created_at DESC LIMIT 6').all(`%${kw}%`);
    const visible = rows.filter((r) => r.assignee_user_id === user.userid || r.creator_user_id === user.userid || r.reviewer_user_id === user.userid || Number(user.level || 0) >= 100);
    if (visible.length === 1) task = visible[0];
    else if (visible.length > 1) {
      return makeResponse({
        kind: 'list', status: 'awaiting_confirmation', audience: { type: 'private' },
        title: `匹配到 ${visible.length} 个任务，请更具体`,
        fields: visible.slice(0, 3).map((r) => ({ label: r.title, after: `状态 ${r.status}` })),
      });
    }
  } catch { /* ignore */ }

  if (!task) {
    return makeResponse({ kind: 'error', status: 'failed', audience: { type: 'private' }, title: '未找到任务', summary: `没找到匹配「${kw}」且有权限处理的任务。` });
  }

  if (mode === 'accept') {
    const r = actions.acceptTask(user, task.task_id);
    if (!r.ok) {
      return makeResponse({
        kind: 'error', status: r.code === 'FORBIDDEN' ? 'denied' : 'failed', audience: { type: 'private' },
        objectRef: { type: 'task', id: task.task_id },
        title: '接单未完成', summary: r.message || '任务状态不允许接单。',
        detailRoute: { page: 'tasks', id: task.task_id },
      });
    }
    return makeResponse({
      kind: 'result', status: 'ok', audience: { type: 'private' },
      objectRef: { type: 'task', id: task.task_id },
      title: '已接单', summary: `任务「${task.title}」已接单，状态更新为进行中。`,
      fields: [{ label: '状态', before: task.status, after: '进行中' }],
      actions: [{ type: 'open_task', label: '打开任务', token: actionToken('open_task', { objectType: 'task', objectId: task.task_id }) }],
      detailRoute: { page: 'tasks', id: task.task_id },
    });
  }

  // approve：验收通过
  const r = actions.reviewTask(user, task.task_id, { approve: true });
  if (!r.ok) {
    return makeResponse({
      kind: 'error', status: r.code === 'FORBIDDEN' ? 'denied' : 'failed', audience: { type: 'private' },
      objectRef: { type: 'task', id: task.task_id },
      title: '审批未完成', summary: r.message || '任务状态不允许验收。',
      detailRoute: { page: 'tasks', id: task.task_id },
    });
  }
  return makeResponse({
    kind: 'approval', status: 'ok', audience: { type: 'private' },
    objectRef: { type: 'task', id: task.task_id },
    title: '任务验收通过', summary: `任务「${task.title}」已验收通过。`,
    fields: [{ label: '状态', before: task.status, after: '已完成' }],
    actions: [{ type: 'open_task', label: '打开任务', token: actionToken('open_task', { objectType: 'task', objectId: task.task_id }) }],
    detailRoute: { page: 'tasks', id: task.task_id },
  });
}

/**
 * 群总结：对接用户自然语言「总结一下……」，产出 结论/分歧/待确认/行动项 四块 + 来源范围。
 * 优先用 summary.js 的能力（会话压缩），但 summary.js 是内部 L3 压缩，无面向用户的整段结构化摘要函数，
 * 因此这里在 router 内实现 renderGroupSummary：规则分块抽取（模型不可用时即为降级，明确标注请核对/编辑）。
 * 只产出摘要，不建项目/商机。
 */
export function renderGroupSummary(rawText, ctx = {}) {
  const text = String(rawText || '').trim();
  const historyCount = Number.isFinite(ctx.historyCount) ? ctx.historyCount : 0;

  // B03：无实际内容的「指代历史」式请求（如「总结我们昨天聊的」）不得被当成结论摘要。
  // 判定：整体仅指代历史、无实质正文（「我们/刚才/昨天…聊/讨论/说/会议/对话」这类），
  // 允许已被 matchRule 剥掉「总结」前缀后的形态（如「我们昨天聊的」）。
  const trimmedT = text.replace(/[，,。.！!？?\s]/g, '');
  const isVagueHistoryRequest = (
    /^(?:帮我)?(?:总结|回顾|归纳)?(?:一下)?(?:大家|咱们|我们)?(?:刚才|刚刚|昨天|前天|之前|上次|前面|上面|群里|群|的)*.*(?:聊天|对话|讨论|交流|聊|说|会议|记录).*(?:的|内容|记录|情况)?$/.test(text)
    && !/\d/.test(trimmedT)
    && trimmedT.length <= 20
    && /^(?:帮我|总结|回顾|归纳)?(?:一下)?(?:大家|咱们|我们|刚才|刚刚|昨天|前天|之前|上次|前面|上面|群里|群|的)/.test(trimmedT)
  );
  if (isVagueHistoryRequest && historyCount <= 0) {
    return `⚠️ 我无法看到未提供的群历史。请把要总结的讨论文本**转发/粘贴**给我，或使用元宝纪要。\n\n_示例：「总结一下 王工说A方案，李工说B方案但还没定，需要张工周四前确认测试时间」_`;
  }

  // 来源范围须真实：有历史引用条数，无则说明基于本条文本
  const source = historyCount > 0
    ? `基于本群近期 ${historyCount} 条已接收消息${text ? ' + 本条文本' : ''}`
    : '基于本条消息文本（历史不足，如需总结更早讨论请转发讨论文本或元宝总结）';

  if (!text) {
    return `📝 **群总结**\n\n_来源范围：${source}_\n\n暂时没有可总结的正文。请把要总结的讨论**转发或粘贴**给我，例如：\n「总结一下 王工说A方案，李工说B方案但还没定，需要张工周四前确认测试时间」。`;
  }

  // 按分句切分（中英文标点含逗号 + 换行），使一句多义（如"可行，但成本偏高"）能分子句归类
  const sentences = text
    .split(/[。；;！!？?\n，,、]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  // B02：逐句按语义归类，四块分别聚合（保序、去重）
  const DIVERGE = /但是|不过|分歧|反对|偏高|不同意|未定|没定|待定/;
  const CONFIRM = /待确认|需核实|缺|还没定|再议/;
  const ACTION = /需|要|请|负责|完成|安排|周[一二三四五六日]|明天|今天|截止|前/;

  const conclusions = [];
  const divergences = [];
  const confirms = [];
  const actions = [];
  const seen = new Set();
  const pushUnique = (arr, s) => {
    if (seen.has(s)) return; // 跨块去重，保序
    seen.add(s);
    arr.push(s);
  };

  for (const s of sentences) {
    // 归类优先级：分歧 > 待确认 > 行动项 > 结论
    if (DIVERGE.test(s)) pushUnique(divergences, s);
    else if (CONFIRM.test(s)) pushUnique(confirms, s);
    else if (ACTION.test(s)) pushUnique(actions, s);
    else pushUnique(conclusions, s);
  }

  const fmt = (arr, empty) => (arr.length ? arr.map((x) => `· ${x}`).join('\n') : `· ${empty}`);

  const degraded = !config.llm.ready;
  const head = degraded
    ? '> ⚠️ 整理能力降级（未启用模型），以下为规则抽取，请核对/编辑后再使用。'
    : '> ℹ️ 以下为结构化摘要，请核对后使用。';

  return [
    `📝 **群总结**`,
    '',
    `_来源范围：${source}_`,
    '',
    `**一、结论**`,
    fmt(conclusions, '（无）'),
    '',
    `**二、分歧**`,
    fmt(divergences, '（无）'),
    '',
    `**三、待确认**`,
    fmt(confirms, '（无）'),
    '',
    `**四、行动项**`,
    fmt(actions, '（无）'),
    '',
    head,
    '',
    `_说明：本次仅产出摘要，未自动创建任何项目或商机。_`,
  ].join('\n');
}

/** 群总结执行：只产出摘要，不建项目/商机 */
async function execGroupSummary(user, cmd, ctx = {}) {
  return renderGroupSummary(cmd.content || cmd.text || '', { historyCount: ctx.historyCount || 0 });
}

/**
 * 早会纪要派单：调 meeting.parseMeeting（启发式抽项），返回 已分派/待补/失败 三类回执。
 * 组织者需有派单权限（canAssign 已限 admin/partner/solution）；普通成员只产出待补清单。
 */
async function execMeetingMinutes(user, cmd, ctx = {}) {
  const rawText = String(cmd.content || '').trim();
  if (!rawText) {
    return '格式：`早会纪要 <日期> <纪要正文>`，例如：\n`早会纪要 2026-11-06 外部合伙人今天联系王工；研发工程师示例明天提交测试方案；确认测试时间（缺负责人）`';
  }
  const bizDate = cmd.bizDate || '';
  const dateNote = bizDate ? '' : '\n_（日期取今日，如有误请补充，例如「早会纪要 2026-11-06 …」）_';
  const today = ctx.today || shanghaiToday();
  const refDate = bizDate || today;

  // 用 meeting 的启发式抽取切分行动项，再把相对日期（今天/明天/周四…）按 refDate 归一为具体日期，
  // 使「负责人唯一 + 日期可解析」的明确项能被 meeting 服务自动派单（不复制 meeting 的业务规则）。
  // B04：若负责人唯一且事项明确、仅缺日期 → 用默认截止（业务日 + 3 天）补齐后喂给 meeting 建单，
  //      并回执注明「截止为默认，可调整」。负责人不唯一/项目组/未知 → 仍待补（默认截止不在此兜底）。
  const DEFAULT_DUE_DAYS = 3;
  const defaultDue = shDateAddDays(refDate, DEFAULT_DUE_DAYS);
  const canAutoAssign = canAssignMeeting(user);
  let items;
  const defaultedItems = new Set(); // 记录哪些行动项用了默认截止（用于回执标注）
  try {
    const raw = heuristicExtract(rawText);
    items = raw
      .map((it) => {
        let due = it.dueDate || '';
        if (due) {
          const norm = extractDate(due, `${refDate}T09:00:00+08:00`);
          if (norm) due = norm;
        }
        const ownerName = it.ownerName || null;
        const text = it.text || '';
        // 仅在该项负责人可唯一定位 + 事项非空 + 仅缺日期时，补默认截止
        let usedDefault = false;
        if (!due && text && canAutoAssign && ownerName && canUniquelyResolveOwnerName(ownerName)) {
          due = defaultDue;
          usedDefault = true;
        }
        return { text, ownerName, dueDate: due || null, evidence: it.evidence, usedDefault };
      })
      .filter((it) => it.text);
    for (const it of items) if (it.usedDefault) defaultedItems.add(it.text);
  } catch {
    items = undefined; // 抽取失败 → 退回 meeting 内部启发式
  }

  let r;
  try {
    r = await parseMeeting(user, { bizDate: refDate, rawText, items, channelId: ctx.chatid || null, channelType: ctx.chattype || 'single' });
  } catch (e) {
    return `⚠️ 早会纪要处理失败：${e?.message || e}。请稍后重试或私聊小新。`;
  }

  if (!r || r.ok === false) {
    return `⚠️ 早会纪要处理失败：${r?.message || '未知原因'}。请稍后重试。`;
  }
  if (r.duplicate) {
    return makeResponse({
      kind: 'list', status: 'ok', audience: { type: 'private' },
      title: '早会纪要（已处理）',
      summary: `这封纪要之前已处理过，未重复生成建议，也未重复建单。${dateNote.replace(/\n/g, '')}`,
      fields: [],
      actions: [{ type: 'open_task', label: '查看早会待办', token: actionToken('open_task', { objectType: 'task', objectId: '__meeting__' }) }],
      detailRoute: { page: 'tasks' },
    });
  }

  const resultItems = Array.isArray(r.items) ? r.items : [];
  const draftIds = Array.isArray(r.draftIds) ? r.draftIds : [];
  const created = resultItems.filter((x) => x.status === 'CREATED');
  const draftTextSet = new Set(resultItems.filter((x) => /待确认草稿/.test(String(x.reason || ''))).map((x) => x.text));
  // 「建议卡」：明确项（生成待确认草稿，未建单）+ 待补项；不把纪要当已建单
  const draftItems = resultItems.filter((x) => draftTextSet.has(x.text));
  const truePending = resultItems.filter((x) => x.status !== 'CREATED' && !draftTextSet.has(x.text));
  const extractedN = draftItems.length + truePending.length;

  // 无任何可提取项 → 无数据（不编造）
  if (!extractedN && !created.length) {
    return makeResponse({
      kind: 'list', status: 'ok', audience: { type: 'private' },
      title: '会议纪要（建议）',
      summary: '未提取到明确事项：纪要为空白或无可识别的行动项。',
      fields: [],
      actions: [{ type: 'open_task', label: '查看早会待办', token: actionToken('open_task', { objectType: 'task', objectId: '__meeting__' }) }],
      detailRoute: { page: 'tasks' },
    });
  }

  // 兼容既有回执语义 + 结构化建议：标题/摘要保留「派单回执」「已生成待确认草稿」「待补（N）」「日期取今日」等关键措辞。
  const dateNoteFlat = dateNote ? '（日期取今日，如有误请补充）' : '';
  const summary = `早会纪要派单回执：已提取 ${extractedN} 项，已生成待确认草稿 ${draftIds.length} 项，待补（${truePending.length}）项（待确认，未自动建单）。${dateNoteFlat}`;

  // fields：前 3 项优先展示——明确项（负责人+截止）在前，其次待补项（原因）
  const fields = [];
  for (const it of draftItems) {
    if (fields.length >= 3) break;
    const who = it.ownerName || '（待指定负责人）';
    const due = it.dueDate
      ? `${String(it.dueDate).slice(0, 10)}` + (defaultedItems.has(it.text) ? `（截止为默认 ${DEFAULT_DUE_DAYS} 天，可调整）` : '')
      : '待补截止';
    fields.push({ label: String(it.text || '').slice(0, 20) || '（未命名事项）', after: `负责人：${who}｜截止：${due}` });
  }
  for (const it of truePending) {
    if (fields.length >= 3) break;
    const who = it.ownerName || '缺负责人';
    const why = it.reason || (it.dueDate ? '缺负责人' : '需补负责人/日期');
    fields.push({ label: String(it.text || '').slice(0, 20) || '（未命名事项）', after: `待补：${who}｜${why}` });
  }

  // actions：查看待办（open_task 到早会待办页）；确认派单无 handler → 同样 open 到早会待办页（不造假按钮）
  const actions = [];
  actions.push({ type: 'open_task', label: '查看待办', token: actionToken('open_task', { objectType: 'task', objectId: '__meeting__' }) });
  if (truePending.length) {
    actions.push({ type: 'open_task', label: '补全后派单', token: actionToken('open_task', { objectType: 'task', objectId: '__meeting__' }) });
  }

  return makeResponse({
    kind: 'detail', status: 'awaiting_confirmation', audience: { type: 'private' },
    title: '早会纪要派单回执（建议）',
    summary,
    fields,
    actions,
    detailRoute: { page: 'tasks' },
  });
}

async function execNotifyPolicy(user, cmd) {
  if (!canDoActionSafe(user, 'rule.edit')) return '⛔ 只有管理员可查看/发布通知策略。';
  const np = await import('./core/conv/notifyPolicy.js');
  const cur = np.getPolicy();
  if (!cmd.action) {
    return (
      `🔔 当前通知策略 v${cur.version}（${cur.enabled ? '已启用' : '未启用'}）\n` +
      `· 每日汇总：${cur.summaryTime}\n· 免打扰：${cur.quietStart}-${cur.quietEnd}\n` +
      `· 无有效策略时自动通知不会外发（§7.5）\n` +
      `设置：\`通知策略 启用\` / \`通知策略 停用\` / \`通知策略 汇总 09:00\` / \`通知策略 免打扰 22:00-08:00\``
    );
  }
  let patch = {};
  if (cmd.action === 'enable') patch.enabled = true;
  else if (cmd.action === 'disable') patch.enabled = false;
  else if (cmd.action === 'summary') patch.summaryTime = cmd.value;
  else if (cmd.action === 'quiet') {
    const m = String(cmd.value).match(/^(\d{2}:\d{2})-(\d{2}:\d{2})$/);
    if (!m) return '免打扰格式：`通知策略 免打扰 22:00-08:00`';
    patch.quietStart = m[1]; patch.quietEnd = m[2];
  }
  const r = np.publishPolicy(patch, user.name);
  return r.message;
}

/** 立项（走 core.confirmIntake：六项校验 + 客户消歧 + 幂等 + 派首单） */
async function execCreateProject(user, cmd) {
  const info = {
    customer: cmd.customer || cmd.keyword,
    businessType: cmd.businessType,
    workshop: cmd.workshop,
    requirement: cmd.requirement,
    source: cmd.source,
    deliveryDate: cmd.deliveryDate,
    draftId: cmd.draftId,
    ownerUserid: cmd.ownerUserid,
  };

  const r = await createProject(user, info);
  if (r && r.ok === false && r.code === 'FORBIDDEN') {
    const { createApprovalRequest } = await import('./core/collab/createApproval.js');
    const approval = createApprovalRequest(user, {
      kind: 'project',
      payload: info,
      approverUserid: cmd.approverUserid || cmd.approverName || cmd.approver || '',
      channelType: 'single',
      channelId: cmd._ctx?.chatid || user.userid,
    });
    if (approval.ok) {
      return `✅ 已提交审核\n\n审核人：**${approval.approverName}**\n审核通过后才会正式立项；审核结果会通过机器人通知你。`;
    }
    return `⚠️ 提交审核失败：${approval.message || approval.code || '请稍后重试'}`;
  }
  return r.message ?? '立项处理完成。';
}

/** 推进阶段（走统一流转事件，禁止直接改 stage） */
async function execAdvanceStage(user, keyword) {
  if (!keyword) return '请告诉我哪个项目，例如：`恒精密 进入方案编制`';

  const list = await findProjects(keyword);
  if (!list.length) return `没找到匹配「${keyword}」的项目。`;
  if (list.length > 1) return disambiguate(list.map((p) => ({ name: p.name, projectNumber: p.projectNumber })));

  const p = list[0];
  const r = await advanceStage(user, p.id, p.stage);

  return r.message ?? (r.ok ? '已推进。' : `无法推进：${r.message}`);
}

// ============================================================
// 金额解析（中文单位 → 元）
// ============================================================
/**
 * 从文本中解析金额并换算为「元」。
 * 支持单位：万 / 万元 → ×10000；亿 → ×1e8；k / K → ×1000；元 / 块 / 无单位 → ×1。
 * 例：「20万」→ 200000；「5000元」→ 5000；「2.5万」→ 25000；「1.2亿」→ 120000000。
 * 校验：解析结果 <= 0 或非有限数 → 视为未填，返回 ''（不产生错误金额）。
 * @returns {number|''}
 */
export function parseYuanWan(text) {
  const t = String(text == null ? '' : text);
  // 捕获可选负号，负数一律视为未填（避免 "-5万" 被截成 "5万"）
  const m = t.match(/(-?[\d.]+)\s*(万|万元|亿|元|块|k|K)?/);
  if (!m) return '';
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num < 0) return '';
  const unit = m[2] || '';
  let mult = 1;
  if (unit === '亿') mult = 1e8;
  else if (unit === '万' || unit === '万元') mult = 10000;
  else if (unit === 'k' || unit === 'K') mult = 1000;
  else if (unit === '元' || unit === '块' || unit === '') mult = 1;
  const yuan = Math.round(num * mult);
  if (!Number.isFinite(yuan) || yuan <= 0) return '';
  return yuan;
}

// ============================================================
// 规则匹配（第一道，快且免费）
// ============================================================

export function matchRule(text) {
  const t = text.trim();
  const lower = t.toLowerCase();

  if (/^(hi|hello|你好|在吗|在不在)/i.test(t)) return { intent: 'greet' };
  if (lower === 'ping') return { intent: 'ping' };
  if (/^(帮助|help|\?|？)$/i.test(t)) return { intent: INTENTS.HELP };

  if (/^(提醒我|测试提醒|立即提醒)$/.test(t)) return { intent: INTENTS.LIST_STALLED };

  // 文件导出（C17）：导出商机/项目/漏斗、生成报表 XX
  const exp = matchExportIntent(t);
  if (exp) return exp;

  // 我的任务 / 待办
  if (/^(我的任务|我的待办|待办|任务列表|看看任务)$/.test(t)) return { intent: INTENTS.LIST_TASKS };

  // 合同与实施门禁（C08）：合同 XX / 实施 XX / 合同门禁 XX / 能否启动 XX
  const cg = t.match(/^(?:合同门禁|合同核验|合同|实施门禁|实施|能否启动|可否启动|能不能启动|可否开工|能否开工)\s*[：:]?\s*(\S.*)$/);
  if (cg && cg[1].trim()) return { intent: INTENTS.CONTRACT_GATE, keyword: cg[1].trim() };

  // 提醒（C15）：提醒 / 今日提醒 / 今日待办提醒 / 有什么要处理 / 今天要处理什么
  if (/^(今日提醒|今天提醒|有什么要处理|今天有什么(?:要|需要)处理|今天要处理(?:些)?什么|待办提醒|提醒今日|今天要办什么)$/.test(t)) {
    return { intent: INTENTS.REMIND_LIST };
  }

  // 任务验收（C06）：验收 XX / 任务验收 XX（结构化 detail 卡 + open_task）
  const tv = t.match(/^(?:任务验收|验收|验收任务)\s+(\S.*)$/);
  if (tv) return { intent: INTENTS.TASK_ACCEPTANCE, keyword: tv[1].trim() };
  // 任务审批：审批任务 <关键字> / 审批 <关键字>（结构化 approval 结果，直接办理）
  const ta = t.match(/^(?:任务审批|审批任务|审批)\s+(\S.*)$/);
  if (ta) return { intent: 'TASK_APPROVE', keyword: ta[1].trim() };
  // 任务接单：接单 <关键字>（结构化 approval/result）
  const tac = t.match(/^(?:接单|领取任务)\s+(\S.*)$/);
  if (tac) return { intent: 'TASK_ACCEPT', keyword: tac[1].trim() };
  // 岗位工作台
  if (/^(工作台|我的首页|首页|仪表盘|控制台|dashboard|我的工作台)$/i.test(t)) return { intent: INTENTS.DASHBOARD };
  if (/^(我的逾期|逾期任务|到期任务|我的到期|快到期|逾期)$/.test(t)) return { intent: INTENTS.LIST_OVERDUE };

  // 项目进度（含最近日报汇总）：项目进度 XX / XX 进展怎么样
  // 群总结：总结一下 / 总结下面 / 群总结 / 帮我总结 …（可换行带正文）
  const gs = t.match(/^(?:帮我)?(?:总结一下|总结下面|总结一下下面|群总结|总结)(?:一下)?(?:下面的?讨论|下面的?内容)?\s*[：:]?\s*([\s\S]*)$/);
  if (gs) return { intent: INTENTS.GROUP_SUMMARY, content: (gs[1] || '').trim() };

  // 早会纪要派单：早会纪要 / 会议纪要 / 早会总结 / 元宝 早会 … + 日期 + 正文
  const mm = t.match(/^(?:早会纪要|会议纪要|早会总结|会议总结|纪要派单|元宝\s*早会)\s*[：:]?\s*([\s\S]*)$/);
  if (mm) {
    const rest = mm[1] || '';
    const dm = rest.match(/(\d{4}-\d{1,2}-\d{1,2})/);
    const bizDate = dm ? dm[1] : '';
    const content = dm ? rest.replace(dm[0], '').trim() : rest.trim();
    return { intent: INTENTS.MEETING_MINUTES, bizDate, content };
  }

  const pp = t.match(/^(?:项目进度|进度查询|看进度|项目进展)\s*[：:]?\s*(\S.*)$/);
  if (pp) return { intent: INTENTS.PROJECT_PROGRESS, keyword: pp[1].trim() };
  const pp2 = t.match(/^(\S+?)\s*(?:那个项目)?\s*(?:进展|进度)\s*(?:怎么|如何|怎么样|情况)?[?？]?$/);
  if (pp2 && pp2[1].length <= 15) return { intent: INTENTS.PROJECT_PROGRESS, keyword: pp2[1].trim() };

  // 交接包：交接 XX [给 商务/技术/财务]
  const ho = t.match(/^(?:交接包|交接)\s+(\S+?)(?:\s*(?:给|交)\s*(商务|技术|研发|财务|业务))?$/);
  if (ho) return { intent: INTENTS.HANDOFF, keyword: ho[1].trim(), target: ho[2] || '' };

  // 提交日报：日报 <内容> / 写日报 <内容> / 今日进展 <内容>
  const dr = t.match(/^(?:日报|写日报|提交日报|今日进展|今日日报|汇报)\s*[：:]?\s*([\s\S]+)$/);
  if (dr) return { intent: INTENTS.DAILY_REPORT, content: dr[1].trim() };

  // 规则迭代
  if (/^(规则建议列表|待审建议|规则建议待审)$/.test(t)) return { intent: INTENTS.RULE_LIST };
  const rs = t.match(/^(?:规则建议|优化建议|提规则建议|建议规则)\s*[：:]?\s*([\s\S]+)$/);
  if (rs) return { intent: INTENTS.RULE_SUGGEST, text: rs[1].trim() };
  const ra = t.match(/^(?:采纳建议|采纳规则建议)\s+(\S.*)$/);
  if (ra) return { intent: INTENTS.RULE_ADOPT, keyword: ra[1].trim() };
  const rr = t.match(/^(?:驳回建议|驳回规则建议)\s+(\S.*?)(?:\s*原因[：:]\s*(.+))?$/s);
  if (rr) return { intent: INTENTS.RULE_REJECT, keyword: rr[1].trim(), reason: (rr[2] || '').trim() };
  const rtempOff = t.match(/^临时规则\s*(?:关闭|停用|取消)$/);
  if (rtempOff) return { intent: INTENTS.RULE_TEMP, action: 'off' };
  const rtemp = t.match(/^(?:临时规则|启用临时规则)\s*(?:开启|启用)?\s*[：:]?\s*([\s\S]+)$/);
  if (rtemp) return { intent: INTENTS.RULE_TEMP, action: 'on', text: rtemp[1].trim() };
  const rf = t.match(/^(?:固化规则|规则固化|写入固化规则)\s*[：:]?\s*([\s\S]+)$/);
  if (rf) return { intent: INTENTS.RULE_FREEZE, text: rf[1].trim() };

  // 通知策略
  if (/^通知策略$/.test(t)) return { intent: INTENTS.NOTIFY_POLICY, action: '' };
  let npo = t.match(/^通知策略\s*(启用|停用|开启|关闭)$/);
  if (npo) return { intent: INTENTS.NOTIFY_POLICY, action: /启用|开启/.test(npo[1]) ? 'enable' : 'disable' };
  npo = t.match(/^通知策略\s*汇总\s*(\d{1,2}:\d{2})$/);
  if (npo) return { intent: INTENTS.NOTIFY_POLICY, action: 'summary', value: npo[1].padStart(5, '0') };
  npo = t.match(/^通知策略\s*免打扰\s*(\d{1,2}:\d{2}-\d{1,2}:\d{2})$/);
  if (npo) return { intent: INTENTS.NOTIFY_POLICY, action: 'quiet', value: npo[1] };

  // 财务协作（§5.8）
  const fq = t.match(/^(待开票|待收款|合同核对|资料缺项)$/);
  if (fq) return { intent: INTENTS.FINANCE_QUEUE, which: fq[1] };
  const fl = t.match(/^(?:财务台账|财务记录|看财务)\s*[：:]?\s*(\S.*)?$/);
  if (fl) return { intent: INTENTS.FINANCE_LEDGER, keyword: (fl[1] || '').trim() };
  const fi = t.match(/^(?:登记开票|开票)\s+(\S+)\s*(?:票号[：:]?\s*(\S+))?$/);
  if (fi) return { intent: INTENTS.FINANCE_INVOICE, keyword: fi[1].trim(), invoiceNo: fi[2] || '' };
  const frv = t.match(/^(?:确认收款|收款)\s+(\S+)$/);
  if (frv) return { intent: INTENTS.FINANCE_RECEIVE, keyword: frv[1].trim() };
  const fr = t.match(/^(?:登记合同|财务登记|登记财务)\s+(\S+)([\s\S]*)$/);
  if (fr) {
    const rest = fr[2] || '';
    const g = (re) => { const m = rest.match(re); return m ? m[1].trim() : ''; };
    return {
      intent: INTENTS.FINANCE_RECORD,
      keyword: fr[1].trim(),
      customer: g(/客户[：:]\s*([^\s｜|]+)/),
      contractNo: g(/合同号?[：:]\s*(\S+)/),
      amount: g(/金额[：:]\s*([\d.,]+\s*万?元?)/),
      taxNo: g(/税号[：:]\s*(\S+)/),
      paymentTerms: g(/账期[：:]\s*([^\s｜|]+)/),
      node: g(/节点[：:]\s*([^｜|]+?)(?=客户|合同|金额|税号|账期|$)/),
      note: g(/备注[：:]\s*(.+)$/),
    };
  }

  // 知识库提报审核
  if (/^(待审资料|待审知识|知识库待审|资料待审)$/.test(t)) return { intent: INTENTS.KB_REVIEW_LIST };
  const kba = t.match(/^(?:审核资料通过|资料通过|通过资料)\s+(\S.*)$/);
  if (kba) return { intent: INTENTS.KB_APPROVE, keyword: kba[1].trim() };
  const kbr = t.match(/^(?:审核资料驳回|资料驳回|驳回资料)\s+(\S.*?)(?:\s*原因[：:]\s*(.+))?$/s);
  if (kbr) return { intent: INTENTS.KB_REJECT, keyword: kbr[1].trim(), reason: (kbr[2] || '').trim() };
  const kbs = t.match(/^(?:提报资料|资料提报|登记资料|提交资料)\s*[：:]?\s*(.+)$/s);
  if (kbs) {
    const raw = kbs[1].trim();
    // 解析 fileName 链接： 说明：
    const linkM = raw.match(/链接[：:]\s*(\S+)/);
    const descM = raw.match(/说明[：:]\s*(.+)$/s);
    const fileName = raw.split(/\s+/)[0] && raw.split(/\s+/)[0] !== '' ? raw.replace(/链接[：:].*$/s, '').replace(/说明[：:].*$/s, '').trim() : '';
    return {
      intent: INTENTS.KB_SUBMIT,
      fileName,
      link: linkM ? linkM[1] : '',
      description: descM ? descM[1].trim() : '',
    };
  }

  // 商机录入 / 跟进
  if (/^(新增商机|录入商机|建商机|新建商机)$/.test(t)) return { intent: INTENTS.OPP_CREATE, customer: '' };
  const oc = t.match(/^(?:新增商机|录入商机|建商机|新建商机)\s+([\s\S]+)$/);
  if (oc) {
    const rest = oc[1];
    const g = (re) => { const m = rest.match(re); return m ? m[1].trim() : ''; };
    // 客户名可能含空格（如「验收B TEST公司」）：取到下一个字段标签前，而非按空白截断（B05/B06）
    // 标签值本身可能出现位置靠后，用非贪婪 + 前瞻断言下个标签/分隔符/结尾
    const customerField = g(/客户[：:]\s*([\s\S]+?)(?=\s*(?:名称|行业|来源|联系人|金额|落地|阶段|业务类型|类别|审核人|审核|｜|\||$))/);
    // 金额：支持 万/万元/元/块/k/K/亿（B01：不再只取数字丢掉「万」导致差 10000 倍）
    const amountYuan = parseYuanWan(g(/金额[：:]\s*([^\s｜|]+)/));
    // 「直接建档」明确授权（§5）：管理员强确认或不提供编号时仍按草稿；这里仅识别显式意图
    const direct = /直接建档|立即建档|马上建档/.test(rest);
    return {
      intent: INTENTS.OPP_CREATE,
      customer: customerField || rest.split(/\s+/)[0],
      name: g(/名称[：:]\s*([^｜|]+?)(?=客户|行业|来源|联系人|金额|$)/),
      industry: g(/行业[：:]\s*([^\s｜|]+)/),
      businessType: g(/(?:业务类型|类别)[：:]\s*([^\s｜|]+)/) || g(/行业[：:]\s*([^\s｜|]+)/),
      source: g(/来源[：:]\s*([^\s｜|]+)/),
      contact: g(/联系人[：:]\s*([^\s｜|]+)/),
      amountYuan,
      closeDate: g(/落地[：:]\s*(\d{4}-\d{1,2}-\d{1,2})/),
      stage: g(/阶段[：:]\s*([^\s｜|]+)/),
      approverName: g(/审核人[：:]\s*([^\s｜|]+)/) || g(/审核[：:]\s*([^\s｜|]+)/),
      direct,
    };
  }
  const of = t.match(/^(?:跟进|商机跟进|记录跟进)\s+(\S+)\s*(?:内容[：:])?\s*([\s\S]*)$/);
  if (of) return { intent: INTENTS.OPP_FOLLOW, keyword: of[1].trim(), text: (of[2] || '').trim() };
  // 改商机字段 / 下一步 / 跟进日期 / 阶段：走 AI 提案（先回显再确认）
  // 形如「改商机 <客户> 下一步：… 跟进：2026-12-01 阶段：方案阶段 金额：20万」
  const ou = t.match(/^(?:改商机|更新商机|修改商机|商机更新|改进商机)\s+([\s\S]+)$/);
  if (ou) {
    // 关键（§五 先回显覆盖旧规则）：即便用户在本条里带了「确认执行/直接执行」，
    // 也仍只生成提案并回显差异，第二次明确确认才执行。这里剥离这些词以免污染客户名。
    const rest = ou[1].replace(/\s*(?:确认执行|直接执行|马上执行|立即执行|确认)\s*$/g, '').trim();
    const g = (re) => { const m = rest.match(re); return m ? m[1].trim() : ''; };
    const keyword = g(/^(\S+?)(?=\s*(?:下一步|跟进|阶段|金额|类别|来源|名称|需求|预计|预算|风险|竞争|丢单|备注|｜|\||$))/);
    const changes = [];
    const nextStep = g(/(?:下一步|下步)[：:]\s*([^｜|]+?)(?=\s*(?:跟进|阶段|金额|类别|来源|名称|需求|预计|预算|风险|竞争|丢单|备注|｜|\||$))/);
    if (nextStep) changes.push({ key: 'nextStep', raw: nextStep });
    const followup = g(/(?:跟进|下次跟进|跟进日期|下次跟进日期)[：:]\s*(\d{4}-\d{1,2}-\d{1,2}(?:[ T]\d{1,2}:\d{2})?)/);
    if (followup) changes.push({ key: 'nextFollowupAt', raw: followup });
    const stageRaw = g(/阶段[：:]\s*([^\s｜|]+)/);
    if (stageRaw) changes.push({ key: 'stage', raw: stageRaw });
    const amountRaw = g(/(?:金额|预估金额|商机金额)[：:]\s*([^\s｜|]+)/);
    if (amountRaw) changes.push({ key: 'amount', raw: parseYuanWan(amountRaw) });
    const demand = g(/需求[：:]\s*([^｜|]+?)(?=\s*(?:下一步|跟进|阶段|金额|类别|来源|名称|预计|预算|风险|竞争|丢单|备注|｜|\||$))/);
    if (demand) changes.push({ key: 'requirementSummary', raw: demand });
    return { intent: INTENTS.OPP_UPDATE, keyword: keyword || rest.split(/\s+/)[0], changes };
  }
  const ov = t.match(/^(?:商机详情|看商机|商机卡)\s+(\S.*)$/);
  if (ov) return { intent: INTENTS.OPP_FOLLOW, keyword: ov[1].trim(), text: '' };
  const kb = t.match(/^(?:知识库|查资料|检索|查案例|历史案例)\s*[：:]?\s*(.+)$/);
  if (kb) return { intent: INTENTS.KB_SEARCH, keyword: kb[1].trim() };

  // 组织架构 / 岗位职责 / 制度规则
  if (/组织架构|部门设置|人员名单|有哪些人|团队构成|谁负责什么|岗位说明书/.test(t)) {
    return { intent: INTENTS.ORG_INFO };
  }
  const roleM = t.match(/(企业负责人|管理员|高级合伙人|合伙人|业务专员|方案工程师|研发工程师|商务专员|财务经理|管理员甲|外部合伙人|方案工程师示例|研发工程师示例|管理员乙|商务专员示例|财务专员示例)/);
  if (roleM && /职责|权限|负责什么|做什么|能看|能干|岗位/.test(t)) {
    return { intent: INTENTS.ORG_INFO, keyword: roleM[1] };
  }
  if (/命名规则|编号规则|项目编号怎么|六项必填|信息收集|日报机制|规则迭代|任务到期|逾期规则|权限约束|低耗规则/.test(t)) {
    return { intent: INTENTS.ORG_INFO, keyword: t };
  }

  // 立项：立项 客户 业务类型 车间 需求 来源 日期
  if (/^立项\s/.test(t)) {
    const body = t.replace(/^立项\s+/, '');
    // 结构化优先（B05）：若含「客户：」「业务类型：」等标签 → 按键值解析，
    // 这样客户名/需求可含空格，不受空格切分错位影响。
    if (/客户[：:]|业务类型[：:]|车间[：:]|需求[：:]|来源[：:]|交付[：:]|日期[：:]/.test(body)) {
      const g = (re) => { const m = body.match(re); return m ? m[1].trim() : ''; };
      const customer = g(/客户[：:]\s*([\s\S]+?)(?=\s*(?:业务类型|车间|需求|来源|交付|日期|｜|\||$))/);
      const deliveryRaw = g(/交付[：:]\s*([^\s｜|]+)/) || g(/日期[：:]\s*([^\s｜|]+)/);
      return {
        intent: INTENTS.CREATE_PROJECT,
        customer,
        businessType: g(/业务类型[：:]\s*([^\s｜|]+)/),
        workshop: g(/车间[：:]\s*([\s\S]+?)(?=\s*(?:需求|来源|交付|日期|｜|\||$))/),
        requirement: g(/需求[：:]\s*([\s\S]+?)(?=\s*(?:来源|交付|日期|｜|\||$))/),
        source: g(/来源[：:]\s*([^\s｜|]+)/),
        deliveryDate: deliveryRaw,
      };
    }
    // 旧空格格式回退：末 5 段视为固定的 业务类型/车间/需求/来源/日期，
    // 其余前若干段合并为 customer（因客户名可能含空格而字段本身单段）；保留原样以便兼容。
    const p = body.split(/\s+/).filter(Boolean);
    if (p.length <= 1) {
      return { intent: INTENTS.CREATE_PROJECT, customer: p[0] || '' };
    }
    const tail = p.slice(Math.max(0, p.length - 5)); // [业务类型,车间,需求,来源,日期]
    const customer = p.slice(0, Math.max(1, p.length - 5)).join(' ');
    return {
      intent: INTENTS.CREATE_PROJECT,
      customer,
      businessType: tail[0],
      workshop: tail[1],
      requirement: tail[2],
      source: tail[3],
      deliveryDate: tail[4],
    };
  }

  // 推进阶段：XX 进入 方案编制 / XX 开始做方案
  if (/进入|开始做|推进到|转给/.test(t) && /方案|报价|谈判|收集|交付/.test(t)) {
    const m = t.match(/^(.+?)\s*(?:进入|开始做|推进到|转给)\s*(.+?)$/);
    if (m) return { intent: INTENTS.ADVANCE_STAGE, keyword: m[1].trim(), stage: m[2].trim() };
  }

  // 提交方案：提交方案 <项目> 技术：xxx 商务：xxx
  const sp = t.match(/^(?:提交方案|交方案|方案提交)\s+(\S+?)\s*(?:技术|技术摘要)[：:]\s*(.*?)\s*(?:商务|商务摘要)[：:]\s*(.+)$/s);
  if (sp) return { intent: INTENTS.SUBMIT_PROPOSAL, keyword: sp[1].trim(), technical: sp[2].trim(), estimate: sp[3].trim() };

  // 审核通过：审核通过 <项目>
  const ap = t.match(/^审核通过\s+(\S.*)$/);
  if (ap) return { intent: INTENTS.REVIEW_DECIDE, decision: 'approve', keyword: ap[1].trim() };

  // 退回：退回 <项目> 原因：xxx
  const rv = t.match(/^(?:退回|驳回)\s+(\S.*?)(?:\s*原因[：:]\s*(.+))?$/s);
  if (rv) return { intent: INTENTS.REVIEW_DECIDE, decision: 'return', keyword: rv[1].trim(), reason: (rv[2] || '').trim() };

  if (/^(已跟进|跟进|跟了|问了|联系了)\s*\S/.test(t)) {
    const keyword = t.replace(/^(已跟进|跟进|跟了|问了|联系了)\s*/, '').trim();
    return { intent: INTENTS.MARK_FOLLOWED, keyword };
  }

  if (/^(记一下|记录一下|追加|补充)\s/.test(t)) {
    const m = t.match(/^(?:记一下|记录一下|追加|补充)\s+(.+?)\s*[:：\s]\s*(.+)$/);
    if (m) return { intent: INTENTS.ADD_NOTE, keyword: m[1].trim(), note: m[2].trim() };
  }

  if (/改到|改成|进入|变更为|更新为/.test(t)) {
    const m = t.match(/^(.+?)\s*(?:改到|改成|进入|变更为|更新为)\s*(.+?)$/);
    if (m) return { intent: INTENTS.CHANGE_STAGE, keyword: m[1].trim(), stage: m[2].trim() };
  }

  // 停滞类：必须在"商机"判断之前，且要能识别"好久没动/没动静"这类说法
  if (/停滞|未跟进|没跟进|多久没|几天没|没动|没动静|没进展|很久没|好久没/.test(t)) {
    return { intent: INTENTS.LIST_STALLED };
  }

  // 「项目 <关键词>」→ 按项目名查（turn 层会规范化为这个格式）
  const pq = t.match(/^项目\s+(\S.*)$/);
  if (pq) return { intent: INTENTS.LIST_PROJECTS, keyword: pq[1].trim() };

  // 「XX 那个项目 / XX 的项目」→ 按客户名查项目（必须放在 isShort 通用判断之前）
  const pm = t.match(/^(.+?)\s*(?:那个|这个)?\s*项目/);
  if (pm && pm[1] && pm[1].length <= 20 && !/商机/.test(t)) {
    const kw = pm[1].replace(/^(查查|查一下|查下|看看|帮我看看|查|看|帮我|项目)+/, '').replace(/^(那个|这个)|(?:那个|这个)$/g, '').trim();
    return { intent: INTENTS.LIST_PROJECTS, keyword: kw };
  }

  // ⚠️ 只在「句子很短且只含一个关键词」时才走规则，避免误吞模糊说法
  const isShort = t.length <= 12;
  if (isShort && /项目/.test(t) && !/商机/.test(t)) return { intent: INTENTS.LIST_PROJECTS };
  if (isShort && /商机|机会|案子|线索/.test(t)) return { intent: INTENTS.LIST_OPPORTUNITIES };

  return null;
}

// ============================================================
// 聊天转待办流程
// ============================================================

/**
 * 返回 null 表示「不归我管，继续走普通路由」
 * 返回字符串表示「已处理，直接回复」
 */
async function handleTodoFlow(user, userid, text, { chatid = '', chattype = 'single' } = {}) {
  const t = text.trim();

  if (!isFullRelease() && /^(确认日报|确认导入|开始导入|导入吧)$/.test(t)) {
    return FEATURE_DISABLED_MESSAGE;
  }

  // ⓪a 日报确认（优先于待办确认，避免"确认"歧义）
  if (/^确认日报$/.test(t)) {
    const p = takeDailyPending(userid);
    if (!p) return '⚠️ 没有待确认的日报（可能已归档或超时）。请重新发「日报 <内容>」。';
    const rec = archiveReport({ user, report: p.report, project: p.project });
    clearDailyPending(userid);
    let msg = renderArchiveReceipt(rec);
    if (rec.blockers.length) {
      msg += '\n\n⚠️ 日报记录了阻塞/风险，已归档，建议同步负责人与管理员管理员甲。';
    }
    return msg;
  }
  if (/^(取消日报|不记了)$/.test(t)) {
    clearDailyPending(userid);
    return '已取消日报，未归档。';
  }

  // ⓪ Excel 导入确认（优先，避免和待办确认混淆）
  if (/^(确认导入|开始导入|导入吧)$/.test(t)) {
    let excel;
    try {
      excel = await loadExcel();
    } catch {
      return '⚠️ Excel 导入功能未启用（服务器未安装 xlsx 依赖），请联系管理员。';
    }
    const p = excel.takeImport(userid, { chatid });
    if (!p) return '⚠️ 没有待导入的文件（可能已导入或超时）。请重新发一次 Excel。';
    const result = await excel.doImport(user, p.kind, p.good);
    // takeImport 取出即置 confirmed；幂等由 file_imports.status 保证
    return excel.renderImportResult(p.kind, result, { batchId: p.batchId });
  }

  // ① 确认建任务
  if (/^(确认建任务|确认|建任务|就这样建|都建上)$/.test(t)) {
    // ①a 商机字段修改提案优先（「改商机」→ 回显提案 → 回「确认」→ confirmProposal 执行）
    const oppPend = peekOppProposal(userid);
    if (oppPend) {
      takeOppProposal(userid);
      return await execOppProposalConfirm(user, oppPend);
    }
    // ①b 商机接入待确认草稿（「新增商机」后回「确认」→ confirmIntake 发号建档）
    const intakePend = takeIntakePending(userid);
    if (intakePend) {
      if (intakePend.submitOnly) {
        const submitted = submitOpportunityIntakeForApproval(user, intakePend.draftId, {
          expectedRevision: intakePend.revision,
        });
        if (!submitted.ok) {
          stashIntakePending(userid, intakePend);
          return `⚠️ 提交审核未完成（${submitted.code || '未知'}）：${submitted.message || '请稍后重试'}`;
        }
        clearIntakePending(userid);
        return `✅ 已提交审核\n\n审核人：**${submitted.approverName || submitted.approverUserid || '审核人'}**\n审核通过后才会正式建档；审核结果会通过机器人通知你。`;
      }
      const r = await confirmOpportunityIntake(user, intakePend.draftId, {
        revision: intakePend.revision, requestId: intakePend.requestId,
      });
      if (r.ok) {
        clearIntakePending(userid);
        return `✅ 商机已建档\n\n编号：**${r.number}**` + (r.replayed ? '\n（重放：同一请求，未重复发号）' : '');
      }
      if (r.code === 'CATEGORY_REQUIRED') {
        // 草稿回 READY，保留待补类别（可再补业务类型后重新发起）
        clearIntakePending(userid);
        return `⚠️ 商机类别未识别/未确认，暂不发号建档。请补充业务类型（类别）后重新「新增商机」。`;
      }
      if (r.code === 'REMOTE_FAILED' || r.code === 'REMOTE_UNKNOWN') {
        // 留待重试（同 requestId 幂等，不会重复发号）
        stashIntakePending(userid, intakePend);
        return `⚠️ 建档未完成：已发号 ${r.number || ''}，但写 Twenty 失败（${r.code}）。请回复「确认」重试（同请求幂等，不会重复发号）。`;
      }
      clearIntakePending(userid);
      return `⚠️ 建档未完成（${r.code || '未知'}）：${r.message || ''}`;
    }
    if (!isFullRelease()) return FEATURE_DISABLED_MESSAGE;
    const items = takePending(userid);
    if (!items) {
      return '⚠️ 没有待确认的待办清单（可能已确认过或超时了）。可以重新发一次聊天内容。';
    }
    const result = await commitTodos(user, items);
    clearPending(userid);
    return renderCommitResult(result);
  }

  // ①c 显式确认「确认这份修改」→ 执行当前商机字段提案
  if (/^(确认这份修改|确认修改|确认执行这份修改|确认这份提案)$/.test(t)) {
    const oppPend = takeOppProposal(userid);
    if (oppPend) return await execOppProposalConfirm(user, oppPend);
    // 无待生效提案 → 继续（可能落到对话层）
  }

  // ①d 商机草稿补全/修改（fill_draft / edit_draft）
  //   - 有 pending 草稿且说「补全/设置负责人/金额改成」→ 就地更新草稿并回三段卡
  {
    const intakePend = peekIntakePending(userid);
    const isFill = /补全|设置?负责人|指定负责人/.test(t);
    const editM = t.match(/^金额[：:]?\s*(?:改成|改为|变为|调整为|更新为|是)?\s*(.+)$/) || t.match(/^(?:联系人|落地|落地日|来源)[：:]?\s*(?:改成|改为|是)?\s*(.+)$/);
    if (intakePend && (isFill || editM)) {
      const cmd = { draftId: intakePend.draftId, _ctx: { chatid, chattype } };
      if (isFill) {
        const nmMatch = t.match(/([一-龥]{2,4})\s*(?:负责|做负责人|当负责人)/);
        const nm = nmMatch ? nmMatch[1] : null;
        if (nm) cmd.maintenanceName = nm;
      }
      if (editM) {
        const mAmt = t.match(/金额[：:]?\s*(?:改成|改为|变为|调整为|更新为|是)?\s*(.+)$/);
        if (mAmt) cmd.amountYuan = parseYuanWan(mAmt[1]);
        const mContact = t.match(/联系人[：:]?\s*(?:改成|改为|是)?\s*(.+)$/);
        if (mContact) cmd.contact = mContact[1].trim();
        const mClose = t.match(/(?:落地日|落地)[：:]?\s*(?:改成|改为|是)?\s*(\d{4}-\d{1,2}-\d{1,2})/);
        if (mClose) cmd.closeDate = mClose[1];
        if (!cmd.amountYuan && !cmd.contact && !cmd.closeDate) {
          return renderIntakeDraftCard(user, intakePend.draftId, { chatid });
        }
      }
      const out = isFill
        ? await execOppIntakeFill(user, cmd)
        : await execOppIntakeEdit(user, cmd);
      // 结构化结果直接返回；字符串走适配
      if (isBotResponse(out)) return out;
      return legacyTextAdapter(out);
    }
  }

  // ② 取消（仅当确实有待办/导入待确认时才拦截；否则交给对话层处理项目确认取消）
  if (/^(取消|算了|不建了|先不建|取消导入)$/.test(t)) {
    // ②a 商机字段修改提案取消
    const oppPend = takeOppProposal(userid);
    if (oppPend) {
      return '已取消，本次商机修改提案未执行，正式记录未变更。';
    }
    // ②b 商机接入待确认草稿取消
    const intakePend = takeIntakePending(userid);
    if (intakePend) {
      clearIntakePending(userid);
      return '已取消，本次商机建档草稿未建档，未发号。';
    }
    const items = takePending(userid);
    let imp = null;
    try {
      const excel = await loadExcel();
      imp = excel.takeImport(userid, { chatid });
      if (imp) excel.clearImport(userid, { batchId: imp.batchId });
    } catch {
      /* excel 未启用，忽略 */
    }
    if (!items && !imp) {
      // 没有待办/导入待取消 → 返回 null，交由对话层（可取消立项确认）
      return null;
    }
    clearPending(userid);
    if (imp) return '已取消导入，没有写入任何数据。';
    return items ? '已取消，没有建任何任务。' : '没有待确认的清单。';
  }

  // ③ 显式整理：说「整理待办」开头，后面跟内容
  const explicit = t.match(/^(?:整理待办|提取待办|转待办|从聊天整理)\s*[：:]?\s*([\s\S]+)$/);
  if (explicit) {
    if (!isFullRelease()) return FEATURE_DISABLED_MESSAGE;
    return await doExtract(userid, explicit[1]);
  }

  // ④ 隐式：内容是明显的一段聊天记录（很长 + 有多个"XX："发言格式）
  const looksLikeChat =
    t.length >= 40 &&
    (t.match(/[:：]/g) || []).length >= 2 &&
    /[\n]/.test(t);
  if (looksLikeChat) {
    if (!isFullRelease()) return FEATURE_DISABLED_MESSAGE;
    return await doExtract(userid, t);
  }

  return null;
}

async function doExtract(userid, content) {
  if (!config.llm.ready) {
    return '⚠️ 未配置 LLM，暂时无法提取待办。';
  }
  if (content.trim().length < 10) {
    return '内容太短，没东西可提取。至少贴几行聊天记录。';
  }

  try {
    const items = await extractTodos(content);
    if (!items.length) {
      return '这段内容里没看出要做的事。如果确实有，可以说「整理待办：」再把内容发一次。';
    }
    stashPending(userid, items);
    return renderPreview(items);
  } catch (err) {
    return `提取失败：${err.message}`;
  }
}

// ============================================================
// Excel 导入流程
// ============================================================

/**
 * 处理收到的 Excel 文件（C16）：结构化确认卡 + 持久化暂存。
 * @param {object} user
 * @param {string} userid
 * @param {string} filename
 * @param {Buffer} buffer
 * @param {{chatid?:string, messageId?:string}} [ctx] 会话/消息绑定（缺省用 userid 兜底，兼容旧调用）
 */
export async function handleFile(user, userid, filename, buffer, ctx = {}) {
  const chatid = ctx.chatid || '';
  const messageId = ctx.messageId || ctx.message_id || '';
  if (!/\.(xlsx|xls|csv|pdf|docx|doc)$/i.test(filename)) {
    return `只支持 Excel/PDF/Word 文件（.xlsx / .xls / .csv / .pdf / .docx / .doc），收到的是「${filename}」。`;
  }
  if (/\.(pdf|docx|doc)$/i.test(filename)) {
    return legacyTextAdapter(`📄 已收到合同/文档「${filename}」（${buffer?.length || 0} bytes）。当前为模拟上传通道：文件已接收，但尚未绑定合同记录；请由合同登记流程选择该文件后再核验。`);
  }

  let excel;
  try {
    excel = await loadExcel();
  } catch {
    return '⚠️ Excel 导入功能未启用（服务器未安装 xlsx 依赖），请联系管理员。';
  }

  try {
    const { kind, rows } = excel.parseWorkbook(buffer);
    const check = excel.precheck(kind, rows);

    if (!check.good.length) {
      let msg = `⚠️ **${filename}** 里没有可导入的数据。\n\n`;
      check.bad.slice(0, 5).forEach((b) => {
        msg += `· 第 ${b.lineNo} 行：${b.reason}\n`;
      });
      return legacyTextAdapter(msg);
    }

    // ① 持久化暂存（file_imports 表，按 userid+chatid+message 绑定，重启不丢；不同会话互不覆盖）
    const batchId = excel.stashImport(userid, {
      kind, good: check.good, bad: check.bad, duplicate: [], filename, chatid, messageId,
    });
    // ② 生成错误清单 artifact（有错误行时；错误清单下载入口指向该产物）
    if (check.bad.length) {
      excel.createErrorListArtifact(batchId, filename, kind, check.bad, user?.userid || userid);
    }
    // ③ 结构化确认卡（BotResponse detail，awaiting_confirmation）
    return excel.renderPreviewCard(kind, { good: check.good, bad: check.bad, duplicate: [] }, filename, { batchId });
  } catch (err) {
    return `文件解析失败：${err.message}\n\n请确认是标准 Excel 文件，且第一行是表头。`;
  }
}

// ============================================================
// 主流程
// ============================================================

async function execute(user, cmd) {
  if (!isBotIntentAllowed(cmd.intent)) return FEATURE_DISABLED_MESSAGE;
  switch (cmd.intent) {
    case 'greet':
      return `你好，**${user.name}**（${user.roleName}）。\n\n${isFullRelease() ? HELP_TEXT : CRM_HELP_TEXT}`;
    case 'ping':
      return `pong ✅ 小新在线（${user.name} / ${user.roleName}）`;
    case INTENTS.HELP:
      return isFullRelease() ? HELP_TEXT : CRM_HELP_TEXT;
    case INTENTS.LIST_OPPORTUNITIES:
      return execListOpportunities(user);
    case INTENTS.LIST_PROJECTS:
      return execListProjects(user, cmd.keyword);
    case INTENTS.LIST_STALLED:
      return execListStalled(user);
    case INTENTS.MARK_FOLLOWED:
      return execMarkFollowed(user, cmd.keyword);
    case INTENTS.CHANGE_STAGE:
      return execChangeStage(user, cmd.keyword, cmd.stage);
    case INTENTS.ADD_NOTE:
      return execAddNote(user, cmd.keyword, cmd.note);
    case INTENTS.LIST_TASKS:
      return execListTasks(user);
    case INTENTS.LIST_OVERDUE:
      return execListOverdue(user);
    case INTENTS.SUBMIT_PROPOSAL:
      return execSubmitProposal(user, cmd);
    case INTENTS.REVIEW_DECIDE:
      return execReviewDecide(user, cmd);
    case INTENTS.DAILY_REPORT:
      return execDailyReport(user, user.userid, cmd.content);
    case INTENTS.PROJECT_PROGRESS:
      return execProjectProgress(user, cmd.keyword);
    case INTENTS.HANDOFF:
      return execHandoff(user, cmd);
    case INTENTS.KB_SUBMIT:
      return execKbSubmit(user, cmd);
    case INTENTS.KB_REVIEW_LIST:
      return execKbReviewList(user);
    case INTENTS.KB_APPROVE:
      return execKbReview(user, { ...cmd, decision: 'approve' });
    case INTENTS.KB_REJECT:
      return execKbReview(user, { ...cmd, decision: 'return' });
    case INTENTS.RULE_SUGGEST:
      return execRuleSuggest(user, cmd);
    case INTENTS.RULE_LIST:
      return execRuleList(user);
    case INTENTS.RULE_ADOPT:
      return execRuleReview(user, { ...cmd, decision: 'adopt' });
    case INTENTS.RULE_REJECT:
      return execRuleReview(user, { ...cmd, decision: 'reject' });
    case INTENTS.RULE_TEMP:
      return execRuleTemp(user, cmd);
    case INTENTS.RULE_FREEZE:
      return execRuleFreeze(user, cmd);
    case INTENTS.NOTIFY_POLICY:
      return execNotifyPolicy(user, cmd);
    case INTENTS.FINANCE_RECORD:
      return execFinanceRecord(user, cmd);
    case INTENTS.FINANCE_INVOICE:
      return execFinanceInvoice(user, cmd);
    case INTENTS.FINANCE_RECEIVE:
      return execFinanceReceive(user, cmd);
    case INTENTS.FINANCE_LEDGER:
      return execFinanceLedger(user, cmd);
    case INTENTS.FINANCE_QUEUE:
      return execFinanceQueue(user, cmd);
    case INTENTS.DASHBOARD:
      return execDashboard(user);
    case INTENTS.OPP_CREATE:
      return execOppCreate(user, cmd);
    case INTENTS.OPP_FOLLOW:
      return execOppFollow(user, cmd);
    case INTENTS.OPP_UPDATE:
      return execOppUpdate(user, cmd);
    case 'TASK_APPROVE':
      return execTaskApproval(user, cmd, 'approve');
    case 'TASK_ACCEPT':
      return execTaskApproval(user, cmd, 'accept');
    case INTENTS.GROUP_SUMMARY:
      return execGroupSummary(user, cmd, cmd._ctx || {});
    case INTENTS.MEETING_MINUTES:
      return execMeetingMinutes(user, cmd, cmd._ctx || {});
    case INTENTS.CONTRACT_GATE:
      return execContractGate(user, cmd.keyword);
    case INTENTS.TASK_ACCEPTANCE:
      return execTaskAcceptance(user, cmd.keyword);
    case INTENTS.REMIND_LIST:
      return execRemindList(user);
    case 'EXPORT_FILE':
      return execExport(user, cmd.exportKind, { keyword: cmd.keyword });
    case INTENTS.CREATE_PROJECT:
      return execCreateProject(user, cmd);
    case INTENTS.ADVANCE_STAGE:
      return execAdvanceStage(user, cmd.keyword);
    case INTENTS.ORG_INFO:
      return execOrgInfo(user, cmd.keyword);
    case INTENTS.KB_SEARCH:
      return execKbSearch(user, cmd.keyword);
    default:
      return null;
  }
}

/** 查询/命令回退层：命中旧规则或 LLM 意图则执行，否则返回 null（交给对话层处理） */
async function dispatchQuery(user, text, ctx = {}) {
  let cmd = matchRule(text);
  if (!cmd && config.llm.ready) {
    const parsed = await parseIntent(text);
    if (parsed && parsed.intent !== INTENTS.UNKNOWN) cmd = parsed;
  }
  if (!cmd) return null;
  // 会话上下文透传（导出意图需 ownerUserid/chatid；不参与匹配逻辑）
  return (await execute(user, { ...cmd, _ctx: ctx })) ?? null;
}

export async function handleText({
  userid,
  content,
  chattype = 'single',
  chatid = '',
  msgid,
  msgTime,
  mode = null,
  source = 'simulation',
  requestKey = null,
  confirmationId = null,
  confirmationAction = null,
  confirmationTarget = null,
}) {
  const text = String(content ?? '').trim().replace(/商鸡/g, '商机');
  const messageLength = checkBotMessageLength(text);
  if (!messageLength.ok) return legacyTextAdapter(messageTooLongText(messageLength));

  // ⓪ 认证绑定："我是<姓名> [邮箱<xxx>]" —— 必须在身份识别之前（发信人此时尚未绑定）
  const verifyMsg = matchVerifyMessage(text);
  if (verifyMsg) {
    return legacyTextAdapter(await handleVerifyBinding(userid, verifyMsg));
  }

  // ① 身份识别
  let user;
  try {
    user = resolveUser(userid);
  } catch (err) {
    if (err instanceof Unauthorized) return legacyTextAdapter(`⛔ ${err.message}`);
    throw err;
  }

  // Navigation is a deterministic, read-only fast path. Keep it ahead of both
  // Agent and legacy mode so a model timeout or mode switch cannot hide a safe
  // workbench link the user explicitly requested.
  const navigationScopeKey = String(chattype || 'single') + ':' + String(chatid || user.userid || '') + ':' + String(user.userid);
  const {
    isMixedNavigationRequest,
    navigationRequestKind,
    navigationResponse,
  } = await import('./core/agent/navigation.js');
  const navigation = navigationRequestKind(text);
  const mixedNavigation = isMixedNavigationRequest(text);
  const mixedNavigationReply = navigation && mixedNavigation
    ? navigationResponse({
      userid: user.userid,
      user,
      chattype,
      request: navigation,
    })
    : null;
  if (navigation && !mixedNavigation) {
    const {
      dshSelectedForActor,
      recordDeterministicDshTurn,
    } = await import('./core/agent/dshEngine.js');
    const actorDshSelected = dshSelectedForActor({
      userid: user.userid,
      name: user.name,
      tenantId: 'demo',
    });
    const navigationReply = navigationResponse({
      userid: user.userid,
      user,
      chattype,
      request: navigation,
    });
    if (actorDshSelected) {
      const stableRequestKey = requestKey
        || ('nav:' + String(user.userid) + ':' + String(msgid || text));
      return recordDeterministicDshTurn({
        input: {
          requestKey: stableRequestKey,
          scopeKey: navigationScopeKey,
          actor: { ...user, tenantId: 'demo' },
          text,
          source,
          channel: { type: chattype, id: chatid || user.userid },
          messageId: msgid || null,
        },
        response: navigationReply,
        traceId: stableRequestKey,
        kind: 'navigation',
      });
    }
    return buildAgentBotResponse({
      response: navigationReply,
      meta: { requestKey: requestKey || ('nav:' + String(user.userid) + ':' + String(msgid || text)) },
    }, {
      actorUserId: user.userid,
      scopeKey: navigationScopeKey,
      chatid,
      audience: { type: chattype === 'group' ? 'group' : 'private' },
    });
  }

  let reply;

  try {
    const bypass = detectBypassAttempt(text);
    if (bypass.blocked) {
      logBypassAttempt(user, text);
      return legacyTextAdapter(
        filterOutput(
          user,
          `⛔ ${bypass.reason}\n\n固化权限规则不可通过对话修改或绕过，已记录并通知管理员管理员甲。`,
        ),
      );
    }

    // Personal notepad and explicit long-term memory are deterministic
    // user-owned operations. They do not consume a model call and remain
    // isolated by the authenticated actor plus the current conversation.
    const personalScopeKey = String(chattype || 'single') + ':' + String(chatid || user.userid || '') + ':' + String(user.userid);
    const { handlePersonalCommand } = await import('./core/agent/personalCommands.js');
    const personal = mixedNavigation
      ? null
      : await handlePersonalCommand({
        user,
        scopeKey: personalScopeKey,
        text,
        requestKey: requestKey || ('personal:' + String(user.userid) + ':' + String(msgid || text)),
      });
    if (personal) {
      const stableRequestKey = requestKey
        || 'personal:' + String(user.userid) + ':' + personalScopeKey + ':' + String(msgid || text);
      const {
        dshSelectedForActor,
        recordDeterministicDshTurn,
      } = await import('./core/agent/dshEngine.js');
      if (dshSelectedForActor({
        userid: user.userid,
        name: user.name,
        tenantId: 'demo',
      })) {
        const recorded = recordDeterministicDshTurn({
          input: {
            requestKey: stableRequestKey,
            scopeKey: personalScopeKey,
            actor: { ...user, tenantId: 'demo' },
            text,
            source,
            channel: { type: chattype, id: chatid || user.userid },
            messageId: msgid || null,
          },
          response: personal,
          traceId: stableRequestKey,
          kind: 'personal',
        });
        if (!recorded.meta?.replayed) {
          const { appendAgentMessage } = await import('./core/agent/store.js');
          appendAgentMessage({
            scopeKey: personalScopeKey,
            actorUserId: user.userid,
            role: 'user',
            content: text,
          });
          appendAgentMessage({
            scopeKey: personalScopeKey,
            actorUserId: user.userid,
            role: 'assistant',
            content: [personal.title, personal.summary].filter(Boolean).join('\n'),
          });
        }
        return buildAgentBotResponse(recorded, {
          actorUserId: user.userid,
          scopeKey: personalScopeKey,
          chatid,
          audience: { type: chattype === 'group' ? 'group' : 'private' },
        });
      }
      return runReplayableAgentTurn({
        requestKey: stableRequestKey,
        scopeKey: personalScopeKey,
        actorUserId: user.userid,
        text,
      }, async () => {
        const { appendAgentMessage } = await import('./core/agent/store.js');
        appendAgentMessage({
          scopeKey: personalScopeKey,
          actorUserId: user.userid,
          role: 'user',
          content: text,
        });
        appendAgentMessage({
          scopeKey: personalScopeKey,
          actorUserId: user.userid,
          role: 'assistant',
          content: [personal.title, personal.summary].filter(Boolean).join('\n'),
        });
        return buildAgentBotResponse({
          response: personal,
          meta: { requestKey: stableRequestKey, status: personal.status || 'ok' },
        }, {
          actorUserId: user.userid,
          scopeKey: personalScopeKey,
          chatid,
          audience: { type: chattype === 'group' ? 'group' : 'private' },
        });
      });
    }

    // D1：身份校验后默认走 Agent；显式 BOT_AGENT_MODE=legacy 才整链回退。
    const { selectMode } = await import('./core/agent/entry.js');
    if (selectMode({ actor: user, channel: 'simulation', mode }) === 'agent') {
      const { handleAgentTurn } = await import('./core/agent/turnRunner.js');
      const { dshSelectedForActor } = await import('./core/agent/dshEngine.js');
      const { executeCapability } = await import('./core/capabilities/index.js');
      const {
        isCustomerCreateRequest,
        customerNameFromCreateRequest,
        isContactCreateRequest,
        contactDetailsFromCreateRequest,
      } = await import('./core/agent/actionPhrases.js');
      const scopeKey = String(chattype || 'single') + ':' + String(chatid || user.userid || '') + ':' + String(user.userid);
      const dshOwnedTurn = dshSelectedForActor({
        userid: user.userid,
        name: user.name,
        tenantId: 'demo',
      }) && (
        !confirmationId
        || Boolean(confirmationTarget)
      );
      const { buildContext } = await import('./core/agent/context.js');
      const agentContext = buildContext({ userid: user.userid, chattype, chatid, text, scopeKey });
      if (
        !dshOwnedTurn
        && (confirmationAction === 'confirm' || /^(确认|确认添加|确认提交)$/.test(text))
      ) {
        const stableRequestKey = requestKey
          || `confirm:${user.userid}:${scopeKey}:${msgid || confirmationId || text}`;
        return runReplayableAgentTurn({
          requestKey: stableRequestKey,
          scopeKey,
          actorUserId: user.userid,
          text,
          inputSalt: `${confirmationId || 'pending'}:confirm`,
        }, async () => {
          const {
            getConfirmation,
            listPendingConfirmations,
            confirmExecution,
          } = await import('./core/agent/confirmations.js');
          const { setTraceRoute } = await import('./core/agent/trace.js');
          const { confirmationResponse } = await import('./core/agent/opportunityActions.js');
          setTraceRoute('agent');
          let pend = null;
          if (confirmationId) {
            const exact = getConfirmation(confirmationId, {
              actorUserId: user.userid,
              scopeKey,
            });
            if (!exact.ok) return legacyTextAdapter('没有找到可确认的操作。');
            pend = exact.confirmation;
          } else {
            const pendings = listPendingConfirmations(scopeKey, user.userid);
            if (pendings.length === 0) {
              return legacyTextAdapter('没有待确认操作。');
            }
            if (pendings.length > 1) {
              return agentClarificationResponse({
                title: '待确认操作不唯一',
                summary: '当前有多个待确认操作，请明确要确认哪一项。本次未执行任何操作。',
                status: 'awaiting_confirmation',
                audience: { type: chattype === 'group' ? 'group' : 'private' },
              });
            }
            [pend] = pendings;
          }
          const r = await confirmExecution({
            confirmationId: pend.id,
            actor: user,
            scopeKey,
            requestKey: stableRequestKey,
          });
          const { recordTool } = await import('./core/agent/trace.js');
          recordTool({
            name: 'agent.' + pend.capability_id + '.confirm',
            capabilityId: pend.capability_id,
            ok: r.ok,
            resultRef: r.result?.result?.twentyId || r.result?.result?.id || r.result?.id || r.result?.result?.reportId || r.result?.reportId || null,
            status: r.ok ? 'ok' : 'error',
            errorCode: r.code || null,
          });
          if (r.ok && pend.capability_id === 'CAP-031') {
            if (r.replayed) {
              const next = listPendingConfirmations(scopeKey, user.userid)
                .find((item) => item.capability_id === 'CAP-034');
              if (next) {
                return buildAgentBotResponse({
                  response: {
                    title: '待确认 · 正式建档',
                    summary: '该商机草稿已生成，继续确认后才会正式建档。',
                    status: 'awaiting_confirmation',
                  },
                  meta: { status: 'awaiting_confirmation' },
                }, {
                  actorUserId: user.userid,
                  scopeKey,
                  chatid,
                  audience: { type: chattype === 'group' ? 'group' : 'private' },
                });
              }
            }
            const d = r.result?.result || r.result || {};
            const draftId = d.draftId || d.id;
            if (draftId) {
              const { prepareConfirmation, presentConfirmation } = await import('./core/agent/confirmations.js');
              const intakeView = getIntakeView(draftId);
              const revision = intakeView.ok ? intakeView.revision : (d.revision ?? 1);
              const p2 = prepareConfirmation({
                scopeKey,
                actorUserId: user.userid,
                taskId: pend.task_id,
                taskRevision: pend.task_revision,
                capabilityId: 'CAP-034',
                payload: {
                  draftId,
                  revision,
                  requestId: 'agent-create:' + pend.id,
                },
                presentation: { summary: '正式建档 ' + draftId },
              });
              if (!p2.ok) return legacyTextAdapter(`⚠️ 无法生成正式建档确认单：${p2.message || p2.code || ''}`);
              presentConfirmation(p2.confirmationId, { actorUserId: user.userid, scopeKey });
              return buildAgentBotResponse({
                response: {
                  title: '待确认 · 正式建档',
                  summary: '商机草稿已生成，请确认后正式建档。',
                  status: 'awaiting_confirmation',
                },
                meta: { status: 'awaiting_confirmation' },
              }, {
                actorUserId: user.userid,
                scopeKey,
                chatid,
                audience: { type: chattype === 'group' ? 'group' : 'private' },
              });
            }
          }
          if (!r.ok) {
            const processing = r.code === 'IN_PROGRESS';
            const unknown = r.code === 'UNKNOWN';
            return buildAgentBotResponse({
              response: {
                kind: 'error',
                title: processing
                  ? '操作正在执行'
                  : unknown
                    ? '执行结果待核查'
                    : '执行未完成',
                summary: [
                  processing
                    ? '同一确认单正在执行，请稍后查询结果，不要重复提交。'
                    : unknown
                      ? '执行进程中断，不能直接重放写入。请按执行编号核查远端结果。'
                      : (r.message || r.result?.message || r.code || '请重新发起'),
                  r.operationKey ? `执行编号：${r.operationKey}` : '',
                ].filter(Boolean).join('\n'),
                status: processing ? 'processing' : (unknown ? 'error' : 'retryable_error'),
              },
              meta: { status: processing ? 'processing' : (unknown ? 'error' : 'retryable_error') },
            }, {
              actorUserId: user.userid,
              scopeKey,
              chatid,
              audience: { type: chattype === 'group' ? 'group' : 'private' },
            });
          }
          if (r.ok) {
            await scheduleConfirmedFollowupReminder({
              user,
              confirmation: pend,
            }).catch((error) => {
              log.warn('跟进提醒创建失败：' + String(error?.message || error));
            });
          }
          const {
            getAgentTask,
            updateAgentTask,
          } = await import('./core/agent/store.js');
          const {
            advanceActionQueue,
            isMultiActionTask,
            remainingActionCount,
          } = await import('./core/agent/actionQueue.js');
          const activeTask = getAgentTask(pend.task_id);
          let updatedResponseSummary = '';
          if (isMultiActionTask(activeTask)) {
            const updatedTask = advanceActionQueue(activeTask);
            updateAgentTask(updatedTask);
            const remaining = remainingActionCount(updatedTask);
            updatedResponseSummary = remaining
              ? `本项已确认完成。剩余 ${remaining} 项，回复“继续”处理下一项。`
              : '全部待办动作已完成。';
          } else {
            await completeAgentTask(pend.task_id);
          }
          const rendered = await confirmationResponse({
            user,
            confirmation: pend,
            executionResult: r.result,
          });
          const baseResponse = rendered || legacyTextAdapter('✅ 已确认执行');
          const response = updatedResponseSummary
            ? {
              ...baseResponse,
              summary: [baseResponse.summary, updatedResponseSummary].filter(Boolean).join('\n'),
            }
            : baseResponse;
          const { appendAgentMessage } = await import('./core/agent/store.js');
          appendAgentMessage({ scopeKey, actorUserId: user.userid, role: 'user', content: text });
          appendAgentMessage({ scopeKey, actorUserId: user.userid, role: 'assistant', content: [response.title, response.summary].filter(Boolean).join('\n') });
          return response;
        });
      }
      if (
        !dshOwnedTurn
        && (confirmationAction === 'cancel' || /^(取消|算了|不建了|先不建)$/.test(text))
      ) {
        const stableRequestKey = requestKey
          || `cancel:${user.userid}:${scopeKey}:${msgid || confirmationId || text}`;
        return runReplayableAgentTurn({
          requestKey: stableRequestKey,
          scopeKey,
          actorUserId: user.userid,
          text,
          inputSalt: `${confirmationId || 'pending'}:cancel`,
        }, async () => {
          if (!confirmationId) {
            const {
              getActiveDshRun,
              cancelDshRun,
            } = await import('./core/agent/dshRunStore.js');
            const activeRun = getActiveDshRun({
              tenant: 'demo',
              scopeKey,
              actorUserId: user.userid,
            });
            if (activeRun) {
              cancelDshRun({
                runId: activeRun.id,
                actorUserId: user.userid,
                scopeKey,
                reason: 'USER_CHAT_CANCEL',
              });
              const response = legacyTextAdapter('已取消当前智能任务，本次没有执行后续操作。');
              const { appendAgentMessage } = await import('./core/agent/store.js');
              appendAgentMessage({ scopeKey, actorUserId: user.userid, role: 'user', content: text });
              appendAgentMessage({
                scopeKey,
                actorUserId: user.userid,
                role: 'assistant',
                content: [response.title, response.summary].filter(Boolean).join('\n'),
              });
              return response;
            }
          }
          const {
            cancelConfirmation,
            listPendingConfirmations,
          } = await import('./core/agent/confirmations.js');
          const { updateAgentTask, appendAgentMessage } = await import('./core/agent/store.js');
          let cancelled = false;
          if (confirmationId) {
            const result = await cancelConfirmation({
              confirmationId,
              actor: user,
              scopeKey,
            });
            cancelled = result.ok;
            if (!result.ok) {
              const messages = {
                ALREADY_SUCCEEDED: '该操作已经执行成功，不能取消。',
                IN_PROGRESS: '该操作正在执行，暂时不能取消。',
                UNKNOWN: '该操作结果待核查，暂时不能取消。',
                EXPIRED: '该确认单已经过期，本次没有改动任何数据。',
                BAD_STATE: '该确认单已结束，本次没有改动任何数据。',
              };
              return legacyTextAdapter(messages[result.code] || '该确认单无法取消，本次没有改动任何数据。');
            }
          } else {
            const pendings = listPendingConfirmations(scopeKey, user.userid);
            if (pendings.length > 1) {
              return agentClarificationResponse({
                title: '待取消操作不唯一',
                summary: '当前有多个待确认操作，请打开对应卡片取消。本次没有取消其他操作。',
                status: 'awaiting_confirmation',
                audience: { type: chattype === 'group' ? 'group' : 'private' },
              });
            }
            if (pendings.length === 1) {
              const result = await cancelConfirmation({
                confirmationId: pendings[0].id,
                actor: user,
                scopeKey,
              });
              cancelled = result.ok;
            } else {
              const task = agentContext.activeTask;
              if (task) {
                updateAgentTask({
                  ...task,
                  status: 'cancelled',
                  revision: Number(task.revision) + 1,
                });
                cancelled = true;
              }
            }
          }
          const message = cancelled ? '已取消，本次操作未执行。' : '没有待取消的操作。';
          appendAgentMessage({ scopeKey, actorUserId: user.userid, role: 'user', content: text });
          appendAgentMessage({ scopeKey, actorUserId: user.userid, role: 'assistant', content: message });
          return legacyTextAdapter(message);
        });
      }
      const openOrdinal = text.match(/^打开(?:第)?([一二三四五1-5])条$/)?.[1];
      if (!dshOwnedTurn && openOrdinal) {
        const { recordTool, setTraceRoute } = await import('./core/agent/trace.js');
        setTraceRoute('agent');
        const ordinalMap = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5 };
        const ordinal = ordinalMap[openOrdinal] || Number(openOrdinal);
        const lastList = [...(agentContext.recentMessages || [])]
          .reverse()
          .find((message) => (
            message.role === 'assistant'
            && Boolean(objectTargetFromMessage(message.content, ordinal))
          ));
        const target = objectTargetFromMessage(lastList?.content, ordinal);
        if (target?.id || target?.name) {
          let item = null;
          let opportunity = null;
          if (target.id) {
            const matched = await executeCapability('CAP-030', user, { id: target.id });
            if (matched.ok) {
              opportunity = matched.result?.opportunity || null;
              item = opportunity;
            }
          } else {
            const matched = await executeCapability('CAP-030', user, { keyword: target.name, limit: 20 });
            const hits = matched.ok ? (matched.result?.items || []) : [];
            item = hits.find(x => x.name === target.name) || (hits.length === 1 ? hits[0] : null);
          }
          if (item?.id) {
            if (!opportunity) {
              const detail = await executeCapability('CAP-030', user, { id: item.id });
              opportunity = detail.ok ? (detail.result?.opportunity || item) : item;
            }
            const link = objectDeepLink({ objectType: 'opportunity', id: item.id });
            recordTool({
              name: 'agent.opportunity.open',
              capabilityId: 'CAP-030',
              ok: true,
              resultRef: item.id,
            });
            return buildAgentBotResponse({
              response: {
                title: '商机详情',
                summary: [
                  `商机：${opportunity.name || target.name}`,
                  opportunity.number ? `编号：${opportunity.number}` : '',
                  opportunity.company ? `客户：${opportunity.company}` : '',
                  `阶段：${opportunity.stageName || opportunity.stage || '未设置'}`,
                  opportunity.amountYuan != null ? `金额：${opportunity.amountYuan} 元` : '',
                  link ? `链接：${link.url || link.path}` : `记录ID：${item.id}`,
                ].filter(Boolean).join('\n'),
                status: 'ok',
              },
              meta: { status: 'ok' },
            }, {
              actorUserId: user.userid,
              scopeKey,
              chatid,
              audience: { type: chattype === 'group' ? 'group' : 'private' },
            });
          }
        }
        return buildAgentBotResponse({
          response: {
            title: '没有可打开的记录',
            summary: '请先查询商机列表，再回复“打开第一条”。',
            status: 'awaiting_input',
          },
          meta: { status: 'awaiting_input' },
        }, {
          actorUserId: user.userid,
          scopeKey,
          chatid,
          audience: { type: chattype === 'group' ? 'group' : 'private' },
        });
      }
      const capByIntent = { 'project.number.list': 'CAP-117', 'project.list': 'CAP-003', 'project.detail': 'CAP-004', 'opportunity.list': 'CAP-030', 'opportunity.detail': 'CAP-030', 'contact.list': 'CAP-022', 'customer.list': 'CAP-023', 'task.list': 'CAP-007', 'contract.list': 'CAP-073', 'kb.list': 'CAP-116', 'notification.failed': 'CAP-113', 'identity.pending': 'CAP-097','analytics.funnel':'CAP-046','analytics.loss':'CAP-048','analytics.win':'CAP-051','analytics.silent':'CAP-052','analytics.forecast':'CAP-053','rule.stage':'CAP-094','rule.releases':'CAP-114','meeting.myActions':'CAP-111','workbench.today':'CAP-001','workbench.me':'CAP-104','extension.pending':'CAP-015','changeDraft.list':'CAP-054', 'asset.list': 'CAP-112', 'kb.search': 'CAP-081' };
      const out = await handleAgentTurn({
        requestKey: requestKey || ('api:' + String(user.userid) + ':' + scopeKey + ':' + String(msgid || text)),
        scopeKey,
        actor: {
          userid: user.userid,
          name: user.name,
          tenantId: 'demo',
          roles: [user.roleCode],
        },
        source, conversationId: String(chatid || user.userid || ''),
        channel: { type: chattype || 'single', id: chatid || '' },
        messageId: String(msgid || ''), text, receivedAt: new Date().toISOString(),
        confirmationAction,
        confirmationTarget,
      }, {
        loop: { run: async ({ input, decision, context }) => {
          let directCapabilityId = {
            'project.number.generate': 'CAP-118',
            'contact.create': 'CAP-027',
            'project.daily.submit': 'CAP-006',
            'task.review.reject': 'CAP-013',
            'task.extension.request': 'CAP-014',
            'task.submit': 'CAP-011',
            'task.review.approve': 'CAP-012',
            'task.progress': 'CAP-009',
            'task.accept': 'CAP-008',
            'opportunity.create': 'CAP-031',
            'asset.create': 'CAP-086',
            'customer.create': 'CAP-025',
          }[decision.intent] || null;
          if (!directCapabilityId && /项目日报|写日报/.test(text)) directCapabilityId = 'CAP-006';
          if (!directCapabilityId && /退回任务|验收退回|提交任务|验收任务|任务进展|接单任务/.test(text)) directCapabilityId = 'CAP-009';
          if (!directCapabilityId && /新增资产|登记.*资产/.test(text)) directCapabilityId = 'CAP-086';
          if (!directCapabilityId && /新增商机|建个商机|新建商机/.test(text)) directCapabilityId = 'CAP-031';
          if (!directCapabilityId && isCustomerCreateRequest(text)) directCapabilityId = 'CAP-025';
          if (!directCapabilityId && isContactCreateRequest(text)) directCapabilityId = 'CAP-027';
          if (directCapabilityId && !isCapabilityEnabled(directCapabilityId)) {
            return { response: { title: '当前版本不支持该功能', summary: FEATURE_DISABLED_MESSAGE }, status: 'completed' };
          }
          const opportunityWriteIntent = ['opportunity.update', 'opportunity.stage.change', 'opportunity.followup.add'].includes(decision.intent);
          if (decision.relation === 'cancel_task') return { response: { title: '已取消', summary: '本次操作未执行。' }, status: 'completed' };
          if (decision.intent === 'project.number.generate') {
            const slots = context.activeTask?.slots || {};
            const name = slots.name || slots.projectName;
            const businessType = slots.businessType || slots.typeCode;
            if (!name || !businessType) return { response: { title: '请补充项目编号信息', summary: [!name ? '项目完整名称' : '', !businessType ? '项目类型：工业视觉 IV、AI智慧视觉 AI、智慧园区 SP、AGV集成' : ''].filter(Boolean).join('；') }, status: 'awaiting_input' };
            const { prepareConfirmation, presentConfirmation } = await import('./core/agent/confirmations.js');
            const p = prepareConfirmation({ scopeKey, actorUserId: user.userid, taskId: context.activeTask.id, taskRevision: context.activeTask.revision, capabilityId: 'CAP-118', payload: { name, businessType }, presentation: { summary: `登记项目编号：${name} / ${businessType}` } });
            if (!p.ok) return { response: { title: '无法生成确认单', summary: p.message || p.code }, status: 'retryable_error' };
            presentConfirmation(p.confirmationId, { actorUserId: user.userid, scopeKey });
            return { response: { title: '待确认 · 项目编号', summary: `项目：${name}\n类型：${businessType}\n回复“确认”登记编号，或回复“取消”。已有编号会复用。` }, status: 'awaiting_confirmation' };
          }
          if (['customer.list', 'contact.list', 'opportunity.list', 'opportunity.detail', 'project.number.list', 'project.list', 'project.detail', 'task.list'].includes(decision.intent)) {
            const { runToolLoop } = await import('./core/agent/loop.js');
            const toolLoop = await runToolLoop({
              user,
              text,
              state: { task: context.activeTask },
              recent: context.recentMessages,
              memory: context.memorySummary,
              conversationMemory: context.conversationMemory,
            });
            if (toolLoop?.errorCode) {
              return {
                response: {
                  title: toolLoop.retryable ? '暂未完成查询' : '查询服务配置异常',
                  summary: toolLoop.reply,
                },
                status: toolLoop.retryable ? 'retryable_error' : 'completed',
              };
            }
            if (toolLoop?.reply && Array.isArray(toolLoop.toolTrace) && toolLoop.toolTrace.length) {
              return { response: { title: '查询完成', summary: toolLoop.reply }, status: 'completed' };
            }
          }
          if (decision.intent === 'opportunity.update') {
            const { prepareOpportunityFieldUpdate } = await import('./core/agent/opportunityActions.js');
            return prepareOpportunityFieldUpdate({
              user,
              decision,
              context,
              text,
              scopeKey,
              channelId: chatid,
              messageId: msgid,
              requestKey: input.requestKey,
            });
          }
          if (decision.intent === 'opportunity.stage.change') {
            const { prepareOpportunityStageChange } = await import('./core/agent/opportunityActions.js');
            return prepareOpportunityStageChange({
              user,
              decision,
              context,
              text,
              scopeKey,
              messageId: msgid,
            });
          }
          if (decision.intent === 'opportunity.followup.add') {
            const { prepareOpportunityFollowup } = await import('./core/agent/opportunityActions.js');
            return prepareOpportunityFollowup({
              user,
              decision,
              context,
              text,
              scopeKey,
            });
          }
          if (decision.relation === 'confirm_task' || /^(确认|确认添加|确认提交)$/.test(text)) {
            const { listPendingConfirmations, confirmExecution } = await import('./core/agent/confirmations.js');
            const pendings = listPendingConfirmations(scopeKey, user.userid);
            if (pendings.length > 1) {
              return {
                response: {
                  kind: 'clarification',
                  title: '待确认操作不唯一',
                  summary: '当前有多个待确认操作，请明确要确认哪一项。本次未执行任何操作。',
                },
                status: 'awaiting_confirmation',
              };
            }
            const pend = pendings[0];
            if (!pend) return { response: { title: '没有待确认操作', summary: '' }, status: 'awaiting_input' };
            const r = await confirmExecution({ confirmationId: pend.id, actor: user, scopeKey, requestKey: 'confirm:' + String(msgid || text) });
            return { response: { title: r.ok ? '✅ 已确认执行' : '⚠️ 执行未完成', summary: r.ok ? (r.result?.result?.id || r.result?.id || '') : (r.code || '') }, status: r.ok ? 'completed' : 'retryable_error' };
          }
          if (decision.intent === 'contact.create' || isContactCreateRequest(text)) {
            const { prepareConfirmation, presentConfirmation } = await import('./core/agent/confirmations.js');
            if (!context.activeTask) {
              const { createAgentTask } = await import('./core/agent/store.js');
              const { createTask } = await import('./core/agent/taskState.js');
              const t = createTask({ id: 'task-' + String(msgid || Date.now()), kind: 'contact.create', capabilityId: 'CAP-027' });
              createAgentTask({ id: t.id, scopeKey, actorUserId: user.userid, kind: t.kind, capabilityId: t.capabilityId, status: t.status, revision: t.revision, slots: t.slots, fieldSources: t.fieldSources });
              context.activeTask = t;
            }
            const fields = decision.fieldUpdates || [];
            const slots = context.activeTask?.slots || {};
            const phrase = contactDetailsFromCreateRequest(text);
            const cm = text.match(/公司\s*[:：]?\s*([^\s，,。；;]+)/);
            const tm = text.match(/(?:职务|岗位|职位)\s*[:：]?\s*([^\s，,。；;]+)/);
            const name = fields.find((f) => ['name', 'contactName', 'contact'].includes(f.field))?.value || slots.name || phrase.name || decision.entityReferences?.find?.((x) => x.type === 'contact')?.name || '';
            const companyName = fields.find((f) => ['company', 'companyName', 'customer'].includes(f.field))?.value || slots.company || slots.companyName || phrase.companyName || cm?.[1] || decision.entityReferences?.find?.((x) => x.type === 'company')?.name || '';
            const jobTitle = fields.find((f) => ['jobTitle', 'title'].includes(f.field))?.value || slots.jobTitle || phrase.jobTitle || tm?.[1] || '';
            const companyFromSentence = phrase.companyName;
            if (!name || (!companyName && !companyFromSentence)) return { response: { title: '请补充联系人姓名和公司', summary: '' }, status: 'awaiting_input' };
            let searchName = companyName || companyFromSentence;
            let co = await executeCapability('CAP-024', user, { q: searchName });
            let candidates = co.result?.items || co.items || [];
            if (!candidates.length && companyFromSentence && companyFromSentence !== searchName) {
              searchName = companyFromSentence;
              co = await executeCapability('CAP-024', user, { q: searchName });
              candidates = co.result?.items || co.items || [];
            }
            const { recordTool } = await import('./core/agent/trace.js');
            recordTool({ name: 'agent.company.search', capabilityId: 'CAP-024', ok: co.ok, resultRef: candidates[0]?.id || null });
            if (candidates.length > 1) return { response: { title: '公司名称有多个匹配', summary: candidates.slice(0, 5).map((x) => x.name).join(' / ') }, status: 'awaiting_input' };
            const company = candidates[0];
            if (!company?.id) return { response: { title: '未找到公司，请确认名称', summary: searchName }, status: 'awaiting_input' };
            const p = prepareConfirmation({ scopeKey, actorUserId: user.userid, taskId: (context.activeTask?.id || 'agent-contact:' + String(msgid || text)), taskRevision: (context.activeTask?.revision || 1), capabilityId: 'CAP-027', payload: { name, companyId: company.id, jobTitle }, presentation: { summary: `新增联系人 ${name} / ${company.name}` } });
            recordTool({ name: 'agent.contact.prepare', capabilityId: 'CAP-027', ok: true, resultRef: p.confirmationId, status: 'prepared' });
            presentConfirmation(p.confirmationId, { actorUserId: user.userid, scopeKey });
            return { response: { title: '待确认 · 新增联系人', summary: `${company.name} / ${name}`, fields: [{ label: '公司', value: company.name }, { label: '联系人', value: name }] }, status: 'awaiting_confirmation' };
          }
          if (decision.intent === 'project.daily.submit' || /项目日报|写日报/.test(text)) {
            const { prepareConfirmation, presentConfirmation } = await import('./core/agent/confirmations.js');
            const pm = text.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i); const tm = text.match(/日报[：:]\s*([\s\S]+)/);
            const projectId = decision.fieldUpdates?.find?.((f) => ['projectId'].includes(f.field))?.value || pm?.[1] || ''; const reportText = tm?.[1]?.trim() || '';
            if (!projectId || !reportText) return { response: { title: '请提供项目ID和日报内容', summary: '' }, status: 'awaiting_input' };
            const p = prepareConfirmation({ scopeKey, actorUserId: user.userid, taskId: (context.activeTask?.id || 'agent-daily:' + String(msgid || text)), taskRevision: (context.activeTask?.revision || 1), capabilityId: 'CAP-006', payload: { projectId, text: reportText }, presentation: { summary: '项目日报 ' + projectId } });
            presentConfirmation(p.confirmationId, { actorUserId: user.userid, scopeKey });
            const { recordTool } = await import('./core/agent/trace.js'); recordTool({ name: 'agent.project.daily.prepare', capabilityId: 'CAP-006', ok: true, resultRef: p.confirmationId, status: 'prepared' });
            return { response: { title: '待确认 · 项目日报', summary: projectId, fields: [{ label: '项目', value: projectId }, { label: '日报', value: reportText }] }, status: 'awaiting_confirmation' };
          }
          if (decision.intent === 'task.review.reject' || /退回任务|验收退回/.test(text)) {
            const { prepareConfirmation, presentConfirmation } = await import('./core/agent/confirmations.js');
            const tm=text.match(/任务\s*([A-Za-z0-9_-]{4,})/); const rm=text.match(/(?:原因|理由)[：:]\s*([\s\S]+)/); const taskId=decision.fieldUpdates?.find?.((f)=>f.field==='taskId')?.value||tm?.[1]||''; const reason=decision.fieldUpdates?.find?.((f)=>f.field==='reason')?.value||rm?.[1]?.trim()||'';
            if(!taskId||!reason) return {response:{title:'请提供任务ID和退回原因',summary:''},status:'awaiting_input'};
            const p=prepareConfirmation({scopeKey,actorUserId:user.userid,taskId:(context.activeTask?.id||'agent-task-reject:'+String(msgid||text)),taskRevision:(context.activeTask?.revision||1),capabilityId:'CAP-013',payload:{taskId,reason,approve:false},presentation:{summary:'验收退回 '+taskId}}); presentConfirmation(p.confirmationId,{actorUserId:user.userid,scopeKey});
            const {recordTool}=await import('./core/agent/trace.js'); recordTool({name:'agent.task.reject.prepare',capabilityId:'CAP-013',ok:true,resultRef:p.confirmationId,status:'prepared'});
            return {response:{title:'待确认 · 验收退回',summary:taskId,fields:[{label:'任务',value:taskId},{label:'原因',value:reason}]},status:'awaiting_confirmation'};
          }
          if (decision.intent === 'task.extension.request' || /申请延期|任务延期/.test(text)) {
            const { prepareConfirmation, presentConfirmation } = await import('./core/agent/confirmations.js');
            const tm=text.match(/任务(?:延期)?\s*([A-Za-z0-9_-]{4,})/); const dm=text.match(/(?:延期到|截止)\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/); const rm=text.match(/原因[：:]\s*([\s\S]+)/); const taskId=decision.fieldUpdates?.find?.((f)=>f.field==='taskId')?.value||tm?.[1]||''; const newDue=decision.fieldUpdates?.find?.((f)=>['newDue','dueDate'].includes(f.field))?.value||dm?.[1]||''; const reason=decision.fieldUpdates?.find?.((f)=>f.field==='reason')?.value||rm?.[1]?.trim()||'';
            if(!taskId||!newDue||!reason) return {response:{title:'请提供任务ID、新截止日期和原因',summary:''},status:'awaiting_input'};
            const p=prepareConfirmation({scopeKey,actorUserId:user.userid,taskId:(context.activeTask?.id||'agent-task-extension:'+String(msgid||text)),taskRevision:(context.activeTask?.revision||1),capabilityId:'CAP-014',payload:{taskId,newDue,reason},presentation:{summary:'任务延期 '+taskId+' → '+newDue}}); presentConfirmation(p.confirmationId,{actorUserId:user.userid,scopeKey});
            const {recordTool}=await import('./core/agent/trace.js'); recordTool({name:'agent.task.extension.prepare',capabilityId:'CAP-014',ok:true,resultRef:p.confirmationId,status:'prepared'});
            return {response:{title:'待确认 · 任务延期',summary:taskId,fields:[{label:'任务',value:taskId},{label:'新截止',value:newDue}]},status:'awaiting_confirmation'};
          }
          if (decision.intent === 'task.submit' || /提交任务|任务提交/.test(text)) {
            const { prepareConfirmation, presentConfirmation } = await import('./core/agent/confirmations.js');
            const tm = text.match(/任务\s*([A-Za-z0-9_-]{4,})/); const em = text.match(/(?:证据|说明)[：:]\s*([\s\S]+)/);
            const taskId = decision.fieldUpdates?.find?.((f) => f.field === 'taskId')?.value || tm?.[1] || ''; const evidence = decision.fieldUpdates?.find?.((f) => f.field === 'evidence')?.value || em?.[1]?.trim() || '';
            if (!taskId || !evidence) return { response: { title: '请提供任务ID和验收证据', summary: '' }, status: 'awaiting_input' };
            const p = prepareConfirmation({ scopeKey, actorUserId: user.userid, taskId: (context.activeTask?.id || 'agent-task-submit:' + String(msgid || text)), taskRevision: (context.activeTask?.revision || 1), capabilityId: 'CAP-011', payload: { taskId, evidence }, presentation: { summary: '提交任务验收 ' + taskId } });
            presentConfirmation(p.confirmationId, { actorUserId: user.userid, scopeKey });
            const { recordTool } = await import('./core/agent/trace.js'); recordTool({ name: 'agent.task.submit.prepare', capabilityId: 'CAP-011', ok: true, resultRef: p.confirmationId, status: 'prepared' });
            return { response: { title: '待确认 · 提交任务验收', summary: taskId, fields: [{ label: '任务', value: taskId }, { label: '证据', value: evidence }] }, status: 'awaiting_confirmation' };
          }
          if (decision.intent === 'task.review.approve' || /验收任务|通过验收/.test(text)) {
            const { prepareConfirmation, presentConfirmation } = await import('./core/agent/confirmations.js');
            const tm = text.match(/任务\s*([A-Za-z0-9_-]{4,})/); const taskId = decision.fieldUpdates?.find?.((f) => f.field === 'taskId')?.value || tm?.[1] || '';
            if (!taskId) return { response: { title: '请提供任务ID', summary: '' }, status: 'awaiting_input' };
            const p = prepareConfirmation({ scopeKey, actorUserId: user.userid, taskId: (context.activeTask?.id || 'agent-task-approve:' + String(msgid || text)), taskRevision: (context.activeTask?.revision || 1), capabilityId: 'CAP-012', payload: { taskId, approve: true }, presentation: { summary: '验收通过 ' + taskId } });
            presentConfirmation(p.confirmationId, { actorUserId: user.userid, scopeKey });
            const { recordTool } = await import('./core/agent/trace.js'); recordTool({ name: 'agent.task.approve.prepare', capabilityId: 'CAP-012', ok: true, resultRef: p.confirmationId, status: 'prepared' });
            return { response: { title: '待确认 · 验收通过', summary: taskId, fields: [{ label: '任务', value: taskId }] }, status: 'awaiting_confirmation' };
          }
          if (decision.intent === 'task.progress' || /任务进展|记录进展/.test(text)) {
            const { prepareConfirmation, presentConfirmation } = await import('./core/agent/confirmations.js');
            const tm = text.match(/任务(?:进展)?\s*([A-Za-z0-9_-]{4,})/); const nm = text.match(/(?:进展|记录进展)[：:]\s*([\s\S]+)/);
            const taskId = decision.fieldUpdates?.find?.((f) => f.field === 'taskId')?.value || tm?.[1] || ''; const note = decision.fieldUpdates?.find?.((f) => f.field === 'note')?.value || nm?.[1]?.trim() || '';
            if (!taskId || !note) return { response: { title: '请提供任务ID和进展内容', summary: '' }, status: 'awaiting_input' };
            const p = prepareConfirmation({ scopeKey, actorUserId: user.userid, taskId: (context.activeTask?.id || 'agent-task-progress:' + String(msgid || text)), taskRevision: (context.activeTask?.revision || 1), capabilityId: 'CAP-009', payload: { taskId, note }, presentation: { summary: '任务进展 ' + taskId } });
            presentConfirmation(p.confirmationId, { actorUserId: user.userid, scopeKey });
            const { recordTool } = await import('./core/agent/trace.js'); recordTool({ name: 'agent.task.progress.prepare', capabilityId: 'CAP-009', ok: true, resultRef: p.confirmationId, status: 'prepared' });
            return { response: { title: '待确认 · 任务进展', summary: taskId, fields: [{ label: '任务', value: taskId }, { label: '进展', value: note }] }, status: 'awaiting_confirmation' };
          }
          if (decision.intent === 'task.accept' || /接单任务|接下任务/.test(text)) {
            const { prepareConfirmation, presentConfirmation } = await import('./core/agent/confirmations.js');
            const tm = text.match(/任务\s*([A-Za-z0-9_-]{4,})/);
            const taskId = decision.fieldUpdates?.find?.((f) => f.field === 'taskId')?.value || tm?.[1] || '';
            if (!taskId) return { response: { title: '请提供任务ID', summary: '' }, status: 'awaiting_input' };
            const p = prepareConfirmation({ scopeKey, actorUserId: user.userid, taskId: (context.activeTask?.id || 'agent-task-accept:' + String(msgid || text)), taskRevision: (context.activeTask?.revision || 1), capabilityId: 'CAP-008', payload: { taskId }, presentation: { summary: '接单任务 ' + taskId } });
            presentConfirmation(p.confirmationId, { actorUserId: user.userid, scopeKey });
            const { recordTool } = await import('./core/agent/trace.js'); recordTool({ name: 'agent.task.accept.prepare', capabilityId: 'CAP-008', ok: true, resultRef: p.confirmationId, status: 'prepared' });
            return { response: { title: '待确认 · 接单任务', summary: taskId, fields: [{ label: '任务', value: taskId }] }, status: 'awaiting_confirmation' };
          }
          if (decision.intent === 'opportunity.create' || /新增商机|建个商机|新建商机/.test(text)) {
            const { prepareConfirmation, presentConfirmation } = await import('./core/agent/confirmations.js');
            const fieldValue = (...keys) => {
              const update = decision.fieldUpdates?.find?.(f => keys.includes(f.field));
              if (update) return update.operation === 'clear' ? null : update.value;
              const key = keys.find(k => context.activeTask?.slots?.[k] != null);
              return key ? context.activeTask.slots[key] : undefined;
            };
            const labeledValue = (labels) => {
              const fields = '名称|客户|公司|业务类型|行业|主维护人|决策负责人|金额|预计成交日|成交日|落地日|需求|要求|来源|联系人';
              const matched = text.match(new RegExp(`(?:${labels})[：:]\\s*([\\s\\S]+?)(?=\\s+(?:${fields})[：:]|[,，。；;]|\\s*$)`));
              return matched?.[1]?.trim() || '';
            };
            const name = fieldValue('name', 'opportunityName')
              || labeledValue('项目|名称|商机名称')
              || undefined;
            const customerReference = decision.entityReferences?.find?.(
              (x) => ['company', 'customer'].includes(x.type),
            );
            const customer = fieldValue('customer', 'customerName', 'company', 'companyName')
              || customerReference?.name
              || labeledValue('客户|公司')
              || '';
            const entityId = cleanText(
              fieldValue('entityId', 'companyId', 'customerId')
              || customerReference?.id
              || '',
            );
            const requirement = fieldValue('requirement', 'requirementSummary')
              || labeledValue('需求|要求')
              || '';
            const businessType = fieldValue('businessType', 'industry')
              || labeledValue('业务类型|行业')
              || undefined;
            const sharedOwnerRaw = text.match(
              /(?:主维护人和?决策负责人|主维护人、决策负责人)(?:都|均)?(?:是|为|：|:)\s*([^\s，,。；;]+)/,
            )?.[1]?.trim() || '';
            const maintenanceOwnerRaw = fieldValue('maintenanceOwner', 'maintenanceOwnerName')
              || sharedOwnerRaw
              || text.match(/主维护人(?:是|为|：|:)?\s*([^\s，,。；;]+)/)?.[1]?.trim()
              || '';
            const decisionOwnerRaw = fieldValue('decisionOwner', 'decisionOwnerName')
              || sharedOwnerRaw
              || text.match(/决策负责人(?:是|为|：|:)?\s*([^\s，,。；;]+)/)?.[1]?.trim()
              || '';
            const resolveOwnerUserid = (value) => {
              const raw = cleanText(value);
              if (!raw) return '';
              if (/^wo-|^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(raw)) return raw;
              return findUserByName(raw)?.userid || '';
            };
            const maintenanceOwnerUserid = resolveOwnerUserid(maintenanceOwnerRaw);
            const decisionOwnerUserid = resolveOwnerUserid(decisionOwnerRaw);
            if (maintenanceOwnerRaw && !maintenanceOwnerUserid) {
              return { response: { title: '主维护人未认证', summary: maintenanceOwnerRaw }, status: 'awaiting_input' };
            }
            if (decisionOwnerRaw && !decisionOwnerUserid) {
              return { response: { title: '决策负责人未认证', summary: decisionOwnerRaw }, status: 'awaiting_input' };
            }
            const contact = fieldValue('contact', 'contactName')
              || text.match(/联系人[：:\s]*([^，,。；;]+)/)?.[1]?.trim()
              || undefined;
            const source = fieldValue('source')
              || text.match(/来源[：:\s]*([^，,。；;]+)/)?.[1]?.trim()
              || undefined;
            const closeDate = fieldValue('closeDate')
              || text.match(/(?:预计成交日|成交日|落地日|落地)[：:\s]*(\d{4}-\d{2}-\d{2})/)?.[1]
              || undefined;
            const amountYuan = parseYuanWan(fieldValue('amount', 'amountYuan') || '')
              || parseYuanWan(text.match(/金额[：:\s]*([0-9.]+\s*(?:亿|万|元|块|k|K)?)/)?.[1] || '')
              || undefined;
            if(!customer) return {response:{title:'请提供商机客户名称',summary:''},status:'awaiting_input'};
            if (!businessType) return { response: { title: '请补充商机业务类型', summary: '例如工业视觉、AI智慧视觉、智慧园区或 AGV 集成。' }, status: 'awaiting_input' };
            const payload = {
              customer,
              ...(entityId ? { entityId } : {}),
              ...(name ? { name } : {}),
              ...(requirement ? { requirement } : {}),
              ...(amountYuan ? { amountYuan } : {}),
              ...(businessType ? { businessType } : {}),
              ...(maintenanceOwnerUserid ? { maintenanceOwnerUserid } : {}),
              ...(decisionOwnerUserid ? { decisionOwnerUserid } : {}),
              ...(contact ? { contact } : {}),
              ...(source ? { source } : {}),
              ...(closeDate ? { closeDate } : {}),
            };
            // 与网页相同：先保存可编辑草稿，用户确认一次才正式建档。
            const draftResult = await executeCapability('CAP-031', user, { ...payload, channelId: chatid });
            if (!draftResult.ok) return { response: { title: '无法生成商机草稿', summary: draftResult.message || draftResult.code }, status: 'retryable_error' };
            const draft = draftResult.result;
            const p=prepareConfirmation({
              scopeKey,
              actorUserId:user.userid,
              taskId:context.activeTask?.id || 'agent-opp:'+String(msgid||text),
              taskRevision:context.activeTask?.revision || 1,
              capabilityId:'CAP-034',
              payload: { draftId: draft.draftId, revision: draft.revision, requestId: 'agent-intake:' + draft.draftId },
              presentation:{summary:'商机草稿 '+customer},
            });
            if (!p.ok) return { response: { title: '无法生成商机草稿', summary: p.message || p.code || '' }, status: 'retryable_error' };
            presentConfirmation(p.confirmationId,{actorUserId:user.userid,scopeKey});
            const {recordTool}=await import('./core/agent/trace.js'); recordTool({name:'agent.opportunity.prepare',capabilityId:'CAP-031',ok:true,resultRef:p.confirmationId,status:'prepared'});
            return {
              response:{
                title:'待确认 · 新建商机',
                summary:'回复“确认”正式建档，或回复“取消”。未指定的负责人保持待分配。',
                fields:[
                  {label:'商机名称',value:name||'待补'},
                  {label:'客户',value:customer},
                  {label:'需求',value:requirement||'待补'},
                  {label:'金额',value:amountYuan ? amountYuan + ' 元' : '待补'},
                  {label:'业务类型',value:businessType||'待补'},
                  {label:'主维护人',value:maintenanceOwnerRaw||'待补'},
                  {label:'决策负责人',value:decisionOwnerRaw||'待补'},
                  {label:'预计成交日',value:closeDate||'待补'},
                ],
              },
              status:'awaiting_confirmation',
            };
          }
          if (decision.intent === 'asset.create' || /新增资产|登记.*资产/.test(text)) {
            const { prepareConfirmation, presentConfirmation } = await import('./core/agent/confirmations.js');
            const nm = text.match(/(?:新增资产|登记)\s*([^，,。；;]+)/); const an = text.match(/编号\s*([^\s，,。；;]+)/);
            const name = decision.fieldUpdates?.find?.((f) => ['name','assetName'].includes(f.field))?.value || nm?.[1] || ''; const assetNo = decision.fieldUpdates?.find?.((f) => ['assetNo','serialNo'].includes(f.field))?.value || an?.[1] || '';
            if (!name || !assetNo) return { response: { title: '请补充资产名称和编号', summary: '' }, status: 'awaiting_input' };
            const p = prepareConfirmation({ scopeKey, actorUserId: user.userid, taskId: (context.activeTask?.id || 'agent-asset:' + String(msgid || text)), taskRevision: (context.activeTask?.revision || 1), capabilityId: 'CAP-086', payload: { name, assetNo }, presentation: { summary: '登记资产 ' + assetNo + ' / ' + name } });
            presentConfirmation(p.confirmationId, { actorUserId: user.userid, scopeKey });
            const { recordTool } = await import('./core/agent/trace.js'); recordTool({ name: 'agent.asset.prepare', capabilityId: 'CAP-086', ok: true, resultRef: p.confirmationId, status: 'prepared' });
            return { response: { title: '待确认 · 登记资产', summary: assetNo + ' / ' + name, fields: [{ label: '资产编号', value: assetNo }, { label: '名称', value: name }] }, status: 'awaiting_confirmation' };
          }
          const customerTask = context.activeTask?.kind === 'customer.create' ? context.activeTask : null;
          if (decision.intent === 'customer.create' || isCustomerCreateRequest(text) || customerTask) {
            const { prepareConfirmation, presentConfirmation } = await import('./core/agent/confirmations.js');
            if (!context.activeTask) {
              const { createAgentTask } = await import('./core/agent/store.js');
              const { createTask } = await import('./core/agent/taskState.js');
              const task = createTask({
                id: 'agent-customer:' + String(msgid || Date.now()),
                kind: 'customer.create',
                capabilityId: 'CAP-025',
              });
              createAgentTask({
                id: task.id,
                scopeKey,
                actorUserId: user.userid,
                kind: task.kind,
                capabilityId: task.capabilityId,
                status: task.status,
                revision: task.revision,
                slots: task.slots,
                fieldSources: task.fieldSources,
              });
              context.activeTask = task;
            }
            const name = decision.fieldUpdates?.find?.((f) => ['name', 'customerName'].includes(f.field))?.value
              || context.activeTask?.slots?.name
              || context.activeTask?.slots?.customerName
              || customerNameFromCreateRequest(text)
              || '';
            if (!name) return { response: { title: '请补充客户名称', summary: '' }, status: 'awaiting_input' };
            const p = prepareConfirmation({ scopeKey, actorUserId: user.userid, taskId: (context.activeTask?.id || 'agent-customer:' + String(msgid || text)), taskRevision: (context.activeTask?.revision || 1), capabilityId: 'CAP-025', payload: { name }, presentation: { summary: `新建客户 ${name}` } });
            presentConfirmation(p.confirmationId, { actorUserId: user.userid, scopeKey });
            const { recordTool } = await import('./core/agent/trace.js');
            recordTool({ name: 'agent.customer.prepare', capabilityId: 'CAP-025', ok: true, resultRef: p.confirmationId, status: 'prepared' });
            return { response: { title: '待确认 · 新建客户', summary: name, fields: [{ label: '客户', value: name }] }, status: 'awaiting_confirmation' };
          }
          let capId = null;
          if (/会议待办/.test(text)) capId = 'CAP-111';
          else if (/今日工作台/.test(text)) capId = 'CAP-001';
          else if (/我的工作台/.test(text)) capId = 'CAP-104';
          else capId = capByIntent[decision.intent];
          if (!capId && /资产列表/.test(text)) capId = 'CAP-112';
          if (!capId && /知识库|找.*资料/.test(text)) capId = 'CAP-081';
          if (!capId && /合同列表/.test(text)) capId = 'CAP-073';
          if (!capId && /知识文档列表/.test(text)) capId = 'CAP-116';
          if (!capId && /失败通知/.test(text)) capId = 'CAP-113';
          if (!capId && /待审注册/.test(text)) capId = 'CAP-097';
          if (!capId && /漏斗/.test(text)) capId = 'CAP-046';
          if (!capId && /丢单/.test(text)) capId = 'CAP-048';
          if (!capId && /成交统计/.test(text)) capId = 'CAP-051';
          if (!capId && /沉默预警/.test(text)) capId = 'CAP-052';
          if (!capId && /销售预测/.test(text)) capId = 'CAP-053';
          if (!capId && /阶段规则/.test(text)) capId = 'CAP-094';
          if (!capId && /规则版本/.test(text)) capId = 'CAP-114';
          if (!capId && /会议待办/.test(text)) capId = 'CAP-111';
          if (!capId && /今日工作台/.test(text)) capId = 'CAP-001';
          if (!capId && /我的工作台/.test(text)) capId = 'CAP-104';
          if (!capId && /待处理延期/.test(text)) capId = 'CAP-015';
          if (!capId && /待确认变更|变更草稿/.test(text)) capId = 'CAP-054';
          if (!capId) {
            const { runToolLoop } = await import('./core/agent/loop.js');
            const loop = await runToolLoop({
              user,
              text,
              state: { task: context.activeTask },
              recent: context.recentMessages,
              memory: context.memorySummary,
              conversationMemory: context.conversationMemory,
            });
            if (loop?.errorCode) {
              return {
                response: {
                  title: loop.retryable ? '暂未完成查询' : '查询服务配置异常',
                  summary: loop.reply,
                },
                status: loop.retryable ? 'retryable_error' : 'completed',
              };
            }
            if (loop?.reply) return { response: { title: '查询完成', summary: loop.reply }, status: 'completed' };
            return { response: { title: '已理解', summary: String(decision.intent || '') }, status: 'awaiting_input' };
          }
          const referenceName = decision.entityReferences?.find?.((ref) => cleanText(ref.name || ref.keyword))?.name
            || decision.entityReferences?.find?.((ref) => cleanText(ref.keyword))?.keyword;
          const explicitCustomerQuery = text.match(/(?:查一下|查下|查询|看看)\s*[“"]?(.+?)[”"]?\s*的(?:客户档案|客户账户|客户)/)?.[1]?.trim();
          const explicitOpportunityQuery = text.match(/(?:查一下|查下|查询|看看)\s*[“"]?(.+?)[”"]?\s*(?:这个)?商机/)?.[1]?.trim();
          const slotKeyword = context.activeTask?.slots?.customer || context.activeTask?.slots?.company || context.activeTask?.slots?.keyword;
          const queryKeyword = cleanText((decision.intent === 'customer.list' ? explicitCustomerQuery : explicitOpportunityQuery)
            || referenceName
            || slotKeyword);
          const capabilityParams = capId === 'CAP-030' && queryKeyword
            ? { keyword: queryKeyword }
            : ((capId === 'CAP-023' || capId === 'CAP-022') && queryKeyword ? { q: queryKeyword } : {});
          const r = await executeCapability(capId, user, capabilityParams);
          const { recordTool } = await import('./core/agent/trace.js');
          recordTool({ name: 'agent.' + String(decision.intent), capabilityId: capId, ok: r.ok, resultRef: r.result?.id || r.result?.opportunity?.id || null, errorCode: r.code || null });
          let summary;
          if (!r.ok) {
            summary = r.message || r.code || '查询失败';
          } else if (capId === 'CAP-030') {
            const items = r.result?.items || [];
            if (r.result?.opportunity) {
              const opportunity = r.result.opportunity;
              summary = [
                `商机：${opportunity.name || opportunity.id}`,
                opportunity.company ? `客户：${opportunity.company}` : '',
                `阶段：${opportunity.stageName || opportunity.stage || '未设置'}`,
                opportunity.amountYuan != null ? `金额：${opportunity.amountYuan} 元` : '',
                opportunity.closeDate ? `预计成交日：${opportunity.closeDate}` : '',
                opportunity.ownerName ? `负责人：${opportunity.ownerName}` : '',
              ].filter(Boolean).join('\n');
            } else if (items.length) {
              summary = `找到 ${items.length} 条商机：\n` + items.slice(0, 10).map((item, index) => {
                const stage = item.stageName || item.stage || '未设置';
                const company = item.company ? ` / ${item.company}` : '';
                const amount = item.amountYuan != null ? ` / ${Number(item.amountYuan) / 10000}万` : '';
                const closeDate = item.closeDate ? ` / 预计成交 ${item.closeDate}` : '';
                return `${index + 1}. ${item.name || item.id}${company} / ${stage}${amount}${closeDate}`;
              }).join('\n') + (items.length > 10 ? `\n仅显示前 10 条。` : '');
            } else {
              summary = '没有找到符合条件的商机。可补充客户名称或商机名称再查。';
            }
          } else if (Array.isArray(r.result?.items)) {
            const items = r.result.items;
            summary = items.length
              ? `找到 ${items.length} 条：\n${items.slice(0, 10).map((item, index) => `${index + 1}. ${item.name || item.id || JSON.stringify(item)}`).join('\n')}`
              : '没有找到符合条件的记录。';
          } else {
            summary = JSON.stringify(r.result).slice(0, 1000);
          }
          return { response: { title: r.ok ? '查询完成' : '查询失败', summary }, status: r.ok ? 'completed' : 'retryable_error' };
        } },
      });
      if (mixedNavigationReply?.links?.length) {
        const existingLinks = Array.isArray(out.response?.links)
          ? out.response.links
          : [];
        const seenLinks = new Set(existingLinks.map((item) => item?.url).filter(Boolean));
        const appendedLinks = mixedNavigationReply.links.filter((item) => {
          if (!item?.url || seenLinks.has(item.url)) return false;
          seenLinks.add(item.url);
          return true;
        });
        out.response = {
          ...(out.response || {}),
          links: [...existingLinks, ...appendedLinks],
          summary: [
            out.response?.summary,
            appendedLinks.length ? '已附上本次请求的页面入口。' : '',
          ].filter(Boolean).join('\n\n'),
        };
      }
      return buildAgentBotResponse(out, {
        actorUserId: user.userid,
        scopeKey,
        chatid,
        audience: { type: chattype === 'group' ? 'group' : 'private' },
      });
    }
    if (!isFullRelease() && /(?:方案审核|财务|发票|收款|知识库|资产|早会|会议纪要|规则发布|规则建议|通知策略|通知运维|交接|dashboard)/i.test(text)) {
      return legacyTextAdapter(FEATURE_DISABLED_MESSAGE);
    }
    // ⓪c0 联系人草稿恢复：只读提示，不改 task；避免旧路由把“继续联系人”当内部数据
    if (/^(继续|回到|恢复)联系人$/.test(text)) {
      try {
        const { getOrCreateActiveTopic, getState } = await import('./core/conv/store.js');
        const topic = getOrCreateActiveTopic({ userid, chattype, chatid });
        const st = getState(topic.id);
        if (st.task && ['add_contact', 'referral'].includes(st.task.type) && st.task.status !== 'SUCCEEDED') {
          const s = st.task.slots || {};
          return legacyTextAdapter(`联系人草稿已保留：单位=${s.company || '待填'} / 姓名=${s.contact || '待填'} / 职务=${s.title || '未填'}。请回复「确认添加」提交，或继续补充。`);
        }
      } catch { /* fall through */ }
    }

    // ⓪c0b 商机草稿恢复：只读提示，不改 task
    if (/^(继续|回到|恢复)商机$/.test(text)) {
      try {
        const { getOrCreateActiveTopic, getState } = await import('./core/conv/store.js');
        const topic = getOrCreateActiveTopic({ userid, chattype, chatid });
        const st = getState(topic.id);
        if (st.task && ['opportunity', 'opp_amount', 'followup'].includes(st.task.type) && st.task.status !== 'SUCCEEDED') {
          const s = st.task.slots || {};
          return legacyTextAdapter(`商机草稿已保留：客户=${s.customer || '待填'} / 商机=${s.name || s.opportunityName || '待填'} / 金额=${s.amountYuan != null ? s.amountYuan + '元' : '待填'}。请继续补充或回复确认。`);
        }
      } catch { /* fall through */ }
    }

    // ⓪c 跨人确认绑定（群）：确认类动作必须发起人本人办理
    if (chattype === 'group' && CONFIRM_WORD.test(text)) {
      const pend = getGroupConfirm(chatid || userid);
      if (pend && pend.initiatorUserid && pend.initiatorUserid !== userid) {
        return legacyTextAdapter(filterGroupReply(user, '这不是你的待确认，请本人确认。', chattype));
      }
    }

    // ⓪d 确定性群入口：群总结 / 早会纪要 / 创建类意图（含群上下文与 msgid 安全加固）
    //     这些必须经 router 执行函数（handleTurn 的 isExplicitCommand 不覆盖），且需在此做安全校验。
    const detCmd = matchRule(text);
    if (detCmd && (
      detCmd.intent === INTENTS.GROUP_SUMMARY ||
      detCmd.intent === INTENTS.MEETING_MINUTES ||
      detCmd.intent === INTENTS.CREATE_PROJECT ||
      detCmd.intent === INTENTS.OPP_CREATE
    )) {
      // chatid 缺失禁写（群聊 + 创建类）
      const guardMsg = guardGroupContext(detCmd, chattype, chatid);
      if (guardMsg) {
        return legacyTextAdapter(filterGroupReply(user, guardMsg, chattype));
      }
      // msgid 去重：仅对「建单类」做幂等，防同 msgid 二次进入建项目/商机/早会派单
      const writeLike = detCmd.intent === INTENTS.CREATE_PROJECT ||
        detCmd.intent === INTENTS.OPP_CREATE ||
        detCmd.intent === INTENTS.MEETING_MINUTES;
      if (writeLike && msgid) {
        const dupKey = `${chatid || userid}:${msgid}`;
        if (isDuplicateMsg(dupKey)) {
          return legacyTextAdapter(filterGroupReply(user, '⚠️ 已收到这条消息并处理过（相同消息 ID），为避免重复建单，本次不再执行。', chattype));
        }
      }
      const ctx = { today: shanghaiToday(msgTime), historyCount: groupHistoryCount(chatid), chatid, chattype };
      const out = await execute(user, { ...detCmd, _ctx: ctx });
      if (out != null) {
        // 早会纪要/立项若产生待确认语义，登记发起人（供跨人确认绑定）
        if (detCmd.intent === INTENTS.MEETING_MINUTES && chattype === 'group') {
          stashGroupConfirm(chatid || userid, { initiatorUserid: userid, kind: 'meeting' });
        }
        // 结构化结果（写意图 BotResponse）直接返回；字符串走群敏感裁剪 + 适配器
        if (isBotResponse(out)) return out;
        return legacyTextAdapter(filterGroupReply(user, out, chattype));
      }
    }

    // ⓪b 待办/Excel 确认流（有状态，优先；非确认类消息返回 null 继续）
    const todoReply = await handleTodoFlow(user, userid, text, { chatid, chattype });
    if (todoReply !== null) {
      // 结构化结果（导入确认/结果卡）直接返回；字符串走群敏感裁剪 + 适配器
      if (isBotResponse(todoReply)) return todoReply;
      return legacyTextAdapter(filterGroupReply(user, todoReply, chattype));
    }

    // ① 对话式主链路（V3）：持久话题 + 记忆 + planTurn + 草稿确认
    const r = await handleTurn({
      userid,
      content: text,
      chattype,
      chatid,
      externalMsgId: msgid,
      msgTime,
      user,
      // 透传会话上下文：导出意图需要 ownerUserid/chatid（供 artifact 归属/原生发送）
      dispatchQuery: (u, txt) => dispatchQuery(u, txt, { userid, chatid, chattype }),
    });
    reply = r.reply;
  } catch (err) {
    log.error('对话处理失败', err);
    reply = `处理出错了：${err.message}。可重试或换个说法。`;
  }

  // 结构化写意图结果（经 handleTurn 透传的 BotResponse）直接返回，不再二次包裹
  if (isBotResponse(reply)) {
    // 群场景仍做敏感裁剪（转为文本后按权限过滤，再包回结构化以防泄露）
    if (chattype !== 'group') return reply;
    reply = renderGroupSafeText(user, reply, chattype);
  }

  // ④ 输出兜底校验（群场景裁剪金额/敏感详情）→ 统一适配为 BotResponse
  return legacyTextAdapter(filterGroupReply(user, reply, chattype));
}

/** 将结构化结果按群敏感规则转文本（复用 filterGroupReply 逻辑，避免带出敏感字段）。 */
function renderGroupSafeText(user, response, chattype) {
  // 延迟导入避免循环（renderer 无副作用）
  const flat = [response.title, response.summary]
    .concat((response.fields || []).map((f) => `${f.label}${f.after != null ? `：${f.after}` : ''}`))
    .filter(Boolean)
    .join('\n');
  return filterGroupReply(user, flat, chattype);
}

/** 上海时区今天 YYYY-MM-DD（用于早会纪要缺日期兜底） */
function shanghaiToday(ref) {
  const d = ref ? new Date(ref) : new Date();
  if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/** 在 YYYY-MM-DD 基线上加 n 天（按 UTC 算，避免时区漂移），返回 YYYY-MM-DD。 */
function shDateAddDays(baseDate, n) {
  const base = new Date(`${baseDate || shanghaiToday()}T00:00:00Z`);
  const t = Number.isNaN(base.getTime()) ? new Date() : base;
  const d = new Date(t.getTime() + n * 86400_000);
  return d.toISOString().slice(0, 10);
}

/** 负责人是否可唯一定位到真实成员（排除项目组/团队/大家/未知等非具体人）。 */
function canUniquelyResolveOwnerName(name) {
  const nm = String(name == null ? '' : name).trim();
  if (!nm) return false;
  const NON_PERSON = /^(项目组|团队|大家|全员|各位|相关(人员|同事)?|负责人|待定|未知)$/;
  if (NON_PERSON.test(nm)) return false;
  return Boolean(findUserByName(nm));
}

/** 本群近期已接收消息条数（真实来源范围；取不到返回 0） */
function groupHistoryCount(chatid) {
  if (!chatid) return 0;
  try {
    // 群频道 = 企业+机器人+群；读取该频道活动话题下已接收的用户消息条数（只读，不新建话题）
    const db = getConvDb();
    const channelId = `demo:bot:group:${chatid}`;
    const topic = db
      .prepare(`SELECT id FROM topics WHERE channel_id=? AND status='active' ORDER BY last_active_at DESC LIMIT 1`)
      .get(channelId);
    if (!topic) return 0;
    const row = db
      .prepare(`SELECT COUNT(*) AS n FROM messages WHERE topic_id=? AND sender='user'`)
      .get(topic.id);
    return row?.n || 0;
  } catch {
    return 0;
  }
}
