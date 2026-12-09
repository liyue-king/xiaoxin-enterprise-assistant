<script setup>
import {
  computed,
  nextTick,
  reactive,
  ref,
  watch,
} from 'vue';
import AppIcon from '../shared/components/AppIcon.vue';
import AssistantPanel from '../shared/components/AssistantPanel.vue';
import ContractOperationsPanel from '../shared/components/ContractOperationsPanel.vue';
import CustomerAdminPanel from '../shared/components/CustomerAdminPanel.vue';
import EntityDrawer from '../shared/components/EntityDrawer.vue';
import FollowPlansPanel from '../shared/components/FollowPlansPanel.vue';
import ImportExportPanel from '../shared/components/ImportExportPanel.vue';
import LeadWorkspacePanel from '../shared/components/LeadWorkspacePanel.vue';
import NotificationCenterPanel from '../shared/components/NotificationCenterPanel.vue';
import OpportunityDetail from '../shared/components/OpportunityDetail.vue';
import QuickCreatePanel from '../shared/components/QuickCreatePanel.vue';
import StateBlock from '../shared/components/StateBlock.vue';
import StatusPill from '../shared/components/StatusPill.vue';
import WorkbenchOverviewMatrix from '../shared/components/WorkbenchOverviewMatrix.vue';
import WorkspaceListControls from '../shared/components/WorkspaceListControls.vue';
import WorkspaceListPager from '../shared/components/WorkspaceListPager.vue';
import { api, apiGet, apiPost, optionalApi, operationMayHaveSucceeded, requestId } from '../shared/api.js';
import {
  COLUMN_OPTIONS,
  CUSTOMER_COLUMN_OPTIONS,
  draftFieldLabel,
  draftStatusLabel,
  draftValueLabel,
  fieldMeta,
} from '../shared/fields.js';
import {
  contractStatusLabel,
  dateOnly,
  dateTime,
  initials,
  isOverdue,
  moneyFen,
  moneyFenWan,
  moneyWan,
  STAGE_ORDER,
  stageLabel,
} from '../shared/format.js';
import { useWorkspace } from '../shared/useWorkspace.js';
import { useListWorkspace } from '../shared/listWorkspace.js';
import {
  mergeCustomerAccountProjection,
  useCustomerManagement,
} from '../shared/useCustomerManagement.js';
import {
  ACTIVE_OPPORTUNITY_STAGES,
  ENDED_STAGES,
  buildOpportunityBaseFilter,
  filterOpportunityRows,
  groupOpportunityRowsByStage,
  summarizeOpportunityStage,
} from '../shared/opportunityWorkspace.js';

const state = useWorkspace();
const {
  page,
  me,
  ready,
  errors,
  workbench,
  today,
  opportunities,
  visibleOpportunities,
  leadOpportunities,
  accounts,
  companies,
  people,
  interactions,
  customerProfiles,
  customerRecord,
  customerRecordLoading,
  customerRecordError,
  contracts,
  financeQuality,
  projects,
  projectNumbers,
  businessTypes,
  selectedProject,
  staff,
  fieldCatalog,
  detail,
  detailFields,
  followups,
  opportunityContacts,
  contracts: contractRows,
  contractDetail,
  tasks,
  taskSummary,
  pendingWork,
  pendingExtensions,
  selectedDraft,
  draftLoading,
  draftError,
  notice,
  lastUpdated,
  columnKeys,
  customerColumnKeys,
  stageCounts,
  financialPermission,
  fieldCoverage,
  navigate,
  loadPage,
  loadOpportunities,
  loadAccounts,
  loadCustomerDetail,
  loadProjects,
  loadProjectNumbers,
  openOpportunity,
  closeOpportunity,
  saveFields,
  confirmFieldProposal,
  addFollowup,
  advanceStage,
  openContract,
  closeContract,
  openProject,
  submitProjectDaily,
  closeProject,
  openDraft,
  closeDraft,
  confirmDraft,
  rejectDraft,
  cancelDraft,
  taskAction,
  setColumnKeys,
  dataHasError,
  toast,
  start,
} = state;
const {
  contactOpen: customerContactOpen,
  contactBusy: customerContactBusy,
  contactError: customerContactError,
  contactNotice: customerContactNotice,
  contactForm: customerContactForm,
  openContact: openCustomerContact,
  closeContact: closeCustomerContact,
  submitContact: submitCustomerContact,
  followupOpen: customerFollowupOpen,
  followupBusy: customerFollowupBusy,
  followupError: customerFollowupError,
  followupNotice: customerFollowupNotice,
  followupForm: customerFollowupForm,
  openFollowup: openCustomerFollowup,
  closeFollowup: closeCustomerFollowup,
  submitFollowup: submitCustomerFollowup,
} = useCustomerManagement();

const globalSearch = ref('');
const globalSearchResults = ref(null);
const globalSearchLoading = ref(false);
const globalSearchError = ref('');
let globalSearchTimer = null;
watch(globalSearch, (value) => {
  clearTimeout(globalSearchTimer);
  const keyword = String(value || '').trim();
  globalSearchError.value = '';
  if (keyword.length < 2) {
    globalSearchResults.value = null;
    globalSearchLoading.value = false;
    return;
  }
  globalSearchLoading.value = true;
  globalSearchTimer = setTimeout(async () => {
    try {
      const result = await apiGet(`/api/search?q=${encodeURIComponent(keyword)}`);
      if (String(globalSearch.value || '').trim() === keyword) globalSearchResults.value = result;
    } catch (error) {
      if (String(globalSearch.value || '').trim() === keyword) {
        globalSearchResults.value = null;
        globalSearchError.value = error?.message || '搜索暂时不可用';
      }
    } finally {
      if (String(globalSearch.value || '').trim() === keyword) globalSearchLoading.value = false;
    }
  }, 250);
});
function openSearchOpportunity(item) {
  globalSearch.value = '';
  globalSearchResults.value = null;
  globalSearchError.value = '';
  navigate('opportunities');
  openOpportunity(item.id);
}
function openSearchCustomer(item) {
  globalSearch.value = '';
  globalSearchResults.value = null;
  globalSearchError.value = '';
  const row = (accounts.value || []).find((account) => String(account.id) === String(item.id));
  if (row) {
    customer.value = row;
    customerTab.value = 'overview';
    customerOpen.value = true;
    return;
  }
  navigate('customers');
}
const scope = ref('all');
const customerFilter = ref('all');
const contractFilter = ref('all');
const projectFilter = ref('all');
const numberQuery = ref('');
const numberBusy = ref(false);
const numberError = ref('');
const numberDraft = ref(null);
const numberRequestId = ref('');
const stageFilter = ref('');
const includeEndedDrilldown = ref(false);
const ownerFilter = ref('');
const amountFilter = ref('');
const listMode = ref('board');
const filterOpen = ref(false);
const columnOpen = ref(false);
const refreshing = ref(false);
const financeQualityDismissed = ref(false);
const showFinanceQualityWarning = computed(() => Boolean(
  !financeQualityDismissed.value
  && financeQuality.value?.totalOrphans
  && financeQuality.value?.contracts > 0,
));
const columnModule = ref('opportunities');
const taskDialogOpen = ref(false);
const taskDialogMode = ref('progress');
const selectedTask = ref(null);
const taskNote = ref('');
const taskEvidence = ref('');
const taskNewDue = ref('');
const taskBusy = ref(false);
const taskActionError = ref('');
const taskAssignOpen = ref(false);
const taskAssignBusy = ref(false);
const taskAssignError = ref('');
const taskAssignForm = reactive({
  title: '',
  assigneeUserId: '',
  dueAt: '',
  deliverable: '',
  projectId: '',
});
const projectOwnerDraft = reactive({
  business: '',
  technical: '',
  commerce: '',
  finance: '',
});
const projectOwnerBusy = ref(false);
const projectOwnerError = ref('');
const projectOwnerNotice = ref('');
const canAssignProjectOwner = computed(() => (
  ['admin', 'super_admin', 'commerce'].includes(String(me.value?.role || me.value?.roleCode || '').toLowerCase())
));
const draftRejectOpen = ref(false);
const draftRejectReason = ref('');
const dailyText = ref('');
const dailyBlockers = ref('');
const dailyBusy = ref(false);
const dailyError = ref('');
const selectedStageFilter = ref('');
const customerOpen = ref(false);
const customer = ref(null);
const customerTab = ref('overview');
const newOpportunityOpen = ref(false);
const newCustomerOpen = ref(false);
const customerBusy = ref(false);
const customerError = ref('');
const customerCreateKey = ref('');
const intakeBusy = ref(false);
const intakeError = ref('');
const intakeDraft = ref(null);
const leadCreateRequest = ref(0);
const leadDrillScope = ref('all');
const leadExportContext = reactive({
  scope: 'all',
  status: '',
  search: '',
  page: 1,
  pageSize: 20,
  selectedIds: [],
});
const importExportModule = ref('');
const customerAdminOpen = ref(false);
const contractOperationsOpen = ref(false);
const businessTypeOpen = ref(false);
const businessTypeBusy = ref(false);
const businessTypeError = ref('');
const businessTypeNotice = ref('');
const businessTypeForm = reactive({ name: '', code: '', aliases: '' });
const userAdminOpen = ref(false);
const userAdminBusy = ref('');
const userAdminError = ref('');
const userAdminNotice = ref('');
const appUsers = ref([]);
const isAdminUser = computed(() => (
  ['admin', 'super_admin', 'commerce'].includes(String(me.value?.roleCode || me.value?.role || '').toLowerCase())
  || Number(me.value?.level || 0) >= 100
));
const contractOperationsCreate = ref(false);
const contractOperationsId = ref('');
const contractOperationsInitial = ref(null);
const opportunityDetailRef = ref(null);
const opportunityBoard = reactive({
  items: [],
  loading: false,
  error: '',
  total: 0,
  warning: '',
});
let opportunityBoardSequence = 0;
const dragging = ref(null);
const expandedStages = ref(new Set());
const intakeForm = reactive({
  name: '',
  customer: '',
  customerId: '',
  businessType: '',
  requirement: '',
  amountWan: '',
  closeDate: '',
  source: '',
  contact: '',
  contactId: '',
  contactPhone: '',
  nextStep: '',
  createCustomer: true,
  approverUserid: '',
  maintenanceOwnerUserid: '',
  decisionOwnerUserid: '',
});
const customerForm = reactive({
  name: '',
  approverUserid: '',
  ownerUserid: '',
});
const intakeCustomerCreating = ref(false);
const intakeContactCreating = ref(false);
const intakeSourceCreating = ref(false);
const intakeSourceDraft = ref('');
const customSources = ref([]);
try {
  customSources.value = JSON.parse(localStorage.getItem('xiaoxin.customSources') || '[]');
  if (!Array.isArray(customSources.value)) customSources.value = [];
} catch {
  customSources.value = [];
}
const DEFAULT_SOURCE_OPTIONS = Object.freeze([
  { code: 'REFERRAL', label: '转介绍' },
  { code: 'EXHIBITION', label: '展会' },
  { code: 'INBOUND', label: '主动咨询' },
  { code: 'OUTBOUND', label: '主动开拓' },
  { code: 'OLD_CUSTOMER', label: '老客户' },
  { code: 'PARTNER', label: '渠道伙伴' },
  { code: 'OTHER', label: '其他' },
]);
const intakeSourceOptions = computed(() => {
  const catalogField = (fieldCatalog.value || []).find((field) => field.key === 'sourceCode');
  const merged = new Map();
  for (const item of [...DEFAULT_SOURCE_OPTIONS, ...(catalogField?.options || [])]) {
    const code = String(item.code || item.value || item.label || '').trim();
    if (code) merged.set(code, { code, label: item.label || item.name || code });
  }
  for (const item of customSources.value) {
    const label = String(item || '').trim();
    if (label && !merged.has(label)) merged.set(label, { code: label, label });
  }
  return [...merged.values()];
});
const numberForm = reactive({
  name: '',
  businessType: '',
});
// 客户/联系人新增对无权限岗位也开放：提交后进入审核，不直接写入。
const canCreateCustomer = computed(() => true);
const canManageOpportunity = computed(() => (
  ['admin', 'partner', 'sales', 'commerce'].includes(String(me.value?.role || me.value?.roleCode || ''))
));
const canManageCurrentOpportunity = computed(() => {
  if (canManageOpportunity.value) return true;
  const uid = String(me.value?.userid || '');
  const row = detail.value;
  return Boolean(uid && row && (
    String(row.maintenanceOwnerUserid || row.maintenance_owner_userid || '') === uid
    || String(row.ownerUserid || row.owner_userid || '') === uid
  ));
});
const canWriteCrm = computed(() => (
  canManageOpportunity.value || canManageCurrentOpportunity.value
));
const canWriteContracts = computed(() => (
  ['admin', 'finance', 'commerce'].includes(String(me.value?.role || me.value?.roleCode || ''))
));
const canCreateProject = computed(() => (
  ['admin', 'partner', 'sales', 'commerce'].includes(String(me.value?.role || me.value?.roleCode || ''))
));
const approverOptions = computed(() => (staff.value || [])
  .filter((item) => ['admin', 'partner', 'sales', 'commerce'].includes(String(item.role || item.roleCode || '')))
  .filter((item) => String(item.userid || '') !== String(me.value?.userid || '')));
const ownerOptions = computed(() => (staff.value || []).filter((item) => item.userid));
const intakeCustomerCompanyIds = computed(() => {
  if (String(intakeForm.customerId || '').trim()) return new Set([String(intakeForm.customerId)]);
  const customerName = String(intakeForm.customer || '').trim();
  if (!customerName) return new Set();
  return new Set((companies.value || [])
    .filter((company) => {
      const name = String(company.name || '');
      return name === customerName || name.includes(customerName) || customerName.includes(name);
    })
    .map((company) => String(company.id || ''))
    .filter(Boolean));
});
const intakeContactOptions = computed(() => {
  const companyIds = intakeCustomerCompanyIds.value;
  if (!companyIds.size) return [];
  const companyNames = new Map((companies.value || []).map((company) => [String(company.id || ''), company.name]));
  return (people.value || [])
    .filter((person) => companyIds.has(String(person.companyId || '')))
    .map((person) => ({
      id: String(person.id),
      name: person.name || person.displayName || '未命名联系人',
      companyName: companyNames.get(String(person.companyId || '')) || '',
      phone: person.phones?.primaryPhone || person.phone || '',
    }));
});
const intakeRequiredMissing = computed(() => {
  const missing = [];
  if (!String(intakeForm.name || '').trim()) missing.push('商机名称');
  if (!String(intakeForm.customer || '').trim()) missing.push('客户名称');
  if (!String(intakeForm.businessType || '').trim()) missing.push('业务类型');
  if (!String(intakeForm.contact || '').trim()) missing.push('联系人');
  return missing;
});
const canStartIntake = computed(() => intakeRequiredMissing.value.length === 0);
function personName(userid) {
  const id = String(userid || '').trim();
  if (!id) return '';
  const person = (staff.value || []).find((item) => String(item.userid || '') === id);
  return person?.name || '未识别成员';
}
function canReviewTask(task) {
  const role = String(me.value?.role || me.value?.roleCode || '');
  const uid = String(me.value?.userid || '');
  if (role === 'admin') return true;
  if (task?.reviewer_user_id) return String(task.reviewer_user_id) === uid;
  if (task?.creator_user_id) return String(task.creator_user_id) === uid;
  return false;
}
function onIntakeContactChange(event) {
  const value = String(event?.target?.value ?? intakeForm.contactId ?? '');
  if (value === '__new__') {
    intakeContactCreating.value = true;
    intakeForm.contactId = '';
    intakeForm.contact = '';
    return;
  }
  intakeContactCreating.value = false;
  const selected = intakeContactOptions.value.find((item) => item.id === value);
  if (!selected) return;
  intakeForm.contact = selected.name;
  intakeForm.contactPhone = selected.phone || intakeForm.contactPhone;
}
function onIntakeCustomerChange(event) {
  const value = String(event?.target?.value ?? intakeForm.customerId ?? '');
  if (value === '__new__') {
    intakeCustomerCreating.value = true;
    intakeForm.customerId = '';
    intakeForm.customer = '';
    return;
  }
  intakeCustomerCreating.value = false;
  const selected = (customerCompanyOptions.value || [])
    .find((company) => String(company.id) === value);
  if (selected) intakeForm.customer = selected.name || '';
}
function onIntakeSourceChange(event) {
  const value = String(event?.target?.value ?? '');
  if (value === '__new__') {
    intakeSourceCreating.value = true;
    intakeSourceDraft.value = '';
    intakeForm.source = '';
    return;
  }
  intakeSourceCreating.value = false;
  intakeForm.source = value;
}
function confirmIntakeSource() {
  const name = intakeSourceDraft.value.trim();
  if (!name) return;
  if (!customSources.value.includes(name)) {
    customSources.value = [...customSources.value, name];
    try {
      localStorage.setItem('xiaoxin.customSources', JSON.stringify(customSources.value));
    } catch {
      // Local storage is optional.
    }
  }
  intakeForm.source = name;
  intakeSourceCreating.value = false;
}
function validateIntakeForm() {
  const missing = [...intakeRequiredMissing.value];
  const amount = String(intakeForm.amountWan ?? '').trim();
  if (amount && (!Number.isFinite(Number(amount)) || Number(amount) < 0)) missing.push('预计金额');
  if (intakeForm.closeDate && !/^\d{4}-\d{2}-\d{2}$/.test(String(intakeForm.closeDate))) missing.push('预计签约日期');
  if (missing.length) {
    intakeError.value = `请填写：${[...new Set(missing)].join('、')}`;
    return false;
  }
  return true;
}
const overviewDepartments = computed(() => {
  const all = [...new Set((staff.value || []).map((item) => item.dept).filter(Boolean))];
  const role = String(me.value?.role || me.value?.roleCode || '');
  if (role === 'admin') return all;
  const own = String(me.value?.dept || '').trim();
  return own ? all.filter((dept) => String(dept) === own) : all;
});
const activeDataError = computed(() => ({
  home: errors.workbench || errors.today || errors.opportunities,
  leads: '',
  opportunities: errors.opportunities || opportunityBoard.error || activeOpportunityWorkspaceList.value.queryError.value,
  customers: errors.accounts || customerListView.value.queryError,
  contracts: errors.contracts || contractListView.value.queryError,
  tasks: errors.tasks,
  pending: errors.pending,
}[page.value] || ''));

const pages = [
  { key: 'home', label: '工作总览', icon: 'home' },
  { key: 'leads', label: '线索管理', icon: 'lead' },
  { key: 'customers', label: '客户管理', icon: 'customer' },
  { key: 'opportunities', label: '商机管理', icon: 'opportunity' },
  { key: 'contracts', label: '合同管理', icon: 'contract' },
  { key: 'tasks', label: '我的任务', icon: 'check' },
  { key: 'pending', label: '确认中心', icon: 'check' },
  { key: 'follow-plans', label: '跟进计划', icon: 'work' },
  { key: 'notifications', label: '通知与协作', icon: 'message' },
];
const visiblePages = computed(() => pages
  .filter((item) => item.key !== 'leads' || canWriteCrm.value)
  .filter((item) => item.key !== 'contracts' || financialPermission.value));

