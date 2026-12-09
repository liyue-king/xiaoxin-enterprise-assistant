import crypto from 'node:crypto';
import {
  DSH_RUN_STATUS,
  DSH_TERMINAL_STATUSES,
  getDshRun,
  getLatestDshSession,
  getLatestDshRunEvent,
  submitDshRun,
} from './dshRunStore.js';
import {
  DSH_INTAKE_CARD_OBJECT_TYPE,
  presentationForRun,
} from './dshIntakeTools.js';
import { intakeReceiptForRun } from './dshIntakeReceipt.js';
import { projectNumberConfirmationForRun } from './dshProjectTools.js';
import { ACTIONS, makeAction } from '../botOutput/actionRegistry.js';
import { taskHandoff } from './store.js';
import {
  isMixedNavigationRequest,
  navigationRequestKind,
} from './navigation.js';
import { objectDeepLink } from '../workbenchLinks.js';
import { botHandoffPath } from '../authz/botHandoff.js';
import { isContactCreateRequest } from './actionPhrases.js';

const WRITE_REQUEST_PATTERNS = [
  /(?:新增|新建|创建|建个|加个|新加|添加|录入|导入).{0,16}(?:客户|公司|联系人|商机|项目|资产|任务)/,
  /(?:修改|更新|调整|改成|改为|推进|撤回|取消|删除|关闭|提交|审批|确认|分派|派给).{0,20}(?:客户|商机|项目|任务|合同|阶段|负责人)/,
  /(?:写|提交).{0,8}(?:日报|周报|进展|记录)/,
  /^(?:请|麻烦|帮我)?\s*(?:新增|新建|创建|建个|加个|新加|添加|录入|导入|修改|更新|调整|更正|改成|改为|推进|撤回|取消|删除|关闭|提交|审批|确认|分派|派给|记录|写)/,
  /给.{0,20}(?:派|分配|安排).{0,20}(?:任务|负责人)/,
];

const NEGATED_WRITE_CLAUSE_PATTERN =
  /(?:请勿|不要|无需|不用|不必|禁止|暂不|不能|不可以|别(?!忘记|忘))[^。！？；;\n，,]{0,160}/g;

const READ_COMPANY_QUERY_PATTERNS = [
  /(?:查询|查找|搜索|查|找|看看|查看|列出|显示).{0,30}(?:客户|公司|单位|企业)/,
  /(?:客户|公司|单位|企业).{0,20}(?:信息|资料|详情|有哪些|有几家|列表)/,
  /(?:有哪些|哪几家|有几家).{0,16}(?:客户|公司|单位|企业)/,
];

const READ_CUSTOMER_DETAIL_QUERY_PATTERNS = [
  /(?:查询|查找|搜索|查|找|看看|查看|列出|显示|整理).{0,60}(?:联系人|客户档案|客户详情|客户简报|拜访记录|沟通记录|互动记录|跟进记录)/,
  /(?:联系人|客户档案|客户详情|客户简报|拜访记录|沟通记录|互动记录|跟进记录).{0,20}(?:有哪些|是谁|多少人|列表|详情|整理)/,
];

const READ_EXECUTIVE_QUERY_PATTERNS = [
  /(?:找|查|搜|看看|对比|整理|参考).{0,40}(?:类似|历史|以前|上次).{0,24}(?:项目|案例|方案)/,
  /(?:项目|案例|方案).{0,24}(?:类似|历史|上次|以前|参考)/,
  /(?:查|找|搜|有没有|看看).{0,30}(?:知识库|资料|制度|技术文档|选型|案例库)/,
  /(?:知识库|技术文档|案例库).{0,30}(?:查|找|搜|有没有|哪些)/,
  /(?:早会|会议|纪要).{0,60}(?:怎么定|定了什么|决定|结论|谁没|行动项|完成|负责)/,
  /(?:上次|刚才).{0,24}(?:项目|会议|决定|方案|怎么定)/,
  /(?:商机).{0,48}(?:进展|概况|摘要|跟进|多久没|最后联系|该提醒|需要提醒)/,
  /(?:谁没|哪些人没).{0,24}(?:做|完成|交|跟进)/,
];

const EXPORT_COMPANY_LIST_PATTERNS = [
  /(?:导出|下载|生成).{0,24}(?:客户|公司).{0,24}(?:清单|列表|Excel|xlsx)/i,
  /(?:客户|公司).{0,24}(?:清单|列表).{0,12}(?:导出|下载|Excel|xlsx)/i,
];

