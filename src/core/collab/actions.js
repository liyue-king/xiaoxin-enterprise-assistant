/**
 * Xiaoxin · 统一业务动作服务（V4 §10/§14/§17/§18）
 *
 * 任务全生命周期（真实写入协作库 task_work，可投影 Twenty）：
 *   accept 接单(TODO→IN_PROGRESS) · progress 进展 · block 阻塞 · submit 提交(→IN_REVIEW)
 *   review approve/reject 验收(IN_REVIEW→DONE / IN_REVIEW→IN_PROGRESS) · close 取消
 * 延期：requestExtension(申请, PENDING) · decideExtension(仅管理员, APPROVED/REJECTED，改期限并重排提醒)
 * 通知：动作成功后写 outbox（去重键），由 worker/接口真实发送；不在业务里假装已通知。
 * 每次写动作记 actions(幂等) 与 task_history。
 */
import { ensureCollab, uid, nowSql } from './schema.js';
import { canDoAction, listVerifiedUsers } from '../authz.js';
import { check as gateCheck, IMPLEMENT_ACTIONS } from './implementationGate.js';

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (code, message) => ({ ok: false, code, message });

/**
 * 实施类任务门禁（任务书 §6/§7 服务端不可绕过）。
 * 仅 task_category='implementation' 的任务在接单/提交时再过合同实施门禁；
 * 默认旧任务 task_category='presales' 不影响。
 * @returns null（放行）| {ok:false, code, message, blockers}（拦截）
 */
function gateImplementationTask(user, t, actionCode) {
  if (!t || t.task_category !== 'implementation') return null;
  if (!t.project_id) {
    return { ok: false, code: 'CONTRACT_REQUIRED', message: '实施任务未绑定项目，无法通过合同实施门禁', blockers: [{ code: 'CONTRACT_REQUIRED', message: '实施任务未绑定项目' }] };
  }
  const gate = gateCheck(user, t.project_id, actionCode, {});
  if (!gate.allowed) {
    return {
      ok: false,
      code: gate.blockers[0]?.code || 'IMPLEMENTATION_BLOCKED',
      message: `未通过合同实施门禁：${gate.blockers.map((b) => b.message).join('；')}`,
      blockers: gate.blockers,
      contractId: gate.contractId,
    };
  }
  return null;
}

function ensureTask(db, taskId, seed = {}) {
  let row = db.prepare('SELECT * FROM task_work WHERE task_id=?').get(taskId);
  if (!row && seed) {
    const ts = nowSql();
    db.prepare(`INSERT INTO task_work (task_id, project_id, project_number, title, assignee_user_id, assignee_name, creator_user_id, status, due_at, deliverable, reviewer_user_id, task_category, revision, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?, 'TODO', ?,?,?,?, 1, ?, ?)`).run(
      taskId, seed.projectId || null, seed.projectNumber || null, seed.title || taskId,
      seed.assigneeUserId || null, seed.assigneeName || null, seed.creatorUserId || null,
      seed.dueAt || null, seed.deliverable || null, seed.reviewerUserId || null,
      seed.taskCategory || 'presales', ts, ts,
    );
    row = db.prepare('SELECT * FROM task_work WHERE task_id=?').get(taskId);
  }
  return row;
}

function bump(db, taskId, patch) {
  const cols = Object.keys(patch);
  const sets = cols.map((c) => `${c}=?`).join(', ');
  db.prepare(`UPDATE task_work SET ${sets}, revision=revision+1, updated_at=? WHERE task_id=?`).run(
    ...cols.map((c) => patch[c]), nowSql(), taskId,
  );
  return db.prepare('SELECT * FROM task_work WHERE task_id=?').get(taskId);
}

function hist(db, taskId, action, actor, from, to, detail) {
  db.prepare('INSERT INTO task_history (id,task_id,action,actor,from_status,to_status,detail,at) VALUES (?,?,?,?,?,?,?,?)').run(
    uid('th'), taskId, action, actor || null, from || null, to || null, detail ? JSON.stringify(detail) : null, nowSql(),
  );
}

const isAdmin = (user) => Number(user?.level || 0) >= 100;

/** 是否任务负责人本人（优先 userid 匹配；userid 为空时退化为姓名匹配） */
function isAssignee(user, t) {
  if (!t) return false;
  if (t.assignee_user_id) return user?.userid === t.assignee_user_id;
  if (t.assignee_name) return user?.name === t.assignee_name;
  return false;
}

