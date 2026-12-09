import {
  computed,
  reactive,
  ref,
  unref,
  watch,
} from 'vue';
import { ApiError, api, apiGet, apiPost } from './api.js';

const MAX_PAGE_SIZE = 200;

const MODULE_CONFIG = Object.freeze({
  leads: {
    label: '线索',
    searchFields: ['name', 'company', 'source'],
    defaultColumns: [
      { key: 'company', label: '客户 / 公司', width: 220, visible: true, fixed: '', },
      { key: 'source', label: '来源', width: 120, visible: true, fixed: '', },
      { key: 'stageName', label: '状态', width: 120, visible: true, fixed: '', sortKey: 'stage' },
      { key: 'maintenanceOwnerName', label: '负责人', width: 130, visible: true, fixed: '', },
      { key: 'nextFollowupAt', label: '下次跟进', width: 160, visible: true, fixed: '', },
    ],
    fields: [
      { key: 'name', label: '线索名称', type: 'text' },
      { key: 'company', label: '客户 / 公司', type: 'text' },
      { key: 'source', label: '来源', type: 'text' },
      { key: 'stage', label: '阶段', type: 'enum', options: [
        { value: 'LEAD', label: '待确认' },
        { value: 'DISCOVERY', label: '需求确认' },
        { value: 'PROPOSAL', label: '方案准备' },
        { value: 'NEGOTIATION', label: '报价谈判' },
        { value: 'WON', label: '赢单' },
        { value: 'LOST', label: '丢单' },
      ], },
      { key: 'ownerUserid', label: '负责人用户 ID', type: 'owner' },
      { key: 'nextFollowupAt', label: '下次跟进', type: 'date' },
      { key: 'createdAt', label: '创建时间', type: 'date' },
      { key: 'updatedAt', label: '更新时间', type: 'date' },
    ],
    systemViews: [
      { id: 'system-leads-all', name: '全部线索', scope: 'system', filter: emptyFilter(), sort: [] },
      { id: 'system-leads-mine', name: '我的线索', scope: 'system', filter: ownerFilter('ownerUserid'), sort: [] },
      { id: 'system-leads-converted', name: '已转换', scope: 'system', filter: {
        relation: 'AND',
        conditions: [{ field: 'converted', operator: 'eq', value: true }],
      }, sort: [] },
    ],
  },
  customers: {
    label: '客户',
    searchFields: ['name', 'industry', 'region'],
    defaultColumns: [
      { key: 'name', label: '客户名称', width: 230, visible: true, fixed: 'left' },
      { key: 'industry', label: '行业', width: 130, visible: true, fixed: '' },
      { key: 'region', label: '区域', width: 120, visible: true, fixed: '' },
      { key: 'contactCount', label: '联系人', width: 110, visible: true, fixed: '' },
      { key: 'opportunityCount', label: '进行中商机', width: 130, visible: true, fixed: '' },
      { key: 'maintenanceOwnerName', label: '主维护人', width: 120, visible: true, fixed: '' },
      { key: 'latestContact', label: '最近联系', width: 150, visible: true, fixed: '', sortKey: 'latestFollowupAt' },
      { key: 'nextFollowupAt', label: '下次计划', width: 150, visible: true, fixed: '', sortable: false },
      { key: 'kind', label: '关系范围', width: 120, visible: true, fixed: '', sortable: false },
    ],
    fields: [
      { key: 'name', label: '客户名称', type: 'text' },
      { key: 'industry', label: '行业', type: 'text' },
      { key: 'region', label: '区域', type: 'text' },
      { key: 'ownerUserid', label: '主维护人用户 ID', type: 'owner' },
      { key: 'contactCount', label: '联系人数', type: 'number' },
      { key: 'opportunityCount', label: '商机数', type: 'number' },
      { key: 'latestFollowupAt', label: '最近联系', type: 'date' },
      { key: 'createdAt', label: '创建时间', type: 'date' },
      { key: 'updatedAt', label: '更新时间', type: 'date' },
    ],
    systemViews: [
      { id: 'system-customers-all', name: '全部客户', scope: 'system', filter: emptyFilter(), sort: [] },
      { id: 'system-customers-mine', name: '我的客户', scope: 'system', filter: ownerFilter('ownerUserid'), sort: [] },
      { id: 'system-customers-recent', name: '最近有联系', scope: 'system', filter: {
        relation: 'AND',
        conditions: [{ field: 'latestFollowupAt', operator: 'is_not_empty', value: null }],
      }, sort: [] },
    ],
  },
  opportunities: {
    label: '商机',
    searchFields: ['name', 'company'],
    defaultColumns: [
      { key: 'company', label: '客户', width: 160, visible: true, fixed: '' },
      { key: 'stageName', label: '阶段', width: 110, visible: true, fixed: '', sortKey: 'stage' },
      { key: 'maintenanceOwnerName', label: '主维护人', width: 120, visible: true, fixed: '' },
      { key: 'nextActionOwnerName', label: '下一步责任人', width: 130, visible: true, fixed: '' },
      { key: 'amount', label: '预计金额', width: 130, visible: true, fixed: '', sortKey: 'amountFen' },
      { key: 'closeDate', label: '预计签约', width: 120, visible: true, fixed: '' },
      { key: 'nextFollowupAt', label: '下次跟进', width: 140, visible: true, fixed: '' },
      { key: 'risk', label: '风险', width: 110, visible: true, fixed: '', sortable: false },
    ],
    fields: [
      { key: 'name', label: '商机名称', type: 'text' },
      { key: 'company', label: '客户', type: 'text' },
      { key: 'stage', label: '阶段', type: 'enum', options: [
        { value: 'LEAD', label: '待确认' },
        { value: 'CONTACTED', label: '初步对接' },
        { value: 'QUALIFIED', label: '需求确认' },
        { value: 'PROPOSAL', label: '方案阶段' },
        { value: 'NEGOTIATION', label: '商务谈判' },
        { value: 'SIGNED', label: '合同签订' },
        { value: 'LOST', label: '丢单' },
        { value: 'CLOSED', label: '已归档' },
      ], },
      { key: 'maintenanceOwnerUserid', label: '主维护人', type: 'owner' },
      { key: 'nextActionOwnerUserid', label: '下一步责任人', type: 'owner' },
      { key: 'amountFen', label: '预计金额（分）', type: 'number' },
      { key: 'closeDate', label: '预计签约', type: 'date' },
      { key: 'nextFollowupAt', label: '下次跟进', type: 'date' },
      { key: 'createdAt', label: '创建时间', type: 'date' },
      { key: 'updatedAt', label: '更新时间', type: 'date' },
    ],
    systemViews: [
      { id: 'system-opportunities-all', name: '全部商机', scope: 'system', filter: emptyFilter(), sort: [] },
      { id: 'system-opportunities-mine', name: '我的商机', scope: 'system', filter: ownerFilter('maintenanceOwnerUserid'), sort: [] },
      { id: 'system-opportunities-ended', name: '结束态', scope: 'system', filter: {
        relation: 'AND',
        conditions: [{ field: 'stage', operator: 'in', value: ['LOST', 'CLOSED'] }],
      }, sort: [] },
    ],
  },
  contracts: {
    label: '合同',
    searchFields: ['contract_no', 'customer', 'project_number'],
    defaultColumns: [
      { key: 'customer', label: '客户 / 签约主体', width: 230, visible: true, fixed: '' },
      { key: 'project_number', label: '关联业务', width: 150, visible: true, fixed: '', sortable: false },
      { key: 'amount_fen', label: '合同金额', width: 140, visible: true, fixed: '' },
      { key: 'verification_status', label: '核验状态', width: 130, visible: true, fixed: '' },
      { key: 'status', label: '履约状态', width: 130, visible: true, fixed: '' },
      { key: 'signed_at', label: '签署日期', width: 130, visible: true, fixed: '' },
      { key: 'remaining_fen', label: '应收余额', width: 140, visible: true, fixed: '', sortable: false },
    ],
    fields: [
      { key: 'contract_no', label: '合同号', type: 'text' },
      { key: 'customer', label: '客户', type: 'text' },
      { key: 'project_number', label: '项目编号', type: 'text' },
      { key: 'verification_status', label: '核验状态', type: 'enum', options: [
        { value: 'VERIFIED', label: '已核验' },
        { value: 'PENDING_REVIEW', label: '待核验' },
        { value: 'LEGACY_UNVERIFIED', label: '历史未核验' },
        { value: 'REJECTED', label: '已驳回' },
      ], },
      { key: 'status', label: '履约状态', type: 'text' },
      { key: 'amount_fen', label: '合同金额（分）', type: 'number' },
      { key: 'signed_at', label: '签署日期', type: 'date' },
      { key: 'effective_to', label: '到期日期', type: 'date' },
      { key: 'createdAt', label: '创建时间', type: 'date' },
      { key: 'updated_at', label: '更新时间', type: 'date' },
    ],
    systemViews: [
      { id: 'system-contracts-all', name: '全部合同', scope: 'system', filter: emptyFilter(), sort: [] },
      { id: 'system-contracts-pending', name: '待核验', scope: 'system', filter: {
        relation: 'AND',
        conditions: [{ field: 'verification_status', operator: 'neq', value: 'VERIFIED' }],
      }, sort: [] },
      { id: 'system-contracts-active', name: '执行中', scope: 'system', filter: {
        relation: 'AND',
        conditions: [{ field: 'status', operator: 'in', value: ['ACTIVE', 'RUNNING', 'EXECUTING'] }],
      }, sort: [] },
    ],
  },
});

