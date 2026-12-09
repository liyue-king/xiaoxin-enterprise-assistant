/**
 * 工作总览 H01/H02。
 *
 * H01 只对已经按对象权限过滤的数据做聚合。商机通过带 user 的分页读取，
 * 不把前 500 条样本当作全量。金额没有 opportunity.amount 读权限时，
 * 数量仍返回，金额返回 null 且 amountHidden=true。
 *
 * 数据源失败时对应行返回 UNKNOWN，不能伪装成 0。
 */
import { createHash } from 'node:crypto';
import { canDoAction, canReadField, identityEntry } from '../authz.js';
import { listOpportunitiesPageRaw } from '../repo.js';
import { ensureCollab, nowSql } from './schema.js';
import { listLeads } from './leadIntake.js';

const TIME_ZONE = 'Asia/Shanghai';
const DAY_MS = 24 * 60 * 60 * 1000;
const PERIODS = Object.freeze(['today', 'week', 'month', 'year']);
const SCOPES = Object.freeze(['mine', 'department', 'all']);
const OPPORTUNITY_DATE_FIELDS = Object.freeze(['createdAt', 'updatedAt']);
const QUICK_CREATE_LIMIT = 5;
const MAX_LEAD_PAGES = 100;
const MAX_OPPORTUNITY_PAGES = 100;
const OPPORTUNITY_PAGE_SIZE = 200;
const TENANT_DEFAULT = 'demo';

const QUICK_CREATE_CATALOG = Object.freeze([
  {
    key: 'customer',
    label: '客户',
    description: '新建客户档案',
    permission: 'crm.write',
    action: 'customer.create',
  },
  {
    key: 'contact',
    label: '联系人',
    description: '为客户新增联系人',
    permission: 'crm.write',
    action: 'contact.create',
  },
  {
    key: 'lead',
    label: '线索',
    description: '登记新的销售线索',
    permission: 'crm.write',
    action: 'lead.create',
  },
  {
    key: 'followup',
    label: '跟进',
    description: '记录客户或商机跟进',
    permission: 'crm.write',
    action: 'followup.create',
  },
  {
    key: 'contract',
    label: '合同',
    description: '创建合同草稿',
    permission: 'finance.record',
    action: 'contract.create',
  },
  {
    key: 'opportunity',
    label: '商机',
    description: '登记新的销售商机',
    permission: 'opportunity.manage',
    action: 'opportunity.create',
  },
]);

const DEFAULT_QUICK_CREATE_KEYS = Object.freeze([
  'customer',
  'contact',
  'lead',
  'followup',
  'contract',
]);

function ok(extra = {}) {
  return { ok: true, ...extra };
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function isGlobalUser(user) {
  return Number(user?.level || 0) >= 100
    || ['admin', 'partner'].includes(String(user?.roleCode || user?.role || ''));
}

function userDepartment(user) {
  return String(
    user?.dept
      || user?.department
      || identityEntry(user?.userid)?.dept
      || '',
  ).trim();
}

function tenantOf(user) {
  return String(user?.tenantId || user?.tenant || TENANT_DEFAULT);
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function localDateParts(now) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    weekday: values.weekday,
  };
}