const pageTitle = computed(() => ({
  home: '工作总览',
  leads: '线索管理',
  customers: '客户管理',
  opportunities: '商机管理',
  contracts: '合同管理',
  tasks: '我的任务',
  pending: '确认中心',
  'follow-plans': '跟进计划',
  notifications: '通知与协作',
  projects: '项目管理',
  numbers: '项目编号',
}[page.value]));

const pageSubtitle = computed(() => ({
  home: '把今天要做的事、业务卡点和公司经营状态放在同一张工作台。',
  leads: '汇集待确认的业务信息，成熟后转为客户与商机。',
  customers: '客户、联系人、商机和合同围绕同一家公司汇总。',
  opportunities: '按阶段推进销售，跨岗位协作全部落到同一条商机。',
  contracts: '统一查看合同核验、应收、到账与核销。',
  tasks: '接单、报告进展、提交验收和处理延期。',
  pending: '核对服务端差异快照后确认、退回或撤回业务变更。',
  'follow-plans': '按今天、逾期和未来办理计划，并保留完成结果与改期历史。',
  notifications: '分开查看站内消息、外部送达状态和真实审批协作事项。',
  projects: '查看现有项目、四负责人、交付节点与近期进展。',
  numbers: '按类型、年份和顺序预检项目编号，确认后才占用序号。',
}[page.value]));

const scopedLeadRows = computed(() => leadOpportunities.value);
const scopedOpportunityRows = computed(() => filterOpportunityRows(opportunities.value, {
  scope: scope.value,
  user: me.value,
  stageFilter: stageFilter.value,
  ownerFilter: ownerFilter.value,
  amountFilter: amountFilter.value,
  includeEnded: includeEndedDrilldown.value,
}));
const opportunityBaseFilter = computed(() => (
  scope.value === 'collab'
    ? {
      relation: 'AND',
      conditions: [{ field: 'stage', operator: 'not_in', value: [...ENDED_STAGES] }],
    }
    : buildOpportunityBaseFilter({
      scope: scope.value,
      user: me.value,
      staff: staff.value,
      stageFilter: stageFilter.value,
      ownerFilter: ownerFilter.value,
      amountFilter: amountFilter.value,
      includeEnded: includeEndedDrilldown.value,
    })
));
watch(scope, (next, previous) => {
  if (next !== previous) {
    stageFilter.value = '';
    includeEndedDrilldown.value = false;
  }
});
const leadWorkspaceList = useListWorkspace({
  module: 'leads',
  rows: scopedLeadRows,
  user: me,
  enabled: computed(() => false),
  search: globalSearch,
});
const opportunityWorkspaceList = useListWorkspace({
  module: 'opportunities',
  rows: scopedOpportunityRows,
  user: me,
  enabled: computed(() => Boolean(ready.value && page.value === 'opportunities')),
  search: globalSearch,
  baseFilter: opportunityBaseFilter,
});
const currentOpportunities = computed(() => {
  const source = page.value === 'leads'
    ? leadWorkspaceList.items.value
    : page.value === 'opportunities'
      ? opportunityWorkspaceList.items.value
      : page.value === 'home'
        ? visibleOpportunities.value
        : [];
  return source.filter((item) => {
    if (selectedStageFilter.value && item.stage !== selectedStageFilter.value) return false;
    if (scope.value === 'collab' && !(
      Array.isArray(item.collaboratorUserids)
      && item.collaboratorUserids.map(String).includes(String(me.value?.userid || ''))
    )) return false;
    return true;
  });
});

const customerSourceRows = computed(() => {
  const staffByUserid = new Map(
    staff.value.map((item) => [String(item.userid || ''), item]),
  );
  return mergeCustomerAccountProjection({
    accounts: accounts.value,
    companies: companies.value,
    customerProfiles: customerProfiles.value,
    opportunities: visibleOpportunities.value,
    interactions: interactions.value,
    people: people.value,
  })
    .map((row) => {
      const owner = staffByUserid.get(String(row.ownerUserid || ''));
      return {
        ...row,
        ownerName: row.ownerName || owner?.name || null,
        ownerDepartment: owner?.dept || '',
      };
    })
    .filter((row) => {
      const ownerUserid = String(row.ownerUserid || '');
      if (customerFilter.value === 'mine') {
        return ownerUserid === String(me.value?.userid || '');
      }
      if (customerFilter.value === 'department') {
        const owner = staffByUserid.get(ownerUserid)
          || staff.value.find((item) => String(item.userid || '') === ownerUserid);
        return Boolean(
          me.value?.dept
          && owner?.dept
          && String(owner.dept) === String(me.value.dept),
        );
      }
      if (customerFilter.value === 'collab') {
        return Array.isArray(row.collaboratorUserids)
          && row.collaboratorUserids.map(String).includes(String(me.value?.userid || ''));
      }
      if (customerFilter.value === 'recent') {
        return Boolean(row.latestFollowupAt || row.latestInteractionAt);
      }
      return true;
    });
});

const customerWorkspaceList = useListWorkspace({
  module: 'customers',
  rows: customerSourceRows,
  user: me,
  enabled: computed(() => Boolean(ready.value && page.value === 'customers')),
  search: globalSearch,
});
const customerRows = computed(() => customerWorkspaceList.items.value);
const quickCustomerCompanies = computed(() => {
  const result = [];
  const seen = new Set();
  const add = (id, name) => {
    const key = String(id || '').trim();
    if (!key || key.startsWith('opportunity-company:') || seen.has(key)) return;
    seen.add(key);
    result.push({ id: key, name: String(name || key) });
  };
  for (const company of companies.value) add(company.id, company.name);
  for (const row of customerRows.value) {
    for (const company of row.memberCompanies || []) {
      add(company.id, company.name);
    }
    if (row.kind === 'company' && row.crmObjectId) {
      add(row.crmObjectId, row.name);
    }
  }
  return result;
});
const customerStable = computed(() => Boolean(
  customer.value?.customerWorkspaceId,
));
const customerCompanyOptions = computed(() => {
  if (!customer.value) return quickCustomerCompanies.value;
  const direct = (customerRecord.value?.companies || []).map((company) => ({
    id: String(company.id),
    name: company.name || customer.value.name,
  }));
  if (direct.length) {
    return direct.filter((company, index, items) => (
      items.findIndex((item) => item.id === company.id) === index
    ));
  }
  const stable = (customer.value.memberCompanies || []).map((company) => ({
    id: String(company.id || ''),
    name: company.name || customer.value.name,
  })).filter((company) => company.id);
  if (stable.length) return stable;
  return customerStable.value && customer.value.kind === 'company'
    ? [{ id: String(customer.value.crmObjectId || customer.value.id), name: customer.value.name }]
    : [];
});

const contractSourceRows = computed(() => {
  const now = Date.now();
  return contracts.value.filter((contract) => {
    if (contractFilter.value === 'pending') return contract.verification_status !== 'VERIFIED';
    if (contractFilter.value === 'receivable') return Number(contract.summary?.remaining_fen || 0) > 0;
    if (contractFilter.value === 'expiring') {
      const due = Date.parse(contract.effective_to || '');
      return Number.isFinite(due) && due >= now && due <= now + 30 * 24 * 3600 * 1000;
    }
    return true;
  });
});

const contractWorkspaceList = useListWorkspace({
  module: 'contracts',
  rows: contractSourceRows,
  user: me,
  enabled: computed(() => Boolean(ready.value && page.value === 'contracts')),
  search: globalSearch,
});
const filteredContracts = computed(() => contractWorkspaceList.items.value);
const importExportController = computed(() => {
  if (page.value === 'customers') return customerWorkspaceList;
  if (page.value === 'contracts') return contractWorkspaceList;
  if (page.value === 'opportunities') return opportunityWorkspaceList;
  return null;
});
const importExportSelectedIds = computed(() => (
  page.value === 'leads'
    ? leadExportContext.selectedIds
    : importExportController.value?.selectedIds.value || []
));
const importExportFilter = computed(() => {
  if (page.value !== 'leads') {
    return importExportController.value?.effectiveFilter.value
      || { relation: 'AND', conditions: [] };
  }
  const conditions = [];
  if (leadExportContext.status) {
    conditions.push({
      field: 'status',
      operator: 'eq',
      value: leadExportContext.status,
    });
  }
  if (leadExportContext.scope === 'mine') {
    conditions.push({
      field: 'ownerUserid',
      operator: 'eq',
      value: me.value?.userid || '',
    });
  }
  if (leadExportContext.scope === 'department' && me.value?.dept) {
    const departmentUserids = staff.value
      .filter((item) => String(item.dept || '') === String(me.value.dept))
      .map((item) => String(item.userid || ''))
      .filter(Boolean);
    conditions.push({
      field: 'ownerUserid',
      operator: 'in',
      value: departmentUserids,
    });
  }
  if (leadExportContext.scope === 'converted') {
    conditions.push({
      field: 'status',
      operator: 'eq',
      value: 'CONVERTED',
    });
  }
  if (leadExportContext.search) {
    conditions.push({
      relation: 'OR',
      conditions: ['title', 'company', 'contactName', 'requirement'].map((field) => ({
        field,
        operator: 'contains',
        value: leadExportContext.search,
      })),
    });
  }
  return { relation: 'AND', conditions };
});
const importExportSort = computed(() => (
  page.value === 'leads'
    ? []
    : importExportController.value?.sort.value || []
));
const importExportPage = computed(() => (
  page.value === 'leads'
    ? leadExportContext.page
    : importExportController.value?.page.value || 1
));
const importExportPageSize = computed(() => (
  page.value === 'leads'
    ? leadExportContext.pageSize
    : importExportController.value?.pageSize.value || 20
));

const filteredProjects = computed(() => {
  const keyword = globalSearch.value.trim().toLowerCase();
  return projects.value.filter((project) => {
    if (projectFilter.value === 'mine') {
      const ownerIds = Object.values(project.owners || {});
      if (
        String(project.ownerUserid || '') !== String(me.value?.userid || '')
        && !ownerIds.some((owner) => String(owner?.userid || owner || '') === String(me.value?.userid || ''))
      ) return false;
    }
    if (projectFilter.value === 'unassigned' && project.ownerAssigned !== false) return false;
    if (projectFilter.value === 'spare' && !/备品备件|^BJ(?:-|$)/i.test(String(project.businessType || ''))) return false;
    if (!keyword) return true;
    return `${project.name || ''} ${project.number || ''} ${project.company || ''} ${project.stage || ''}`
      .toLowerCase()
      .includes(keyword);
  });
});

const filteredProjectNumbers = computed(() => {
  const keyword = numberQuery.value.trim().toLowerCase();
  if (!keyword) return projectNumbers.value.items;
  return projectNumbers.value.items.filter((item) => (
    `${item.number || ''} ${item.name || ''} ${item.businessType || ''}`
      .toLowerCase()
      .includes(keyword)
  ));
});

const activeOpportunityWorkspaceList = computed(() => (
  page.value === 'leads' ? leadWorkspaceList : opportunityWorkspaceList
));
const activeOpportunityView = computed(() => {
  const controller = activeOpportunityWorkspaceList.value;
  return {
    queryLoading: controller.queryLoading.value,
    queryError: controller.queryError.value,
    backendDegraded: controller.backendDegraded.value,
    fullscreen: controller.fullscreen.value,
    density: controller.density.value,
  };
});
const customerListView = computed(() => ({
  queryLoading: customerWorkspaceList.queryLoading.value,
  queryError: customerWorkspaceList.queryError.value,
  fullscreen: customerWorkspaceList.fullscreen.value,
  density: customerWorkspaceList.density.value,
}));
const contractListView = computed(() => ({
  queryLoading: contractWorkspaceList.queryLoading.value,
  queryError: contractWorkspaceList.queryError.value,
  fullscreen: contractWorkspaceList.fullscreen.value,
  density: contractWorkspaceList.density.value,
}));
function allCurrentPageSelected(controller) {
  const ids = controller.currentPageIds.value;
  if (!ids.length) return false;
  return ids.every((id) => controller.selectedIds.value.includes(String(id)));
}
const opportunityPageSelected = computed(() => allCurrentPageSelected(activeOpportunityWorkspaceList.value));
const customerPageSelected = computed(() => allCurrentPageSelected(customerWorkspaceList));
const contractPageSelected = computed(() => allCurrentPageSelected(contractWorkspaceList));
const selectedColumns = computed(() => activeOpportunityWorkspaceList.value.visibleColumns.value);
const selectedCustomerColumns = computed(() => customerWorkspaceList.visibleColumns.value);
const selectedContractColumns = computed(() => contractWorkspaceList.visibleColumns.value);
const visibleColumnOptions = computed(() => (
  columnModule.value === 'customers' ? CUSTOMER_COLUMN_OPTIONS : COLUMN_OPTIONS
));
const visibleColumnKeys = computed(() => (
  columnModule.value === 'customers' ? customerColumnKeys.value : columnKeys.value
));
const tableColumnCount = computed(() => selectedColumns.value.length + 2);
const showLeadEmpty = computed(() => (
  !state.loading.opportunities
  && !opportunityBoard.loading
  && !opportunityBoard.error
  && !activeOpportunityWorkspaceList.value.queryLoading.value
  && !activeOpportunityWorkspaceList.value.queryError.value
  && currentOpportunities.value.length === 0
));
const showAccountEmpty = computed(() => (
  !state.loading.accounts
  && !customerWorkspaceList.queryLoading.value
  && !customerWorkspaceList.queryError.value
  && customerRows.value.length === 0
));
const workbenchMetrics = computed(() => {
  const kpis = workbench.value?.kpis || {};
  return [
    { label: '我的待办', value: today.value?.counts?.open ?? kpis.myTasks ?? '—', note: '今日需完成', page: 'tasks', tone: 'blue' },
    { label: '逾期跟进', value: today.value?.counts?.overdue ?? kpis.overdue ?? '—', note: '需要优先处理', page: 'opportunities', scope: 'overdue', tone: 'red' },
    { label: '推进中商机', value: kpis.activeOpportunities ?? visibleOpportunities.value.length, note: '当前可见范围', page: 'opportunities', tone: 'gold' },
    { label: '待我确认', value: today.value?.counts?.pendingConfirm ?? kpis.decisions ?? '—', note: '变更与交接', page: 'pending', tone: 'green' },
  ];
});

const workbenchActions = computed(() => {
  const tasks = today.value?.dueToday || [];
  const overdue = today.value?.overdue || [];
  return [...overdue, ...tasks].slice(0, 8);
});

const customerMemberIds = computed(() => {
  if (!customer.value) return [];
  const directIds = (customerRecord.value?.companies || [])
    .map((company) => String(company.id || ''))
    .filter(Boolean);
  const stableIds = [
    ...(customer.value.memberCompanyIds || []),
    ...(customer.value.companyIds || []),
    ...directIds,
  ].map(String).filter(Boolean);
  if (stableIds.length) return [...new Set(stableIds)];
  if (customer.value.associationEvidence !== 'name-fallback') return [];
  const names = new Set(customer.value.memberNames || []);
  return [...new Set(
    companies.value
      .filter((company) => names.has(company.name))
      .map((company) => company.id),
  )];
});
const customerPeople = computed(() => {
  const merged = [
    ...(customerRecord.value?.people || []),
    ...people.value.filter((person) => customerMemberIds.value.includes(person.companyId)),
  ];
  return merged.filter((person, index, items) => (
    items.findIndex((item) => String(item.id) === String(person.id)) === index
  ));
});
const customerOpportunities = computed(() => {
  const apiItems = (customerRecord.value?.opportunities || []).map((item) => ({
    ...item,
    stage: item.stage || 'LEAD',
    company: typeof item.company === 'string'
      ? item.company
      : item.company?.name || customer.value?.name,
    amountYuan: item.amountYuan
      ?? (item.amountFen == null ? null : Number(item.amountFen) / 100)
      ?? (item.amount?.amountMicros == null
        ? null
        : Number(item.amount.amountMicros) / 1_000_000),
    amountHidden: item.amountHidden === true,
    associationEvidence: 'companyId',
  }));
  const stableItems = visibleOpportunities.value
    .filter((item) => item.companyId && customerMemberIds.value.includes(item.companyId))
    .map((item) => ({ ...item, associationEvidence: 'companyId' }));
  const merged = [
    ...apiItems,
    ...stableItems,
    ...(customer.value?.associationEvidence === 'name-fallback'
      ? visibleOpportunities.value
        .filter((item) => (customer.value?.memberNames || []).includes(item.company))
        .map((item) => ({ ...item, associationEvidence: 'name-fallback' }))
      : []),
  ];
  return merged.filter((item, index, items) => (
    items.findIndex((candidate) => String(candidate.id) === String(item.id)) === index
  ));
});
const customerContracts = computed(() => {
  const projectByKey = new Map();
  for (const project of projects.value) {
    if (project.id) projectByKey.set(String(project.id), project);
    if (project.twentyId) projectByKey.set(String(project.twentyId), project);
  }
  return contracts.value
    .map((contract) => {
      const project = projectByKey.get(String(contract.projectId || contract.project_id || ''));
      const companyId = project?.companyId || project?.company?.id || null;
      if (companyId && customerMemberIds.value.includes(companyId)) {
        return { ...contract, associationEvidence: 'companyId' };
      }
      if (
        customer.value?.associationEvidence === 'name-fallback'
        && (customer.value?.memberNames || []).includes(contract.customer)
      ) {
        return { ...contract, associationEvidence: 'name-fallback' };
      }
      return null;
    })
    .filter(Boolean);
});
const customerDetailTabs = computed(() => (
  financialPermission.value
    ? ['overview','contacts','opportunities','contracts','activities','plans','collaboration','history']
    : ['overview','contacts','opportunities','activities','plans','collaboration','history']
));
const customerInteractions = computed(() => interactions.value
  .filter((item) => customerMemberIds.value.includes(item.companyId))
  .slice()
  .sort((left, right) => Date.parse(right.occurredAt || '') - Date.parse(left.occurredAt || '')));

async function refreshCurrent() {
  if (refreshing.value) return;
  refreshing.value = true;
  toast('正在刷新数据…');
  try {
    // 让页面内嵌面板（跟进计划、通知、列表控制器）也收到刷新信号。
    window.dispatchEvent(new Event('workspace:refresh'));
    await loadPage(page.value);
    toast('数据已刷新');
  } catch (error) {
    toast(error?.message || '刷新失败，请稍后重试');
  } finally {
    refreshing.value = false;
  }
}

function onAssistantCompleted({ text, reply }) {
  const content = `${text || ''}\n${reply?.title || ''}\n${reply?.summary || ''}`;
  if (/(新增|新建|创建|导入|修改|更新|推进|确认执行|登记|删除|转交)/.test(content)) {
    loadPage(page.value);
  }
}

async function previewNumber() {
  if (!numberForm.name.trim() || !numberForm.businessType) {
    numberError.value = '请填写项目名称并选择项目类型';
    return;
  }
  numberBusy.value = true;
  numberError.value = '';
  try {
    if (!numberRequestId.value) numberRequestId.value = requestId('project-number');
    numberDraft.value = await apiPost('/api/project-number-requests', {
      name: numberForm.name.trim(),
      businessType: numberForm.businessType,
      requestId: numberRequestId.value,
    });
  } catch (error) {
    numberError.value = error.message || '项目编号预检失败';
  } finally {
    numberBusy.value = false;
  }
}

