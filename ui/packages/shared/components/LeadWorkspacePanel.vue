<script setup>
import {
  computed,
  onMounted,
  reactive,
  ref,
  watch,
} from 'vue';
import AppIcon from './AppIcon.vue';
import StateBlock from './StateBlock.vue';
import StatusPill from './StatusPill.vue';
import { apiGet } from '../api.js';
import {
  dateOnly,
  dateTime,
  moneyFenWan,
} from '../format.js';
import { useLeadManagement } from '../useLeadManagement.js';

const props = defineProps({
  enabled: { type: Boolean, default: true },
  mobile: { type: Boolean, default: false },
  userId: { type: String, default: '' },
  role: { type: String, default: '' },
  initialScope: { type: String, default: 'all' },
  createRequest: { type: Number, default: 0 },
  staff: { type: Array, default: () => [] },
  companies: { type: Array, default: () => [] },
});

const emit = defineEmits(['changed', 'count', 'context-change']);
const manager = useLeadManagement();
const scope = ref(['all', 'mine', 'department', 'converted'].includes(props.initialScope)
  ? props.initialScope
  : 'all');
const status = ref('');
const search = ref('');
const pageSize = ref(props.mobile ? 10 : 20);
const createOpen = ref(false);
const createBusy = ref(false);
const createError = ref('');
const detailOpen = ref(false);
const detailTab = ref('overview');
const actionBusy = ref(false);
const actionError = ref('');
const actionMessage = ref('');
const editing = ref(false);
const followupText = ref('');
const selectedIds = ref([]);
const transferOpen = ref(false);
const transferMode = ref('single');
const transferTarget = ref('');
const transferReason = ref('');
const transferError = ref('');
const transferBusy = ref(false);
const transferPreview = ref([]);
const transferResults = ref([]);
const people = ref([]);
const planOpen = ref(false);
const planBusy = ref(false);
const planError = ref('');
const completingPlanId = ref('');
const planResultText = ref('');
const conversionOpen = ref(false);
const conversionBusy = ref(false);
const conversionError = ref('');
const conversionDetails = ref(null);
const conversionPreview = ref(null);
const conversionResult = ref(null);
const customerSearch = ref('');
const customerResults = ref([]);
const customerSearchBusy = ref(false);
const savedViews = ref([]);
const viewPanelOpen = ref(false);
const viewName = ref('');
const viewError = ref('');
const activeSavedViewId = ref('');

function personName(userid) {
  const id = String(userid || '').trim();
  if (!id) return '未绑定账号';
  const person = (props.staff || []).find((item) => String(item.userid || '') === id)
    || (people.value || []).find((item) => String(item.userid || '') === id);
  return person?.name || '未识别成员';
}

const createForm = reactive({
  title: '',
  companyName: '',
  contactName: '',
  contactPhone: '',
  contactEmail: '',
  sourceChannel: '企业微信',
  sourceMessage: '',
  requirement: '',
  estimatedAmountYuan: '',
  expectedCloseDate: '',
  nextFollowupAt: '',
  priority: '',
});

const editForm = reactive({
  title: '',
  companyName: '',
  contactName: '',
  contactPhone: '',
  contactEmail: '',
  requirement: '',
  sourceChannel: '',
  estimatedAmountYuan: '',
  expectedCloseDate: '',
  nextFollowupAt: '',
  priority: '',
  status: 'NEW',
  expectedRevision: 1,
});

const planForm = reactive({
  title: '',
  description: '',
  remindAt: '',
});

const conversionForm = reactive({
  customerMode: 'new',
  customerId: '',
  customerName: '',
  contactMode: 'new',
  contactId: '',
  contactName: '',
  contactJobTitle: '',
  createOpportunity: true,
  opportunityName: '',
  opportunityAmountYuan: '',
  expectedCloseDate: '',
  opportunityStage: 'QUALIFIED',
  preserveSourceAsFollowup: true,
});

const role = computed(() => String(props.role || '').toLowerCase());
const canManageAll = computed(() => ['admin', 'partner'].includes(role.value));
const remainingSelection = computed(() => selectedIds.value.length);
const currentPageSelected = computed(() => (
  manager.leads.items.length > 0
  && manager.leads.items.every((lead) => selectedIds.value.includes(String(lead.id)))
));
const lead = computed(() => manager.selectedLead.value);
const activePlans = computed(() => [
  ...(manager.plans.groups.overdue || []),
  ...(manager.plans.groups.today || []),
  ...(manager.plans.groups.upcoming || []),
]);
const completedPlans = computed(() => [
  ...(manager.plans.groups.completed || []),
  ...(manager.plans.groups.cancelled || []),
]);
const detailTabs = computed(() => [
  { key: 'overview', label: '资料' },
  { key: 'activities', label: `跟进 ${lead.value?.activities?.length || 0}` },
  { key: 'plans', label: `计划 ${activePlans.value.length}` },
  { key: 'relations', label: '负责人' },
  { key: 'conversion', label: '转换' },
  { key: 'history', label: '变更记录' },
]);

let searchTimer = null;
let customerTimer = null;

function statusLabel(value) {
  return {
    NEW: '新线索',
    CONTACTED: '已联系',
    QUALIFIED: '已确认',
    CONVERTED: '已转换',
    VOID: '已作废',
  }[String(value || '').toUpperCase()] || value || '未设置';
}

function statusTone(value) {
  if (value === 'CONVERTED') return 'green';
  if (value === 'VOID') return 'red';
  if (value === 'QUALIFIED') return 'blue';
  if (value === 'CONTACTED') return 'warning';
  return 'neutral';
}

function planStatusLabel(value) {
  return {
    SCHEDULED: '待办理',
    COMPLETED: '已完成',
    CANCELLED: '已取消',
  }[value] || value || '待办理';
}

function yuanToFen(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) throw new Error('金额最多保留两位小数');
  return Number(match[1]) * 100 + Number(String(match[2] || '').padEnd(2, '0') || 0);
}

function fenToYuan(value) {
  if (value == null) return '';
  return (Number(value) / 100).toFixed(2);
}

/** 表单金额单位为万元，接口单位为分。 */
function wanToFen(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error('金额最多保留两位小数');
  return Math.round(Number(text) * 1_000_000);
}

function fenToWan(value) {
  if (value == null) return '';
  return (Number(value) / 1_000_000).toFixed(2);
}

function isoDateTime(value) {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error('时间格式无效');
  return new Date(parsed).toISOString();
}

