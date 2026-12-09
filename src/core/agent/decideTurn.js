/** D2：本轮决策 schema 与 evidence 校验；模型只提建议，不写业务。 */
import { RELATIONS } from './taskState.js';

const INTENTS = new Set(['multi_action','project.number.generate','project.number.list','customer.create','customer.list','contact.create','contact.list','opportunity.create','opportunity.list','opportunity.update','opportunity.stage.change','opportunity.followup.add','project.list','project.detail','task.list','task.accept','task.progress','task.submit','task.review.approve','task.review.reject','task.extension.request','project.daily.submit','asset.create','asset.list','chat','clarify']);
const INTENT_ALIASES = {
  add_contact: 'contact.create',
  update_contact: 'contact.create',
  create_contact: 'contact.create',
  add_customer: 'customer.create',
  create_customer: 'customer.create',
  list_opportunity: 'opportunity.list',
  update_opportunity: 'opportunity.update',
  change_opportunity_stage: 'opportunity.stage.change',
  add_opportunity_followup: 'opportunity.followup.add',
};
const RELATION_ALIASES = { continue: 'continue_task', create: 'new_task', query: 'interrupt_query', clarify: 'clarify', cancel: 'cancel_task', resume: 'resume_task', confirm: 'confirm_task' };

export function normalizeDecision(d = {}) {
  const out = { ...d };
  out.relation = RELATION_ALIASES[out.relation] || out.relation;
  out.intent = INTENT_ALIASES[out.intent] || out.intent;
  if (!Array.isArray(out.fieldUpdates)) out.fieldUpdates = [];
  out.fieldUpdates = out.fieldUpdates.filter((f) => f && f.action !== 'skip').map((f) => ({ ...f, operation: f.operation || (f.action === 'clear' ? 'clear' : 'set'), evidence: String(f.evidence || '').replace(/^用户文本\\s*[：:]\\s*/, '') }));
  if (!Array.isArray(out.entityReferences)) out.entityReferences = [];
  if (!Array.isArray(out.actions)) out.actions = [];
  out.actions = out.actions.map((action) => {
    const item = action && typeof action === 'object' ? { ...action } : {};
    item.intent = INTENT_ALIASES[item.intent] || item.intent;
    item.summary = String(item.summary || '').trim().slice(0, 120);
    item.fieldUpdates = Array.isArray(item.fieldUpdates)
      ? item.fieldUpdates.filter((f) => f && f.action !== 'skip').map((f) => ({
        ...f,
        operation: f.operation || (f.action === 'clear' ? 'clear' : 'set'),
        evidence: String(f.evidence || '').replace(/^用户文本\\s*[：:]\\s*/, ''),
      }))
      : [];
    if (!Array.isArray(item.entityReferences)) item.entityReferences = [];
    return item;
  });
  // 声明多个动作时必须进入专用计划分支，不能按第一个 intent 静默执行。
  if (out.actions.length > 1) out.intent = 'multi_action';
  return out;
}
const FORBIDDEN_FIELDS = new Set(['userid', 'role', 'tenantId', 'confirmed', 'confirmationToken', 'operationKey']);

function validateFieldUpdates(fields, text, intent, errors, prefix = '') {
  if (fields !== undefined && !Array.isArray(fields)) {
    errors.push(prefix + 'BAD_FIELD_UPDATES');
    return;
  }
  for (const f of (fields || [])) {
    if (!f || !f.field) {
      errors.push(prefix + 'BAD_FIELD');
      continue;
    }
    if (FORBIDDEN_FIELDS.has(f.field)) errors.push(prefix + 'RESERVED_FIELD:' + f.field);
    if (!['set', 'clear'].includes(f.operation)) errors.push(prefix + 'BAD_OPERATION');
    if (f.operation === 'clear') {
      if (f.value !== undefined && f.value !== null) errors.push(prefix + 'CLEAR_WITH_VALUE');
    }
    if (f.operation === 'set' && f.value === undefined) errors.push(prefix + 'SET_WITHOUT_VALUE');
    if (!f.evidence || !text.includes(String(f.evidence))) {
      errors.push(prefix + 'EVIDENCE_NOT_IN_MESSAGE:' + f.field);
    }
    if (intent === 'contact.create' && ['amountYuan', 'closeDate'].includes(f.field)) {
      errors.push(prefix + 'CONTACT_HAS_DEAL_FIELD');
    }
  }
}

