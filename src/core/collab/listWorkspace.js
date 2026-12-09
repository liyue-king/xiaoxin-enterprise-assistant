/**
 * Shared list workspace service.
 *
 * This module deliberately operates on already-authorized rows supplied by the
 * caller. It owns presentation state and deterministic filtering, while object
 * authorization and business writes remain in the existing module services.
 *
 * Public contract:
 * - Every exported operation returns `{ ok: true, ... }` or
 *   `{ ok: false, code, message, ... }`.
 * - `queryList()` accepts already-authorized rows and returns
 *   `items/page/pageSize/total/pageCount/hasMore`.
 * - Saved view config is `{ filter, sort, columns, density }`. A null `columns`
 *   means the module default column layout.
 * - Batch actions are deliberately two-phase:
 *   `preflightBatch()` then `executeBatch()`. The second phase accepts only the
 *   same actor, module, and action returned by the first phase.
 */
import { uid, nowSql } from './schema.js';
import { getDb } from '../conv/db.js';

const MAX_PAGE_SIZE = 200;
const MAX_FILTER_DEPTH = 4;
const MAX_FILTER_CONDITIONS = 20;
const SHARED_ROLES = new Set(['admin', 'partner']);

const SYSTEM_VIEWS = Object.freeze({
  leads: [
    { id: 'system-leads-all', name: '全部线索', filter: { relation: 'AND', conditions: [] } },
    { id: 'system-leads-mine', name: '我的线索', filter: { relation: 'AND', conditions: [{ field: 'ownerUserid', operator: 'eq', value: '$currentUser' }] } },
    { id: 'system-leads-converted', name: '已转换', filter: { relation: 'AND', conditions: [{ field: 'converted', operator: 'eq', value: true }] } },
  ],
  customers: [
    { id: 'system-customers-all', name: '全部客户', filter: { relation: 'AND', conditions: [] } },
    { id: 'system-customers-mine', name: '我的客户', filter: { relation: 'AND', conditions: [{ field: 'ownerUserid', operator: 'eq', value: '$currentUser' }] } },
    { id: 'system-customers-recent', name: '最近有联系', filter: { relation: 'AND', conditions: [{ field: 'latestFollowupAt', operator: 'is_not_empty' }] } },
  ],
  opportunities: [
    { id: 'system-opportunities-all', name: '全部商机', filter: { relation: 'AND', conditions: [] } },
    { id: 'system-opportunities-mine', name: '我的商机', filter: { relation: 'AND', conditions: [{ field: 'maintenanceOwnerUserid', operator: 'eq', value: '$currentUser' }] } },
    { id: 'system-opportunities-collaborating', name: '与我协作', filter: { relation: 'AND', conditions: [{ field: 'collaboratorUserids', operator: 'contains', value: '$currentUser' }] } },
    { id: 'system-opportunities-ended', name: '结束态', filter: { relation: 'AND', conditions: [{ field: 'stage', operator: 'in', value: ['LOST', 'CLOSED', 'WON'] }] } },
  ],
  contracts: [
    { id: 'system-contracts-all', name: '全部合同', filter: { relation: 'AND', conditions: [] } },
    { id: 'system-contracts-pending', name: '待核验', filter: { relation: 'AND', conditions: [{ field: 'verification_status', operator: 'neq', value: 'VERIFIED' }] } },
    { id: 'system-contracts-active', name: '执行中', filter: { relation: 'AND', conditions: [{ field: 'status', operator: 'in', value: ['ACTIVE', 'RUNNING', 'EXECUTING'] }] } },
  ],
});

const FIELD_SCHEMAS = Object.freeze({
  leads: {
    ownerUserid: 'text',
    name: 'text',
    company: 'text',
    source: 'text',
    stage: 'text',
    converted: 'boolean',
    nextFollowupAt: 'date',
    updatedAt: 'date',
    createdAt: 'date',
  },
  customers: {
    ownerUserid: 'text',
    name: 'text',
    industry: 'text',
    region: 'text',
    latestFollowupAt: 'date',
    updatedAt: 'date',
    createdAt: 'date',
    contactCount: 'number',
    opportunityCount: 'number',
  },
  opportunities: {
    maintenanceOwnerUserid: 'text',
    nextActionOwnerUserid: 'text',
    name: 'text',
    company: 'text',
    stage: 'text',
    amountFen: 'number',
    amountYuan: 'number',
    closeDate: 'date',
    nextFollowupAt: 'date',
    updatedAt: 'date',
    createdAt: 'date',
    stageProjectionUncertain: 'boolean',
    collaboratorUserids: 'array',
  },
  contracts: {
    ownerUserid: 'text',
    contract_no: 'text',
    customer: 'text',
    project_number: 'text',
    verification_status: 'text',
    status: 'text',
    amount_fen: 'number',
    signed_at: 'date',
    effective_from: 'date',
    effective_to: 'date',
    updated_at: 'date',
    createdAt: 'date',
  },
});

