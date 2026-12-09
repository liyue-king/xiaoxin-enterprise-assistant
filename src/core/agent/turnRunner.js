/** D1: Agent 本轮总编排；模型/工具通过 deps 注入，未配置时明确失败，不回落 legacy。 */
import crypto from 'node:crypto';
import {
  appendAgentMessage,
  claimTurn,
  createAgentTask,
  finishTurn,
  pinTurnEngine,
  updateAgentTask,
} from './store.js';
import { createTask, applyFields } from './taskState.js';
import { buildContext } from './context.js';
import { decideTurn, normalizeDecision, validateDecision } from './decideTurn.js';
import { modelClient } from './modelClient.js';
import { setTraceRoute, recordEvent } from './trace.js';
import { isCustomerCreateRequest } from './actionPhrases.js';
import {
  actionDecision,
  advanceActionQueue,
  currentQueuedAction,
  isMultiActionTask,
  queueControl,
  remainingActionCount,
} from './actionQueue.js';

const ACTION_LABELS = {
  'customer.create': '新建客户',
  'customer.list': '查询客户',
  'contact.create': '新增联系人',
  'contact.list': '查询联系人',
  'opportunity.create': '新建商机',
  'opportunity.list': '查询商机',
  'opportunity.update': '修改商机',
  'opportunity.stage.change': '推进商机阶段',
  'opportunity.followup.add': '新增商机跟进',
  'project.number.generate': '生成项目编号',
  'project.number.list': '查询项目编号',
  'project.list': '查询项目',
  'project.detail': '查看项目',
  'task.list': '查询任务',
};

const EXPLICIT_ACTION_PATTERNS = [
  { intent: 'customer.create', summary: '新建客户', pattern: /(?:新增|新建|创建|建个|导入)(?:一家)?(?:新)?(?:客户|公司)/ },
  { intent: 'contact.create', summary: '新增联系人', pattern: /(?:新增|新建|添加|录入).{0,8}联系人/ },
  { intent: 'opportunity.create', summary: '新建商机', pattern: /(?:新增|新建|创建|建个).{0,8}商机/ },
  { intent: 'opportunity.update', summary: '修改商机', pattern: /(?:修改|调整|更正|改成|改为).{0,30}(?:商机|金额|成交日|负责人)|(?:商机|金额|成交日).{0,20}(?:修改|调整|更正|改成|改为)/ },
  { intent: 'opportunity.stage.change', summary: '调整商机阶段', pattern: /(?:推进|调整|修改|改成|改为).{0,20}阶段|阶段.{0,20}(?:推进|调整|修改|改成|改为)/ },
  { intent: 'opportunity.followup.add', summary: '记录跟进', pattern: /(?:新增|添加|记录|记一条|记条).{0,20}跟进|跟进.{0,20}(?:记录|记一下)/ },
  { intent: 'project.number.generate', summary: '生成项目编号', pattern: /(?:生成|申请|登记).{0,12}项目编号/ },
];

function detectExplicitMultiActions(text) {
  const value = String(text || '');
  const hasSequence = /[；;]|同时|并且|然后|随后|再|顺便|另外/.test(value);
  if (!hasSequence) return [];
  const segments = splitActionSegments(value);
  return EXPLICIT_ACTION_PATTERNS
    .map((item) => {
      const evidenceText = segments.find((segment) => (
        item.intent === 'customer.create'
          ? isCustomerCreateRequest(segment)
          : item.pattern.test(segment)
      ));
      return evidenceText ? { ...item, evidenceText } : null;
    })
    .filter(Boolean)
    .map(({ intent, summary, evidenceText }) => ({
      intent,
      summary,
      evidenceText,
      fieldUpdates: [],
      entityReferences: [],
    }));
}

