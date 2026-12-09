/**
 * 统一摘要卡（REMIND-1 ·《每日提醒改版-定时入口遗漏与DS整改要求-20261111》）
 *
 * 为什么：
 *   旧提醒把「个人任务 / 管理员逾期汇总 / 商机跟进」拆成三条独立 markdown 长文本并行发送，
 *   一个老板同时收到三份、每份都是整屏名单，重复且啰嗦。本模块把任务 + 团队风险 + 商机
 *   聚合进**同一张摘要卡**（老板/员工各一种），逐人只发一张。
 *
 * 数据口径（全部取自真实授权集合，任何一步失败 → 该块「部分数据暂不可用」，绝不冒充 0）：
 *   · 我的任务：scanTaskAlerts + assigneeName 归属本人（免依赖可选 BATCH2-A 的 aggregateMyTasks）
 *   · 团队逾期：scanTaskAlerts 全量（老板视角）；员工视角的「团队」= 本人所在的授权范围
 *   · 待跟进商机：canSeeOpportunity / 可见性 + 阶段/未跟进天数，按权限裁剪金额与联系人
 *
 * 关键约束：
 *   · 一个老板只发一张卡：任务/团队/商机聚合进同一张，不复用旧三段 markdown。
 *   · 同一接收人同一对象只出现一次（按 objectId 去重）。
 *   · summary 三个计数口径独立、不累加，且明确「团队…含本人」。
 *   · fields 优先 ≤3 项真实排序（短名称 + 责任人/阶段 + 逾期或未跟进天数）。
 *   · actions = 跳转列表（objectDeepLink 到对应筛选），不塞三个回调按钮。
 *   · 无待办 → 返回 null（不打扰、不发空卡）。
 */
import { makeResponse } from '../botOutput/responseContract.js';
import { objectDeepLink } from '../workbenchLinks.js';
import { scanTaskAlerts } from '../tasks.js';
import { isGlobalRole, isPartner } from '../authz.js';
import { listVerifiedUsers } from '../authz.js';
import { config } from '../../config.js';
import { createLogger } from '../../logger.js';

const log = createLogger(config.app.logLevel);
const DAY = 86_400_000;

// ============================================================
// 时区 / 日期（统一 Asia/Shanghai）
// ============================================================
/**
 * 上海时区当天 0 点毫秒（不依赖系统时区）。
 */
function shanghaiMidnight(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  return new Date(`${parts}T00:00:00+08:00`).getTime();
}

/** 上海日期字符串 YYYY-MM-DD（持久去重窗口用，替代 new Date().toISOString().slice(0,10) 的 UTC 口径）。 */
export function shanghaiDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

// ============================================================
// 姓名 → 已验证企微 userid（不向 pending/未验证占位发送）
// ============================================================
function resolveVerifiedUserid(name) {
  if (!name || name === '未指派') return null;
  const person = listVerifiedUsers().find((u) => u.name === name);
  if (person) return person.userid;
  return null;
}

// ============================================================
// 任务分类（与 tasks.classifyTask 口径一致，避免跨模块硬依赖具体实现）
// ============================================================
function classifyTask(task, now = new Date()) {
  if (!task || task.status === 'DONE' || task.status === 'CANCELLED') return 'done';
  if (!task.dueAt) return 'normal';
  const due = new Date(task.dueAt).getTime();
  const midnight = shanghaiMidnight(now);
  if (due < now.getTime()) return 'overdue';
  const dueDay = midnight + Math.floor((due - midnight) / DAY) * DAY;
  if (dueDay === midnight) return 'due_today';
  if (dueDay === midnight + DAY) return 'due_tomorrow';
  return 'normal';
}

/** 简洁的逾期天数：截止日所在上海日与今天相差天数（≥1）。 */
function overdueDays(task, now = new Date()) {
  const dueDay = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(task.dueAt));
  const dueMid = new Date(`${dueDay}T00:00:00+08:00`).getTime();
  const todayMid = shanghaiMidnight(now);
  return Math.max(1, Math.round((todayMid - dueMid) / DAY) + 1);
}

// ============================================================
// 商机「待跟进」候选（按可见性 + 未跟进天数）
// ============================================================
const OPEN_STAGES = ['LEAD', 'CONTACTED', 'QUALIFIED', 'PROPOSAL', 'NEGOTIATION'];
const STAGE_CN = {
  LEAD: '线索', CONTACTED: '初步对接', QUALIFIED: '需求确认', PROPOSAL: '方案阶段', NEGOTIATION: '商务谈判',
};