function localDateTimeInput(value) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function localDateInput(value) {
  if (!value) return '';
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function resetCreateForm() {
  Object.assign(createForm, {
    title: '',
    companyName: '',
    contactName: '',
    contactPhone: '',
    contactEmail: '',
    sourceChannel: '企业微信',
    sourceMessage: '',
    requirement: '',
    estimatedAmountYuan: '',
    expectedCloseDate: '',
    nextFollowupAt: '',
    priority: '',
  });
  createError.value = '';
}

function openCreate() {
  resetCreateForm();
  createOpen.value = true;
}

async function reload() {
  if (!props.enabled) return;
  try {
    await manager.loadLeads({
      scope: scope.value,
      status: status.value,
      q: search.value.trim(),
      page: manager.leads.page,
      pageSize: pageSize.value,
    });
    emit('count', manager.leads.total);
    emit('context-change', {
      scope: scope.value,
      status: status.value,
      search: search.value.trim(),
      page: manager.leads.page,
      pageSize: pageSize.value,
      selectedIds: selectedIds.value.slice(),
    });
  } catch {
    // The manager exposes the request error in the page state.
  }
}

function resetPageAndReload() {
  manager.leads.page = 1;
  selectedIds.value = [];
  reload();
}

function viewStorageKey() {
  return `xiaoxin:lead-views:${props.userId || 'anonymous'}`;
}

function loadSavedViews() {
  activeSavedViewId.value = '';
  try {
    const raw = localStorage.getItem(viewStorageKey());
    const parsed = raw ? JSON.parse(raw) : [];
    savedViews.value = Array.isArray(parsed)
      ? parsed.filter((item) => item && item.id && item.name)
      : [];
  } catch {
    savedViews.value = [];
  }
}

function persistSavedViews(next) {
  savedViews.value = next.slice(0, 20);
  try {
    localStorage.setItem(viewStorageKey(), JSON.stringify(savedViews.value));
  } catch {
    // The in-memory view remains usable when browser storage is disabled.
  }
}

function saveCurrentView() {
  const name = viewName.value.trim();
  if (!name) {
    viewError.value = '请填写视图名称';
    return;
  }
  const next = savedViews.value.filter((item) => item.name !== name);
  const view = {
    id: `lead-view-${Date.now().toString(36)}`,
    name,
    scope: scope.value,
    status: status.value,
    q: search.value.trim(),
    pageSize: pageSize.value,
  };
  next.unshift(view);
  persistSavedViews(next);
  activeSavedViewId.value = view.id;
  viewName.value = '';
  viewError.value = '';
  viewPanelOpen.value = false;
}

function applySavedView(view) {
  if (!view) {
    activeSavedViewId.value = '';
    return;
  }
  scope.value = view.scope || 'all';
  status.value = view.status || '';
  search.value = view.q || '';
  pageSize.value = Number(view.pageSize) || (props.mobile ? 10 : 20);
  manager.leads.page = 1;
  activeSavedViewId.value = view.id;
  window.setTimeout(reload, 0);
}

function deleteSavedView(view) {
  persistSavedViews(savedViews.value.filter((item) => item.id !== view.id));
  if (activeSavedViewId.value === view.id) activeSavedViewId.value = '';
}

function goPage(nextPage) {
  manager.leads.page = Math.max(1, Math.min(manager.leads.pageCount, Number(nextPage) || 1));
  reload();
}

function toggleSelection(id) {
  const key = String(id);
  selectedIds.value = selectedIds.value.includes(key)
    ? selectedIds.value.filter((item) => item !== key)
    : [...selectedIds.value, key];
}

function togglePageSelection() {
  const pageIds = manager.leads.items.map((item) => String(item.id));
  selectedIds.value = currentPageSelected.value
    ? selectedIds.value.filter((id) => !pageIds.includes(id))
    : [...new Set([...selectedIds.value, ...pageIds])];
}

function canManageLead(item) {
  return canManageAll.value || String(item?.ownerUserid || '') === String(props.userId || '');
}

async function createLeadRecord() {
  createBusy.value = true;
  createError.value = '';
  try {
    if (!createForm.title.trim()) throw new Error('请填写线索名称');
    const result = await manager.createLead({
      title: createForm.title.trim(),
      companyName: createForm.companyName.trim() || null,
      contactName: createForm.contactName.trim() || null,
      contactPhone: createForm.contactPhone.trim() || null,
      contactEmail: createForm.contactEmail.trim() || null,
      sourceChannel: createForm.sourceChannel.trim() || null,
      sourceMessage: createForm.sourceMessage.trim() || null,
      requirement: createForm.requirement.trim() || null,
      estimatedAmountFen: wanToFen(createForm.estimatedAmountYuan),
      expectedCloseDate: createForm.expectedCloseDate || null,
      nextFollowupAt: isoDateTime(createForm.nextFollowupAt),
      priority: createForm.priority.trim() || null,
    });
    createOpen.value = false;
    resetCreateForm();
    await reload();
    emit('changed');
    await openLead(result?.lead?.id || result?.id);
  } catch (error) {
    createError.value = error?.message || '线索创建失败';
  } finally {
    createBusy.value = false;
  }
}

async function openLead(leadOrId) {
  const id = typeof leadOrId === 'string' ? leadOrId : leadOrId?.id;
  if (!id) return;
  detailOpen.value = true;
  detailTab.value = 'overview';
  actionError.value = '';
  actionMessage.value = '';
  conversionOpen.value = false;
  conversionPreview.value = null;
  conversionResult.value = null;
  conversionError.value = '';
  editing.value = false;
  try {
    await manager.loadLead(id);
    hydrateDetailForms(manager.selectedLead.value);
  } catch {
    // Detail error is rendered by the manager.
  }
}

function hydrateDetailForms(item) {
  if (!item) return;
  Object.assign(editForm, {
    title: item.title || '',
    companyName: item.companyName || '',
    contactName: item.contactName || '',
    contactPhone: item.contactPhone || '',
    contactEmail: item.contactEmail || '',
    requirement: item.requirement || '',
    sourceChannel: item.sourceChannel || '',
    estimatedAmountYuan: fenToWan(item.estimatedAmountFen),
    expectedCloseDate: item.expectedCloseDate ? String(item.expectedCloseDate).slice(0, 10) : '',
    nextFollowupAt: localDateInput(item.nextFollowupAt),
    priority: item.priority || '',
    status: item.status === 'CONVERTED' ? 'QUALIFIED' : (item.status || 'NEW'),
    expectedRevision: item.revision || 1,
  });
  Object.assign(conversionForm, {
    customerMode: item.conversion?.customerId ? 'existing' : 'new',
    customerId: item.conversion?.customerId || '',
    customerName: item.companyName || item.title || '',
    contactMode: item.contactName ? 'new' : 'none',
    contactId: item.conversion?.contactId || '',
    contactName: item.contactName || '',
    contactJobTitle: '',
    createOpportunity: true,
    opportunityName: `${item.companyName || item.title}-${item.title}`,
    opportunityAmountYuan: item.estimatedAmountFen == null ? '' : fenToWan(item.estimatedAmountFen),
    expectedCloseDate: item.expectedCloseDate ? String(item.expectedCloseDate).slice(0, 10) : '',
    opportunityStage: 'QUALIFIED',
    preserveSourceAsFollowup: true,
  });
}

function closeLead() {
  detailOpen.value = false;
  manager.closeLead();
  selectedIds.value = [];
}

async function saveLeadDetails() {
  if (!lead.value?.id) return;
  actionBusy.value = true;
  actionError.value = '';
  try {
    await manager.updateLead(lead.value.id, {
      expectedRevision: editForm.expectedRevision,
      title: editForm.title.trim(),
      companyName: editForm.companyName.trim() || null,
      contactName: editForm.contactName.trim() || null,
      contactPhone: editForm.contactPhone.trim() || null,
      contactEmail: editForm.contactEmail.trim() || null,
      requirement: editForm.requirement.trim() || null,
      sourceChannel: editForm.sourceChannel.trim() || null,
      estimatedAmountFen: wanToFen(editForm.estimatedAmountYuan),
      expectedCloseDate: editForm.expectedCloseDate || null,
      nextFollowupAt: isoDateTime(editForm.nextFollowupAt),
      priority: editForm.priority.trim() || null,
      status: editForm.status,
    });
    hydrateDetailForms(manager.selectedLead.value);
    editing.value = false;
    actionMessage.value = '线索资料已保存并重新读取';
    await reload();
    emit('changed');
  } catch (error) {
    actionError.value = error?.message || '线索资料保存失败';
  } finally {
    actionBusy.value = false;
  }
}

async function addFollowupRecord() {
  if (!lead.value?.id) return;
  const content = followupText.value.trim();
  if (!content) {
    actionError.value = '请填写跟进内容';
    return;
  }
  actionBusy.value = true;
  actionError.value = '';
  try {
    await manager.addActivity(lead.value.id, content, 'followup');
    followupText.value = '';
    hydrateDetailForms(manager.selectedLead.value);
    actionMessage.value = '跟进记录已保存';
    await reload();
  } catch (error) {
    actionError.value = error?.message || '跟进记录保存失败';
  } finally {
    actionBusy.value = false;
  }
}

async function loadPeople() {
  if (people.value.length) return;
  try {
    const result = await apiGet('/api/people');
    people.value = Array.isArray(result?.people)
      ? result.people
      : Array.isArray(result?.items)
        ? result.items
        : [];
  } catch {
    people.value = [];
  }
}

function openTransfer(mode) {
  transferMode.value = mode;
  transferTarget.value = '';
  transferReason.value = '';
  transferError.value = '';
  transferResults.value = [];
  transferPreview.value = [];
  transferOpen.value = true;
  loadPeople();
  if (mode === 'batch') prepareBatchTransfer();
}

async function prepareBatchTransfer() {
  transferBusy.value = true;
  transferError.value = '';
  try {
    const ids = selectedIds.value.slice(0, 200);
    const items = [];
    for (const id of ids) {
      try {
        const result = await apiGet(`/api/leads/${encodeURIComponent(id)}`);
        const item = result?.lead;
        const eligible = item
          && !['CONVERTED', 'VOID'].includes(String(item.status || '').toUpperCase())
          && canManageLead(item);
        items.push({
          id,
          title: item?.title || id,
          ownerName: item?.ownerName || '未分配',
          status: item?.status || 'NEW',
          eligible: Boolean(eligible),
          reason: eligible
            ? ''
            : (!item ? '对象不存在或无权访问' : canManageLead(item) ? '已转换或已作废' : '当前账号不是线索负责人'),
        });
      } catch (error) {
        items.push({
          id,
          title: id,
          eligible: false,
          reason: error?.message || '预检失败',
        });
      }
    }
    transferPreview.value = items;
  } finally {
    transferBusy.value = false;
  }
}

async function submitTransfer() {
  transferError.value = '';
  transferResults.value = [];
  if (!transferTarget.value.trim()) {
    transferError.value = '请选择接收负责人';
    return;
  }
  if (transferMode.value === 'batch' && !transferPreview.value.some((item) => item.eligible)) {
    transferError.value = '当前选择没有可转交的线索';
    return;
  }
  transferBusy.value = true;
  try {
    const ids = transferMode.value === 'single'
      ? [lead.value.id]
      : transferPreview.value.filter((item) => item.eligible).map((item) => item.id);
    for (const id of ids) {
      try {
        const result = await manager.transferLead(id, {
          toOwnerUserid: transferTarget.value,
          reason: transferReason.value.trim() || null,
          expectedRevision: transferMode.value === 'single' ? lead.value.revision : undefined,
        });
        transferResults.value.push({
          id,
          status: result?.replayed ? 'NOOP' : 'SUCCEEDED',
          message: result?.replayed ? '负责人未变' : '已转交',
        });
      } catch (error) {
        transferResults.value.push({
          id,
          status: 'FAILED',
          message: error?.message || '转交失败',
        });
      }
    }
    await reload();
    emit('changed');
    if (transferMode.value === 'single') {
      hydrateDetailForms(manager.selectedLead.value);
      actionMessage.value = '线索负责人已更新';
      transferOpen.value = false;
    }
  } finally {
    transferBusy.value = false;
  }
}

function openPlanCreate() {
  planOpen.value = true;
  planError.value = '';
  Object.assign(planForm, {
    title: lead.value?.title ? `跟进：${lead.value.title}` : '线索跟进',
    description: '',
    remindAt: '',
  });
}

async function createPlanRecord() {
  if (!lead.value?.id) return;
  planBusy.value = true;
  planError.value = '';
  try {
    if (!planForm.title.trim()) throw new Error('请填写计划标题');
    if (!planForm.remindAt) throw new Error('请选择提醒时间');
    await manager.createLeadPlan(lead.value.id, {
      title: planForm.title.trim(),
      description: planForm.description.trim() || null,
      remindAt: isoDateTime(planForm.remindAt),
      timezone: 'Asia/Shanghai',
      source: 'lead_workspace',
    });
    planOpen.value = false;
    actionMessage.value = '跟进计划已创建';
  } catch (error) {
    planError.value = error?.message || '跟进计划创建失败';
  } finally {
    planBusy.value = false;
  }
}

async function completePlan(plan) {
  if (!plan?.id) return;
  if (!planResultText.value.trim()) {
    planError.value = '请填写计划完成结果';
    return;
  }
  planBusy.value = true;
  planError.value = '';
  try {
    await manager.completeLeadPlan(plan.id, planResultText.value.trim());
    completingPlanId.value = '';
    planResultText.value = '';
    actionMessage.value = '跟进计划已完成';
  } catch (error) {
    planError.value = error?.message || '跟进计划办理失败';
  } finally {
    planBusy.value = false;
  }
}

function conversionPlan() {
  return {
    customerMode: conversionForm.customerMode,
    customerId: conversionForm.customerMode === 'existing'
      ? conversionForm.customerId.trim()
      : undefined,
    customerName: conversionForm.customerMode === 'new'
      ? conversionForm.customerName.trim()
      : undefined,
    contactId: conversionForm.contactMode === 'existing'
      ? conversionForm.contactId.trim()
      : undefined,
    contactName: conversionForm.contactMode === 'new'
      ? conversionForm.contactName.trim()
      : undefined,
    contactJobTitle: conversionForm.contactMode === 'new'
      ? conversionForm.contactJobTitle.trim() || undefined
      : undefined,
    createOpportunity: conversionForm.createOpportunity,
    opportunityName: conversionForm.createOpportunity
      ? conversionForm.opportunityName.trim()
      : undefined,
    opportunityAmountFen: conversionForm.createOpportunity
      ? wanToFen(conversionForm.opportunityAmountYuan)
      : undefined,
    expectedCloseDate: conversionForm.createOpportunity
      ? conversionForm.expectedCloseDate || undefined
      : undefined,
    opportunityStage: conversionForm.opportunityStage,
    preserveSourceAsFollowup: conversionForm.preserveSourceAsFollowup,
  };
}

function conversionChanged() {
  if (lead.value?.id) manager.resetConversionKey(lead.value.id);
  conversionPreview.value = null;
  conversionResult.value = null;
  conversionError.value = '';
}

async function runConversionPreview() {
  if (!lead.value?.id) return;
  conversionBusy.value = true;
  conversionError.value = '';
  conversionResult.value = null;
  try {
    conversionPreview.value = await manager.previewConversion(
      lead.value.id,
      conversionPlan(),
    );
  } catch (error) {
    conversionError.value = error?.message || '转换预检失败';
    conversionPreview.value = null;
  } finally {
    conversionBusy.value = false;
  }
}

function chooseCustomerCandidate(candidate) {
  conversionForm.customerMode = 'existing';
  conversionForm.customerId = candidate.id;
  conversionForm.customerName = candidate.name;
  conversionChanged();
  runConversionPreview();
}

function chooseContactCandidate(candidate) {
  conversionForm.contactMode = 'existing';
  conversionForm.contactId = candidate.id;
  conversionForm.contactName = candidate.name;
  conversionChanged();
  runConversionPreview();
}

async function searchCustomerOptions() {
  const keyword = customerSearch.value.trim();
  customerSearchBusy.value = true;
  try {
    customerResults.value = await manager.searchCustomers(keyword);
  } catch (error) {
    conversionError.value = error?.message || '客户查询失败';
  } finally {
    customerSearchBusy.value = false;
  }
}

watch(customerSearch, () => {
  window.clearTimeout(customerTimer);
  customerTimer = window.setTimeout(searchCustomerOptions, 250);
});

async function runConversion() {
  if (!lead.value?.id || !conversionPreview.value?.canConfirm) return;
  conversionBusy.value = true;
  conversionError.value = '';
  try {
    const result = await manager.convertLead(lead.value.id, conversionPlan());
    conversionResult.value = result;
    actionMessage.value = '线索已转换，客户、联系人和商机 ID 已保存';
    hydrateDetailForms(manager.selectedLead.value);
    await reload();
    emit('changed');
  } catch (error) {
    const details = error?.details || {};
    conversionResult.value = details;
    if (error?.code === 'CONVERSION_RECOVERY_REQUIRED'
      || details.status === 'PARTIAL'
      || details.status === 'UNKNOWN'
      || details.retryable) {
      conversionError.value = '转换已写入部分对象或结果未知。请先查询本次 operationKey，勿换键重试。';
    } else {
      conversionError.value = error?.message || details.message || '线索转换失败';
    }
  } finally {
    conversionBusy.value = false;
  }
}

async function queryConversionResult() {
  if (!lead.value?.id) return;
  conversionBusy.value = true;
  conversionError.value = '';
  try {
    const operationKey = manager.conversionKey(lead.value.id);
    const result = await manager.queryConversion(lead.value.id, operationKey);
    conversionResult.value = result;
    if (result?.conversion?.status === 'SUCCEEDED') {
      actionMessage.value = '已查到转换结果，数据已刷新';
      await manager.loadLead(lead.value.id);
      hydrateDetailForms(manager.selectedLead.value);
      await reload();
    } else if (result?.conversion?.status === 'EXECUTING') {
      conversionError.value = '转换仍在执行，请稍后再次查询。';
    } else {
      conversionError.value = '尚未查到成功结果，请核对业务对象后再继续。';
    }
  } catch (error) {
    conversionError.value = error?.message || '转换结果查询失败';
  } finally {
    conversionBusy.value = false;
  }
}

watch(
  () => props.enabled,
  (enabled) => {
    if (enabled) reload();
  },
  { immediate: true },
);

watch(search, () => {
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(resetPageAndReload, 250);
});
watch([scope, status, pageSize], resetPageAndReload);
watch(
  () => props.initialScope,
  (next) => {
    if (['all', 'mine', 'department', 'converted'].includes(next)) scope.value = next;
  },
);
watch(
  () => props.createRequest,
  (next, previous) => {
    if (next !== previous && next > 0) {
      createError.value = '';
      createOpen.value = true;
    }
  },
);
watch(selectedIds, () => {
  emit('context-change', {
    scope: scope.value,
    status: status.value,
    search: search.value.trim(),
    page: manager.leads.page,
    pageSize: pageSize.value,
    selectedIds: selectedIds.value.slice(),
  });
}, { deep: true });
watch(() => props.userId, loadSavedViews);

onMounted(loadSavedViews);
</script>

<template>
  <section class="lead-workspace" :class="{ 'is-mobile': mobile }">
    <header class="lead-hero">
      <div>
        <p>独立线索池</p>
        <h2>先收住信息，再决定客户与商机</h2>
        <span>来源、作者、跟进和转换记录留在线索本身，历史商机不会被改写。</span>
      </div>
      <div class="lead-hero-actions">
        <span class="lead-total"><strong>{{ manager.leads.total }}</strong> 条当前范围</span>
        <button class="button primary" type="button" @click="openCreate">
          <AppIcon name="plus" :size="16" /> 新建线索
        </button>
      </div>
    </header>

    <div class="lead-toolbar">
      <div class="lead-tabs" role="tablist" aria-label="线索范围">
        <button type="button" :class="{ active: scope === 'all' }" @click="scope = 'all'">全部</button>
        <button type="button" :class="{ active: scope === 'mine' }" @click="scope = 'mine'">我的</button>
        <button type="button" :class="{ active: scope === 'department' }" @click="scope = 'department'">部门</button>
        <button type="button" :class="{ active: scope === 'converted' }" @click="scope = 'converted'">已转换</button>
      </div>
      <div class="lead-tools">
        <select
          v-if="savedViews.length"
          :value="activeSavedViewId"
          aria-label="我的线索视图"
          @change="applySavedView(savedViews.find((item) => item.id === $event.target.value))"
        >
          <option value="">我的视图</option>
          <option v-for="view in savedViews" :key="view.id" :value="view.id">{{ view.name }}</option>
        </select>
        <button class="lead-view-button" type="button" @click="viewPanelOpen = !viewPanelOpen">
          {{ viewPanelOpen ? '收起' : '保存视图' }}
        </button>
        <button
          v-if="activeSavedViewId"
          class="lead-view-button danger"
          type="button"
          @click="deleteSavedView(savedViews.find((item) => item.id === activeSavedViewId))"
        >删除视图</button>
        <label>
          <AppIcon name="search" :size="15" />
          <input v-model="search" type="search" placeholder="搜索标题、客户、联系人、需求" />
        </label>
        <select v-model="status" aria-label="线索状态">
          <option value="">全部状态</option>
          <option value="NEW">新线索</option>
          <option value="CONTACTED">已联系</option>
          <option value="QUALIFIED">已确认</option>
          <option value="VOID">已作废</option>
        </select>
        <select v-model.number="pageSize" aria-label="每页数量">
          <option :value="10">10 条</option>
          <option :value="20">20 条</option>
          <option :value="50">50 条</option>
        </select>
      </div>
    </div>
    <div v-if="viewPanelOpen" class="lead-saved-view-editor">
      <label>视图名称<input v-model="viewName" placeholder="例如：本周待联系环保客户" @keyup.enter="saveCurrentView" /></label>
      <span>保存当前范围、状态、搜索词和每页数量，只对当前账号生效。</span>
      <div><button type="button" @click="viewPanelOpen = false">取消</button><button type="button" @click="saveCurrentView">保存</button></div>
      <small v-if="viewError">{{ viewError }}</small>
    </div>

    <div v-if="selectedIds.length" class="lead-selection-bar">
      <span>已选择 {{ remainingSelection }} 条</span>
      <button type="button" @click="selectedIds = []">清除</button>
      <button type="button" @click="openTransfer('batch')">批量转交</button>
    </div>

    <StateBlock
      v-if="manager.error.value"
      tone="error"
      title="线索列表读取失败"
      :description="manager.error.value"
      action-label="重试"
      @action="reload"
    />
    <StateBlock
      v-else-if="manager.loading.value"
      tone="loading"
      title="正在读取线索"
    />
    <StateBlock
      v-else-if="manager.leads.items.length === 0"
      tone="empty"
      title="当前没有线索"
      description="新建线索，或调整范围、状态和搜索词。"
      action-label="新建线索"
      @action="openCreate"
    />

    <template v-else>
      <div v-if="mobile" class="lead-card-list">
        <article v-for="item in manager.leads.items" :key="item.id" class="lead-card">
          <button class="lead-card-main" type="button" @click="openLead(item)">
            <div class="lead-card-heading">
              <span class="lead-title">{{ item.title }}</span>
              <StatusPill :tone="statusTone(item.status)">{{ statusLabel(item.status) }}</StatusPill>
            </div>
            <p>{{ item.companyName || '未关联客户' }}<span v-if="item.contactName"> · {{ item.contactName }}</span></p>
            <div class="lead-card-facts">
              <span>负责人 <b>{{ item.ownerName || '待分配' }}</b></span>
              <span>来源 <b>{{ item.sourceChannel || '未填写' }}</b></span>
            </div>
            <small v-if="item.nextFollowupAt">下次跟进 {{ dateOnly(item.nextFollowupAt) }}</small>
          </button>
          <div class="lead-card-actions">
            <button type="button" @click="openLead(item); detailTab = 'activities'">记跟进</button>
            <button type="button" :disabled="!canManageLead(item)" @click="openLead(item); openTransfer('single')">转交</button>
            <button type="button" @click="openLead(item); detailTab = 'conversion'">转换</button>
          </div>
        </article>
      </div>

      <div v-else class="lead-table-wrap">
        <table class="lead-table">
          <thead>
            <tr>
              <th class="check-cell">
                <input type="checkbox" :checked="currentPageSelected" aria-label="选择当前页" @change="togglePageSelection" />
              </th>
              <th>线索 / 客户</th>
              <th>联系人</th>
              <th>状态</th>
              <th>负责人</th>
              <th>来源</th>
              <th>下次跟进</th>
              <th>预计金额（万元）</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in manager.leads.items" :key="item.id">
              <td class="check-cell">
                <input
                  type="checkbox"
                  :checked="selectedIds.includes(String(item.id))"
                  :aria-label="`选择${item.title}`"
                  @change="toggleSelection(item.id)"
                />
              </td>
              <td>
                <button class="lead-primary-cell" type="button" @click="openLead(item)">
                  <strong>{{ item.title }}</strong>
                  <span>{{ item.companyName || '未关联客户' }}</span>
                </button>
              </td>
              <td>{{ item.contactName || '—' }}</td>
              <td><StatusPill :tone="statusTone(item.status)">{{ statusLabel(item.status) }}</StatusPill></td>
              <td>{{ item.ownerName || '待分配' }}</td>
              <td>{{ item.sourceChannel || '—' }}</td>
              <td :class="{ overdue: dateTime(item.nextFollowupAt) !== '—' && Date.parse(item.nextFollowupAt) < Date.now() }">
                {{ dateOnly(item.nextFollowupAt) }}
              </td>
              <td>{{ item.estimatedAmountHidden ? '无金额权限' : (item.estimatedAmountFen == null ? '—' : moneyFenWan(item.estimatedAmountFen)) }}</td>
              <td>
                <div class="lead-row-actions">
                  <button type="button" @click="openLead(item); detailTab = 'activities'">跟进</button>
                  <button type="button" :disabled="!canManageLead(item)" @click="openLead(item); openTransfer('single')">转交</button>
                  <button type="button" @click="openLead(item); detailTab = 'conversion'">转换</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <footer class="lead-pager">
        <span>共 {{ manager.leads.total }} 条</span>
        <div>
          <button type="button" :disabled="manager.leads.page <= 1" @click="goPage(manager.leads.page - 1)">上一页</button>
          <span>{{ manager.leads.page }} / {{ manager.leads.pageCount }}</span>
          <button type="button" :disabled="manager.leads.page >= manager.leads.pageCount" @click="goPage(manager.leads.page + 1)">下一页</button>
        </div>
      </footer>
    </template>
  </section>

  <Teleport to="body">
    <div v-if="createOpen" class="lead-overlay" @mousedown.self="createOpen = false">
      <section class="lead-dialog lead-create-dialog" role="dialog" aria-modal="true">
        <header>
          <div><p>独立线索</p><h2>记录新线索</h2></div>
          <button class="icon-button" type="button" aria-label="关闭" @click="createOpen = false"><AppIcon name="close" /></button>
        </header>
        <div class="lead-form-grid">
          <label class="wide">线索标题 *<input v-model="createForm.title" placeholder="例如：怀化学院食堂视觉检测" /></label>
          <label>客户名称
            <select v-model="createForm.companyName">
              <option value="">请选择客户</option>
              <option v-for="company in companies" :key="company.id" :value="company.name">{{ company.name }}</option>
            </select>
          </label>
          <label>联系人<input v-model="createForm.contactName" /></label>
          <label>联系电话<input v-model="createForm.contactPhone" inputmode="tel" /></label>
          <label>联系邮箱<input v-model="createForm.contactEmail" inputmode="email" /></label>
          <label>来源渠道<input v-model="createForm.sourceChannel" placeholder="企业微信、电话、转介绍" /></label>
          <label>优先级<input v-model="createForm.priority" placeholder="高 / 中 / 低" /></label>
          <label>预计金额（万元）<input v-model="createForm.estimatedAmountYuan" inputmode="decimal" placeholder="0.00" /></label>
          <label>预计成交日<input v-model="createForm.expectedCloseDate" type="date" /></label>
          <label>下次跟进<input v-model="createForm.nextFollowupAt" type="date" /></label>
          <label class="wide">需求摘要<textarea v-model="createForm.requirement" rows="3" placeholder="客户要解决什么问题" /></label>
          <label class="wide">原始消息<textarea v-model="createForm.sourceMessage" rows="4" placeholder="粘贴企业微信、电话记录或转介绍原文" /></label>
        </div>
        <div v-if="createError" class="inline-alert"><AppIcon name="alert" :size="16" /><span>{{ createError }}</span></div>
        <footer>
          <button class="button ghost" type="button" @click="createOpen = false">取消</button>
          <button class="button primary" type="button" :disabled="createBusy" @click="createLeadRecord">{{ createBusy ? '保存中…' : '确认记录' }}</button>
        </footer>
      </section>
    </div>
  </Teleport>

  <Teleport to="body">
    <div v-if="detailOpen" class="lead-overlay lead-detail-overlay" :class="{ mobile: mobile }">
      <section class="lead-detail-panel" role="dialog" aria-modal="true">
        <header class="lead-detail-head">
          <div>
            <p>线索详情</p>
            <h2>{{ lead?.title || (manager.detailLoading.value ? '正在读取…' : '线索') }}</h2>
            <span v-if="lead">{{ lead.companyName || '未关联客户' }} · {{ lead.ownerName || '待分配' }}</span>
          </div>
          <div class="lead-detail-head-actions">
            <StatusPill v-if="lead" :tone="statusTone(lead.status)">{{ statusLabel(lead.status) }}</StatusPill>
            <button class="icon-button" type="button" aria-label="关闭" @click="closeLead"><AppIcon name="close" /></button>
          </div>
        </header>

        <StateBlock
          v-if="manager.detailError.value"
          tone="error"
          title="线索详情读取失败"
          :description="manager.detailError.value"
          action-label="重试"
          @action="openLead(lead?.id)"
        />
        <StateBlock v-else-if="manager.detailLoading.value || !lead" tone="loading" title="正在读取线索详情" />
        <template v-else>
          <nav class="lead-detail-tabs" aria-label="线索详情页签">
            <button
              v-for="tab in detailTabs"
              :key="tab.key"
              type="button"
              :class="{ active: detailTab === tab.key }"
              @click="detailTab = tab.key"
            >{{ tab.label }}</button>
          </nav>

          <div v-if="actionError" class="inline-alert"><AppIcon name="alert" :size="16" /><span>{{ actionError }}</span></div>
          <div v-if="actionMessage" class="inline-alert success"><AppIcon name="check" :size="16" /><span>{{ actionMessage }}</span></div>

          <div class="lead-detail-body">
            <section v-if="detailTab === 'overview'" class="lead-detail-section">
              <div class="lead-summary-grid">
                <div><small>联系人</small><strong>{{ lead.contactName || '未填写' }}</strong><span>{{ lead.contactPhone || lead.contactEmail || '暂无联系方式' }}</span></div>
                <div><small>来源</small><strong>{{ lead.sourceChannel || '未填写' }}</strong><span>{{ dateTime(lead.createdAt) }}</span></div>
                <div><small>预计金额</small><strong>{{ lead.estimatedAmountHidden ? '无权限查看' : (lead.estimatedAmountFen == null ? '未填写' : moneyFenWan(lead.estimatedAmountFen)) }}</strong><span>{{ dateOnly(lead.expectedCloseDate) }}</span></div>
                <div><small>下次跟进</small><strong>{{ dateOnly(lead.nextFollowupAt) }}</strong><span>负责人 {{ lead.ownerName || '待分配' }}</span></div>
              </div>
              <div v-if="lead.requirement" class="lead-requirement">
                <h3>客户需求</h3>
                <p>{{ lead.requirement }}</p>
              </div>
              <div v-if="lead.sourceMessage" class="lead-source-message">
                <h3>原始线索内容</h3>
                <p>{{ lead.sourceMessage }}</p>
              </div>

              <div v-if="editing" class="lead-edit-form">
                <div class="lead-form-grid">
                  <label class="wide">标题 *<input v-model="editForm.title" /></label>
                  <label>客户<input v-model="editForm.companyName" /></label>
                  <label>联系人<input v-model="editForm.contactName" /></label>
                  <label>电话<input v-model="editForm.contactPhone" /></label>
                  <label>邮箱<input v-model="editForm.contactEmail" /></label>
                  <label>来源<input v-model="editForm.sourceChannel" /></label>
                  <label>优先级<input v-model="editForm.priority" /></label>
                  <label>线索状态
                    <select v-model="editForm.status" :disabled="lead.status === 'CONVERTED'">
                      <option value="NEW">新线索</option>
                      <option value="CONTACTED">已联系</option>
                      <option value="QUALIFIED">已确认</option>
                      <option value="VOID">已作废</option>
                    </select>
                  </label>
                  <label>预计金额（万元）<input v-model="editForm.estimatedAmountYuan" inputmode="decimal" /></label>
                  <label>预计成交日<input v-model="editForm.expectedCloseDate" type="date" /></label>
                  <label>下次跟进<input v-model="editForm.nextFollowupAt" type="date" /></label>
                  <label class="wide">需求摘要<textarea v-model="editForm.requirement" rows="4" /></label>
                </div>
                <div class="lead-inline-actions">
                  <button class="button ghost" type="button" @click="editing = false">取消</button>
                  <button class="button primary" type="button" :disabled="actionBusy" @click="saveLeadDetails">{{ actionBusy ? '保存中…' : '保存资料' }}</button>
                </div>
              </div>
            </section>

            <section v-else-if="detailTab === 'activities'" class="lead-detail-section">
              <div class="lead-section-title">
                <div><h3>跟进记录</h3><p>原始来源和每次跟进独立保留。</p></div>
                <StatusPill tone="neutral">{{ lead.activities?.length || 0 }} 条</StatusPill>
              </div>
              <div class="lead-compose">
                <textarea v-model="followupText" rows="3" placeholder="记录本次沟通结果、客户反馈和下一步" />
                <button class="button primary" type="button" :disabled="actionBusy" @click="addFollowupRecord">保存跟进</button>
              </div>
              <div v-if="lead.activities?.length" class="lead-timeline">
                <article v-for="item in [...lead.activities].reverse()" :key="item.id">
                  <span class="timeline-dot" />
                  <div>
                    <header><strong>{{ item.actorName || personName(item.actorUserid) }}</strong><time>{{ dateTime(item.occurredAt) }}</time></header>
                    <p>{{ item.content }}</p>
                    <small>{{ item.type }}<span v-if="item.sourceChannel"> · {{ item.sourceChannel }}</span></small>
                  </div>
                </article>
              </div>
              <StateBlock v-else title="暂无跟进记录" description="记录第一次沟通后，内容会按时间保留。" />
            </section>

            <section v-else-if="detailTab === 'plans'" class="lead-detail-section">
              <div class="lead-section-title">
                <div><h3>跟进计划</h3><p>计划和跟进文本分开保存，完成后保留结果。</p></div>
                <button class="button secondary compact" type="button" @click="openPlanCreate">新建计划</button>
              </div>
              <div v-if="manager.plansError.value" class="inline-alert"><AppIcon name="alert" :size="16" /><span>{{ manager.plansError.value }}</span></div>
              <div v-if="planOpen" class="lead-compose lead-plan-compose">
                <label>标题<input v-model="planForm.title" /></label>
                <label>提醒时间<input v-model="planForm.remindAt" type="datetime-local" /></label>
                <label>说明<textarea v-model="planForm.description" rows="2" /></label>
                <div v-if="planError" class="inline-alert">{{ planError }}</div>
                <div class="lead-inline-actions">
                  <button class="button ghost" type="button" @click="planOpen = false">取消</button>
                  <button class="button primary" type="button" :disabled="planBusy" @click="createPlanRecord">保存计划</button>
                </div>
              </div>
              <div v-if="activePlans.length" class="lead-plan-list">
                <article v-for="plan in activePlans" :key="plan.id">
                  <div>
                    <StatusPill tone="warning">{{ planStatusLabel(plan.status) }}</StatusPill>
                    <h4>{{ plan.title }}</h4>
                    <p>{{ plan.description || '无补充说明' }}</p>
                    <small>{{ dateTime(plan.remindAt) }} · {{ plan.ownerName || personName(plan.ownerUserId) }}</small>
                  </div>
                  <button class="button secondary compact" type="button" @click="completingPlanId = plan.id; planResultText = ''; planError = ''">完成</button>
                  <div v-if="completingPlanId === plan.id" class="lead-compose wide-row">
                    <textarea v-model="planResultText" rows="2" placeholder="填写实际完成结果 *" />
                    <button class="button primary compact" type="button" :disabled="planBusy" @click="completePlan(plan)">确认完成</button>
                  </div>
                </article>
              </div>
              <StateBlock v-else title="暂无进行中的计划" description="新建提醒后，会出现在今天、逾期或未来计划中。" />
              <details v-if="completedPlans.length" class="lead-history-disclosure">
                <summary>查看已完成和已取消计划（{{ completedPlans.length }}）</summary>
                <div class="lead-plan-list compact">
                  <article v-for="plan in completedPlans" :key="plan.id">
                    <div><strong>{{ plan.title }}</strong><p>{{ plan.completionResult || plan.cancelReason || '无办理结果' }}</p></div>
                    <StatusPill tone="neutral">{{ planStatusLabel(plan.status) }}</StatusPill>
                  </article>
                </div>
              </details>
            </section>

            <section v-else-if="detailTab === 'relations'" class="lead-detail-section">
              <div class="lead-section-title">
                <div><h3>负责人</h3><p>转交会校验接收人认证状态并写入负责人历史。</p></div>
                <button class="button secondary compact" type="button" :disabled="!canManageLead(lead)" @click="openTransfer('single')">转交负责人</button>
              </div>
              <div class="lead-owner-current">
                <span class="lead-avatar">{{ (lead.ownerName || '待').slice(0, 1) }}</span>
                <div><strong>{{ lead.ownerName || personName(lead.ownerUserid) }}</strong><p v-if="!lead.ownerUserid">未绑定账号</p></div>
              </div>
              <div v-if="lead.ownerHistory?.length" class="lead-timeline">
                <article v-for="item in [...lead.ownerHistory].reverse()" :key="item.id">
                  <span class="timeline-dot" />
                  <div>
                    <header><strong>{{ item.fromOwnerName || personName(item.fromOwnerUserid) || '待分配' }} → {{ item.toOwnerName || personName(item.toOwnerUserid) }}</strong><time>{{ dateTime(item.createdAt) }}</time></header>
                    <p>{{ item.reason || '负责人调整' }}</p>
                  </div>
                </article>
              </div>
              <StateBlock v-else title="暂无负责人变更" description="线索转交后，原负责人、接收人和原因会保留在这里。" />
            </section>

            <section v-else-if="detailTab === 'conversion'" class="lead-detail-section">
              <div class="lead-section-title">
                <div><h3>资格转换</h3><p>明确选择已有对象或新建对象，同名候选不会自动选中。</p></div>
                <StatusPill v-if="lead.converted" tone="green">已转换</StatusPill>
              </div>
              <div v-if="lead.converted" class="lead-conversion-result">
                <div><small>客户</small><strong>{{ lead.conversion?.customerName || (lead.conversion?.customerId ? '已关联客户' : '—') }}</strong></div>
                <div><small>联系人</small><strong>{{ lead.conversion?.contactName || (lead.conversion?.contactId ? '已关联联系人' : '—') }}</strong></div>
                <div><small>商机</small><strong>{{ lead.conversion?.opportunityName || (lead.conversion?.opportunityId ? '已创建商机' : '—') }}</strong></div>
              </div>
              <div v-else class="lead-conversion-form">
                <fieldset>
                  <legend>客户处理</legend>
                  <label><input v-model="conversionForm.customerMode" value="new" type="radio" @change="conversionChanged" /> 新建客户</label>
                  <label><input v-model="conversionForm.customerMode" value="existing" type="radio" @change="conversionChanged" /> 关联已有客户</label>
                </fieldset>
                <label v-if="conversionForm.customerMode === 'new'">客户名称 *<input v-model="conversionForm.customerName" @input="conversionChanged" /></label>
                <div v-else class="lead-customer-search">
                  <label>查找已有客户<input v-model="customerSearch" placeholder="输入客户全称或名称片段" /></label>
                  <label>已选客户<input :value="conversionForm.customerName || '请从下方选择客户'" readonly /></label>
                  <div v-if="customerSearchBusy">正在查询…</div>
                  <button
                    v-for="item in customerResults"
                    :key="item.id"
                    type="button"
                    :class="{ selected: conversionForm.customerId === item.id }"
                    @click="conversionForm.customerId = item.id; conversionForm.customerName = item.name; conversionChanged()"
                  >
                    <strong>{{ item.name }}</strong>
                  </button>
                </div>
                <fieldset>
                  <legend>联系人处理</legend>
                  <label><input v-model="conversionForm.contactMode" value="none" type="radio" @change="conversionChanged" /> 不创建</label>
                  <label><input v-model="conversionForm.contactMode" value="new" type="radio" @change="conversionChanged" /> 新建联系人</label>
                  <label v-if="conversionForm.customerMode === 'existing'"><input v-model="conversionForm.contactMode" value="existing" type="radio" @change="conversionChanged" /> 关联已有联系人</label>
                </fieldset>
                <div v-if="conversionForm.contactMode === 'new'" class="lead-form-grid">
                  <label>联系人姓名<input v-model="conversionForm.contactName" @input="conversionChanged" /></label>
                  <label>职位<input v-model="conversionForm.contactJobTitle" @input="conversionChanged" /></label>
                </div>
                <label v-if="conversionForm.contactMode === 'existing'">联系人<input :value="conversionForm.contactName || '请从预览候选中选择联系人'" readonly /></label>
                <label class="lead-check-row"><input v-model="conversionForm.createOpportunity" type="checkbox" @change="conversionChanged" /> 同时创建商机</label>
                <div v-if="conversionForm.createOpportunity" class="lead-form-grid">
                  <label class="wide">商机名称<input v-model="conversionForm.opportunityName" @input="conversionChanged" /></label>
                  <label>预计金额（万元）<input v-model="conversionForm.opportunityAmountYuan" inputmode="decimal" @input="conversionChanged" /></label>
                  <label>预计成交日<input v-model="conversionForm.expectedCloseDate" type="date" @input="conversionChanged" /></label>
                  <label>初始阶段
                    <select v-model="conversionForm.opportunityStage" @change="conversionChanged">
                      <option value="LEAD">线索</option>
                      <option value="CONTACTED">初步对接</option>
                      <option value="QUALIFIED">需求确认</option>
                      <option value="PROPOSAL">方案阶段</option>
                      <option value="NEGOTIATION">商务谈判</option>
                    </select>
                  </label>
                  <label class="lead-check-row"><input v-model="conversionForm.preserveSourceAsFollowup" type="checkbox" @change="conversionChanged" /> 把原始需求写入商机跟进</label>
                </div>
                <div class="lead-inline-actions">
                  <button class="button secondary" type="button" :disabled="conversionBusy" @click="runConversionPreview">{{ conversionBusy ? '预检中…' : '预览影响' }}</button>
                  <button class="button primary" type="button" :disabled="conversionBusy || !conversionPreview?.canConfirm" @click="runConversion">确认转换</button>
                  <button v-if="conversionResult" class="button ghost" type="button" :disabled="conversionBusy" @click="queryConversionResult">查询本次结果</button>
                </div>
                <div v-if="conversionError" class="inline-alert"><AppIcon name="alert" :size="16" /><span>{{ conversionError }}</span></div>
                <div v-if="conversionPreview" class="lead-conversion-preview">
                  <div class="lead-preview-impact">
                    <span>{{ conversionPreview.impact?.createCustomer ? '新建客户' : '关联客户' }}</span>
                    <span>{{ conversionPreview.impact?.createContact ? '新建联系人' : conversionPreview.impact?.reuseContact ? '关联联系人' : '不建联系人' }}</span>
                    <span>{{ conversionPreview.impact?.createOpportunity ? '创建商机' : '不建商机' }}</span>
                    <span>{{ conversionPreview.impact?.preserveSourceAsFollowup ? '保留原始跟进' : '不写商机跟进' }}</span>
                  </div>
                  <div v-for="blocker in conversionPreview.blockers || []" :key="blocker.code" class="lead-blocker">
                    <strong>{{ blocker.message }}</strong>
                    <button v-for="candidate in blocker.candidates || []" :key="candidate.id" type="button" @click="blocker.code.startsWith('CONTACT_') ? chooseContactCandidate(candidate) : chooseCustomerCandidate(candidate)">
                      {{ candidate.name }}
                    </button>
                  </div>
                  <StatusPill :tone="conversionPreview.canConfirm ? 'green' : 'warning'">
                    {{ conversionPreview.canConfirm ? '预检通过，可确认转换' : '需要处理阻断项' }}
                  </StatusPill>
                </div>
                <div v-if="conversionResult" class="lead-conversion-result">
                  <div><small>执行状态</small><strong>{{ conversionResult.status || (conversionResult.ok ? 'SUCCEEDED' : 'UNKNOWN') }}</strong></div>
                  <div><small>客户</small><strong>{{ conversionResult.customerName || (conversionResult.customerId || conversionResult.conversation?.customerId ? '已关联客户' : '—') }}</strong></div>
                  <div><small>联系人</small><strong>{{ conversionResult.contactName || (conversionResult.contactId || conversionResult.conversation?.contactId ? '已关联联系人' : '—') }}</strong></div>
                  <div><small>商机</small><strong>{{ conversionResult.opportunityName || (conversionResult.opportunityId || conversionResult.conversation?.opportunityId ? '已创建商机' : '—') }}</strong></div>
                </div>
              </div>
            </section>

            <section v-else class="lead-detail-section">
              <div class="lead-section-title"><div><h3>变更记录</h3><p>字段、负责人和转换操作按时间追溯。</p></div></div>
              <div v-if="lead.changes?.length" class="lead-timeline">
                <article v-for="item in [...lead.changes].reverse()" :key="item.id">
                  <span class="timeline-dot" />
                  <div>
                    <header><strong>{{ item.type }}</strong><time>{{ dateTime(item.createdAt) }}</time></header>
                    <pre>{{ JSON.stringify(item.diff, null, 2) }}</pre>
                  </div>
                </article>
              </div>
              <StateBlock v-else title="暂无变更记录" description="编辑、转交和转换后会产生可追溯记录。" />
              <div class="lead-section-title spaced"><div><h3>转换记录</h3><p>失败、部分成功和成功均保留。</p></div></div>
              <div v-if="lead.conversions?.length" class="lead-conversion-list">
                <article v-for="item in lead.conversions" :key="item.id">
                  <StatusPill :tone="item.status === 'SUCCEEDED' ? 'green' : item.status === 'FAILED' ? 'red' : 'warning'">{{ item.status }}</StatusPill>
                  <div><strong>{{ item.id }}</strong><p>客户 {{ item.customerId || '—' }} · 联系人 {{ item.contactId || '—' }} · 商机 {{ item.opportunityId || '—' }}</p></div>
                  <time>{{ dateTime(item.updatedAt) }}</time>
                </article>
              </div>
              <StateBlock v-else title="暂无转换记录" description="转换预检不会写正式对象，确认后才会记录。" />
            </section>
          </div>
        </template>

        <footer class="lead-detail-footer">
          <template v-if="lead">
            <button v-if="detailTab === 'overview' && !editing" class="button secondary" type="button" @click="editing = true">编辑资料</button>
            <button v-if="detailTab === 'activities'" class="button secondary" type="button" @click="followupText && addFollowupRecord()">快速保存跟进</button>
            <button v-if="detailTab === 'plans'" class="button secondary" type="button" @click="openPlanCreate">新建计划</button>
            <button v-if="detailTab === 'conversion' && !lead.converted" class="button primary" type="button" @click="runConversionPreview">重新预检</button>
            <button class="button primary" type="button" @click="closeLead">关闭</button>
          </template>
        </footer>
      </section>
    </div>
  </Teleport>

  <Teleport to="body">
    <div v-if="transferOpen" class="lead-overlay" @mousedown.self="transferOpen = false">
      <section class="lead-dialog lead-transfer-dialog" role="dialog" aria-modal="true">
        <header>
          <div><p>负责人变更</p><h2>{{ transferMode === 'batch' ? `批量转交 ${remainingSelection} 条线索` : '转交线索' }}</h2></div>
          <button class="icon-button" type="button" aria-label="关闭" @click="transferOpen = false"><AppIcon name="close" /></button>
        </header>
        <div v-if="transferMode === 'batch' && transferBusy && !transferPreview.length" class="lead-loading-line">正在逐条预检对象和权限…</div>
        <div v-if="transferMode === 'batch' && transferPreview.length" class="lead-transfer-preview">
          <article v-for="item in transferPreview" :key="item.id">
            <div><strong>{{ item.title }}</strong><small>{{ item.ownerName || '待分配' }} · {{ statusLabel(item.status) }}</small></div>
            <StatusPill :tone="item.eligible ? 'green' : 'red'">{{ item.eligible ? '可转交' : item.reason }}</StatusPill>
          </article>
        </div>
        <div class="lead-form-grid">
          <label class="wide">接收负责人 *
            <select v-if="people.length" v-model="transferTarget">
              <option value="">请选择已认证人员</option>
              <option v-for="person in people" :key="person.userid" :value="person.userid">{{ person.name || '未命名成员' }} · {{ person.dept || person.role || '' }}</option>
            </select>
            <input v-else v-model="transferTarget" placeholder="输入已认证用户 ID" />
          </label>
          <label class="wide">转交原因<textarea v-model="transferReason" rows="3" /></label>
        </div>
        <div v-if="transferError" class="inline-alert"><AppIcon name="alert" :size="16" /><span>{{ transferError }}</span></div>
        <div v-if="transferResults.length" class="lead-transfer-results">
          <article v-for="item in transferResults" :key="item.id">
            <strong>{{ item.id }}</strong>
            <StatusPill :tone="item.status === 'FAILED' ? 'red' : item.status === 'NOOP' ? 'neutral' : 'green'">{{ item.status }}</StatusPill>
            <span>{{ item.message }}</span>
          </article>
        </div>
        <footer>
          <button class="button ghost" type="button" @click="transferOpen = false">关闭</button>
          <button class="button primary" type="button" :disabled="transferBusy" @click="submitTransfer">{{ transferBusy ? '办理中…' : '确认转交' }}</button>
        </footer>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.lead-workspace {
  display: grid;
  gap: 16px;
  min-width: 0;
}

.lead-hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  min-height: 150px;
  padding: 26px 30px;
  overflow: hidden;
  border-radius: 14px;
  background:
    linear-gradient(120deg, rgba(17, 75, 58, 0.98), rgba(27, 94, 72, 0.94)),
    radial-gradient(circle at 88% 10%, rgba(208, 165, 78, 0.45), transparent 38%);
  color: #f7f2e6;
  box-shadow: 0 18px 45px rgba(22, 67, 53, 0.18);
}

