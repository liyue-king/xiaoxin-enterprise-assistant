import crypto from 'node:crypto';
import { executeCapability } from '../capabilities/index.js';
import { listFollowups } from '../crm.js';
import { prepareConfirmation, presentConfirmation } from './confirmations.js';
import { recordTool } from './trace.js';

const OPPORTUNITY_FIELDS = new Set([
  'opportunityId',
  'opportunity',
  'keyword',
  'toStage',
  'stage',
  'followup',
  'text',
  'requestId',
]);

function clean(value) {
  if (value == null) return '';
  return String(value).trim();
}

function firstUpdate(decision, fields) {
  for (const item of decision?.fieldUpdates || []) {
    if (fields.includes(item.field)) return item;
  }
  return null;
}

function opportunityReferences(decision) {
  return (decision?.entityReferences || []).filter((ref) => {
    const type = clean(ref?.type).toLowerCase();
    return ['opportunity', 'opp', 'deal', '商机'].includes(type);
  });
}

function targetFromSlots(context) {
  const slots = context?.activeTask?.slots || {};
  return {
    id: clean(slots.opportunityId || slots.oppId),
    keyword: clean(slots.opportunity || slots.opportunityName || slots.keyword || slots.name),
  };
}

function targetFromText(text) {
  const value = clean(text);
  const idMatch = value.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  if (idMatch) return { id: idMatch[1], keyword: '' };
  const match = value.match(/(?:这个|该)?商机\s*[:：]?\s*([^，,。；;]+?)(?=\s*(?:的|金额|下一步|阶段|改成|改为|调整为|推进到|进入|跟进|$))/);
  return { id: '', keyword: clean(match?.[1]) };
}

function parseTarget(decision, context, text) {
  const refs = opportunityReferences(decision);
  const idUpdate = firstUpdate(decision, ['opportunityId', 'oppId']);
  const keywordUpdate = firstUpdate(decision, ['opportunity', 'opportunityName', 'keyword']);
  const slotTarget = targetFromSlots(context);
  const textTarget = targetFromText(text);
  return {
    id: clean(idUpdate?.value)
      || clean(refs.find((ref) => clean(ref.id))?.id)
      || slotTarget.id
      || textTarget.id,
    keyword: clean(keywordUpdate?.value)
      || clean(refs.find((ref) => clean(ref.name || ref.keyword))?.name || refs.find((ref) => clean(ref.keyword))?.keyword)
      || slotTarget.keyword
      || textTarget.keyword,
  };
}

function listCandidates(items) {
  return items.slice(0, 5).map((item) => {
    const company = item.company ? ` / ${item.company}` : '';
    const number = item.number ? ` / ${item.number}` : '';
    return `${item.name || item.id}${company}${number}`;
  }).join('；');
}

export async function resolveOpportunityTarget({ user, decision, context, text }) {
  const target = parseTarget(decision, context, text);
  if (target.id) {
    const result = await executeCapability('CAP-030', user, { id: target.id });
    if (!result.ok) {
      return {
        ok: false,
        code: result.code || 'OPPORTUNITY_NOT_FOUND',
        message: result.message || '未找到对应商机',
      };
    }
    const opportunity = result.result?.opportunity || result.result;
    return { ok: true, opportunity, target };
  }
  if (!target.keyword) {
    return {
      ok: false,
      code: 'MISSING_OPPORTUNITY',
      message: '请说明要操作哪条商机，例如“深能湘桥环保的球机采购”。',
    };
  }

  const result = await executeCapability('CAP-030', user, { keyword: target.keyword, limit: 20 });
  if (!result.ok) {
    return {
      ok: false,
      code: result.code || 'OPPORTUNITY_SEARCH_FAILED',
      message: result.message || '查询商机失败',
    };
  }
  const items = result.result?.items || [];
  if (items.length === 0) {
    return {
      ok: false,
      code: 'OPPORTUNITY_NOT_FOUND',
      message: `没找到名称或客户含“${target.keyword}”的商机。`,
    };
  }
  if (items.length > 1) {
    return {
      ok: false,
      code: 'OPPORTUNITY_AMBIGUOUS',
      message: `“${target.keyword}”匹配到多条商机，请指定一条：${listCandidates(items)}`,
      candidates: items,
    };
  }
  return { ok: true, opportunity: items[0], target };
}