const SORT_FIELDS = Object.freeze({
  leads: new Set(['name', 'company', 'stage', 'nextFollowupAt', 'updatedAt']),
  customers: new Set([
    'name',
    'industry',
    'region',
    'contactCount',
    'opportunityCount',
    'latestFollowupAt',
    'updatedAt',
  ]),
  opportunities: new Set(['name', 'company', 'stage', 'amountFen', 'closeDate', 'nextFollowupAt', 'updatedAt']),
  contracts: new Set(['contract_no', 'customer', 'verification_status', 'status', 'amount_fen', 'signed_at', 'effective_to', 'updated_at']),
});

const COLUMN_FIELDS = Object.freeze({
  leads: new Set(['name', 'company', 'source', 'ownerName', 'stage', 'nextFollowupAt']),
  customers: new Set(['name', 'industry', 'region', 'contactCount', 'opportunityCount', 'maintenanceOwnerName', 'latestFollowupAt', 'kind']),
  opportunities: new Set(['name', 'company', 'stageName', 'maintenanceOwnerName', 'nextActionOwnerName', 'amount', 'closeDate', 'nextFollowupAt', 'risk', 'collaborationLabel']),
  contracts: new Set(['contract_no', 'customer', 'verification_status', 'status', 'amount_fen', 'remaining_fen', 'signed_at']),
});

const COLUMN_FIXED = new Set(['left', 'right']);
const COLUMN_WIDTH_MIN = 60;
const COLUMN_WIDTH_MAX = 800;

const OPERATORS = Object.freeze({
  text: new Set(['eq', 'neq', 'contains', 'in', 'not_in', 'is_empty', 'is_not_empty']),
  number: new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between']),
  date: new Set(['eq', 'neq', 'before', 'after', 'on', 'between', 'is_empty', 'is_not_empty']),
  boolean: new Set(['eq', 'neq']),
  array: new Set(['contains', 'contains_any', 'contains_all', 'is_empty', 'is_not_empty']),
});

const BATCH_ACTIONS = new Set(['transfer', 'edit', 'export', 'followup', 'delete']);

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function ok(extra = {}) {
  return { ok: true, ...extra };
}

function roleOf(user) {
  return String(user?.roleCode || user?.role || '');
}

function isAdmin(user) {
  return Number(user?.level || 0) >= 100 || roleOf(user) === 'admin';
}

function canShare(user) {
  return isAdmin(user) || SHARED_ROLES.has(roleOf(user));
}

function schemaFor(module) {
  return FIELD_SCHEMAS[String(module || '')] || null;
}