/**
 * 是否有验收权：
 *  · 配置了 reviewer_user_id → 必须是该验收人（或 admin）
 *  · 否则若配置了 creator_user_id → 必须是创建人（或 admin）
 *  · 两者皆空 → 仅 admin（最保守，避免越权验收）
 */
function canReview(user, t) {
  if (!t) return false;
  if (isAdmin(user)) return true;
  if (t.reviewer_user_id) return user?.userid === t.reviewer_user_id;
  if (t.creator_user_id) return user?.userid === t.creator_user_id;
  return false;
}

function recordAction(db, id, actor, type, targetId, payload, status, result) {
  db.prepare('INSERT OR REPLACE INTO actions (id,actor,type,target_id,payload,status,result,created_at) VALUES (?,?,?,?,?,?,?,?)').run(
    id, actor || null, type, targetId || null, payload ? JSON.stringify(payload) : null, status, result ? JSON.stringify(result) : null, nowSql(),
  );
  return id;
}

/** 人类可读动作编号：ACT-YYYYMMDD-HHMMSS-XXXX */
function actNo() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `ACT-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${Math.floor(Math.random() * 10000).toString().padStart(4, '0')}`;
}

/** 查询动作执行记录（供回执/恢复入口） */
export function getAction(id) {
  const db = ensureCollab();
  const row = db.prepare('SELECT * FROM actions WHERE id=?').get(id);
  if (!row) return null;
  try { row.result = row.result ? JSON.parse(row.result) : null; } catch { }
  try { row.payload = row.payload ? JSON.parse(row.payload) : null; } catch { }
  return row;
}

function queueNotify(db, event, recipient, payload, dedupeKey) {
  db.prepare('INSERT OR IGNORE INTO outbox (id,event,recipient_user_id,payload,status,attempts,dedupe_key,created_at) VALUES (?,?,?,?,?,0,?,?)').run(
      uid('ob'), event, recipient || null, JSON.stringify(payload || {}), 'PENDING', dedupeKey || null, nowSql(),
    );

}

/** 接单 */
export function acceptTask(user, taskId, actionId) {
  const db = ensureCollab();
  if (actionId) { const dup = db.prepare('SELECT * FROM actions WHERE id=?').get(actionId); if (dup) return ok({ replayed: true, actionId, actionNo: actionId }); }
  const t = ensureTask(db, taskId);
  if (!t) return fail('NOT_FOUND', '任务不存在');
  if (!isAssignee(user, t) && !isAdmin(user)) return fail('FORBIDDEN', '只能接本人负责的任务');
  if (t.status !== 'TODO') return fail('BAD_STATE', `当前状态「${t.status}」不能接单`);
  // 实施类任务：接单前过合同实施门禁（服务端不可绕过）
  const gateBlock = gateImplementationTask(user, t, IMPLEMENT_ACTIONS.TASK_ACCEPT);
  if (gateBlock) return gateBlock;
  const after = bump(db, taskId, { status: 'IN_PROGRESS' });
  hist(db, taskId, 'accept', user.name, t.status, after.status);
  const no = actionId || actNo();
  recordAction(db, no, user.name, 'task.accept', taskId, {}, 'DONE', { status: after.status });
  queueNotify(db, 'task.accepted', t.creator_user_id, { taskId, title: t.title, by: user.name }, `accept:${taskId}`);
  return ok({ task: after, actionNo: no });
}

/** 报告进展 / 阻塞 */
export function reportProgress(user, taskId, { note, blocked = false, actionId } = {}) {
  const db = ensureCollab();
  if (actionId) {
    const replay = getAction(actionId);
    if (replay) return ok({ replayed: true, actionNo: actionId, task: getTaskWork(taskId) });
  }
  const t = ensureTask(db, taskId);
  if (!t) return fail('NOT_FOUND', '任务不存在');
  if (!['IN_PROGRESS', 'BLOCKED'].includes(t.status)) return fail('BAD_STATE', `当前状态「${t.status}」不能报进展`);
  const after = bump(db, taskId, { status: blocked ? 'BLOCKED' : 'IN_PROGRESS', blocked_reason: blocked ? (note || '阻塞') : null });
  hist(db, taskId, blocked ? 'block' : 'progress', user.name, t.status, after.status, { note });
  const no = actionId || actNo(); recordAction(db, no, user.name, blocked ? 'task.block' : 'task.progress', taskId, { note }, 'DONE', { status: after.status });
  return ok({ task: after, actionNo: no });
}