function parseMoney(value) {
  const raw = clean(value);
  const matched = raw.match(/(-?[\d.]+)\s*(亿|万|元|块|k|K)?/);
  if (!matched) return value;
  const amount = Number(matched[1]);
  if (!Number.isFinite(amount) || amount < 0) return value;
  const multiplier = matched[2] === '亿'
    ? 100000000
    : (matched[2] === '万' ? 10000 : (['k', 'K'].includes(matched[2]) ? 1000 : 1));
  return Math.round(amount * multiplier);
}

function normalizeFieldName(field) {
  if (field === 'amountYuan') return 'amount';
  return String(field || '');
}

function changesFromDecision(decision, currentValues = {}) {
  const changes = [];
  for (const item of decision?.fieldUpdates || []) {
    if (OPPORTUNITY_FIELDS.has(item.field)) continue;
    const key = normalizeFieldName(item.field);
    if (!key) continue;
    const value = item.operation === 'clear'
      ? null
      : (key === 'amount' ? parseMoney(item.value) : item.value);
    changes.push({
      key,
      oldValue: currentValues[key] ?? null,
      newValue: value,
      evidence: item.evidence,
    });
  }
  return changes;
}

function fallbackChanges(text, currentValues = {}) {
  const changes = [];
  const amount = text.match(/金额\s*(?:改成|改为|调整为|是|[:：])?\s*([0-9.]+\s*(?:亿|万|元|块|k|K)?)/);
  if (amount) {
    changes.push({
      key: 'amount',
      oldValue: currentValues.amount ?? null,
      newValue: parseMoney(amount[1]),
      evidence: amount[0],
    });
  }
  const closeDate = text.match(/(?:预计成交日|成交日|关闭日)\s*(?:改成|改为|调整为|是|[:：])?\s*(\d{4}-\d{2}-\d{2})/);
  if (closeDate) {
    changes.push({
      key: 'closeDate',
      oldValue: currentValues.closeDate ?? null,
      newValue: closeDate[1],
      evidence: closeDate[0],
    });
  }
  const nextStep = text.match(/下一步\s*[:：]\s*([^，,。；;]+)/);
  if (nextStep) {
    changes.push({
      key: 'nextStep',
      oldValue: currentValues.nextStep ?? null,
      newValue: nextStep[1].trim(),
      evidence: nextStep[0],
    });
  }
  return changes;
}

function confirmationFailure(result, title) {
  return {
    response: {
      title,
      summary: result?.message || result?.code || '未能生成确认单',
    },
    status: 'awaiting_input',
  };
}

async function currentValuesOf(user, opportunityId) {
  const result = await executeCapability('CAP-035', user, { opportunityId });
  return result.ok ? (result.result?.values || {}) : {};
}