const OPERATORS = Object.freeze({
  text: [
    { value: 'contains', label: '包含' },
    { value: 'eq', label: '等于' },
    { value: 'neq', label: '不等于' },
    { value: 'is_empty', label: '为空' },
    { value: 'is_not_empty', label: '不为空' },
  ],
  owner: [
    { value: 'eq', label: '是当前用户' },
    { value: 'neq', label: '不是当前用户' },
    { value: 'is_empty', label: '为空' },
    { value: 'is_not_empty', label: '不为空' },
  ],
  enum: [
    { value: 'in', label: '属于' },
    { value: 'not_in', label: '不属于' },
    { value: 'is_empty', label: '为空' },
    { value: 'is_not_empty', label: '不为空' },
  ],
  number: [
    { value: 'gte', label: '大于等于' },
    { value: 'lte', label: '小于等于' },
    { value: 'eq', label: '等于' },
    { value: 'between', label: '介于' },
  ],
  date: [
    { value: 'on', label: '当天' },
    { value: 'before', label: '早于' },
    { value: 'after', label: '晚于' },
    { value: 'between', label: '介于' },
    { value: 'is_empty', label: '为空' },
    { value: 'is_not_empty', label: '不为空' },
  ],
});

function emptyFilter() {
  return { relation: 'AND', conditions: [] };
}

