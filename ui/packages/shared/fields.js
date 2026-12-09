export const FIELD_GROUPS = [
  {
    key: 'basic',
    label: '基础资料',
    icon: '01',
    fields: [
      'opportunityNumber',
      'name',
      'customerId',
      'entityId',
      'contactIds',
      'categoryCode',
      'dealType',
      'sourceCode',
    ],
  },
  {
    key: 'owners',
    label: '负责人',
    icon: '02',
    fields: [
      'maintenanceOwnerUserid',
      'decisionOwnerUserid',
      'collaboratorUserids',
    ],
  },
  {
    key: 'stage',
    label: '阶段与判断',
    icon: '03',
    fields: [
      'stage',
      'decisionStatus',
      'feasibility',
    ],
  },
  {
    key: 'needs',
    label: '需求与商务',
    icon: '04',
    fields: [
      'requirementSummary',
      'budgetStatus',
      'budgetAmount',
      'amount',
      'closeDate',
      'procurementProcess',
    ],
  },
  {
    key: 'solution',
    label: '方案与报价',
    icon: '05',
    fields: [
      'sampleStatus',
      'solutionStatus',
      'quoteStatus',
    ],
  },
  {
    key: 'followup',
    label: '跟进计划',
    icon: '06',
    fields: [
      'nextActionType',
      'nextStep',
      'nextActionOwnerUserid',
      'nextFollowupAt',
    ],
  },
  {
    key: 'risk',
    label: '风险与结果',
    icon: '07',
    fields: [
      'riskCodes',
      'competitorStatus',
      'lostReasonCode',
      'contractSummary',
      'implementationStatus',
      'remark',
    ],
  },
];

export const ALL_FIELD_KEYS = FIELD_GROUPS.flatMap((group) => group.fields);

export const FIELD_FALLBACK_LABELS = {
  opportunityNumber: '商机编号',
  name: '商机名称',
  customerId: '客户',
  entityId: '签约主体',
  contactIds: '联系人',
  categoryCode: '业务类型类别码',
  dealType: '交易类型',
  sourceCode: '来源',
  maintenanceOwnerUserid: '主维护人',
  decisionOwnerUserid: '决策负责人',
  collaboratorUserids: '协作人',
  stage: '阶段',
  requirementSummary: '需求摘要',
  budgetStatus: '预算状态',
  budgetAmount: '客户预算',
  amount: '商机金额',
  closeDate: '预计签约日期',
  decisionStatus: '决策链状态',
  feasibility: '可行性',
  sampleStatus: '样机状态',
  solutionStatus: '方案状态',
  quoteStatus: '报价状态',
  nextActionType: '下一步动作',
  nextStep: '下一步说明',
  nextActionOwnerUserid: '下一步责任人',
  nextFollowupAt: '下次跟进日期',
  riskCodes: '风险标签',
  competitorStatus: '竞争态势',
  lostReasonCode: '丢单原因',
  contractSummary: '合同摘要',
  implementationStatus: '实施状态',
  procurementProcess: '采购流程',
  remark: '备注',
  amountYuan: '商机金额',
  businessType: '业务类型',
  createCustomer: '新建客户',
  customer: '客户',
  contact: '联系人',
  contactPhone: '联系电话',
  source: '来源',
  transactionType: '交易类型',
  contactId: '联系人',
};

export const DRAFT_STATUS_LABELS = {
  COLLECTING: '收集中',
  READY: '待确认',
  PENDING_CONFIRM: '待确认',
  CONFIRMED: '已确认',
  CANCELLED: '已撤回',
  REJECTED: '已退回',
  EXECUTING: '执行中',
  SUCCEEDED: '已成功',
  FAILED: '失败',
  PENDING: '待处理',
  DONE: '已完成',
  TODO: '待接单',
  IN_PROGRESS: '进行中',
  IN_REVIEW: '待验收',
  UPGRADE: '升级',
  EXHIBITION: '展会',
  REFERRAL: '转介绍',
  INBOUND: '主动咨询',
  OUTBOUND: '主动开拓',
  OLD_CUSTOMER: '老客户',
  PARTNER: '渠道伙伴',
  OTHER: '其他',
  true: '是',
  false: '否',
};

function amountLabel(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value ?? '');
  if (Math.abs(number) >= 10000) {
    const wan = number / 10000;
    return `${Number.isInteger(wan) ? wan : wan.toFixed(2)} 万元`;
  }
  return `${Number.isInteger(number) ? number : number.toFixed(2)} 元`;
}

