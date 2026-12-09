// 工作台/延期/技术方案/看板补充能力（CAP-001/104/015~021/043/047/050）。
import * as A from '../collab/actions.js';
import * as ST from '../store.js';
import * as T from '../tasks.js';
import * as REPO from '../repo.js';
import * as F from '../collab/funnel.js';
import * as S from '../collab/salesAnalytics.js';

function fail(c, m) { const e = new Error(m || c); e.code = c; return e; }
function unwrap(r, f) { if (r && typeof r === 'object' && r.ok === false) throw fail(r.code || f, r.message || r.code || f); return r; }
function need(p, k, c) { const v = p?.[k]; if (v === undefined || v === null || String(v).trim() === '') throw fail(c, '缺少参数：' + k); return v; }

export const capabilities = [
  { id: 'CAP-001', name: 'workbench.today', description: '今日待办与风险摘要。', intentExamples: ['今天先处理什么'], params: {}, mode: 'READ', handler: async (user) => ({ tasks: await T.aggregateMyTasks(user) }) },
  { id: 'CAP-104', name: 'workbench.me', description: '工作台汇总与个人角色信息。', intentExamples: ['我现在是什么岗位，有哪些可办事项'], params: {}, mode: 'READ', handler: async (user) => ({ user: { userid: user.userid, name: user.name, roleCode: user.roleCode, roleName: user.roleName }, tasks: await T.aggregateMyTasks(user) }) },
  { id: 'CAP-015', name: 'extension.pending', description: '待决策延期列表和详情。', intentExamples: ['哪些延期等我批'], params: {}, mode: 'READ', handler: async () => ({ items: A.pendingExtensions() }) },
  { id: 'CAP-016', name: 'extension.approve', description: '批准延期。', intentExamples: ['同意这个延期'], params: { extensionId: { type: 'string', required: true }, note: { type: 'string', required: false } }, mode: 'APPROVE', handler: async (user, p) => unwrap(A.decideExtension(user, need(p, 'extensionId', 'MISSING_EXTENSION_ID'), { approve: true, note: p.note }), 'EXTENSION_APPROVE_FAILED') },
  { id: 'CAP-017', name: 'extension.reject', description: '退回延期并说明原因。', intentExamples: ['这个延期退回，补充原因'], params: { extensionId: { type: 'string', required: true }, note: { type: 'string', required: true } }, mode: 'APPROVE', handler: async (user, p) => unwrap(A.decideExtension(user, need(p, 'extensionId', 'MISSING_EXTENSION_ID'), { approve: false, note: need(p, 'note', 'MISSING_REASON') }), 'EXTENSION_REJECT_FAILED') },
  { id: 'CAP-018', name: 'solution.versions', description: '查看项目方案和历史版本。', intentExamples: ['这个项目最新方案是哪版'], params: { projectId: { type: 'string', required: true } }, mode: 'READ', handler: async (user, p) => ({ versions: ST.listProposalVersions(need(p, 'projectId', 'MISSING_PROJECT_ID')) }) },
  { id: 'CAP-019', name: 'solution.submit', description: '提交方案和BOM新版本。', intentExamples: ['用这个文件提交新方案'], params: { projectId: { type: 'string', required: true }, technicalSummary: { type: 'string', required: true }, estimateSummary: { type: 'string', required: false }, bom: { type: 'array', required: false }, files: { type: 'array', required: false }, baselineVersion: { type: 'number', required: false } }, mode: 'WRITE', handler: async (user, p) => unwrap(ST.submitProposalVersion(need(p, 'projectId', 'MISSING_PROJECT_ID'), { ...p, submitter: user.name, submitterRole: user.roleName }), 'SOLUTION_SUBMIT_FAILED') },
  { id: 'CAP-020', name: 'solution.approve', description: '审核通过方案版本。', intentExamples: ['通过这个方案版本'], params: { projectId: { type: 'string', required: true }, version: { type: 'number', required: true }, reason: { type: 'string', required: false } }, mode: 'APPROVE', handler: async (user, p) => unwrap(ST.decideProposalVersion(need(p, 'projectId', 'MISSING_PROJECT_ID'), need(p, 'version', 'MISSING_VERSION'), { decision: 'APPROVED', reviewer: user.name, reason: p.reason || '' }), 'SOLUTION_APPROVE_FAILED') },
  { id: 'CAP-021', name: 'solution.reject', description: '审核退回方案版本。', intentExamples: ['方案退回，BOM还缺项'], params: { projectId: { type: 'string', required: true }, version: { type: 'number', required: true }, reason: { type: 'string', required: true } }, mode: 'APPROVE', handler: async (user, p) => unwrap(ST.decideProposalVersion(need(p, 'projectId', 'MISSING_PROJECT_ID'), need(p, 'version', 'MISSING_VERSION'), { decision: 'REJECTED', reviewer: user.name, reason: need(p, 'reason', 'MISSING_REASON') }), 'SOLUTION_REJECT_FAILED') },
  { id: 'CAP-043', name: 'sales.kanban', description: '按阶段查看我的客户商机看板。', intentExamples: ['按阶段看下我的客户商机'], params: { limit: { type: 'number', required: false } }, mode: 'READ', handler: async (user, p) => ({ opportunities: await REPO.listOpportunitiesRaw({ limit: p.limit || 100, user }) }) },
  { id: 'CAP-047', name: 'sales.funnelCohort', description: '同期群转化分析（按漏斗快照 cohort 口径）。', intentExamples: ['本季度进来的商机转化如何'], params: { from: { type: 'string', required: false }, to: { type: 'string', required: false } }, mode: 'READ', handler: async (user, p) => unwrap(await F.funnelSnapshot(user, { ...p, mode: 'cohort' }), 'FUNNEL_COHORT_FAILED') },
  { id: 'CAP-050', name: 'sales.lostRevive', description: '从复盘恢复商机。', intentExamples: ['复盘里这条重新跟进'], params: { opportunityId: { type: 'string', required: true }, restoreStage: { type: 'string', required: false }, note: { type: 'string', required: false } }, mode: 'WRITE', handler: async (user, p) => unwrap(await S.reviveLost(user, p), 'LOST_REVIVE_FAILED') },
];
