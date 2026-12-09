/**
 * Xiaoxin · 任务到期/逾期规则（《组织架构与岗位说明书》§7 任务管理）
 *
 * 纯规则：
 *   · 截止前 1 天 → 到期预提醒
 *   · 已过截止且未完成 → 逾期（提醒负责人 + 抄送管理员，标记逾期展示）
 *   · 延期仅管理员审批；批准后更新截止；待审期间仍按原期限计算
 *
 * 只按 due_at + status 计算，不覆盖业务状态（§4.3）。
 */
import { getDb } from './repo.js';
import { MEMBER_MAP, wecomOfMember } from './repo.js';
import { nameOfUserid } from './authz.js';

const DAY = 86_400_000;
// 上海时区当天 0 点（毫秒）
function shanghaiMidnight(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  // parts = YYYY-MM-DD
  return new Date(`${parts}T00:00:00+08:00`).getTime();
}

/** 上海时区业务日期 YYYY-MM-DD（前端「今日」标题/口径统一用，避免 UTC 跨天）。 */
export function shanghaiDateStr(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

/**
 * 计算任务紧迫度分类（纯函数）。
 * @returns 'overdue' | 'due_tomorrow' | 'due_today' | 'normal' | 'done'
 */
export function classifyTask(task, now = new Date()) {
  if (!task || task.status === 'DONE' || task.status === 'CANCELLED') return 'done';
  if (!task.dueAt) return 'normal';
  const due = new Date(task.dueAt).getTime();
  const midnight = shanghaiMidnight(now);
  const nowTs = now.getTime();
  if (due < nowTs) return 'overdue';
  // 到期日 = due 所在天
  const dueDay = midnight + Math.floor((due - midnight) / DAY) * DAY;
  const today = midnight;
  if (dueDay === today) return 'due_today';
  if (dueDay === today + DAY) return 'due_tomorrow';
  return 'normal';
}

/** 从标题前缀【姓名】解析负责人姓名 */
export function assigneeNameOfTask(task) {
  const m = String(task?.title || '').match(/^【(.+?)】/);
  return m ? m[1] : null;
}

/** 拉取全部未完成任务（含 assignee） */
export async function listOpenTasks({ limit = 200 } = {}) {
  const db = getDb();
  const d = await db.query(
    `query{ tasks(first: ${limit}, filter:{ status:{ neq: DONE } }, orderBy:[{ dueAt: AscNullsLast }]){
       edges{ node{ id title status dueAt assignee{ id }
         taskTargets{ edges{ node{ targetProject{ id name projectNumber } } } } } }
     } }`,
  );
  return d.tasks.edges.map((e) => e.node);
}

/**
 * 汇总需要提醒的事项。
 * @returns { overdue: [...], dueTomorrow: [...], dueToday: [...] }
 * 每项补 assigneeName（优先姓名前缀，否则 assignee → 企微 → 姓名）。
 */
export async function scanTaskAlerts(now = new Date()) {
  const tasks = await listOpenTasks();
  const overdue = [], dueTomorrow = [], dueToday = [];
  for (const t of tasks) {
    let assigneeName = assigneeNameOfTask(t);
    if (!assigneeName && t.assignee?.id) {
      const uid = wecomOfMember(t.assignee.id);
      assigneeName = uid ? nameOfUserid(uid) : null;
    }
    const item = {
      id: t.id,
      title: String(t.title || '').replace(/^【.+?】/, ''),
      dueAt: t.dueAt,
      assigneeName,
      project: t.taskTargets?.edges?.[0]?.node?.targetProject || null,
    };
    const cls = classifyTask(t, now);
    if (cls === 'overdue') overdue.push(item);
    else if (cls === 'due_tomorrow') dueTomorrow.push(item);
    else if (cls === 'due_today') dueToday.push(item);
  }
  return { overdue, dueTomorrow, dueToday };
}

/** 渲染某人的任务提醒文本（供私聊推送） */
export function renderPersonalTaskAlert({ overdue, dueToday, dueTomorrow }, name) {
  const parts = [];
  if (overdue.length) {
    parts.push(
      `**⚠️ 已逾期（${overdue.length}）**\n` +
        overdue.map((t) => `· ${t.title}${t.project ? `（${t.project.projectNumber}）` : ''}`).join('\n'),
    );
  }
  if (dueToday.length) {
    parts.push(
      `**⏰ 今天到期（${dueToday.length}）**\n` +
        dueToday.map((t) => `· ${t.title}`).join('\n'),
    );
  }
  if (dueTomorrow.length) {
    parts.push(
      `**📅 明天到期（${dueTomorrow.length}）**\n` +
        dueTomorrow.map((t) => `· ${t.title}`).join('\n'),
    );
  }
  if (!parts.length) return null;
  return `### 任务提醒（${name}）\n\n` + parts.join('\n\n');
}

// ============================================================
// F06：统一「我的任务」聚合口径（网页 / 机器人 / todayOf 共用）
//   四类：dueToday 今日到期 · overdue 已逾期 · open 全部待办 · pendingConfirm 待我确认
//   规则：
//     · 「今日」用 Asia/Shanghai 时区界定（不用 UTC，避免跨天错位）；
//     · 双源（协作库 task_work + Twenty listMyTasks）按业务标题去重，同一任务只算一次；
//     · 任一上游失败 → { ok:false, error }，绝不返回空数组冒充「0 条」。
// ============================================================

/** 归一标题（去【姓名】前缀、去空白），用作双源去重键（taskId 不同源时以标题兜底）。 */
function taskDedupeKey(t) {
  const title = String((t && (t.title || t.name)) || '').replace(/^【.+?】/, '').replace(/\s+/g, '').trim();
  const id = t && (t.taskId || t.task_id || t.id);
  return id ? `id:${id}` : `title:${title}`;
}

/** 把一条任务（来自任一源）规整成统一业务对象。 */
function normalizeAggTask(t, source) {
  const id = t.taskId || t.task_id || t.id || null;
  const rawTitle = String((t && (t.title || t.name)) || '');
  const title = rawTitle.replace(/^【.+?】/, '').trim() || '（未命名任务）';
  const dueAt = t.dueAt || t.due_at || (t.node && t.node.dueAt) || null;
  const status = t.status || 'TODO';
  const projectNumber = t.projectNumber || t.project_number || null;
  return { taskId: id, title, dueAt, status, projectNumber, source };
}

/**
 * 聚合「我的任务」。
 * @param {{userid:string, name?:string}} user
 * @param {object} [opts]
 * @param {Date|number} [opts.now] 参照时刻（默认当前，测试可固定）
 * @param {object} [opts.deps] 注入依赖：{ listTaskWork, listMyTasks, listPending }
 *        便于单测 mock；生产走默认实现。
 * @returns {Promise<{ok:true, date, dueToday, overdue, open, pendingConfirm, errors} |
 *                   {ok:false, error}>}
 */
export async function aggregateMyTasks(user, { now = new Date(), deps = {} } = {}) {
  if (!user || !user.userid) {
    return { ok: false, error: '缺少用户身份，无法汇总任务' };
  }
  const nowDate = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(nowDate.getTime())) return { ok: false, error: '参照时间无效' };

  const tasks = [];
  const errors = [];

  // ① 协作库 task_work（本地真实办理库）
  let listTaskWork = deps.listTaskWork;
  if (!listTaskWork) {
    try {
      const A = await import('./collab/actions.js');
      listTaskWork = A.listTaskWork;
    } catch (e) {
      listTaskWork = null;
      errors.push('task_work:' + (e && e.message ? e.message : String(e)));
    }
  }
  if (listTaskWork) {
    try {
      const rows = listTaskWork(user, { assigneeUserId: user.userid }) || [];
      for (const r of rows) tasks.push(normalizeAggTask(r, 'task_work'));
    } catch (e) {
      errors.push('task_work:' + (e && e.message ? e.message : String(e)));
    }
  }

  // ② Twenty listMyTasks（远端任务源）
  let listMyTasks = deps.listMyTasks;
  if (!listMyTasks) {
    try {
      const repo = await import('./repo.js');
      listMyTasks = repo.listMyTasks;
    } catch (e) {
      listMyTasks = null;
      errors.push('twenty:' + (e && e.message ? e.message : String(e)));
    }
  }
  if (listMyTasks) {
    try {
      const r = await listMyTasks(user, { limit: 50 });
      const arr = Array.isArray(r) ? r : (r && Array.isArray(r.tasks) ? r.tasks : []);
      for (const t of arr) {
        const node = t && t.node ? t.node : t;
        tasks.push(normalizeAggTask(node, 'twenty'));
      }
    } catch (e) {
      errors.push('twenty:' + (e && e.message ? e.message : String(e)));
    }
  }

  // 全部源都失败 → 明确失败，不冒充满数据
  if (errors.length && !tasks.length) {
    return { ok: false, error: '任务数据暂不可用：' + errors.join('；') };
  }

  // 双源按业务键去重（同一任务在两个源各出现一次 → 只算一次，优先保留 task_work）
  const seen = new Map();
  for (const t of tasks) {
    const key = taskDedupeKey(t);
    if (!seen.has(key)) seen.set(key, t);
    else {
      const prev = seen.get(key);
      if (prev.source !== 'task_work' && t.source === 'task_work') seen.set(key, t);
    }
  }
  const deduped = [...seen.values()];

  const midnight = shanghaiMidnight(nowDate);
  const dueToday = [];
  const overdue = [];
  const open = [];
  const DONE_SET = new Set(['DONE', 'CANCELLED']);
  for (const t of deduped) {
    const done = DONE_SET.has(String(t.status || '').toUpperCase());
    if (!done) open.push(t);
    if (done || !t.dueAt) continue;
    const due = new Date(t.dueAt).getTime();
    if (!Number.isFinite(due)) continue;
    if (due < nowDate.getTime()) { overdue.push(t); continue; }
    // 到期日在上海时区的「今天」→ 今日到期（按自然日界定，不要求 < 当日 24:00 瞬时）
    const dueDay = midnight + Math.floor((due - midnight) / DAY) * DAY;
    if (dueDay === midnight) dueToday.push(t);
  }

  // ③ 待我确认（无副作用，失败也不影响任务口径，但记入 errors）
  const pendingConfirm = [];
  let listPending = deps.listPending;
  if (!listPending) {
    try {
      const cd = await import('./collab/changeDraft.js');
      listPending = cd.listPending;
    } catch (e) {
      listPending = null;
      errors.push('pending:' + (e && e.message ? e.message : String(e)));
    }
  }
  if (listPending) {
    try {
      const lp = listPending(user, {}) || {};
      for (const d of (lp.toConfirm || [])) {
        pendingConfirm.push({
          draftId: d.id, confirmNo: d.confirmNo || d.id,
          targetType: d.targetType || null, targetId: d.targetId || null,
          itemCount: d.itemCount != null ? d.itemCount : null,
        });
      }
    } catch (e) {
      errors.push('pending:' + (e && e.message ? e.message : String(e)));
    }
  }

  return {
    ok: true,
    date: shanghaiDateStr(nowDate),
    dueToday,
    overdue,
    open,
    pendingConfirm,
    errors,
    partial: errors.length > 0, // 部分源失败：前端显示「部分数据暂不可用」，数字不当 0
  };
}
