/**
 * 小新 · 业务查询
 *
 * 职责边界（对应项目书）：
 *   本文件负责「取数 + 裁剪 + 组织成答案」
 *   ★ 裁剪必须在格式化之前 —— 数据没进 prompt，就不可能被说出来
 */
import { query } from './twenty.js';
import { sanitize, canRead, SENSITIVE_FIELDS } from './permission.js';

const STAGE_LABEL = {
  LEAD: '线索',
  CONTACTED: '初步对接',
  QUALIFIED: '需求确认',
  PROPOSAL: '方案阶段',
  NEGOTIATION: '商务谈判',
  SIGNED: '合同签订',
  CLOSED: '项目关闭',
  LOST: '丢失',
};

const OPEN_STAGES = ['LEAD', 'CONTACTED', 'QUALIFIED', 'PROPOSAL', 'NEGOTIATION'];

const PROJECT_STAGE_LABEL = {
  COLLECTING: '信息收集',
  PROPOSAL: '方案编制',
  QUOTING: '报价审核',
  NEGOTIATION: '商务谈判',
  DELIVERING: '交付中',
  CLOSED: '已关闭',
  // 2026-10-30 按真实数据新增
  REQ_COLLECTING: '收集需求',
  DESIGNING: '方案设计',
  BIDDING: '项目招标',
  FIELD_TEST: '现场测试',
  COMMERCIAL: '商务阶段',
  SHELVED: '项目搁置',
  DONE: '已完成',
};

const BUSINESS_TYPE_LABEL = {
  VISION: '工业视觉',
  SOP_AI: 'SOP视觉AI识别',
  DASHBOARD: '可视化平台',
  AGV: 'AGV集成',
  // 2026-10-30 按真实数据新增
  SMART_PARK: '智慧园区',
  AI_VISION: 'AI智慧视觉',
};

function stageLabel(code) {
  return PROJECT_STAGE_LABEL[code] ?? STAGE_LABEL[code] ?? code ?? '-';
}

function fmtAmount(amount) {
  if (!amount?.amountMicros) return '未填';
  const yuan = Number(amount.amountMicros) / 1_000_000;
  if (yuan >= 10_000) return `${(yuan / 10_000).toFixed(1)} 万`;
  return `${yuan.toLocaleString()} 元`;
}

function daysSince(dateStr) {
  if (!dateStr) return null;
  return Math.floor((Date.now() - new Date(dateStr).getTime()) / 86_400_000);
}

// ============================================================
// 取数（原始，不裁剪）
// ============================================================
export async function listOpportunities({ limit = 10, stage = null } = {}) {
  const filter = stage ? `filter: { stage: { eq: ${stage} } }` : '';
  const d = await query(`query{
    opportunities(first: ${limit}, orderBy: [{updatedAt: DescNullsLast}] ${filter}){
      edges{ node{
        id name stage amount{ amountMicros currencyCode }
        updatedAt createdAt closeDate
        company{ name }
      } }
    }
  }`);
  return d.opportunities.edges.map((e) => e.node);
}

export async function stalledOpportunities({ days = 2, limit = 20 } = {}) {
  const all = await listOpportunities({ limit: 100 });
  return all
    .filter((o) => OPEN_STAGES.includes(o.stage))
    .map((o) => ({ ...o, stalledDays: daysSince(o.updatedAt) }))
    .filter((o) => o.stalledDays !== null && o.stalledDays >= days)
    .sort((a, b) => b.stalledDays - a.stalledDays)
    .slice(0, limit);
}

export async function listProjects({ limit = 100 } = {}) {
  const d = await query(`query{
    projects(first: ${limit}, orderBy: [{projectNumber: AscNullsLast}]){
      edges{ node{
        id name projectNumber stage businessType workshop
        requirement deliveryDate updatedAt
        company{ name }
      } }
    }
  }`);
  return d.projects.edges.map((e) => e.node);
}

// ============================================================
// 格式化（含权限裁剪）★
// ============================================================

/**
 * 商机列表 → 文本
 * 金额是否显示，取决于用户能不能读 opportunity.amount
 */
export function formatOpportunities(list, user) {
  if (!list.length) return '暂无商机。';

  const showAmount = user ? canRead(user, SENSITIVE_FIELDS.amount) : false;

  const lines = list.map((o, i) => {
    const stage = STAGE_LABEL[o.stage] ?? o.stage;
    const company = o.company?.name ?? '未关联客户';
    const parts = [company, stage];
    if (showAmount) parts.push(fmtAmount(o.amount));
    return `${i + 1}. **${o.name || '（未命名）'}**\n   ${parts.join(' · ')}`;
  });

  const hint = showAmount ? '' : '\n\n_金额字段按你的岗位权限已隐藏_';
  return `共 ${list.length} 条商机：\n\n` + lines.join('\n\n') + hint;
}

export function formatStalled(list, threshold, user) {
  if (!list.length) {
    return `✅ 没有超过 ${threshold} 天未跟进的商机，状态良好。`;
  }

  const showAmount = user ? canRead(user, SENSITIVE_FIELDS.amount) : false;

  const lines = list.map((o, i) => {
    const stage = STAGE_LABEL[o.stage] ?? o.stage;
    const company = o.company?.name ?? '未关联客户';
    const parts = [company, stage];
    if (showAmount) parts.push(fmtAmount(o.amount));
    return (
      `${i + 1}. **${o.name || '（未命名）'}**\n` +
      `   ${parts.join(' · ')}\n` +
      `   ⏰ 已 ${o.stalledDays} 天未跟进`
    );
  });

  const hint = showAmount ? '' : '\n\n_金额字段按你的岗位权限已隐藏_';
  return (
    `⚠️ 有 ${list.length} 条商机超过 ${threshold} 天未跟进：\n\n` +
    lines.join('\n\n') +
    hint
  );
}

export function formatProjects(list) {
  if (!list.length) return '暂无项目。';
  const lines = list.map((p, i) => {
    const company = p.company?.name ?? '未关联客户';
    const stage = stageLabel(p.stage);
    const biz = BUSINESS_TYPE_LABEL[p.businessType] ?? p.businessType ?? '';
    const tail = [stage, biz].filter(Boolean).join(' · ');
    return `${i + 1}. **${p.name || '（未命名）'}**\n   ${p.projectNumber ?? '-'} · ${company}${tail ? ' · ' + tail : ''}`;
  });
  return `共 ${list.length} 个项目：\n\n` + lines.join('\n\n');
}
