const ORDINALS = Object.freeze({
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
});

const CONTROL = /^(?:(?:执行|办理|处理|开始|继续)\s*)?(?:第\s*)?([一二三四五六七八1-8])?\s*(?:项|个|条|步)?(?:动作)?(?:吧)?[。.!！]?$/;

export function isMultiActionTask(task) {
  return Boolean(
    task
    && task.kind === 'multi_action'
    && Array.isArray(task.actionQueue)
    && task.actionQueue.length,
  );
}

export function queueControl(text) {
  const value = String(text || '').trim();
  const matched = value.match(CONTROL);
  if (matched) {
    const raw = matched[1];
    const ordinal = raw ? (ORDINALS[raw] || Number(raw)) : null;
    return { ordinal };
  }
  // Users commonly answer a numbered plan with “1和2都添加”. Process the
  // first item now and retain the others in the durable queue.
  if (/(?:和|、|及|与)/.test(value) && !/(?:新增|新建|创建|修改|查|打开)/.test(value)) {
    const ordinals = [...value.matchAll(/[一二三四五六七八1-8]/g)]
      .map((match) => ORDINALS[match[0]] || Number(match[0]));
    if (ordinals.length > 1) return { ordinal: ordinals[0], requestedOrdinals: ordinals };
  }
  return null;
}

export function currentQueuedAction(task) {
  if (!isMultiActionTask(task)) return null;
  const index = Math.max(0, Number(task.actionIndex || 0));
  return task.actionQueue[index] || null;
}

export function remainingActionCount(task) {
  if (!isMultiActionTask(task)) return 0;
  return Math.max(0, task.actionQueue.length - Number(task.actionIndex || 0));
}

export function actionDecision(task, action) {
  return {
    relation: 'continue_task',
    intent: action.intent,
    taskId: task.id,
    fieldUpdates: Array.isArray(action.fieldUpdates) ? action.fieldUpdates : [],
    entityReferences: Array.isArray(action.entityReferences) ? action.entityReferences : [],
    actions: [],
    clarification: null,
  };
}

export function advanceActionQueue(task, { status = 'completed' } = {}) {
  if (!isMultiActionTask(task)) return task;
  const index = Math.max(0, Number(task.actionIndex || 0));
  if (index >= task.actionQueue.length) return task;
  const actionQueue = task.actionQueue.map((action, actionIndex) => (
    actionIndex === index
      ? { ...action, status, completedAt: new Date().toISOString() }
      : action
  ));
  const nextIndex = index + 1;
  return {
    ...task,
    actionQueue,
    actionIndex: nextIndex,
    status: nextIndex >= actionQueue.length ? 'succeeded' : 'collecting',
    revision: Number(task.revision || 1) + 1,
  };
}