function validateEntityReferences(references, errors, prefix = '') {
  if (references !== undefined && !Array.isArray(references)) {
    errors.push(prefix + 'BAD_ENTITY_REFERENCES');
    return;
  }
  for (const ref of (references || [])) {
    if (!ref || typeof ref !== 'object' || !ref.type) errors.push(prefix + 'BAD_ENTITY_REFERENCE');
  }
}

export function validateDecision(decision, context = {}) {
  const errors = [];
  if (!decision || typeof decision !== 'object') errors.push('NOT_OBJECT');
  else {
    if (!RELATIONS.includes(decision.relation)) errors.push('BAD_RELATION');
    if (!decision.intent || typeof decision.intent !== 'string') errors.push('MISSING_INTENT');
    if (decision.intent && !INTENTS.has(decision.intent)) errors.push('UNKNOWN_INTENT');
    if (decision.taskId && context.activeTask && decision.relation !== 'new_task' && String(decision.taskId) !== String(context.activeTask.id)) errors.push('UNKNOWN_TASK');
    const text = String(context.currentMessage?.text || '');
    validateFieldUpdates(decision.fieldUpdates, text, decision.intent, errors);
    validateEntityReferences(decision.entityReferences, errors);
    if (decision.intent === 'multi_action' && !Array.isArray(decision.actions)) {
      errors.push('MULTI_ACTION_REQUIRES_ACTIONS');
    } else if (decision.actions !== undefined && !Array.isArray(decision.actions)) {
      errors.push('BAD_ACTIONS');
    } else if (Array.isArray(decision.actions)) {
      if (decision.actions.length > 8) errors.push('TOO_MANY_ACTIONS');
      if (decision.actions.length > 1 && decision.intent !== 'multi_action') errors.push('ACTIONS_REQUIRE_MULTI_ACTION');
      if (decision.intent === 'multi_action' && decision.actions.length < 2) errors.push('MULTI_ACTION_REQUIRES_TWO');
      decision.actions.forEach((action, index) => {
        const prefix = `ACTION_${index + 1}_`;
        if (!action || typeof action !== 'object') {
          errors.push(prefix + 'NOT_OBJECT');
          return;
        }
        if (!action.intent || !INTENTS.has(action.intent) || action.intent === 'multi_action') {
          errors.push(prefix + 'UNKNOWN_INTENT');
        }
        validateFieldUpdates(action.fieldUpdates, text, action.intent, errors, prefix);
        validateEntityReferences(action.entityReferences, errors, prefix);
      });
    }
  }
  return { ok: errors.length === 0, errors };
}

/** 解析模型 JSON；最多一次格式修复钩子。 */
export async function decideTurn(context, { model } = {}) {
  if (!model || typeof model.decide !== 'function') throw Object.assign(new Error('MODEL_NOT_CONFIGURED'), { code: 'MODEL_NOT_CONFIGURED' });
  let raw = await model.decide(context);
  let parsed;
  try { parsed = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { parsed = null; }
  if (!parsed && typeof model.repair === 'function') {
    const fixed = await model.repair(raw, context);
    try { parsed = typeof fixed === 'string' ? JSON.parse(fixed) : fixed; } catch { parsed = null; }
  }
  const normalized = normalizeDecision(parsed); const checked = validateDecision(normalized, context);
  if (!checked.ok) throw Object.assign(new Error('INVALID_DECISION:' + checked.errors.join(',')), { code: 'INVALID_DECISION', errors: checked.errors });
  return normalized;
}