function enabled(value) {
  return ['1', 'true', 'yes', 'on', 'dsh'].includes(String(value || '').trim().toLowerCase());
}

function positiveInteger(value, fallback, min = 1, max = 300000) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function csvSet(value) {
  return new Set(
    String(value || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

export function getDshRuntimeConfig() {
  return {
    engine: String(process.env.BUDDY_ENGINE || 'existing').trim().toLowerCase(),
    allowedUsers: csvSet(process.env.DSH_ALLOWED_USERS),
    provider: String(process.env.DSH_PROVIDER || process.env.LLM_PROVIDER || 'ctyun').trim(),
    baseUrl: String(process.env.LLM_BASE_URL || 'https://api.deepseek.com/v1').trim(),
    model: String(process.env.LLM_MODEL || 'deepseek-chat').trim(),
    waitMs: positiveInteger(process.env.DSH_TURN_WAIT_MS, 90000, 5000, 240000),
    followupMs: positiveInteger(process.env.DSH_FOLLOWUP_MS, 30 * 60 * 1000, 60000, 24 * 60 * 60 * 1000),
    ticketSecret: String(process.env.BUDDY_TOOL_TICKET_SECRET || ''),
  };
}

export function dshSelectedForActor(actor) {
  const cfg = getDshRuntimeConfig();
  if (cfg.engine !== 'dsh') return false;
  if (Buffer.byteLength(cfg.ticketSecret, 'utf8') < 32) return false;
  if (!cfg.allowedUsers.size) return false;
  const userid = String(actor?.userid || '').trim();
  return Boolean(userid) && cfg.allowedUsers.has(userid);
}

export function isDshWriteRequest(text) {
  const value = String(text || '').trim();
  const affirmative = value.replace(NEGATED_WRITE_CLAUSE_PATTERN, ' ');
  return WRITE_REQUEST_PATTERNS.some((pattern) => pattern.test(affirmative));
}

export function isExplicitDshCompanyQuery(text) {
  const value = String(text || '').trim();
  return Boolean(value) && (
    READ_COMPANY_QUERY_PATTERNS.some((pattern) => pattern.test(value))
    || READ_CUSTOMER_DETAIL_QUERY_PATTERNS.some((pattern) => pattern.test(value))
    || EXPORT_COMPANY_LIST_PATTERNS.some((pattern) => pattern.test(value))
  );
}

export function isExplicitDshAssistantQuery(text) {
  const value = String(text || '').trim();
  return Boolean(value)
    && READ_EXECUTIVE_QUERY_PATTERNS.some((pattern) => pattern.test(value));
}

export function shouldRouteToDsh({
  actor,
  text,
  context = {},
  confirmationAction,
}) {
  if (!dshSelectedForActor(actor)) return false;
  const value = String(text || '').trim();
  const actionValue = ['confirm', 'cancel'].includes(
    String(confirmationAction || '').trim().toLowerCase(),
  )
    ? String(confirmationAction).trim().toLowerCase()
    : '';
  if (!value && !actionValue) return false;
  // 联系人录入必须走原有的确认草稿流程（CAP-027）。DSH 当前只做商机接入
  // 草稿整理，不能把联系人写入交给它，否则会回复“没有联系人写入工具”。
  const activeTask = context?.activeTask || {};
  const activeContactTask = String(activeTask.kind || '') === 'contact.create'
    && !['succeeded', 'cancelled', 'failed'].includes(String(activeTask.status || '').toLowerCase());
  if (isContactCreateRequest(value) || activeContactTask) {
    return false;
  }
  if (actionValue) return true;
  return !navigationRequestKind(value) || isMixedNavigationRequest(value);
}

function safeEventSize(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0
    ? Math.round(number)
    : null;
}

function safeDeterministicInputMetadata(input = {}) {
  const attachment = input?.metadata?.attachment;
  if (!attachment || typeof attachment !== 'object') return null;
  const safe = {
    type: String(attachment.type || '').trim().slice(0, 40) || null,
    filename: String(attachment.filename || '').trim().slice(0, 255) || null,
    attachmentId: String(attachment.attachmentId || '').trim().slice(0, 200) || null,
    declaredSize: safeEventSize(attachment.declaredSize),
    actualSize: safeEventSize(attachment.actualSize),
    supportStatus: String(attachment.supportStatus || '').trim().slice(0, 80) || null,
    reasonCode: String(attachment.reasonCode || '').trim().slice(0, 120) || null,
  };
  return Object.values(safe).some((value) => value != null)
    ? { attachment: safe }
    : null;
}

/**
 * Record a deterministic, server-owned reply in the same DSH run ledger as
 * model turns. Navigation and personal commands can stay fast and safe while
 * still having one auditable run per inbound event.
 */
export function recordDeterministicDshTurn({
  input,
  context = {},
  traceId,
  response,
  kind = 'deterministic',
} = {}) {
  const tenant = String(input?.actor?.tenantId || 'demo');
  const actorUserId = String(input?.actor?.userid || '');
  const text = String(input?.text || '').trim();
  if (!input?.requestKey || !input?.scopeKey || !actorUserId || !response) {
    return {
      response: {
        kind: 'error',
        title: '请求无效',
        summary: '缺少可信身份、会话或回复内容。',
        status: 'failed',
      },
      meta: { route: 'dsh', status: 'failed', traceId },
    };
  }
  const fastPathKind = String(kind || 'deterministic').trim().slice(0, 80);
  const safeInputMetadata = safeDeterministicInputMetadata(input);
  const inputHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({
      actorUserId,
      scopeKey: input.scopeKey,
      text,
      fastPathKind,
      metadata: safeInputMetadata,
    }))
    .digest('hex');
  const submitted = submitDshRun({
    tenant,
    requestKey: `${input.requestKey}:dsh`,
    scopeKey: input.scopeKey,
    actorUserId,
    inputHash,
    channel: String(input.source || input.channel?.type || ''),
    taskId: context?.activeTask?.id || null,
    engineVersion: 'dsh-fast-path-1',
    metadata: {
      input: {
        text,
        channel: input.channel || null,
        conversationId: input.conversationId || null,
        messageId: input.messageId || null,
        source: input.source || '',
        deterministic: fastPathKind,
        ...(safeInputMetadata || {}),
      },
      actor: {
        userid: actorUserId,
        name: String(input.actor?.name || ''),
      },
      context: {
        activeDrafts: (context?.activeDrafts || []).slice(0, 3),
        activeTask: taskHandoff(context?.activeTask),
      },
    },
    terminalResult: {
      title: String(response.title || '小新').slice(0, 300),
      summary: String(response.summary || '').slice(0, 12000),
      status: String(response.status || 'completed').slice(0, 80),
      fastPath: fastPathKind,
    },
  });
  if (submitted.kind === 'conflict') {
    return {
      response: {
        kind: 'error',
        title: '请求标识冲突',
        summary: '同一请求标识对应了不同身份、会话或正文，已拒绝执行。',
        status: 'conflict',
      },
      meta: {
        route: 'dsh',
        requestKey: input.requestKey,
        traceId,
        status: 'conflict',
      },
    };
  }
  const runId = submitted.run.id;
  return {
    response: {
      ...response,
      runId,
      requestId: input.requestKey,
    },
    meta: {
      route: 'dsh',
      requestKey: input.requestKey,
      traceId,
      runId,
      replayed: submitted.kind === 'replay',
      status: response.status || 'completed',
      fastPath: fastPathKind,
    },
  };
}

function runChannelType(run) {
  try {
    const metadata = JSON.parse(String(run.metadata_json || '{}'));
    return String(metadata?.input?.channel?.type || '').trim().toLowerCase();
  } catch {
    return '';
  }
}

function receiptLinkForRun(run, objectType, objectId) {
  const deep = objectDeepLink({ objectType, id: objectId });
  if (!deep?.url) return null;
  let path = deep.path;
  const channelType = runChannelType(run);
  const privateBotTurn = String(run.channel || '').trim().toLowerCase() !== 'web'
    && channelType !== 'group'
    && channelType !== 'groupchat';
  if (privateBotTurn) {
    path = botHandoffPath(run.actor_user_id, deep.path) || deep.path;
  }
  try {
    return new URL(path, deep.url).href;
  } catch {
    return null;
  }
}

function completedIntakeResponse(run) {
  const receipt = intakeReceiptForRun(run);
  if (!receipt) return null;
  const view = receipt.view || {};
  const fields = [
    ['客户', view.customer],
    ['联系人', view.contact],
    ['商机', view.name],
    ['业务类型', view.businessType],
    ['金额', Number.isFinite(view.amountYuan) ? `${view.amountYuan} 元` : null],
    ['下一步', view.nextStep],
    ['商机编号', receipt.number],
    ['客户 ID', receipt.companyId],
    ['联系人 ID', receipt.contactId],
    ['商机 ID', receipt.opportunityId],
  ]
    .filter(([, value]) => value != null && String(value).trim() !== '')
    .map(([label, value]) => ({ label, value: String(value).trim() }));
  const completed = receipt.outcome === 'completed';
  const title = completed ? '商机已建档' : '商机录入结果待核对';
  const summary = completed
    ? '服务端已完成客户、联系人、商机和关联关系写入。以下信息来自业务回执。'
    : '至少一个业务子项状态不明确或仅部分完成。请按对象 ID 核对，不要直接重复提交。';
  const opportunityId = receipt.twentyId || receipt.opportunityId;
  const link = opportunityId
    ? receiptLinkForRun(run, 'opportunity', opportunityId)
    : null;
  return {
    kind: completed ? 'result' : 'error',
    title,
    summary,
    status: completed ? 'completed' : 'unknown',
    runId: run.id,
    fields,
    objectRef: opportunityId
      ? { type: 'opportunity', id: opportunityId }
      : undefined,
    links: link
      ? [{ title: '打开已建档商机', url: link }]
      : undefined,
  };
}

function responseFromRun(run) {
  if (run.status === DSH_RUN_STATUS.COMPLETED) {
    const result = run.result || {};
    const presentation = presentationForRun(run.id);
    if (presentation) {
      return {
        response: {
          kind: 'confirmation',
          title: presentation.title,
          summary: presentation.summary,
          status: 'awaiting_confirmation',
          fields: presentation.fields,
          runId: run.id,
          objectRef: {
            type: 'change_draft',
            id: presentation.draftId,
            revision: presentation.revision,
          },
          actions: [
            {
              ...makeAction(ACTIONS.CONFIRM_DRAFT, {
                ownerUserid: run.actor_user_id,
                requestId: run.scope_key,
                draftId: presentation.draftId,
                expectedRevision: presentation.revision,
                objectType: DSH_INTAKE_CARD_OBJECT_TYPE,
                objectId: presentation.draftId,
              }),
              objectId: presentation.draftId,
              draftId: presentation.draftId,
              expectedRevision: presentation.revision,
              runId: run.id,
              requestId: run.scope_key,
            },
            {
              ...makeAction(ACTIONS.CANCEL_DRAFT, {
                ownerUserid: run.actor_user_id,
                requestId: run.scope_key,
                draftId: presentation.draftId,
                expectedRevision: presentation.revision,
                objectType: DSH_INTAKE_CARD_OBJECT_TYPE,
                objectId: presentation.draftId,
              }),
              objectId: presentation.draftId,
              draftId: presentation.draftId,
              expectedRevision: presentation.revision,
              runId: run.id,
              requestId: run.scope_key,
            },
          ],
        },
        metaStatus: 'awaiting_input',
      };
    }
    const projectNumberConfirmation = projectNumberConfirmationForRun(run.id);
    if (projectNumberConfirmation) {
      const actionBase = {
        ownerUserid: run.actor_user_id,
        requestId: run.scope_key,
        objectType: 'agent_confirmation',
        objectId: projectNumberConfirmation.confirmationId,
      };
      return {
        response: {
          kind: 'confirmation',
          title: projectNumberConfirmation.title,
          summary: projectNumberConfirmation.summary,
          status: 'awaiting_confirmation',
          fields: projectNumberConfirmation.fields,
          runId: run.id,
          actions: [
            {
              ...makeAction(ACTIONS.AGENT_CONFIRM, actionBase),
              objectType: 'agent_confirmation',
              objectId: projectNumberConfirmation.confirmationId,
              runId: run.id,
              requestId: run.scope_key,
            },
            {
              ...makeAction(ACTIONS.CANCEL, actionBase),
              objectType: 'agent_confirmation',
              objectId: projectNumberConfirmation.confirmationId,
              runId: run.id,
              requestId: run.scope_key,
            },
          ],
        },
        metaStatus: 'awaiting_input',
      };
    }
    const intakeReceipt = completedIntakeResponse(run);
    if (intakeReceipt) {
      return {
        response: intakeReceipt,
        metaStatus: intakeReceipt.status === 'completed' ? 'completed' : 'unknown',
      };
    }
    const artifactEvent = getLatestDshRunEvent(run.id, 'artifact.created');
    const artifact = artifactEvent?.payload;
    const validArtifact = Boolean(
      artifact
      && (
        /^art-[A-Za-z0-9_-]+$/.test(String(artifact.artifactId || ''))
        && String(artifact.filename || '').trim()
      ),
    );
    const response = {
      kind: validArtifact ? 'file' : 'answer',
      title: String(result.title || '小新'),
      summary: String(result.summary || result.finalResponse || '任务已完成。').slice(0, 12000),
      status: 'completed',
      runId: run.id,
    };
    if (validArtifact) {
      response.artifactIds = [String(artifact.artifactId)];
      response.objectRef = {
        type: 'artifact',
        id: String(artifact.artifactId),
      };
      response.actions = [{
        type: 'open_file',
        label: '下载文件',
        objectType: 'artifact',
        objectId: String(artifact.artifactId),
      }];
    }
    return { response, metaStatus: 'completed' };
  }
  if (run.status === DSH_RUN_STATUS.AWAITING_INPUT) {
    const result = run.result || {};
    return {
      response: {
        kind: 'clarification',
        title: String(result.title || '需要补充信息'),
        summary: String(result.summary || '请补充必要信息。').slice(0, 12000),
        status: 'awaiting_input',
        runId: run.id,
      },
      metaStatus: 'awaiting_input',
    };
  }
  if (run.status === DSH_RUN_STATUS.CANCELLED) {
    return {
      response: {
        kind: 'answer',
        title: '已取消',
        summary: '任务已取消。若取消前已调用工具，相关数据仍可能已经写入，请按执行回执或相关业务对象核对。',
        status: 'cancelled',
        runId: run.id,
      },
      metaStatus: 'cancelled',
    };
  }
  if (run.status === DSH_RUN_STATUS.UNKNOWN) {
    return {
      response: {
        kind: 'error',
        title: '执行结果待核对',
        summary: '模型运行中断，结果待核对，可能已写入业务数据，请按执行回执或相关业务对象核对。',
        status: 'unknown',
        runId: run.id,
      },
      metaStatus: 'unknown',
    };
  }
  const message = run.error_code === 'MODEL_TIMEOUT'
    ? '模型响应超时，请稍后重试。'
    : '模型服务暂时不可用，请稍后重试。';
  return {
    response: {
      kind: 'error',
      title: '暂未处理',
      summary: message,
      status: 'retryable_error',
      runId: run.id,
    },
    metaStatus: 'retryable_error',
  };
}

export function responseFromDshRun(run) {
  return responseFromRun(run);
}

async function waitForTerminalRun(runId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let run = getDshRun(runId);
  while (run && !DSH_TERMINAL_STATUSES.includes(run.status) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    run = getDshRun(runId);
  }
  return run;
}

export async function runDshTurn({
  input,
  context,
  traceId,
  waitMs,
}) {
  const cfg = getDshRuntimeConfig();
  const tenant = String(input.actor?.tenantId || 'demo');
  const actorUserId = String(input.actor?.userid || '');
  const confirmationAction = ['confirm', 'cancel'].includes(
    String(input.confirmationAction || '').trim().toLowerCase(),
  )
    ? String(input.confirmationAction).trim().toLowerCase()
    : '';
  const text = String(input.text || '').trim()
    || (confirmationAction === 'confirm' ? '确认' : '')
    || (confirmationAction === 'cancel' ? '取消' : '');
  const confirmationTarget = confirmationAction && input.confirmationTarget
    && typeof input.confirmationTarget === 'object'
    ? {
      draftId: String(input.confirmationTarget.draftId || '').trim().slice(0, 200),
      expectedRevision: Number.isInteger(Number(input.confirmationTarget.expectedRevision))
        ? Number(input.confirmationTarget.expectedRevision)
        : null,
      runId: String(input.confirmationTarget.runId || '').trim().slice(0, 200),
    }
    : null;
  const inputHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(
      confirmationAction
        ? {
          actorUserId,
          scopeKey: input.scopeKey,
          text,
          confirmationAction,
          confirmationTarget,
        }
        : { actorUserId, scopeKey: input.scopeKey, text },
    ))
    .digest('hex');
  const resumeSessionId = getLatestDshSession({
    tenant,
    scopeKey: input.scopeKey,
    actorUserId,
  });
  const submitted = submitDshRun({
    tenant,
    // The user turn is the idempotency boundary. A stale turn reclaim or a
    // network retry must attach to the same DSH run instead of paying for a
    // second model execution.
    requestKey: `${input.requestKey}:dsh`,
    scopeKey: input.scopeKey,
    actorUserId,
    inputHash,
    channel: String(input.source || input.channel?.type || ''),
    taskId: context?.activeTask?.id || null,
    engineVersion: 'dsh-0.2.2-rc.5',
    metadata: {
      taskOwnership: context?.activeTask ? 'context' : 'none',
      input: {
        text,
        confirmationAction: confirmationAction || null,
        confirmationTarget,
        channel: input.channel || null,
        conversationId: input.conversationId || null,
        messageId: input.messageId || null,
        source: input.source || '',
        receivedAt: input.receivedAt || new Date().toISOString(),
      },
      actor: {
        userid: actorUserId,
        name: String(input.actor?.name || ''),
        roles: Array.isArray(input.actor?.roles) ? input.actor.roles : [],
      },
      context: {
        recentMessages: (context?.recentMessages || []).slice(-6).map((message) => ({
          role: String(message.role || '').slice(0, 40),
          content: String(message.content || '').slice(0, 1800),
        })),
        conversationMemory: (context?.conversationMemory || []).slice(-6).map((entry) => ({
          content: String(entry.content || '').slice(0, 1200),
          createdAt: entry.createdAt || null,
        })),
        memorySummary: String(context?.memorySummary || '').slice(0, 4000),
        contextBudget: context?.contextBudget || null,
        activeDrafts: (context?.activeDrafts || []).slice(0, 3),
        pendingProjectNumber: (
          context?.pendingProjectNumber
          && typeof context.pendingProjectNumber === 'object'
        ) ? {
            count: Math.max(0, Number(context.pendingProjectNumber.count) || 0),
            ambiguous: context.pendingProjectNumber.ambiguous === true,
            preview: context.pendingProjectNumber.preview
              && typeof context.pendingProjectNumber.preview === 'object'
              ? {
                name: String(context.pendingProjectNumber.preview.name || '').slice(0, 200),
                businessType: String(
                  context.pendingProjectNumber.preview.businessType || '',
                ).slice(0, 120),
                expiresAt: String(
                  context.pendingProjectNumber.preview.expiresAt || '',
                ).slice(0, 80),
              }
              : null,
          }
          : null,
        activeTask: taskHandoff(context?.activeTask),
        suspendedTasks: (context?.suspendedTasks || [])
          .slice(-3)
          .map(taskHandoff)
          .filter(Boolean),
        resumableTasks: (context?.resumableTasks || [])
          .slice(0, 5)
          .map(taskHandoff)
          .filter(Boolean),
      },
      resumeSessionId,
    },
  });

  if (submitted.kind === 'conflict') {
    return {
      response: {
        kind: 'error',
        title: '请求标识冲突',
        summary: '同一请求标识对应了不同身份、会话或正文，已拒绝执行。',
        status: 'conflict',
      },
      meta: {
        route: 'dsh',
        requestKey: input.requestKey,
        traceId,
        status: 'conflict',
      },
    };
  }

  const run = await waitForTerminalRun(
    submitted.run.id,
    Number.isFinite(Number(waitMs))
      ? Number(waitMs)
      : (
        String(input.source || '').trim().toLowerCase() === 'web'
          ? Math.min(cfg.waitMs, 5000)
          : cfg.waitMs
      ),
  );
  if (!run || !DSH_TERMINAL_STATUSES.includes(run.status)) {
    return {
      response: {
        kind: 'answer',
        title: '任务处理中',
        summary: '任务已受理，正在由隔离运行器处理。页面会自动刷新结果。',
        status: 'processing',
        runId: submitted.run.id,
      },
      meta: {
        route: 'dsh',
        requestKey: input.requestKey,
        traceId,
        runId: submitted.run.id,
        replayed: submitted.kind === 'replay',
        status: 'processing',
      },
    };
  }

  const mapped = responseFromRun(run);
  return {
    ...mapped,
    meta: {
      route: 'dsh',
      requestKey: input.requestKey,
      traceId,
      runId: run.id,
      dshSessionId: run.dsh_session_id || null,
      replayed: submitted.kind === 'replay',
      status: mapped.metaStatus,
    },
  };
}
