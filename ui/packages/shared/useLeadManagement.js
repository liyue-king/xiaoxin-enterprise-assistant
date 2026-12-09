import { reactive, ref } from 'vue';
import {
  api,
  apiGet,
  apiPost,
  requestId,
} from './api.js';

function queryString(params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value == null || value === '') continue;
    search.set(key, String(value));
  }
  const suffix = search.toString();
  return suffix ? `?${suffix}` : '';
}

function normalizeList(result) {
  return {
    items: Array.isArray(result?.items) ? result.items : [],
    page: Math.max(1, Number(result?.page) || 1),
    pageSize: Math.max(1, Number(result?.pageSize) || 20),
    total: Math.max(0, Number(result?.total) || 0),
    pageCount: Math.max(1, Number(result?.pageCount) || 1),
    hasMore: result?.hasMore === true,
  };
}

function normalizePlanList(result) {
  const items = Array.isArray(result?.items) ? result.items : [];
  return {
    items,
    groups: {
      overdue: Array.isArray(result?.groups?.overdue) ? result.groups.overdue : [],
      today: Array.isArray(result?.groups?.today) ? result.groups.today : [],
      upcoming: Array.isArray(result?.groups?.upcoming) ? result.groups.upcoming : [],
      completed: Array.isArray(result?.groups?.completed) ? result.groups.completed : [],
      cancelled: Array.isArray(result?.groups?.cancelled) ? result.groups.cancelled : [],
    },
    counts: result?.counts || {
      overdue: 0,
      today: 0,
      upcoming: 0,
      completed: 0,
      cancelled: 0,
    },
  };
}

function retainKeyAfter(error) {
  const status = Number(error?.status || 0);
  const details = error?.details || {};
  const code = String(error?.code || details.code || '');
  return status === 0
    || status === 202
    || status >= 500
    || ['CONVERSION_IN_PROGRESS', 'CONVERSION_RECOVERY_REQUIRED', 'REMOTE_UNKNOWN'].includes(code)
    || details.retryable === true
    || ['PARTIAL', 'UNKNOWN', 'EXECUTING'].includes(String(details.status || '').toUpperCase());
}