/** 提交（→待验收） */
export function submitTask(user, taskId, { evidence, actionId } = {}) {
  const db = ensureCollab();
  if (actionId) {
    const replay = getAction(actionId);
    if (replay) return ok({ replayed: true, actionNo: actionId, task: getTaskWork(taskId) });
  }
  const t = ensureTask(db, taskId);
  if (!t) return fail('NOT_FOUND', '任务不存在');
  if (!isAssignee(user, t) && !isAdmin(user)) return fail('FORBIDDEN', '只能提交本人负责的任务');
  if (t.status !== 'IN_PROGRESS') return fail('BAD_STATE', `当前状态「${t.status}」不能提交，需先接单进行中`);
  if (!evidence || !String(evidence).trim()) return fail('EVIDENCE_REQUIRED', '提交需提供交付证据');
  // 实施类任务：提交前过合同实施门禁（服务端不可绕过）
  const gateBlock = gateImplementationTask(user, t, IMPLEMENT_ACTIONS.TASK_SUBMIT);
  if (gateBlock) return gateBlock;
  const after = bump(db, taskId, { status: 'IN_REVIEW', evidence: JSON.stringify({ text: evidence, at: nowSql(), by: user.name }) });
  hist(db, taskId, 'submit', user.name, t.status, after.status, { evidence });
  queueNotify(db, 'task.submitted', t.reviewer_user_id || t.creator_user_id, { taskId, title: t.title, by: user.name }, `submit:${taskId}:${after.revision}`);
  const no = actionId || actNo(); recordAction(db, no, user.name, 'task.submit', taskId, { evidence }, 'DONE', { status: after.status });
  return ok({ task: after, actionNo: no });
}

/** 验收：approve→DONE / reject→IN_PROGRESS */
export function reviewTask(user, taskId, { approve, note, actionId } = {}) {
  const db = ensureCollab();
  if (actionId) {
    const replay = getAction(actionId);
    if (replay) return ok({ replayed: true, actionNo: actionId, task: getTaskWork(taskId) });
  }
  const t = ensureTask(db, taskId);
  if (!t) return fail('NOT_FOUND', '任务不存在');
  if (!canReview(user, t)) return fail('FORBIDDEN', '无权验收该任务');
  if (t.status !== 'IN_REVIEW') return fail('BAD_STATE', `当前状态「${t.status}」不在待验收`);
  if (!approve && !note) return fail('REASON_REQUIRED', '退回需填写原因');
  const after = bump(db, taskId, { status: approve ? 'DONE' : 'IN_PROGRESS' });
  hist(db, taskId, approve ? 'approve' : 'reject', user.name, t.status, after.status, { note });
  queueNotify(db, approve ? 'task.approved' : 'task.rejected', t.assignee_user_id, { taskId, title: t.title, note }, `${approve ? 'appr' : 'rej'}:${taskId}:${after.revision}`);
  const no = actionId || actNo(); recordAction(db, no, user.name, approve ? 'task.approve' : 'task.reject', taskId, { note }, 'DONE', { status: after.status });
  return ok({ task: after, actionNo: no });
}

/** 申请延期（申请人=负责人） */
export function requestExtension(user, taskId, { newDue, reason, actionId } = {}) {
  const db = ensureCollab();
  if (actionId) {
    const replay = getAction(actionId);
    if (replay) return ok({ replayed: true, actionNo: actionId, extensionId: replay.result?.extensionId });
  }
  const t = ensureTask(db, taskId);
  if (!t) return fail('NOT_FOUND', '任务不存在');
  if (!newDue) return fail('NEWDUE_REQUIRED', '需填写新的截止时间');
  if (!reason || !String(reason).trim()) return fail('REASON_REQUIRED', '延期需填写原因');
  const id = uid('ext');
  db.prepare('INSERT INTO extensions (id,task_id,requester,reason,old_due,new_due,status,created_at) VALUES (?,?,?,?,?,?,?,?)').run(
    id, taskId, user.name, String(reason).trim(), t.due_at, newDue, 'PENDING', nowSql(),
  );
  hist(db, taskId, 'extend_request', user.name, t.status, t.status, { newDue, reason });
  // 通知管理员（这里用约定的管理员 userid 队列；worker 发送）
  const approver = listVerifiedUsers().find((u) => u.role === 'admin')?.userid;
  queueNotify(db, 'extension.requested', approver, { extensionId: id, taskId, title: t.title, oldDue: t.due_at, newDue, reason, requester: user.name, requesterId: user.userid }, `extreq:${id}`);
  const no = actionId || actNo(); recordAction(db, no, user.name, 'task.extend_request', taskId, { newDue, reason }, 'DONE', { extensionId: id });
  return ok({ extensionId: id, actionNo: no });
}