function dateText(year, month, day) {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function shanghaiStart(text) {
  return new Date(`${text}T00:00:00+08:00`);
}

function range(from, toExclusive) {
  const fromParts = localDateParts(from);
  const toParts = localDateParts(toExclusive);
  return Object.freeze({
    from: from.toISOString(),
    to: toExclusive.toISOString(),
    fromLocal: `${dateText(fromParts.year, fromParts.month, fromParts.day)} 00:00`,
    toExclusiveLocal: `${dateText(toParts.year, toParts.month, toParts.day)} 00:00`,
  });
}

export function shanghaiPeriodRanges(nowValue = new Date()) {
  const now = nowValue instanceof Date ? nowValue : new Date(nowValue);
  if (!Number.isFinite(now.getTime())) throw new Error('invalid overview date');
  const { year, month, day } = localDateParts(now);
  const todayStart = shanghaiStart(dateText(year, month, day));
  const tomorrowStart = new Date(todayStart.getTime() + DAY_MS);

  const weekdayNo = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const mondayOffset = (weekdayNo + 6) % 7;
  const weekDate = new Date(Date.UTC(year, month - 1, day - mondayOffset));
  const weekStart = shanghaiStart(dateText(
    weekDate.getUTCFullYear(),
    weekDate.getUTCMonth() + 1,
    weekDate.getUTCDate(),
  ));
  const weekEnd = new Date(weekStart.getTime() + 7 * DAY_MS);

  const monthStart = shanghaiStart(dateText(year, month, 1));
  const monthEnd = month === 12
    ? shanghaiStart(dateText(year + 1, 1, 1))
    : shanghaiStart(dateText(year, month + 1, 1));
  const yearStart = shanghaiStart(dateText(year, 1, 1));
  const yearEnd = shanghaiStart(dateText(year + 1, 1, 1));

  return Object.freeze({
    today: range(todayStart, tomorrowStart),
    week: range(weekStart, weekEnd),
    month: range(monthStart, monthEnd),
    year: range(yearStart, yearEnd),
  });
}

function timestamp(value) {
  if (value == null || value === '') return null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function within(value, bounds) {
  const at = timestamp(value);
  return at != null
    && at >= Date.parse(bounds.from)
    && at < Date.parse(bounds.to);
}

function amountFenOfOpportunity(item) {
  const micros = item?.amount?.amountMicros;
  if (micros == null) return null;
  const amount = Math.round(Number(micros) / 10_000);
  return Number.isFinite(amount) ? amount : null;
}

function opportunityOwnerUserid(profile) {
  return profile?.maintenance_owner_userid
    || profile?.decision_owner_userid
    || profile?.next_action_owner_userid
    || null;
}

function leadOwnerUserid(row) {
  return row?.ownerUserid || row?.owner_userid || null;
}

function leadDepartment(row) {
  return String(row?.ownerDepartment || row?.owner_department || '').trim();
}

function leadAmountFen(row) {
  const value = row?.estimatedAmountFen ?? row?.estimated_amount_fen;
  return value == null ? null : Number(value);
}

function matchesScope({ scope, department, user, ownerUserid, ownerDepartment, profile }) {
  if (scope === 'mine') {
    return String(ownerUserid || '') === String(user.userid);
  }
  if (scope === 'department') {
    return Boolean(department) && String(ownerDepartment || '') === department;
  }
  if (department) return String(ownerDepartment || '') === department;
  return true;
}

async function loadAllLeads(user) {
  const items = [];
  for (let page = 1; page <= MAX_LEAD_PAGES; page += 1) {
    const result = listLeads(user, { scope: 'all', page, pageSize: 200 });
    if (!result.ok) return result;
    items.push(...(result.items || []));
    if (!result.hasMore) return ok({ items });
  }
  return fail('LEADS_PAGINATION_LIMIT', '线索超过单次安全聚合上限，请缩小统计范围');
}

async function loadAllVisibleOpportunities(user) {
  const items = [];
  const seenCursors = new Set();
  let cursor = null;
  for (let page = 0; page < MAX_OPPORTUNITY_PAGES; page += 1) {
    const result = await listOpportunitiesPageRaw({
      limit: OPPORTUNITY_PAGE_SIZE,
      cursor,
      user,
    });
    items.push(...(result.items || []));
    if (result.pageInfo?.hasNextPage !== true) return ok({ items });
    const nextCursor = result.pageInfo?.endCursor || null;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      return fail('UPSTREAM_PAGINATION_INVALID', '商机分页游标异常');
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return fail('OPPORTUNITIES_PAGINATION_LIMIT', '商机超过单次安全聚合上限');
}

function unknownRow(key, label) {
  return {
    key,
    label,
    columns: Object.fromEntries(PERIODS.map((period) => [period, {
      count: null,
      amountFen: null,
      amountHidden: false,
      status: 'UNKNOWN',
      drilldown: null,
    }])),
  };
}

function loadedColumns(key, label, items, {
  ranges,
  amountVisible,
  dateSelector,
  amountSelector,
  scope,
  department,
  user,
  module,
  stageMode = null,
  dedupe = (item) => item?.id,
  drilldownDateField = module === 'leads' ? 'createdAt' : 'createdAt',
}) {
  const columns = {};
  for (const period of PERIODS) {
    const bounds = ranges[period];
    let count = 0;
    let amountFen = 0;
    const seen = new Set();
    for (const item of items) {
      if (!within(dateSelector(item), bounds)) continue;
      const identity = String(dedupe(item) || '');
      if (identity && seen.has(identity)) continue;
      if (identity) seen.add(identity);
      count += 1;
      const amount = amountSelector(item);
      if (amountVisible && Number.isFinite(amount)) amountFen += amount;
    }
    const drilldown = {
      module,
      scope,
      department: department || null,
      dateField: drilldownDateField,
      from: bounds.from,
      toExclusive: bounds.to,
      stageMode,
      metric: key,
      period,
    };
    const query = new URLSearchParams({
      scope,
      dateField: drilldownDateField,
      from: bounds.from,
      to: bounds.to,
      metric: key,
    });
    if (department) query.set('department', department);
    if (stageMode) query.set('stage', stageMode);
    columns[period] = {
      count,
      amountFen: amountVisible ? amountFen : null,
      amountHidden: !amountVisible,
      status: 'OK',
      drilldown: {
        ...drilldown,
        route: `#/${module === 'leads' ? 'leads' : 'opportunities'}?${query.toString()}`,
      },
    };
  }
  return { key, label, columns };
}

function signedWins(items, visibleIds, db) {
  const rows = db.prepare(
    "SELECT opportunity_id,changed_at FROM crm_stage_history WHERE to_stage='SIGNED' ORDER BY changed_at",
  ).all();
  const byOpportunity = new Map();
  for (const item of items) byOpportunity.set(String(item.id), item);
  return rows
    .filter((row) => visibleIds.has(String(row.opportunity_id))
      && byOpportunity.has(String(row.opportunity_id)))
    .map((row) => ({
      opportunityId: String(row.opportunity_id),
      changedAt: row.changed_at,
      item: byOpportunity.get(String(row.opportunity_id)),
    }));
}

function loadOpportunityProfileMap(db) {
  const map = new Map();
  try {
    const rows = db.prepare('SELECT * FROM opportunity_profiles').all();
    for (const row of rows) {
      for (const key of [row.twenty_id, row.local_id, row.number]) {
        if (key != null && key !== '') map.set(String(key), row);
      }
    }
  } catch {
    // A new database may not have this table yet.
  }
  return map;
}

function preferenceTable() {
  const db = ensureCollab();
  db.exec(`
    CREATE TABLE IF NOT EXISTS workbench_quick_create_preferences (
      userid TEXT PRIMARY KEY,
      items_json TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      last_request_id TEXT,
      last_payload_hash TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  return db;
}

function availableQuickCreateItems(user) {
  return QUICK_CREATE_CATALOG
    .filter((item) => canDoAction(user, item.permission))
    .map((item) => ({ ...item }));
}

function normalizeQuickCreateKeys(user, input) {
  if (!Array.isArray(input)) return fail('BAD_ITEMS', '快捷新建配置必须是数组');
  const available = availableQuickCreateItems(user);
  const allowed = new Map(available.map((item) => [item.key, item]));
  const keys = [];
  for (const raw of input) {
    const key = String(raw || '').trim();
    if (!allowed.has(key)) return fail('ITEM_FORBIDDEN_OR_UNKNOWN', `未开放或不存在的快捷项：${key}`);
    if (!keys.includes(key)) keys.push(key);
  }
  if (keys.length < 1 || keys.length > QUICK_CREATE_LIMIT) {
    return fail('BAD_ITEM_COUNT', `快捷新建需要选择 1-${QUICK_CREATE_LIMIT} 项`);
  }
  return ok({ keys, items: keys.map((key) => allowed.get(key)) });
}

function preferencePayloadHash(keys) {
  return createHash('sha256').update(JSON.stringify(keys)).digest('hex');
}

function preferenceRow(user) {
  return preferenceTable().prepare(
    'SELECT * FROM workbench_quick_create_preferences WHERE userid=?',
  ).get(String(user.userid)) || null;
}

function quickCreateResult(user, row, { replayed = false } = {}) {
  const available = availableQuickCreateItems(user);
  const byKey = new Map(available.map((item) => [item.key, item]));
  let selected = [];
  if (row?.items_json) {
    try {
      const saved = JSON.parse(row.items_json);
      if (Array.isArray(saved)) {
        selected = saved.map(String).filter((key) => byKey.has(key)).slice(0, QUICK_CREATE_LIMIT);
      }
    } catch {
      selected = [];
    }
  }
  if (!selected.length) {
    selected = DEFAULT_QUICK_CREATE_KEYS.filter((key) => byKey.has(key));
  }
  return ok({
    available,
    items: selected.map((key) => byKey.get(key)),
    revision: Number(row?.revision || 1),
    configured: Boolean(row),
    replayed,
  });
}

export function getQuickCreatePreferences(user) {
  if (!user?.userid) return fail('FORBIDDEN', '缺少已认证的用户身份');
  return quickCreateResult(user, preferenceRow(user));
}

export function saveQuickCreatePreferences(user, {
  items,
  expectedRevision = null,
  requestId,
} = {}) {
  if (!user?.userid) return fail('FORBIDDEN', '缺少已认证的用户身份');
  const requestKey = String(requestId || '').trim();
  if (!requestKey) return fail('REQUEST_ID_REQUIRED', '写操作必须提供 requestId');
  if (requestKey.length > 160) return fail('INVALID_REQUEST_ID', 'requestId 不能超过160个字符');
  const normalized = normalizeQuickCreateKeys(user, items);
  if (!normalized.ok) return normalized;
  const db = preferenceTable();
  const current = preferenceRow(user);
  const payloadHash = preferencePayloadHash(normalized.keys);
  if (current?.last_request_id === requestKey) {
    if (String(current.last_payload_hash || '') !== payloadHash) {
      return fail('REQUEST_ID_CONFLICT', '同一 requestId 已用于其他快捷项配置');
    }
    return quickCreateResult(user, current, { replayed: true });
  }
  if (expectedRevision != null
    && Number(expectedRevision) !== Number(current?.revision || 1)) {
    return fail('STALE_REVISION', '快捷项配置已更新，请刷新后重试', {
      currentRevision: Number(current?.revision || 1),
    });
  }
  const timestamp = nowSql();
  const nextRevision = current ? Number(current.revision) + 1 : 1;
  if (current) {
    db.prepare(
      `UPDATE workbench_quick_create_preferences
       SET items_json=?,revision=?,last_request_id=?,last_payload_hash=?,updated_at=?
       WHERE userid=? AND revision=?`,
    ).run(
      JSON.stringify(normalized.keys),
      nextRevision,
      requestKey,
      payloadHash,
      timestamp,
      String(user.userid),
      Number(current.revision),
    );
  } else {
    db.prepare(
      `INSERT INTO workbench_quick_create_preferences
        (userid,items_json,revision,last_request_id,last_payload_hash,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?)`,
    ).run(
      String(user.userid),
      JSON.stringify(normalized.keys),
      nextRevision,
      requestKey,
      payloadHash,
      timestamp,
      timestamp,
    );
  }
  return quickCreateResult(user, preferenceRow(user));
}

/**
 * H01 返回三项业务指标 × 四个周期。允许 options 注入固定 now 供测试使用。
 */
export async function getWorkbenchOverview(user, {
  scope = 'department',
  department = null,
  dateField = 'createdAt',
  now = new Date(),
} = {}) {
  if (!user?.userid) return fail('FORBIDDEN', '缺少已认证的用户身份');
  const normalizedScope = String(scope || '').trim().toLowerCase();
  if (!SCOPES.includes(normalizedScope)) {
    return fail('INVALID_SCOPE', '数据范围仅支持 mine、department 或 all');
  }
  if (!OPPORTUNITY_DATE_FIELDS.includes(String(dateField))) {
    return fail('INVALID_DATE_FIELD', '统计时间字段仅支持 createdAt 或 updatedAt');
  }
  const ownDepartment = userDepartment(user);
  const requestedDepartment = String(department || '').trim();
  if (!isGlobalUser(user) && requestedDepartment && requestedDepartment !== ownDepartment) {
    return fail('FORBIDDEN_DEPARTMENT', '不能查看其他部门的数据概览');
  }
  const effectiveDepartment = normalizedScope === 'department'
    ? (requestedDepartment || ownDepartment)
    : requestedDepartment;
  if (normalizedScope === 'department' && !effectiveDepartment) {
    return fail('DEPARTMENT_REQUIRED', '当前用户没有部门，无法按部门查看');
  }

  let ranges;
  try {
    ranges = shanghaiPeriodRanges(now);
  } catch {
    return fail('INVALID_OVERVIEW_DATE', '数据概览日期无效');
  }

  const amountVisible = canReadField(user, 'opportunity.amount');
  const sourceStatus = {};
  let partial = false;

  let leadItems = [];
  const leadsResult = await loadAllLeads(user).catch((error) => fail(
    'LEADS_UNAVAILABLE',
    error?.message || '线索读取失败',
  ));
  if (!leadsResult.ok) {
    sourceStatus.leads = leadsResult.code || 'UNKNOWN';
    partial = true;
  } else {
    leadItems = leadsResult.items.filter((row) => matchesScope({
      scope: normalizedScope,
      department: effectiveDepartment,
      user,
      ownerUserid: leadOwnerUserid(row),
      ownerDepartment: leadDepartment(row),
    }));
    sourceStatus.leads = 'OK';
  }

  let opportunityItems = [];
  let profiles = new Map();
  const opportunitiesResult = await loadAllVisibleOpportunities(user).catch((error) => fail(
    'OPPORTUNITIES_UNAVAILABLE',
    error?.message || '商机读取失败',
  ));
  if (!opportunitiesResult.ok) {
    sourceStatus.opportunities = opportunitiesResult.code || 'UNKNOWN';
    partial = true;
  } else {
    const profileMap = loadOpportunityProfileMap(ensureCollab());
    profiles = new Map(opportunitiesResult.items.map((item) => [
      String(item.id),
      profileMap.get(String(item.id)) || null,
    ]));
    opportunityItems = opportunitiesResult.items.filter((item) => {
      const profile = profiles.get(String(item.id));
      const owner = opportunityOwnerUserid(profile);
      const ownerDepartment = String(
        identityEntry(owner)?.dept
          || (String(owner || '') === String(user.userid) ? userDepartment(user) : '')
          || '',
      ).trim();
      return matchesScope({
        scope: normalizedScope,
        department: effectiveDepartment,
        user,
        ownerUserid: owner,
        ownerDepartment,
        profile,
      });
    });
    sourceStatus.opportunities = 'OK';
  }

  const db = ensureCollab();
  const visibleIds = new Set(opportunityItems.map((item) => String(item.id)));
  const wins = sourceStatus.opportunities === 'OK'
    ? signedWins(opportunityItems, visibleIds, db)
    : [];

  const dateSelector = (item) => (
    String(dateField) === 'updatedAt' ? item.updatedAt : item.createdAt
  );
  const rows = [
    sourceStatus.leads === 'OK'
      ? loadedColumns('leads', '新增线索', leadItems, {
        ranges,
        amountVisible,
        dateSelector: (row) => row.createdAt,
        amountSelector: leadAmountFen,
        scope: normalizedScope,
        department: effectiveDepartment,
        user,
        module: 'leads',
      })
      : unknownRow('leads', '新增线索'),
    sourceStatus.opportunities === 'OK'
      ? loadedColumns('opportunities', '商机数量 / 金额', opportunityItems, {
        ranges,
        amountVisible,
        dateSelector,
        amountSelector: amountFenOfOpportunity,
        scope: normalizedScope,
        department: effectiveDepartment,
        user,
        module: 'opportunities',
        drilldownDateField: dateField,
      })
      : unknownRow('opportunities', '商机数量 / 金额'),
    sourceStatus.opportunities === 'OK'
      ? loadedColumns('wins', '赢单数量 / 金额', wins, {
        ranges,
        amountVisible,
        dateSelector: (row) => row.changedAt,
        amountSelector: (row) => amountFenOfOpportunity(row.item),
        scope: normalizedScope,
        department: effectiveDepartment,
        user,
        module: 'opportunities',
        stageMode: 'SIGNED',
        dedupe: (row) => row.opportunityId,
        drilldownDateField: 'signedAt',
      })
      : unknownRow('wins', '赢单数量 / 金额'),
  ];

  return ok({
    rows,
    periods: PERIODS.slice(),
    ranges,
    scope: normalizedScope,
    department: effectiveDepartment || null,
    dateField,
    timeZone: TIME_ZONE,
    amountHidden: !amountVisible,
    sourceStatus,
    partial,
    asOf: nowSql(),
  });
}

export const WORKBENCH_OVERVIEW_SCHEMA = Object.freeze({
  periods: PERIODS,
  scopes: SCOPES,
  quickCreateLimit: QUICK_CREATE_LIMIT,
  quickCreateKeys: QUICK_CREATE_CATALOG.map((item) => item.key),
});

/** 仅测试使用。 */
export function __resetWorkbenchOverviewForTest() {
  try {
    ensureCollab().exec('DELETE FROM workbench_quick_create_preferences;');
  } catch {
    // Table may not exist yet.
  }
}