.lead-hero p,
.lead-dialog header p,
.lead-detail-head p {
  margin: 0 0 5px;
  color: #d7b76c;
  font-size: 11px;
  font-weight: 750;
  letter-spacing: 0.11em;
}

.lead-hero h2 {
  margin: 0;
  font: 700 clamp(24px, 2.4vw, 38px)/1.12 "Noto Serif SC", "Songti SC", serif;
  letter-spacing: -0.025em;
}

.lead-hero > div > span {
  display: block;
  max-width: 680px;
  margin-top: 11px;
  color: rgba(247, 242, 230, 0.76);
  font-size: 13px;
  line-height: 1.65;
}

.lead-hero-actions {
  display: grid;
  justify-items: end;
  gap: 13px;
  flex: none;
}

.lead-total {
  color: rgba(247, 242, 230, 0.72);
  font-size: 12px;
}

.lead-total strong {
  margin-right: 3px;
  color: #fff;
  font-size: 25px;
}

.lead-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 15px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  box-shadow: var(--shadow-sm);
}

.lead-tabs {
  display: flex;
  gap: 5px;
}

.lead-tabs button,
.lead-row-actions button,
.lead-card-actions button,
.lead-pager button {
  border: 0;
  background: transparent;
  color: var(--text-soft);
  cursor: pointer;
  font-size: 12px;
  font-weight: 650;
}