/** 审批延期（仅管理员） */
export function decideExtension(user, extensionId, { approve, note } = {}) {
  const db = ensureCollab();
  if (!canDoAction(user, 'task.extend_approve')) return fail('FORBIDDEN', '仅管理员可审批延期');
  if (typeof approve !== 'boolean') return fail('INVALID_DECISION', '请明确批准或退回');
  if (!approve && !String(note || '').trim()) return fail('REASON_REQUIRED', '请填写退回原因');
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = applyExtensionDecision(db, user, extensionId, approve, note);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function applyExtensionDecision(db, user, extensionId, approve, note) {
  const ext = db.prepare('SELECT * FROM extensions WHERE id=?').get(extensionId);
  if (!ext) return fail('NOT_FOUND', '延期申请不存在');
  if (ext.status !== 'PENDING') return fail('BAD_STATE', `该申请已${ext.status}`);
  const request = db.prepare('SELECT payload FROM outbox WHERE dedupe_key=?').get('extreq:' + extensionId);
  const named = listVerifiedUsers().filter((u) => u.name === ext.requester).map((u) => u.userid);
  const requester = JSON.parse(request?.payload || '{}').requesterId || (named.length === 1 ? named[0] : null);
  const ts = nowSql();
  if (approve) {
    db.prepare('UPDATE extensions SET status=?, approver=?, decided_at=? WHERE id=?').run('APPROVED', user.name, ts, extensionId);
    const t = ensureTask(db, ext.task_id);
    if (t) {
      bump(db, ext.task_id, { due_at: ext.new_due });
      hist(db, ext.task_id, 'extend_approved', user.name, t.status, t.status, { oldDue: ext.old_due, newDue: ext.new_due });
    }
    queueNotify(db, 'extension.approved', requester, { extensionId, taskId: ext.task_id, newDue: ext.new_due, reason: ext.reason, requester: ext.requester }, `extappr:${extensionId}`);
  } else {
    db.prepare('UPDATE extensions SET status=?, approver=?, decided_at=? WHERE id=?').run('REJECTED', user.name, ts, extensionId);
    hist(db, ext.task_id, 'extend_rejected', user.name, null, null, { note });
    queueNotify(db, 'extension.rejected', requester, { extensionId, taskId: ext.task_id, note, requester: ext.requester }, `extrej:${extensionId}`);
  }
  return ok({ status: approve ? 'APPROVED' : 'REJECTED' });
}

/** 查询：本人/项目任务（真实） */
export function listTaskWork(dbUser, { assigneeUserId, projectId, status } = {}) {
  const db = ensureCollab();
  const where = []; const args = [];
  if (assigneeUserId) { where.push('assignee_user_id=?'); args.push(assigneeUserId); }
  if (projectId) { where.push('project_id=?'); args.push(projectId); }
  if (status) { where.push('status=?'); args.push(status); }
  const sql = `SELECT * FROM task_work ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC LIMIT 200`;
  return db.prepare(sql).all(...args);
}

/**
 * 创建一条真实的团队任务（管理员/合伙人/销售负责人通过 API 分配）。
 * 任务进入负责人自己的 task_work，供「我的任务」和今日待办读取。
 */
export function createTaskWork(user, input = {}) {
  const title = String(input.title || '').trim();
  const assigneeUserId = String(input.assigneeUserId || input.assignee_user_id || '').trim();
  if (!title) return fail('TITLE_REQUIRED', '任务名称不能为空');
  if (!assigneeUserId) return fail('ASSIGNEE_REQUIRED', '请选择任务负责人');
  const assignee = listVerifiedUsers().find((item) => String(item.userid || '') === assigneeUserId);
  if (!assignee) return fail('ASSIGNEE_NOT_FOUND', '任务负责人不存在或未认证');
  const db = ensureCollab();
  const taskId = String(input.taskId || uid('task'));
  if (db.prepare('SELECT 1 AS ok FROM task_work WHERE task_id=?').get(taskId)) {
    return fail('TASK_EXISTS', '任务已存在');
  }
  const dueAt = input.dueAt || input.due_at || null;
  const projectId = input.projectId || input.project_id || null;
  const projectNumber = input.projectNumber || input.project_number || null;
  const taskCategory = input.taskCategory || 'presales';
  const ts = nowSql();
  db.prepare(`INSERT INTO task_work
    (task_id, project_id, project_number, title, assignee_user_id, assignee_name,
     creator_user_id, status, due_at, deliverable, reviewer_user_id, task_category, revision, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,'TODO',?,?,?,?,1,?,?)`).run(
    taskId, projectId, projectNumber, title, assigneeUserId, assignee.name || assigneeUserId,
    user?.userid || null, dueAt, input.deliverable || null, input.reviewerUserId || null,
    taskCategory, ts, ts,
  );
  hist(db, taskId, 'assign', user?.name || 'system', null, 'TODO', {
    assigneeUserId, projectId, title,
  });
  queueNotify(db, 'task.assigned', assigneeUserId, { taskId, title, by: user?.name || '系统' }, `assign:${taskId}`);
  return ok({ task: db.prepare('SELECT * FROM task_work WHERE task_id=?').get(taskId) });
}

export function getTaskWork(taskId) {
  const db = ensureCollab();
  const t = db.prepare('SELECT * FROM task_work WHERE task_id=?').get(taskId);
  if (!t) return null;
  t.history = db.prepare('SELECT * FROM task_history WHERE task_id=? ORDER BY at').all(taskId);
  t.extensions = db.prepare('SELECT * FROM extensions WHERE task_id=? ORDER BY created_at DESC').all(taskId);
  return t;
}

/** 待审批延期列表（管理员） */
export function pendingExtensions() {
  const db = ensureCollab();
  return db.prepare("SELECT * FROM extensions WHERE status='PENDING' ORDER BY created_at DESC").all();
}

/** outbox 未发送（供 worker/接口） */
export function pendingOutbox(limit = 50) {
  const db = ensureCollab();
  return db.prepare("SELECT * FROM outbox WHERE status='PENDING' ORDER BY created_at LIMIT ?").all(limit);
}
export function markOutboxSent(id) {
  const db = ensureCollab();
  db.prepare("UPDATE outbox SET status='SENT', sent_at=?, attempts=attempts+1 WHERE id=?").run(nowSql(), id);
}

/** 种子：把一个 Twenty 任务登记到协作库（首次接单/办理时调用） */

export function deleteTaskWorkForTest(taskId) {
  const db = ensureCollab(); db.prepare('DELETE FROM task_history WHERE task_id=?').run(String(taskId)); db.prepare('DELETE FROM extensions WHERE task_id=?').run(String(taskId)); db.prepare('DELETE FROM task_work WHERE task_id=?').run(String(taskId)); return { ok: true, taskId: String(taskId) };
}
export function seedTaskFromTwenty(task) {
  const db = ensureCollab();
  return ensureTask(db, task.id, {
    projectId: task.projectId, projectNumber: task.projectNumber, title: task.title,
    assigneeUserId: task.assigneeUserId, assigneeName: task.assigneeName,
    creatorUserId: task.creatorUserId, dueAt: task.dueAt, deliverable: task.deliverable,
    reviewerUserId: task.reviewerUserId, taskCategory: task.taskCategory || 'presales',
  });
}

/**
 * 分配任务入口：由管理员/合伙人/销售负责人创建一条 TODO 任务。
 * 任务先进入被分配人“我的任务”，不伪造接单或完成状态。
 */
export function assignTask(user, input = {}) {
  if (!canDoAction(user, 'task.assign')) return fail('FORBIDDEN', '无任务分配权限');
  const title = String(input.title || '').trim();
  const assigneeUserId = String(input.assigneeUserId || input.assigneeUserid || '').trim();
  if (!title) return fail('MISSING_TITLE', '请填写任务名称');
  if (!assigneeUserId) return fail('MISSING_ASSIGNEE', '请选择任务负责人');
  const assignee = listVerifiedUsers().find((item) => String(item.userid) === assigneeUserId);
  if (!assignee) return fail('ASSIGNEE_NOT_VERIFIED', '任务负责人不是已认证员工');
  const db = ensureCollab();
  const taskId = uid('task');
  const dueAt = input.dueAt ? String(input.dueAt).slice(0, 10) : null;
  ensureTask(db, taskId, {
    title,
    assigneeUserId,
    assigneeName: assignee.name || assigneeUserId,
    creatorUserId: user.userid,
    dueAt,
    deliverable: input.deliverable || null,
    reviewerUserId: input.reviewerUserId || null,
    projectId: input.projectId || null,
    projectNumber: input.projectNumber || null,
    taskCategory: input.taskCategory || 'presales',
  });
  hist(db, taskId, 'assign', user.name || user.userid, null, 'TODO', {
    assigneeUserId,
    assigneeName: assignee.name || assigneeUserId,
  });
  return ok({ taskId, task: getTaskWork(taskId) });
}