/** 把确认中心的字段 key/值转成业务人员能直接读懂的中文。 */
export function draftFieldLabel(key, catalog = []) {
  return fieldMeta(catalog, key).label || FIELD_FALLBACK_LABELS[key] || String(key || '—');
}

export function draftValueLabel(key, value, catalog = [], businessTypes = [], people = []) {
  if (value == null || value === '') return '未填写';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (key === 'createCustomer') return value === false || value === 'false' ? '否' : '是';
  if (['amountYuan', 'amount', 'budgetAmount'].includes(key)) return amountLabel(value);
  const personList = Array.isArray(people) ? people : [];
  const personLabel = (id) => {
    const userid = String(id || '').trim();
    if (!userid) return '未指定';
    const person = personList.find((item) => String(item?.userid || '') === userid);
    return person?.name || '未识别成员';
  };
  if (key && /Userids?$/.test(String(key))) {
    if (Array.isArray(value)) return value.map(personLabel).join('、');
    return personLabel(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => (
      item && typeof item === 'object'
        ? (item.name || item.label || item.title || draftValueLabel(key, item.id))
        : draftValueLabel(key, item, catalog, businessTypes, personList)
    )).join('、') || '未填写';
  }
  if (typeof value === 'object') {
    return value.name || value.label || value.title || value.displayName || value.id || '已填写';
  }
  const text = String(value);
  const field = (Array.isArray(catalog) ? catalog : []).find((item) => item.key === key);
  if (field?.options?.length) return optionLabel(field, text);
  if (key === 'categoryCode') {
    const businessType = (Array.isArray(businessTypes) ? businessTypes : [])
      .find((item) => String(item.code || '') === text);
    if (businessType?.name) return businessType.name;
  }
  if (key === 'sourceCode' && text.toUpperCase() === 'WEB') return '网页录入';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) {
    if (key === 'entityId') return '已关联签约主体';
    if (key === 'customerId' || key === 'customer') return '已关联客户';
    if (key === 'contactId' || key === 'contactIds') return '已关联联系人';
    return '系统内部编号';
  }
  return DRAFT_STATUS_LABELS[text] || text;
}

export function draftStatusLabel(value) {
  const text = String(value ?? '');
  return DRAFT_STATUS_LABELS[text] || text || '—';
}

export const COLUMN_OPTIONS = [
  { key: 'name', label: '商机名称', width: '220px' },
  { key: 'customer', label: '客户', width: '160px' },
  { key: 'stageName', label: '阶段', width: '110px' },
  { key: 'maintenanceOwnerName', label: '主维护人', width: '110px' },
  { key: 'nextActionOwnerName', label: '下一步责任人', width: '130px' },
  { key: 'amount', label: '预计金额', width: '130px' },
  { key: 'closeDate', label: '预计签约', width: '120px' },
  { key: 'nextFollowupAt', label: '下次跟进', width: '140px' },
  { key: 'risk', label: '风险', width: '110px' },
];

export const CUSTOMER_COLUMN_OPTIONS = [
  { key: 'name', label: '客户名称', width: '220px' },
  { key: 'industry', label: '行业', width: '130px' },
  { key: 'region', label: '区域', width: '120px' },
  { key: 'contactCount', label: '联系人', width: '110px' },
  { key: 'opportunityCount', label: '进行中商机', width: '130px' },
  { key: 'maintenanceOwnerName', label: '主维护人', width: '120px' },
  { key: 'latestContact', label: '最近联系', width: '150px' },
  { key: 'nextFollowupAt', label: '下次计划', width: '150px' },
  { key: 'kind', label: '关系范围', width: '120px' },
];

export function fieldMeta(catalog = [], key) {
  return catalog.find((field) => field.key === key) || {
    key,
    label: FIELD_FALLBACK_LABELS[key] || key,
    type: 'text',
    readable: true,
    writable: false,
  };
}

export function optionLabel(field, value) {
  if (value == null || value === '') return '未填写';
  const options = Array.isArray(field?.options) ? field.options : [];
  const find = (code) => options.find((option) => String(option.code) === String(code));
  if (Array.isArray(value)) {
    return value.map((item) => find(item)?.label || item).join('、') || '未填写';
  }
  return find(value)?.label || String(value);
}

export function groupedFields(catalog = []) {
  return FIELD_GROUPS.map((group) => ({
    ...group,
    fields: group.fields
      .map((key) => fieldMeta(catalog, key))
      .filter((field, index, items) => items.findIndex((item) => item.key === field.key) === index),
  }));
}