function splitActionSegments(text) {
  return String(text || '')
    .split(/[；;]|同时|并且|然后|随后|再|顺便|另外/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function multiActionPlanResponse(decision) {
  const actions = Array.isArray(decision.actions) ? decision.actions : [];
  const lines = actions.map((action, index) => {
    const summary = String(action.summary || '').trim();
    return `${index + 1}. ${ACTION_LABELS[action.intent] || action.intent}${summary ? '：' + summary : ''}`;
  });
  return {
    title: `已识别 ${actions.length} 个动作，暂未执行`,
    summary: [
      ...lines,
      '动作已保存。回复“执行第一项”开始；每次只处理一项，写操作仍会单独确认。',
      '确认完成后回复“继续”处理下一项。本次没有写入任何业务数据。',
    ].join('\n'),
  };
}

function quickContinuationDecision(context) {
  const task = context.activeTask;
  const text = String(context.currentMessage?.text || '').trim();
  if (!task || task.kind !== 'opportunity.create' || !text) return null;
  if (task.slots?.businessType || task.slots?.industry) return null;
  if (text.length > 200 || /[?？]|(?:查询|查一下|列表|看板|打开|取消|删除|改成|改为)/.test(text)) return null;
  const matched = text.match(/(工业视觉|AI智慧视觉|智慧园区|AGV集成)/i);
  if (!matched) return null;
  return normalizeDecision({
    relation: 'continue_task',
    intent: 'opportunity.create',
    taskId: task.id,
    fieldUpdates: [{
      field: 'businessType',
      operation: 'set',
      value: matched[1],
      evidence: matched[1],
    }],
    actions: [],
    entityReferences: [],
  });
}

function quickExplicitBusinessDecision(context) {
  const text = String(context.currentMessage?.text || '').trim();
  if (!text) return null;
  const active = context.activeTask;
  // A direct create command can use the existing handler's field parsers
  // without paying for an intent-classification round trip.
  if (/^(?:请|麻烦|帮我)?\s*(?:添加|新增|新建|创建|建个|录入|加个|新加).{0,8}商机/.test(text)) {
    const fieldUpdates = [];
    const labeledValue = (labels) => {
      const match = text.match(new RegExp(`(?:${labels})\\s*[：:]\\s*([^，,。；;\\n]+)`));
      return match?.[1]?.trim() || '';
    };
    const naturalValue = (labels, fields) => {
      const match = text.match(new RegExp(`(?:^|[，,。；;]\\s*)(?:${labels})\\s*([^，,。；;\\n]+?)(?=\\s+(?:${fields})|$)`));
      return match?.[1]?.trim() || '';
    };
    const fields = '名称|客户|公司|业务类型|行业|主维护人|决策负责人|金额|预计成交日|成交日|落地日|需求|要求|来源|联系人';
    const name = labeledValue('项目|名称|商机名称');
    const customer = labeledValue('客户|公司') || naturalValue('客户|公司', fields);
    const businessType = labeledValue('业务类型|行业');
    if (name) fieldUpdates.push({ field: 'name', operation: 'set', value: name, evidence: name });
    if (customer) fieldUpdates.push({ field: 'customer', operation: 'set', value: customer, evidence: customer });
    if (businessType) fieldUpdates.push({ field: 'businessType', operation: 'set', value: businessType, evidence: businessType });
    return {
      relation: active ? 'new_task' : 'new_task',
      intent: 'opportunity.create',
      fieldUpdates,
      entityReferences: [],
      actions: [],
      clarification: null,
    };
  }
  if (/^(?:请|麻烦|帮我)?\s*(?:添加|新增|新建|创建|建个|录入)(?:一家)?(?:新)?(?:客户|公司)/.test(text)) {
    return {
      relation: active ? 'new_task' : 'new_task',
      intent: 'customer.create',
      fieldUpdates: [],
      entityReferences: [],
      actions: [],
      clarification: null,
    };
  }
  if (/^(?:请|麻烦|帮我)?\s*(?:添加|新增|新建|创建|录入).{0,8}联系人/.test(text)) {
    return {
      relation: active ? 'new_task' : 'new_task',
      intent: 'contact.create',
      fieldUpdates: [],
      entityReferences: [],
      actions: [],
      clarification: null,
    };
  }
  return null;
}

function responseText(response) {
  return [
    response?.title,
    response?.summary,
    ...(Array.isArray(response?.fields)
      ? response.fields.map((field) => `${field.label}：${field.value ?? field.after ?? ''}`)
      : []),
  ].filter(Boolean).join('\n');
}

function clarificationResponse(decision) {
  return {
    kind: 'clarification',
    status: 'awaiting_input',
    title: '需要补充信息',
    summary: String(decision.clarification || '').trim() || '请再具体说明要办理的对象或内容。',
  };
}

export async function handleAgentTurn(input, deps = {}) {
  const requestKey = String(input.requestKey || '');
  if (!requestKey) return { response: { title: '⚠️ 缺少 requestKey', summary: '' }, meta: { route: 'agent', status: 'retryable_error' } };
  const traceId = String(input.traceId || crypto.randomUUID());
  const inputHash = crypto
    .createHash('sha256')
    .update(String(input.confirmationAction || '')
      ? JSON.stringify({
        text: String(input.text || ''),
        confirmationAction: String(input.confirmationAction || ''),
      })
      : String(input.text || ''))
    .digest('hex')
    .slice(0, 16);
  const claim = claimTurn({ requestKey, scopeKey: input.scopeKey, actorUserId: input.actor?.userid, inputHash, traceId, codeHash: String(input.codeHash || 'dev') });
  if (claim.kind === 'replay') {
    const replayStatus = {
      AWAITING_INPUT: 'awaiting_input',
      PROCESSING: 'processing',
      RETRYABLE_ERROR: 'retryable_error',
      CANCELLED: 'cancelled',
    }[String(claim.row?.status || '').toUpperCase()] || 'completed';
    return {
      response: claim.response || { title: '已处理', summary: '' },
      meta: {
        route: claim.row?.engine === 'dsh' ? 'dsh' : 'agent',
        requestKey,
        traceId,
        replayed: true,
        status: replayStatus,
      },
    };
  }
  if (claim.kind === 'conflict') return { response: { title: '⚠️ 请求标识冲突', summary: '同一 requestKey 的身份、会话或正文不一致' }, meta: { route: 'agent', requestKey, traceId, status: 'conflict' } };
  if (claim.kind === 'processing') {
    let savedResponse = null;
    try {
      savedResponse = claim.row?.response_json ? JSON.parse(claim.row.response_json) : null;
    } catch {
      savedResponse = null;
    }
    let runId = String(savedResponse?.runId || '').trim() || null;
    if (!runId) {
      const { getDshRunByRequestKey } = await import('./dshRunStore.js');
      runId = String(getDshRunByRequestKey({
        requestKey: `${requestKey}:dsh`,
      })?.id || '').trim() || null;
    }
    if (runId) {
      const { DSH_TERMINAL_STATUSES, getDshRun } = await import('./dshRunStore.js');
      const run = getDshRun(runId);
      if (run && DSH_TERMINAL_STATUSES.includes(run.status)) {
        const { responseFromDshRun } = await import('./dshEngine.js');
        const mapped = responseFromDshRun(run);
        const turnStatus = ['retryable_error', 'unknown'].includes(mapped.metaStatus)
          ? 'RETRYABLE_ERROR'
          : (mapped.metaStatus === 'awaiting_input'
            ? 'AWAITING_INPUT'
            : (mapped.metaStatus === 'cancelled' ? 'CANCELLED' : 'COMPLETED'));
        finishTurn(requestKey, mapped.response, turnStatus);
        return {
          response: mapped.response,
          meta: {
            route: 'dsh',
            requestKey,
            traceId,
            runId,
            replayed: true,
            status: mapped.metaStatus,
          },
        };
      }
    }
    const response = savedResponse || (runId ? {
      kind: 'answer',
      status: 'processing',
      title: '任务处理中',
      summary: '任务已受理，正在由隔离运行器处理。页面会自动刷新结果。',
      runId,
    } : {
      title: '处理中',
      summary: '同一请求正在执行，请勿重复提交',
      status: 'processing',
    });
    if (runId && !savedResponse?.runId) {
      finishTurn(requestKey, response, 'PROCESSING');
    }
    return {
      response,
      meta: {
        route: runId ? 'dsh' : 'agent',
        requestKey,
        traceId,
        runId,
        replayed: true,
        status: 'processing',
      },
    };
  }
  const pinnedEngine = ['dsh', 'existing'].includes(String(claim.row?.engine || ''))
    ? String(claim.row.engine)
    : '';
  appendAgentMessage({ scopeKey: input.scopeKey, actorUserId: input.actor?.userid, role: 'user', content: input.text });
  setTraceRoute('agent');
  try {
    const context = deps.context ? await deps.context.build(input) : buildContext({ userid: input.actor?.userid, chattype: input.channel?.type || 'single', chatid: input.channel?.id || '', text: input.text, scopeKey: input.scopeKey });
    const queueCommand = isMultiActionTask(context.activeTask)
      ? queueControl(context.currentMessage?.text || input.text)
      : null;
    if (queueCommand) {
      if (!pinnedEngine) pinTurnEngine(requestKey, 'existing');
      const task = context.activeTask;
      const expectedOrdinal = Number(task.actionIndex || 0) + 1;
      if (queueCommand.ordinal && queueCommand.ordinal !== expectedOrdinal) {
        const response = {
          title: '请按顺序处理动作',
          summary: `当前应先处理第 ${expectedOrdinal} 项，完成后再继续第 ${queueCommand.ordinal} 项。`,
          status: 'awaiting_input',
        };
        finishTurn(requestKey, response, 'AWAITING_INPUT');
        appendAgentMessage({ scopeKey: input.scopeKey, actorUserId: input.actor?.userid, role: 'assistant', content: responseText(response) });
        return { response, meta: { route: 'agent', requestKey, traceId, status: 'awaiting_input', taskId: task.id } };
      }
      const { listPendingConfirmations } = await import('./confirmations.js');
      const pending = listPendingConfirmations(input.scopeKey, input.actor?.userid);
      if (pending.length) {
        const response = {
          title: '当前动作待确认',
          summary: '请先确认或取消当前动作，确认完成后回复“继续”处理下一项。',
          status: 'awaiting_confirmation',
        };
        finishTurn(requestKey, response, 'AWAITING_INPUT');
        appendAgentMessage({ scopeKey: input.scopeKey, actorUserId: input.actor?.userid, role: 'assistant', content: responseText(response) });
        return { response, meta: { route: 'agent', requestKey, traceId, status: 'awaiting_confirmation', taskId: task.id } };
      }
      const action = currentQueuedAction(task);
      if (!action) {
        const response = { title: '待办动作已处理完', summary: '当前没有剩余动作。', status: 'completed' };
        finishTurn(requestKey, response);
        return { response, meta: { route: 'agent', requestKey, traceId, status: 'completed', taskId: task.id } };
      }
      const sourceText = String(action.sourceText || action.evidenceText || task.queueSourceText || input.text);
      const queuedDecision = normalizeDecision(actionDecision(task, action));
      const evidenceContext = {
        ...context,
        currentMessage: { ...(context.currentMessage || {}), text: String(task.queueSourceText || input.text) },
        activeTask: task,
      };
      const checked = validateDecision(queuedDecision, evidenceContext);
      if (!checked.ok) throw Object.assign(new Error('INVALID_QUEUED_ACTION:' + checked.errors.join(',')), { code: 'INVALID_DECISION' });
      const queuedContext = {
        ...context,
        currentMessage: { ...(context.currentMessage || {}), text: sourceText },
        activeTask: task,
      };
      const result = await deps.loop.run({
        input: { ...input, text: sourceText },
        context: queuedContext,
        decision: queuedDecision,
      });
      const resultStatus = String(result?.status || result?.response?.status || 'awaiting_input');
      let response = result?.response || { title: '暂未完成当前动作', summary: '', status: 'awaiting_input' };
      const completed = ['completed', 'ok', 'succeeded'].includes(resultStatus);
      if (completed) {
        const updated = advanceActionQueue(task);
        updateAgentTask(updated);
        const remaining = remainingActionCount(updated);
        response = {
          ...response,
          summary: [
            response.summary,
            remaining
              ? `本项已完成。剩余 ${remaining} 项，回复“继续”处理下一项。`
              : '全部待办动作已完成。',
          ].filter(Boolean).join('\n'),
          status: remaining ? 'awaiting_input' : 'completed',
        };
        finishTurn(requestKey, response, remaining ? 'AWAITING_INPUT' : 'COMPLETED');
        appendAgentMessage({ scopeKey: input.scopeKey, actorUserId: input.actor?.userid, role: 'assistant', content: responseText(response) });
        return {
          response,
          meta: {
            route: 'agent',
            requestKey,
            traceId,
            status: remaining ? 'awaiting_input' : 'completed',
            taskId: updated.id,
            remainingActions: remaining,
          },
        };
      }
      finishTurn(requestKey, response, resultStatus === 'awaiting_confirmation' ? 'AWAITING_INPUT' : 'COMPLETED');
      appendAgentMessage({ scopeKey: input.scopeKey, actorUserId: input.actor?.userid, role: 'assistant', content: responseText(response) });
      return {
        response,
        meta: {
          route: 'agent',
          requestKey,
          traceId,
          status: resultStatus,
          taskId: task.id,
          remainingActions: remainingActionCount(task),
        },
      };
    }
    const { shouldRouteToDsh, runDshTurn } = await import('./dshEngine.js');
    const routeToDsh = pinnedEngine === 'dsh' || (
      !pinnedEngine
      && shouldRouteToDsh({
        actor: input.actor,
        scopeKey: input.scopeKey,
        text: input.text,
        context,
        confirmationAction: input.confirmationAction,
      })
    );
    if (!pinnedEngine) pinTurnEngine(requestKey, routeToDsh ? 'dsh' : 'existing');
    if (routeToDsh) {
      const dshResult = await runDshTurn({
        input,
        context,
        traceId,
      });
      const dshStatus = String(dshResult.meta?.status || 'completed');
      const turnStatus = dshStatus === 'processing'
        ? 'PROCESSING'
        : (
          ['retryable_error', 'unknown'].includes(dshStatus)
            ? 'RETRYABLE_ERROR'
            : (dshStatus === 'awaiting_input' ? 'AWAITING_INPUT' : 'COMPLETED')
        );
      finishTurn(requestKey, dshResult.response, turnStatus);
      appendAgentMessage({
        scopeKey: input.scopeKey,
        actorUserId: input.actor?.userid,
        role: 'assistant',
        content: responseText(dshResult.response),
      });
      recordEvent({
        type: 'dsh_run',
        runId: dshResult.meta?.runId || null,
        status: dshStatus,
        dshSessionId: dshResult.meta?.dshSessionId || null,
      });
      return dshResult;
    }
    const quickDecision = quickContinuationDecision(context)
      || quickExplicitBusinessDecision(context);
    if (!quickDecision && typeof deps.decide !== 'function' && !deps.model && !modelClient) {
      throw Object.assign(new Error('AGENT_MODEL_NOT_CONFIGURED'), { code: 'AGENT_MODEL_NOT_CONFIGURED' });
    }
    recordEvent({ type: 'model_input', text: String(input.text || '').slice(0, 200), recentMessages: (context.recentMessages || []).slice(-4).map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 300) })), activeSlots: context.activeTask?.slots || {} });
    const rawDecision = quickDecision || (typeof deps.decide === 'function'
      ? await deps.decide(context, input)
      : await decideTurn(context, { model: deps.model || modelClient }));
    let decision = normalizeDecision(rawDecision);
    const explicitActions = detectExplicitMultiActions(context.currentMessage?.text || input.text);
    if (decision.intent !== 'multi_action' && explicitActions.length > 1) {
      decision = normalizeDecision({
        ...decision,
        intent: 'multi_action',
        actions: explicitActions,
      });
    }
    recordEvent({ type: 'model_decision', relation: decision.relation, intent: decision.intent, taskId: decision.taskId || null, actionCount: Array.isArray(decision.actions) ? decision.actions.length : 0, recentMessages: (context.recentMessages || []).slice(-4).map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 300) })), activeSlots: context.activeTask?.slots || {} });
    const checked = validateDecision(decision, context);
    if (!checked.ok) throw Object.assign(new Error('INVALID_DECISION:' + checked.errors.join(',')), { code: 'INVALID_DECISION' });
    if (decision.intent === 'multi_action') {
      if (context.activeTask) {
        const { cancelPendingConfirmations } = await import('./confirmations.js');
        cancelPendingConfirmations(input.scopeKey, input.actor?.userid);
        const suspended = {
          ...context.activeTask,
          status: 'suspended',
          suspendedStatus: context.activeTask.status,
          revision: Number(context.activeTask.revision || 1) + 1,
        };
        updateAgentTask(suspended);
      }
      const actionSegments = splitActionSegments(input.text);
      const actionQueue = decision.actions.map((action, index) => ({
        ...action,
        status: 'queued',
        sourceText: String(action.sourceText || action.evidenceText || actionSegments[index] || input.text),
      }));
      const task = createTask({
        id: 'task-' + crypto.randomUUID(),
        kind: 'multi_action',
        capabilityId: '',
        actionQueue,
        actionIndex: 0,
        queueSourceText: String(input.text || ''),
      });
      createAgentTask({
        id: task.id,
        scopeKey: input.scopeKey,
        actorUserId: input.actor?.userid,
        kind: task.kind,
        capabilityId: task.capabilityId,
        status: task.status,
        revision: task.revision,
        slots: task.slots,
        fieldSources: task.fieldSources,
        actionQueue: task.actionQueue,
        actionIndex: task.actionIndex,
        queueSourceText: task.queueSourceText,
      });
      const response = multiActionPlanResponse(decision);
      finishTurn(requestKey, response, 'AWAITING_INPUT');
      appendAgentMessage({
        scopeKey: input.scopeKey,
        actorUserId: input.actor?.userid,
        role: 'assistant',
        content: [response.title, response.summary].filter(Boolean).join('\n'),
      });
      return {
        response,
        meta: {
          route: 'agent',
          requestKey,
          traceId,
          status: 'awaiting_input',
          actionCount: decision.actions.length,
          taskId: task.id,
          remainingActions: actionQueue.length,
        },
      };
    }
    if (decision.relation === 'clarify' || decision.intent === 'clarify') {
      const response = clarificationResponse(decision);
      finishTurn(requestKey, response, 'AWAITING_INPUT');
      appendAgentMessage({
        scopeKey: input.scopeKey,
        actorUserId: input.actor?.userid,
        role: 'assistant',
        content: [response.title, response.summary].filter(Boolean).join('\n'),
      });
      return {
        response,
        meta: { route: 'agent', requestKey, traceId, status: 'awaiting_input' },
      };
    }
    let task = context.activeTask || null;
    if (decision.relation === 'resume_task' && !task) {
      const resumable = new Map();
      for (const candidate of [
        ...(context.suspendedTasks || []),
        ...(context.resumableTasks || []),
      ]) {
        if (candidate?.id) resumable.set(String(candidate.id), candidate);
      }
      const candidates = [...resumable.values()];
      task = decision.taskId
        ? (resumable.get(String(decision.taskId)) || null)
        : (candidates.length === 1 ? candidates[0] : null);
      if (!task && (decision.taskId || candidates.length > 1)) {
        const lines = candidates.slice(0, 5).map((candidate, index) => (
          `${index + 1}. ${String(candidate.title || candidate.kind || '未命名任务')}`
          + `（任务 ${String(candidate.id)}，下一步：${String(candidate.nextStep || '未记录')}）`
        ));
        const response = {
          kind: 'clarification',
          title: candidates.length ? '请选择要继续的任务' : '没有可恢复的任务',
          summary: candidates.length
            ? `本次未修改任何任务。\n${lines.join('\n')}`
            : '没有找到本人、当前会话内可恢复的未完成任务。',
          status: 'awaiting_input',
        };
        finishTurn(requestKey, response, 'AWAITING_INPUT');
        appendAgentMessage({
          scopeKey: input.scopeKey,
          actorUserId: input.actor?.userid,
          role: 'assistant',
          content: [response.title, response.summary].filter(Boolean).join('\n'),
        });
        return {
          response,
          meta: {
            route: 'agent',
            requestKey,
            traceId,
            status: 'awaiting_input',
            recoveryChoices: candidates.slice(0, 5).map((candidate) => ({
              id: String(candidate.id),
              title: String(candidate.title || candidate.kind || ''),
            })),
          },
        };
      }
      if (task) context.activeTask = task;
    }
    if (task && task._legacy) {
      if (decision.relation === 'interrupt_query') {
        task = { ...task, status: 'suspended', suspendedStatus: task.status };
        context.activeTask = task;
      } else {
        const legacySlots = { ...(task.slots || {}) };
        task = createTask({ id: 'task-' + crypto.randomUUID(), kind: decision.intent || task.type || 'legacy', capabilityId: decision.intent || '' });
        task.slots = { ...legacySlots };
        task.revision = 2;
        createAgentTask({ id: task.id, scopeKey: input.scopeKey, actorUserId: input.actor?.userid, kind: task.kind, capabilityId: task.capabilityId, status: task.status, revision: task.revision, slots: task.slots, fieldSources: task.fieldSources });
        decision.taskId = task.id; context.activeTask = task;
      }
    }
    if (decision.relation === 'interrupt_query' && task && task.status !== 'suspended') {
      const { cancelPendingConfirmations } = await import('./confirmations.js');
      cancelPendingConfirmations(input.scopeKey, input.actor?.userid);
      if (task._legacy) {
        context.activeTask = { ...task, status: 'suspended', suspendedStatus: task.status };
      } else {
        task = { ...task, status: 'suspended', suspendedStatus: task.status, revision: Number(task.revision || 1) + 1 };
        updateAgentTask(task);
        context.activeTask = null;
      }
      task = context.activeTask;
    }
    if (['switch_task', 'new_task'].includes(decision.relation) && task) {
      const { cancelPendingConfirmations } = await import('./confirmations.js');
      cancelPendingConfirmations(input.scopeKey, input.actor?.userid);
      task = { ...task, status: 'suspended', suspendedStatus: task.status, revision: Number(task.revision || 1) + 1 };
      updateAgentTask(task);
      context.activeTask = null;
      task = null;
    }
    if (decision.relation === 'cancel_task' && task) {
      task = { ...task, status: 'cancelled', revision: Number(task.revision || 1) + 1 };
      updateAgentTask(task);
      const { cancelPendingConfirmations } = await import('./confirmations.js');
      cancelPendingConfirmations(input.scopeKey, input.actor?.userid);
      context.activeTask = task;
    } else if (decision.relation === 'resume_task' && task?.status === 'suspended') {
      task = { ...task, status: task.suspendedStatus || 'collecting', suspendedStatus: null, revision: Number(task.revision || 1) + 1 };
      updateAgentTask(task); context.activeTask = task;
    }
    const readOnlyTurn = /\.(list|detail)$/.test(decision.intent) || ['chat', 'clarify'].includes(decision.intent);
    if (!readOnlyTurn && (decision.relation === 'new_task' || (decision.relation === 'switch_task' && !task))) {
      task = applyFields(createTask({ id: 'task-' + crypto.randomUUID(), kind: decision.intent, capabilityId: decision.intent }), decision.fieldUpdates || []);
      createAgentTask({ id: task.id, scopeKey: input.scopeKey, actorUserId: input.actor?.userid, kind: task.kind, capabilityId: task.capabilityId, status: task.status, revision: task.revision, slots: task.slots, fieldSources: task.fieldSources });
      decision.taskId = task.id;
      context.activeTask = task;
    } else if (!readOnlyTurn && task && Array.isArray(decision.fieldUpdates) && decision.fieldUpdates.length) {
      task = applyFields(task, decision.fieldUpdates);
      updateAgentTask(task);
      context.activeTask = task;
    }
    const result = deps.loop?.run ? await deps.loop.run({ input, context, decision }) : { response: { title: '已理解', summary: String(decision.intent || '') }, status: 'awaiting_input' };
    finishTurn(requestKey, result.response);
    appendAgentMessage({ scopeKey: input.scopeKey, actorUserId: input.actor?.userid, role: 'assistant', content: [result.response?.title, result.response?.summary, ...(result.response?.fields || []).map(f => `${f.label}：${f.value}`)].filter(Boolean).join('\n') });
    return { response: result.response, meta: { route: 'agent', requestKey, traceId, status: result.status || 'completed', taskId: decision.taskId || undefined } };
  } catch (e) {
    recordEvent({ type: 'model_error', code: e.code || 'ERROR', message: String(e.message || '').slice(0, 300) });
    if (e.code === 'INVALID_DECISION') {
      const response = { title: '请补充或确认信息', summary: '这句话里没有可用的客户/联系人字段，请直接说明要查询还是新增什么。' };
      finishTurn(requestKey, response, 'AWAITING_INPUT');
      return { response, meta: { route: 'agent', requestKey, traceId, status: 'awaiting_input' } };
    }
    const retryMessage = e.code === 'RATE_LIMITED'
      ? '模型服务当前限流，请稍后重试；本次没有执行写操作。'
      : (e.code === 'MODEL_TIMEOUT'
        ? '模型响应超时，请稍后重试；本次没有执行写操作。'
        : '模型或工具服务暂时不可用，请稍后重试；本次没有执行写操作。');
    finishTurn(requestKey, { title: '暂未处理，请稍后重试', summary: retryMessage }, 'RETRYABLE_ERROR');
    return { response: { title: '暂未处理，请稍后重试', summary: retryMessage }, meta: { route: 'agent', requestKey, traceId, status: 'retryable_error' } };
  }
}
