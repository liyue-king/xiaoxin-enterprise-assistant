export const STAGE_ORDER = [
  'LEAD',
  'CONTACTED',
  'QUALIFIED',
  'PROPOSAL',
  'NEGOTIATION',
  'SIGNED',
  'LOST',
  'CLOSED',
];

export const STAGE_LABELS = {
  LEAD: '线索',
  CONTACTED: '初步对接',
  QUALIFIED: '需求确认',
  PROPOSAL: '方案阶段',
  NEGOTIATION: '商务谈判',
  SIGNED: '合同签订',
  LOST: '已丢失',
  CLOSED: '已关闭',
};

export const CONTRACT_STATUS_LABELS = {
  DRAFT: '草稿',
  PENDING_REVIEW: '待核验',
  VERIFIED: '已核验',
  REJECTED: '已驳回',
  VOIDED: '已作废',
  EXPIRED: '已过期',
  LEGACY_UNVERIFIED: '历史待核验',
};

export function stageLabel(value) {
  const code = String(value || '').toUpperCase();
  return STAGE_LABELS[code] || value || '未设置';
}

export function contractStatusLabel(value) {
  const code = String(value || '').toUpperCase();
  return CONTRACT_STATUS_LABELS[code] || value || '未设置';
}

export function moneyFen(value) {
  if (value == null || value === '') return '金额不可见';
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '金额无效';
  return new Intl.NumberFormat('zh-CN', {
    style: 'currency',
    currency: 'CNY',
    maximumFractionDigits: 2,
  }).format(amount / 100);
}

export function moneyYuan(value) {
  if (value == null || value === '') return '未填写';
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '金额无效';
  return new Intl.NumberFormat('zh-CN', {
    style: 'currency',
    currency: 'CNY',
    maximumFractionDigits: 2,
  }).format(amount);
}

export function compactMoney(value, hidden = false) {
  if (hidden) return '金额不可见';
  if (value == null || value === '') return '未填写金额';
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '金额无效';
  return new Intl.NumberFormat('zh-CN', {
    style: 'currency',
    currency: 'CNY',
    notation: Math.abs(amount) >= 100000 ? 'compact' : 'standard',
    maximumFractionDigits: 2,
  }).format(amount);
}

/** 商机/线索金额统一按万元展示（value 单位为元）。 */
export function moneyWan(value, hidden = false) {
  if (hidden) return '金额不可见';
  if (value == null || value === '') return '未填写金额';
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '金额无效';
  return `${new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(amount / 10000)} 万`;
}

/** 线索金额存储为分，按万元展示。 */
export function moneyFenWan(value, hidden = false) {
  if (hidden) return '金额不可见';
  if (value == null || value === '') return '未填写';
  return moneyWan(Number(value) / 100);
}

export function dateTime(value) {
  if (!value) return '未设置';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

export function dateOnly(value) {
  if (!value) return '未设置';
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return text;
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function percent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '未设置';
  return `${number}%`;
}

export function initials(name) {
  const text = String(name || '').trim();
  if (!text) return '新';
  return text.slice(-2);
}

export function isOverdue(value) {
  if (!value) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.getTime() < Date.now();
}
