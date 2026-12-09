/** D2：纯任务状态 reducer，不访问数据库。 */
export const TASK_STATUS = Object.freeze({
  COLLECTING: 'collecting', AWAITING_CONFIRMATION: 'awaiting_confirmation', SUSPENDED: 'suspended',
  EXECUTING: 'executing', SUCCEEDED: 'succeeded', CANCELLED: 'cancelled', FAILED: 'failed', UNKNOWN: 'unknown',
});
export const RELATIONS = Object.freeze(['new_task', 'switch_task', 'interrupt_query', 'continue_task', 'correct_task', 'resume_task', 'cancel_task', 'confirm_task', 'clarify', 'chat']);
export function createTask({
  id,
  kind,
  title = '',
  goal = '',
  capabilityId = '',
  slots = {},
  actionQueue = [],
  actionIndex = 0,
  queueSourceText = '',
  selectedObjects = [],
  sourceVersions = {},
  pendingItems = [],
  evidence = [],
  nextStep = '',
  artifacts = [],
} = {}) {
  return {
    id: String(id),
    kind: String(kind),
    capabilityId: capabilityId || '',
    title,
    goal,
    status: TASK_STATUS.COLLECTING,
    revision: 1,
    slots: { ...slots },
    fieldSources: {},
    actionQueue: Array.isArray(actionQueue) ? actionQueue : [],
    actionIndex: Math.max(0, Number(actionIndex || 0)),
    queueSourceText: String(queueSourceText || ''),
    selectedObjects: Array.isArray(selectedObjects) ? selectedObjects : [],
    sourceVersions: sourceVersions && typeof sourceVersions === 'object' ? sourceVersions : {},
    pendingItems: Array.isArray(pendingItems) ? pendingItems : [],
    evidence: Array.isArray(evidence) ? evidence : [],
    nextStep: String(nextStep || ''),
    artifacts: Array.isArray(artifacts) ? artifacts : [],
    suspendedStatus: null,
  };
}
export function applyFields(task, fields = [], evidenceOf = () => '') {
  const next = { ...task, slots: { ...(task.slots || {}) }, fieldSources: { ...(task.fieldSources || {}) }, revision: Number(task.revision || 0) + 1 };
  for (const f of fields) {
    if (!f || !f.field) continue;
    if (f.operation === 'clear') { next.slots[f.field] = null; next.fieldSources[f.field] = f.evidence || ''; }
    else if (f.operation === 'set') { next.slots[f.field] = f.value; next.fieldSources[f.field] = f.evidence || ''; }
  }
  if (next.status === TASK_STATUS.AWAITING_CONFIRMATION) next.status = TASK_STATUS.COLLECTING;
  return next;
}
export function reduce(state, event = {}) {
  const t = state || null;
  switch (event.type) {
    case 'CREATE': return { task: createTask(event.task || {}), effect: { type: 'persist_task' } };
    case 'PATCH_FIELDS': if (!t) throw new Error('NO_TASK'); return { task: applyFields(t, event.fields, event.evidenceOf), effect: { type: 'persist_task', invalidatesConfirmation: true } };
    case 'SUSPEND': if (!t) throw new Error('NO_TASK'); return { task: { ...t, suspendedStatus: t.status, status: TASK_STATUS.SUSPENDED }, effect: { type: 'persist_task' } };
    case 'RESUME': if (!t || t.status !== TASK_STATUS.SUSPENDED) throw new Error('NOT_SUSPENDED'); return { task: { ...t, status: t.suspendedStatus || TASK_STATUS.COLLECTING, suspendedStatus: null }, effect: { type: 'persist_task' } };
    case 'CANCEL': if (!t) throw new Error('NO_TASK'); return { task: { ...t, status: TASK_STATUS.CANCELLED }, effect: { type: 'cancel_confirmations' } };
    case 'PREPARE_CONFIRMATION': if (!t) throw new Error('NO_TASK'); return { task: { ...t, status: TASK_STATUS.AWAITING_CONFIRMATION }, effect: { type: 'create_confirmation' } };
    case 'CLAIM_EXECUTION': if (!t) throw new Error('NO_TASK'); return { task: { ...t, status: TASK_STATUS.EXECUTING }, effect: { type: 'claim_execution' } };
    case 'COMPLETE': if (!t) throw new Error('NO_TASK'); return { task: { ...t, status: TASK_STATUS.SUCCEEDED, result: event.result || null }, effect: { type: 'complete' } };
    case 'FAIL': if (!t) throw new Error('NO_TASK'); return { task: { ...t, status: TASK_STATUS.FAILED, error: event.error || null }, effect: { type: 'fail' } };
    case 'MARK_UNKNOWN': if (!t) throw new Error('NO_TASK'); return { task: { ...t, status: TASK_STATUS.UNKNOWN }, effect: { type: 'mark_unknown' } };
    default: throw new Error('UNKNOWN_EVENT');
  }
}
