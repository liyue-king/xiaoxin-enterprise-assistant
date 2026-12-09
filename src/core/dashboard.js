/**
 * Xiaoxin · 岗位工作台（个人首页卡片聚合，对应《完整实施方案》§5 七类个人控制台）
 *
 * 聊天机器人没有图形界面，这里把「首页卡片」聚合为结构化富文本：
 *   ① 首页指标（在办项目 / 我的待办 / 逾期 / 待决策）
 *   ② 我的待办卡片
 *   ③ 待决策卡片（管理员：待审资料、规则建议、逾期告警）
 *   ④ 重点项目表（项目/阶段/负责人/交付日期/卡点）
 *
 * 数据来源：core/repo（项目）、core/tasks（任务到期）、core/kbworkflow（待审）、core/rules（建议）。
 * 所有聚合按用户岗位与项目范围过滤，不越权。
 */
import { listProjectsRaw } from './repo.js';
import { scanTaskAlerts } from './tasks.js';
import { canAccessProject, canDoAction } from './authz.js';
import { listPending } from './kbworkflow.js';
import { listSuggestions } from './rules.js';
import { formatProjectNumber } from './state.js';

const STAGE_CN = {
  DRAFT: '草稿', COLLECTING: '信息收集', PROPOSAL: '方案编制', REVIEW: '商务审核',
  REVISION: '方案修改', QUOTING: '商务跟进', NEGOTIATION: '商务谈判',
  DELIVERING: '交付', ACCEPTANCE: '验收', DONE: '已完成', CLOSED: '关闭取消',
  DESIGNING: '方案设计', COMMERCIAL: '商务阶段', FIELD_TEST: '现场测试',
  SHELVED: '项目搁置', REQ_COLLECTING: '收集需求', BIDDING: '项目招标',
};

export function stageLabel(s) {
  return STAGE_CN[s] || s || '-';
}

/**
 * 构建某人的工作台数据（不渲染，纯数据，便于测试）。
 * @returns { scopeProjects, metrics, myTasks, decisions, focusProjects }
 */
export async function buildDashboard(user) {
  // 项目范围内
  const all = await listProjectsRaw({ limit: 300 });
  const inScope = all.filter((p) => canAccessProject(user, p, { stageRoles: true }));

  // 任务到期扫描，按姓名归属
  let alerts = { overdue: [], dueToday: [], dueTomorrow: [] };
  try {
    alerts = await scanTaskAlerts();
  } catch {
    /* ignore */
  }
  const mine = (arr) => arr.filter((t) => t.assigneeName === user.name);
  const myOverdue = mine(alerts.overdue);
  const myDueToday = mine(alerts.dueToday);
  const myDueTomorrow = mine(alerts.dueTomorrow);

  // 在办项目：非终态
  const openProjects = inScope.filter((p) => !['DONE', 'CLOSED'].includes(p.stage));

  // 待决策（仅管理员/合伙人可见管理项）
  const decisions = [];
  if (canDoAction(user, 'knowledge.review')) {
    const kbPend = listPending().length;
    if (kbPend) decisions.push(`待审资料 ${kbPend} 条`);
  }
  if (canDoAction(user, 'rule.edit')) {
    const sug = listSuggestions('PENDING').length;
    if (sug) decisions.push(`待审规则建议 ${sug} 条`);
  }
  if (canDoAction(user, 'task.extend_approve')) {
    const od = alerts.overdue.length;
    if (od) decisions.push(`全局逾期任务 ${od} 项需关注`);
  }

  // 重点项目：取本人负责或（管理员）最近更新的前 8 个
  const focus = [...openProjects]
    .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))
    .slice(0, 8)
    .map((p) => ({
      name: p.name,
      number: p.projectNumber,
      stage: stageLabel(p.stage),
      owner: p.ownerUserId ? '已指派' : '未指派',
      deliveryDate: p.deliveryDate ? String(p.deliveryDate).slice(0, 10) : '—',
      overdue: isOverdue(p.deliveryDate),
    }));

  return {
    metrics: {
      openProjects: openProjects.length,
      myTasks: myOverdue.length + myDueToday.length + myDueTomorrow.length,
      overdue: myOverdue.length,
      decisions: decisions.length,
    },
    myTasks: { overdue: myOverdue, dueToday: myDueToday, dueTomorrow: myDueTomorrow },
    decisions,
    focusProjects: focus,
    scopeCount: inScope.length,
  };
}

function isOverdue(dateStr) {
  if (!dateStr) return false;
  return new Date(dateStr).getTime() < Date.now();
}

/** 渲染工作台为富文本 */
export function renderDashboard(user, d) {
  const m = d.metrics;
  const lines = [];
  lines.push(`🏠 **${user.name} · 工作台**（${user.roleName}）`);
  lines.push('');
  lines.push(
    `📊 在办项目 ${m.openProjects}｜我的待办 ${m.myTasks}｜逾期 ${m.overdue}` +
      (canDoAction(user, 'rule.edit') || canDoAction(user, 'knowledge.review') ? `｜待决策 ${m.decisions}` : ''),
  );

  // 我的待办
  const t = d.myTasks;
  if (t.overdue.length || t.dueToday.length || t.dueTomorrow.length) {
    lines.push('');
    lines.push('**🗂 我的待办**');
    if (t.overdue.length) lines.push(`⚠️ 逾期 ${t.overdue.length}：` + t.overdue.map((x) => x.title).join('；'));
    if (t.dueToday.length) lines.push(`⏰ 今天到期 ${t.dueToday.length}：` + t.dueToday.map((x) => x.title).join('；'));
    if (t.dueTomorrow.length) lines.push(`📅 明天到期 ${t.dueTomorrow.length}：` + t.dueTomorrow.map((x) => x.title).join('；'));
  } else {
    lines.push('');
    lines.push('✅ 暂无到期/逾期待办。说「我的任务」看全部。');
  }

  // 待决策
  if (d.decisions.length) {
    lines.push('');
    lines.push('**⚖️ 待决策**');
    d.decisions.forEach((x) => lines.push(`· ${x}`));
  }

  // 重点项目
  if (d.focusProjects.length) {
    lines.push('');
    lines.push('**📌 重点项目**');
    lines.push('| 项目 | 阶段 | 负责人 | 交付 |');
    lines.push('|---|---|---|---|');
    for (const p of d.focusProjects) {
      lines.push(`| ${p.name.length > 18 ? p.name.slice(0, 18) + '…' : p.name} | ${p.stage} | ${p.owner} | ${p.deliveryDate}${p.overdue ? '⚠️' : ''} |`);
    }
  }

  lines.push('');
  lines.push('_说「我的任务」「我的逾期」「项目进度 XX」继续办理。_');
  return lines.join('\n');
}
