import { computed, ref } from 'vue';
import { apiGet, apiPost, requestId } from './api.js';

function unwrap(payload) {
  return payload?.data && typeof payload.data === 'object'
    ? payload.data
    : payload || {};
}

function normalizeOverview(payload) {
  const data = unwrap(payload);
  return {
    rows: Array.isArray(data.rows) ? data.rows : [],
    periods: Array.isArray(data.periods) ? data.periods : ['today', 'week', 'month', 'year'],
    ranges: data.ranges || {},
    scope: data.scope || 'department',
    department: data.department || null,
    dateField: data.dateField || 'createdAt',
    timeZone: data.timeZone || 'Asia/Shanghai',
    amountHidden: data.amountHidden === true,
    sourceStatus: data.sourceStatus || {},
    partial: data.partial === true,
    asOf: data.asOf || null,
  };
}

function normalizeQuickCreate(payload) {
  const data = unwrap(payload);
  return {
    available: Array.isArray(data.available) ? data.available : [],
    items: Array.isArray(data.items) ? data.items : [],
    revision: Number(data.revision || 1),
    configured: data.configured === true,
    replayed: data.replayed === true,
  };
}

function operationErrorKeepsKey(error) {
  const status = Number(error?.status || 0);
  return status === 0 || status === 202 || status >= 500;
}

export function useWorkbenchOverview({
  initialScope = 'department',
  initialDepartment = '',
  initialDateField = 'createdAt',
} = {}) {
  const scope = ref(initialScope);
  const department = ref(initialDepartment);
  const dateField = ref(initialDateField);
  const loading = ref(false);
  const error = ref('');
  const data = ref(normalizeOverview({}));
  const quickLoading = ref(false);
  const quickError = ref('');
  const quickSaving = ref(false);
  const quick = ref(normalizeQuickCreate({}));
  let overviewSequence = 0;
  let quickRequestKey = '';

  const rows = computed(() => data.value.rows || []);
  const periods = computed(() => data.value.periods || ['today', 'week', 'month', 'year']);
  const quickItems = computed(() => quick.value.items || []);
  const quickAvailable = computed(() => quick.value.available || []);
  const partial = computed(() => data.value.partial === true);

  async function loadOverview(overrides = {}) {
    const sequence = ++overviewSequence;
    loading.value = true;
    error.value = '';
    try {
      const search = new URLSearchParams({
        scope: String(overrides.scope || scope.value || 'department'),
        dateField: String(overrides.dateField || dateField.value || 'createdAt'),
      });
      const targetDepartment = overrides.department ?? department.value;
      if (targetDepartment) search.set('department', String(targetDepartment));
      const payload = await apiGet(`/api/workbench/overview?${search.toString()}`);
      if (sequence !== overviewSequence) return null;
      data.value = normalizeOverview(payload);
      scope.value = data.value.scope;
      department.value = data.value.department || '';
      dateField.value = data.value.dateField;
      return data.value;
    } catch (caught) {
      if (sequence !== overviewSequence) return null;
      error.value = caught?.message || '工作总览读取失败';
      return null;
    } finally {
      if (sequence === overviewSequence) loading.value = false;
    }
  }

  function drilldown(rowKey, period) {
    const row = rows.value.find((item) => item.key === rowKey);
    const cell = row?.columns?.[period];
    if (!cell?.drilldown || cell.status !== 'OK') return null;
    return {
      ...cell.drilldown,
      rowKey,
      rowLabel: row.label,
      period,
      count: cell.count,
      amountFen: cell.amountFen,
      amountHidden: cell.amountHidden,
    };
  }

  async function loadQuickCreate() {
    quickLoading.value = true;
    quickError.value = '';
    try {
      const payload = await apiGet('/api/workbench/quick-create');
      quick.value = normalizeQuickCreate(payload);
      return quick.value;
    } catch (caught) {
      quickError.value = caught?.message || '快捷新建配置读取失败';
      return null;
    } finally {
      quickLoading.value = false;
    }
  }

  async function saveQuickCreate(items, { expectedRevision = quick.value.revision } = {}) {
    quickSaving.value = true;
    quickError.value = '';
    if (!quickRequestKey) quickRequestKey = requestId('quick-create-preferences');
    try {
      const payload = await apiPost('/api/workbench/quick-create', {
        items,
        expectedRevision,
        requestId: quickRequestKey,
      });
      quickRequestKey = '';
      quick.value = normalizeQuickCreate(payload);
      return quick.value;
    } catch (caught) {
      if (!operationErrorKeepsKey(caught)) quickRequestKey = '';
      quickError.value = caught?.message || '快捷新建配置保存失败';
      throw caught;
    } finally {
      quickSaving.value = false;
    }
  }

  function setScope(nextScope) {
    scope.value = String(nextScope || 'department');
    return loadOverview();
  }

  function setDepartment(nextDepartment) {
    department.value = String(nextDepartment || '');
    return loadOverview();
  }

  function setDateField(nextDateField) {
    dateField.value = String(nextDateField || 'createdAt');
    return loadOverview();
  }

  return {
    scope,
    department,
    dateField,
    loading,
    error,
    data,
    rows,
    periods,
    partial,
    quick,
    quickItems,
    quickAvailable,
    quickLoading,
    quickError,
    quickSaving,
    loadOverview,
    loadQuickCreate,
    saveQuickCreate,
    setScope,
    setDepartment,
    setDateField,
    drilldown,
  };
}

export const WORKBENCH_OVERVIEW_MODULE = Object.freeze({
  periods: ['today', 'week', 'month', 'year'],
  endpoint: '/api/workbench/overview',
  quickCreateEndpoint: '/api/workbench/quick-create',
});