.lead-tabs button {
  min-height: 34px;
  padding: 0 13px;
  border-radius: 7px;
}

.lead-tabs button.active {
  background: #e9f3ef;
  color: #17634c;
}

.lead-tools {
  display: flex;
  align-items: center;
  gap: 8px;
}

.lead-tools label {
  display: flex;
  align-items: center;
  gap: 7px;
  width: min(320px, 28vw);
  height: 36px;
  padding: 0 11px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--surface-subtle);
  color: var(--text-faint);
}

.lead-tools input {
  min-width: 0;
  width: 100%;
  border: 0;
  outline: 0;
  background: transparent;
}

.lead-tools select,
.lead-form-grid input,
.lead-form-grid select,
.lead-form-grid textarea,
.lead-conversion-form > label input,
.lead-customer-search input,
.lead-compose label input,
.lead-compose label textarea {
  width: 100%;
  min-height: 38px;
  padding: 8px 10px;
  border: 1px solid var(--line-strong);
  border-radius: 7px;
  background: #fff;
  color: var(--text);
}

.lead-tools > select {
  width: auto;
}

.lead-view-button {
  min-height: 36px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: #fff;
  color: var(--text-soft);
  cursor: pointer;
  font-size: 12px;
  font-weight: 650;
  white-space: nowrap;
}