export async function prepareOpportunityFieldUpdate({
  user,
  decision,
  context,
  text,
  scopeKey,
  channelId,
  messageId,
  requestKey,
}) {
  const resolved = await resolveOpportunityTarget({ user, decision, context, text });
  if (!resolved.ok) {
    return { response: { title: '请确认商机', summary: resolved.message }, status: 'awaiting_input' };
  }
  const opportunityId = resolved.opportunity.id;
  const currentValues = await currentValuesOf(user, opportunityId);
  let changes = changesFromDecision(decision, currentValues);
  if (!changes.length) changes = fallbackChanges(text, currentValues);
  if (!changes.length) {
    return {
      response: {
        title: '请说明要修改什么',
        summary: `已找到商机「${resolved.opportunity.name}」，但没有识别出可修改字段。`,
      },
      status: 'awaiting_input',
    };
  }

  const proposal = await executeCapability('CAP-036', user, {
    opportunityId,
    changes,
    sourceMessageId: messageId || undefined,
    channelId: channelId || undefined,
    currentValues,
    requestId: requestKey
      ? 'opportunity-field-proposal:' + crypto.createHash('sha256').update(String(requestKey)).digest('hex')
      : undefined,
  });
  if (!proposal.ok) return confirmationFailure(proposal, '无法生成商机修改提案');
  const data = proposal.result || {};
  if (data.replayed && !['COLLECTING', 'READY', 'PENDING_CONFIRM'].includes(data.status)) {
    return {
      response: {
        title: data.status === 'SUCCEEDED' ? '该修改已完成' : '已恢复原操作状态',
        summary: `提案 ${data.draftId} 当前状态为 ${data.status}。`,
      },
      status: data.status === 'SUCCEEDED' ? 'completed' : 'awaiting_input',
    };
  }
  const executable = (data.proposed || []).filter((item) => item.executable);
  if (!executable.length) {
    return {
      response: {
        title: '没有可执行的修改',
        summary: (data.unevaluable || []).map((item) => `${item.label || item.key}：${item.reason || item.code}`).join('；')
          || '字段无权修改或取值不合法。',
      },
      status: 'awaiting_input',
    };
  }

  const requestId = 'agent-update:' + (
    requestKey
      ? crypto.createHash('sha256').update(String(requestKey)).digest('hex').slice(0, 32)
      : crypto.randomUUID()
  );
  const confirmation = prepareConfirmation({
    scopeKey,
    actorUserId: user.userid,
    taskId: context.activeTask?.id || `agent-opportunity-update:${requestId}`,
    taskRevision: context.activeTask?.revision || 1,
    capabilityId: 'CAP-037',
    payload: {
      opportunityId,
      draftId: data.draftId,
      revision: data.revision,
      requestId,
    },
    presentation: { summary: `修改商机 ${resolved.opportunity.name}` },
  });
  if (!confirmation.ok) return confirmationFailure(confirmation, '无法生成商机修改确认单');
  presentConfirmation(confirmation.confirmationId, { actorUserId: user.userid, scopeKey });
  recordTool({
    name: 'agent.opportunity.update.prepare',
    capabilityId: 'CAP-037',
    ok: true,
    resultRef: confirmation.confirmationId,
    status: 'prepared',
  });

  return {
    response: {
      title: '待确认 · 修改商机',
      summary: `商机：${resolved.opportunity.name}\n回复“确认”后才写入正式记录。`,
      fields: executable.map((item) => ({
        label: item.label || item.key,
        before: item.oldValue ?? currentValues[item.key] ?? '空',
        after: item.newValue,
      })),
    },
    status: 'awaiting_confirmation',
  };
}

function extractTargetStage(decision, text) {
  const field = firstUpdate(decision, ['toStage', 'stage']);
  if (field?.value) return clean(field.value);
  const match = text.match(/(?:推进到|进入|阶段\s*(?:改成|改为|调为)|改成)\s*([\u4e00-\u9fa5A-Za-z_]+阶段?)/);
  return clean(match?.[1]);
}