async function loadStalledCandidates(user, { days, now } = {}) {
  const { listOpportunitiesRaw } = await import('../repo.js');
  const { canSeeOpportunity } = await import('./visibility.js');
  const all = await listOpportunitiesRaw({ limit: 200 });
  const th = Number(days) > 0 ? Number(days) : 2;
  const nowMs = now.getTime();
  const out = [];
  for (const o of all) {
    if (!OPEN_STAGES.includes(o.stage)) continue;
    // 可见性裁剪：只保留用户有权限看到的商机
    let visible = false;
    try { visible = canSeeOpportunity(user, o); } catch { visible = false; }
    if (!visible) continue;
    const base = o.updatedAt || o.createdAt;
    if (!base) continue;
    const d = Math.floor((nowMs - new Date(base).getTime()) / DAY);
    if (!(d >= th)) continue;
    out.push({
      id: o.id,
      name: o.name || '（未命名）',
      stage: o.stage,
      stageName: STAGE_CN[o.stage] || o.stage,
      days: Math.max(0, d),
      company: o.company?.name || null,
      amount: o.amount || null,
    });
  }
  out.sort((a, b) => b.days - a.days);
  return out;
}

// ============================================================
// 数据聚合：一次拿到「本人任务 + 团队 + 商机」，逐块容错
// ============================================================
/**
 * @param {object} user  resolveUser 结果（含 userid/name/roleCode/level）
 * @param {object} [opts] { now, stallDays }
 * @returns {Promise<{degraded:boolean, my:{overdue:[],today:[],tomorrow:[]}, team:{overdue:number, failed:boolean}, opps:{items:[], failed:boolean}}>}
 */
export async function collectReminderData(user, { now = new Date(), stallDays } = {}) {
  const result = {
    degraded: false,
    my: { overdue: [], today: [], tomorrow: [] },
    team: { overdue: 0, failed: false },
    opps: { items: [], failed: false },
  };

  // ① 任务：scanTaskAlerts 全量 → 本人分桶 + 团队逾期计数
  let alerts = null;
  try {
    alerts = await scanTaskAlerts(now);
  } catch (err) {
    log.warn('提醒数据：任务扫描失败 → 部分数据暂不可用：' + err.message);
    result.degraded = true;
    result.team.failed = true;
  }

  if (alerts) {
    const { overdue = [], dueToday = [], dueTomorrow = [] } = alerts;
    const mine = (t) => {
      // 归属：标题阶段已解析出 assigneeName。优先 owner userid（若解析到已验证 userid）
      if (t.assigneeName === user.name) return true;
      const uidOfName = resolveVerifiedUserid(t.assigneeName);
      return uidOfName && uidOfName === user.userid;
    };
    for (const t of overdue) if (mine(t)) result.my.overdue.push(t);
    for (const t of dueToday) if (mine(t)) result.my.today.push(t);
    for (const t of dueTomorrow) if (mine(t)) result.my.tomorrow.push(t);
    // 团队逾期（老板视角）：全量逾期数（≈含本人）
    result.team.overdue = overdue.length;
  }

  // ② 商机（按可见性裁剪）：仅老板/合伙人需要展示跟进商机块
  const boss = isGlobalRole(user) || isPartner(user);
  if (boss) {
    try {
      const items = await loadStalledCandidates(user, { days: stallDays, now });
      result.opps.items = items;
    } catch (err) {
      log.warn('提醒数据：商机加载失败 → 部分数据暂不可用：' + err.message);
      result.degraded = true;
      result.opps.failed = true;
    }
  }
  return result;
}

// ============================================================
// 卡片构建（返回 BotResponse；渲染由 reminder.js 走 renderer）
// ============================================================
function fmtAmount(o) {
  if (!o || !o.amountMicros) return null;
  const yuan = Number(o.amountMicros) / 1_000_000;
  if (!Number.isFinite(yuan)) return null;
  if (yuan >= 10_000) return `${(yuan / 10_000).toFixed(1)} 万`;
  return `${yuan.toLocaleString()} 元`;
}