.lead-view-button.danger {
  color: #b83f4d;
}

.lead-saved-view-editor {
  display: grid;
  grid-template-columns: minmax(220px, 330px) minmax(0, 1fr) auto;
  align-items: end;
  gap: 12px;
  padding: 13px 14px;
  border: 1px solid #cddac7;
  border-radius: 9px;
  background: #f7fbf4;
}

.lead-saved-view-editor label {
  display: grid;
  gap: 5px;
  color: var(--text-soft);
  font-size: 11px;
  font-weight: 650;
}

.lead-saved-view-editor input {
  min-height: 36px;
  padding: 7px 9px;
  border: 1px solid var(--line-strong);
  border-radius: 7px;
}

.lead-saved-view-editor > span {
  color: var(--text-soft);
  font-size: 11px;
  line-height: 1.5;
}

.lead-saved-view-editor > div {
  display: flex;
  gap: 7px;
}

.lead-saved-view-editor > div button {
  min-height: 34px;
  padding: 0 11px;
  border: 1px solid var(--line-strong);
  border-radius: 7px;
  background: #fff;
  cursor: pointer;
  font-size: 12px;
  font-weight: 650;
}

.lead-saved-view-editor > div button:last-child {
  border-color: #2d8167;
  background: #2d8167;
  color: #fff;
}

