// 看板/漏斗/销售分析（CAP-044/045/046/048/051/052/053）。
import * as F from '../collab/funnel.js';
import * as S from '../collab/salesAnalytics.js';
function fail(c, m) { const e = new Error(m || c); e.code = c; return e; }
function unwrap(r, f) { if (r && typeof r === 'object' && r.ok === false) throw fail(r.code || f, r.message || r.code || f); return r; }
function need(p, k, c) { const v = p?.[k]; if (v === undefined || v === null || String(v).trim() === '') throw fail(c, '缺少参数：' + k); return v; }

export const capabilities = [
  { id: 'CAP-044', name: 'sales.markLost', description: '标记商机丢单及原因。', intentExamples: ['这个单丢了，原因是预算没批'], params: { opportunityId: { type: 'string', required: true }, reason: { type: 'string', required: true }, note: { type: 'string', required: false }, lostDate: { type: 'string', required: false } }, mode: 'WRITE', handler: async (user, p) => unwrap(S.markLost(user, p), 'MARK_LOST_FAILED') },
  { id: 'CAP-045', name: 'sales.revive', description: '恢复丢单商机。', intentExamples: ['这个客户又有需求，恢复商机'], params: { opportunityId: { type: 'string', required: true }, restoreStage: { type: 'string', required: false }, note: { type: 'string', required: false } }, mode: 'WRITE', handler: async (user, p) => unwrap(S.reviveLost(user, p), 'REVIVE_FAILED') },
  { id: 'CAP-046', name: 'sales.funnel', description: '商业漏斗当前快照及阶段下钻。', intentExamples: ['现在漏斗各阶段多少商机'], params: { ownerUserid: { type: 'string', required: false }, from: { type: 'string', required: false }, to: { type: 'string', required: false } }, mode: 'READ', handler: async (user, p) => unwrap(await F.funnelSnapshot(user, p), 'FUNNEL_FAILED') },
  { id: 'CAP-048', name: 'sales.lostReview', description: '丢单复盘分析。', intentExamples: ['这个月主要为什么丢单'], params: { ownerUserid: { type: 'string', required: false }, from: { type: 'string', required: false }, to: { type: 'string', required: false } }, mode: 'READ', handler: async (user, p) => unwrap(await S.lostReview(user, p), 'LOST_REVIEW_FAILED') },
  { id: 'CAP-051', name: 'sales.dealStats', description: '成交统计。', intentExamples: ['本月成交多少'], params: { from: { type: 'string', required: false }, to: { type: 'string', required: false }, ownerUserid: { type: 'string', required: false } }, mode: 'READ', handler: async (user, p) => unwrap(await S.dealStats(user, p), 'DEAL_STATS_FAILED') },
  { id: 'CAP-052', name: 'sales.silentWarning', description: '沉默商机预警。', intentExamples: ['哪些商机很久没跟进'], params: { thresholdDays: { type: 'number', required: false }, today: { type: 'string', required: false }, ownerUserid: { type: 'string', required: false } }, mode: 'READ', handler: async (user, p) => unwrap(await S.silentWarning(user, p), 'SILENT_WARNING_FAILED') },
  { id: 'CAP-053', name: 'sales.forecast', description: '销售预测（显示算法口径）。', intentExamples: ['预计这个季度能签多少'], params: { ownerUserid: { type: 'string', required: false } }, mode: 'READ', handler: async (user, p) => unwrap(await S.weightedForecast(user, p), 'FORECAST_FAILED') },
  { id: 'CAP-049', name: 'sales.lostReason.patch', description: '补改最近一次丢单原因（不新增丢单事件）。', intentExamples: ['把这个丢单原因补成价格'], params: { opportunityId: { type: 'string', required: true }, reason: { type: 'string', required: true }, note: { type: 'string', required: false } }, mode: 'WRITE', handler: async (user, p) => unwrap(S.updateLostReason(user, p), 'LOST_REASON_PATCH_FAILED') },
];