export function useLeadManagement() {
  const leads = reactive({
    items: [],
    page: 1,
    pageSize: 20,
    total: 0,
    pageCount: 1,
    hasMore: false,
  });
  const loading = ref(false);
  const error = ref('');
  const selectedLead = ref(null);
  const detailLoading = ref(false);
  const detailError = ref('');
  const plans = reactive({
    items: [],
    groups: {
      overdue: [],
      today: [],
      upcoming: [],
      completed: [],
      cancelled: [],
    },
    counts: {
      overdue: 0,
      today: 0,
      upcoming: 0,
      completed: 0,
      cancelled: 0,
    },
  });
  const plansLoading = ref(false);
  const plansError = ref('');
  const mutationKeys = new Map();
  let listSequence = 0;
  let detailSequence = 0;
  let planSequence = 0;

  function stableKey(kind, objectId = 'new', explicit = '') {
    if (explicit) return explicit;
    const mapKey = `${kind}:${objectId || 'new'}`;
    if (!mutationKeys.has(mapKey)) mutationKeys.set(mapKey, requestId(kind));
    return mutationKeys.get(mapKey);
  }

  function clearKey(kind, objectId = 'new') {
    mutationKeys.delete(`${kind}:${objectId || 'new'}`);
  }

  async function loadLeads({
    scope = 'all',
    status = '',
    q = '',
    ownerUserId = '',
    page = 1,
    pageSize = 20,
  } = {}) {
    const sequence = ++listSequence;
    loading.value = true;
    error.value = '';
    try {
      const result = await apiGet(`/api/leads${queryString({
        scope,
        status,
        q,
        ownerUserId,
        page,
        pageSize,
      })}`);
      if (sequence !== listSequence) return leads;
      Object.assign(leads, normalizeList(result));
      return leads;
    } catch (requestError) {
      if (sequence === listSequence) {
        error.value = requestError?.message || '线索列表读取失败';
      }
      throw requestError;
    } finally {
      if (sequence === listSequence) loading.value = false;
    }
  }

  async function createLead(input = {}) {
    const key = stableKey('lead-create');
    try {
      const result = await apiPost('/api/leads', {
        ...input,
        requestId: input.requestId || key,
      });
      clearKey('lead-create');
      return result;
    } catch (requestError) {
      if (!retainKeyAfter(requestError)) clearKey('lead-create');
      throw requestError;
    }
  }

  async function loadLead(leadOrId) {
    const id = typeof leadOrId === 'string' ? leadOrId : leadOrId?.id;
    if (!id) throw new Error('缺少线索标识');
    const sequence = ++detailSequence;
    detailLoading.value = true;
    detailError.value = '';
    try {
      const result = await apiGet(`/api/leads/${encodeURIComponent(id)}`);
      if (sequence !== detailSequence) return null;
      selectedLead.value = result?.lead
        ? {
          ...result.lead,
          activities: Array.isArray(result.activities) ? result.activities : [],
          ownerHistory: Array.isArray(result.ownerHistory) ? result.ownerHistory : [],
          changes: Array.isArray(result.changes) ? result.changes : [],
          conversions: Array.isArray(result.conversions) ? result.conversions : [],
        }
        : null;
      if (!selectedLead.value) throw new Error('线索详情为空');
      await loadLeadPlans(id);
      return selectedLead.value;
    } catch (requestError) {
      if (sequence === detailSequence) {
        detailError.value = requestError?.message || '线索详情读取失败';
      }
      throw requestError;
    } finally {
      if (sequence === detailSequence) detailLoading.value = false;
    }
  }

  function closeLead() {
    detailSequence += 1;
    planSequence += 1;
    selectedLead.value = null;
    detailError.value = '';
    plansError.value = '';
  }

  async function updateLead(leadId, patch) {
    const result = await api(`/api/leads/${encodeURIComponent(leadId)}`, {
      method: 'PATCH',
      body: patch,
    });
    await loadLead(leadId);
    return result;
  }

  async function addActivity(leadId, content, type = 'followup') {
    const key = stableKey('lead-activity', leadId);
    try {
      const result = await apiPost(`/api/leads/${encodeURIComponent(leadId)}/activities`, {
        requestId: key,
        type,
        content,
      });
      clearKey('lead-activity', leadId);
      await loadLead(leadId);
      return result;
    } catch (requestError) {
      if (!retainKeyAfter(requestError)) clearKey('lead-activity', leadId);
      throw requestError;
    }
  }

  async function transferLead(leadId, {
    toOwnerUserid,
    toOwnerName,
    reason,
    expectedRevision,
  }) {
    const result = await apiPost(`/api/leads/${encodeURIComponent(leadId)}/transfer`, {
      toOwnerUserid,
      toOwnerName,
      reason,
      expectedRevision,
    });
    await loadLead(leadId);
    return result;
  }

  async function previewConversion(leadId, plan) {
    return apiPost(`/api/leads/${encodeURIComponent(leadId)}/conversion-preview`, plan);
  }

  async function convertLead(leadId, plan) {
    const key = stableKey('lead-convert', leadId);
    try {
      const result = await apiPost(`/api/leads/${encodeURIComponent(leadId)}/convert`, {
        ...plan,
        operationKey: key,
      });
      if (result?.status === 'SUCCEEDED' || result?.converted === true) {
        clearKey('lead-convert', leadId);
        await loadLead(leadId);
      }
      return result;
    } catch (requestError) {
      if (!retainKeyAfter(requestError)) clearKey('lead-convert', leadId);
      throw requestError;
    }
  }

  function resetConversionKey(leadId) {
    clearKey('lead-convert', leadId);
  }

  function conversionKey(leadId) {
    return stableKey('lead-convert', leadId);
  }

  async function queryConversion(leadId, operationKey = conversionKey(leadId)) {
    return apiGet(
      `/api/leads/${encodeURIComponent(leadId)}/conversions/${encodeURIComponent(operationKey)}`,
    );
  }

  async function searchCustomers(q = '') {
    const result = await apiGet(`/api/crm/companies${queryString({ q })}`);
    return Array.isArray(result?.items) ? result.items : [];
  }

  async function loadLeadPlans(leadId) {
    const sequence = ++planSequence;
    plansLoading.value = true;
    plansError.value = '';
    try {
      const result = await apiGet(`/api/follow-plans${queryString({
        entityType: 'lead',
        entityId: leadId,
        limit: 100,
      })}`);
      if (sequence === planSequence && String(selectedLead.value?.id || '') === String(leadId)) {
        Object.assign(plans, normalizePlanList(result));
      }
      return plans;
    } catch (requestError) {
      if (sequence === planSequence) {
        plansError.value = requestError?.message || '线索跟进计划读取失败';
      }
      return null;
    } finally {
      if (sequence === planSequence) plansLoading.value = false;
    }
  }

  async function createLeadPlan(leadId, input) {
    const key = stableKey('lead-plan-create', leadId);
    try {
      const result = await apiPost('/api/follow-plans', {
        ...input,
        entityType: 'lead',
        entityId: leadId,
        requestId: key,
      });
      clearKey('lead-plan-create', leadId);
      await loadLeadPlans(leadId);
      return result;
    } catch (requestError) {
      if (!retainKeyAfter(requestError)) clearKey('lead-plan-create', leadId);
      throw requestError;
    }
  }

  async function completeLeadPlan(planId, resultText) {
    const key = stableKey('lead-plan-complete', planId);
    try {
      const result = await apiPost(`/api/follow-plans/${encodeURIComponent(planId)}/complete`, {
        result: resultText,
        requestId: key,
      });
      clearKey('lead-plan-complete', planId);
      if (selectedLead.value?.id) await loadLeadPlans(selectedLead.value.id);
      return result;
    } catch (requestError) {
      if (!retainKeyAfter(requestError)) clearKey('lead-plan-complete', planId);
      throw requestError;
    }
  }

  return {
    leads,
    loading,
    error,
    selectedLead,
    detailLoading,
    detailError,
    plans,
    plansLoading,
    plansError,
    loadLeads,
    createLead,
    loadLead,
    closeLead,
    updateLead,
    addActivity,
    transferLead,
    previewConversion,
    convertLead,
    resetConversionKey,
    conversionKey,
    queryConversion,
    searchCustomers,
    loadLeadPlans,
    createLeadPlan,
    completeLeadPlan,
  };
}