.lead-saved-view-editor > small {
  grid-column: 1 / -1;
  color: #b83f4d;
}

.lead-selection-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 9px 14px;
  border: 1px solid #bcdccd;
  border-radius: 8px;
  background: #eef8f3;
  color: #17634c;
  font-size: 12px;
}

.lead-selection-bar button {
  border: 0;
  background: transparent;
  color: #17634c;
  cursor: pointer;
  font-weight: 700;
}

.lead-selection-bar button:last-child {
  margin-left: auto;
}

.lead-table-wrap {
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
}

.lead-table {
  width: 100%;
  min-width: 1120px;
  border-collapse: collapse;
}

.lead-table th,
.lead-table td {
  padding: 12px 13px;
  border-bottom: 1px solid var(--line);
  text-align: left;
  vertical-align: middle;
  font-size: 12px;
}

.lead-table th {
  background: #f7f9fc;
  color: var(--text-soft);
  font-weight: 650;
  white-space: nowrap;
}

.lead-table tbody tr:last-child td {
  border-bottom: 0;
}

.lead-table tbody tr:hover {
  background: #fbfcfe;
}

.lead-table .check-cell {
  width: 42px;
  text-align: center;
}

.lead-primary-cell {
  display: grid;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.lead-primary-cell strong {
  color: var(--text);
  font-size: 13px;
}

.lead-primary-cell span,
.lead-card p,
.lead-card small {
  color: var(--text-soft);
}

.lead-row-actions {
  display: flex;
  gap: 8px;
  white-space: nowrap;
}

.lead-row-actions button {
  padding: 3px 0;
  color: var(--blue);
}

.lead-row-actions button:disabled {
  color: var(--text-faint);
  cursor: not-allowed;
}

.overdue {
  color: #b83f4d !important;
}

.lead-pager {
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: var(--text-soft);
  font-size: 12px;
}

.lead-pager > div {
  display: flex;
  align-items: center;
  gap: 10px;
}

.lead-pager button {
  min-height: 32px;
  padding: 0 11px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: #fff;
}

.lead-pager button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.lead-card-list {
  display: grid;
  gap: 11px;
}

.lead-card {
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: #fff;
  box-shadow: var(--shadow-sm);
}

.lead-card-main {
  display: grid;
  width: 100%;
  gap: 10px;
  padding: 16px;
  border: 0;
  background: transparent;
  text-align: left;
}

.lead-card-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.lead-title {
  font-size: 15px;
  font-weight: 750;
}

.lead-card p {
  margin: 0;
  font-size: 12px;
}

.lead-card-facts {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.lead-card-facts span {
  padding: 9px 10px;
  border-radius: 8px;
  background: #f7f9fc;
  color: var(--text-faint);
  font-size: 11px;
}

.lead-card-facts b {
  display: block;
  margin-top: 3px;
  color: var(--text);
  font-size: 12px;
}

.lead-card-actions {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  border-top: 1px solid var(--line);
}

.lead-card-actions button {
  min-height: 42px;
  border-right: 1px solid var(--line);
  color: var(--blue);
}

.lead-card-actions button:last-child {
  border-right: 0;
}

.lead-card-actions button:disabled {
  color: var(--text-faint);
}

.lead-overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgba(23, 35, 48, 0.52);
  backdrop-filter: blur(4px);
}

.lead-detail-overlay {
  justify-items: end;
  padding: 0;
}

.lead-dialog,
.lead-detail-panel {
  display: flex;
  flex-direction: column;
  max-height: min(90vh, 920px);
  overflow: hidden;
  border: 1px solid rgba(255, 255, 255, 0.45);
  border-radius: 14px;
  background: #fff;
  box-shadow: 0 28px 80px rgba(10, 24, 35, 0.28);
}

.lead-dialog {
  width: min(760px, calc(100vw - 32px));
}

.lead-create-dialog {
  width: min(820px, calc(100vw - 32px));
}

.lead-detail-panel {
  width: min(900px, 78vw);
  height: 100vh;
  max-height: 100vh;
  border-radius: 0;
}

.lead-dialog > header,
.lead-detail-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 20px 22px;
  border-bottom: 1px solid var(--line);
}