export async function prepareOpportunityStageChange({ user, decision, context, text, scopeKey, messageId }) {
  const resolved = await resolveOpportunityTarget({ user, decision, context, text });
  if (!resolved.ok) {
    return { response: { title: '请确认商机', summary: resolved.message }, status: 'awaiting_input' };
  }
  const toStage = extractTargetStage(decision, text);
  if (!toStage) {
    return {
      response: {
        title: '请说明目标阶段',
        summary: `已找到商机「${resolved.opportunity.name}」，请说明要推进到哪个阶段。`,
      },
      status: 'awaiting_input',
    };
  }
  const opportunityId = resolved.opportunity.id;
  const requestId = 'agent-stage:' + crypto.randomUUID();
  const confirmation = prepareConfirmation({
    scopeKey,
    actorUserId: user.userid,
    taskId: context.activeTask?.id || `agent-opportunity-stage:${requestId}`,
    taskRevision: context.activeTask?.revision || 1,
    capabilityId: 'CAP-040',
    payload: {
      opportunityId,
      toStage,
      expectedFromStage: resolved.opportunity.stage || undefined,
      requestId,
    },
    presentation: { summary: `商机阶段变更 ${resolved.opportunity.name} -> ${toStage}` },
  });
  if (!confirmation.ok) return confirmationFailure(confirmation, '无法生成阶段修改确认单');
  presentConfirmation(confirmation.confirmationId, { actorUserId: user.userid, scopeKey });
  recordTool({
    name: 'agent.opportunity.stage.prepare',
    capabilityId: 'CAP-040',
    ok: true,
    resultRef: confirmation.confirmationId,
    status: 'prepared',
  });
  return {
    response: {
      title: '待确认 · 修改商机阶段',
      summary: `商机：${resolved.opportunity.name}\n回复“确认”后才会改阶段。`,
      fields: [
        { label: '当前阶段', value: resolved.opportunity.stageName || resolved.opportunity.stage || '未知' },
        { label: '目标阶段', value: toStage },
      ],
    },
    status: 'awaiting_confirmation',
  };
}

function extractFollowupText(decision, text) {
  const field = firstUpdate(decision, ['followup', 'text', 'note', 'content']);
  if (field?.value) return clean(field.value);
  const match = text.match(/(?:跟进(?:记录|内容)?|记录(?:一条)?跟进)\s*[:：]?\s*([\s\S]+)$/);
  return clean(match?.[1]);
}

export async function prepareOpportunityFollowup({ user, decision, context, text, scopeKey }) {
  const resolved = await resolveOpportunityTarget({ user, decision, context, text });
  if (!resolved.ok) {
    return { response: { title: '请确认商机', summary: resolved.message }, status: 'awaiting_input' };
  }
  const followupText = extractFollowupText(decision, text);
  if (!followupText) {
    return {
      response: {
        title: '请说明跟进内容',
        summary: `已找到商机「${resolved.opportunity.name}」，请说明本次跟进记录。`,
      },
      status: 'awaiting_input',
    };
  }
  const opportunityId = resolved.opportunity.id;
  const requestId = 'agent-followup:' + crypto.randomUUID();
  const confirmation = prepareConfirmation({
    scopeKey,
    actorUserId: user.userid,
    taskId: context.activeTask?.id || `agent-opportunity-followup:${requestId}`,
    taskRevision: context.activeTask?.revision || 1,
    capabilityId: 'CAP-041',
    payload: { opportunityId, text: followupText, requestId },
    presentation: { summary: `记录商机跟进 ${resolved.opportunity.name}` },
  });
  if (!confirmation.ok) return confirmationFailure(confirmation, '无法生成跟进确认单');
  presentConfirmation(confirmation.confirmationId, { actorUserId: user.userid, scopeKey });
  recordTool({
    name: 'agent.opportunity.followup.prepare',
    capabilityId: 'CAP-041',
    ok: true,
    resultRef: confirmation.confirmationId,
    status: 'prepared',
  });
  return {
    response: {
      title: '待确认 · 记录商机跟进',
      summary: `商机：${resolved.opportunity.name}\n回复“确认”后才会保存。`,
      fields: [{ label: '跟进内容', value: followupText }],
    },
    status: 'awaiting_confirmation',
  };
}

function resultBody(result) {
  const outer = result?.result || result || {};
  return outer?.result || outer;
}

