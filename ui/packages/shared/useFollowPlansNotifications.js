import { computed, reactive, ref } from 'vue';
import { apiGet, apiPost, requestId } from './api.js';

const EMPTY_PLAN_COUNTS = Object.freeze({
  all: 0,
  overdue: 0,
  today: 0,
  upcoming: 0,
  completed: 0,
  cancelled: 0,
});

function queryString(params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value == null || value === '' || value === false) continue;
    search.set(key, String(value));
  }
  const suffix = search.toString();
  return suffix ? `?${suffix}` : '';
}

function normalizePlanResponse(result) {
  const groups = result?.groups || {};
  const counts = { ...EMPTY_PLAN_COUNTS, ...(result?.counts || {}) };
  return {
    items: Array.isArray(result?.items) ? result.items : [],
    groups: {
      overdue: Array.isArray(groups.overdue) ? groups.overdue : [],
      today: Array.isArray(groups.today) ? groups.today : [],
      upcoming: Array.isArray(groups.upcoming) ? groups.upcoming : [],
      completed: Array.isArray(groups.completed) ? groups.completed : [],
      cancelled: Array.isArray(groups.cancelled) ? groups.cancelled : [],
    },
    counts,
    page: result?.page || { limit: 100, offset: 0, total: 0 },
    asOf: result?.asOf || null,
    timezone: result?.timezone || 'Asia/Shanghai',
  };
}

function normalizeNotificationResponse(result) {
  return {
    items: Array.isArray(result?.items) ? result.items : [],
    page: result?.page || { total: 0, limit: 50, offset: 0 },
    summary: result?.summary || { total: 0, unread: 0, byType: [] },
  };
}