.lead-dialog h2,
.lead-detail-head h2 {
  margin: 0;
  font: 750 24px/1.2 "Noto Serif SC", "Songti SC", serif;
}

.lead-detail-head > div > span {
  display: block;
  margin-top: 6px;
  color: var(--text-soft);
  font-size: 12px;
}

.lead-detail-head-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.lead-dialog > footer,
.lead-detail-footer {
  display: flex;
  justify-content: flex-end;
  gap: 9px;
  padding: 14px 20px;
  border-top: 1px solid var(--line);
  background: #fbfcfe;
}

.lead-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 13px;
  overflow: auto;
  padding: 20px 22px;
}

.lead-form-grid label,
.lead-compose label,
.lead-conversion-form > label {
  display: grid;
  gap: 6px;
  color: var(--text-soft);
  font-size: 12px;
  font-weight: 650;
}

.lead-form-grid .wide,
.lead-dialog .inline-alert {
  grid-column: 1 / -1;
}

.lead-form-grid textarea,
.lead-compose textarea,
.lead-compose label textarea {
  resize: vertical;
}

.lead-dialog > .inline-alert {
  margin: 0 22px 14px;
}

.lead-detail-tabs {
  display: flex;
  gap: 4px;
  overflow: auto;
  padding: 10px 18px;
  border-bottom: 1px solid var(--line);
  background: #fff;
}

.lead-detail-tabs button {
  flex: none;
  min-height: 34px;
  padding: 0 12px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-soft);
  cursor: pointer;
  font-size: 12px;
  font-weight: 650;
}

.lead-detail-tabs button.active {
  background: #edf4f1;
  color: #17634c;
}

.lead-detail-body {
  flex: 1;
  overflow: auto;
  padding: 20px 22px 30px;
  background: #fbfcfe;
}

.lead-detail-section {
  display: grid;
  gap: 19px;
}

.lead-summary-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: #fff;
}

.lead-summary-grid > div {
  display: grid;
  gap: 5px;
  min-height: 94px;
  padding: 16px;
  border-right: 1px solid var(--line);
}

.lead-summary-grid > div:last-child {
  border-right: 0;
}

.lead-summary-grid small,
.lead-conversion-result small {
  color: var(--text-faint);
  font-size: 11px;
}

.lead-summary-grid strong,
.lead-conversion-result strong {
  word-break: break-word;
}

.lead-summary-grid span {
  color: var(--text-soft);
  font-size: 11px;
}

.lead-requirement,
.lead-source-message,
.lead-edit-form,
.lead-compose,
.lead-conversion-form,
.lead-conversion-preview,
.lead-conversion-result,
.lead-owner-current {
  padding: 17px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: #fff;
}

