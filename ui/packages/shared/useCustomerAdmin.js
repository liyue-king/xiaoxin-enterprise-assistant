import {
  computed,
  reactive,
  ref,
  unref,
  watch,
} from 'vue';
import {
  ApiError,
  api,
  apiGet,
  apiPost,
  requestId,
} from './api.js';

function unwrap(payload) {
  return payload?.data && typeof payload.data === 'object'
    ? payload.data
    : payload || {};
}

function localDateTimeValue(value = null) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function localDateValue(value = null) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value).slice(0, 10);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 10);
}

function toIso(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function retainsOperationKey(error) {
  const status = Number(error?.status || 0);
  return !(error instanceof ApiError)
    || status === 0
    || status === 202
    || status >= 500;
}

function friendlyError(error, fallback) {
  return error?.message || fallback;
}

function blankCustomerForm() {
  return {
    name: '',
    industry: '',
    region: '',
    nextFollowupAt: '',
  };
}

function blankContactForm() {
  return {
    id: '',
    entityId: '',
    name: '',
    title: '',
    phone: '',
    email: '',
    isPrimary: false,
    revision: 0,
  };
}

function blankOpportunityForm() {
  return {
    name: '',
    requirementSummary: '',
    estimatedAmountYuan: '',
    expectedCloseDate: '',
    companyId: '',
  };
}

export function useCustomerAdmin({
  customerId: customerIdSource,
  autoLoad = true,
} = {}) {
  const detail = ref(null);
  const history = ref({
    ownerHistory: [],
    changes: [],
    contactHistory: [],
  });
  const loading = ref(false);
  const historyLoading = ref(false);
  const saving = ref(false);
  const loadError = ref('');
  const actionError = ref('');
  const notice = ref('');
  const forbidden = ref(false);
  const lastFailedOperation = ref(null);
  const activeTab = ref('overview');
  const contactEditorOpen = ref(false);
  const contactEditorMode = ref('create');
  const operationKeys = new Map();
  let loadSequence = 0;

  const customerForm = reactive(blankCustomerForm());
  const transferForm = reactive({
    toOwnerUserid: '',
    reason: '',
  });
  const collaboratorForm = reactive({
    userid: '',
  });
  const contactForm = reactive(blankContactForm());
  const bindingForm = reactive({
    objectType: 'company',
    objectId: '',
  });
  const opportunityForm = reactive(blankOpportunityForm());

  const resolvedCustomerId = computed(() => (
    String(unref(customerIdSource) || '').trim()
  ));
  const customer = computed(() => detail.value?.customer || null);
  const entities = computed(() => (
    Array.isArray(detail.value?.entities) ? detail.value.entities : []
  ));
  const contacts = computed(() => (
    Array.isArray(detail.value?.contacts) ? detail.value.contacts : []
  ));
  const collaborators = computed(() => (
    Array.isArray(detail.value?.collaborators) ? detail.value.collaborators : []
  ));
  const bindings = computed(() => (
    Array.isArray(detail.value?.bindings) ? detail.value.bindings : []
  ));
  const permissions = computed(() => ({
    canEdit: false,
    canTransfer: false,
    canCollaborate: false,
    canCreateOpportunity: false,
    contactFieldsVisible: false,
    ...(detail.value?.permissions || {}),
  }));
  const stableCompanies = computed(() => bindings.value.filter(
    (item) => String(item.objectType || '').toLowerCase() === 'company',
  ));
  const canEdit = computed(() => permissions.value.canEdit === true);
  const canTransfer = computed(() => permissions.value.canTransfer === true);
  const canCollaborate = computed(() => permissions.value.canCollaborate === true);
  const canCreateOpportunity = computed(
    () => permissions.value.canCreateOpportunity === true,
  );

  function keyFor(scope) {
    const normalized = String(scope || 'customer-operation');
    if (!operationKeys.has(normalized)) {
      operationKeys.set(normalized, requestId(normalized));
    }
    return operationKeys.get(normalized);
  }

  function rotateKey(scope) {
    operationKeys.delete(String(scope || 'customer-operation'));
  }

  function resetFeedback() {
    actionError.value = '';
    notice.value = '';
  }

  function hydrate(data) {
    detail.value = data;
    const row = data?.customer || {};
    Object.assign(customerForm, {
      name: row.name || '',
      industry: row.industry || '',
      region: row.region || '',
      nextFollowupAt: localDateValue(row.nextFollowupAt),
    });
    if (!contactForm.entityId && entities.value[0]?.id) {
      contactForm.entityId = String(entities.value[0].id);
    }
    if (!opportunityForm.companyId && stableCompanies.value[0]?.objectId) {
      opportunityForm.companyId = String(stableCompanies.value[0].objectId);
    }
  }

  async function loadHistory() {
    const id = resolvedCustomerId.value;
    if (!id) return null;
    historyLoading.value = true;
    try {
      const payload = unwrap(await apiGet(
        `/api/customers/${encodeURIComponent(id)}/history`,
      ));
      history.value = {
        ownerHistory: Array.isArray(payload.ownerHistory) ? payload.ownerHistory : [],
        changes: Array.isArray(payload.changes) ? payload.changes : [],
        contactHistory: Array.isArray(payload.contactHistory) ? payload.contactHistory : [],
      };
      return payload;
    } catch (error) {
      if (error?.status === 403) forbidden.value = true;
      actionError.value = friendlyError(error, '客户历史读取失败');
      return null;
    } finally {
      historyLoading.value = false;
    }
  }

  async function load() {
    const id = resolvedCustomerId.value;
    if (!id) {
      detail.value = null;
      loadError.value = '缺少客户标识';
      return null;
    }
    const sequence = ++loadSequence;
    loading.value = true;
    loadError.value = '';
    forbidden.value = false;
    try {
      const payload = unwrap(await apiGet(
        `/api/customers/${encodeURIComponent(id)}/workspace`,
      ));
      if (sequence !== loadSequence) return null;
      hydrate(payload);
      await loadHistory();
      return payload;
    } catch (error) {
      if (sequence !== loadSequence) return null;
      detail.value = null;
      forbidden.value = error?.status === 403;
      loadError.value = friendlyError(error, '客户详情读取失败');
      return null;
    } finally {
      if (sequence === loadSequence) loading.value = false;
    }
  }

  async function runWrite({
    scope,
    method = 'POST',
    path,
    body,
    successMessage,
    onSuccess,
  }) {
    resetFeedback();
    const operationKey = keyFor(scope);
    lastFailedOperation.value = null;
    saving.value = true;
    try {
      const payload = unwrap(await api(path, {
        method,
        body: {
          ...(body || {}),
          requestId: operationKey,
        },
      }));
      rotateKey(scope);
      notice.value = payload?.replayed
        ? '同一请求已恢复原结果，未重复写入'
        : successMessage;
      await load();
      if (onSuccess) onSuccess(payload);
      return payload;
    } catch (error) {
      if (!retainsOperationKey(error)) rotateKey(scope);
      actionError.value = friendlyError(error, '客户办理失败');
      lastFailedOperation.value = {
        requestId: operationKey,
        status: error?.status || 0,
        code: error?.code || 'REQUEST_FAILED',
        unknown: retainsOperationKey(error),
      };
      throw error;
    } finally {
      saving.value = false;
    }
  }

  async function saveCustomer() {
    const row = customer.value;
    if (!row?.id) throw new Error('客户尚未加载');
    if (!String(customerForm.name || '').trim()) {
      actionError.value = '客户名称不能为空';
      return null;
    }
    return runWrite({
      scope: `customer-update:${row.id}`,
      method: 'PATCH',
      path: `/api/customers/${encodeURIComponent(row.id)}/workspace`,
      body: {
        expectedRevision: row.revision,
        name: String(customerForm.name || '').trim(),
        industry: String(customerForm.industry || '').trim(),
        region: String(customerForm.region || '').trim(),
        nextFollowupAt: toIso(customerForm.nextFollowupAt),
      },
      successMessage: '客户资料已保存',
    });
  }

  async function transferOwner() {
    const row = customer.value;
    if (!row?.id) throw new Error('客户尚未加载');
    const target = String(transferForm.toOwnerUserid || '').trim();
    if (!target) {
      actionError.value = '请选择已认证的接收负责人';
      return null;
    }
    return runWrite({
      scope: `customer-transfer:${row.id}`,
      path: `/api/customers/${encodeURIComponent(row.id)}/transfer`,
      body: {
        expectedRevision: row.revision,
        toOwnerUserid: target,
        reason: String(transferForm.reason || '').trim(),
      },
      successMessage: '客户负责人已转交',
      onSuccess: () => {
        transferForm.toOwnerUserid = '';
        transferForm.reason = '';
      },
    });
  }

  async function addCollaborator() {
    const row = customer.value;
    if (!row?.id) throw new Error('客户尚未加载');
    const userid = String(collaboratorForm.userid || '').trim();
    if (!userid) {
      actionError.value = '请选择已认证的协作成员';
      return null;
    }
    return runWrite({
      scope: `customer-collaborator-add:${row.id}`,
      path: `/api/customers/${encodeURIComponent(row.id)}/collaborators`,
      body: {
        expectedRevision: row.revision,
        userid,
      },
      successMessage: '协作成员已添加',
      onSuccess: () => {
        collaboratorForm.userid = '';
      },
    });
  }

  async function removeCollaborator(item) {
    const row = customer.value;
    if (!row?.id || !item?.userid) return null;
    return runWrite({
      scope: `customer-collaborator-remove:${row.id}:${item.userid}`,
      method: 'DELETE',
      path: `/api/customers/${encodeURIComponent(row.id)}/collaborators/${encodeURIComponent(item.userid)}`,
      body: {
        expectedRevision: row.revision,
      },
      successMessage: '协作成员已移除',
    });
  }

  function openCreateContact() {
    Object.assign(contactForm, blankContactForm(), {
      entityId: entities.value[0]?.id ? String(entities.value[0].id) : '',
    });
    contactEditorMode.value = 'create';
    contactEditorOpen.value = true;
    resetFeedback();
  }

  function openEditContact(item) {
    Object.assign(contactForm, {
      id: item.id || '',
      entityId: item.entityId || entities.value[0]?.id || '',
      name: item.name || '',
      title: item.title || '',
      phone: item.phoneMasked ? '' : (item.phone || ''),
      email: item.emailMasked ? '' : (item.email || ''),
      isPrimary: item.isPrimary === true,
      revision: Number(item.revision || 0),
    });
    contactEditorMode.value = 'edit';
    contactEditorOpen.value = true;
    resetFeedback();
  }

  function closeContactEditor() {
    contactEditorOpen.value = false;
  }

  async function saveContact() {
    const row = customer.value;
    if (!row?.id) throw new Error('客户尚未加载');
    if (!String(contactForm.name || '').trim()) {
      actionError.value = '联系人姓名不能为空';
      return null;
    }
    if (contactEditorMode.value === 'create') {
      return runWrite({
        scope: `customer-contact-create:${row.id}`,
        path: `/api/customers/${encodeURIComponent(row.id)}/contacts`,
        body: {
          entityId: String(contactForm.entityId || '').trim(),
          name: String(contactForm.name || '').trim(),
          title: String(contactForm.title || '').trim(),
          phone: String(contactForm.phone || '').trim(),
          email: String(contactForm.email || '').trim(),
          isPrimary: Boolean(contactForm.isPrimary),
        },
        successMessage: '联系人已新增',
        onSuccess: () => {
          contactEditorOpen.value = false;
        },
      });
    }
    return runWrite({
      scope: `customer-contact-update:${contactForm.id}`,
      method: 'PATCH',
      path: `/api/customer-contacts/${encodeURIComponent(contactForm.id)}`,
      body: {
        expectedRevision: contactForm.revision,
        name: String(contactForm.name || '').trim(),
        title: String(contactForm.title || '').trim(),
        phone: String(contactForm.phone || '').trim(),
        email: String(contactForm.email || '').trim(),
        isPrimary: Boolean(contactForm.isPrimary),
      },
      successMessage: '联系人已更新',
      onSuccess: () => {
        contactEditorOpen.value = false;
      },
    });
  }

  async function detachContact(item) {
    if (!item?.id) return null;
    return runWrite({
      scope: `customer-contact-detach:${item.id}`,
      path: `/api/customer-contacts/${encodeURIComponent(item.id)}/detach`,
      body: {
        expectedRevision: item.revision,
      },
      successMessage: '联系人已解除关联',
    });
  }

  async function reattachContact(item, entityId) {
    if (!item?.id) return null;
    return runWrite({
      scope: `customer-contact-reattach:${item.id}`,
      path: `/api/customer-contacts/${encodeURIComponent(item.id)}/reattach`,
      body: {
        expectedRevision: item.revision,
        entityId: String(entityId || '').trim(),
      },
      successMessage: '联系人已重新关联',
    });
  }

  async function bindStableObject() {
    const row = customer.value;
    if (!row?.id) throw new Error('客户尚未加载');
    const objectId = String(bindingForm.objectId || '').trim();
    if (!objectId) {
      actionError.value = '请填写稳定对象 ID';
      return null;
    }
    return runWrite({
      scope: `customer-binding:${row.id}:${bindingForm.objectType}`,
      path: `/api/customers/${encodeURIComponent(row.id)}/bindings`,
      body: {
        expectedRevision: row.revision,
        objectType: bindingForm.objectType,
        objectId,
      },
      successMessage: '稳定对象已绑定',
      onSuccess: () => {
        bindingForm.objectId = '';
      },
    });
  }

  async function createOpportunityDraft() {
    const row = customer.value;
    if (!row?.id) throw new Error('客户尚未加载');
    if (!String(opportunityForm.name || '').trim()) {
      actionError.value = '请填写商机名称';
      return null;
    }
    const companyId = String(opportunityForm.companyId || '').trim();
    if (!companyId) {
      actionError.value = '客户尚未绑定稳定公司 ID，不能按名称创建商机';
      return null;
    }
    const amount = String(opportunityForm.estimatedAmountYuan || '').trim();
    if (amount && !/^\d+(?:\.\d{1,2})?$/.test(amount)) {
      actionError.value = '预计金额必须是最多两位小数的非负数';
      return null;
    }
    return runWrite({
      scope: `customer-opportunity-draft:${row.id}`,
      path: `/api/customers/${encodeURIComponent(row.id)}/opportunity-drafts`,
      body: {
        companyId,
        name: String(opportunityForm.name || '').trim(),
        requirementSummary: String(opportunityForm.requirementSummary || '').trim(),
        estimatedAmountYuan: amount ? Number(amount) * 10000 : null,
        expectedCloseDate: String(opportunityForm.expectedCloseDate || '').trim() || null,
      },
      successMessage: '商机草稿已生成，请核对后确认',
      onSuccess: () => {
        Object.assign(opportunityForm, blankOpportunityForm(), {
          companyId,
        });
      },
    });
  }

  async function checkOperation(operationId = lastFailedOperation.value?.requestId) {
    if (!operationId) return null;
    try {
      const payload = unwrap(await apiGet(
        `/api/customer-operations/${encodeURIComponent(operationId)}`,
      ));
      return payload;
    } catch (error) {
      actionError.value = friendlyError(error, '执行状态查询失败');
      return null;
    }
  }

  if (autoLoad) {
    watch(
      () => resolvedCustomerId.value,
      (value) => {
        if (value) load();
        else detail.value = null;
      },
      { immediate: true },
    );
  }

  return {
    detail,
    customer,
    entities,
    contacts,
    collaborators,
    bindings,
    stableCompanies,
    permissions,
    history,
    loading,
    historyLoading,
    saving,
    loadError,
    actionError,
    notice,
    forbidden,
    lastFailedOperation,
    activeTab,
    contactEditorOpen,
    contactEditorMode,
    customerForm,
    transferForm,
    collaboratorForm,
    contactForm,
    bindingForm,
    opportunityForm,
    canEdit,
    canTransfer,
    canCollaborate,
    canCreateOpportunity,
    load,
    loadHistory,
    saveCustomer,
    transferOwner,
    addCollaborator,
    removeCollaborator,
    openCreateContact,
    openEditContact,
    closeContactEditor,
    saveContact,
    detachContact,
    reattachContact,
    bindStableObject,
    createOpportunityDraft,
    checkOperation,
    resetFeedback,
  };
}
