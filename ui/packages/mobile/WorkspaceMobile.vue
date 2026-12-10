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
import ProjectBoardPanel from '../shared/components/ProjectBoardPanel.vue';
import QuickCreatePanel from '../shared/components/QuickCreatePanel.vue';
import StateBlock from '../shared/components/StateBlock.vue';
import StatusPill from '../shared/components/StatusPill.vue';
import WorkbenchOverviewMatrix from '../shared/components/WorkbenchOverviewMatrix.vue';
import WorkspaceListControls from '../shared/components/WorkspaceListControls.vue';
import WorkspaceListPager from '../shared/components/WorkspaceListPager.vue';
import { apiPost, operationMayHaveSucceeded, requestId } from '../shared/api.js';
import { draftFieldLabel, draftStatusLabel, draftValueLabel } from '../shared/fields.js';
import {
  contractStatusLabel,
  dateOnly,
  dateTime,
  initials,
  isOverdue,
  moneyFen,
  moneyWan,
  moneyFenWan,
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
  ENDED_STAGES,
  buildOpportunityBaseFilter,
  filterOpportunityRows,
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
  financialPermission,
  navigate,
  loadPage,
  loadOpportunities,
  loadAccounts,
  loadTasks,
  loadPendingWork,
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

const search = ref('');
const scope = ref('all');
const stageFilter = ref('');
const includeEndedDrilldown = ref(false);
const customerFilter = ref('all');
const contractFilter = ref('all');
const projectFilter = ref('all');
const projectView = ref('board');
const numberBusy = ref(false);
const numberError = ref('');
const numberDraft = ref(null);
const numberRequestId = ref('');
const customerOpen = ref(false);
const newCustomerOpen = ref(false);
const customerBusy = ref(false);
const customerError = ref('');
const customerCreateKey = ref('');
const customer = ref(null);
const customerTab = ref('overview');
const newOpportunityOpen = ref(false);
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
  pageSize: 10,
  selectedIds: [],
});
const importExportModule = ref('');
const customerAdminOpen = ref(false);
const contractOperationsOpen = ref(false);
const contractOperationsCreate = ref(false);
const contractOperationsId = ref('');
const contractOperationsInitial = ref(null);
const opportunityDetailRef = ref(null);
const mobileWorkView = ref('menu');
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
const draftRejectOpen = ref(false);
const draftRejectReason = ref('');
const dailyText = ref('');
const dailyBlockers = ref('');
const dailyBusy = ref(false);
const dailyError = ref('');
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
const intakeCustomerCreating = ref(false);
const intakeContactCreating = ref(false);
const customerForm = reactive({
  name: '',
  approverUserid: '',
  ownerUserid: '',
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
const approverOptions = computed(() => (staff.value || [])
  .filter((item) => ['admin', 'partner', 'sales', 'commerce'].includes(String(item.role || item.roleCode || '')))
  .filter((item) => String(item.userid || '') !== String(me.value?.userid || '')));
const mobileSourceOptions = computed(() => {
  const field = (fieldCatalog.value || []).find((item) => item.key === 'sourceCode');
  return field?.options?.length ? field.options : [
    { code: 'REFERRAL', label: '转介绍' },
    { code: 'EXHIBITION', label: '展会' },
    { code: 'INBOUND', label: '主动咨询' },
    { code: 'OUTBOUND', label: '主动开拓' },
    { code: 'OLD_CUSTOMER', label: '老客户' },
    { code: 'PARTNER', label: '渠道伙伴' },
    { code: 'OTHER', label: '其他' },
  ];
});
const overviewDepartments = computed(() => {
  const all = [...new Set((staff.value || []).map((item) => item.dept).filter(Boolean))];
  const role = String(me.value?.role || me.value?.roleCode || '');
  if (role === 'admin') return all;
  const own = String(me.value?.dept || '').trim();
  return own ? all.filter((dept) => String(dept) === own) : all;
});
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
function projectOwnerName(owner) {
  if (!owner) return '待分配';
  if (typeof owner === 'object') return owner.name || personName(owner.userid) || '待分配';
  return personName(owner) || '待分配';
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

const navItems = [
  { key: 'home', label: '首页', icon: 'home' },
  { key: 'customers', label: '客户', icon: 'customer' },
  { key: 'opportunities', label: '商机', icon: 'opportunity' },
  { key: 'work', label: '工作', icon: 'work' },
  { key: 'profile', label: '我的', icon: 'user' },
];

const activeNav = computed(() => {
  if (['customers', 'opportunities'].includes(page.value)) return page.value;
  if (['leads', 'contracts', 'projects', 'numbers', 'tasks', 'pending', 'follow-plans', 'notifications'].includes(page.value)) return 'work';
  if (page.value !== 'home') return 'work';
  if (mobileWorkView.value === 'profile') return 'profile';
  if (mobileWorkView.value === 'work') return 'work';
  return 'home';
});

const title = computed(() => ({
  home: '工作总览',
  leads: '线索',
  customers: '客户',
  opportunities: '商机',
  contracts: '合同',
  tasks: '我的任务',
  pending: '确认中心',
  'follow-plans': '跟进计划',
  notifications: '通知与协作',
  projects: '项目看板',
  numbers: '项目编号',
}[page.value] || '工作台'));

function mobileOpportunityScope(source) {
  return filterOpportunityRows(source, {
    scope: scope.value,
    user: me.value,
    stageFilter: stageFilter.value,
    includeEnded: includeEndedDrilldown.value,
  });
}

const mobileLeadSource = computed(() => mobileOpportunityScope(leadOpportunities.value));
const mobileOpportunitySource = computed(() => mobileOpportunityScope(opportunities.value));
const mobileOpportunityBaseFilter = computed(() => (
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
      includeEnded: includeEndedDrilldown.value,
    })
  ));
const mobileLeadList = useListWorkspace({
  module: 'leads',
  rows: mobileLeadSource,
  user: me,
  enabled: computed(() => false),
  search,
});
const mobileOpportunityList = useListWorkspace({
  module: 'opportunities',
  rows: mobileOpportunitySource,
  user: me,
  enabled: computed(() => Boolean(ready.value && page.value === 'opportunities')),
  search,
  baseFilter: mobileOpportunityBaseFilter,
});
const filteredOpportunities = computed(() => {
  if (page.value === 'leads') return mobileLeadList.items.value;
  return filterOpportunityRows(mobileOpportunityList.items.value, {
    scope: scope.value,
    user: me.value,
    stageFilter: stageFilter.value,
    includeEnded: includeEndedDrilldown.value,
  });
});
const activeMobileOpportunityList = computed(() => (
  page.value === 'leads' ? mobileLeadList : mobileOpportunityList
));
const mobileStageOptions = computed(() => (
  scope.value === 'ended'
    ? [...ENDED_STAGES]
    : STAGE_ORDER.filter((item) => !ENDED_STAGES.includes(item))
));
watch(scope, (next, previous) => {
  if (next !== previous) {
    stageFilter.value = '';
    includeEndedDrilldown.value = false;
  }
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
        const owner = staffByUserid.get(ownerUserid);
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
const mobileCustomerList = useListWorkspace({
  module: 'customers',
  rows: customerSourceRows,
  user: me,
  enabled: computed(() => Boolean(ready.value && page.value === 'customers')),
  search,
});
const customerRows = computed(() => mobileCustomerList.items.value);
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
  return contracts.value.filter((item) => {
    if (contractFilter.value === 'pending') return item.verification_status !== 'VERIFIED';
    if (contractFilter.value === 'receivable') return Number(item.summary?.remaining_fen || 0) > 0;
    if (contractFilter.value === 'expiring') {
      const due = Date.parse(item.effective_to || '');
      return Number.isFinite(due) && due >= now && due <= now + 30 * 24 * 3600 * 1000;
    }
    return true;
  });
});
const mobileContractList = useListWorkspace({
  module: 'contracts',
  rows: contractSourceRows,
  user: me,
  enabled: computed(() => Boolean(ready.value && page.value === 'contracts')),
  search,
});
const filteredContracts = computed(() => mobileContractList.items.value);
const importExportController = computed(() => {
  if (page.value === 'customers') return mobileCustomerList;
  if (page.value === 'opportunities') return mobileOpportunityList;
  if (page.value === 'contracts') return mobileContractList;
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
    conditions.push({
      field: 'ownerUserid',
      operator: 'in',
      value: staff.value
        .filter((item) => String(item.dept || '') === String(me.value.dept))
        .map((item) => String(item.userid || ''))
        .filter(Boolean),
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
    : importExportController.value?.pageSize.value || 10
));
const activeMobileOpportunityView = computed(() => {
  const controller = activeMobileOpportunityList.value;
  return {
    queryLoading: controller.queryLoading.value,
    queryError: controller.queryError.value,
  };
});
const mobileCustomerView = computed(() => ({
  queryLoading: mobileCustomerList.queryLoading.value,
  queryError: mobileCustomerList.queryError.value,
}));
const mobileContractView = computed(() => ({
  queryLoading: mobileContractList.queryLoading.value,
  queryError: mobileContractList.queryError.value,
}));

const filteredProjects = computed(() => {
  const keyword = search.value.trim().toLowerCase();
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
  const keyword = search.value.trim().toLowerCase();
  return projectNumbers.value.items.filter((item) => (
    !keyword
    || `${item.number || ''} ${item.name || ''} ${item.businessType || ''}`.toLowerCase().includes(keyword)
  ));
});

const metrics = computed(() => {
  const kpis = workbench.value?.kpis || {};
  return [
    { label: '待办', value: today.value?.counts?.open ?? kpis.myTasks ?? 0, tone: 'blue' },
    { label: '逾期', value: today.value?.counts?.overdue ?? kpis.overdue ?? 0, tone: 'red' },
    { label: '商机', value: kpis.activeOpportunities ?? visibleOpportunities.value.length, tone: 'gold' },
    { label: '待确认', value: today.value?.counts?.pendingConfirm ?? kpis.decisions ?? 0, tone: 'green' },
  ];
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
    ...people.value.filter((item) => customerMemberIds.value.includes(item.companyId)),
  ];
  return merged.filter((item, index, items) => (
    items.findIndex((candidate) => String(candidate.id) === String(item.id)) === index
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
const customerInteractions = computed(() => interactions.value
  .filter((item) => customerMemberIds.value.includes(item.companyId))
  .slice()
  .sort((left, right) => Date.parse(right.occurredAt || '') - Date.parse(left.occurredAt || '')));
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

function go(item) {
  mobileWorkView.value = 'menu';
  navigate(item.key === 'work' || item.key === 'profile' ? 'home' : item.key);
  if (item.key === 'work') mobileWorkView.value = 'work';
  if (item.key === 'profile') mobileWorkView.value = 'profile';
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
  const target = ['leads', 'customers', 'opportunities', 'contracts'].includes(module)
    ? module
    : 'opportunities';
  const controller = target === 'customers'
    ? mobileCustomerList
    : target === 'opportunities'
      ? mobileOpportunityList
      : target === 'contracts'
        ? mobileContractList
        : null;
  if (page.value === target) {
    if (controller) await controller.refresh();
    else {
      navigate('home');
      await nextTick();
      navigate('leads');
    }
    return;
  }
  navigate(target);
  await nextTick();
  await loadPage(target);
}

function quickCompanyIds() {
  return quickCustomerCompanies.value.map((company) => company.id);
}

async function handleOverviewDrilldown(target) {
  if (!target?.module) return;
  mobileWorkView.value = 'menu';
  if (target.module === 'leads') {
    leadDrillScope.value = ['mine', 'department', 'all', 'converted'].includes(target.scope)
      ? target.scope
      : 'all';
    navigate('leads');
    await nextTick();
    await loadPage('leads');
    return;
  }
  if (target.module === 'contracts') {
    contractFilter.value = target.metric === 'signed' ? 'pending' : 'all';
    navigate('contracts');
    await nextTick();
    await loadPage('contracts');
    return;
  }
  scope.value = ['mine', 'department', 'all'].includes(target.scope)
    ? target.scope
    : 'all';
  stageFilter.value = target.stageMode === 'SIGNED' ? 'SIGNED' : '';
  navigate('opportunities');
  await nextTick();
  await loadPage('opportunities');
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
  if (target.scope === 'department' && target.department) {
    conditions.push({
      field: 'maintenanceOwnerUserid',
      operator: 'in',
      value: staff.value
        .filter((item) => String(item.dept || '') === String(target.department))
        .map((item) => String(item.userid || ''))
        .filter(Boolean),
    });
  }
  mobileOpportunityList.applyFilter({ relation: 'AND', conditions });
}

function openCustomerAdmin() {
  if (!customerStable.value) {
    toast('该客户尚无稳定客户 ID，不能进入完整客户办理');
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
  customerOpen.value = false;
  customerAdminOpen.value = false;
  if (kind === 'customer') {
    navigate('customers');
    await loadPage('customers');
    await nextTick();
    customerError.value = '';
    newCustomerOpen.value = true;
    return;
  }
  if (kind === 'contact' || kind === 'followup') {
    await loadAccounts();
    customer.value = null;
    if (kind === 'contact') openCustomerContact({ companyIds: quickCompanyIds() });
    else openCustomerFollowup({ companyIds: quickCompanyIds(), customerName: '' });
    return;
  }
  if (kind === 'lead') {
    navigate('leads');
    await loadPage('leads');
    await nextTick();
    leadCreateRequest.value += 1;
    return;
  }
  if (kind === 'contract') {
    openContractOperations({ create: true });
    return;
  }
  if (kind === 'opportunity') {
    navigate('opportunities');
    await loadPage('opportunities');
    await nextTick();
    resetIntakeForm();
    newOpportunityOpen.value = true;
  }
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
  if (!taskAssignForm.title.trim() || !taskAssignForm.assigneeUserId) {
    taskAssignError.value = '请填写任务名称并选择负责人';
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
    toast('任务已分配');
    await loadTasks();
  } catch (error) {
    taskAssignError.value = error?.message || '任务分配失败';
  } finally {
    taskAssignBusy.value = false;
  }
}

async function performMobileDraftConfirm() {
  try { await confirmDraft(selectedDraft.value?.id); } catch (error) { draftError.value = error?.message || '确认失败'; }
}

async function performMobileDraftReject() {
  try {
    await rejectDraft(selectedDraft.value?.id, draftRejectReason.value);
    draftRejectOpen.value = false;
  } catch (error) { draftError.value = error?.message || '退回失败'; }
}

async function performMobileDraftResubmit() {
  const draft = selectedDraft.value;
  if (!draft?.id) return;
  try {
    await apiPost(`/api/opportunity-intakes/${encodeURIComponent(draft.id)}/submit-approval`, {
      revision: draft.revision,
    });
    await loadPendingWork();
    await openDraft(draft.id);
    toast('已重新提交审核');
  } catch (error) { draftError.value = error?.message || '重新提交失败'; }
}

async function performMobileDraftCancel() {
  try { await cancelDraft(selectedDraft.value?.id); } catch (error) { draftError.value = error?.message || '撤回失败'; }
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

function onAssistantCompleted({ text, reply }) {
  const content = `${text || ''}\n${reply?.title || ''}\n${reply?.summary || ''}`;
  if (/(新增|新建|创建|导入|修改|更新|推进|确认执行|登记|删除|转交)/.test(content)) {
    loadPage(page.value);
  }
}

function openCustomer(row) {
  customer.value = row;
  customerTab.value = 'overview';
  customerOpen.value = true;
  loadCustomerDetail(row);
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

function beginCustomerContact() {
  if (!customerStable.value || !customerCompanyOptions.value.length) {
    toast('当前客户没有稳定单位 ID，不能新增联系人');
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
    // Dialog keeps the field-level error.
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
    // Dialog keeps the field-level error.
  }
}

function openNewOpportunityForCustomer() {
  const account = customer.value;
  if (!account || !customerStable.value) return;
  customerOpen.value = false;
  resetIntakeForm();
  Object.assign(intakeForm, {
    customer: account.name || '',
    customerId: account.crmObjectId || account.memberCompanies?.[0]?.id || account.id || '',
    createCustomer: false,
  });
  newOpportunityOpen.value = true;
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
}

function openNewOpportunity() {
  resetIntakeForm();
  newOpportunityOpen.value = true;
}

function openAgenda(item) {
  if (item.opportunityId) openOpportunity(item.opportunityId);
  else if (item.id && visibleOpportunities.value.some((opp) => opp.id === item.id)) openOpportunity(item.id);
  else navigate('opportunities');
}

function searchPlaceholder() {
  if (page.value === 'customers') return '搜索客户名称或成员企业';
  if (page.value === 'contracts') return '搜索合同号或客户';
  if (page.value === 'projects') return '搜索项目名称、编号或客户';
  if (page.value === 'numbers') return '搜索项目名称或编号';
  return page.value === 'leads' ? '搜索线索名称、客户' : '搜索商机名称、客户';
}

async function previewNumber() {
  if (!numberForm.name.trim() || !numberForm.businessType) {
    numberError.value = '请填写项目名称并选择项目类型';
    return;
  }
  numberBusy.value = true;
  numberError.value = '';
  try {
    if (!numberRequestId.value) numberRequestId.value = requestId('mobile-project-number');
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

async function startNewOpportunity() {
  intakeError.value = '';
  if (!validateIntakeForm()) return;
  intakeBusy.value = true;
  try {
    intakeDraft.value = await apiPost('/api/opportunity-intakes', {
      name: intakeForm.name,
      customer: intakeForm.customer,
      entityId: intakeForm.customerId || undefined,
      businessType: intakeForm.businessType,
      requirement: intakeForm.requirement,
      amountYuan: intakeForm.amountWan ? Math.round(Number(intakeForm.amountWan) * 10000) : '',
      closeDate: intakeForm.closeDate,
      contact: intakeForm.contact,
      contactId: intakeForm.contactId || undefined,
      contactPhone: intakeForm.contactPhone || undefined,
      nextStep: intakeForm.nextStep,
      createCustomer: intakeForm.createCustomer,
      maintenanceOwnerUserid: intakeForm.maintenanceOwnerUserid || undefined,
      decisionOwnerUserid: intakeForm.decisionOwnerUserid || undefined,
      approverUserid: intakeForm.approverUserid || undefined,
      source: intakeForm.source || undefined,
      channelType: 'web-mobile',
    });
  } catch (error) {
    intakeError.value = error.message || '草稿创建失败';
  } finally {
    intakeBusy.value = false;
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
        requestId: requestId('mobile-intake'),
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
    await loadOpportunities();
    toast(canManageOpportunity.value ? '商机已建档' : '已提交审核，等待审核人确认');
  } catch (error) {
    intakeError.value = error.message || '建档失败';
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

start();
</script>

<template>
  <div class="workspace-mobile">
    <div v-if="!ready" class="mobile-app-loading">正在载入…</div>
    <StateBlock v-else-if="errors.session" tone="error" title="工作台无法连接" :description="errors.session" />
    <template v-else>
      <header class="mobile-header">
        <button v-if="page !== 'home'" class="icon-button" type="button" aria-label="返回" @click="go({ key: 'home' })">
          <AppIcon name="chevron-left" :size="22" />
        </button>
        <div><small>示例智能</small><h1>{{ title }}</h1></div>
        <button
          v-if="page === 'opportunities'"
          class="button primary compact"
          type="button"
          @click="openNewOpportunity"
        >
          <AppIcon name="plus" :size="16" /> 新建商机
        </button>
        <button
          v-else-if="page === 'customers' && canCreateCustomer"
          class="button primary compact"
          type="button"
          @click="newCustomerOpen = true; customerError = ''"
        >
          <AppIcon name="plus" :size="16" /> 新增客户
        </button>
      </header>

      <main class="mobile-content" :class="{ 'has-search': ['leads','customers','opportunities','contracts','projects','numbers'].includes(page) }">
        <template v-if="mobileWorkView === 'profile' && page === 'home'">
          <section class="mobile-profile-card">
            <span class="avatar large">{{ initials(me?.name) }}</span>
            <div><h2>{{ me?.name }}</h2><p>{{ me?.roleName || me?.role }}</p><small>身份和权限由现有会话实时校验</small></div>
          </section>
          <section class="mobile-menu-group">
            <button type="button" @click="navigate('pending')"><AppIcon name="check" /> 我的待确认 <span>{{ today?.counts?.pendingConfirm ?? pendingWork.toConfirm.length }}</span></button>
            <button type="button" @click="go({ key: 'work' })"><AppIcon name="work" /> 工作入口 <AppIcon name="chevron-right" :size="15" /></button>
            <button type="button"><AppIcon name="alert" /> 权限说明 <AppIcon name="chevron-right" :size="15" /></button>
          </section>
          <button class="mobile-signout" type="button" @click="location.assign('/api/logout')">退出登录</button>
        </template>

        <template v-else-if="mobileWorkView === 'work' && page === 'home'">
          <section class="mobile-work-hero">
            <span>工作入口</span>
            <h2>线索、任务、合同、项目与编号</h2>
            <p>高频业务集中在这里，手机卡片直接进入全屏办理。</p>
          </section>
          <section class="mobile-work-grid">
            <button v-if="canManageOpportunity" type="button" class="work-card lead" @click="navigate('leads')">
              <AppIcon name="lead" :size="24" />
              <strong>线索管理</strong>
              <small>{{ leadOpportunities.length }} 条待确认线索</small>
            </button>
            <button v-if="financialPermission" type="button" class="work-card contract" @click="navigate('contracts')">
              <AppIcon name="contract" :size="24" />
              <strong>合同管理</strong>
              <small>{{ financialPermission ? `${contracts.length} 份可见合同` : '只读查看' }}</small>
            </button>
            <button type="button" class="work-card project" @click="navigate('projects')">
              <AppIcon name="briefcase" :size="24" />
              <strong>项目管理</strong>
              <small>{{ workbench?.kpis?.openProjects ?? 0 }} 个在办项目</small>
            </button>
            <button type="button" class="work-card number" @click="navigate('numbers')">
              <AppIcon name="number" :size="24" />
              <strong>项目编号</strong>
              <small>{{ projectNumbers.items.length }} 条可见编号</small>
            </button>
            <button type="button" class="work-card task" @click="navigate('tasks')">
              <AppIcon name="work" :size="24" />
              <strong>我的待办</strong>
              <small>{{ today?.counts?.open ?? '—' }} 项今日事项</small>
            </button>
            <button type="button" class="work-card task" @click="navigate('pending')">
              <AppIcon name="check" :size="24" />
              <strong>确认中心</strong>
              <small>{{ pendingWork.toConfirm.length }} 项待我确认</small>
            </button>
            <button type="button" class="work-card task" @click="navigate('follow-plans')">
              <AppIcon name="work" :size="24" />
              <strong>跟进计划</strong>
              <small>今天、逾期与未来计划</small>
            </button>
            <button type="button" class="work-card task" @click="navigate('notifications')">
              <AppIcon name="message" :size="24" />
              <strong>通知与协作</strong>
              <small>站内消息与真实审批事项</small>
            </button>
          </section>
        </template>

        <template v-else-if="page === 'home'">
          <section class="mobile-greeting">
            <p>{{ me?.name }}，今天的工作已按权限汇总</p>
            <h2>先处理最影响成交的事</h2>
          </section>
          <WorkbenchOverviewMatrix
            mobile
            :departments="overviewDepartments.map((dept) => ({ value: dept, label: dept }))"
            @drilldown="handleOverviewDrilldown"
          />
          <QuickCreatePanel mobile @create="handleQuickCreate" />
          <section class="mobile-section-heading"><div><h2>今日行动</h2><p>逾期和今天到期的优先。</p></div></section>
          <div v-if="(today?.overdue || []).length || (today?.dueToday || []).length" class="mobile-action-list">
            <button
              v-for="(item, index) in [...(today?.overdue || []), ...(today?.dueToday || [])].slice(0, 8)"
              :key="item.id || index"
              type="button"
              @click="openAgenda(item)"
            >
              <span class="action-dot" :class="{ overdue: isOverdue(item.dueAt) }" />
              <div><strong>{{ item.title || item.name || '待办事项' }}</strong><p>{{ item.projectName || item.nextStep || '继续办理' }}</p><small>{{ dateTime(item.dueAt) }}</small></div>
              <AppIcon name="chevron-right" :size="16" />
            </button>
          </div>
          <StateBlock v-else title="今天没有逾期事项" description="新的待办和跟进提醒会发送到你手机上。" />
          <section class="mobile-ai-card">
            <div><span>AI</span><strong>示例分析</strong></div>
            <p>当前可见 {{ visibleOpportunities.length }} 条在办商机，{{ visibleOpportunities.filter((item) => isOverdue(item.nextFollowupAt)).length }} 条下次跟进已逾期。</p>
            <small>依据当前账号权限数据 · {{ dateTime(lastUpdated) }}</small>
          </section>
          <FollowPlansPanel
            mobile
            compact
            :staff="staff"
            @open-full="navigate('follow-plans')"
            @changed="loadPage('home')"
          />
        </template>

        <template v-else-if="page === 'leads'">
          <div class="mobile-list-tools">
            <button class="button secondary compact" type="button" @click="openImportExport('leads')">
              <AppIcon name="download" :size="15" /> 导入 / 导出
            </button>
          </div>
          <LeadWorkspacePanel
            mobile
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
          <div class="mobile-list-tools">
            <button v-if="canManageOpportunity" class="button secondary compact" type="button" @click="openImportExport('opportunities')">
              <AppIcon name="download" :size="15" /> 导入 / 导出
            </button>
          </div>
          <WorkspaceListControls
            :controller="activeMobileOpportunityList"
            mobile
            hide-views
            :can-delete="['admin', 'partner', 'commerce'].includes(String(me?.role || me?.roleCode || ''))"
          />
          <div class="mobile-filter-row compact">
            <button type="button" :class="{ active: scope === 'all' }" @click="scope = 'all'">全部</button>
            <button type="button" :class="{ active: scope === 'mine' }" @click="scope = 'mine'">我的</button>
            <button type="button" :class="{ active: scope === 'collab' }" @click="scope = 'collab'">协作</button>
            <button type="button" :class="{ active: scope === 'department' }" @click="scope = 'department'">部门</button>
            <button type="button" :class="{ active: scope === 'ended' }" @click="scope = 'ended'">结束</button>
          </div>
          <div class="mobile-stage-rail" role="group" aria-label="商机阶段筛选">
            <button type="button" :class="{ active: stageFilter === '' }" @click="stageFilter = ''">全部阶段</button>
            <button
              v-for="stage in mobileStageOptions"
              :key="stage"
              type="button"
              :class="{ active: stageFilter === stage }"
              @click="stageFilter = stageFilter === stage ? '' : stage"
            >
              {{ stageLabel(stage) }}
            </button>
          </div>
          <StateBlock v-if="errors.opportunities || activeMobileOpportunityView.queryError" tone="error" title="业务数据读取失败" :description="errors.opportunities || activeMobileOpportunityView.queryError" />
          <StateBlock v-else-if="state.loading.opportunities || activeMobileOpportunityView.queryLoading" tone="loading" title="正在读取" />
          <StateBlock v-else-if="filteredOpportunities.length === 0" title="暂无记录" :description="page === 'leads' ? '新的线索会显示在这里。' : '当前筛选范围没有商机。'" />
          <section v-else class="mobile-card-list">
            <button
              v-for="item in filteredOpportunities"
              :key="item.id"
              type="button"
              class="mobile-opportunity-card"
              @click="openOpportunity(item.id)"
            >
              <div class="mobile-card-heading">
                <div><h3>{{ item.name }}</h3><p>{{ item.company || '未关联客户' }}</p></div>
                <StatusPill :tone="item.stageProjectionUncertain ? 'warning' : 'blue'">
                  {{ item.stageProjectionUncertain ? '待核实' : stageLabel(item.stage) }}
                </StatusPill>
              </div>
              <strong>{{ moneyWan(item.amountYuan, item.amountHidden) }}</strong>
              <div class="mobile-card-meta"><span>当前主办</span><b>{{ item.ownerName || '待分配' }}</b></div>
              <div class="mobile-next-box" :class="{ overdue: isOverdue(item.nextFollowupAt) }">
                <span>{{ item.nextStep || '请补充下一步动作' }}</span>
                <time>{{ dateOnly(item.nextFollowupAt) }}</time>
              </div>
            </button>
          </section>
          <WorkspaceListPager :controller="activeMobileOpportunityList" mobile />
        </template>

        <template v-else-if="page === 'customers'">
          <div class="mobile-list-tools">
            <button v-if="canManageOpportunity" class="button secondary compact" type="button" @click="openImportExport('customers')">
              <AppIcon name="download" :size="15" /> 导入 / 导出
            </button>
          </div>
          <WorkspaceListControls
            :controller="mobileCustomerList"
            mobile
            hide-views
            :can-delete="['admin', 'partner', 'commerce'].includes(String(me?.role || me?.roleCode || ''))"
          />
          <div class="mobile-filter-row compact">
            <button type="button" :class="{ active: customerFilter === 'all' }" @click="customerFilter = 'all'">全部客户</button>
            <button type="button" :class="{ active: customerFilter === 'mine' }" @click="customerFilter = 'mine'">我维护</button>
            <button type="button" :class="{ active: customerFilter === 'department' }" @click="customerFilter = 'department'">部门客户</button>
            <button type="button" :class="{ active: customerFilter === 'collab' }" @click="customerFilter = 'collab'">与我协作</button>
          </div>
          <div v-if="customerRecordError" class="inline-alert partial">
            <AppIcon name="alert" :size="16" />
            <span>客户详情读取失败：{{ customerRecordError }}</span>
          </div>
          <div v-if="errors.accounts && customerRows.length > 0" class="inline-alert partial">
            <AppIcon name="alert" :size="16" />
            <span>{{ errors.accounts }}</span>
          </div>
          <StateBlock
            v-if="errors.accounts && customerRows.length === 0"
            tone="error"
            title="客户数据读取失败"
            :description="errors.accounts"
          />
          <StateBlock
            v-else-if="(state.loading.accounts || mobileCustomerView.queryLoading) && customerRows.length === 0 && !errors.accounts"
            tone="loading"
            title="正在读取客户"
          />
          <StateBlock v-else-if="mobileCustomerView.queryError" tone="error" title="客户列表查询失败" :description="mobileCustomerView.queryError" />
          <StateBlock v-else-if="customerRows.length === 0" title="暂无客户" description="当前账号范围内没有客户资料。" />
          <section v-else class="mobile-card-list">
            <button v-for="row in customerRows" :key="row.id" class="mobile-customer-card" type="button" @click="openCustomer(row)">
              <span class="avatar">{{ initials(row.name) }}</span>
              <div class="mobile-customer-main">
                <h3>{{ row.name }}</h3>
                <p>{{ (row.memberNames || []).join('、') || '未关联成员企业' }}</p>
                <div><span>{{ row.contactCount || 0 }} 位联系人</span><span>{{ row.opportunityCount || 0 }} 条商机</span></div>
                <small>{{ customerAssociationLabel(row) }} · {{ row.ownerName || '负责人待分配' }}<template v-if="row.nextFollowupAt"> · 计划 {{ dateOnly(row.nextFollowupAt) }}</template></small>
              </div>
              <AppIcon name="chevron-right" :size="16" />
            </button>
          </section>
          <WorkspaceListPager :controller="mobileCustomerList" mobile />
        </template>

        <template v-else-if="page === 'follow-plans'">
          <FollowPlansPanel
            mobile
            :staff="staff"
            @changed="loadPage('follow-plans')"
            @open-full="navigate('follow-plans')"
          />
        </template>

        <template v-else-if="page === 'notifications'">
          <NotificationCenterPanel mobile />
        </template>

        <template v-else-if="page === 'tasks'">
          <section class="mobile-work-hero compact">
            <span>MY TASKS</span>
            <h2>我的任务</h2>
            <p>{{ tasks.length }} 条协作任务 · 汇总 {{ taskSummary.tasks?.length || 0 }} 条</p>
            <button
              v-if="['admin', 'partner', 'sales', 'commerce'].includes(String(me?.role || me?.roleCode || ''))"
              class="button primary compact"
              type="button"
              @click="openTaskAssign"
            >分配任务</button>
          </section>
          <StateBlock v-if="errors.tasks && !tasks.length" tone="error" title="任务读取失败" :description="errors.tasks" action-label="重试" @action="loadTasks" />
          <div v-else-if="errors.tasks" class="inline-alert partial"><AppIcon name="alert" :size="16" /><span>{{ errors.tasks }}</span></div>
          <StateBlock v-else-if="state.loading.tasks" tone="loading" title="正在读取任务" />
          <StateBlock v-else-if="!tasks.length" title="暂无任务" description="任务派发后会显示在这里。" />
          <section v-else class="mobile-card-list">
            <article v-for="task in tasks" :key="task.task_id" class="mobile-project-card">
              <div class="mobile-card-heading">
                <div><h3>{{ task.title }}</h3><p>{{ task.project_number || '未关联项目' }}</p></div>
                <StatusPill :tone="task.status === 'IN_REVIEW' ? 'warning' : 'blue'">{{ draftStatusLabel(task.status) }}</StatusPill>
              </div>
              <small>截止 {{ dateOnly(task.due_at) }}</small>
              <div class="mobile-sheet-actions inline wrap">
                <button v-if="task.status === 'TODO'" class="button primary" type="button" @click="openTaskDialog(task, 'accept')">接单</button>
                <button v-if="['IN_PROGRESS','BLOCKED'].includes(task.status)" class="button secondary" type="button" @click="openTaskDialog(task, 'progress')">进展</button>
                <button v-if="task.status === 'IN_PROGRESS'" class="button secondary" type="button" @click="openTaskDialog(task, 'block')">阻塞</button>
                <button v-if="task.status === 'IN_PROGRESS'" class="button primary" type="button" @click="openTaskDialog(task, 'submit')">提交</button>
                <button v-if="task.status === 'IN_REVIEW' && canReviewTask(task)" class="button primary" type="button" @click="openTaskDialog(task, 'review')">通过</button>
                <button v-if="task.status === 'IN_REVIEW' && canReviewTask(task)" class="button ghost" type="button" @click="openTaskDialog(task, 'reject')">退回</button>
                <button v-if="['TODO','IN_PROGRESS','BLOCKED'].includes(task.status)" class="button ghost" type="button" @click="openTaskDialog(task, 'extension')">延期</button>
              </div>
            </article>
          </section>
          <section v-if="pendingExtensions.length" class="mobile-section-heading"><div><h2>待审批延期</h2><p>仅管理员可处理</p></div></section>
          <article v-for="extension in pendingExtensions" :key="extension.id" class="mobile-project-card">
            <h3>{{ extension.task_id }}</h3><p>{{ extension.reason }}</p>
            <div class="mobile-sheet-actions inline"><button class="button primary" type="button" :disabled="taskBusy" @click="decideTaskExtension(extension, true)">批准</button><button class="button ghost" type="button" :disabled="taskBusy" @click="decideTaskExtension(extension, false)">退回</button></div>
          </article>
        </template>

        <template v-else-if="page === 'pending'">
          <section class="mobile-work-hero compact">
            <span>CONFIRM CENTER</span>
            <h2>确认中心</h2>
            <p>待我确认 {{ pendingWork.toConfirm.length }} · 我发起 {{ pendingWork.mine.length }} · 已执行 {{ pendingWork.executed.length }}</p>
          </section>
          <StateBlock v-if="errors.pending && !pendingWork.toConfirm.length && !pendingWork.mine.length" tone="error" title="确认中心读取失败" :description="errors.pending" action-label="重试" @action="loadPendingWork" />
          <StateBlock v-else-if="state.loading.pending" tone="loading" title="正在读取待确认事项" />
          <template v-else>
            <section v-for="group in [
              { title: '待我确认', rows: pendingWork.toConfirm },
              { title: '我发起', rows: pendingWork.mine },
              { title: '已执行', rows: pendingWork.executed },
            ]" :key="group.title" class="mobile-section-block">
              <div class="mobile-section-heading"><div><h2>{{ group.title }}</h2><p>{{ group.rows.length }} 条</p></div></div>
              <section v-if="group.rows.length" class="mobile-card-list">
                <button v-for="draft in group.rows" :key="draft.id" class="mobile-project-card" type="button" @click="openDraft(draft)">
                   <div class="mobile-card-heading"><div><h3>{{ draft.summary || draft.targetLabel }}</h3><p>{{ draftStatusLabel(draft.status) }}<template v-if="draft.rejectReason"> · 退回：{{ draft.rejectReason }}</template></p></div><StatusPill tone="neutral">{{ draftStatusLabel(draft.status) }}</StatusPill></div>
                </button>
              </section>
              <StateBlock v-else title="暂无记录" description="新的业务变更会进入这里。" />
            </section>
          </template>
        </template>

        <template v-else-if="page === 'projects'">
          <div class="mobile-filter-row">
            <button type="button" :class="{ active: projectView === 'board' }" @click="projectView = 'board'">项目看板</button>
            <button type="button" :class="{ active: projectView === 'delivery' }" @click="projectView = 'delivery'">交付项目</button>
          </div>
          <ProjectBoardPanel v-if="projectView === 'board'" mobile />
          <template v-else>
            <div class="mobile-search">
              <AppIcon name="search" :size="18" />
              <input v-model="search" type="search" :placeholder="searchPlaceholder()" />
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
            <StateBlock v-else-if="filteredProjects.length === 0" title="暂无项目" description="项目负责人补充成员后，交付项目会显示在这里。" />
            <section v-else class="mobile-card-list">
              <button
                v-for="project in filteredProjects"
                :key="project.id"
                class="mobile-project-card"
                type="button"
                @click="openProject(project)"
              >
                <div class="mobile-card-heading">
                  <div><h3>{{ project.name }}</h3><p>{{ project.company || '未关联客户' }}</p></div>
                  <StatusPill tone="blue">{{ project.stage || '推进中' }}</StatusPill>
                </div>
                <strong>{{ project.number || '未编号' }}</strong>
                <div class="mobile-project-meta">
                  <span>{{ project.businessType || '类型未填' }}</span>
                  <span>{{ project.deliveryDate ? `交付 ${dateOnly(project.deliveryDate)}` : '交付待定' }}</span>
                </div>
                <div class="project-owner-line">
                  <span v-for="(owner, role) in (project.owners || {})" :key="role">
                    {{ initials(projectOwnerName(owner)) }}
                  </span>
                  <small>{{ project.requirement || '需求待补充' }}</small>
                </div>
              </button>
            </section>
          </template>
        </template>

        <template v-else-if="page === 'numbers'">
          <section class="mobile-number-showcase">
            <span>PROJECT NUMBERS</span>
            <h2>项目编号</h2>
            <p>全部项目编号一览，按编号核对项目归属与进度。</p>
            <div class="mobile-number-kpis">
              <strong>{{ filteredProjectNumbers.length }}</strong>
              <small>个编号 · {{ projectNumbers.types.length }} 类项目</small>
            </div>
          </section>
          <StateBlock v-if="errors.numbers" tone="error" title="项目编号读取失败" :description="errors.numbers" />
          <StateBlock v-else-if="state.loading.numbers" tone="loading" title="正在读取项目编号" />
          <StateBlock v-else-if="filteredProjectNumbers.length === 0" title="暂无编号" description="项目编号会显示在这里。" />
          <section v-else class="mobile-number-list">
            <article v-for="item in filteredProjectNumbers" :key="`${item.source}-${item.id}-${item.number}`">
              <strong>{{ item.number || '未编号' }}</strong>
              <span>{{ item.name || '未命名项目' }}</span>
              <small>{{ item.businessType || '未分类' }} · {{ item.source }}</small>
            </article>
          </section>
        </template>

        <template v-else-if="page === 'contracts'">
          <StateBlock
            v-if="!financialPermission"
            title="当前岗位无合同查看权限"
            description="合同金额、核验状态和回款台账仅向财务、合伙人和管理员开放。"
          />
          <template v-else>
            <div class="mobile-list-tools">
              <button v-if="canWriteContracts" class="button secondary compact" type="button" @click="openImportExport('contracts')">
                <AppIcon name="download" :size="15" /> 导入 / 导出
              </button>
              <button v-if="canWriteContracts" class="button primary compact" type="button" @click="openContractOperations({ create: true })">
                <AppIcon name="plus" :size="15" /> 新建合同
              </button>
            </div>
            <WorkspaceListControls
              :controller="mobileContractList"
              mobile
              hide-views
              :can-delete="['admin', 'partner', 'commerce'].includes(String(me?.role || me?.roleCode || ''))"
            />
            <div class="mobile-filter-row compact">
              <button type="button" :class="{ active: contractFilter === 'all' }" @click="contractFilter = 'all'">全部</button>
              <button type="button" :class="{ active: contractFilter === 'pending' }" @click="contractFilter = 'pending'">待核验</button>
              <button type="button" :class="{ active: contractFilter === 'receivable' }" @click="contractFilter = 'receivable'">待收款</button>
              <button type="button" :class="{ active: contractFilter === 'expiring' }" @click="contractFilter = 'expiring'">即将到期</button>
            </div>
            <div v-if="financeQuality?.totalOrphans && financeQuality?.contracts > 0" class="inline-alert partial">
              <AppIcon name="alert" :size="16" />
              <span>{{ financeQuality.message }}</span>
            </div>
            <StateBlock v-if="errors.contracts" tone="error" title="合同数据读取失败" :description="errors.contracts" />
            <StateBlock v-else-if="state.loading.contracts || mobileContractView.queryLoading" tone="loading" title="正在读取合同" />
            <StateBlock v-else-if="mobileContractView.queryError" tone="error" title="合同列表查询失败" :description="mobileContractView.queryError" />
            <StateBlock v-else-if="filteredContracts.length === 0" title="暂无合同" description="合同创建后会显示在这里。" />
            <section v-else class="mobile-card-list">
              <button v-for="contract in filteredContracts" :key="contract.id" class="mobile-contract-card" type="button" @click="openContractRecord(contract)">
                <div class="mobile-card-heading">
                  <div><h3>{{ contract.contract_no }}</h3><p>{{ contract.customer || '未关联客户' }}</p></div>
                  <StatusPill :tone="contract.verification_status === 'VERIFIED' ? 'green' : 'warning'">{{ contractStatusLabel(contract.verification_status) }}</StatusPill>
                </div>
                <strong>{{ moneyFenWan(contract.amount_fen) }}</strong>
                <div class="mobile-card-meta"><span>关联项目</span><b>{{ contract.project_number || '—' }}</b></div>
              </button>
            </section>
            <WorkspaceListPager :controller="mobileContractList" mobile />
          </template>
        </template>
      </main>

      <nav class="mobile-bottom-nav" aria-label="手机端主导航">
        <button
          v-for="item in navItems"
          :key="item.key"
          type="button"
          :class="{ active: activeNav === item.key }"
          @click="go(item)"
        >
          <AppIcon :name="item.icon" :size="21" />
          <span>{{ item.label }}</span>
        </button>
      </nav>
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
      :contracts="contracts"
      mobile
      :save-action="saveFields"
      :confirm-save-action="confirmFieldProposal"
      :followup-action="addFollowup"
      :stage-action="advanceStage"
      @close="closeOpportunity"
      @refresh="openOpportunity"
      @changed="loadOpportunities"
    />

    <EntityDrawer
      :open="Boolean(selectedProject)"
      :title="selectedProject?.name || '项目详情'"
      :subtitle="selectedProject?.number || ''"
      mobile
      @close="closeProject"
    >
      <StateBlock v-if="selectedProject?.loading" tone="loading" title="正在读取项目" />
      <StateBlock
        v-else-if="selectedProject?.error"
        tone="error"
        title="项目读取失败"
        :description="selectedProject.error"
        action-label="重试"
        @action="openProject(selectedProject.id)"
      />
      <template v-else-if="selectedProject">
        <div class="mobile-detail-hero">
          <StatusPill tone="blue">{{ selectedProject.stage || '推进中' }}</StatusPill>
          <h2>{{ selectedProject.name }}</h2>
          <p>{{ selectedProject.number || '未编号' }} · {{ selectedProject.company || '未关联客户' }}</p>
        </div>
        <div class="mobile-stat-grid">
          <div><small>业务类型</small><strong>{{ selectedProject.businessType || '未填写' }}</strong></div>
          <div><small>计划交付</small><strong>{{ dateOnly(selectedProject.deliveryDate) }}</strong></div>
          <div><small>车间</small><strong>{{ selectedProject.workshop || '未填写' }}</strong></div>
          <div><small>最近更新</small><strong>{{ dateOnly(selectedProject.updatedAt) }}</strong></div>
        </div>
        <section class="detail-section">
          <div class="section-heading"><div><h4>四负责人</h4><p>各角色负责人分别维护。</p></div></div>
          <div class="project-owner-grid">
            <div v-for="(label, key) in ({ business: '业务', technical: '技术', commerce: '商务', finance: '财务' })" :key="key">
              <span>{{ initials(projectOwnerName(selectedProject.owners?.[key])) }}</span>
              <small>{{ label }}</small>
              <strong>{{ projectOwnerName(selectedProject.owners?.[key]) }}</strong>
            </div>
          </div>
        </section>
        <section class="detail-section">
          <div class="section-heading"><div><h4>需求基线</h4><p>项目立项时确认的核心交付内容。</p></div></div>
          <div class="mobile-next-box"><span>{{ selectedProject.requirement || '需求基线尚未补充。' }}</span></div>
        </section>
        <section class="detail-section record-list">
          <article v-for="report in selectedProject.progress" :key="report.reportId || report.date">
            <span class="record-index">{{ dateOnly(report.date) }}</span>
            <div><strong>{{ report.submitter || '项目成员' }}</strong><small>{{ report.done?.join('；') || '未填写完成事项' }}</small></div>
          </article>
          <StateBlock v-if="!selectedProject.progress?.length" title="暂无近期进展" description="项目日报提交后会显示在这里。" />
        </section>
        <section class="detail-section">
          <div class="section-heading"><div><h4>提交今日日报</h4><p>提交后刷新项目时间线。</p></div></div>
          <div class="mobile-form">
            <label>今日完成 *<textarea v-model="dailyText" rows="3" /></label>
            <label>阻塞与协助<textarea v-model="dailyBlockers" rows="2" /></label>
          </div>
          <div v-if="dailyError" class="inline-alert"><AppIcon name="alert" :size="16" /><span>{{ dailyError }}</span></div>
          <button class="button primary block" type="button" :disabled="dailyBusy || !dailyText.trim()" @click="saveProjectDaily">
            {{ dailyBusy ? '提交中…' : '提交日报' }}
          </button>
        </section>
      </template>
    </EntityDrawer>

    <EntityDrawer
      :open="customerOpen"
      :title="customer?.name || '客户详情'"
      :subtitle="(customer?.memberNames || []).join('、')"
      mobile
      :hide-mobile-title="true"
      @close="customerOpen = false; customer = null"
    >
      <template v-if="customer">
        <div v-if="customerRecordLoading" class="detail-loading-line">正在补充客户关系…</div>
        <div v-if="customerRecordError" class="inline-alert partial">
          <AppIcon name="alert" :size="16" />
          <span>{{ customerRecordError }}</span>
        </div>
        <div class="mobile-detail-hero">
          <span class="avatar large">{{ initials(customer.name) }}</span>
          <h2>{{ customer.name }}</h2>
          <p>{{ (customer.memberNames || []).join('、') }}</p>
        </div>
        <nav class="detail-tabs">
          <button v-for="tab in customerDetailTabs" :key="tab" type="button" :class="{ active: customerTab === tab }" @click="customerTab = tab">
            {{ customerTabLabel(tab) }}
          </button>
        </nav>
        <section v-if="customerTab === 'overview'" class="detail-section">
          <div class="mobile-stat-grid">
            <div><small>联系人</small><strong>{{ customerPeople.length }}</strong></div>
            <div><small>商机</small><strong>{{ customerOpportunities.length }}</strong></div>
            <div><small>最近联系</small><strong>{{ dateOnly(customerInteractions[0]?.occurredAt) }}</strong></div>
            <div><small>客户金额</small><strong>{{ financialPermission ? moneyWan(Number(customer.amountFen || 0) / 100) : '不可见' }}</strong></div>
          </div>
          <div class="mobile-next-box"><span>{{ customer.nextStep || '尚未填写下一步' }}</span><time>{{ dateOnly(customer.nextFollowupAt) }}</time></div>
          <div class="form-note">
            客户关系已由系统同步 · {{ customerStable ? '可办理联系人和跟进' : '当前仅可查看' }}
          </div>
          <div class="mobile-detail-actions">
            <button v-if="canWriteCrm" class="button primary" type="button" :disabled="!customerStable" @click="beginCustomerFollowup">登记跟进</button>
            <button class="button secondary" type="button" :disabled="!customerStable || !customerCompanyOptions.length" @click="beginCustomerContact">新增联系人</button>
            <button class="button secondary" type="button" :disabled="!customerStable" @click="openCustomerAdmin">完整客户办理</button>
          </div>
          <p class="form-note">完整客户办理包含资料编辑、负责人转交、协作成员、联系人维护、稳定关联、变更历史和新建商机。</p>
        </section>
        <section v-else-if="customerTab === 'contacts'" class="detail-section record-list">
          <button class="button primary block" type="button" :disabled="!customerStable || !customerCompanyOptions.length" @click="beginCustomerContact">新增联系人</button>
          <div v-if="customerContactNotice" class="inline-alert partial">{{ customerContactNotice }}</div>
          <article v-for="person in customerPeople" :key="person.id">
            <span class="avatar">{{ initials(personDisplayName(person)) }}</span>
            <div>
              <strong>{{ personDisplayName(person) }}</strong>
              <small>{{ person.jobTitle || '职务未填' }} · {{ person.phones?.primaryPhone || '电话受权限控制或未维护' }}</small>
              <a
                v-if="person.phones?.primaryPhone || person.phone"
                class="mobile-phone-link"
                :href="`tel:${person.phones?.primaryPhone || person.phone}`"
              >拨打 {{ person.phones?.primaryPhone || person.phone }}</a>
              <small>{{ person.emails?.primaryEmail || '邮箱未维护' }}</small>
              <small>所属单位：{{ customerCompanyName(person.companyId) || '未维护' }}</small>
            </div>
          </article>
          <StateBlock v-if="!customerPeople.length" title="暂无联系人" description="新增联系人后会显示在这里。" />
          <p class="form-note">联系人编辑、删除和解除关联当前缺少授权接口。</p>
        </section>
        <section v-else-if="customerTab === 'opportunities'" class="detail-section record-list">
          <button v-for="opp in customerOpportunities" :key="opp.id" type="button" @click="customerOpen = false; openOpportunity(opp.id)">
            <AppIcon name="opportunity" /><div><strong>{{ opp.name }}</strong><small>{{ stageLabel(opp.stage) }} · {{ opp.associationEvidence === 'companyId' ? '稳定公司 ID' : '名称回退' }}</small></div><AppIcon name="chevron-right" :size="15" />
          </button>
          <StateBlock v-if="!customerOpportunities.length" title="暂无商机" description="该客户当前没有可见商机。" />
        </section>
        <section v-else-if="customerTab === 'contracts'" class="detail-section record-list">
          <button v-for="contract in customerContracts" :key="contract.id" type="button" @click="customerOpen = false; openContractRecord(contract)">
            <AppIcon name="contract" />
            <div><strong>{{ contract.contract_no || '未编号合同' }}</strong><small>{{ contractStatusLabel(contract.verification_status) }} · {{ moneyFenWan(contract.amount_fen) }} · {{ contract.associationEvidence === 'companyId' ? '项目公司 ID' : '名称回退' }}</small></div>
            <AppIcon name="chevron-right" :size="15" />
          </button>
          <StateBlock v-if="!customerContracts.length" title="暂无可见合同" description="当前客户尚未关联可见合同。" />
        </section>
        <section v-else-if="customerTab === 'activities'" class="detail-section">
          <button v-if="canWriteCrm" class="button primary block" type="button" :disabled="!customerStable" @click="beginCustomerFollowup">登记跟进</button>
          <div v-if="customerFollowupNotice" class="inline-alert partial">{{ customerFollowupNotice }}</div>
          <div v-if="customerInteractions.length" class="timeline">
            <article v-for="item in customerInteractions" :key="item.id" class="timeline-item">
              <span class="timeline-dot" />
              <div>
                <strong>{{ item.interactionType || '跟进' }}</strong>
                <small>{{ dateTime(item.occurredAt) }} · {{ item.handlerName || item.authorName || item.createdByName || '跟进人未返回' }}</small>
                <p>{{ item.summary }}</p>
                <small v-if="item.nextAction">下一步：{{ item.nextAction }}</small>
              </div>
            </article>
          </div>
          <StateBlock v-else title="暂无跟进记录" description="客户沟通记录会显示在这里。" />
        </section>
        <section v-else-if="customerTab === 'plans'" class="detail-section">
          <StateBlock v-if="!customerStable" title="暂不能创建计划" description="记录缺少稳定客户 ID。" />
          <FollowPlansPanel
            v-else
            mobile
            entity-type="customer"
            :entity-id="customer.id"
            :entity-label="customer.name"
            :staff="staff"
          />
        </section>
        <section v-else-if="customerTab === 'collaboration'" class="detail-section">
          <StateBlock
            title="协作成员数据源未开放"
            description="当前后端没有返回客户协作成员及共享范围。"
          />
        </section>
        <section v-else class="detail-section">
          <div class="mobile-stat-grid">
            <div><small>客户状态</small><strong>{{ customerStable ? '关系已同步' : '待同步' }}</strong></div>
            <div><small>负责人</small><strong>{{ customer.ownerName || '待分配' }}</strong></div>
            <div><small>最近更新</small><strong>{{ dateOnly(customer.updatedAt) }}</strong></div>
            <div><small>关联方式</small><strong>{{ customerStable ? '稳定 ID' : '名称回退' }}</strong></div>
          </div>
          <StateBlock title="负责人与字段变更历史未开放" description="当前只展示现有关系，不伪造历史记录。" />
        </section>
      </template>
      <template #footer>
        <button v-if="canWriteCrm" class="button secondary" type="button" :disabled="!customerStable" @click="beginCustomerFollowup">登记跟进</button>
        <button class="button primary" type="button" :disabled="!customerStable" @click="openNewOpportunityForCustomer">新建商机</button>
      </template>
    </EntityDrawer>

    <EntityDrawer
      :open="Boolean(contractDetail)"
      :title="contractDetail?.contract_no || '合同详情'"
      :subtitle="contractDetail?.customer || ''"
      mobile
      @close="closeContract"
    >
      <StateBlock v-if="contractDetail?.loading" tone="loading" title="正在读取合同" />
      <StateBlock v-else-if="contractDetail?.error" tone="error" title="合同读取失败" :description="contractDetail.error" />
      <template v-else-if="contractDetail">
        <div v-if="contractDetail.partialErrors?.length" class="inline-alert partial" role="status">
          <AppIcon name="alert" :size="16" />
          <span>部分台账读取失败：{{ contractDetail.partialErrors.join('；') }}</span>
        </div>
        <div class="mobile-stat-grid">
          <div><small>合同金额</small><strong>{{ moneyFenWan(contractDetail.amount_fen) }}</strong></div>
          <div><small>已核销</small><strong>{{ moneyFenWan(contractDetail.summary?.settled_fen) }}</strong></div>
          <div><small>确认到账</small><strong>{{ moneyFenWan(contractDetail.summary?.receipts_fen) }}</strong></div>
          <div><small>应收余额</small><strong>{{ moneyFenWan(contractDetail.summary?.remaining_fen) }}</strong></div>
        </div>
        <div class="mobile-menu-group compact">
          <button type="button">核验状态 <span>{{ contractStatusLabel(contractDetail.verification_status) }}</span></button>
          <button type="button">履约状态 <span>{{ contractDetail.status || '—' }}</span></button>
          <button type="button">签署日期 <span>{{ dateOnly(contractDetail.signed_at) }}</span></button>
        </div>
        <div class="section-heading"><div><h4>应收计划</h4><p>金额按分读取，统一换算为元。</p></div></div>
        <div class="record-list">
          <article v-for="item in contractDetail.receivables" :key="item.id">
            <span class="record-index">{{ item.seq }}</span>
            <div><strong>{{ item.condition || '应收节点' }}</strong><small>{{ dateOnly(item.due_date) }} · 剩余 {{ moneyFenWan(item.remaining_fen) }}</small></div>
          </article>
        </div>
      </template>
      <template #footer>
        <a
          v-if="contractDetail?.attachment_id"
          class="button secondary"
          :href="`/api/files/${encodeURIComponent(contractDetail.attachment_id)}`"
          target="_blank"
          rel="noopener"
        >查看附件</a>
        <button class="button secondary" type="button" :disabled="!contractDetail" @click="openContract(contractDetail)">刷新明细</button>
        <button class="button primary" type="button" @click="closeContract">关闭</button>
      </template>
    </EntityDrawer>

    <Teleport to="body">
      <div v-if="newOpportunityOpen" class="mobile-modal-layer">
        <section class="mobile-sheet">
          <header><button class="icon-button" type="button" @click="newOpportunityOpen = false"><AppIcon name="close" /></button><h2>{{ page === 'leads' ? '新建线索' : '新建商机' }}</h2></header>
          <div v-if="intakeDraft" class="mobile-intake-review">
            <StatusPill tone="warning">待确认</StatusPill>
            <h3>{{ intakeForm.name }}</h3>
            <p>已保存为待确认草稿；确认后才会调用商机接入服务完成发号和建档。</p>
            <p>联系人：{{ intakeForm.contact }}{{ intakeForm.contactPhone ? ` · ${intakeForm.contactPhone}` : '' }}</p>
            <p>主维护人：{{ personName(intakeDraft.suggested?.maintenanceOwnerUserid) || '待分配' }}</p>
            <p>决策负责人：{{ personName(intakeDraft.suggested?.decisionOwnerUserid) || '待分配' }}</p>
          </div>
          <div v-else class="mobile-form">
            <label>商机名称 *<input v-model="intakeForm.name" /></label>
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
              <input v-model="intakeForm.businessType" list="mobile-intake-business-types" />
              <datalist id="mobile-intake-business-types">
                <option v-for="item in businessTypes" :key="item.code" :value="item.name" />
              </datalist>
            </label>
            <label>预计金额（万元）<input v-model="intakeForm.amountWan" type="number" inputmode="decimal" /></label>
            <label>预计签约<input v-model="intakeForm.closeDate" type="date" /></label>
            <label>联系人
              <select v-model="intakeForm.contactId" @change="onIntakeContactChange">
                <option value="">- 不选择已有联系人 -</option>
                <option v-for="contact in intakeContactOptions" :key="contact.id" :value="contact.id">
                  {{ contact.name }} · {{ contact.companyName }}{{ contact.phone ? ` · ${contact.phone}` : '' }}
                </option>
                <option value="__new__">＋ 新建联系人</option>
              </select>
            </label>
            <label>联系人姓名 *<input v-model="intakeForm.contact" maxlength="120" /></label>
            <label>联系电话<input v-model="intakeForm.contactPhone" maxlength="80" /></label>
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
              <select v-model="intakeForm.source">
                <option value="">请选择来源</option>
                <option v-for="item in mobileSourceOptions" :key="item.code" :value="item.code">{{ item.label }}</option>
              </select>
            </label>
            <label v-if="!canManageOpportunity">审核人
              <select v-model="intakeForm.approverUserid">
                <option value="">请选择审核人（默认管理员）</option>
                <option v-for="person in approverOptions" :key="person.userid" :value="person.userid">
                  {{ person.name }}（{{ person.roleName || person.role || '可审核' }}）
                </option>
              </select>
            </label>
            <label>需求摘要<textarea v-model="intakeForm.requirement" rows="4" /></label>
            <label>下一步<textarea v-model="intakeForm.nextStep" rows="3" /></label>
          </div>
          <div v-if="intakeError" class="inline-alert"><AppIcon name="alert" :size="16" />{{ intakeError }}</div>
          <footer class="mobile-sheet-actions">
            <button class="button ghost" type="button" @click="newOpportunityOpen = false">取消</button>
            <button v-if="!intakeDraft" class="button primary" type="button" :disabled="intakeBusy || !canStartIntake" @click="startNewOpportunity">{{ intakeBusy ? '生成中…' : '生成草稿' }}</button>
            <button v-else class="button primary" type="button" :disabled="intakeBusy" @click="confirmNewOpportunity">{{ intakeBusy ? (canManageOpportunity ? '建档中…' : '提交中…') : (canManageOpportunity ? '确认建档' : '确认提交审核') }}</button>
          </footer>
        </section>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="newCustomerOpen" class="mobile-modal-layer">
        <section class="mobile-sheet">
          <header>
            <button class="icon-button" type="button" @click="newCustomerOpen = false"><AppIcon name="close" /></button>
            <h2>新增客户</h2>
          </header>
          <div class="mobile-form">
            <label>客户全称 *<input v-model="customerForm.name" placeholder="输入客户单位全称" /></label>
            <label>负责人
              <select v-model="customerForm.ownerUserid">
                <option value="">默认由我维护</option>
                <option v-for="person in ownerOptions" :key="person.userid" :value="person.userid">{{ person.name }}（{{ person.dept || person.role || '员工' }}）</option>
              </select>
            </label>
            <label v-if="!canManageOpportunity">审核人
              <select v-model="customerForm.approverUserid">
                <option value="">请选择审核人（默认管理员）</option>
                <option v-for="person in approverOptions" :key="person.userid" :value="person.userid">
                  {{ person.name }}（{{ person.roleName || person.role || '可审核' }}）
                </option>
              </select>
            </label>
          </div>
          <div v-if="customerError" class="inline-alert"><AppIcon name="alert" :size="16" />{{ customerError }}</div>
          <footer class="mobile-sheet-actions">
            <button class="button ghost" type="button" @click="newCustomerOpen = false">取消</button>
            <button class="button primary" type="button" :disabled="customerBusy" @click="createCustomerRecord">
              {{ customerBusy ? '提交中…' : (canManageOpportunity ? '确认创建' : '确认提交审核') }}
            </button>
          </footer>
        </section>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="customerContactOpen" class="mobile-modal-layer">
        <section class="mobile-sheet">
          <header>
            <button class="icon-button" type="button" @click="closeCustomerContact"><AppIcon name="close" /></button>
            <h2>新增联系人</h2>
          </header>
          <div class="mobile-form">
            <label>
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
          <footer class="mobile-sheet-actions">
            <button class="button ghost" type="button" @click="closeCustomerContact">取消</button>
            <button class="button primary" type="button" :disabled="customerContactBusy" @click="submitCustomerContactForm">
              {{ customerContactBusy ? '保存中…' : '保存联系人' }}
            </button>
          </footer>
        </section>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="customerFollowupOpen" class="mobile-modal-layer">
        <section class="mobile-sheet">
          <header>
            <button class="icon-button" type="button" @click="closeCustomerFollowup"><AppIcon name="close" /></button>
            <h2>登记客户跟进</h2>
          </header>
          <div class="mobile-form">
            <label>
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
            <label>沟通结果 *<textarea v-model="customerFollowupForm.summary" rows="4" /></label>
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
            <label>下一步<textarea v-model="customerFollowupForm.nextAction" rows="2" /></label>
          </div>
          <div v-if="customerFollowupError" class="inline-alert"><AppIcon name="alert" :size="16" />{{ customerFollowupError }}</div>
          <footer class="mobile-sheet-actions">
            <button class="button ghost" type="button" @click="closeCustomerFollowup">取消</button>
            <button class="button primary" type="button" :disabled="customerFollowupBusy" @click="submitCustomerFollowupForm">
              {{ customerFollowupBusy ? '保存中…' : '保存跟进' }}
            </button>
          </footer>
        </section>
      </div>
    </Teleport>

    <EntityDrawer
      :open="Boolean(selectedDraft)"
      :title="selectedDraft?.summary || '确认详情'"
      :subtitle="selectedDraft?.targetLabel || '业务变更确认'"
      mobile
      @close="closeDraft"
    >
      <StateBlock v-if="selectedDraft?.loading || draftLoading" tone="loading" title="正在读取差异快照" />
      <StateBlock v-else-if="selectedDraft?.error || draftError" tone="error" title="确认详情读取失败" :description="selectedDraft?.error || draftError" />
      <template v-else-if="selectedDraft">
        <div class="mobile-stat-grid">
          <div><small>目标</small><strong>{{ selectedDraft.targetLabel }}</strong></div>
          <div><small>状态</small><strong>{{ draftStatusLabel(selectedDraft.status) }}</strong></div>
          <div><small>版本</small><strong>{{ selectedDraft.revision }}</strong></div>
          <div><small>差异</small><strong>{{ selectedDraft.itemCount }}</strong></div>
        </div>
        <div v-if="selectedDraft.hint" class="inline-alert partial"><AppIcon name="alert" :size="16" /><span>{{ selectedDraft.hint }}</span></div>
        <div class="record-list">
          <article v-for="item in selectedDraft.items" :key="item.id">
            <div><strong>{{ draftFieldLabel(item.field, fieldCatalog) }}</strong><small>{{ draftValueLabel(item.field, item.oldValue, fieldCatalog, businessTypes, staff) }} → {{ item.newValue == null || item.newValue === '' ? '清空' : draftValueLabel(item.field, item.newValue, fieldCatalog, businessTypes, staff) }}</small></div>
            <StatusPill :tone="['SUCCEEDED', 'DONE'].includes(item.execStatus) ? 'green' : 'neutral'">{{ draftStatusLabel(item.execStatus) }}</StatusPill>
          </article>
        </div>
        <div v-if="draftRejectOpen" class="mobile-form">
          <label>退回原因<textarea v-model="draftRejectReason" rows="3" /></label>
          <button class="button primary" type="button" @click="performMobileDraftReject">确认退回</button>
        </div>
      </template>
      <template #footer>
        <button v-if="selectedDraft?.targetType === 'opportunity_intake' && selectedDraft?.status === 'READY' && selectedDraft?.rejectReason" class="button primary" type="button" @click="performMobileDraftResubmit">重新提交审核</button>
        <button v-if="selectedDraft?.hasConfirm && selectedDraft?.status === 'PENDING_CONFIRM'" class="button primary" type="button" @click="performMobileDraftConfirm">确认并执行</button>
        <button v-if="selectedDraft?.hasConfirm && selectedDraft?.status === 'PENDING_CONFIRM'" class="button ghost" type="button" @click="draftRejectOpen = true">退回</button>
        <button v-if="selectedDraft && !selectedDraft.hasConfirm && ['COLLECTING','READY','PENDING_CONFIRM'].includes(selectedDraft.status)" class="button secondary" type="button" @click="performMobileDraftCancel">撤回</button>
        <button class="button secondary" type="button" @click="openDraft(selectedDraft)">刷新</button>
      </template>
    </EntityDrawer>

    <Teleport to="body">
      <div v-if="taskAssignOpen" class="mobile-modal-layer">
        <section class="mobile-sheet">
          <header><button class="icon-button" type="button" @click="taskAssignOpen = false"><AppIcon name="close" /></button><h2>分配任务</h2></header>
          <div class="mobile-form">
            <label>任务名称 *<input v-model="taskAssignForm.title" maxlength="200" /></label>
            <label>负责人 *
              <select v-model="taskAssignForm.assigneeUserId">
                <option value="">请选择负责人</option>
                <option v-for="person in staff" :key="person.userid" :value="person.userid">{{ person.name }}{{ person.dept ? ` · ${person.dept}` : '' }}</option>
              </select>
            </label>
            <label>截止日期<input v-model="taskAssignForm.dueAt" type="date" /></label>
            <label>关联项目
              <select v-model="taskAssignForm.projectId">
                <option value="">不关联项目</option>
                <option v-for="project in projects" :key="project.id" :value="project.id">{{ project.number || project.name }} · {{ project.name }}</option>
              </select>
            </label>
            <label>交付要求<textarea v-model="taskAssignForm.deliverable" rows="3" maxlength="1000" /></label>
          </div>
          <div v-if="taskAssignError" class="inline-alert"><AppIcon name="alert" :size="16" /><span>{{ taskAssignError }}</span></div>
          <footer class="mobile-sheet-actions">
            <button class="button ghost" type="button" @click="taskAssignOpen = false">取消</button>
            <button class="button primary" type="button" :disabled="taskAssignBusy" @click="submitTaskAssign">{{ taskAssignBusy ? '分配中…' : '确认分配' }}</button>
          </footer>
        </section>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="taskDialogOpen" class="mobile-modal-layer">
        <section class="mobile-sheet">
          <header><button class="icon-button" type="button" @click="taskDialogOpen = false"><AppIcon name="close" /></button><h2>{{ ({ accept:'接单', progress:'报告进展', block:'报告阻塞', submit:'提交验收', review:'审核通过', reject:'退回任务', extension:'申请延期' })[taskDialogMode] }}</h2></header>
          <p>{{ selectedTask?.title }}</p>
          <div class="mobile-form">
            <label v-if="taskDialogMode === 'submit'">交付证据 *<textarea v-model="taskEvidence" rows="4" /></label>
            <label v-if="taskDialogMode === 'extension'">新截止时间 *<input v-model="taskNewDue" type="datetime-local" /></label>
            <label v-if="['progress','block','review','reject','extension'].includes(taskDialogMode)">
              {{ taskDialogMode === 'reject' ? '退回原因 *' : '说明' }}<textarea v-model="taskNote" rows="4" />
            </label>
          </div>
          <div v-if="taskActionError" class="inline-alert"><AppIcon name="alert" :size="16" /><span>{{ taskActionError }}</span></div>
          <footer class="mobile-sheet-actions">
            <button class="button ghost" type="button" @click="taskDialogOpen = false">取消</button>
            <button class="button primary" type="button" :disabled="taskBusy" @click="submitTaskAction">{{ taskBusy ? '提交中…' : '确认提交' }}</button>
          </footer>
        </section>
      </div>
    </Teleport>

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
          mobile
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
          mobile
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
          mobile
          @changed="onContractOperationsChanged"
          @created="onContractOperationsChanged"
          @select="contractOperationsId = String($event.id || '')"
          @close="closeContractOperations"
        />
      </div>
    </Teleport>

    <AssistantPanel
      :actor-userid="me?.userid || ''"
      :actor-name="me?.name || ''"
      mobile
      @completed="onAssistantCompleted"
    />

    <Transition name="toast"><div v-if="notice" class="mobile-toast">{{ notice }}</div></Transition>
  </div>
</template>