.lead-requirement h3,
.lead-source-message h3,
.lead-section-title h3 {
  margin: 0;
  font-size: 14px;
}

.lead-requirement p,
.lead-source-message p {
  margin: 8px 0 0;
  color: var(--text-soft);
  line-height: 1.75;
  white-space: pre-wrap;
}

.lead-source-message {
  border-style: dashed;
  background: #f8fafc;
}

.lead-edit-form .lead-form-grid {
  padding: 0;
}

.lead-inline-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 12px;
}

.lead-section-title {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 15px;
}

.lead-section-title p {
  margin: 5px 0 0;
  color: var(--text-soft);
  font-size: 12px;
}

.lead-section-title.spaced {
  margin-top: 24px;
}

.lead-compose {
  display: grid;
  gap: 10px;
}

.lead-compose > textarea {
  width: 100%;
  min-height: 82px;
  padding: 10px;
  border: 1px solid var(--line-strong);
  border-radius: 7px;
}

.lead-compose > button {
  justify-self: end;
}

.lead-timeline {
  display: grid;
  gap: 0;
}

.lead-timeline article {
  position: relative;
  display: grid;
  grid-template-columns: 20px minmax(0, 1fr);
  gap: 9px;
  padding-bottom: 18px;
}

.lead-timeline article::before {
  content: "";
  position: absolute;
  top: 12px;
  bottom: 0;
  left: 5px;
  width: 1px;
  background: var(--line-strong);
}

.lead-timeline article:last-child::before {
  display: none;
}

.timeline-dot {
  position: relative;
  z-index: 1;
  width: 11px;
  height: 11px;
  margin-top: 5px;
  border: 2px solid #fff;
  border-radius: 50%;
  background: #2d8167;
  box-shadow: 0 0 0 1px #83b6a5;
}

.lead-timeline header {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}

.lead-timeline header time,
.lead-timeline small {
  color: var(--text-faint);
  font-size: 11px;
}

.lead-timeline p {
  margin: 7px 0;
  color: var(--text-soft);
  line-height: 1.65;
  white-space: pre-wrap;
}

.lead-timeline pre {
  margin: 6px 0 0;
  padding: 9px;
  overflow: auto;
  border-radius: 7px;
  background: #f4f6f9;
  color: var(--text-soft);
  font: 11px/1.55 "IBM Plex Mono", monospace;
}

.lead-plan-compose {
  margin-top: 10px;
}

.lead-plan-list {
  display: grid;
  gap: 9px;
}

.lead-plan-list article {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 10px;
  padding: 14px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: #fff;
}

.lead-plan-list h4 {
  margin: 8px 0 4px;
}

.lead-plan-list p {
  margin: 0;
  color: var(--text-soft);
  font-size: 12px;
}

.wide-row {
  grid-column: 1 / -1;
}

.lead-history-disclosure {
  margin-top: 8px;
}

.lead-history-disclosure summary {
  cursor: pointer;
  color: var(--text-soft);
  font-size: 12px;
}

.lead-owner-current {
  display: flex;
  align-items: center;
  gap: 12px;
}

.lead-avatar {
  display: grid;
  place-items: center;
  width: 42px;
  height: 42px;
  border-radius: 50%;
  background: #e9f3ef;
  color: #17634c;
  font-weight: 800;
}

.lead-owner-current p {
  margin: 3px 0 0;
  color: var(--text-soft);
  font-size: 11px;
}

.lead-conversion-form {
  display: grid;
  gap: 14px;
}

.lead-conversion-form fieldset {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  margin: 0;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
}

.lead-conversion-form legend {
  padding: 0 6px;
  color: var(--text-soft);
  font-size: 11px;
  font-weight: 700;
}

.lead-conversion-form fieldset label,
.lead-check-row {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--text);
  font-size: 12px;
}

.lead-customer-search {
  display: grid;
  gap: 7px;
  padding: 12px;
  border-radius: 8px;
  background: #f7f9fc;
}

.lead-customer-search > label {
  display: grid;
  gap: 6px;
  color: var(--text-soft);
  font-size: 12px;
  font-weight: 650;
}

.lead-customer-search > button {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 9px 10px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: #fff;
  text-align: left;
  cursor: pointer;
}

.lead-customer-search > button.selected {
  border-color: #63a68e;
  background: #eef8f3;
}

.lead-customer-search small {
  color: var(--text-faint);
  font-size: 10px;
}

.lead-preview-impact {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  margin-bottom: 12px;
}

.lead-preview-impact span {
  padding: 5px 8px;
  border-radius: 999px;
  background: #eef8f3;
  color: #17634c;
  font-size: 11px;
  font-weight: 650;
}

.lead-blocker {
  display: grid;
  gap: 8px;
  margin-bottom: 12px;
  padding: 11px;
  border: 1px solid #edd39e;
  border-radius: 8px;
  background: #fff9ec;
}

.lead-blocker button {
  padding: 8px 10px;
  border: 1px solid #dfc389;
  border-radius: 7px;
  background: #fff;
  text-align: left;
  cursor: pointer;
}

.lead-blocker button small {
  float: right;
  color: var(--text-faint);
}

.lead-conversion-result {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}

.lead-conversion-result > div {
  display: grid;
  gap: 4px;
  padding: 10px;
  border-radius: 8px;
  background: #f7f9fc;
}

.lead-conversion-result strong {
  font-size: 11px;
}

.lead-conversion-list {
  display: grid;
  gap: 8px;
}

.lead-conversion-list article {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 10px;
  align-items: center;
  padding: 11px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: #fff;
}

.lead-conversion-list p {
  margin: 4px 0 0;
  color: var(--text-soft);
  font-size: 11px;
}

.lead-conversion-list time {
  color: var(--text-faint);
  font-size: 10px;
}

.lead-transfer-preview,
.lead-transfer-results {
  display: grid;
  gap: 7px;
  max-height: 250px;
  overflow: auto;
  padding: 16px 22px 0;
}

.lead-transfer-preview article,
.lead-transfer-results article {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 10px;
  align-items: center;
  padding: 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
}

.lead-transfer-preview small {
  display: block;
  margin-top: 3px;
  color: var(--text-soft);
}

.lead-transfer-results article {
  grid-template-columns: minmax(0, 1fr) auto minmax(140px, auto);
}

.lead-loading-line {
  padding: 15px 22px 0;
  color: var(--text-soft);
  font-size: 12px;
}

.inline-alert.success {
  border-color: #b9ddce;
  background: #eef8f3;
  color: #17634c;
}

@media (max-width: 980px) {
  .lead-toolbar {
    align-items: flex-start;
    flex-direction: column;
  }

  .lead-tools {
    width: 100%;
  }

  .lead-tools label {
    width: auto;
    flex: 1;
  }

  .lead-summary-grid,
  .lead-conversion-result {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .lead-summary-grid > div:nth-child(2) {
    border-right: 0;
  }
}

@media (max-width: 640px) {
  .is-mobile {
    gap: 12px;
  }

  .lead-hero {
    min-height: 0;
    padding: 19px 18px;
    align-items: flex-start;
    flex-direction: column;
    gap: 16px;
  }

  .lead-hero h2 {
    font-size: 25px;
  }

  .lead-hero-actions {
    width: 100%;
    grid-template-columns: 1fr auto;
    align-items: center;
  }

  .lead-toolbar {
    padding: 10px;
    gap: 9px;
  }

  .lead-tabs {
    width: 100%;
    overflow: auto;
  }

  .lead-tabs button {
    flex: none;
  }

  .lead-tools {
    display: grid;
    grid-template-columns: 1fr 1fr;
  }

  .lead-tools label {
    grid-column: 1 / -1;
  }

  .lead-tools > select {
    width: 100%;
  }

  .lead-saved-view-editor {
    grid-template-columns: 1fr;
    align-items: stretch;
  }

  .lead-overlay {
    padding: 0;
  }

  .lead-dialog,
  .lead-create-dialog,
  .lead-detail-panel {
    width: 100%;
    height: 100vh;
    max-height: 100vh;
    border: 0;
    border-radius: 0;
  }

  .lead-dialog > header,
  .lead-detail-head {
    padding: 16px;
    padding-top: max(16px, env(safe-area-inset-top));
  }

  .lead-dialog h2,
  .lead-detail-head h2 {
    font-size: 21px;
  }

  .lead-form-grid {
    grid-template-columns: 1fr;
    padding: 16px;
  }

  .lead-form-grid .wide {
    grid-column: auto;
  }

  .lead-dialog > footer,
  .lead-detail-footer {
    padding: 11px 14px calc(11px + env(safe-area-inset-bottom));
  }

  .lead-detail-tabs {
    padding: 8px 10px;
  }

  .lead-detail-body {
    padding: 14px 14px calc(100px + env(safe-area-inset-bottom));
  }

  .lead-summary-grid,
  .lead-conversion-result {
    grid-template-columns: 1fr 1fr;
  }

  .lead-summary-grid > div {
    min-height: 84px;
    padding: 13px;
  }

  .lead-summary-grid > div:nth-child(odd) {
    border-right: 1px solid var(--line);
  }

  .lead-section-title {
    align-items: flex-start;
  }

  .lead-conversion-form {
    padding: 13px;
  }

  .lead-conversion-form .lead-form-grid {
    padding: 0;
  }

  .lead-plan-list article {
    grid-template-columns: 1fr;
  }

  .lead-plan-list article > button {
    justify-self: start;
  }

  .lead-detail-footer {
    position: sticky;
    bottom: 0;
    z-index: 2;
    background: rgba(251, 252, 254, 0.96);
    backdrop-filter: blur(8px);
  }

  .lead-transfer-results article,
  .lead-conversion-list article {
    grid-template-columns: 1fr;
  }
}
</style>