async function confirmNumber() {
  const token = numberDraft.value?.confirmationToken;
  if (!token) return;
  numberBusy.value = true;
  numberError.value = '';
  try {
    await apiPost(`/api/project-number-requests/${encodeURIComponent(token)}/confirm`, {});
    numberDraft.value = null;
    numberRequestId.value = '';
    Object.assign(numberForm, { name: '', businessType: '' });
    await loadProjectNumbers();
    toast('项目编号已登记');
  } catch (error) {
    numberError.value = error.message || '项目编号登记失败';
  } finally {
    numberBusy.value = false;
  }
}

function openCustomer(account) {
  customer.value = account;
  customerTab.value = 'overview';
  customerOpen.value = true;
  loadCustomerDetail(account);
}

function personDisplayName(person) {
  if (typeof person?.name === 'string') return person.name;
  return [
    person?.name?.firstName,
    person?.name?.lastName,
  ].filter(Boolean).join('') || '未命名联系人';
}
function customerCompanyName(companyId) {
  const id = String(companyId || '').trim();
  if (!id) return '';
  const option = customerCompanyOptions.value.find((company) => String(company.id) === id);
  if (option?.name) return option.name;
  const member = (customer.value?.memberCompanies || []).find((company) => String(company.id) === id);
  if (member?.name) return member.name;
  const company = (companies.value || []).find((item) => String(item.id) === id);
  return company?.name || '';
}

function customerTabLabel(tab) {
  return ({
    overview: '概况',
    contacts: '联系人',
    opportunities: '商机',
    contracts: '合同',
    activities: '跟进',
    plans: '计划',
    collaboration: '协作',
    history: '历史',
  })[tab] || tab;
}

function customerAssociationLabel(row) {
  if (row?.associationEvidence === 'accountId') {
    return row.associationReadOnly ? '账户ID已识别 · 本地同步待重试' : '账户ID稳定关联';
  }
  if (row?.associationEvidence === 'companyId') {
    return row.associationReadOnly ? '公司ID已识别 · 本地同步待重试' : '公司ID稳定关联';
  }
  if (row?.associationEvidence === 'name-fallback') return '名称回退 · 仅只读';
  if (row?.associationEvidence === 'local') return '本地客户档案';
  return '稳定关联待补全 · 仅只读';
}

function resetIntakeForm() {
  intakeDraft.value = null;
  intakeError.value = '';
  Object.assign(intakeForm, {
    name: '',
    customer: '',
    customerId: '',
    businessType: '',
    requirement: '',
    amountWan: '',
    closeDate: '',
    source: '',
    contact: '',
    contactId: '',
    contactPhone: '',
    nextStep: '',
    createCustomer: true,
    approverUserid: '',
    maintenanceOwnerUserid: '',
    decisionOwnerUserid: '',
  });
  intakeCustomerCreating.value = false;
  intakeContactCreating.value = false;
  intakeSourceCreating.value = false;
  intakeSourceDraft.value = '';
}

function openNewOpportunity() {
  resetIntakeForm();
  newOpportunityOpen.value = true;
}

function openNewOpportunityForCustomer() {
  if (!customer.value) return;
  customerOpen.value = false;
  resetIntakeForm();
  Object.assign(intakeForm, {
    customer: customer.value.name || '',
    customerId: customer.value.crmObjectId || customer.value.memberCompanies?.[0]?.id || customer.value.id || '',
    createCustomer: false,
  });
  newOpportunityOpen.value = true;
}

function beginCustomerContact() {
  if (!customerStable.value || !customerCompanyOptions.value.length) {
    toast('当前客户没有可写入的联系人单位，请先刷新客户关系');
    return;
  }
  openCustomerContact({
    companyIds: customerCompanyOptions.value.map((company) => company.id),
  });
}

async function submitCustomerContactForm() {
  try {
    const result = await submitCustomerContact();
    if (!result) return;
    await loadAccounts();
    if (customer.value) await loadCustomerDetail(customer.value);
    toast(customerContactNotice.value || '联系人已创建');
  } catch {
    // The field-level error remains visible in the dialog.
  }
}

function beginCustomerFollowup() {
  if (!canWriteCrm.value) {
    toast('当前岗位无权登记跟进，请联系负责人或在确认中心提交申请');
    return;
  }
  if (!customerStable.value || !customerCompanyOptions.value.length) {
    toast('当前客户没有稳定单位 ID，不能正式登记跟进');
    return;
  }
  openCustomerFollowup({
    companyIds: customerCompanyOptions.value.map((company) => company.id),
    customerName: customer.value?.name || '',
  });
}

async function submitCustomerFollowupForm() {
  try {
    const result = await submitCustomerFollowup();
    if (!result) return;
    await loadAccounts();
    if (customer.value) {
      await loadCustomerDetail(customer.value);
      customerTab.value = 'activities';
    }
    toast(customerFollowupNotice.value || '跟进已登记');
  } catch {
    // The field-level error remains visible in the dialog.
  }
}

function openCustomerTab(account, tab) {
  openCustomer(account);
  customerTab.value = tab;
}

function navigateMetric(metric) {
  if (metric.scope === 'overdue') {
    scope.value = 'all';
    navigate('opportunities');
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    opportunityWorkspaceList.applyFilter({
      relation: 'AND',
      conditions: [{
        field: 'nextFollowupAt',
        operator: 'before',
        value: today.toISOString(),
      }],
    });
    return;
  }
  navigate(metric.page);
}

function pageModule() {
  return ({
    leads: 'leads',
    customers: 'customers',
    opportunities: 'opportunities',
    contracts: 'contracts',
  })[page.value] || '';
}

function openImportExport(module = pageModule()) {
  if (!module) return;
  importExportModule.value = module;
}

function closeImportExport() {
  importExportModule.value = '';
}

async function syncModuleAfterDataChange(module) {
  const target = module === 'leads'
    ? 'leads'
    : module === 'customers'
      ? 'customers'
      : module === 'contracts'
        ? 'contracts'
        : 'opportunities';
  const previous = page.value;
  navigate('home');
  await nextTick();
  navigate(target);
  if (previous === target) {
    await nextTick();
    if (target === 'customers') await customerWorkspaceList.refresh();
    if (target === 'contracts') await contractWorkspaceList.refresh();
    if (target === 'opportunities') await opportunityWorkspaceList.refresh();
  }
}

async function handleOverviewDrilldown(target) {
  if (!target?.module) return;
  if (target.module === 'leads') {
    leadDrillScope.value = ['mine', 'department', 'all'].includes(target.scope)
      ? target.scope
      : 'all';
    navigate('leads');
    return;
  }
  scope.value = ['mine', 'department', 'all'].includes(target.scope)
    ? target.scope
    : 'all';
  stageFilter.value = target.stageMode === 'SIGNED' ? 'SIGNED' : '';
  listMode.value = 'list';
  navigate('opportunities');
  await nextTick();
  includeEndedDrilldown.value = target.metric === 'opportunities';
  const conditions = [];
  const dateField = ['createdAt', 'updatedAt'].includes(target.dateField)
    ? target.dateField
    : null;
  if (dateField && target.from && target.toExclusive) {
    conditions.push({
      field: dateField,
      operator: 'between',
      value: { start: target.from, end: target.toExclusive },
    });
  }
  opportunityWorkspaceList.applyFilter({
    relation: 'AND',
    conditions,
  });
}

function openCustomerAdmin() {
  if (!customerStable.value) {
    toast('该客户尚无稳定客户 ID，不能进入正式客户办理');
    return;
  }
  customerAdminOpen.value = true;
}

async function onCustomerAdminChanged() {
  const workspaceId = String(customer.value?.customerWorkspaceId || '');
  await loadAccounts();
  const refreshed = customerSourceRows.value.find(
    (row) => String(row.customerWorkspaceId || '') === workspaceId,
  );
  if (refreshed) customer.value = refreshed;
  if (customer.value) await loadCustomerDetail(customer.value);
}

function onCustomerOpportunityDraft(result) {
  const draft = result?.draft || result;
  if (!draft) return;
  customerAdminOpen.value = false;
  customerOpen.value = false;
  intakeDraft.value = draft;
  intakeError.value = '';
  newOpportunityOpen.value = true;
}

function openContractOperations({ contract = null, create = false } = {}) {
  if (create && !canWriteContracts.value) {
    toast('当前岗位只能查看合同，新建合同需要管理员或财务权限');
    return;
  }
  contractOperationsInitial.value = contract || null;
  contractOperationsId.value = contract?.id || '';
  contractOperationsCreate.value = Boolean(create);
  contractOperationsOpen.value = true;
}

function openContractRecord(contract) {
  openContractOperations({ contract });
}

function closeContractOperations() {
  contractOperationsOpen.value = false;
  contractOperationsInitial.value = null;
  contractOperationsId.value = '';
  contractOperationsCreate.value = false;
}

async function onContractOperationsChanged() {
  await loadPage('contracts');
}

async function handleQuickCreate({ kind }) {
  if (kind === 'customer') {
    navigate('customers');
    await nextTick();
    newCustomerOpen.value = true;
    customerError.value = '';
    return;
  }
  if (kind === 'contact') {
    await loadAccounts();
    customer.value = null;
    openCustomerContact({
      companyIds: quickCustomerCompanies.value.map((company) => company.id),
    });
    return;
  }
  if (kind === 'lead') {
    navigate('leads');
    await nextTick();
    leadCreateRequest.value += 1;
    return;
  }
  if (kind === 'followup') {
    await loadAccounts();
    customer.value = null;
    openCustomerFollowup({
      companyIds: quickCustomerCompanies.value.map((company) => company.id),
      customerName: '',
    });
    return;
  }
  if (kind === 'contract') {
    openContractOperations({ create: true });
    return;
  }
  if (kind === 'opportunity') {
    navigate('opportunities');
    await nextTick();
    resetIntakeForm();
    newOpportunityOpen.value = true;
  }
}

function openColumnConfig(module) {
  columnModule.value = module;
  columnOpen.value = true;
}

function toggleVisibleColumn(key) {
  const options = visibleColumnOptions.value;
  const current = visibleColumnKeys.value;
  let next = [...current];
  if (next.includes(key)) {
    if (next.length > 1) next = next.filter((item) => item !== key);
  } else {
    next.push(key);
  }
  const order = options.map((column) => column.key);
  setColumnKeys(columnModule.value, order.filter((item) => next.includes(item)));
}

function customerCellValue(account, key) {
  if (key === 'name') return account.name;
  if (key === 'contactCount') return `${account.contactCount ?? 0} 位`;
  if (key === 'opportunityCount') return `${account.opportunityCount ?? 0} 条`;
  if (key === 'maintenanceOwnerName') return account.maintenanceOwnerName || account.ownerName || '待分配';
  if (key === 'latestContact') return dateTime(account.latestFollowupAt || account.updatedAt);
  if (key === 'nextFollowupAt') return dateOnly(account.nextFollowupAt);
  if (key === 'kind') return account.kind === 'account' ? '客户账户' : '单位档案';
  return account[key] || '—';
}

function openTaskDialog(task, mode) {
  selectedTask.value = task;
  taskDialogMode.value = mode;
  taskNote.value = '';
  taskEvidence.value = '';
  taskNewDue.value = '';
  taskActionError.value = '';
  taskDialogOpen.value = true;
}

async function submitTaskAction() {
  if (!selectedTask.value?.task_id) return;
  taskBusy.value = true;
  taskActionError.value = '';
  try {
    const mode = taskDialogMode.value;
    const payload = {};
    if (mode === 'progress') payload.note = taskNote.value.trim();
    if (mode === 'block') {
      payload.blocked = true;
      payload.note = taskNote.value.trim();
    }
    if (mode === 'submit') payload.evidence = taskEvidence.value.trim();
    if (mode === 'review' || mode === 'reject') {
      payload.approve = mode === 'review';
      payload.note = taskNote.value.trim();
    }
    if (mode === 'extension') {
      payload.newDue = taskNewDue.value;
      payload.reason = taskNote.value.trim();
    }
    await taskAction(selectedTask.value.task_id, mode === 'block' ? 'progress' : mode, payload);
    taskDialogOpen.value = false;
  } catch (error) {
    taskActionError.value = error?.message || '任务办理失败';
  } finally {
    taskBusy.value = false;
  }
}

async function decideTaskExtension(extension, approve) {
  taskBusy.value = true;
  try {
    await taskAction(extension.task_id, 'extension-decision', {
      extensionId: extension.id,
      approve,
      note: approve ? '同意延期' : '延期原因不足，请补充后重提',
    });
  } catch (error) {
    toast(error?.message || '延期审批失败');
  } finally {
    taskBusy.value = false;
  }
}

function openTaskAssign() {
  taskAssignError.value = '';
  Object.assign(taskAssignForm, {
    title: '',
    assigneeUserId: '',
    dueAt: '',
    deliverable: '',
    projectId: '',
  });
  taskAssignOpen.value = true;
}

async function submitTaskAssign() {
  if (!taskAssignForm.title.trim()) {
    taskAssignError.value = '请填写任务名称';
    return;
  }
  if (!taskAssignForm.assigneeUserId) {
    taskAssignError.value = '请选择任务负责人';
    return;
  }
  taskAssignBusy.value = true;
  taskAssignError.value = '';
  try {
    const project = (projects.value || []).find((item) => String(item.id) === String(taskAssignForm.projectId));
    await apiPost('/api/taskwork', {
      title: taskAssignForm.title.trim(),
      assigneeUserId: taskAssignForm.assigneeUserId,
      dueAt: taskAssignForm.dueAt || undefined,
      deliverable: taskAssignForm.deliverable.trim() || undefined,
      projectId: taskAssignForm.projectId || undefined,
      projectNumber: project?.number || undefined,
    });
    taskAssignOpen.value = false;
    toast('任务已分配，负责人可在“我的任务”中接单');
    await loadTasks();
  } catch (error) {
    taskAssignError.value = error?.message || '任务分配失败';
  } finally {
    taskAssignBusy.value = false;
  }
}

async function performDraftConfirm() {
  try {
    await confirmDraft(selectedDraft.value?.id);
  } catch (error) {
    draftError.value = error?.message || '确认失败';
  }
}

async function performDraftReject() {
  try {
    await rejectDraft(selectedDraft.value?.id, draftRejectReason.value);
    draftRejectOpen.value = false;
    draftRejectReason.value = '';
  } catch (error) {
    draftError.value = error?.message || '退回失败';
  }
}

async function performDraftResubmit() {
  const draft = selectedDraft.value;
  if (!draft?.id) return;
  try {
    await apiPost(`/api/opportunity-intakes/${encodeURIComponent(draft.id)}/submit-approval`, {
      revision: draft.revision,
    });
    await loadPage('pending');
    await openDraft(draft.id);
    toast('已重新提交审核');
  } catch (error) {
    draftError.value = error?.message || '重新提交失败';
  }
}

async function performDraftCancel() {
  try {
    await cancelDraft(selectedDraft.value?.id);
  } catch (error) {
    draftError.value = error?.message || '撤回失败';
  }
}

function ownerUserid(owner) {
  return String(owner?.userid || owner || '');
}
function projectOwnerName(owner) {
  if (!owner) return '待分配';
  if (typeof owner === 'object') return owner.name || personName(owner.userid) || '待分配';
  return personName(owner) || '待分配';
}

watch(selectedProject, (project) => {
  if (!project) return;
  const owners = project.owners || {};
  for (const role of ['business', 'technical', 'commerce', 'finance']) {
    projectOwnerDraft[role] = ownerUserid(owners[role]);
  }
  projectOwnerError.value = '';
  projectOwnerNotice.value = '';
}, { immediate: true });

async function saveProjectOwners() {
  if (!selectedProject.value?.id) return;
  projectOwnerBusy.value = true;
  projectOwnerError.value = '';
  projectOwnerNotice.value = '';
  try {
    const owners = {};
    for (const role of ['business', 'technical', 'commerce', 'finance']) {
      owners[role] = projectOwnerDraft[role] || '';
    }
    if (!Object.values(owners).some(Boolean)) {
      projectOwnerError.value = '请至少选择一位项目负责人';
      return;
    }
    await api(`/api/projects/${encodeURIComponent(selectedProject.value.id)}/members`, {
      method: 'PATCH',
      body: { owners },
    });
    projectOwnerNotice.value = '项目负责人已保存，并已为每位负责人生成“我的任务”待办。';
    toast('项目负责人已保存，任务已分配');
    await openProject(selectedProject.value.id);
    await loadPage('projects');
  } catch (error) {
    projectOwnerError.value = error?.message || '保存项目负责人失败';
  } finally {
    projectOwnerBusy.value = false;
  }
}

async function saveProjectDaily() {
  if (!selectedProject.value?.id) return;
  if (!dailyText.value.trim()) {
    dailyError.value = '请填写今日完成事项';
    return;
  }
  dailyBusy.value = true;
  dailyError.value = '';
  try {
    await submitProjectDaily(selectedProject.value.id, {
      text: dailyText.value.trim(),
      done: [dailyText.value.trim()],
      blockers: dailyBlockers.value.trim() ? [dailyBlockers.value.trim()] : [],
    });
    dailyText.value = '';
    dailyBlockers.value = '';
  } catch (error) {
    dailyError.value = error?.message || '日报提交失败';
  } finally {
    dailyBusy.value = false;
  }
}

function openAgenda(item) {
  const type = String(item.objectType || item.type || '').toLowerCase();
  if (item.opportunityId || type === 'opportunity') {
    openOpportunity(item.opportunityId || item.objectId || item.id);
    return;
  }
  if (type === 'task' || item.taskId) {
    navigate('tasks');
    return;
  }
  if (type === 'draft' || type === 'confirmation' || item.draftId) {
    navigate('pending');
    return;
  }
  if (item.id && opportunities.value.some((opp) => String(opp.id) === String(item.id))) {
    openOpportunity(item.id);
    return;
  }
  navigate('tasks');
}

function filterOpportunityByStage(stage) {
  selectedStageFilter.value = selectedStageFilter.value === stage ? '' : stage;
}

const boardStages = computed(() => (
  scope.value === 'ended' ? [...ENDED_STAGES] : [...ACTIVE_OPPORTUNITY_STAGES]
));
const opportunityBoardRows = computed(() => filterOpportunityRows(opportunityBoard.items, {
  scope: scope.value,
  user: me.value,
  stageFilter: stageFilter.value,
  ownerFilter: ownerFilter.value,
  amountFilter: amountFilter.value,
}));
const opportunityBoardGroups = computed(() => (
  groupOpportunityRowsByStage(opportunityBoardRows.value, boardStages.value)
));

async function refreshOpportunityBoard() {
  if (!ready.value || page.value !== 'opportunities' || listMode.value !== 'board') return;
  const sequence = ++opportunityBoardSequence;
  opportunityBoard.loading = true;
  opportunityBoard.error = '';
  opportunityBoard.warning = '';
  try {
    const result = await opportunityWorkspaceList.queryAllPages();
    if (sequence !== opportunityBoardSequence) return;
    opportunityBoard.items = result.items;
    opportunityBoard.total = Number(result.total || result.items.length);
    opportunityBoard.warning = result.error
      || (result.truncated
        ? '服务端结果超过安全上限，当前阶段数量与金额只统计已读取记录'
        : '');
  } catch (error) {
    if (sequence !== opportunityBoardSequence) return;
    opportunityBoard.items = [];
    opportunityBoard.total = 0;
    opportunityBoard.error = error?.message || '商机看板读取失败';
  } finally {
    if (sequence === opportunityBoardSequence) opportunityBoard.loading = false;
  }
}

function groupedByStage(stage) {
  return opportunityBoardGroups.value[stage] || [];
}