function ensureTables() {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_saved_views (
      id TEXT PRIMARY KEY,
      owner_userid TEXT NOT NULL,
      module TEXT NOT NULL,
      name TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'private',
      is_pinned INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      config_json TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_view_name
      ON workspace_saved_views(owner_userid, module, name);
    CREATE INDEX IF NOT EXISTS idx_workspace_view_owner
      ON workspace_saved_views(owner_userid, module, sort_order, created_at);

    CREATE TABLE IF NOT EXISTS workspace_batch_preflights (
      token TEXT PRIMARY KEY,
      actor_userid TEXT NOT NULL,
      module TEXT NOT NULL,
      action TEXT NOT NULL,
      items_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'READY',
      result_json TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_batch_actor
      ON workspace_batch_preflights(actor_userid, created_at);
  `);
  return db;
}

function parseJson(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

function normalizeName(value) {
  return String(value || '').trim().slice(0, 80);
}

function isUniqueConstraint(error) {
  return /UNIQUE constraint failed/i.test(String(error?.message || error));
}

function normalizeScope(user, value) {
  const scope = String(value || 'private').toLowerCase();
  if (!['private', 'shared'].includes(scope)) return null;
  if (scope === 'shared' && !canShare(user)) return null;
  return scope;
}

function normalizeFilterValue(value) {
  if (value === '$currentUser') return value;
  if (Array.isArray(value)) {
    if (value.length > 50) return undefined;
    const normalized = value.map((item) => normalizeFilterValue(item));
    return normalized.some((item) => item === undefined || Array.isArray(item)) ? undefined : normalized;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length !== 2 || !keys.includes('start') || !keys.includes('end')) return undefined;
    return { start: normalizeFilterValue(value.start), end: normalizeFilterValue(value.end) };
  }
  if (typeof value === 'string') return value.slice(0, 200);
  if (typeof value === 'number' || typeof value === 'boolean' || value == null) return value;
  return undefined;
}

function validDateValue(value) {
  return value != null && value !== '' && Number.isFinite(asTimestamp(value));
}

function validNumberValue(value) {
  return value !== '' && value != null && Number.isFinite(Number(value));
}

function validateFilterValue(type, operator, value, field) {
  const needsArray = ['in', 'not_in', 'contains_any', 'contains_all'].includes(operator);
  const needsBetween = operator === 'between';
  if (needsArray) {
    if (!Array.isArray(value) || value.length === 0 || value.length > 50) {
      return fail('BAD_FILTER_VALUE', `筛选值需要非空数组：${field}`);
    }
    if (type === 'number' && !value.every(validNumberValue)) {
      return fail('BAD_FILTER_VALUE', `筛选数组必须为数字：${field}`);
    }
    return null;
  }
  if (needsBetween) {
    if (type === 'date') {
      if (
        !value
        || typeof value !== 'object'
        || Array.isArray(value)
        || !validDateValue(value.start)
        || !validDateValue(value.end)
      ) {
        return fail('BAD_FILTER_VALUE', `日期区间必须包含有效的 start/end：${field}`);
      }
      if (asTimestamp(value.start) > asTimestamp(value.end)) {
        return fail('BAD_FILTER_VALUE', `日期区间起点不能晚于终点：${field}`);
      }
      return null;
    }
    const range = Array.isArray(value)
      ? value
      : value && typeof value === 'object'
        ? [value.start, value.end]
        : [];
    if (range.length !== 2 || !range.every(validNumberValue)) {
      return fail('BAD_FILTER_VALUE', `数字区间必须包含两个有效数字：${field}`);
    }
    if (Number(range[0]) > Number(range[1])) {
      return fail('BAD_FILTER_VALUE', `数字区间起点不能大于终点：${field}`);
    }
    return null;
  }
  if (['is_empty', 'is_not_empty'].includes(operator)) return null;
  if (type === 'number' && !validNumberValue(value)) {
    return fail('BAD_FILTER_VALUE', `筛选值必须为数字：${field}`);
  }
  if (type === 'date' && !validDateValue(value)) {
    return fail('BAD_FILTER_VALUE', `筛选值必须为有效日期：${field}`);
  }
  if (type === 'boolean' && typeof value !== 'boolean') {
    return fail('BAD_FILTER_VALUE', `筛选值必须为布尔值：${field}`);
  }
  if (type === 'array' && operator === 'contains' && Array.isArray(value)) {
    return fail('BAD_FILTER_VALUE', `数组包含筛选需要单个值：${field}`);
  }
  return null;
}

function normalizeFilterNode(module, schema, raw, depth, counter) {
  if (depth > MAX_FILTER_DEPTH) {
    return fail('FILTER_TOO_DEEP', '筛选条件组层级过深');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail('BAD_FILTER', '筛选条件格式无效');
  }
  if (raw.conditions != null && !Array.isArray(raw.conditions)) {
    return fail('BAD_FILTER', '条件组 conditions 必须为数组');
  }
  if (Array.isArray(raw.conditions) || (!raw.field && !raw.operator)) {
    const relation = String(raw.relation || 'AND').toUpperCase();
    if (!['AND', 'OR'].includes(relation)) {
      return fail('BAD_FILTER_RELATION', '条件关系仅支持 AND 或 OR');
    }
    const conditions = [];
    for (const child of raw.conditions || []) {
      counter.count += 1;
      if (counter.count > MAX_FILTER_CONDITIONS) {
        return fail('TOO_MANY_CONDITIONS', '筛选条件过多');
      }
      const normalized = normalizeFilterNode(module, schema, child, depth + 1, counter);
      if (!normalized.ok) return normalized;
      conditions.push(normalized.condition);
    }
    return ok({ condition: { relation, conditions } });
  }

  const field = String(raw.field || '');
  const type = schema[field];
  const operator = String(raw.operator || '').toLowerCase();
  if (!type || !OPERATORS[type].has(operator)) {
    return fail('BAD_FILTER', `不支持的筛选字段或运算符：${field}.${operator}`);
  }
  let value = normalizeFilterValue(raw.value);
  // 空值/未传值对 is_empty / is_not_empty 是合法语义；前端系统视图会省略
  // value 字段，不能因此把“最近有联系”等视图判成坏筛选。
  if (value === undefined && ['is_empty', 'is_not_empty'].includes(operator)) value = null;
  if (value === undefined) return fail('BAD_FILTER_VALUE', `筛选值无效：${field}`);
  const valueError = validateFilterValue(type, operator, value, field);
  if (valueError) return valueError;
  return ok({ condition: { field, operator, value } });
}

export function normalizeFilter(module, input = {}) {
  const schema = schemaFor(module);
  if (!schema) return fail('UNKNOWN_MODULE', '不支持的列表模块');
  const normalized = normalizeFilterNode(
    module,
    schema,
    input && typeof input === 'object' ? input : {},
    1,
    { count: 0 },
  );
  if (!normalized.ok) return normalized;
  return ok({ filter: normalized.condition });
}

function asTimestamp(value) {
  if (value == null || value === '') return null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function valueFor(row, field, user) {
  const candidate = row?.[field];
  if (candidate === '$currentUser') return user?.userid;
  return candidate;
}

function comparePrimitive(actual, expected) {
  const a = actual == null ? '' : String(actual);
  const b = expected == null ? '' : String(expected);
  return a.localeCompare(b, 'zh-CN');
}

function conditionMatches(condition, row, user, type) {
  const actual = valueFor(row, condition.field, user);
  const expected = condition.value === '$currentUser' ? user?.userid : condition.value;
  const empty = actual == null
    || actual === ''
    || (Array.isArray(actual) && actual.length === 0);
  switch (condition.operator) {
    case 'is_empty': return empty;
    case 'is_not_empty': return !empty;
    case 'eq':
      if (type === 'number') return validNumberValue(actual) && Number(actual) === Number(expected);
      if (type === 'date') return asTimestamp(actual) != null && asTimestamp(actual) === asTimestamp(expected);
      return comparePrimitive(actual, expected) === 0;
    case 'neq':
      if (type === 'number') return !validNumberValue(actual) || Number(actual) !== Number(expected);
      if (type === 'date') return asTimestamp(actual) == null || asTimestamp(actual) !== asTimestamp(expected);
      return comparePrimitive(actual, expected) !== 0;
    case 'contains': {
      if (type === 'array') {
        return Array.isArray(actual)
          && actual.some((item) => comparePrimitive(item, expected) === 0);
      }
      return String(actual ?? '').toLocaleLowerCase('zh-CN')
        .includes(String(expected ?? '').toLocaleLowerCase('zh-CN'));
    }
    case 'contains_any': {
      if (!Array.isArray(actual) || !Array.isArray(expected)) return false;
      const actualSet = new Set(actual.map(String));
      return expected.some((item) => actualSet.has(String(item)));
    }
    case 'contains_all': {
      if (!Array.isArray(actual) || !Array.isArray(expected)) return false;
      const actualSet = new Set(actual.map(String));
      return expected.every((item) => actualSet.has(String(item)));
    }
    case 'in': return Array.isArray(expected) && expected.some((item) => comparePrimitive(actual, item) === 0);
    case 'not_in': return Array.isArray(expected) && !expected.some((item) => comparePrimitive(actual, item) === 0);
    case 'gt': return Number(actual) > Number(expected);
    case 'gte': return Number(actual) >= Number(expected);
    case 'lt': return Number(actual) < Number(expected);
    case 'lte': return Number(actual) <= Number(expected);
    case 'before': return asTimestamp(actual) != null && asTimestamp(actual) < asTimestamp(expected);
    case 'after': return asTimestamp(actual) != null && asTimestamp(actual) > asTimestamp(expected);
    case 'on': {
      const a = asTimestamp(actual);
      const b = asTimestamp(expected);
      return a != null && b != null && new Date(a).toISOString().slice(0, 10) === new Date(b).toISOString().slice(0, 10);
    }
    case 'between': {
      if (type === 'number') {
        if (!validNumberValue(actual)) return false;
        const range = Array.isArray(expected) ? expected : [expected?.start, expected?.end];
        return Number(actual) >= Number(range[0]) && Number(actual) <= Number(range[1]);
      }
      const a = asTimestamp(actual);
      return a != null && a >= asTimestamp(expected?.start) && a <= asTimestamp(expected?.end);
    }
    default: return false;
  }
}

function filterNodeMatches(node, row, user, schema) {
  if (Array.isArray(node.conditions)) {
    const matches = node.conditions.map((child) => filterNodeMatches(child, row, user, schema));
    return node.relation === 'AND' ? matches.every(Boolean) : matches.some(Boolean);
  }
  return conditionMatches(node, row, user, schema[node.field]);
}

export function applyFilter(module, rows, filter = {}, user = null) {
  const normalized = normalizeFilter(module, filter);
  if (!normalized.ok) return normalized;
  const schema = FIELD_SCHEMAS[module];
  if (!normalized.filter.conditions.length) {
    return ok({ items: Array.isArray(rows) ? rows.slice() : [] });
  }
  const list = Array.isArray(rows) ? rows : [];
  const items = list.filter((row) => filterNodeMatches(normalized.filter, row, user, schema));
  return ok({ items });
}

export function normalizeSort(module, sort) {
  const allowed = SORT_FIELDS[String(module || '')];
  if (!allowed) return fail('UNKNOWN_MODULE', '不支持的列表模块');
  if (!Array.isArray(sort) || sort.length === 0) return ok({ sort: [] });
  if (sort.length > 3) return fail('TOO_MANY_SORTS', '最多允许三个排序字段');
  const normalized = [];
  for (const raw of sort) {
    const field = String(raw?.field || '');
    const direction = String(raw?.direction || 'asc').toLowerCase();
    if (!allowed.has(field) || !['asc', 'desc'].includes(direction)) {
      return fail('BAD_SORT', `不支持的排序：${field}.${direction}`);
    }
    normalized.push({ field, direction });
  }
  return ok({ sort: normalized });
}

export function applySort(module, rows, sort = []) {
  const normalized = normalizeSort(module, sort);
  if (!normalized.ok) return normalized;
  if (!normalized.sort.length) return ok({ items: Array.isArray(rows) ? rows.slice() : [] });
  const indexed = (Array.isArray(rows) ? rows : []).map((row, index) => ({ row, index }));
  const schema = FIELD_SCHEMAS[module];
  indexed.sort((left, right) => {
    for (const item of normalized.sort) {
      const a = left.row?.[item.field];
      const b = right.row?.[item.field];
      let comparison = 0;
      if (a == null && b != null) comparison = 1;
      else if (a != null && b == null) comparison = -1;
      else if (a != null && b != null) {
        const type = schema[item.field];
        if (type === 'number') {
          const an = Number(a);
          const bn = Number(b);
          comparison = Number.isFinite(an) && Number.isFinite(bn)
            ? an - bn
            : comparePrimitive(a, b);
        } else if (type === 'date') {
          const an = asTimestamp(a);
          const bn = asTimestamp(b);
          comparison = an != null && bn != null
            ? an - bn
            : an == null && bn == null ? 0 : an == null ? 1 : -1;
        } else {
          comparison = comparePrimitive(a, b);
        }
      }
      if (comparison !== 0) return item.direction === 'asc' ? comparison : -comparison;
    }
    return left.index - right.index;
  });
  return ok({ items: indexed.map((item) => item.row) });
}

export function paginateRows(rows, { page = 1, pageSize = 20 } = {}) {
  const total = Array.isArray(rows) ? rows.length : 0;
  const size = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(Number(pageSize) || 20)));
  const current = Math.max(1, Math.floor(Number(page) || 1));
  const offset = (current - 1) * size;
  return {
    items: (Array.isArray(rows) ? rows : []).slice(offset, offset + size),
    page: current,
    pageSize: size,
    total,
    pageCount: Math.ceil(total / size),
    hasMore: offset + size < total,
  };
}

export function queryList(module, rows, {
  filter = {},
  sort = [],
  page = 1,
  pageSize = 20,
  user = null,
} = {}) {
  const filtered = applyFilter(module, rows, filter, user);
  if (!filtered.ok) return filtered;
  const sorted = applySort(module, filtered.items, sort);
  if (!sorted.ok) return sorted;
  return ok(paginateRows(sorted.items, { page, pageSize }));
}

function normalizeColumns(module, columns) {
  const allowed = COLUMN_FIELDS[String(module || '')];
  if (!allowed) return fail('UNKNOWN_MODULE', '不支持的列表模块');
  if (!Array.isArray(columns)) return ok({ columns: null });
  const seen = new Set();
  const normalized = [];
  for (const item of columns) {
    const key = String(item?.key || item || '');
    if (!allowed.has(key) || seen.has(key)) continue;
    seen.add(key);
    const rawFixed = String(item?.fixed || '').toLowerCase();
    const width = Math.floor(Number(item?.width));
    normalized.push({
      key,
      fixed: COLUMN_FIXED.has(rawFixed) ? rawFixed : null,
      width: Number.isFinite(width)
        ? Math.max(COLUMN_WIDTH_MIN, Math.min(COLUMN_WIDTH_MAX, width))
        : null,
    });
  }
  return ok({ columns: normalized });
}

function normalizeViewConfig(module, config = {}) {
  const filter = normalizeFilter(module, config.filter || {});
  if (!filter.ok) return filter;
  const sort = normalizeSort(module, config.sort || []);
  if (!sort.ok) return sort;
  const columns = normalizeColumns(module, config.columns);
  if (!columns.ok) return columns;
  const density = ['compact', 'standard', 'comfortable'].includes(config.density)
    ? config.density
    : 'standard';
  return ok({
    config: {
      filter: filter.filter,
      sort: sort.sort,
      columns: columns.columns,
      density,
    },
  });
}

function viewRow(row) {
  return {
    id: row.id,
    ownerUserid: row.owner_userid,
    module: row.module,
    name: row.name,
    scope: row.scope,
    isPinned: row.is_pinned === 1,
    sortOrder: Number(row.sort_order || 0),
    revision: Number(row.revision || 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    config: parseJson(row.config_json, {}),
  };
}

export function listSavedViews(user, module) {
  if (!schemaFor(module)) return fail('UNKNOWN_MODULE', '不支持的列表模块');
  if (!user?.userid) return fail('FORBIDDEN', '缺少用户身份');
  const db = ensureTables();
  const rows = db.prepare(
    `SELECT * FROM workspace_saved_views
     WHERE module=? AND (owner_userid=? OR scope='shared')
     ORDER BY is_pinned DESC, sort_order ASC, updated_at DESC`,
  ).all(String(module), String(user.userid));
  const views = rows
    .map(viewRow);
  return ok({
    system: (SYSTEM_VIEWS[module] || []).map((view) => ({
      ...view,
      scope: 'system',
      isPinned: false,
      revision: 0,
      config: { filter: view.filter, sort: [], columns: null, density: 'standard' },
    })),
    mine: views.filter((view) => view.ownerUserid === user.userid),
    shared: views.filter((view) => view.scope === 'shared' && view.ownerUserid !== user.userid),
  });
}

export function createSavedView(user, {
  module,
  name,
  scope = 'private',
  isPinned = false,
  sortOrder = 0,
  config = {},
} = {}) {
  if (!user?.userid) return fail('FORBIDDEN', '缺少用户身份');
  const normalizedName = normalizeName(name);
  const normalizedScope = normalizeScope(user, scope);
  if (!normalizedName) return fail('NAME_REQUIRED', '请填写视图名称');
  if (!normalizedScope) return fail('FORBIDDEN', '无权创建该范围视图');
  const normalizedConfig = normalizeViewConfig(module, config);
  if (!normalizedConfig.ok) return normalizedConfig;
  const db = ensureTables();
  const duplicate = db.prepare(
    'SELECT id FROM workspace_saved_views WHERE owner_userid=? AND module=? AND name=?',
  ).get(String(user.userid), String(module), normalizedName);
  if (duplicate) return fail('DUPLICATE_NAME', '同一模块已有同名视图');
  const id = uid('wv');
  const timestamp = nowSql();
  try {
    db.prepare(
      `INSERT INTO workspace_saved_views
        (id,owner_userid,module,name,scope,is_pinned,sort_order,config_json,revision,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,1,?,?)`,
    ).run(
      id,
      String(user.userid),
      String(module),
      normalizedName,
      normalizedScope,
      isPinned ? 1 : 0,
      Math.max(0, Math.floor(Number(sortOrder) || 0)),
      JSON.stringify(normalizedConfig.config),
      timestamp,
      timestamp,
    );
  } catch (error) {
    if (isUniqueConstraint(error)) {
      return fail('DUPLICATE_NAME', '同一模块已有同名视图');
    }
    return fail('SAVE_VIEW_FAILED', '视图保存失败');
  }
  return ok({ view: viewRow(db.prepare('SELECT * FROM workspace_saved_views WHERE id=?').get(id)) });
}

export function updateSavedView(user, id, patch = {}) {
  if (!user?.userid) return fail('FORBIDDEN', '缺少用户身份');
  const db = ensureTables();
  const current = db.prepare('SELECT * FROM workspace_saved_views WHERE id=?').get(String(id));
  if (!current) return fail('NOT_FOUND', '视图不存在');
  if (current.owner_userid !== user.userid) return fail('FORBIDDEN', '只能修改自己的视图');
  if (patch.expectedRevision != null && Number(patch.expectedRevision) !== Number(current.revision)) {
    return fail('STALE_REVISION', '视图已更新，请刷新后重试', { currentRevision: current.revision });
  }
  const nextName = patch.name == null ? current.name : normalizeName(patch.name);
  if (!nextName) return fail('NAME_REQUIRED', '请填写视图名称');
  const nextScope = patch.scope == null ? current.scope : normalizeScope(user, patch.scope);
  if (!nextScope) return fail('FORBIDDEN', '无权使用该视图范围');
  let nextConfig = parseJson(current.config_json, {});
  if (patch.config != null) {
    const normalized = normalizeViewConfig(current.module, patch.config);
    if (!normalized.ok) return normalized;
    nextConfig = normalized.config;
  }
  const duplicate = db.prepare(
    'SELECT id FROM workspace_saved_views WHERE owner_userid=? AND module=? AND name=? AND id<>?',
  ).get(String(user.userid), current.module, nextName, String(id));
  if (duplicate) return fail('DUPLICATE_NAME', '同一模块已有同名视图');
  const pinned = patch.isPinned == null ? current.is_pinned : (patch.isPinned ? 1 : 0);
  const order = patch.sortOrder == null
    ? Number(current.sort_order || 0)
    : Math.max(0, Math.floor(Number(patch.sortOrder) || 0));
  try {
    db.prepare(
      `UPDATE workspace_saved_views
       SET name=?,scope=?,is_pinned=?,sort_order=?,config_json=?,revision=revision+1,updated_at=?
       WHERE id=?`,
    ).run(nextName, nextScope, pinned, order, JSON.stringify(nextConfig), nowSql(), String(id));
  } catch (error) {
    if (isUniqueConstraint(error)) {
      return fail('DUPLICATE_NAME', '同一模块已有同名视图');
    }
    return fail('UPDATE_VIEW_FAILED', '视图更新失败');
  }
  return ok({ view: viewRow(db.prepare('SELECT * FROM workspace_saved_views WHERE id=?').get(String(id))) });
}

export function duplicateSavedView(user, id, name) {
  if (!user?.userid) return fail('FORBIDDEN', '缺少用户身份');
  const source = ensureTables().prepare('SELECT * FROM workspace_saved_views WHERE id=?').get(String(id));
  if (!source) return fail('NOT_FOUND', '视图不存在');
  const visible = source.owner_userid === user.userid || source.scope === 'shared';
  if (!visible) return fail('FORBIDDEN', '无权复制该视图');
  return createSavedView(user, {
    module: source.module,
    name,
    scope: 'private',
    isPinned: false,
    sortOrder: Number(source.sort_order || 0),
    config: parseJson(source.config_json, {}),
  });
}

export function deleteSavedView(user, id, { expectedRevision } = {}) {
  if (!user?.userid) return fail('FORBIDDEN', '缺少用户身份');
  const db = ensureTables();
  const current = db.prepare('SELECT * FROM workspace_saved_views WHERE id=?').get(String(id));
  if (!current) return fail('NOT_FOUND', '视图不存在');
  if (current.owner_userid !== user.userid) return fail('FORBIDDEN', '只能删除自己的视图');
  if (expectedRevision != null && Number(expectedRevision) !== Number(current.revision)) {
    return fail('STALE_REVISION', '视图已更新，请刷新后重试', { currentRevision: current.revision });
  }
  db.prepare('DELETE FROM workspace_saved_views WHERE id=?').run(String(id));
  return ok({ id: String(id), deleted: true });
}

export function reorderSavedViews(user, module, ids = []) {
  if (!user?.userid) return fail('FORBIDDEN', '缺少用户身份');
  if (!schemaFor(module)) return fail('UNKNOWN_MODULE', '不支持的列表模块');
  if (!Array.isArray(ids) || ids.length > 200) return fail('BAD_ORDER', '视图顺序无效');
  const normalizedIds = ids.map(String);
  if (new Set(normalizedIds).size !== normalizedIds.length) {
    return fail('BAD_ORDER', '视图顺序包含重复 ID');
  }
  const db = ensureTables();
  const existing = db.prepare(
    'SELECT id FROM workspace_saved_views WHERE owner_userid=? AND module=?',
  ).all(String(user.userid), String(module)).map((row) => row.id);
  const set = new Set(existing);
  if (normalizedIds.some((id) => !set.has(id))) return fail('FORBIDDEN', '顺序中包含无权修改的视图');
  db.exec('BEGIN IMMEDIATE');
  try {
    normalizedIds.forEach((id, index) => {
      db.prepare(
        'UPDATE workspace_saved_views SET sort_order=?,revision=revision+1,updated_at=? WHERE id=?',
      ).run(index, nowSql(), id);
    });
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    return fail('REORDER_FAILED', error.message || '视图排序失败');
  }
  return ok({ ids: normalizedIds });
}

function actionAllowedForRole(user, action) {
  if (action === 'delete') return isAdmin(user);
  return BATCH_ACTIONS.has(action);
}

export async function preflightBatch(user, {
  module,
  items = [],
  action,
  currentPageIds = null,
  crossPage = false,
  preview = null,
} = {}) {
  if (!user?.userid) return fail('FORBIDDEN', '缺少用户身份');
  if (!schemaFor(module)) return fail('UNKNOWN_MODULE', '不支持的列表模块');
  const normalizedAction = String(action || '');
  if (!BATCH_ACTIONS.has(normalizedAction)) return fail('BAD_ACTION', '不支持的批量动作');
  if (!Array.isArray(items) || items.length === 0 || items.length > 200) {
    return fail('BAD_SELECTION', '批量选择条数无效');
  }
  if (crossPage && !Array.isArray(currentPageIds)) {
    return fail('CROSS_PAGE_SCOPE_REQUIRED', '跨页选择必须提供当前页范围');
  }
  const seenObjectIds = new Set();
  for (const item of items) {
    const objectId = String(item?.objectId || item?.id || '');
    if (!objectId) continue;
    if (seenObjectIds.has(objectId)) {
      return fail('DUPLICATE_SELECTION', '批量选择包含重复对象');
    }
    seenObjectIds.add(objectId);
  }
  const results = [];
  for (const item of items) {
    const objectId = String(item?.objectId || item?.id || '');
    if (!objectId) {
      results.push({ objectId, status: 'DENIED', code: 'MISSING_OBJECT_ID', message: '对象 ID 缺失' });
      continue;
    }
    if (!actionAllowedForRole(user, normalizedAction)) {
      results.push({ objectId, status: 'DENIED', code: 'FORBIDDEN', message: '当前岗位不可执行该批量动作' });
      continue;
    }
    if (typeof preview !== 'function') {
      results.push({ objectId, status: 'PREVIEW_REQUIRED', code: 'PREVIEW_REQUIRED', message: '缺少服务端逐项预检' });
      continue;
    }
    try {
      const checked = await preview({ user, module, action: normalizedAction, item, objectId });
      if (!checked || checked.ok === false || checked.allowed === false) {
        results.push({
          objectId,
          status: 'DENIED',
          code: checked?.code || 'OBJECT_FORBIDDEN',
          message: checked?.message || '无权或当前状态不可执行',
        });
        continue;
      }
      results.push({ objectId, status: 'READY', preview: checked.preview || checked });
    } catch (error) {
      results.push({
        objectId,
        status: 'DENIED',
        code: error?.code || 'PREVIEW_FAILED',
        message: error?.message || '预检失败',
      });
    }
  }
  const preflightToken = uid('batch');
  const timestamp = nowSql();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  ensureTables().prepare(
    `INSERT INTO workspace_batch_preflights
      (token,actor_userid,module,action,items_json,status,result_json,
       expires_at,created_at,updated_at)
     VALUES (?,?,?,?,?,'READY',NULL,?,?,?)`,
  ).run(
    preflightToken,
    String(user.userid),
    String(module),
    normalizedAction,
    JSON.stringify(results),
    expiresAt,
    timestamp,
    timestamp,
  );
  return ok({
    preflightToken,
    actorUserId: String(user.userid),
    action: normalizedAction,
    module,
    crossPage: Boolean(crossPage),
    total: results.length,
    ready: results.filter((item) => item.status === 'READY').length,
    denied: results.filter((item) => item.status !== 'READY').length,
    items: results,
  });
}

export async function executeBatch(user, {
  preflightToken,
  execute,
} = {}) {
  if (!user?.userid) return fail('FORBIDDEN', '缺少用户身份');
  const token = String(preflightToken || '').trim();
  if (!token) return fail('PREFLIGHT_REQUIRED', '缺少服务端批量预检凭证');
  const db = ensureTables();
  const row = db.prepare(
    'SELECT * FROM workspace_batch_preflights WHERE token=?',
  ).get(token);
  if (!row) return fail('PREFLIGHT_REQUIRED', '批量预检凭证不存在或已失效');
  if (String(row.actor_userid) !== String(user.userid)) {
    return fail('PREFLIGHT_ACTOR_MISMATCH', '批量预检不属于当前用户');
  }
  if (Date.parse(row.expires_at) < Date.now()) {
    db.prepare(
      "UPDATE workspace_batch_preflights SET status='EXPIRED',updated_at=? WHERE token=?",
    ).run(nowSql(), token);
    return fail('PREFLIGHT_EXPIRED', '批量预检凭证已过期，请重新预检');
  }
  if (row.status === 'DONE') {
    const prior = parseJson(row.result_json, null);
    return prior
      ? { ...prior, replayed: true, preflightToken: token }
      : fail('PREFLIGHT_RESULT_MISSING', '批量执行结果不可用，请重新预检');
  }
  if (row.status !== 'READY') {
    return fail(
      row.status === 'EXPIRED' ? 'PREFLIGHT_EXPIRED' : 'BATCH_IN_PROGRESS',
      row.status === 'EXPIRED'
        ? '批量预检凭证已过期，请重新预检'
        : '该批量请求正在执行，请先查询结果',
      { preflightToken: token },
    );
  }
  if (typeof execute !== 'function') return fail('EXECUTOR_REQUIRED', '缺少受控单项执行器');
  const claimed = db.prepare(
    `UPDATE workspace_batch_preflights
     SET status='EXECUTING',updated_at=?
     WHERE token=? AND status='READY'`,
  ).run(nowSql(), token);
  if (claimed.changes !== 1) {
    return fail('BATCH_IN_PROGRESS', '该批量请求正在执行，请先查询结果', {
      preflightToken: token,
    });
  }
  const preflight = {
    ok: true,
    module: row.module,
    action: row.action,
    actorUserId: row.actor_userid,
    items: parseJson(row.items_json, []),
  };
  const items = [];
  for (const item of preflight.items || []) {
    if (item.status !== 'READY') {
      items.push({ ...item, status: 'SKIPPED' });
      continue;
    }
    try {
      const result = await execute({
        user,
        module: preflight.module,
        action: preflight.action,
        objectId: item.objectId,
        preview: item.preview,
      });
      const succeeded = result && result.ok !== false;
      items.push({
        objectId: item.objectId,
        status: succeeded ? 'SUCCEEDED' : 'FAILED',
        code: result?.code || null,
        message: result?.message || null,
        result: result || null,
      });
    } catch (error) {
      items.push({
        objectId: item.objectId,
        status: 'FAILED',
        code: error?.code || 'EXECUTION_FAILED',
        message: error?.message || '执行失败',
      });
    }
  }
  const succeeded = items.filter((item) => item.status === 'SUCCEEDED').length;
  const failed = items.filter((item) => item.status === 'FAILED').length;
  const skipped = items.filter((item) => item.status === 'SKIPPED').length;
  const result = ok({
    preflightToken: token,
    action: preflight.action,
    module: preflight.module,
    total: items.length,
    succeeded,
    failed,
    skipped,
    status: failed && (succeeded || skipped)
      ? 'PARTIAL'
      : failed
        ? 'FAILED'
        : succeeded && skipped
          ? 'PARTIAL'
          : succeeded
            ? 'SUCCEEDED'
            : skipped
              ? 'NOOP'
              : 'EMPTY',
    items,
  });
  db.prepare(
    "UPDATE workspace_batch_preflights SET status='DONE',result_json=?,updated_at=? WHERE token=?",
  ).run(JSON.stringify(result), nowSql(), token);
  return result;
}

export function getBatchExecution(user, preflightToken) {
  if (!user?.userid) return fail('FORBIDDEN', '缺少用户身份');
  const token = String(preflightToken || '').trim();
  if (!token) return fail('PREFLIGHT_REQUIRED', '缺少服务端批量预检凭证');
  const db = ensureTables();
  const row = db.prepare(
    'SELECT * FROM workspace_batch_preflights WHERE token=?',
  ).get(token);
  if (!row) return fail('PREFLIGHT_REQUIRED', '批量预检凭证不存在或已失效');
  if (String(row.actor_userid) !== String(user.userid)) {
    return fail('PREFLIGHT_ACTOR_MISMATCH', '批量预检不属于当前用户');
  }
  if (row.status === 'DONE') {
    const result = parseJson(row.result_json, null);
    return result
      ? { ...result, replayed: true, preflightToken: token }
      : fail('PREFLIGHT_RESULT_MISSING', '批量执行结果不可用，请重新预检');
  }
  if (Date.parse(row.expires_at) < Date.now()) {
    db.prepare(
      "UPDATE workspace_batch_preflights SET status='EXPIRED',updated_at=? WHERE token=?",
    ).run(nowSql(), token);
    return fail('PREFLIGHT_EXPIRED', '批量预检凭证已过期，请重新预检');
  }
  return ok({
    preflightToken: token,
    actorUserId: row.actor_userid,
    module: row.module,
    action: row.action,
    status: row.status === 'EXECUTING' ? 'IN_PROGRESS' : 'PREVIEW_READY',
    resultKnown: row.status === 'DONE',
  });
}

export const LIST_WORKSPACE_LIMITS = Object.freeze({
  maxPageSize: MAX_PAGE_SIZE,
  maxFilterConditions: MAX_FILTER_CONDITIONS,
  maxFilterDepth: MAX_FILTER_DEPTH,
});