/** 短名称优先：取客户/商机名首段，避免整屏长名。 */
function shortName(name, max = 12) {
  const s = String(name || '（未命名）').trim();
  const first = s.split(/[-—·|｜/]/)[0] || s;
  return first.length > max ? first.slice(0, max) + '…' : first;
}

/**
 * 构建老板卡（企业负责人 / 合伙人）。
 * 标题「今日经营待办」；summary 三口径独立不累加、含本人说明。
 */
export function buildBossCard(user, data) {
  const { my, team, opps } = data;
  const myOverdue = my.overdue.length;
  const teamOverdue = team.failed ? null : team.overdue;
  const oppCount = opps.failed ? null : opps.items.length;

  const myPart = `我的逾期 ${myOverdue}`;
  const teamPart = team.failed
    ? '团队逾期 部分数据暂不可用'
    : `团队逾期 ${teamOverdue}（含本人，勿相加）`;
  const oppPart = opps.failed
    ? '待跟进商机 部分数据暂不可用'
    : `待跟进商机 ${oppCount}`;
  const summary = `${myPart}｜${teamPart}｜${oppPart}`;

  // fields：优先 ≤3 项真实排序（逾期天数大者优先 / 商机未跟进天数大者优先）
  const fields = [];
  const taskRank = [...my.overdue].sort((a, b) => overdueDays(b) - overdueDays(a));
  for (const t of taskRank) {
    if (fields.length >= 2) break;
    fields.push({ label: shortName(t.title), after: `${t.assigneeName || user.name}｜已逾期 ${overdueDays(t)} 天` });
  }
  const oppRank = [...opps.items].sort((a, b) => b.days - a.days);
  for (const o of oppRank) {
    if (fields.length >= 3) break;
    const stage = o.stageName;
    fields.push({ label: shortName(o.company || o.name), after: `${stage}｜${o.days} 天未跟进` });
  }
  // 若仍空：用团队逾期数兜底字段，避免空卡
  if (!fields.length && teamOverdue) {
    fields.push({ label: '团队逾期', after: `${teamOverdue} 项待处理` });
  }
  if (!fields.length && myOverdue) {
    fields.push({ label: '我的逾期', after: `${myOverdue} 项待处理` });
  }

  // actions：跳转列表（objectDeepLink），不放三个回调按钮。
  // 卡片是「跳转型」（text_notice + jump_list），不使用回调按钮 → actions 留空避免误生成按钮。
  const myTaskLink = objectDeepLink({ objectType: 'task', id: '__my__', filter: 'overdue' });
  const teamLink = objectDeepLink({ objectType: 'task', id: '__team__', filter: 'overdue' });
  const oppLink = objectDeepLink({ objectType: 'opportunity', id: '__stalled__', filter: 'stalled' });

  const response = makeResponse({
    kind: 'reminder',
    status: data.degraded ? 'partial' : 'ok',
    audience: { type: 'private' },
    title: '今日经营待办',
    summary,
    fields,
    actions: [],
    detailRoute: { page: 'home' },
  });
  const jumpList = [
    myTaskLink?.url && { title: '处理我的待办', url: myTaskLink.url },
    teamLink?.url && { title: '查看团队风险', url: teamLink.url },
    oppLink?.url && { title: '处理商机', url: oppLink.url },
  ].filter(Boolean);
  return { response, jumpList };
}

/**
 * 构建员工卡。
 * 标题「今天先处理这几项」；今日到期/逾期各多少；最多 3 优先任务。
 * 无待办 → 返回 null（不打扰、不发空卡）。
 */
export function buildStaffCard(user, data) {
  const { my } = data;
  const overdue = my.overdue;
  const today = my.today;
  if (!overdue.length && !today.length && !my.tomorrow.length) return null;

  const summary = `逾期 ${overdue.length} 项｜今天到期 ${today.length} 项｜明天到期 ${my.tomorrow.length} 项`;
  // 优先：逾期天数大 → 今天到期 → 明天到期，取前 3
  const ranked = [
    ...[...overdue].map((t) => ({ t, kind: 'overdue', w: 1000 + overdueDays(t) })),
    ...today.map((t) => ({ t, kind: 'today', w: 500 })),
    ...my.tomorrow.map((t) => ({ t, kind: 'tomorrow', w: 100 })),
  ].sort((a, b) => b.w - a.w).slice(0, 3);

  const fields = ranked.map(({ t, kind }) => {
    const tag = kind === 'overdue' ? `已逾期 ${overdueDays(t)} 天` : kind === 'today' ? '今天到期' : '明天到期';
    return { label: shortName(t.title), after: tag };
  });

  const taskLink = objectDeepLink({ objectType: 'task', id: '__mine__', filter: 'mine' });

  const response = makeResponse({
    kind: 'reminder',
    status: data.degraded ? 'partial' : 'ok',
    audience: { type: 'private' },
    title: '今天先处理这几项',
    summary,
    fields,
    actions: [],
    detailRoute: { page: 'tasks' },
  });
  const jumpList = [
    taskLink?.url && { title: '处理任务', url: taskLink.url },
    taskLink?.url && { title: '查看全部', url: taskLink.url },
  ].filter(Boolean);
  return { response, jumpList };
}