function categorySummary(stage) {
  return summarizeOpportunityStage(groupedByStage(stage));
}

function visibleCardsForStage(stage) {
  const items = groupedByStage(stage);
  return expandedStages.value.has(stage) ? items : items.slice(0, 8);
}

function toggleStageExpand(stage) {
  const next = new Set(expandedStages.value);
  if (next.has(stage)) next.delete(stage);
  else next.add(stage);
  expandedStages.value = next;
}

function onDragStart(item, event) {
  dragging.value = { id: item.id, stage: item.stage };
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', item.id);
}

async function onDrop(stage) {
  if (!dragging.value || dragging.value.stage === stage) {
    dragging.value = null;
    return;
  }
  const id = dragging.value.id;
  dragging.value = null;
  await openOpportunity(id);
  await nextTick();
  opportunityDetailRef.value?.openStageWithTarget(stage);
}

function openCustomerFromOpportunity() {
  const companyId = String(detail.value?.companyId || detail.value?.company?.id || '');
  let account = companyId
    ? customerRows.value.find((item) => (
      (item.memberCompanyIds || []).map(String).includes(companyId)
      || String(item.crmObjectId || '') === companyId
    ))
    : null;
  if (!account && detail.value?.company) {
    account = customerRows.value.find((item) => (
      item.associationEvidence === 'name-fallback'
      && (
        item.name === detail.value.company
        || (item.memberNames || []).includes(detail.value.company)
      )
    ));
  }
  if (account) {
    closeOpportunity();
    openCustomer(account);
  }
}

async function startNewOpportunity() {
  intakeError.value = '';
  if (!validateIntakeForm()) return;
  intakeBusy.value = true;
  try {
    const result = await apiPost('/api/opportunity-intakes', {
      name: intakeForm.name,
      customer: intakeForm.customer,
      entityId: intakeForm.customerId || undefined,
      businessType: intakeForm.businessType,
      requirement: intakeForm.requirement,
      amountYuan: intakeForm.amountWan ? Math.round(Number(intakeForm.amountWan) * 10000) : '',
      closeDate: intakeForm.closeDate,
      source: intakeForm.source,
      contact: intakeForm.contact,
      contactId: intakeForm.contactId || undefined,
      contactPhone: intakeForm.contactPhone || undefined,
      nextStep: intakeForm.nextStep,
      createCustomer: intakeForm.createCustomer,
      maintenanceOwnerUserid: intakeForm.maintenanceOwnerUserid || undefined,
      decisionOwnerUserid: intakeForm.decisionOwnerUserid || undefined,
      approverUserid: intakeForm.approverUserid || undefined,
      channelType: 'web',
    });
    intakeDraft.value = result;
  } catch (error) {
    intakeError.value = error.message || '商机草稿创建失败';
  } finally {
    intakeBusy.value = false;
  }
}

function openBusinessTypes() {
  businessTypeError.value = '';
  businessTypeNotice.value = '';
  businessTypeForm.name = '';
  businessTypeForm.code = '';
  businessTypeForm.aliases = '';
  businessTypeOpen.value = true;
}

async function saveBusinessType() {
  businessTypeError.value = '';
  businessTypeNotice.value = '';
  if (!businessTypeForm.name.trim()) {
    businessTypeError.value = '请填写业务类型名称';
    return;
  }
  businessTypeBusy.value = true;
  try {
    const result = await apiPost('/api/admin/business-types', {
      name: businessTypeForm.name.trim(),
      code: businessTypeForm.code.trim() || undefined,
      aliases: businessTypeForm.aliases,
    });
    if (result?.ok === false) throw new Error(result.message || '新增业务类型失败');
    businessTypeNotice.value = `已新增：${result.item?.name || businessTypeForm.name}（类别码 ${result.item?.code || ''}）`;
    businessTypeForm.name = '';
    businessTypeForm.code = '';
    businessTypeForm.aliases = '';
    const refreshed = await optionalApi('/api/business-types', { items: [] });
    businessTypes.value = Array.isArray(refreshed?.items) ? refreshed.items : businessTypes.value;
  } catch (error) {
    businessTypeError.value = error.message || '新增业务类型失败';
  } finally {
    businessTypeBusy.value = false;
  }
}

const userAdminRows = computed(() => (appUsers.value.length ? appUsers.value : staff.value));

async function openUserAdmin() {
  userAdminError.value = '';
  userAdminNotice.value = '';
  userAdminOpen.value = true;
  try {
    const result = await api('/api/admin/users');
    appUsers.value = Array.isArray(result?.items) ? result.items : [];
  } catch (error) {
    appUsers.value = [];
    userAdminError.value = error.message || '用户列表读取失败';
  }
}

async function saveUserRole(person, role) {
  const userid = String(person?.userid || '').trim();
  if (!userid) return;
  userAdminBusy.value = userid;
  userAdminError.value = '';
  userAdminNotice.value = '';
  try {
    const result = await api(`/api/admin/users/${encodeURIComponent(userid)}/role`, {
      method: 'PATCH',
      body: { role },
    });
    if (result?.ok === false) throw new Error(result.message || '角色变更失败');
    person.role = role;
    userAdminNotice.value = `${person.name || '该成员'} 已设为 ${role}`;
  } catch (error) {
    userAdminError.value = error.message || '角色变更失败';
  } finally {
    userAdminBusy.value = '';
  }
}

async function confirmNewOpportunity() {
  if (!intakeDraft.value?.draftId) return;
  intakeError.value = '';
  if (!validateIntakeForm()) return;
  intakeBusy.value = true;
  try {
    if (canManageOpportunity.value) {
      await apiPost(`/api/opportunity-intakes/${encodeURIComponent(intakeDraft.value.draftId)}/confirm`, {
        revision: intakeDraft.value.revision,
        requestId: requestId('opportunity-intake'),
      });
    } else {
      await apiPost(`/api/opportunity-intakes/${encodeURIComponent(intakeDraft.value.draftId)}/submit-approval`, {
        revision: intakeDraft.value.revision,
        approverUserid: intakeForm.approverUserid || undefined,
      });
    }
    newOpportunityOpen.value = false;
    intakeDraft.value = null;
    Object.assign(intakeForm, {
      name: '',
      customer: '',
      customerId: '',
      businessType: '',
      requirement: '',
      amountWan: '',
      closeDate: '',
      source: '',
      contact: '',
      contactId: '',
      contactPhone: '',
      nextStep: '',
      createCustomer: true,
      approverUserid: '',
      maintenanceOwnerUserid: '',
      decisionOwnerUserid: '',
    });
    intakeCustomerCreating.value = false;
    intakeContactCreating.value = false;
    intakeSourceCreating.value = false;
    intakeSourceDraft.value = '';
    await loadOpportunities();
    toast(canManageOpportunity.value ? '商机已建档' : '已提交审核，等待审核人确认');
  } catch (error) {
    intakeError.value = error.message || '商机建档失败';
  } finally {
    intakeBusy.value = false;
  }
}

async function createCustomerRecord() {
  const name = customerForm.name.trim();
  if (!name) {
    customerError.value = '请填写客户名称';
    return;
  }
  if (!customerCreateKey.value) {
    customerCreateKey.value = requestId('customer-create');
  }
  customerBusy.value = true;
  customerError.value = '';
  try {
    const result = await apiPost('/api/crm/companies', {
      name,
      requestId: customerCreateKey.value,
      approverUserid: customerForm.approverUserid || undefined,
      ownerUserid: customerForm.ownerUserid || undefined,
    });
    customerCreateKey.value = '';
    newCustomerOpen.value = false;
    Object.assign(customerForm, { name: '', approverUserid: '', ownerUserid: '' });
    await loadPage('customers');
    toast(result?.requiresApproval ? `已提交审核（${result.approverName || personName(result.approverUserid) || '审核人'}）` : '客户已创建');
  } catch (error) {
    if (!operationMayHaveSucceeded(error)) customerCreateKey.value = '';
    customerError.value = error.message || '客户创建失败';
  } finally {
    customerBusy.value = false;
  }
}

function toggleColumn(key) {
  if (columnKeys.value.includes(key)) {
    if (columnKeys.value.length > 1) columnKeys.value = columnKeys.value.filter((item) => item !== key);
  } else {
    columnKeys.value = [...columnKeys.value, key];
  }
}