function parsePayload(confirmation) {
  try {
    return JSON.parse(confirmation?.payload_json || '{}');
  } catch {
    return {};
  }
}

async function readOpportunity(user, opportunityId) {
  if (!opportunityId) return null;
  const result = await executeCapability('CAP-030', user, { id: opportunityId });
  return result.ok ? (result.result?.opportunity || null) : null;
}

export async function confirmationResponse({ user, confirmation, executionResult }) {
  const capabilityId = confirmation?.capability_id;
  const payload = parsePayload(confirmation);
  const data = resultBody(executionResult);

  if (capabilityId === 'CAP-118') {
    return { title: data.reused || data.replayed ? '项目已有编号' : '项目编号已登记',
      summary: `项目：${data.name}\n编号：${data.number}`, status: 'completed' };
  }

  if (capabilityId === 'CAP-034') {
    const opportunityId = data.twentyId || data.id || data.opportunityId || data.result?.twentyId;
    const opportunity = await readOpportunity(user, opportunityId);
    const lines = [
      opportunity ? `商机：${opportunity.name}` : '商机已创建',
      data.number || data.result?.number ? `编号：${data.number || data.result?.number}` : '',
      opportunity?.company ? `客户：${opportunity.company}` : '',
      opportunity ? `阶段：${opportunity.stageName || opportunity.stage || '未设置'}` : '',
      opportunity && opportunity.amountYuan != null ? `金额：${opportunity.amountYuan} 元` : '',
      opportunity?.closeDate ? `预计成交日：${opportunity.closeDate}` : '',
      opportunityId ? `记录ID：${opportunityId}` : '',
    ].filter(Boolean);
    return {
      title: '商机已创建',
      summary: lines.join('\n'),
      status: 'completed',
    };
  }

  if (capabilityId === 'CAP-037') {
    const opportunity = await readOpportunity(user, payload.opportunityId);
    const succeeded = (data.results || []).filter((item) => item.status === 'SUCCEEDED');
    const failed = (data.results || []).filter((item) => item.status !== 'SUCCEEDED');
    const lines = [
      opportunity ? `商机：${opportunity.name}` : `商机ID：${payload.opportunityId}`,
      ...succeeded.map((item) => `已保存：${item.field || item.itemId}`),
      ...failed.map((item) => `未保存：${item.field || item.itemId}（${item.reason || item.code || item.status}）`),
      data.auditId ? `审计记录：${data.auditId}` : '',
    ].filter(Boolean);
    return {
      title: failed.length ? '商机修改部分完成' : '商机修改已生效',
      summary: lines.join('\n'),
      status: failed.length ? 'retryable_error' : 'completed',
    };
  }

  if (capabilityId === 'CAP-040') {
    const opportunity = await readOpportunity(user, payload.opportunityId);
    const actualStage = opportunity?.stageName || opportunity?.stage || data.stageName || data.stage || payload.toStage;
    return {
      title: '商机阶段已修改',
      summary: [
        opportunity ? `商机：${opportunity.name}` : `商机ID：${payload.opportunityId}`,
        `当前阶段：${actualStage}`,
      ].join('\n'),
      status: 'completed',
    };
  }

  if (capabilityId === 'CAP-041') {
    const followups = listFollowups(payload.opportunityId);
    const saved = [...followups].reverse().find((item) => String(item?.text || '') === String(data.text || payload.text || ''));
    if (!saved) {
      return {
        title: '商机跟进未确认写入',
        summary: `商机ID：${payload.opportunityId}\n未能从共享存储回读跟进内容，请重试。`,
        status: 'failed',
      };
    }
    return {
      title: '商机跟进已记录',
      summary: [
        `商机ID：${payload.opportunityId}`,
        `跟进内容：${saved.text}`,
        saved.at ? `记录时间：${saved.at}` : '',
        data.message || '',
      ].filter(Boolean).join('\n'),
      status: 'ok',
    };
  }

  return null;
}
