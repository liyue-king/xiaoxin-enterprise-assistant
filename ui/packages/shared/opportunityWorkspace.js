export const ENDED_STAGES = Object.freeze(['LOST', 'CLOSED']);
export const ACTIVE_OPPORTUNITY_STAGES = Object.freeze([
  'LEAD',
  'CONTACTED',
  'QUALIFIED',
  'PROPOSAL',
  'NEGOTIATION',
  'SIGNED',
]);

function ownerIdsMatching(staff, keyword) {
  const text = String(keyword || '').trim().toLocaleLowerCase('zh-CN');
  if (!text) return [];
  return [...new Set((Array.isArray(staff) ? staff : [])
    .filter((item) => String(item?.name || '')
      .toLocaleLowerCase('zh-CN')
      .includes(text))
    .map((item) => String(item.userid || ''))
    .filter(Boolean))];
}

function condition(field, operator, value) {
  return { field, operator, value };
}

export function opportunityStageCondition(scope) {
  return String(scope || 'all') === 'ended'
    ? condition('stage', 'in', [...ENDED_STAGES])
    : condition('stage', 'not_in', [...ENDED_STAGES]);
}

export function buildOpportunityBaseFilter({
  scope = 'all',
  user = null,
  staff = [],
  stageFilter = '',
  ownerFilter = '',
  amountFilter = '',
  includeEnded = false,
} = {}) {
  const conditions = includeEnded ? [] : [opportunityStageCondition(scope)];
  if (stageFilter) conditions.push(condition('stage', 'eq', String(stageFilter)));
  if (scope === 'mine') {
    conditions.push(condition('maintenanceOwnerUserid', 'eq', '$currentUser'));
  } else if (scope === 'department') {
    const department = String(user?.dept || '');
    const ids = [...new Set(staff
      .filter((item) => department && String(item?.dept || '') === department)
      .map((item) => String(item.userid || ''))
      .filter(Boolean))];
    conditions.push(condition(
      'maintenanceOwnerUserid',
      ids.length ? 'in' : 'eq',
      ids.length ? ids : '__NO_DEPARTMENT_OWNER__',
    ));
  }
  if (ownerFilter) {
    const ids = ownerIdsMatching(staff, ownerFilter);
    conditions.push(condition(
      'maintenanceOwnerUserid',
      ids.length ? 'in' : 'eq',
      ids.length ? ids : '__NO_OWNER_MATCH__',
    ));
  }
  if (amountFilter === 'lt100k') conditions.push(condition('amountFen', 'lt', 10_000_000));
  if (amountFilter === '100k-500k') {
    conditions.push(condition('amountFen', 'between', [10_000_000, 50_000_000]));
  }
  if (amountFilter === 'gt500k') conditions.push(condition('amountFen', 'gt', 50_000_000));
  return { relation: 'AND', conditions };
}

export function filterOpportunityRows(rows, {
  scope = 'all',
  user = null,
  stageFilter = '',
  ownerFilter = '',
  amountFilter = '',
  includeEnded = false,
} = {}) {
  const ownerText = String(ownerFilter || '').trim().toLocaleLowerCase('zh-CN');
  const userid = String(user?.userid || '');
  return (Array.isArray(rows) ? rows : []).filter((item) => {
    const stage = String(item?.stage || '').toUpperCase();
    const ended = ENDED_STAGES.includes(stage);
    if (scope === 'ended') {
      if (!ended) return false;
    } else if (!includeEnded && ended) return false;
    if (stageFilter && stage !== String(stageFilter).toUpperCase()) return false;
    if (scope === 'mine' && String(
      item?.maintenanceOwnerUserid || item?.ownerUserid || '',
    ) !== userid) return false;
    if (scope === 'collab' && !(
      Array.isArray(item?.collaboratorUserids)
      && item.collaboratorUserids.map(String).includes(userid)
    )) return false;
    if (ownerText && !`${item?.maintenanceOwnerName || ''} ${item?.ownerName || ''}`
      .toLocaleLowerCase('zh-CN')
      .includes(ownerText)) return false;
    const amountFen = item?.amountFen == null ? null : Number(item.amountFen);
    if (amountFilter === 'lt100k' && !(amountFen != null && amountFen < 10_000_000)) return false;
    if (amountFilter === '100k-500k' && !(
      amountFen != null && amountFen >= 10_000_000 && amountFen <= 50_000_000
    )) return false;
    if (amountFilter === 'gt500k' && !(amountFen != null && amountFen > 50_000_000)) return false;
    return true;
  });
}

export function groupOpportunityRowsByStage(rows, stages = ACTIVE_OPPORTUNITY_STAGES) {
  const grouped = Object.fromEntries(stages.map((stage) => [stage, []]));
  for (const item of Array.isArray(rows) ? rows : []) {
    const stage = String(item?.stage || '').toUpperCase();
    if (grouped[stage]) grouped[stage].push(item);
  }
  return grouped;
}

export function summarizeOpportunityStage(rows) {
  const items = Array.isArray(rows) ? rows : [];
  const visibleAmounts = items
    .map((item) => item?.amountFen)
    .filter((value) => value != null && Number.isFinite(Number(value)))
    .map(Number);
  return {
    count: items.length,
    amountHidden: items.some((item) => item?.amountHidden === true),
    amountFen: visibleAmounts.length === items.length
      ? visibleAmounts.reduce((sum, value) => sum + value, 0)
      : null,
  };
}
