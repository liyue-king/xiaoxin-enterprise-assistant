/**
 * Xiaoxin · 立项草稿与槽位（V3 §3.1/§7.1/§7.2）
 *
 * 草稿六项 + 四负责人槽位。边聊边收集：用户每句补充/修正，合并进同一草稿；
 * 修改确认前数据 → 生成新快照版本（旧确认失效）。信息不齐不生成编号、不派单。
 */

export const SLOT_LABELS = {
  customer: '客户',
  businessType: '业务类型',
  workshop: '车间/区域',
  requirement: '需求/交付目标',
  source: '来源',
  deliveryDate: '交付日期',
};

export const OWNER_LABELS = {
  business: '业务负责人',
  technical: '技术负责人',
  commerce: '商务负责人',
  finance: '财务负责人',
};

export const BUSINESS_TYPES = ['工业视觉', 'SOP视觉AI识别', '可视化平台', 'AGV集成'];

export function emptyDraft() {
  return {
    fields: { customer: '', businessType: '', workshop: '', requirement: '', source: '', deliveryDate: '' },
    owners: { business: '', technical: '', commerce: '', finance: '' },
  };
}

/** 合并槽位更新（非空才覆盖），并把 businessType 规范到允许值 */
export function mergeSlots(draft, updates = {}) {
  const d = draft || emptyDraft();
  const fields = { ...d.fields };
  for (const k of Object.keys(SLOT_LABELS)) {
    const v = updates[k];
    if (v !== undefined && v !== null && String(v).trim() !== '') fields[k] = String(v).trim();
  }
  // B06：显式清空（未定/没有/先不填），避免旧值继续污染草稿
  for (const k of Array.isArray(updates.unset) ? updates.unset : []) {
    if (Object.prototype.hasOwnProperty.call(fields, k)) fields[k] = '';
  }
  // 业务类型归一
  if (fields.businessType) {
    const hit = BUSINESS_TYPES.find((t) => t === fields.businessType) || BUSINESS_TYPES.find((t) => fields.businessType.includes(t));
    if (hit) fields.businessType = hit;
  }
  const owners = { ...d.owners };
  if (updates.owners) {
    for (const [k, v] of Object.entries(updates.owners)) {
      if (v !== undefined && v !== null && String(v).trim() !== '') owners[k] = String(v).trim();
    }
  }
  for (const k of Array.isArray(updates.ownersUnset) ? updates.ownersUnset : []) {
    if (Object.prototype.hasOwnProperty.call(owners, k)) owners[k] = '';
  }
  return { fields, owners };
}

export function missingFields(draft) {
  const d = draft || emptyDraft();
  return Object.keys(SLOT_LABELS).filter((k) => !d.fields[k]);
}

export function missingOwners(draft) {
  const d = draft || emptyDraft();
  return Object.keys(OWNER_LABELS).filter((k) => !d.owners[k]);
}

export function isComplete(draft) {
  return missingFields(draft).length === 0 && missingOwners(draft).length === 0;
}

/** 只缺六项时返回中文缺失清单 */
export function missingText(draft) {
  const mf = missingFields(draft).map((k) => SLOT_LABELS[k]);
  const mo = missingOwners(draft).map((k) => OWNER_LABELS[k]);
  return [...mf, ...mo];
}

/** 渲染草稿快照（用于确认预览） */
export function renderDraftSnapshot(draft) {
  const d = draft;
  const line = (label, v) => `· ${label}：${v || '**未填**'}`;
  const f = d.fields;
  const o = d.owners;
  return [
    '📋 立项草案',
    line('客户', f.customer),
    line('类型', f.businessType),
    line('区域', f.workshop),
    line('需求', f.requirement),
    line('来源', f.source),
    line('目标', f.deliveryDate),
    '',
    '四位负责人',
    line('业务', o.business),
    line('技术', o.technical),
    line('商务', o.commerce),
    line('财务', o.finance),
  ].join('\n');
}