function downloadCsv(filename, columns, rows) {
  const quote = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
  const lines = [
    columns.map((column) => quote(column.label)).join(','),
    ...rows.map((row) => columns.map((column) => quote(column.value(row))).join(',')),
  ];
  const blob = new Blob([`\uFEFF${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function exportOpportunities() {
  downloadCsv(
    `opportunities-${new Date().toISOString().slice(0, 10)}.csv`,
    [
      { label: '商机名称', value: (item) => item.name },
      { label: '客户', value: (item) => item.company || '' },
      { label: '阶段', value: (item) => stageLabel(item.stage) },
      { label: '主维护人', value: (item) => item.maintenanceOwnerName || '待分配' },
      { label: '金额', value: (item) => item.amountHidden ? '不可见' : moneyWan(item.amountYuan) },
      { label: '下一步', value: (item) => item.nextStep || '' },
    ],
    currentOpportunities.value,
  );
}

function exportContracts() {
  downloadCsv(
    `contracts-${new Date().toISOString().slice(0, 10)}.csv`,
    [
      { label: '合同号', value: (item) => item.contract_no || '' },
      { label: '客户', value: (item) => item.customer || '' },
      { label: '项目编号', value: (item) => item.project_number || '' },
      { label: '合同金额', value: (item) => moneyFenWan(item.amount_fen) },
      { label: '核验状态', value: (item) => contractStatusLabel(item.verification_status) },
      { label: '应收余额', value: (item) => moneyFenWan(item.summary?.remaining_fen) },
    ],
    filteredContracts.value,
  );
}

function cellValue(item, key) {
  if (key === 'stageName') return stageLabel(item.stage);
  if (key === 'amount') return moneyWan(item.amountYuan, item.amountHidden);
  if (key === 'closeDate') return dateOnly(item.closeDate);
  if (key === 'nextFollowupAt') return dateOnly(item.nextFollowupAt);
  if (key === 'risk') return item.stageProjectionUncertain ? '阶段待核实' : '正常';
  return item[key] || '—';
}

function statusTone(value) {
  if (['VERIFIED'].includes(value)) return 'green';
  if (['PENDING_REVIEW', 'LEGACY_UNVERIFIED'].includes(value)) return 'warning';
  if (['REJECTED', 'VOIDED', 'EXPIRED'].includes(value)) return 'red';
  return 'neutral';
}

watch(
  () => [
    ready.value,
    page.value,
    listMode.value,
    scope.value,
    stageFilter.value,
    ownerFilter.value,
    amountFilter.value,
    globalSearch.value,
    opportunityWorkspaceList.activeViewId.value,
    JSON.stringify(opportunityWorkspaceList.filter.value),
    JSON.stringify(opportunityWorkspaceList.sort.value),
  ],
  () => {
    if (ready.value && page.value === 'opportunities' && listMode.value === 'board') {
      refreshOpportunityBoard();
    }
  },
  { immediate: true },
);

start();
</script>

<template>
  <div class="workspace-web">
    <div v-if="!ready" class="app-loading">正在载入工作台…</div>
    <StateBlock
      v-else-if="errors.session"
      tone="error"
      title="工作台无法连接"
      :description="errors.session"
      action-label="刷新"
      @action="location.reload()"
    />
    <template v-else>
      <aside class="web-sidebar">
        <div class="brand-lockup">
          <span class="brand-mark">新</span>
          <div><strong>示例</strong><small>企业智能助手</small></div>
        </div>
        <nav class="primary-nav" aria-label="主要模块">
          <button
            v-for="item in visiblePages"
            :key="item.key"
            type="button"
            :class="{ active: page === item.key }"
            @click="navigate(item.key)"
          >
            <AppIcon :name="item.icon" :size="19" />
            <span>{{ item.label }}</span>
            <AppIcon v-if="page === item.key" name="chevron-right" :size="15" />
          </button>
        </nav>
        <div class="sidebar-caption">业务协作</div>
        <nav class="secondary-nav" aria-label="业务协作">
          <button
            type="button"
            :class="{ active: page === 'projects' }"
            @click="navigate('projects')"
          ><AppIcon name="briefcase" :size="18" /> 项目管理</button>
          <button
            type="button"
            :class="{ active: page === 'numbers' }"
            @click="navigate('numbers')"
          ><AppIcon name="number" :size="18" /> 项目编号</button>
        </nav>
        <div class="sidebar-footer">
          <span>数据来自 Twenty</span>
          <small>权限与阶段规则实时校验</small>
        </div>
      </aside>

      <div class="web-main-shell">
        <header class="web-topbar">
          <div class="global-search">
            <AppIcon name="search" :size="18" />
            <input v-model="globalSearch" type="search" placeholder="搜索客户、商机、合同" aria-label="全局搜索" />
            <span>{{ globalSearchLoading ? '搜索中' : (globalSearch ? '搜索' : '全局搜索') }}</span>
            <div v-if="globalSearch.trim().length >= 2 && (globalSearchLoading || globalSearchResults || globalSearchError)" class="global-search-results" style="position:absolute;top:42px;left:0;width:min(460px,calc(100vw - 40px));z-index:40;background:#fff;border:1px solid #e5e7eb;border-radius:10px;box-shadow:0 12px 30px rgba(0,0,0,.12);padding:8px;max-height:360px;overflow:auto">
              <div v-if="globalSearchLoading" class="muted" style="padding:8px">搜索中…</div>
              <div v-if="globalSearchError" class="inline-alert partial" style="margin:4px">{{ globalSearchError }}</div>
              <div v-if="!globalSearchLoading && !globalSearchError && !globalSearchResults?.contacts?.length && !globalSearchResults?.opportunities?.length && !globalSearchResults?.customers?.length" class="muted" style="padding:8px">没有匹配结果</div>
              <div v-if="globalSearchResults?.contacts?.length" class="search-result-group">
                <small style="display:block;padding:4px 8px;color:#6b7280">联系人</small>
                <button
                  v-for="item in (globalSearchResults?.contacts || [])"
                  :key="`c-${item.id}`"
                  type="button"
                  style="display:block;width:100%;text-align:left;border:0;background:transparent;padding:7px 8px;border-radius:6px;cursor:pointer"
                  @click="openSearchCustomer(item)"
                >
                  <strong>{{ item.name }}</strong>
                  <span style="color:#6b7280;margin-left:6px">{{ item.company }} · {{ item.phone || '无电话' }}</span>
                  <small v-if="item.opportunities?.length" style="display:block;color:#6b7280">商机：{{ item.opportunities.map((opp) => opp.name).join('、') }}</small>
                </button>
              </div>
              <div v-if="globalSearchResults?.opportunities?.length" class="search-result-group">
                <small style="display:block;padding:4px 8px;color:#6b7280">商机</small>
                <button
                  v-for="item in (globalSearchResults?.opportunities || [])"
                  :key="`o-${item.id}`"
                  type="button"
                  style="display:block;width:100%;text-align:left;border:0;background:transparent;padding:7px 8px;border-radius:6px;cursor:pointer"
                  @click="openSearchOpportunity(item)"
                >
                  <strong>{{ item.name }}</strong>
                  <span style="color:#6b7280;margin-left:6px">{{ item.company }}</span>
                  <small v-if="item.contacts?.length" style="display:block;color:#6b7280">联系人：{{ item.contacts.map((contact) => contact.name).join('、') }}</small>
                </button>
              </div>
              <div v-if="globalSearchResults?.customers?.length" class="search-result-group">
                <small style="display:block;padding:4px 8px;color:#6b7280">客户</small>
                <button
                  v-for="item in (globalSearchResults?.customers || [])"
                  :key="`cu-${item.id}`"
                  type="button"
                  style="display:block;width:100%;text-align:left;border:0;background:transparent;padding:7px 8px;border-radius:6px;cursor:pointer"
                  @click="openSearchCustomer(item)"
                >
                  <strong>{{ item.name }}</strong>
                  <span style="color:#6b7280;margin-left:6px">{{ item.industry || '' }}</span>
                </button>
              </div>
            </div>
          </div>
          <div class="topbar-actions">
            <button
              v-if="isAdminUser"
              class="topbar-notification"
              type="button"
              @click="openUserAdmin"
            >
              <AppIcon name="user" :size="17" />
              <span>用户权限</span>
            </button>
            <button
              v-if="isAdminUser || String(me?.roleCode || me?.role || '') === 'partner'"
              class="topbar-notification"
              type="button"
              @click="openBusinessTypes"
            >
              <AppIcon name="work" :size="17" />
              <span>业务类型</span>
            </button>
            <button class="topbar-notification" type="button" @click="navigate('notifications')">
              <AppIcon name="message" :size="17" />
              <span>通知</span>
            </button>
            <span class="data-status" :class="{ stale: activeDataError }">
              {{ activeDataError ? '部分数据读取失败' : '数据已同步' }}
            </span>
            <div class="user-chip">
              <span class="avatar">{{ initials(me?.name) }}</span>
              <div><strong>{{ me?.name }}</strong><small>{{ me?.roleName || me?.role }}</small></div>
            </div>
          </div>
        </header>

        <main class="web-content">
          <section v-if="page !== 'numbers'" class="page-heading">
            <div>
              <p>个人工作台 / {{ pageTitle }}</p>
              <h1>{{ pageTitle }}</h1>
              <span>{{ pageSubtitle }}</span>
            </div>
            <div class="page-heading-actions">
              <button class="button secondary" type="button" :disabled="refreshing" @click="refreshCurrent">
                <AppIcon name="refresh" :size="16" /> {{ refreshing ? '刷新中…' : '刷新' }}
              </button>
              <button
                v-if="pageModule() && (page === 'contracts' ? financialPermission : canWriteCrm)"
                class="button secondary"
                type="button"
                @click="openImportExport()"
              >
                <AppIcon name="download" :size="16" /> 导入导出
              </button>
              <button
                v-if="page === 'contracts' && canWriteContracts"
                class="button secondary"
                type="button"
                @click="openContractOperations({ create: true })"
              >
                <AppIcon name="plus" :size="16" /> 新建合同
              </button>
              <button
                v-if="page === 'opportunities'"
                class="button primary"
                type="button"
                @click="openNewOpportunity"
              >
                <AppIcon name="plus" :size="16" /> 新建商机
              </button>
              <button
                v-else-if="page === 'customers' && canCreateCustomer"
                class="button primary"
                type="button"
                @click="newCustomerOpen = true; customerError = ''"
              >
                <AppIcon name="plus" :size="16" /> 新增客户
              </button>
            </div>
          </section>

          <template v-if="page === 'home'">
            <WorkbenchOverviewMatrix
              :departments="overviewDepartments.map((dept) => ({ value: dept, label: dept }))"
              @drilldown="handleOverviewDrilldown"
            />
            <section class="metric-grid">
              <button
                v-for="metric in workbenchMetrics"
                :key="metric.label"
                class="metric-card"
                :class="`tone-${metric.tone}`"
                type="button"
                @click="navigateMetric(metric)"
              >
                <span>{{ metric.label }}</span>
                <strong>{{ metric.value }}</strong>
                <small>{{ metric.note }}</small>
              </button>
            </section>

            <StateBlock
              v-if="errors.workbench"
              tone="error"
              title="工作总览读取失败"
              :description="errors.workbench"
              action-label="重试"
              @action="loadPage('home')"
            />
            <div v-else-if="errors.today" class="inline-alert partial">
              <AppIcon name="alert" :size="16" />
              <span>今日待办读取失败：{{ errors.today }}。数字显示为未知，不按 0 处理。</span>
            </div>

            <section v-if="!errors.workbench" class="dashboard-grid">
              <article class="content-panel span-main">
                <header class="panel-heading">
                  <div><h2>今日行动</h2><p>按当前账号范围汇总的待办、逾期与跟进。</p></div>
                  <button class="text-button" type="button" @click="navigate('opportunities')">查看商机</button>
                </header>
                <div v-if="workbenchActions.length" class="agenda-list">
                  <button
                    v-for="(item, index) in workbenchActions"
                    :key="item.id || index"
                    type="button"
                    class="agenda-row"
                    @click="openAgenda(item)"
                  >
                    <span class="agenda-marker" :class="{ overdue: isOverdue(item.dueAt) }" />
                    <div>
                      <strong>{{ item.title || item.name || '待办事项' }}</strong>
                      <p>{{ item.nextStep || item.detail || item.projectName || '请打开业务记录继续办理' }}</p>
                    </div>
                    <StatusPill :tone="isOverdue(item.dueAt) ? 'red' : 'blue'">
                      {{ dateTime(item.dueAt || item.nextFollowupAt) }}
                    </StatusPill>
                    <AppIcon name="chevron-right" :size="16" />
                  </button>
                </div>
                <StateBlock v-else title="今天没有紧急待办" description="新的跟进和交接会在这里出现。" />
              </article>

              <article class="content-panel">
                <header class="panel-heading">
                  <div><h2>示例分析</h2><p>基于当前用户可读数据生成确定性摘要。</p></div>
                  <StatusPill tone="green">实时读取</StatusPill>
                </header>
                <div class="analysis-card">
                  <span class="analysis-spark">AI</span>
                  <p v-if="visibleOpportunities.length">
                    当前可见 <b>{{ visibleOpportunities.length }}</b> 条在办商机，
                    <b>{{ currentOpportunities.filter((item) => isOverdue(item.nextFollowupAt)).length }}</b> 条跟进已逾期。
                    建议先处理逾期记录，再核对阶段待核实商机。
                  </p>
                  <p v-else>当前没有可见的在办商机。新建商机或接收线索后，这里会生成经营摘要。</p>
                  <div class="analysis-references">
                    <span>依据 {{ visibleOpportunities.length }} 条业务记录</span>
                    <span>数据时间 {{ lastUpdated ? dateTime(lastUpdated) : dateTime(workbench?.dataTime) }}</span>
                  </div>
                </div>
              </article>

              <article class="content-panel span-main">
                <header class="panel-heading">
                  <div><h2>重点项目</h2><p>当前权限范围内、最近更新的在办项目。</p></div>
                  <button class="text-button" type="button" @click="navigate('projects')">查看全部项目</button>
                </header>
                <div v-if="workbench?.projects?.length" class="project-grid">
                  <article v-for="project in workbench.projects.slice(0, 6)" :key="project.id">
                    <StatusPill tone="blue">{{ project.stage || '推进中' }}</StatusPill>
                    <h3>{{ project.name }}</h3>
                    <p>{{ project.company || '未关联客户' }}</p>
                    <small>更新于 {{ dateTime(project.updatedAt) }}</small>
                  </article>
                </div>
                <StateBlock v-else title="暂无可见项目" description="项目数据为空或当前账号没有读取范围。" />
              </article>

              <QuickCreatePanel @create="handleQuickCreate" />
            </section>
            <FollowPlansPanel
              compact
              :staff="staff"
              @open-full="navigate('follow-plans')"
              @changed="loadPage('home')"
            />
          </template>

          <template v-else-if="page === 'leads'">
            <LeadWorkspacePanel
              :enabled="ready && page === 'leads'"
              :user-id="me?.userid || ''"
              :role="me?.role || me?.roleCode || ''"
              :initial-scope="leadDrillScope"
              :create-request="leadCreateRequest"
              :staff="staff"
              :companies="companies"
              @context-change="Object.assign(leadExportContext, $event)"
              @changed="loadPage('home')"
            />
          </template>

          <template v-else-if="page === 'opportunities'">
            <section
              class="content-panel list-panel workspace-data-panel"
              :class="[
                `density-${activeOpportunityView.density}`,
                { 'list-fullscreen': activeOpportunityView.fullscreen },
              ]"
            >
              <header class="scope-tabs">
                <button type="button" :class="{ active: scope === 'all' }" @click="scope = 'all'">全部可见</button>
                <button type="button" :class="{ active: scope === 'mine' }" @click="scope = 'mine'">我的{{ page === 'leads' ? '线索' : '商机' }}</button>
                <button type="button" :class="{ active: scope === 'collab' }" @click="scope = 'collab'">我协作的</button>
                <button type="button" :class="{ active: scope === 'department' }" @click="scope = 'department'">部门{{ page === 'leads' ? '线索' : '商机' }}</button>
                <button type="button" :class="{ active: scope === 'ended' }" @click="scope = 'ended'">结束态</button>
              </header>
              <WorkspaceListControls
                :controller="activeOpportunityWorkspaceList"
                hide-views
                :can-delete="['admin', 'partner', 'commerce'].includes(String(me?.role || me?.roleCode || ''))"
              />
              <div class="list-mode-row">
                <div v-if="page === 'opportunities'" class="segmented-toggle">
                  <button type="button" :class="{ active: listMode === 'table' }" @click="listMode = 'table'">列表</button>
                  <button type="button" :class="{ active: listMode === 'board' }" @click="listMode = 'board'">看板</button>
                </div>
                <button class="text-button" type="button" @click="exportOpportunities">
                  <AppIcon name="download" :size="15" /> 导出当前结果
                </button>
              </div>

              <StateBlock
                v-if="errors.opportunities || activeOpportunityView.queryError"
                tone="error"
                title="业务列表读取失败"
                :description="errors.opportunities || activeOpportunityView.queryError"
                action-label="重试"
                @action="loadPage(page); activeOpportunityWorkspaceList.refresh()"
              />
              <StateBlock
                v-else-if="state.loading.opportunities || activeOpportunityView.queryLoading"
                tone="loading"
                title="正在读取业务数据"
              />
              <StateBlock
                v-else-if="showLeadEmpty"
                tone="empty"
                :title="page === 'leads' ? '当前没有待处理线索' : '当前没有可见商机'"
                :description="page === 'leads' ? '新线索进入后会在这里显示。' : '调整筛选范围，或新建一条商机。'"
                :action-label="page === 'opportunities' ? '新建商机' : ''"
                @action="newOpportunityOpen = true"
              />

              <div v-else-if="page === 'opportunities' && listMode === 'board'" class="opportunity-board">
                <div v-if="opportunityBoard.error" class="inline-alert partial board-alert">
                  <AppIcon name="alert" :size="16" />
                  <span>{{ opportunityBoard.error }}</span>
                  <button class="text-button" type="button" @click="refreshOpportunityBoard">重试</button>
                </div>
                <div v-else-if="opportunityBoard.warning" class="inline-alert partial board-alert">
                  <AppIcon name="alert" :size="16" />
                  <span>{{ opportunityBoard.warning }}</span>
                </div>
                <div v-if="opportunityBoard.loading" class="board-loading">正在汇总全部授权商机…</div>
                <section
                  v-for="stage in boardStages"
                  :key="stage"
                  class="board-column"
                  @dragover.prevent
                  @drop.prevent="scope !== 'ended' && onDrop(stage)"
                >
                  <header>
                    <div>
                      <h3>{{ stageLabel(stage) }}</h3>
                      <small>
                        {{ categorySummary(stage).count }} 条 ·
                        {{ categorySummary(stage).amountHidden || categorySummary(stage).amountFen == null
                          ? '金额不可见'
                          : moneyFenWan(categorySummary(stage).amountFen) }}
                      </small>
                    </div>
                    <span>{{ categorySummary(stage).count }}</span>
                  </header>
                  <div class="board-cards">
                    <button
                      v-for="item in visibleCardsForStage(stage)"
                      :key="item.id"
                      class="opportunity-card"
                      type="button"
                      :draggable="scope !== 'ended'"
                      @dragstart="onDragStart(item, $event)"
                      @click="openOpportunity(item.id)"
                    >
                      <div class="card-topline">
                        <StatusPill tone="blue">{{ stageLabel(item.stage) }}</StatusPill>
                        <span v-if="item.stageProjectionUncertain" class="risk-flag">待核实</span>
                      </div>
                      <h4>{{ item.name }}</h4>
                      <p>{{ item.company || '未关联客户' }}</p>
                      <strong>{{ moneyWan(item.amountYuan, item.amountHidden) }}</strong>
                      <div class="card-owner">
                        <span>{{ initials(item.ownerName) }}</span>
                        <small>当前主办 {{ item.ownerName || '待分配' }}</small>
                      </div>
                      <div class="card-next">
                        <span>{{ item.nextStep || '请补充下一步动作' }}</span>
                        <time :class="{ overdue: isOverdue(item.nextFollowupAt) }">
                          {{ dateOnly(item.nextFollowupAt) }}
                        </time>
                      </div>
                    </button>
                    <button
                      v-if="groupedByStage(stage).length > 8"
                      class="board-more"
                      type="button"
                      @click="toggleStageExpand(stage)"
                    >
                      {{ expandedStages.has(stage) ? '收起' : `查看其余 ${groupedByStage(stage).length - 8} 条` }}
                    </button>
                    <div v-if="!opportunityBoard.loading && groupedByStage(stage).length === 0" class="board-empty">暂无商机</div>
                  </div>
                </section>
              </div>

              <div v-else class="table-wrap">
                <table class="data-table">
                  <thead>
                    <tr>
                      <th class="selection-column">
                        <input
                          type="checkbox"
                          :checked="opportunityPageSelected"
                          aria-label="选择当前页全部记录"
                          @change="activeOpportunityWorkspaceList.toggleSelectPage()"
                        />
                      </th>
                      <th class="record-column">记录</th>
                      <th
                        v-for="column in selectedColumns"
                        :key="column.key"
                        :class="{ 'sort-active': activeOpportunityWorkspaceList.sort.value.some((item) => item.field === column.key), [`fixed-${column.fixed}`]: Boolean(column.fixed) }"
                        :style="{ width: `${column.width}px`, minWidth: `${column.width}px` }"
                        @click="activeOpportunityWorkspaceList.setSort(column.key)"
                      >
                        <span>{{ column.label }}</span>
                        <small v-if="activeOpportunityWorkspaceList.sort.value.find((item) => item.field === column.key)">
                          {{ activeOpportunityWorkspaceList.sort.value.find((item) => item.field === column.key).direction === 'asc' ? '↑' : '↓' }}
                        </small>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="item in currentOpportunities" :key="item.id" @click="openOpportunity(item.id)">
                      <td class="selection-column" @click.stop>
                        <input
                          type="checkbox"
                          :checked="activeOpportunityWorkspaceList.selectedIds.value.includes(String(item.id))"
                          :aria-label="`选择${item.name}`"
                          @change="activeOpportunityWorkspaceList.toggleSelection(item.id)"
                        />
                      </td>
                      <td>
                        <div class="table-primary">
                          <span class="table-icon"><AppIcon name="opportunity" :size="17" /></span>
                          <div><strong>{{ item.name }}</strong><small>{{ item.customer || '商机记录' }}</small></div>
                        </div>
                      </td>
                      <td
                        v-for="column in selectedColumns"
                        :key="column.key"
                        :class="{ [`fixed-${column.fixed}`]: Boolean(column.fixed) }"
                      >
                        <StatusPill v-if="column.key === 'stageName'" tone="blue">{{ stageLabel(item.stage) }}</StatusPill>
                        <span v-else :class="{ warning: column.key === 'risk' && item.stageProjectionUncertain }">
                          {{ cellValue(item, column.key) }}
                        </span>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <WorkspaceListPager :controller="activeOpportunityWorkspaceList" />
            </section>
          </template>

          <template v-else-if="page === 'customers'">
            <section
              class="content-panel list-panel workspace-data-panel"
              :class="[`density-${customerListView.density}`, { 'list-fullscreen': customerListView.fullscreen }]"
            >
              <header class="scope-tabs">
                <button type="button" :class="{ active: customerFilter === 'all' }" @click="customerFilter = 'all'">全部客户</button>
                <button type="button" :class="{ active: customerFilter === 'mine' }" @click="customerFilter = 'mine'">我维护</button>
                <button type="button" :class="{ active: customerFilter === 'department' }" @click="customerFilter = 'department'">部门客户</button>
                <button type="button" :class="{ active: customerFilter === 'collab' }" @click="customerFilter = 'collab'">与我协作</button>
              </header>
              <WorkspaceListControls
                :controller="customerWorkspaceList"
                hide-views
                :can-delete="['admin', 'partner', 'commerce'].includes(String(me?.role || me?.roleCode || ''))"
              />
              <div v-if="errors.accounts && customerRows.length > 0" class="inline-alert partial">
                <AppIcon name="alert" :size="16" />
                <span>{{ errors.accounts }}</span>
              </div>
              <div v-if="customerRecordError" class="inline-alert partial">
                <AppIcon name="alert" :size="16" />
                <span>客户详情读取失败：{{ customerRecordError }}</span>
              </div>
              <StateBlock
                v-if="errors.accounts && customerRows.length === 0"
                tone="error"
                title="客户数据读取失败"
                :description="errors.accounts"
                action-label="重试"
                @action="loadPage('customers')"
              />
              <StateBlock
                v-else-if="(state.loading.accounts || customerListView.queryLoading) && customerRows.length === 0 && !errors.accounts"
                tone="loading"
                title="正在读取客户资料"
              />
              <StateBlock
                v-else-if="customerListView.queryError"
                tone="error"
                title="客户列表查询失败"
                :description="customerListView.queryError"
                action-label="重试"
                @action="customerWorkspaceList.refresh()"
              />
              <StateBlock v-else-if="showAccountEmpty" title="暂无客户记录" description="当前账号范围内没有可读取的客户。" />
              <div v-else class="table-wrap customer-table-wrap">
                <table class="data-table customer-table">
                  <thead>
                    <tr>
                      <th class="selection-column">
                        <input
                          type="checkbox"
                          :checked="customerPageSelected"
                          aria-label="选择当前页全部客户"
                          @change="customerWorkspaceList.toggleSelectPage()"
                        />
                      </th>
                      <th
                        v-for="column in selectedCustomerColumns"
                        :key="column.key"
                        :class="{ 'sort-active': customerWorkspaceList.sort.value.some((item) => item.field === column.key), [`fixed-${column.fixed}`]: Boolean(column.fixed) }"
                        :style="{ width: `${column.width}px`, minWidth: `${column.width}px` }"
                        @click="customerWorkspaceList.setSort(column.key)"
                      >
                        <span>{{ column.label }}</span>
                        <small v-if="customerWorkspaceList.sort.value.find((item) => item.field === column.key)">
                          {{ customerWorkspaceList.sort.value.find((item) => item.field === column.key).direction === 'asc' ? '↑' : '↓' }}
                        </small>
                      </th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="account in customerRows" :key="account.id" @click="openCustomer(account)">
                      <td class="selection-column" @click.stop>
                        <input
                          type="checkbox"
                          :checked="customerWorkspaceList.selectedIds.value.includes(String(account.id))"
                          :aria-label="`选择${account.name}`"
                          @change="customerWorkspaceList.toggleSelection(account.id)"
                        />
                      </td>
                      <td
                        v-for="column in selectedCustomerColumns"
                        :key="column.key"
                        :class="{ [`fixed-${column.fixed}`]: Boolean(column.fixed) }"
                      >
                        <div class="table-primary">
                          <template v-if="column.key === 'name'">
                            <span class="table-icon customer"><AppIcon name="customer" :size="17" /></span>
                            <div><strong>{{ account.name }}</strong><small>{{ (account.memberNames || []).join('、') || '单位档案' }} · {{ customerAssociationLabel(account) }}</small></div>
                          </template>
                          <button
                            v-else-if="column.key === 'contactCount'"
                            class="link-button"
                            type="button"
                            @click.stop="openCustomerTab(account, 'contacts')"
                          >{{ customerCellValue(account, column.key) }}</button>
                          <StatusPill v-else-if="column.key === 'kind'" tone="neutral">
                            {{ customerCellValue(account, column.key) }}
                          </StatusPill>
                          <span v-else>{{ customerCellValue(account, column.key) }}</span>
                        </div>
                      </td>
                      <td><button class="link-button" type="button" @click.stop="openCustomerTab(account, 'overview')">查看关系</button></td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <WorkspaceListPager :controller="customerWorkspaceList" />
            </section>
          </template>

          <template v-else-if="page === 'follow-plans'">
            <FollowPlansPanel
              :staff="staff"
              @changed="loadPage('follow-plans')"
              @open-full="navigate('follow-plans')"
            />
          </template>

          <template v-else-if="page === 'notifications'">
            <NotificationCenterPanel />
          </template>

          <template v-else-if="page === 'tasks'">
            <section class="content-panel list-panel work-queue-panel">
              <header class="scope-tabs">
                <button type="button" class="active">本人任务</button>
                <StatusPill tone="neutral">{{ tasks.length }} 条协作任务</StatusPill>
                <StatusPill v-if="taskSummary.tasks?.length" tone="blue">
                  汇总 {{ taskSummary.tasks.length }} 条
                </StatusPill>
                <button
                  v-if="['admin', 'partner', 'sales', 'commerce'].includes(String(me?.role || me?.roleCode || ''))"
                  class="button primary"
                  type="button"
                  @click="openTaskAssign"
                >
                  <AppIcon name="plus" :size="15" /> 分配任务
                </button>
              </header>
              <StateBlock
                v-if="errors.tasks && !tasks.length"
                tone="error"
                title="任务列表读取失败"
                :description="errors.tasks"
                action-label="重试"
                @action="loadTasks"
              />
              <div v-else-if="errors.tasks" class="inline-alert partial">
                <AppIcon name="alert" :size="16" /><span>{{ errors.tasks }}</span>
              </div>
              <StateBlock v-else-if="state.loading.tasks" tone="loading" title="正在读取任务" />
              <StateBlock
                v-else-if="!tasks.length"
                title="当前没有可办理任务"
                description="任务派发或接单后会进入这里。"
              />
              <div v-else class="work-queue-list">
                <article v-for="task in tasks" :key="task.task_id" class="work-item">
                  <div class="work-item-main">
                    <div>
                      <StatusPill :tone="task.status === 'IN_REVIEW' ? 'warning' : 'blue'">{{ draftStatusLabel(task.status) }}</StatusPill>
                      <h3>{{ task.title }}</h3>
                      <p>{{ task.project_number || '未关联项目' }} · 截止 {{ dateOnly(task.due_at) }}</p>
                    </div>
                    <small>负责人 {{ task.assignee_name || personName(task.assignee_user_id) || '待分配' }}</small>
                  </div>
                  <div class="work-item-actions">
                    <button v-if="task.status === 'TODO'" class="button primary" type="button" @click="openTaskDialog(task, 'accept')">接单</button>
                    <button v-if="['IN_PROGRESS','BLOCKED'].includes(task.status)" class="button secondary" type="button" @click="openTaskDialog(task, 'progress')">报进展</button>
                    <button v-if="task.status === 'IN_PROGRESS'" class="button secondary" type="button" @click="openTaskDialog(task, 'block')">报阻塞</button>
                    <button v-if="task.status === 'IN_PROGRESS'" class="button primary" type="button" @click="openTaskDialog(task, 'submit')">提交验收</button>
                    <button v-if="task.status === 'IN_REVIEW' && canReviewTask(task)" class="button primary" type="button" @click="openTaskDialog(task, 'review')">审核通过</button>
                    <button v-if="task.status === 'IN_REVIEW' && canReviewTask(task)" class="button ghost" type="button" @click="openTaskDialog(task, 'reject')">退回</button>
                    <button v-if="['TODO','IN_PROGRESS','BLOCKED'].includes(task.status)" class="button ghost" type="button" @click="openTaskDialog(task, 'extension')">申请延期</button>
                  </div>
                </article>
              </div>
              <template v-if="pendingExtensions.length">
                <div class="section-heading"><div><h4>待审批延期</h4><p>仅管理员可处理。</p></div></div>
                <div class="work-queue-list compact">
                  <article v-for="extension in pendingExtensions" :key="extension.id" class="work-item">
                    <div class="work-item-main">
                      <div><h3>{{ extension.task_id }}</h3><p>{{ extension.reason }} · 新截止 {{ dateTime(extension.new_due) }}</p></div>
                    </div>
                    <div class="work-item-actions">
                      <button class="button primary" type="button" :disabled="taskBusy" @click="decideTaskExtension(extension, true)">批准</button>
                      <button class="button ghost" type="button" :disabled="taskBusy" @click="decideTaskExtension(extension, false)">退回</button>
                    </div>
                  </article>
                </div>
              </template>
            </section>
          </template>

          <template v-else-if="page === 'pending'">
            <section class="content-panel list-panel work-queue-panel">
              <header class="scope-tabs">
                <StatusPill tone="warning">待我确认 {{ pendingWork.toConfirm.length }}</StatusPill>
                <StatusPill tone="blue">我发起 {{ pendingWork.mine.length }}</StatusPill>
                <StatusPill tone="green">已执行 {{ pendingWork.executed.length }}</StatusPill>
              </header>
              <StateBlock
                v-if="errors.pending && !pendingWork.toConfirm.length && !pendingWork.mine.length"
                tone="error"
                title="确认中心读取失败"
                :description="errors.pending"
                action-label="重试"
                @action="loadPendingWork"
              />
              <div v-else-if="errors.pending" class="inline-alert partial">
                <AppIcon name="alert" :size="16" /><span>{{ errors.pending }}</span>
              </div>
              <StateBlock v-else-if="state.loading.pending" tone="loading" title="正在读取待确认事项" />
              <div v-else class="pending-columns">
                <section v-for="group in [
                  { key: 'toConfirm', title: '待我确认', rows: pendingWork.toConfirm, tone: 'warning' },
                  { key: 'mine', title: '我发起', rows: pendingWork.mine, tone: 'blue' },
                  { key: 'executed', title: '已执行', rows: pendingWork.executed, tone: 'green' },
                ]" :key="group.key" class="pending-column">
                  <header><h3>{{ group.title }}</h3><StatusPill :tone="group.tone">{{ group.rows.length }}</StatusPill></header>
                  <div v-if="group.rows.length" class="pending-list">
                    <button v-for="draft in group.rows" :key="draft.id" type="button" @click="openDraft(draft)">
                      <div><strong>{{ draft.summary || draft.targetLabel || '业务变更' }}</strong><small>{{ draftStatusLabel(draft.status) }}<template v-if="draft.initiatorName"> · 发起人 {{ draft.initiatorName }}</template><template v-if="draft.approverName"> · 审核人 {{ draft.approverName }}</template><template v-if="draft.rejectReason"> · 退回：{{ draft.rejectReason }}</template></small></div>
                      <StatusPill :tone="draft.status === 'SUCCEEDED' ? 'green' : 'neutral'">{{ draftStatusLabel(draft.status) }}</StatusPill>
                    </button>
                  </div>
                  <StateBlock v-else title="暂无记录" description="新的业务变更会进入这里。" />
                </section>
              </div>
            </section>
          </template>

          <template v-else-if="page === 'projects'">
            <section class="content-panel list-panel project-list-panel">
              <header class="scope-tabs">
                <button type="button" :class="{ active: projectFilter === 'all' }" @click="projectFilter = 'all'">全部项目</button>
                <button type="button" :class="{ active: projectFilter === 'mine' }" @click="projectFilter = 'mine'">我负责的</button>
                <button type="button" :class="{ active: projectFilter === 'unassigned' }" @click="projectFilter = 'unassigned'">负责人待补齐</button>
                <button type="button" :class="{ active: projectFilter === 'spare' }" @click="projectFilter = 'spare'">备品备件</button>
              </header>
              <div class="list-toolbar">
                <div class="toolbar-search">
                  <AppIcon name="search" :size="17" />
                  <input v-model="globalSearch" type="search" placeholder="搜索项目名称、编号、客户或阶段" />
                </div>
                <StatusPill tone="neutral">{{ filteredProjects.length }} 个可见项目</StatusPill>
              </div>
              <StateBlock
                v-if="errors.projects"
                tone="error"
                title="项目数据读取失败"
                :description="errors.projects"
                action-label="重试"
                @action="loadProjects"
              />
              <StateBlock v-else-if="state.loading.projects" tone="loading" title="正在读取项目" />
              <StateBlock
                v-else-if="filteredProjects.length === 0"
                title="当前没有可见项目"
                description="调整筛选范围，或由项目负责人补充项目成员。"
              />
              <div v-else class="project-workspace-grid">
                <button
                  v-for="project in filteredProjects"
                  :key="project.id"
                  class="project-workspace-card"
                  type="button"
                  @click="openProject(project)"
                >
                  <div class="project-workspace-top">
                    <span class="project-number">{{ project.number || '未编号' }}</span>
                    <StatusPill tone="blue">{{ project.stage || '推进中' }}</StatusPill>
                  </div>
                  <h3>{{ project.name }}</h3>
                  <p>{{ project.company || '未关联客户' }}</p>
                  <div class="project-owner-line">
                    <span v-for="(owner, role) in (project.owners || {})" :key="role" :title="`${({ business: '业务', technical: '技术', commerce: '商务', finance: '财务' })[role] || role}负责人`">
                      {{ initials(projectOwnerName(owner)) }}
                    </span>
                    <small>{{ project.deliveryDate ? `计划交付 ${dateOnly(project.deliveryDate)}` : '未设置交付日期' }}</small>
                  </div>
                  <div class="project-card-foot">
                    <span>{{ project.businessType || '类型未填' }}</span>
                    <span>{{ project.requirement || '需求待补充' }}</span>
                  </div>
                </button>
              </div>
            </section>
          </template>

          <template v-else-if="page === 'numbers'">
            <section class="number-showcase">
              <header class="number-showcase-head">
                <div>
                  <span class="number-eyebrow">PROJECT NUMBERS</span>
                  <h2>项目编号</h2>
                  <p>全部项目编号一览，按编号核对项目归属与进度。</p>
                </div>
                <div class="number-showcase-kpis">
                  <div><strong>{{ filteredProjectNumbers.length }}</strong><small>编号条目</small></div>
                  <div><strong>{{ projectNumbers.types.length }}</strong><small>项目类型</small></div>
                </div>
              </header>
              <div class="number-showcase-toolbar">
                <div class="number-search">
                  <AppIcon name="search" :size="17" />
                  <input v-model="numberQuery" type="search" placeholder="搜索项目编号或名称" />
                </div>
                <StatusPill tone="neutral">{{ filteredProjectNumbers.length }} 条</StatusPill>
              </div>
              <StateBlock
                v-if="errors.numbers"
                tone="error"
                title="项目编号读取失败"
                :description="errors.numbers"
                action-label="重试"
                @action="loadProjectNumbers"
              />
              <StateBlock v-else-if="state.loading.numbers" tone="loading" title="正在读取项目编号" />
              <StateBlock v-else-if="filteredProjectNumbers.length === 0" title="没有匹配编号" description="调整关键词后重试。" />
              <div v-else class="project-number-grid">
                <article v-for="item in filteredProjectNumbers" :key="`${item.source}-${item.id}-${item.number}`" class="project-number-card">
                  <div class="project-number-card-top">
                    <strong>{{ item.number || '未编号' }}</strong>
                    <span>{{ item.businessType || '未分类' }}</span>
                  </div>
                  <h3>{{ item.name || '未命名项目' }}</h3>
                  <div class="project-number-card-foot">
                    <span>{{ item.source || '项目编号' }}</span>
                    <AppIcon name="opportunity" :size="15" />
                  </div>
                </article>
              </div>
            </section>
          </template>

          <template v-else-if="page === 'contracts'">
            <StateBlock
              v-if="!financialPermission"
              tone="empty"
              title="当前岗位无合同查看权限"
              description="合同金额、核验状态和回款台账仅向财务、合伙人和管理员开放。"
            />
            <section
              v-else
              class="content-panel list-panel workspace-data-panel"
              :class="[`density-${contractListView.density}`, { 'list-fullscreen': contractListView.fullscreen }]"
            >
              <header class="scope-tabs">
                <button type="button" :class="{ active: contractFilter === 'all' }" @click="contractFilter = 'all'">全部</button>
                <button type="button" :class="{ active: contractFilter === 'pending' }" @click="contractFilter = 'pending'">待核验</button>
                <button type="button" :class="{ active: contractFilter === 'receivable' }" @click="contractFilter = 'receivable'">待收款</button>
                <button type="button" :class="{ active: contractFilter === 'expiring' }" @click="contractFilter = 'expiring'">即将到期</button>
              </header>
              <WorkspaceListControls
                :controller="contractWorkspaceList"
                hide-views
                :can-delete="['admin', 'partner', 'commerce'].includes(String(me?.role || me?.roleCode || ''))"
              />
              <div class="list-mode-row">
                <button class="text-button" type="button" @click="exportContracts">
                  <AppIcon name="download" :size="15" /> 导出当前结果
                </button>
              </div>
              <div v-if="showFinanceQualityWarning" class="inline-alert partial finance-quality-alert">
                <AppIcon name="alert" :size="16" />
                <span>{{ financeQuality.message }}。系统不会自动删除或补挂数据。</span>
                <button type="button" class="icon-button" aria-label="关闭财务数据提示" title="关闭提示" @click="financeQualityDismissed = true">
                  <AppIcon name="close" :size="14" />
                </button>
              </div>
              <StateBlock
                v-if="errors.contracts"
                tone="error"
                title="合同台账读取失败"
                :description="errors.contracts"
                action-label="重试"
                @action="loadPage('contracts')"
              />
              <StateBlock v-else-if="state.loading.contracts || contractListView.queryLoading" tone="loading" title="正在读取合同台账" />
              <StateBlock
                v-else-if="contractListView.queryError"
                tone="error"
                title="合同列表查询失败"
                :description="contractListView.queryError"
                action-label="重试"
                @action="contractWorkspaceList.refresh()"
              />
              <StateBlock v-else-if="filteredContracts.length === 0" title="暂无合同记录" description="合同草稿和核验记录会在这里显示。" />
              <div v-else class="table-wrap">
                <table class="data-table">
                  <thead>
                    <tr>
                      <th class="selection-column">
                        <input
                          type="checkbox"
                          :checked="contractPageSelected"
                          aria-label="选择当前页全部合同"
                          @change="contractWorkspaceList.toggleSelectPage()"
                        />
                      </th>
                      <th class="record-column">合同号</th>
                      <th
                        v-for="column in selectedContractColumns"
                        :key="column.key"
                        :class="{ 'sort-active': contractWorkspaceList.sort.value.some((item) => item.field === column.key), [`fixed-${column.fixed}`]: Boolean(column.fixed) }"
                        :style="{ width: `${column.width}px`, minWidth: `${column.width}px` }"
                        @click="contractWorkspaceList.setSort(column.key)"
                      >
                        <span>{{ column.label }}</span>
                        <small v-if="contractWorkspaceList.sort.value.find((item) => item.field === column.key)">
                          {{ contractWorkspaceList.sort.value.find((item) => item.field === column.key).direction === 'asc' ? '↑' : '↓' }}
                        </small>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="contract in filteredContracts" :key="contract.id" @click="openContractRecord(contract)">
                      <td class="selection-column" @click.stop>
                        <input
                          type="checkbox"
                          :checked="contractWorkspaceList.selectedIds.value.includes(String(contract.id))"
                          :aria-label="`选择${contract.contract_no || '合同'}`"
                          @change="contractWorkspaceList.toggleSelection(contract.id)"
                        />
                      </td>
                      <td><div class="table-primary"><span class="table-icon contract"><AppIcon name="contract" :size="17" /></span><div><strong>{{ contract.contract_no || '未编号合同' }}</strong><small>{{ contract.customer || '合同记录' }}</small></div></div></td>
                      <td
                        v-for="column in selectedContractColumns"
                        :key="column.key"
                        :class="{ [`fixed-${column.fixed}`]: Boolean(column.fixed) }"
                      >
                        <template v-if="column.key === 'customer'">
                          {{ contract.customer || '—' }}<small class="block-note">{{ contract.entity_id ? '签约主体已维护' : '未关联签约主体' }}</small>
                        </template>
                        <strong v-else-if="column.key === 'amount_fen'">{{ moneyFenWan(contract.amount_fen) }}</strong>
                        <StatusPill v-else-if="column.key === 'verification_status'" :tone="statusTone(contract.verification_status)">
                          {{ contractStatusLabel(contract.verification_status) }}
                        </StatusPill>
                        <span v-else-if="column.key === 'remaining_fen'">{{ moneyFenWan(contract.summary?.remaining_fen) }}</span>
                        <span v-else-if="column.key === 'signed_at'">{{ dateOnly(contract.signed_at) }}</span>
                        <span v-else>{{ contract[column.key] || '—' }}</span>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <WorkspaceListPager :controller="contractWorkspaceList" />
            </section>
          </template>
        </main>
      </div>
    </template>

    <OpportunityDetail
      ref="opportunityDetailRef"
      :open="Boolean(detail)"
      :detail="detail"
      :fields="detailFields"
      :catalog="fieldCatalog"
      :followups="followups"
      :contacts="opportunityContacts"
      :people="people"
      :staff="staff"
      :current-user="me"
      :can-manage="canManageCurrentOpportunity"
      :contracts="contractRows"
      :save-action="saveFields"
      :confirm-save-action="confirmFieldProposal"
      :followup-action="addFollowup"
      :stage-action="advanceStage"
      @close="closeOpportunity"
      @refresh="openOpportunity"
      @changed="refreshOpportunityBoard"
      @open-customer="openCustomerFromOpportunity"
    />

    <EntityDrawer
      :open="Boolean(selectedProject)"
      :title="selectedProject?.name || '项目详情'"
      :subtitle="selectedProject?.number || ''"
      @close="closeProject"
    >
      <StateBlock v-if="selectedProject?.loading" tone="loading" title="正在读取项目详情" />
      <StateBlock
        v-else-if="selectedProject?.error"
        tone="error"
        title="项目详情读取失败"
        :description="selectedProject.error"
        action-label="重试"
        @action="openProject(selectedProject.id)"
      />
      <template v-else-if="selectedProject">
        <div class="project-detail-hero">
          <div>
            <StatusPill tone="blue">{{ selectedProject.stage || '推进中' }}</StatusPill>
            <h2>{{ selectedProject.name }}</h2>
            <p>{{ selectedProject.company || '未关联客户' }}</p>
          </div>
          <strong>{{ selectedProject.number || '未编号' }}</strong>
        </div>
        <div class="detail-summary-strip four">
          <div><small>业务类型</small><strong>{{ selectedProject.businessType || '未填写' }}</strong></div>
          <div><small>计划交付</small><strong>{{ dateOnly(selectedProject.deliveryDate) }}</strong></div>
          <div><small>车间</small><strong>{{ selectedProject.workshop || '未填写' }}</strong></div>
          <div><small>最近更新</small><strong>{{ dateOnly(selectedProject.updatedAt) }}</strong></div>
        </div>
        <section class="detail-section">
          <div class="section-heading"><div><h4>项目负责人</h4><p>分配后，每位负责人会在「我的任务」看到自己的项目职责待办。</p></div></div>
          <div class="project-owner-grid">
            <div v-for="(label, key) in ({ business: '业务', technical: '技术', commerce: '商务', finance: '财务' })" :key="key">
              <span>{{ initials(projectOwnerName(selectedProject.owners?.[key])) }}</span>
              <small>{{ label }}负责人</small>
              <strong>{{ projectOwnerName(selectedProject.owners?.[key]) }}</strong>
            </div>
          </div>
          <div v-if="canAssignProjectOwner" class="project-owner-editor">
            <div class="project-owner-editor-grid">
              <label v-for="(label, key) in ({ business: '业务', technical: '技术', commerce: '商务', finance: '财务' })" :key="key">
                <span>{{ label }}负责人</span>
                <select v-model="projectOwnerDraft[key]" :disabled="projectOwnerBusy">
                  <option value="">待分配</option>
                  <option v-for="person in staff" :key="person.userid" :value="person.userid">
                    {{ person.name }}{{ person.roleName ? ` · ${person.roleName}` : '' }}
                  </option>
                </select>
              </label>
            </div>
            <div v-if="projectOwnerError" class="inline-alert"><AppIcon name="alert" :size="16" /><span>{{ projectOwnerError }}</span></div>
            <div v-if="projectOwnerNotice" class="inline-alert success"><AppIcon name="check" :size="16" /><span>{{ projectOwnerNotice }}</span></div>
            <div class="stage-panel-actions">
              <button class="button primary" type="button" :disabled="projectOwnerBusy" @click="saveProjectOwners">
                {{ projectOwnerBusy ? '保存中…' : '保存负责人并分配任务' }}
              </button>
            </div>
          </div>
        </section>
        <section class="detail-section">
          <div class="section-heading"><div><h4>需求基线</h4><p>项目立项时确认的核心交付内容。</p></div></div>
          <div class="callout"><p>{{ selectedProject.requirement || '需求基线尚未补充。' }}</p></div>
        </section>
        <section class="detail-section">
          <div class="section-heading"><div><h4>近期进展</h4><p>按日报归档时间倒序读取。</p></div></div>
          <div v-if="selectedProject.progress?.length" class="timeline">
            <article v-for="report in selectedProject.progress" :key="report.reportId || report.date" class="timeline-item">
              <span class="timeline-dot" />
              <div>
                <strong>{{ report.submitter || '项目成员' }} · {{ report.date }}</strong>
                <p>{{ report.done?.join('；') || '未填写完成事项' }}</p>
                <small v-if="report.blockers?.length">卡点：{{ report.blockers.join('；') }}</small>
              </div>
            </article>
          </div>
          <StateBlock v-else title="暂无近期进展" description="项目日报提交后会显示在这里。" />
        </section>
        <section class="detail-section">
          <div class="section-heading"><div><h4>提交今日日报</h4><p>提交成功后重新读取，结果会进入项目时间线。</p></div></div>
          <div class="intake-form">
            <label class="wide">今日完成 *<textarea v-model="dailyText" rows="3" placeholder="写清完成事项和可核验结果" /></label>
            <label class="wide">阻塞与需要协助<textarea v-model="dailyBlockers" rows="2" /></label>
          </div>
          <div v-if="dailyError" class="inline-alert"><AppIcon name="alert" :size="16" /><span>{{ dailyError }}</span></div>
          <div class="stage-panel-actions">
            <button class="button primary" type="button" :disabled="dailyBusy || !dailyText.trim()" @click="saveProjectDaily">
              {{ dailyBusy ? '提交中…' : '提交日报' }}
            </button>
          </div>
        </section>
      </template>
    </EntityDrawer>

    <EntityDrawer
      :open="customerOpen"
      :title="customer?.name || '客户详情'"
      :subtitle="(customer?.memberNames || []).join('、')"
      @close="customerOpen = false"
    >
      <template v-if="customer">
        <div v-if="customerRecordLoading" class="detail-loading-line">正在补充客户联系人与商机关系…</div>
        <div class="detail-summary-strip">
          <div><small>联系人</small><strong>{{ customerPeople.length }}</strong></div>
          <div><small>进行中商机</small><strong>{{ customerOpportunities.length }}</strong></div>
          <div><small>合同</small><strong>{{ customerContracts.length }}</strong></div>
          <div><small>最近跟进</small><strong>{{ dateOnly(customerInteractions[0]?.occurredAt) }}</strong></div>
        </div>
        <nav class="detail-tabs">
          <button v-for="tab in customerDetailTabs" :key="tab" type="button" :class="{ active: customerTab === tab }" @click="customerTab = tab">
            {{ customerTabLabel(tab) }}
          </button>
        </nav>
        <section v-if="customerTab === 'overview'" class="detail-section">
          <div class="summary-grid">
            <div class="summary-cell"><small>客户范围</small><strong>{{ customer.kind === 'account' ? '客户账户' : '单位档案' }}</strong></div>
            <div class="summary-cell"><small>成员企业</small><strong>{{ (customer.memberNames || []).length }}</strong></div>
            <div class="summary-cell"><small>商机金额</small><strong>{{ moneyWan(Number(customer.amountFen || 0) / 100, !financialPermission) }}</strong></div>
            <div class="summary-cell"><small>关系负责人</small><strong>{{ customer.ownerName || '待分配' }}</strong></div>
            <div class="summary-cell"><small>最近跟进</small><strong>{{ dateOnly(customer.latestFollowupAt) }}</strong></div>
            <div class="summary-cell"><small>下次联系</small><strong>{{ dateOnly(customer.nextFollowupAt) }}</strong></div>
          </div>
          <div class="callout"><strong>下一步</strong><p>{{ customer.nextStep || '尚无下一步跟进安排' }}</p><small>{{ dateOnly(customer.nextFollowupAt) }}</small></div>
          <div class="form-note">
            客户关系已由系统同步。{{ customerStable ? '可办理联系人、跟进和计划。' : '当前关系尚未同步完成，仅可查看。' }}
          </div>
          <div class="detail-action-row">
            <button v-if="canWriteCrm" class="button primary" type="button" :disabled="!customerStable" @click="beginCustomerFollowup">登记跟进</button>
            <button class="button secondary" type="button" :disabled="!customerStable || !canCreateCustomer || !customerCompanyOptions.length" @click="beginCustomerContact">新增联系人</button>
            <button class="button secondary" type="button" :disabled="!customerStable" @click="openNewOpportunityForCustomer">新建商机</button>
            <button class="button secondary" type="button" :disabled="!customerStable" @click="openCustomerAdmin">完整客户办理</button>
          </div>
          <p class="form-note">完整客户办理包含资料编辑、负责人转交、协作成员、联系人维护、稳定关联、变更历史和新建商机。</p>
        </section>
        <section v-else-if="customerTab === 'contacts'" class="detail-section">
          <div class="section-heading">
            <div><h4>联系人</h4><p>新增联系人直接关联到已选客户单位，并使用稳定 operationKey 防重复。</p></div>
            <button class="button primary" type="button" :disabled="!customerStable || !canCreateCustomer || !customerCompanyOptions.length" @click="beginCustomerContact">新增联系人</button>
          </div>
          <div v-if="customerContactNotice" class="inline-alert partial">{{ customerContactNotice }}</div>
          <div v-if="customerPeople.length" class="record-list">
            <article v-for="person in customerPeople" :key="person.id">
              <span class="avatar">{{ initials(personDisplayName(person)) }}</span>
              <div>
                <strong>{{ personDisplayName(person) }}</strong>
                <small>{{ person.jobTitle || '职务未填写' }} · {{ person.phones?.primaryPhone || '电话受权限控制或未维护' }} · {{ person.emails?.primaryEmail || '邮箱未维护' }}</small>
                <a
                  v-if="person.phones?.primaryPhone || person.phone"
                  :href="`tel:${person.phones?.primaryPhone || person.phone}`"
                >拨打 {{ person.phones?.primaryPhone || person.phone }}</a>
                <small>所属单位：{{ customerCompanyName(person.companyId) || '未维护' }}<template v-if="person.department"> · 部门：{{ person.department }}</template></small>
              </div>
            </article>
          </div>
          <StateBlock v-else title="暂无联系人" description="联系人建立后会显示在这里。" />
          <p class="form-note">联系人编辑、删除和跨单位解除关联当前缺少授权后端；已有联系人仅展示服务端返回字段。</p>
        </section>
        <section v-else-if="customerTab === 'opportunities'" class="detail-section">
          <div class="section-heading">
            <div><h4>客户关联商机</h4><p>优先按 companyId 关联，名称回退会明确标注。</p></div>
            <button class="button primary" type="button" :disabled="!customerStable" @click="openNewOpportunityForCustomer">新建商机</button>
          </div>
          <div v-if="customerOpportunities.length" class="record-list">
            <button v-for="opp in customerOpportunities" :key="opp.id" type="button" @click="customerOpen = false; openOpportunity(opp.id)">
              <AppIcon name="opportunity" />
              <div><strong>{{ opp.name }}</strong><small>{{ stageLabel(opp.stage) }} · {{ moneyWan(opp.amountYuan, opp.amountHidden) }} · {{ opp.associationEvidence === 'companyId' ? '稳定公司 ID' : '名称回退' }}</small></div>
              <AppIcon name="chevron-right" :size="15" />
            </button>
          </div>
          <StateBlock v-else title="暂无商机" description="该客户当前没有可见商机。" />
        </section>
        <section v-else-if="customerTab === 'contracts'" class="detail-section">
          <div v-if="customerContracts.length" class="record-list">
            <button v-for="contract in customerContracts" :key="contract.id" type="button" @click="customerOpen = false; openContractRecord(contract)">
              <AppIcon name="contract" />
              <div><strong>{{ contract.contract_no }}</strong><small>{{ contractStatusLabel(contract.verification_status) }} · {{ moneyFenWan(contract.amount_fen) }} · {{ contract.associationEvidence === 'companyId' ? '项目公司 ID' : '名称回退' }}</small></div>
              <AppIcon name="chevron-right" :size="15" />
            </button>
          </div>
          <StateBlock v-else title="暂无可见合同" description="合同关联后会显示在这里。" />
        </section>
        <section v-else-if="customerTab === 'activities'" class="detail-section">
          <div class="section-heading">
            <div><h4>客户跟进</h4><p>记录作者、时间、方式、结果与下一步，保存后刷新回读。</p></div>
            <button class="button primary" type="button" :disabled="!customerStable || !canCreateCustomer" @click="beginCustomerFollowup">登记跟进</button>
          </div>
          <div v-if="customerFollowupNotice" class="inline-alert partial">{{ customerFollowupNotice }}</div>
          <div v-if="customerInteractions.length" class="timeline">
            <article v-for="item in customerInteractions" :key="item.id" class="timeline-item">
              <span class="timeline-dot" />
              <div>
                <strong>{{ item.interactionType || '跟进' }}</strong>
                <small>{{ dateTime(item.occurredAt) }} · {{ item.handlerName || item.authorName || item.createdByName || '跟进人未返回' }}</small>
                <p>{{ item.summary }}</p>
                <small v-if="item.nextAction">下一步：{{ item.nextAction }}<template v-if="item.nextContactAt"> · {{ dateTime(item.nextContactAt) }}</template></small>
              </div>
            </article>
          </div>
          <StateBlock v-else title="暂无跟进记录" description="客户沟通记录会显示在这里。" />
        </section>
        <section v-else-if="customerTab === 'plans'" class="detail-section">
          <StateBlock
            v-if="!customerStable"
            title="该客户暂不能创建计划"
            description="当前记录缺少稳定客户 ID，只展示从商机名称推导的关联。"
          />
          <FollowPlansPanel
            v-else
            entity-type="customer"
            :entity-id="customer.id"
            :entity-label="customer.name"
            :staff="staff"
          />
        </section>
        <section v-else-if="customerTab === 'collaboration'" class="detail-section">
          <StateBlock
            title="协作成员数据源未开放"
            description="当前后端没有返回客户协作成员及其共享范围，不能用负责人字段代替。"
          />
        </section>
        <section v-else class="detail-section">
          <div class="summary-grid">
            <div class="summary-cell"><small>客户状态</small><strong>{{ customerStable ? '关系已同步' : '待同步' }}</strong></div>
            <div class="summary-cell"><small>当前负责人</small><strong>{{ customer.ownerName || '待分配' }}</strong></div>
            <div class="summary-cell"><small>最近更新</small><strong>{{ dateTime(customer.updatedAt) }}</strong></div>
            <div class="summary-cell"><small>关联方式</small><strong>{{ customerStable ? '稳定 ID' : '名称回退' }}</strong></div>
          </div>
          <StateBlock
            title="负责人与字段变更历史数据源未开放"
            description="当前只展示客户现有关系，不伪造历史记录。"
          />
        </section>
      </template>
    </EntityDrawer>

    <EntityDrawer
      :open="Boolean(contractDetail)"
      :title="contractDetail?.contract_no || '合同详情'"
      :subtitle="contractDetail?.customer || ''"
      @close="closeContract"
    >
      <StateBlock v-if="contractDetail?.loading" tone="loading" title="正在读取合同台账" />
      <StateBlock v-else-if="contractDetail?.error" tone="error" title="合同详情读取失败" :description="contractDetail.error" />
      <template v-else-if="contractDetail">
        <div v-if="contractDetail.partialErrors?.length" class="inline-alert partial" role="status">
          <AppIcon name="alert" :size="16" />
          <span>部分台账读取失败：{{ contractDetail.partialErrors.join('；') }}</span>
        </div>
        <div class="detail-summary-strip four">
          <div><small>合同金额</small><strong>{{ moneyFenWan(contractDetail.amount_fen) }}</strong></div>
          <div><small>已核销</small><strong>{{ moneyFenWan(contractDetail.summary?.settled_fen) }}</strong></div>
          <div><small>确认到账</small><strong>{{ moneyFenWan(contractDetail.summary?.receipts_fen) }}</strong></div>
          <div><small>应收余额</small><strong>{{ moneyFenWan(contractDetail.summary?.remaining_fen) }}</strong></div>
        </div>
        <div class="summary-grid two">
          <div class="summary-cell"><small>核验状态</small><strong>{{ contractStatusLabel(contractDetail.verification_status) }}</strong></div>
          <div class="summary-cell"><small>履约状态</small><strong>{{ contractDetail.status || '未设置' }}</strong></div>
          <div class="summary-cell"><small>签署日期</small><strong>{{ dateOnly(contractDetail.signed_at) }}</strong></div>
          <div class="summary-cell"><small>生效日期</small><strong>{{ dateOnly(contractDetail.effective_from) }}</strong></div>
        </div>
        <section class="detail-section">
          <div class="section-heading"><div><h4>应收计划</h4><p>金额以分存储，页面统一换算为元。</p></div></div>
          <div v-if="contractDetail.receivables?.length" class="record-list">
            <article v-for="item in contractDetail.receivables" :key="item.id">
              <span class="record-index">{{ item.seq }}</span>
              <div><strong>{{ item.condition || '应收节点' }}</strong><small>{{ dateOnly(item.due_date) }} · 剩余 {{ moneyFenWan(item.remaining_fen) }}</small></div>
              <StatusPill tone="neutral">{{ item.status }}</StatusPill>
            </article>
          </div>
          <StateBlock v-else title="暂无应收计划" description="合同应收节点创建后会显示在这里。" />
        </section>
      </template>
    </EntityDrawer>

    <EntityDrawer
      :open="Boolean(selectedDraft)"
      :title="selectedDraft?.summary || '确认详情'"
      :subtitle="selectedDraft?.targetLabel || '业务变更确认'"
      @close="closeDraft"
    >
      <StateBlock v-if="selectedDraft?.loading || draftLoading" tone="loading" title="正在读取服务端差异快照" />
      <StateBlock
        v-else-if="selectedDraft?.error || draftError"
        tone="error"
        title="确认详情读取失败"
        :description="selectedDraft?.error || draftError"
        action-label="重试"
        @action="openDraft(selectedDraft.id)"
      />
      <template v-else-if="selectedDraft">
        <div class="detail-summary-strip four">
          <div><small>目标</small><strong>{{ selectedDraft.targetLabel }}</strong></div>
          <div><small>状态</small><strong>{{ draftStatusLabel(selectedDraft.status) }}</strong></div>
          <div><small>版本</small><strong>{{ selectedDraft.revision }}</strong></div>
          <div><small>差异项</small><strong>{{ selectedDraft.itemCount }}</strong></div>
        </div>
        <div v-if="selectedDraft.initiatorName || selectedDraft.approverName" class="form-note">
          发起人：{{ selectedDraft.initiatorName || personName(selectedDraft.initiatorUserid) || '—' }}
          <template v-if="selectedDraft.approverName || selectedDraft.approverUserid"> · 审核人：{{ selectedDraft.approverName || personName(selectedDraft.approverUserid) }}</template>
        </div>
        <div v-if="selectedDraft.hint" class="inline-alert partial"><AppIcon name="alert" :size="16" /><span>{{ selectedDraft.hint }}</span></div>
        <div v-if="selectedDraft.hiddenFields?.length" class="inline-alert partial">
          <AppIcon name="alert" :size="16" /><span>以下敏感字段无权查看：{{ selectedDraft.hiddenFields.join('、') }}</span>
        </div>
        <section class="detail-section">
          <div class="section-heading"><div><h4>字段差异</h4><p>旧值和新值均来自服务端快照，确认时重新校验版本与摘要。</p></div></div>
          <div class="field-help">
            <AppIcon name="alert" :size="15" />
            <span>类别码是业务类型的两位编号（如 01 工业视觉、02 SOP 智能化），用于生成项目编号；它不是合同编号，也不代表金额。下文已按业务含义显示字段名和状态。</span>
          </div>
          <div class="field-change-list">
            <article v-for="item in selectedDraft.items" :key="item.id">
              <b>{{ draftFieldLabel(item.field, fieldCatalog) }}</b>
              <span>{{ draftValueLabel(item.field, item.oldValue, fieldCatalog, businessTypes, staff) }}</span>
              <AppIcon name="chevron-right" :size="14" />
              <strong>{{ item.newValue == null || item.newValue === '' ? '清空' : draftValueLabel(item.field, item.newValue, fieldCatalog, businessTypes, staff) }}</strong>
              <StatusPill :tone="['SUCCEEDED', 'DONE'].includes(item.execStatus) ? 'green' : 'neutral'">{{ draftStatusLabel(item.execStatus) }}</StatusPill>
            </article>
          </div>
        </section>
        <div v-if="draftRejectOpen" class="callout">
          <label>退回原因<textarea v-model="draftRejectReason" rows="3" placeholder="说明需要补充或修改的内容" /></label>
          <div class="stage-panel-actions">
            <button class="button ghost" type="button" @click="draftRejectOpen = false">取消</button>
            <button class="button primary" type="button" @click="performDraftReject">确认退回</button>
          </div>
        </div>
      </template>
      <template #footer v-if="selectedDraft">
        <button v-if="selectedDraft.targetType === 'opportunity_intake' && selectedDraft.status === 'READY' && selectedDraft.rejectReason" class="button primary" type="button" @click="performDraftResubmit">重新提交审核</button>
        <button v-if="selectedDraft.hasConfirm && selectedDraft.status === 'PENDING_CONFIRM'" class="button primary" type="button" @click="performDraftConfirm">确认并执行</button>
        <button v-if="selectedDraft.hasConfirm && selectedDraft.status === 'PENDING_CONFIRM'" class="button ghost" type="button" @click="draftRejectOpen = true">退回</button>
        <button v-if="!selectedDraft.hasConfirm && ['COLLECTING','READY','PENDING_CONFIRM'].includes(selectedDraft.status)" class="button secondary" type="button" @click="performDraftCancel">撤回</button>
        <button class="button secondary" type="button" @click="openDraft(selectedDraft.id)">刷新</button>
      </template>
    </EntityDrawer>

    <Teleport to="body">
      <div
        v-if="importExportModule"
        class="workspace-panel-layer"
        role="dialog"
        aria-modal="true"
        aria-label="导入导出"
        @mousedown.self="closeImportExport"
      >
        <ImportExportPanel
          :module="importExportModule"
          :selected-ids="importExportSelectedIds"
          :filter="importExportFilter"
          :sort="importExportSort"
          :page="importExportPage"
          :page-size="importExportPageSize"
          @imported="syncModuleAfterDataChange(importExportModule)"
          @exported="toast('导出文件已生成')"
          @close="closeImportExport"
        />
      </div>
    </Teleport>

    <Teleport to="body">
      <div
        v-if="customerAdminOpen && customer"
        class="workspace-panel-layer workspace-panel-layer-wide"
        role="dialog"
        aria-modal="true"
        aria-label="完整客户办理"
        @mousedown.self="customerAdminOpen = false"
      >
        <CustomerAdminPanel
          :open="customerAdminOpen"
          :customer-id="customerStable ? String(customer.customerWorkspaceId) : ''"
          :customer-name="customer.name || ''"
          :staff="staff"
          @changed="onCustomerAdminChanged"
          @opportunity-draft="onCustomerOpportunityDraft"
          @close="customerAdminOpen = false"
        />
      </div>
    </Teleport>

    <Teleport to="body">
      <div
        v-if="contractOperationsOpen"
        class="workspace-panel-layer workspace-panel-layer-wide"
        role="dialog"
        aria-modal="true"
        aria-label="合同完整办理"
        @mousedown.self="closeContractOperations"
      >
        <button
          class="workspace-panel-close"
          type="button"
          aria-label="关闭合同办理"
          @click="closeContractOperations"
        >
          <AppIcon name="close" :size="18" />
        </button>
        <ContractOperationsPanel
          :contract-id="contractOperationsId"
          :create-mode="contractOperationsCreate"
          :initial-contract="contractOperationsInitial"
          :staff="staff"
          @changed="onContractOperationsChanged"
          @created="onContractOperationsChanged"
          @select="contractOperationsId = String($event.id || '')"
          @close="closeContractOperations"
        />
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="columnOpen" class="modal-layer" @mousedown.self="columnOpen = false">
        <section class="modal-card">
          <header><h2>列配置</h2><button class="icon-button" type="button" @click="columnOpen = false"><AppIcon name="close" /></button></header>
          <p>选择列表需要展示的字段，看板不受影响。</p>
          <div class="column-options">
            <label v-for="column in visibleColumnOptions" :key="column.key">
              <input type="checkbox" :checked="visibleColumnKeys.includes(column.key)" @change="toggleVisibleColumn(column.key)" />
              <span>{{ column.label }}</span>
            </label>
          </div>
          <footer><button class="button primary" type="button" @click="columnOpen = false">完成</button></footer>
        </section>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="taskDialogOpen" class="modal-layer" @mousedown.self="taskDialogOpen = false">
        <section class="modal-card">
          <header><div><h2>{{ ({ accept:'接单', progress:'报告进展', block:'报告阻塞', submit:'提交验收', review:'审核通过', reject:'退回任务', extension:'申请延期' })[taskDialogMode] }}</h2><p>{{ selectedTask?.title }}</p></div><button class="icon-button" type="button" @click="taskDialogOpen = false"><AppIcon name="close" /></button></header>
          <div class="intake-form">
            <label v-if="taskDialogMode === 'submit'" class="wide">交付证据 *<textarea v-model="taskEvidence" rows="4" placeholder="填写完成结果、链接或可核验材料" /></label>
            <label v-if="taskDialogMode === 'extension'" class="wide">新截止时间 *<input v-model="taskNewDue" type="datetime-local" /></label>
            <label v-if="['progress','block','review','reject','extension'].includes(taskDialogMode)" class="wide">
              {{ taskDialogMode === 'reject' ? '退回原因 *' : '说明' }}
              <textarea v-model="taskNote" rows="4" />
            </label>
          </div>
          <div v-if="taskActionError" class="inline-alert"><AppIcon name="alert" :size="16" /><span>{{ taskActionError }}</span></div>
          <footer>
            <button class="button ghost" type="button" @click="taskDialogOpen = false">取消</button>
            <button class="button primary" type="button" :disabled="taskBusy" @click="submitTaskAction">{{ taskBusy ? '提交中…' : '确认提交' }}</button>
          </footer>
        </section>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="newOpportunityOpen" class="modal-layer" @mousedown.self="newOpportunityOpen = false">
        <section class="modal-card intake-modal">
          <header>
            <div><h2>{{ page === 'leads' ? '新建线索' : '新建商机' }}</h2><p>先形成草稿，核对负责人和客户后再确认建档。</p></div>
            <button class="icon-button" type="button" @click="newOpportunityOpen = false"><AppIcon name="close" /></button>
          </header>
          <div v-if="intakeDraft" class="intake-review">
            <StatusPill tone="warning">待确认</StatusPill>
            <h3>{{ intakeForm.name }}</h3>
            <div class="summary-grid two">
              <div class="summary-cell"><small>客户</small><strong>{{ intakeForm.customer }}</strong></div>
              <div class="summary-cell"><small>业务类型</small><strong>{{ intakeForm.businessType || '待补' }}</strong></div>
              <div class="summary-cell"><small>建议主维护人</small><strong>{{ personName(intakeDraft.suggested?.maintenanceOwnerUserid) || '待分配' }}</strong></div>
              <div class="summary-cell"><small>建议决策负责人</small><strong>{{ personName(intakeDraft.suggested?.decisionOwnerUserid) || '待分配' }}</strong></div>
              <div class="summary-cell"><small>联系人</small><strong>{{ intakeForm.contact }}{{ intakeForm.contactPhone ? ` · ${intakeForm.contactPhone}` : '' }}</strong></div>
            </div>
            <p>{{ canManageOpportunity ? '已保存为待确认草稿；确认后系统才会发项目编号并写入 Twenty CRM。' : '已保存为待确认草稿；提交审核后由审核人确认，通过后才发项目编号并写入 Twenty CRM。' }}</p>
          </div>
          <div v-else class="intake-form">
            <label class="wide">商机名称 *<input v-model="intakeForm.name" placeholder="例如：示例客户B MLCC 车间工服检测" /></label>
            <label>客户 *
              <select v-model="intakeForm.customerId" @change="onIntakeCustomerChange">
                <option value="">请选择客户</option>
                <option v-for="company in customerCompanyOptions" :key="company.id" :value="company.id">
                  {{ company.name }}
                </option>
                <option value="__new__">＋ 新建客户</option>
              </select>
              <input v-if="intakeCustomerCreating || !customerCompanyOptions.length" v-model="intakeForm.customer" placeholder="请输入新客户全称" />
            </label>
            <label v-if="intakeCustomerCreating || !customerCompanyOptions.length" class="checkbox-field"><input v-model="intakeForm.createCustomer" type="checkbox" /><span>客户不存在时按该名称提交审批</span></label>
            <label>业务类型 *
              <input v-model="intakeForm.businessType" list="intake-business-types" placeholder="例如：AI 智慧视觉" />
              <datalist id="intake-business-types">
                <option v-for="item in businessTypes" :key="item.code" :value="item.name" />
              </datalist>
            </label>
            <label>预计金额（万元）<input v-model="intakeForm.amountWan" type="number" min="0" step="0.01" /></label>
            <label>预计签约日期<input v-model="intakeForm.closeDate" type="date" /></label>
            <label class="wide">联系人
              <select v-model="intakeForm.contactId" @change="onIntakeContactChange">
                <option value="">- 不选择已有联系人 -</option>
                <option v-for="contact in intakeContactOptions" :key="contact.id" :value="contact.id">
                  {{ contact.name }} · {{ contact.companyName }}{{ contact.phone ? ` · ${contact.phone}` : '' }}
                </option>
                <option value="__new__">＋ 新建联系人</option>
              </select>
            </label>
            <label>联系人姓名 *<input v-model="intakeForm.contact" maxlength="120" placeholder="选择已有联系人，或直接新建" /></label>
            <label>联系电话<input v-model="intakeForm.contactPhone" maxlength="80" placeholder="联系人电话" /></label>
            <label>主维护人
              <select v-model="intakeForm.maintenanceOwnerUserid">
                <option value="">请选择（可后续修改）</option>
                <option v-for="person in ownerOptions" :key="person.userid" :value="person.userid">{{ person.name }}</option>
              </select>
            </label>
            <label>决策负责人
              <select v-model="intakeForm.decisionOwnerUserid">
                <option value="">请选择（可后续修改）</option>
                <option v-for="person in ownerOptions" :key="person.userid" :value="person.userid">{{ person.name }}</option>
              </select>
            </label>
            <label>来源
              <select :value="intakeForm.source" @change="onIntakeSourceChange">
                <option value="">请选择来源</option>
                <option v-for="source in intakeSourceOptions" :key="source.code" :value="source.code">{{ source.label }}</option>
                <option value="__new__">＋ 新建来源</option>
              </select>
            </label>
            <div v-if="intakeSourceCreating" class="source-create-row">
              <input v-model="intakeSourceDraft" maxlength="40" placeholder="输入新来源名称，例如：老客户转介绍" @keydown.enter.prevent="confirmIntakeSource" />
              <button class="button secondary" type="button" @click="confirmIntakeSource">保存来源</button>
            </div>
            <label v-if="!canManageOpportunity" class="wide">审核人
              <select v-model="intakeForm.approverUserid">
                <option value="">请选择审核人（默认管理员）</option>
                <option v-for="person in approverOptions" :key="person.userid" :value="person.userid">
                  {{ person.name }}（{{ person.roleName || person.role || '可审核' }}）
                </option>
              </select>
            </label>
            <label class="wide">需求摘要<textarea v-model="intakeForm.requirement" rows="3" /></label>
            <label class="wide">下一步<textarea v-model="intakeForm.nextStep" rows="2" /></label>
          </div>
          <div v-if="intakeError" class="inline-alert"><AppIcon name="alert" :size="16" />{{ intakeError }}</div>
          <footer>
            <button class="button ghost" type="button" @click="newOpportunityOpen = false">取消</button>
            <button v-if="!intakeDraft" class="button primary" type="button" :disabled="intakeBusy || !canStartIntake" @click="startNewOpportunity">
              {{ intakeBusy ? '生成草稿中…' : '生成草稿' }}
            </button>
            <button v-else class="button primary" type="button" :disabled="intakeBusy" @click="confirmNewOpportunity">
              {{ intakeBusy ? (canManageOpportunity ? '建档中…' : '提交中…') : (canManageOpportunity ? '确认建档' : '确认提交审核') }}
            </button>
          </footer>
        </section>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="newCustomerOpen" class="modal-layer" @mousedown.self="newCustomerOpen = false">
        <section class="modal-card customer-modal">
          <header>
            <div><h2>新增客户</h2><p>创建后统一进入 Twenty 公司档案，同名客户自动复用。</p></div>
            <button class="icon-button" type="button" @click="newCustomerOpen = false"><AppIcon name="close" /></button>
          </header>
          <div class="intake-form">
            <label class="wide">客户全称 *<input v-model="customerForm.name" placeholder="例如：示例客户B" /></label>
            <label class="wide">负责人
              <select v-model="customerForm.ownerUserid">
                <option value="">默认由我维护</option>
                <option v-for="person in ownerOptions" :key="person.userid" :value="person.userid">{{ person.name }}（{{ person.dept || person.role || '员工' }}）</option>
              </select>
            </label>
            <label v-if="!canManageOpportunity" class="wide">审核人
              <select v-model="customerForm.approverUserid">
                <option value="">请选择审核人（默认管理员）</option>
                <option v-for="person in approverOptions" :key="person.userid" :value="person.userid">
                  {{ person.name }}（{{ person.roleName || person.role || '可审核' }}）
                </option>
              </select>
            </label>
          </div>
          <div v-if="customerError" class="inline-alert"><AppIcon name="alert" :size="16" />{{ customerError }}</div>
          <footer>
            <button class="button ghost" type="button" @click="newCustomerOpen = false">取消</button>
            <button class="button primary" type="button" :disabled="customerBusy" @click="createCustomerRecord">
              {{ customerBusy ? '提交中…' : (canManageOpportunity ? '确认创建' : '确认提交审核') }}
            </button>
          </footer>
        </section>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="customerContactOpen" class="modal-layer" @mousedown.self="closeCustomerContact">
        <section class="modal-card customer-modal">
          <header>
            <div><h2>新增联系人</h2><p>仅在客户已授权的公司单位下创建，重复请求会回放原联系人。</p></div>
            <button class="icon-button" type="button" @click="closeCustomerContact"><AppIcon name="close" /></button>
          </header>
          <div class="intake-form">
            <label class="wide">
              所属单位 *
              <select v-model="customerContactForm.companyId">
                <option value="">请选择客户单位</option>
                <option v-for="company in customerCompanyOptions" :key="company.id" :value="company.id">
                  {{ company.name }}
                </option>
              </select>
            </label>
            <label>联系人姓名 *<input v-model="customerContactForm.name" maxlength="120" /></label>
            <label>职务<input v-model="customerContactForm.jobTitle" maxlength="120" /></label>
            <label>联系电话<input v-model="customerContactForm.phone" maxlength="80" placeholder="手机或座机" /></label>
            <label>电子邮箱<input v-model="customerContactForm.email" maxlength="200" type="email" /></label>
          </div>
          <p class="form-note">电话和邮箱会随联系人一起保存；留空不覆盖已有值。</p>
          <div v-if="customerContactError" class="inline-alert"><AppIcon name="alert" :size="16" />{{ customerContactError }}</div>
          <footer>
            <button class="button ghost" type="button" @click="closeCustomerContact">取消</button>
            <button class="button primary" type="button" :disabled="customerContactBusy" @click="submitCustomerContactForm">
              {{ customerContactBusy ? '保存中…' : '保存联系人' }}
            </button>
          </footer>
        </section>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="customerFollowupOpen" class="modal-layer" @mousedown.self="closeCustomerFollowup">
        <section class="modal-card customer-modal">
          <header>
            <div><h2>登记客户跟进</h2><p>保存沟通结果和下一步，提交成功后刷新客户时间线。</p></div>
            <button class="icon-button" type="button" @click="closeCustomerFollowup"><AppIcon name="close" /></button>
          </header>
          <div class="intake-form">
            <label class="wide">
              客户单位 *
              <select v-model="customerFollowupForm.companyId">
                <option value="">请选择客户单位</option>
                <option v-for="company in customerCompanyOptions" :key="company.id" :value="company.id">
                  {{ company.name }}
                </option>
              </select>
            </label>
            <label>
              跟进方式
              <select v-model="customerFollowupForm.interactionType">
                <option value="拜访">拜访</option>
                <option value="电话">电话</option>
                <option value="企业微信">企业微信</option>
                <option value="会议">会议</option>
                <option value="邮件">邮件</option>
              </select>
            </label>
            <label>跟进时间 *<input v-model="customerFollowupForm.occurredAt" type="datetime-local" /></label>
            <label class="wide">沟通结果 *<textarea v-model="customerFollowupForm.summary" rows="4" maxlength="8000" placeholder="客户反馈、确认事项和需要跟进的结论" /></label>
            <label>
              需求状态
              <select v-model="customerFollowupForm.needStatus">
                <option value="暂无具体需求">暂无具体需求</option>
                <option value="需求确认中">需求确认中</option>
                <option value="方案评估中">方案评估中</option>
                <option value="预算待确认">预算待确认</option>
                <option value="可推进商机">可推进商机</option>
              </select>
            </label>
            <label>下次联系日期<input v-model="customerFollowupForm.nextContactAt" type="date" /></label>
            <label class="wide">下一步<textarea v-model="customerFollowupForm.nextAction" rows="2" maxlength="1000" /></label>
          </div>
          <div v-if="customerFollowupError" class="inline-alert"><AppIcon name="alert" :size="16" />{{ customerFollowupError }}</div>
          <footer>
            <button class="button ghost" type="button" @click="closeCustomerFollowup">取消</button>
            <button class="button primary" type="button" :disabled="customerFollowupBusy" @click="submitCustomerFollowupForm">
              {{ customerFollowupBusy ? '保存中…' : '保存跟进' }}
            </button>
          </footer>
        </section>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="userAdminOpen" class="modal-layer" @mousedown.self="userAdminOpen = false">
        <section class="modal-card customer-modal">
          <header>
            <div><h2>用户与管理员权限</h2><p>只有管理员可以变更角色；授予 admin 会让对方看到全局数据并参与管理。</p></div>
            <button class="icon-button" type="button" @click="userAdminOpen = false"><AppIcon name="close" /></button>
          </header>
          <div class="user-admin-summary">
            <span>共 <strong>{{ userAdminRows.length }}</strong> 位成员</span>
            <small>角色变更即时生效；管理员可见全局数据并参与审批。</small>
          </div>
          <div class="user-admin-list">
            <article v-for="person in userAdminRows" :key="person.userid">
              <span class="user-admin-avatar">{{ person.name?.slice(0, 1) || '?' }}</span>
              <div class="user-admin-meta">
                <strong>{{ person.name || '未命名成员' }}</strong>
                <small>{{ person.dept || '未分配部门' }} · {{ person.roleName || person.role || '成员' }}</small>
              </div>
              <label class="user-admin-role">
                <small>岗位角色</small>
                <select
                  :value="person.role || person.roleCode || 'sales'"
                  :disabled="userAdminBusy === person.userid"
                  @change="saveUserRole(person, $event.target.value)"
                >
                  <option value="sales">销售</option>
                  <option value="solution">方案</option>
                  <option value="rd">研发</option>
                  <option value="commerce">商务</option>
                  <option value="finance">财务</option>
                  <option value="partner">合伙人</option>
                  <option value="admin">管理员</option>
                </select>
              </label>
            </article>
          </div>
          <div v-if="userAdminNotice" class="inline-alert partial">{{ userAdminNotice }}</div>
          <div v-if="userAdminError" class="inline-alert"><AppIcon name="alert" :size="16" />{{ userAdminError }}</div>
          <footer><button class="button ghost" type="button" @click="userAdminOpen = false">关闭</button></footer>
        </section>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="businessTypeOpen" class="modal-layer" @mousedown.self="businessTypeOpen = false">
        <section class="modal-card customer-modal">
          <header>
            <div><h2>业务类型管理</h2><p>新增业务类型会分配一个未占用的两位类别码，已有编号不会重排。</p></div>
            <button class="icon-button" type="button" @click="businessTypeOpen = false"><AppIcon name="close" /></button>
          </header>
          <div class="intake-form">
            <label>业务类型名称 *<input v-model="businessTypeForm.name" maxlength="80" placeholder="例如：AI 智慧视觉" /></label>
            <label>类别码（可选）<input v-model="businessTypeForm.code" maxlength="2" placeholder="留空自动分配，如 07" /></label>
            <label class="wide">别名（可选）<input v-model="businessTypeForm.aliases" placeholder="用逗号分隔，例如：AI视觉,AI-VISION" /></label>
          </div>
          <div class="section-heading"><div><h4>现有类型</h4><p>类别码是发号规则的一部分，不能重排。</p></div></div>
          <div class="record-list compact business-type-list">
            <article v-for="item in businessTypes" :key="item.code">
              <span class="record-index">{{ item.code }}</span>
              <div><strong>{{ item.name }}</strong><small>{{ item.aliases?.length ? `别名：${item.aliases.join('、')}` : '无别名' }}</small></div>
            </article>
          </div>
          <div v-if="businessTypeNotice" class="inline-alert partial">{{ businessTypeNotice }}</div>
          <div v-if="businessTypeError" class="inline-alert"><AppIcon name="alert" :size="16" />{{ businessTypeError }}</div>
          <footer>
            <button class="button ghost" type="button" @click="businessTypeOpen = false">关闭</button>
            <button class="button primary" type="button" :disabled="businessTypeBusy" @click="saveBusinessType">{{ businessTypeBusy ? '保存中…' : '新增业务类型' }}</button>
          </footer>
        </section>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="taskAssignOpen" class="modal-layer" @mousedown.self="taskAssignOpen = false">
        <section class="modal-card customer-modal">
          <header>
            <div><h2>分配任务</h2><p>任务创建后进入负责人“我的任务”，由负责人接单后开始办理。</p></div>
            <button class="icon-button" type="button" @click="taskAssignOpen = false"><AppIcon name="close" /></button>
          </header>
          <div class="intake-form">
            <label class="wide">任务名称 *<input v-model="taskAssignForm.title" maxlength="200" placeholder="例如：准备示例客户B方案评审材料" /></label>
            <label>负责人 *
              <select v-model="taskAssignForm.assigneeUserId">
                <option value="">请选择负责人</option>
                <option v-for="person in staff" :key="person.userid" :value="person.userid">
                  {{ person.name }}{{ person.dept ? ` · ${person.dept}` : '' }}
                </option>
              </select>
            </label>
            <label>截止日期<input v-model="taskAssignForm.dueAt" type="date" /></label>
            <label class="wide">关联项目
              <select v-model="taskAssignForm.projectId">
                <option value="">不关联项目</option>
                <option v-for="project in projects" :key="project.id" :value="project.id">
                  {{ project.number || project.name }} · {{ project.name }}
                </option>
              </select>
            </label>
            <label class="wide">交付要求<textarea v-model="taskAssignForm.deliverable" rows="3" maxlength="1000" /></label>
          </div>
          <div v-if="taskAssignError" class="inline-alert"><AppIcon name="alert" :size="16" />{{ taskAssignError }}</div>
          <footer>
            <button class="button ghost" type="button" @click="taskAssignOpen = false">取消</button>
            <button class="button primary" type="button" :disabled="taskAssignBusy" @click="submitTaskAssign">{{ taskAssignBusy ? '分配中…' : '确认分配' }}</button>
          </footer>
        </section>
      </div>
    </Teleport>

    <AssistantPanel
      :actor-userid="me?.userid || ''"
      :actor-name="me?.name || ''"
      @completed="onAssistantCompleted"
    />

    <Transition name="toast">
      <div v-if="notice" class="workspace-toast">{{ notice }}</div>
    </Transition>
  </div>
</template>