export function useFollowPlansNotifications() {
  const plans = reactive({
    items: [],
    groups: {
      overdue: [],
      today: [],
      upcoming: [],
      completed: [],
      cancelled: [],
    },
    counts: { ...EMPTY_PLAN_COUNTS },
    page: { limit: 100, offset: 0, total: 0 },
    asOf: null,
    timezone: 'Asia/Shanghai',
  });
  const planLoading = ref(false);
  const planError = ref('');
  const planActionKey = ref('');
  const planActionBusy = ref(false);
  const selectedPlan = ref(null);
  const planHistory = ref([]);
  const planFilters = reactive({
    group: 'all',
    status: '',
    entityType: '',
    entityId: '',
    from: '',
    to: '',
  });

  const notifications = reactive({
    items: [],
    page: { total: 0, limit: 50, offset: 0 },
    summary: { total: 0, unread: 0, byType: [] },
  });
  const notificationLoading = ref(false);
  const notificationError = ref('');
  const notificationFilters = reactive({
    type: '',
    unreadOnly: false,
  });

  const collaboration = reactive({
    groups: {
      toApprove: [],
      mentioned: [],
      mine: [],
      cc: [],
    },
    counts: {
      toApprove: 0,
      mentioned: 0,
      mine: 0,
      cc: 0,
    },
    sourceStatus: {},
  });
  const collaborationLoading = ref(false);
  const collaborationError = ref('');

  const unreadCount = computed(() => Number(notifications.summary?.unread || 0));
  const activePlans = computed(() => [
    ...plans.groups.overdue,
    ...plans.groups.today,
    ...plans.groups.upcoming,
  ]);
  const mutationKeys = new Map();

  function stableKey(kind, id, explicit = '') {
    if (explicit) return explicit;
    const mapKey = `${kind}:${id || 'new'}`;
    if (!mutationKeys.has(mapKey)) mutationKeys.set(mapKey, requestId(kind));
    return mutationKeys.get(mapKey);
  }

  function clearMutationKey(kind, id) {
    mutationKeys.delete(`${kind}:${id || 'new'}`);
  }

  function retainOperationKey(error) {
    const status = Number(error?.status || 0);
    return status === 0 || status === 202 || status >= 500;
  }

  async function loadFollowPlans(overrides = {}) {
    if (planLoading.value) return plans;
    planLoading.value = true;
    planError.value = '';
    try {
      const params = {
        ...planFilters,
        ...overrides,
      };
      if (!params.group || params.group === 'all') delete params.group;
      const result = await apiGet(`/api/follow-plans${queryString(params)}`);
      Object.assign(plans, normalizePlanResponse(result));
      return plans;
    } catch (error) {
      planError.value = error?.message || '跟进计划读取失败';
      return null;
    } finally {
      planLoading.value = false;
    }
  }

  async function createFollowPlan(input = {}) {
    planActionBusy.value = true;
    planError.value = '';
    planActionKey.value = stableKey('follow-plan-create', 'new', input.requestId);
    try {
      const result = await apiPost('/api/follow-plans', {
        ...input,
        requestId: planActionKey.value,
      });
      clearMutationKey('follow-plan-create', 'new');
      planActionKey.value = '';
      await loadFollowPlans();
      return result;
    } catch (error) {
      if (!retainOperationKey(error)) clearMutationKey('follow-plan-create', 'new');
      planError.value = error?.message || '跟进计划创建失败';
      throw error;
    } finally {
      planActionBusy.value = false;
    }
  }

  async function loadFollowPlan(planOrId) {
    const id = typeof planOrId === 'string' ? planOrId : planOrId?.id;
    if (!id) throw new Error('缺少跟进计划标识');
    planLoading.value = true;
    planError.value = '';
    try {
      const [detail, history] = await Promise.all([
        apiGet(`/api/follow-plans/${encodeURIComponent(id)}`),
        apiGet(`/api/follow-plans/${encodeURIComponent(id)}/history`),
      ]);
      selectedPlan.value = detail?.plan || null;
      planHistory.value = Array.isArray(history?.items) ? history.items : [];
      return selectedPlan.value;
    } catch (error) {
      planError.value = error?.message || '跟进计划详情读取失败';
      throw error;
    } finally {
      planLoading.value = false;
    }
  }

  function closeFollowPlan() {
    selectedPlan.value = null;
    planHistory.value = [];
  }

  async function mutatePlan(planOrId, action, payload = {}) {
    const id = typeof planOrId === 'string' ? planOrId : planOrId?.id;
    if (!id) throw new Error('缺少跟进计划标识');
    planActionBusy.value = true;
    planError.value = '';
    const key = stableKey(`follow-plan-${action}`, id, payload.requestId);
    planActionKey.value = key;
    try {
      const result = await apiPost(
        `/api/follow-plans/${encodeURIComponent(id)}/${action}`,
        { ...payload, requestId: key },
      );
      clearMutationKey(`follow-plan-${action}`, id);
      planActionKey.value = '';
      await loadFollowPlans();
      if (selectedPlan.value?.id === id) await loadFollowPlan(id);
      return result;
    } catch (error) {
      if (!retainOperationKey(error)) clearMutationKey(`follow-plan-${action}`, id);
      planError.value = error?.message || '跟进计划办理失败';
      throw error;
    } finally {
      planActionBusy.value = false;
    }
  }

  function completeFollowPlan(planOrId, result) {
    return mutatePlan(planOrId, 'complete', { result });
  }

  function rescheduleFollowPlan(planOrId, remindAt, timezone = 'Asia/Shanghai') {
    return mutatePlan(planOrId, 'reschedule', { remindAt, timezone });
  }

  function cancelFollowPlan(planOrId, reason = '') {
    return mutatePlan(planOrId, 'cancel', { reason });
  }

  async function loadNotifications(overrides = {}) {
    if (notificationLoading.value) return notifications;
    notificationLoading.value = true;
    notificationError.value = '';
    try {
      const params = {
        ...notificationFilters,
        ...overrides,
      };
      const result = await apiGet(`/api/notifications${queryString(params)}`);
      Object.assign(notifications, normalizeNotificationResponse(result));
      return notifications;
    } catch (error) {
      notificationError.value = error?.message || '通知读取失败';
      return null;
    } finally {
      notificationLoading.value = false;
    }
  }

  async function markNotificationRead(notificationOrId) {
    const id = typeof notificationOrId === 'string'
      ? notificationOrId
      : notificationOrId?.id;
    if (!id) throw new Error('缺少通知标识');
    const result = await apiPost(
      `/api/notifications/${encodeURIComponent(id)}/read`,
      {},
    );
    await loadNotifications();
    return result;
  }

  async function markAllNotificationsRead(type = notificationFilters.type) {
    const result = await apiPost('/api/notifications/read-all', {
      ...(type ? { type } : {}),
    });
    await loadNotifications();
    return result;
  }

  async function loadNotificationSummary() {
    try {
      const result = await apiGet('/api/notifications/summary');
      notifications.summary = result || notifications.summary;
      return result;
    } catch (error) {
      notificationError.value = error?.message || '通知汇总读取失败';
      return null;
    }
  }

  async function loadCollaborationInbox() {
    collaborationLoading.value = true;
    collaborationError.value = '';
    try {
      const result = await apiGet('/api/collaboration/inbox');
      collaboration.groups = {
        toApprove: Array.isArray(result?.groups?.toApprove) ? result.groups.toApprove : [],
        mentioned: Array.isArray(result?.groups?.mentioned) ? result.groups.mentioned : [],
        mine: Array.isArray(result?.groups?.mine) ? result.groups.mine : [],
        cc: Array.isArray(result?.groups?.cc) ? result.groups.cc : [],
      };
      collaboration.counts = {
        ...collaboration.counts,
        ...(result?.counts || {}),
      };
      collaboration.sourceStatus = result?.sourceStatus || {};
      return result;
    } catch (error) {
      collaborationError.value = error?.message || '协作收件箱读取失败';
      return null;
    } finally {
      collaborationLoading.value = false;
    }
  }

  return {
    plans,
    planLoading,
    planError,
    planActionBusy,
    planActionKey,
    planFilters,
    selectedPlan,
    planHistory,
    activePlans,
    notifications,
    notificationLoading,
    notificationError,
    notificationFilters,
    unreadCount,
    collaboration,
    collaborationLoading,
    collaborationError,
    loadFollowPlans,
    createFollowPlan,
    loadFollowPlan,
    closeFollowPlan,
    completeFollowPlan,
    rescheduleFollowPlan,
    cancelFollowPlan,
    loadNotifications,
    markNotificationRead,
    markAllNotificationsRead,
    loadNotificationSummary,
    loadCollaborationInbox,
  };
}