function ownerFilter(field) {
  return {
    relation: 'AND',
    conditions: [{ field, operator: 'eq', value: '$currentUser' }],
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function asRows(value) {
  const rows = unref(value);
  return Array.isArray(rows) ? rows : [];
}

function asUser(value) {
  return unref(value) || null;
}

function asEnabled(value) {
  return value === undefined ? true : Boolean(unref(value));
}

function moduleConfig(module) {
  return MODULE_CONFIG[module] || null;
}

function normalizeColumn(column) {
  return {
    key: String(column.key || ''),
    label: String(column.label || column.key || ''),
    width: Math.max(60, Math.min(800, Math.floor(Number(column.width) || 120))),
    visible: column.visible !== false,
    fixed: ['left', 'right'].includes(column.fixed) ? column.fixed : '',
    sortable: column.sortable !== false,
    sortKey: column.sortKey || null,
  };
}

function normalizeColumns(module, input) {
  const defaults = moduleConfig(module)?.defaultColumns || [];
  const valid = new Map(defaults.map((column) => [column.key, column]));
  const source = Array.isArray(input) ? input : defaults;
  const result = [];
  for (const raw of source) {
    const key = String(raw?.key || '');
    if (!valid.has(key) || result.some((column) => column.key === key)) continue;
    result.push(normalizeColumn({ ...valid.get(key), ...raw }));
  }
  for (const fallback of defaults) {
    if (!result.some((column) => column.key === fallback.key)) {
      result.push(normalizeColumn(fallback));
    }
  }
  return result;
}

function viewGroups(payload) {
  const source = payload?.data && typeof payload.data === 'object' ? payload.data : payload || {};
  const system = source.systemViews || source.system || [];
  const mine = source.mineViews || source.mine || source.views || [];
  const shared = source.sharedViews || source.shared || [];
  return {
    system: Array.isArray(system) ? system : [],
    mine: Array.isArray(mine) ? mine : [],
    shared: Array.isArray(shared) ? shared : [],
  };
}

function isNoRoute(error) {
  return error instanceof ApiError && [404, 405, 501].includes(error.status);
}

function timestamp(value) {
  if (value == null || value === '') return null;
  const result = Date.parse(String(value));
  return Number.isFinite(result) ? result : null;
}

function sameDay(left, right) {
  const a = new Date(left);
  const b = new Date(right);
  return Number.isFinite(a.getTime())
    && Number.isFinite(b.getTime())
    && a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate();
}

function localValue(value, user) {
  return value === '$currentUser' ? user?.userid : value;
}

function localConditionMatches(row, condition, user) {
  const actual = row?.[condition.field];
  const expected = localValue(condition.value, user);
  const empty = actual == null || actual === '';
  if (condition.operator === 'is_empty') return empty;
  if (condition.operator === 'is_not_empty') return !empty;
  if (condition.operator === 'contains') {
    return String(actual ?? '').toLocaleLowerCase('zh-CN')
      .includes(String(expected ?? '').toLocaleLowerCase('zh-CN'));
  }
  if (condition.operator === 'eq') return String(actual ?? '') === String(expected ?? '');
  if (condition.operator === 'neq') return String(actual ?? '') !== String(expected ?? '');
  if (condition.operator === 'in') return Array.isArray(expected) && expected.map(String).includes(String(actual ?? ''));
  if (condition.operator === 'not_in') return Array.isArray(expected) && !expected.map(String).includes(String(actual ?? ''));
  if (condition.operator === 'between') {
    const range = Array.isArray(expected) ? expected : [expected?.start, expected?.end];
    if (actual == null || range[0] == null || range[1] == null) return false;
    const numericActual = Number(actual);
    if (Number.isFinite(numericActual) && Number.isFinite(Number(range[0])) && Number.isFinite(Number(range[1]))) {
      return numericActual >= Number(range[0]) && numericActual <= Number(range[1]);
    }
    const date = timestamp(actual);
    return date != null && date >= (timestamp(range[0]) ?? -Infinity) && date <= (timestamp(range[1]) ?? Infinity);
  }
  if (condition.operator === 'on') return sameDay(actual, expected);
  if (condition.operator === 'before') {
    const left = timestamp(actual);
    const right = timestamp(expected);
    return left != null && right != null && left < right;
  }
  if (condition.operator === 'after') {
    const left = timestamp(actual);
    const right = timestamp(expected);
    return left != null && right != null && left > right;
  }
  if (['gt', 'gte', 'lt', 'lte'].includes(condition.operator)) {
    const left = Number(actual);
    const right = Number(expected);
    if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
    if (condition.operator === 'gt') return left > right;
    if (condition.operator === 'gte') return left >= right;
    if (condition.operator === 'lt') return left < right;
    return left <= right;
  }
  return true;
}

function localFilterMatches(row, node, user) {
  if (!node || typeof node !== 'object') return true;
  if (Array.isArray(node.conditions)) {
    const matches = node.conditions.map((child) => localFilterMatches(row, child, user));
    return node.relation === 'OR' ? matches.some(Boolean) : matches.every(Boolean);
  }
  return localConditionMatches(row, node, user);
}

function localQuery(module, rows, filter, sort, page, pageSize, user) {
  const config = moduleConfig(module);
  let filtered = rows.filter((row) => localFilterMatches(row, filter, user));
  const fieldsById = new Map((config?.fields || []).map((field) => [field.key, field]));
  if (sort.length) {
    filtered = filtered.slice().sort((left, right) => {
      for (const item of sort) {
        let a = left?.[item.field];
        let b = right?.[item.field];
        if (item.field === 'remaining_fen') {
          a = left?.summary?.remaining_fen;
          b = right?.summary?.remaining_fen;
        }
        const type = fieldsById.get(item.field)?.type;
        let comparison = 0;
        if (a == null && b != null) comparison = 1;
        else if (a != null && b == null) comparison = -1;
        else if (type === 'number') comparison = Number(a) - Number(b);
        else if (type === 'date') comparison = (timestamp(a) ?? 0) - (timestamp(b) ?? 0);
        else comparison = String(a ?? '').localeCompare(String(b ?? ''), 'zh-CN');
        if (comparison !== 0) return item.direction === 'desc' ? -comparison : comparison;
      }
      return String(left?.id || '').localeCompare(String(right?.id || ''));
    });
  }
  const total = filtered.length;
  const size = Math.max(1, Math.min(MAX_PAGE_SIZE, Number(pageSize) || 20));
  const current = Math.max(1, Number(page) || 1);
  const offset = (current - 1) * size;
  return {
    items: filtered.slice(offset, offset + size),
    page: current,
    pageSize: size,
    total,
    pageCount: Math.ceil(total / size),
    hasMore: offset + size < total,
  };
}

function filterParts(...filters) {
  const parts = filters.filter((item) => Array.isArray(item?.conditions) && item.conditions.length);
  if (!parts.length) return emptyFilter();
  return parts.length === 1
    ? clone(parts[0])
    : { relation: 'AND', conditions: parts.map((item) => clone(item)) };
}

function buildEffectiveFilter(config, appliedFilter, keyword, baseFilter = null) {
  const base = appliedFilter?.conditions?.length ? clone(appliedFilter) : null;
  const inherited = baseFilter?.conditions?.length ? clone(baseFilter) : null;
  const text = String(keyword || '').trim();
  if (!text) return filterParts(inherited, base);
  const search = {
    relation: 'OR',
    conditions: (config?.searchFields || []).map((field) => ({
      field,
      operator: 'contains',
      value: text,
    })),
  };
  return filterParts(inherited, base, search);
}

function operatorOptions(field) {
  return OPERATORS[field?.type] || OPERATORS.text;
}

function emptyCondition(field) {
  const first = field || { key: '', type: 'text' };
  const operator = operatorOptions(first)[0]?.value || 'contains';
  let value = '';
  if (first.type === 'owner') value = '$currentUser';
  if (first.type === 'enum') value = [];
  if (first.type === 'between') value = ['', ''];
  if (operator === 'between') value = ['', ''];
  return {
    id: globalThis.crypto?.randomUUID?.() || `condition-${Date.now()}-${Math.random()}`,
    field: first.key,
    operator,
    value,
  };
}

export function useListWorkspace({
  module,
  rows,
  user,
  enabled,
  search,
  baseFilter,
  initialPageSize = 20,
}) {
  const config = moduleConfig(module);
  if (!config) throw new Error(`Unsupported list module: ${module}`);

  const resolvedUser = computed(() => asUser(user));
  const resolvedBaseFilter = computed(() => {
    const value = unref(baseFilter);
    return value && typeof value === 'object' ? value : emptyFilter();
  });
  const queryRows = ref([]);
  const queryLoading = ref(false);
  const queryError = ref('');
  const viewsLoading = ref(false);
  const viewsError = ref('');
  const backendDegraded = ref(false);
  const systemViews = ref(clone(config.systemViews));
  const mineViews = ref([]);
  const sharedViews = ref([]);
  const activeViewId = ref('system-' + module + '-all');
  const filter = ref(emptyFilter());
  const sort = ref([]);
  const page = ref(1);
  const pageSize = ref(Math.max(1, Math.min(MAX_PAGE_SIZE, Number(initialPageSize) || 20)));
  const total = ref(asRows(rows).length);
  const pageCount = ref(Math.max(1, Math.ceil(total.value / pageSize.value)));
  const hasMore = ref(false);
  const selectedIds = ref([]);
  const selectionScope = ref('page');
  const batchPreflight = ref(null);
  const batchPreflightLoading = ref(false);
  const batchPreflightError = ref('');
  const batchExecution = ref(null);
  const batchExecutionLoading = ref(false);
  const batchExecutionError = ref('');
  const fullscreen = ref(false);
  const columnPanelOpen = ref(false);
  const filterPanelOpen = ref(false);
  const viewPanelOpen = ref(false);

  const storageKey = (suffix) => (
    `xiaoxin:workspace:list:${resolvedUser.value?.userid || 'anonymous'}:${module}:${suffix}`
  );

  function loadLocalColumns() {
    try {
      const raw = localStorage.getItem(storageKey('columns'));
      return normalizeColumns(module, raw ? JSON.parse(raw) : null);
    } catch {
      return normalizeColumns(module);
    }
  }

  function loadLocalDensity() {
    try {
      const value = localStorage.getItem(storageKey('density'));
      return ['compact', 'standard', 'comfortable'].includes(value) ? value : 'standard';
    } catch {
      return 'standard';
    }
  }

  const columns = ref(loadLocalColumns());
  const density = ref(loadLocalDensity());
  let querySequence = 0;
  let searchTimer = null;

  const visibleColumns = computed(() => columns.value.filter((column) => column.visible));
  const searchValue = computed({
    get: () => String(unref(search) || ''),
    set: (value) => {
      if (search && typeof search === 'object' && 'value' in search) search.value = String(value || '');
    },
  });
  const activeFilterCount = computed(() => (
    (filter.value.conditions || []).reduce((sum, condition) => (
      sum + (Array.isArray(condition.conditions) ? condition.conditions.length : 1)
    ), 0)
  ));
  const effectiveFilter = computed(() => buildEffectiveFilter(
    config,
    filter.value,
    unref(search),
    resolvedBaseFilter.value,
  ));
  const selectedCount = computed(() => selectedIds.value.length);
  const userRole = computed(() => String(
    resolvedUser.value?.roleCode || resolvedUser.value?.role || '',
  ));
  const items = computed(() => queryRows.value);
  const currentPageIds = computed(() => items.value.map((row) => String(row.id)).filter(Boolean));

  function persistColumns(nextColumns) {
    columns.value = normalizeColumns(module, nextColumns);
    try {
      localStorage.setItem(storageKey('columns'), JSON.stringify(columns.value));
    } catch {
      // The in-memory preference still applies for this page session.
    }
  }

  function setDensity(nextDensity) {
    density.value = ['compact', 'standard', 'comfortable'].includes(nextDensity)
      ? nextDensity
      : 'standard';
    try {
      localStorage.setItem(storageKey('density'), density.value);
    } catch {
      // Keep the current session usable when storage is unavailable.
    }
  }

  function resetColumns() {
    persistColumns(clone(config.defaultColumns));
  }

  function mergeViews(payload) {
    const groups = viewGroups(payload);
    if (!groups.system.length) groups.system = clone(config.systemViews);
    if (!groups.system.some((view) => view.id === `system-${module}-all`)) {
      groups.system.unshift({ id: `system-${module}-all`, name: `全部${config.label}`, scope: 'system', filter: emptyFilter(), sort: [] });
    }
    systemViews.value = groups.system;
    mineViews.value = groups.mine;
    sharedViews.value = groups.shared;
  }

  async function loadViews() {
    if (!asEnabled(enabled)) return;
    viewsLoading.value = true;
    viewsError.value = '';
    try {
      const payload = await apiGet(`/api/workspace/views?module=${encodeURIComponent(module)}`);
      mergeViews(payload);
      backendDegraded.value = false;
    } catch (error) {
      if (isNoRoute(error)) {
        mergeViews({});
        backendDegraded.value = true;
      } else {
        viewsError.value = error?.message || '保存视图读取失败';
        mergeViews({});
      }
    } finally {
      viewsLoading.value = false;
    }
  }

  function normalizeQueryPayload(payload) {
    const source = payload?.data && typeof payload.data === 'object' ? payload.data : payload || {};
    const nextItems = Array.isArray(source.items) ? source.items : [];
    return {
      items: nextItems,
      total: Math.max(0, Number(source.total) || nextItems.length),
      page: Math.max(1, Number(source.page) || page.value),
      pageSize: Math.max(1, Math.min(MAX_PAGE_SIZE, Number(source.pageSize) || pageSize.value)),
      pageCount: Math.max(1, Number(source.pageCount) || Math.ceil((Number(source.total) || nextItems.length) / pageSize.value)),
      hasMore: Boolean(source.hasMore),
    };
  }

  async function refresh() {
    if (!asEnabled(enabled)) {
      queryRows.value = [];
      return;
    }
    const requestSequence = ++querySequence;
    queryLoading.value = true;
    queryError.value = '';
    batchPreflight.value = null;
    batchPreflightError.value = '';
    batchExecution.value = null;
    batchExecutionError.value = '';
    try {
      const payload = await apiPost('/api/workspace/query', {
        module,
        viewId: activeViewId.value || null,
        filter: effectiveFilter.value,
        sort: sort.value,
        page: page.value,
        pageSize: pageSize.value,
        columns: columns.value,
        density: density.value,
      });
      if (requestSequence !== querySequence) return;
      const normalized = normalizeQueryPayload(payload);
      queryRows.value = normalized.items;
      total.value = normalized.total;
      page.value = normalized.page;
      pageSize.value = normalized.pageSize;
      pageCount.value = normalized.pageCount;
      hasMore.value = normalized.hasMore;
      if (selectionScope.value === 'page') {
        selectedIds.value = selectedIds.value.filter((id) => (
          queryRows.value.some((row) => String(row.id) === id)
        ));
      }
      backendDegraded.value = false;
    } catch (error) {
      if (requestSequence !== querySequence) return;
      if (isNoRoute(error)) {
        const local = localQuery(
          module,
          asRows(rows),
          effectiveFilter.value,
          sort.value,
          page.value,
          pageSize.value,
          resolvedUser.value,
        );
        queryRows.value = local.items;
        total.value = local.total;
        pageCount.value = local.pageCount;
        hasMore.value = local.hasMore;
        if (selectionScope.value === 'page') {
          selectedIds.value = selectedIds.value.filter((id) => (
            queryRows.value.some((row) => String(row.id) === id)
          ));
        }
        backendDegraded.value = true;
      } else {
        queryError.value = error?.message || '列表查询失败';
        queryRows.value = [];
        total.value = 0;
        pageCount.value = 1;
        hasMore.value = false;
      }
    } finally {
      if (requestSequence === querySequence) queryLoading.value = false;
    }
  }

  async function queryAllPages({ pageSizeLimit = MAX_PAGE_SIZE, maxPages = 100 } = {}) {
    if (!asEnabled(enabled)) return { items: [], total: 0, degraded: false };
    const size = Math.max(1, Math.min(MAX_PAGE_SIZE, Number(pageSizeLimit) || MAX_PAGE_SIZE));
    const limit = Math.max(1, Math.min(100, Number(maxPages) || 100));
    const items = [];
    const seen = new Set();
    let expectedTotal = null;
    for (let currentPage = 1; currentPage <= limit; currentPage += 1) {
      let payload;
      try {
        payload = await apiPost('/api/workspace/query', {
          module,
          viewId: activeViewId.value || null,
          filter: effectiveFilter.value,
          sort: sort.value,
          page: currentPage,
          pageSize: size,
          columns: columns.value,
          density: density.value,
        });
      } catch (error) {
        if (!isNoRoute(error)) throw error;
        const fallback = asRows(rows).filter((row) => localFilterMatches(
          row,
          effectiveFilter.value,
          resolvedUser.value,
        ));
        return {
          items: fallback,
          total: fallback.length,
          degraded: true,
          truncated: true,
          error: '服务端全量查询不可用，当前仅基于已加载记录',
        };
      }
      const normalized = normalizeQueryPayload(payload);
      if (expectedTotal == null) expectedTotal = normalized.total;
      for (const item of normalized.items) {
        const key = String(item?.id || '');
        if (!key || seen.has(key)) continue;
        seen.add(key);
        items.push(item);
      }
      if (!normalized.hasMore || !normalized.items.length) {
        return {
          items,
          total: expectedTotal,
          degraded: false,
          truncated: items.length < expectedTotal,
        };
      }
    }
    return {
      items,
      total: expectedTotal ?? items.length,
      degraded: false,
      truncated: true,
      error: '查询页数超过安全上限，请缩小筛选范围',
    };
  }

  function selectView(view) {
    if (!view) return;
    activeViewId.value = view.id || '';
    filter.value = clone(view.filter || view.config?.filter || emptyFilter());
    sort.value = clone(view.sort || view.config?.sort || []);
    if (Array.isArray(view.columns || view.config?.columns)) {
      persistColumns(view.columns || view.config.columns);
    }
    page.value = 1;
    refresh();
  }

  function applyFilter(nextFilter) {
    filter.value = clone(nextFilter || emptyFilter());
    page.value = 1;
    refresh();
  }

  function clearFilter() {
    filter.value = emptyFilter();
    page.value = 1;
    refresh();
  }

  function setSort(field) {
    if (!field) return;
    const column = columns.value.find((item) => item.key === field);
    if (column?.sortable === false) return;
    field = column?.sortKey || field;
    const existing = sort.value.find((item) => item.field === field);
    if (!existing) sort.value = [{ field, direction: 'asc' }];
    else if (existing.direction === 'asc') sort.value = [{ field, direction: 'desc' }];
    else sort.value = [];
    page.value = 1;
    refresh();
  }

  function setPage(nextPage) {
    page.value = Math.max(1, Math.min(pageCount.value, Number(nextPage) || 1));
    refresh();
  }

  function setPageSize(nextPageSize) {
    pageSize.value = Math.max(1, Math.min(MAX_PAGE_SIZE, Number(nextPageSize) || 20));
    page.value = 1;
    refresh();
  }

  function selectedRange(crossPage) {
    selectionScope.value = crossPage ? 'across' : 'page';
  }

  function selectAllPage() {
    selectedIds.value = [...currentPageIds.value];
    selectionScope.value = 'page';
  }

  function toggleSelectPage() {
    const pageIds = currentPageIds.value;
    const allSelected = pageIds.length && pageIds.every((id) => selectedIds.value.includes(id));
    selectedIds.value = allSelected
      ? selectedIds.value.filter((id) => !pageIds.includes(id))
      : [...new Set([...selectedIds.value, ...pageIds])];
    selectionScope.value = 'page';
  }

  function toggleSelection(id) {
    const key = String(id);
    selectedIds.value = selectedIds.value.includes(key)
      ? selectedIds.value.filter((item) => item !== key)
      : [...selectedIds.value, key];
  }

  function clearSelection() {
    selectedIds.value = [];
    selectionScope.value = 'page';
    batchPreflight.value = null;
    batchPreflightError.value = '';
    batchExecution.value = null;
    batchExecutionError.value = '';
  }

  async function preflight(action) {
    if (!action || !selectedIds.value.length) {
      batchPreflightError.value = '请先选择要办理的记录';
      return null;
    }
    batchPreflightLoading.value = true;
    batchPreflightError.value = '';
    try {
      const result = await apiPost('/api/workspace/batch/preflight', {
        module,
        action,
        objectIds: selectedIds.value,
        crossPage: selectionScope.value === 'across',
        currentPageIds: currentPageIds.value,
      });
      batchPreflight.value = result?.data || result;
      return batchPreflight.value;
    } catch (error) {
      batchPreflightError.value = error?.message || '批量预检失败';
      batchPreflight.value = null;
      batchExecution.value = null;
      return null;
    } finally {
      batchPreflightLoading.value = false;
    }
  }

  async function executeBatch() {
    const token = batchPreflight.value?.preflightToken;
    if (!token) {
      batchExecutionError.value = '请先完成同一批对象的预检';
      return null;
    }
    batchExecutionLoading.value = true;
    batchExecutionError.value = '';
    try {
      const result = await apiPost('/api/workspace/batch/execute', {
        preflightToken: token,
      });
      batchExecution.value = result?.data || result;
      return batchExecution.value;
    } catch (error) {
      batchExecutionError.value = error?.message || '批量办理失败';
      batchExecution.value = null;
      return null;
    } finally {
      batchExecutionLoading.value = false;
    }
  }

  async function saveView({ name, scope = 'private', shared = false }) {
    const viewName = String(name || '').trim();
    if (!viewName) throw new Error('请填写视图名称');
    const payload = await api('/api/workspace/views', {
      method: 'POST',
      body: {
        module,
        name: viewName,
        scope: shared ? 'shared' : scope,
        config: {
          filter: filter.value,
          sort: sort.value,
          columns: columns.value,
          density: density.value,
        },
        isPinned: false,
      },
    });
    await loadViews();
    const created = payload?.view || payload?.data?.view || payload?.data || payload;
    if (created?.id) selectView(created);
    return created;
  }

  async function duplicateView(view) {
    if (!view?.id) return null;
    await api(`/api/workspace/views/${encodeURIComponent(view.id)}/duplicate`, {
      method: 'POST',
      body: {},
    });
    await loadViews();
  }

  async function renameView(view, name) {
    if (!view?.id) return null;
    const payload = await api(`/api/workspace/views/${encodeURIComponent(view.id)}`, {
      method: 'PATCH',
      body: { name: String(name || '').trim(), expectedRevision: view.revision },
    });
    await loadViews();
    return payload;
  }

  async function pinView(view, pinned) {
    if (!view?.id) return null;
    const payload = await api(`/api/workspace/views/${encodeURIComponent(view.id)}`, {
      method: 'PATCH',
      body: { isPinned: Boolean(pinned), expectedRevision: view.revision },
    });
    await loadViews();
    return payload;
  }

  async function deleteView(view) {
    if (!view?.id) return null;
    const payload = await api(`/api/workspace/views/${encodeURIComponent(view.id)}`, {
      method: 'DELETE',
      body: { expectedRevision: view.revision },
    });
    if (activeViewId.value === view.id) {
      activeViewId.value = `system-${module}-all`;
      filter.value = emptyFilter();
      sort.value = [];
    }
    await loadViews();
    refresh();
    return payload;
  }

  async function reorderViews(orderedIds) {
    await apiPost('/api/workspace/views/reorder', {
      module,
      ids: Array.isArray(orderedIds) ? orderedIds : [],
    });
    await loadViews();
  }

  watch(
    () => [asEnabled(enabled), asRows(rows), asUser(user)?.userid || ''],
    () => {
      if (asEnabled(enabled)) {
        loadViews();
        refresh();
      }
    },
    { immediate: true },
  );

  watch(
    resolvedBaseFilter,
    () => {
      if (!asEnabled(enabled)) return;
      page.value = 1;
      refresh();
    },
    { deep: true },
  );

  watch(
    () => String(unref(search) || ''),
    () => {
      if (!asEnabled(enabled)) return;
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => {
        page.value = 1;
        refresh();
      }, 250);
    },
  );

  return {
    module,
    config,
    label: config.label,
    columns,
    visibleColumns,
    density,
    filter,
    effectiveFilter,
    sort,
    page,
    pageSize,
    total,
    pageCount,
    hasMore,
    items,
    search: searchValue,
    queryLoading,
    queryAllPages,
    queryError,
    viewsLoading,
    viewsError,
    backendDegraded,
    systemViews,
    mineViews,
    sharedViews,
    activeViewId,
    activeFilterCount,
    selectedIds,
    selectedCount,
    userRole,
    selectionScope,
    currentPageIds,
    batchPreflight,
    batchPreflightLoading,
    batchPreflightError,
    batchExecution,
    batchExecutionLoading,
    batchExecutionError,
    fullscreen,
    columnPanelOpen,
    filterPanelOpen,
    viewPanelOpen,
    fields: config.fields,
    operatorOptions,
    emptyCondition,
    loadViews,
    refresh,
    selectView,
    applyFilter,
    clearFilter,
    setSort,
    setPage,
    setPageSize,
    persistColumns,
    resetColumns,
    setDensity,
    selectedRange,
    selectAllPage,
    toggleSelectPage,
    toggleSelection,
    clearSelection,
    preflight,
    executeBatch,
    saveView,
    duplicateView,
    renameView,
    pinView,
    deleteView,
    reorderViews,
  };
}

export const LIST_WORKSPACE_MODULES = Object.freeze(MODULE_CONFIG);