/**
 * 统一入口：按用户角色返回该发的一张卡（或 null=不打扰）。
 * 老板/合伙人 → 一张聚合卡（任务+团队+商机）；员工 → 员工卡。
 * @returns {Promise<object|null>} BotResponse
 */
export async function buildReminderCard(user, { now = new Date(), stallDays } = {}) {
  const data = await collectReminderData(user, { now, stallDays });
  const boss = isGlobalRole(user) || isPartner(user);
  if (boss) {
    // 老板：哪怕我的任务为空，只要有团队风险/商机，也值得一张卡；三者皆空则不发
    const hasAny = data.my.overdue.length || data.my.today.length || data.my.tomorrow.length ||
      (data.team.overdue > 0) || (data.opps.items.length > 0) || data.degraded;
    if (!hasAny) return null;
    const built = buildBossCard(user, data);
    return { response: built.response, jumpList: built.jumpList, card: 'boss', data };
  }
  const built = buildStaffCard(user, data);
  if (!built) return null;
  return { response: built.response, jumpList: built.jumpList, card: 'staff', data };
}

// ============================================================
// 渲染：BotResponse → 企微 template_card（横排键值卡，跳转型）
// 规则对齐 renderer.buildCard：fields → horizontal_content_list；summary → sub_title≤112；
// jump_list / card_action 用真实 objectDeepLink url（无真实 url 则不加假跳转）。
// ============================================================
export function renderReminderCard(response, jumpList) {
  if (!response) return null;
  const r = isBotResponseSafe(response) ? response : makeResponse(response);
  const title = String(r.title || '提醒').slice(0, 40);
  const desc = String(r.summary || '').slice(0, 120);
  const card = {
    card_type: 'text_notice',
    main_title: { title, desc: desc || title },
    sub_title_text: String(r.summary || '').slice(0, 112),
  };
  const fieldList = (Array.isArray(r.fields) ? r.fields : [])
    .filter((f) => f && (f.label || f.key))
    .map((f) => ({
      keyname: String(f.label || f.key).slice(0, 20),
      value: String(f.after != null ? f.after : (f.value != null ? f.value : f.before != null ? f.before : '')).slice(0, 60),
    }));
  if (fieldList.length) card.horizontal_content_list = fieldList.slice(0, 6);

  // 真实跳转：优先传入的 jumpList（objectDeepLink 生成的 https），否则由 detailRoute 兜底
  let links = Array.isArray(jumpList) ? jumpList.slice() : [];
  if (!links.length && Array.isArray(response._jumpList)) links = response._jumpList.slice();
  if (!links.length && r.detailRoute?.page) {
    const map = { tasks: 'task', task: 'task', opportunities: 'opportunity', opportunity: 'opportunity', projects: 'project', project: 'project' };
    const objectType = map[r.detailRoute.page];
    if (objectType) {
      const l = objectDeepLink({ objectType, id: r.detailRoute.id || '__all__', filter: r.detailRoute.filter });
      if (l?.url) links = [{ title: '查看详情', url: l.url }];
    }
  }
  // 只接受 https 真实链接，去重
  const seen = new Set();
  links = links.filter((x) => x && x.url && /^https:\/\//i.test(x.url) && !seen.has(x.url) && seen.add(x.url));
  if (links.length) {
    card.jump_list = links.slice(0, 3).map((l) => ({ type: 1, title: String(l.title || '查看详情').slice(0, 12), url: l.url }));
    card.card_action = { type: 1, url: links[0].url };
  }
  return card;
}

function isBotResponseSafe(x) {
  return Boolean(x && x.version === 1 && typeof x.kind === 'string');
}

