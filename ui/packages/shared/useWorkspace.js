import { computed, reactive, ref } from 'vue';
import { apiGet, apiPost, optionalApi, requestId } from './api.js';
import {
  ALL_FIELD_KEYS,
  COLUMN_OPTIONS,
  CUSTOMER_COLUMN_OPTIONS,
  FIELD_FALLBACK_LABELS,
} from './fields.js';
import { STAGE_ORDER } from './format.js';

const PAGE_HASHES = {
  home: '#/home',
  leads: '#/leads',
  customers: '#/customers',
  opportunities: '#/opportunities',
  contracts: '#/contracts',
  projects: '#/projects',
  numbers: '#/numbers',
  tasks: '#/tasks',
  pending: '#/pending',
  'follow-plans': '#/follow-plans',
  notifications: '#/notifications',
};

function pageFromHash() {
  const hash = location.hash.replace(/^#\/?/, '');
  return [
    'home',
    'leads',
    'customers',
    'opportunities',
    'contracts',
    'projects',
    'numbers',
    'tasks',
    'pending',
    'follow-plans',
    'notifications',
  ].includes(hash)
    ? hash
    : 'home';
}

function parseWorkspaceDeepLink() {
  const params = new URLSearchParams(location.search);
  const view = String(params.get('view') || '').trim();
  const open = String(params.get('open') || '').trim();
  if (!view && !open) return null;
  return { view, open };
}

function normalizeOpportunity(item) {
  return {
    ...item,
    id: item.id,
    name: item.name || '未命名商机',
    stage: String(item.stage || 'LEAD').toUpperCase(),
    stageName: item.stageName || item.stage,
    maintenanceOwnerName: item.maintenanceOwnerName || item.ownerName || '待分配',
    nextActionOwnerName: item.nextActionOwnerName || null,
    nextStep: item.nextStep || null,
    nextFollowupAt: item.nextFollowupAt || null,
  };
}

export function useWorkspace() {
  const page = ref(pageFromHash());
  const session = ref(null);
  const me = ref(null);
  const ready = ref(false);
  const loading = reactive({});
  const errors = reactive({});
  const workbench = ref(null);
  const today = ref(null);
  const opportunities = ref([]);
  const accounts = ref([]);
  const companies = ref([]);
  const people = ref([]);
  const interactions = ref([]);
  const customerProfiles = ref([]);
  const customerRecord = ref(null);
  const customerRecordLoading = ref(false);
  const customerRecordError = ref('');
  const contracts = ref([]);
  const financeQuality = ref(null);
  const projects = ref([]);
  const projectNumbers = ref({ items: [], types: [], canGenerate: false });
  const businessTypes = ref([]);
  const selectedProject = ref(null);
  const fieldCatalog = ref([]);
  const detail = ref(null);
  const detailFields = ref(null);
  const followups = ref([]);
  const opportunityContacts = ref([]);
  const extras = ref(null);
  const contractDetail = ref(null);
  const tasks = ref([]);
  const taskSummary = ref({ tasks: [], byName: false });
  const pendingWork = ref({
    toConfirm: [],
    mine: [],
    executed: [],
  });
  const pendingExtensions = ref([]);
  const selectedDraft = ref(null);
  const draftLoading = ref(false);
  const draftError = ref('');
  const notice = ref('');
  const lastUpdated = ref(null);
  const staff = ref([]);
  const columnKeys = ref(COLUMN_OPTIONS.map((column) => column.key));
  const customerColumnKeys = ref(CUSTOMER_COLUMN_OPTIONS.map((column) => column.key));
  const detailPartialErrors = ref([]);
  const contractPartialErrors = ref([]);
  let opportunityRequestSeq = 0;
  let customerRequestSeq = 0;
  let contractRequestSeq = 0;
  let projectRequestSeq = 0;
  let draftRequestSeq = 0;
  const operationKeys = new Map();

  const visibleOpportunities = computed(() => opportunities.value
    .filter((item) => !['LOST', 'CLOSED'].includes(item.stage)));
  const leadOpportunities = computed(() => opportunities.value
    .filter((item) => item.stage === 'LEAD'));
  const financialPermission = computed(() => Boolean(
    me.value
    && ['admin', 'partner', 'finance'].includes(String(me.value.role || me.value.roleCode || '')),
  ));
  const stageCounts = computed(() => Object.fromEntries(
    STAGE_ORDER.map((stage) => [
      stage,
      opportunities.value.filter((item) => item.stage === stage).length,
    ]),
  ));

  function dataHasError(name) {
    return Boolean(errors[name]);
  }

  function clearError(name) {
    delete errors[name];
  }

  function setError(name, error) {
    errors[name] = error?.message || String(error || '请求失败');
  }

  function toast(message) {
    notice.value = message;
    window.clearTimeout(toast.timer);
    toast.timer = window.setTimeout(() => {
      notice.value = '';
    }, 2600);
  }

  function navigate(nextPage, options = {}) {
    const target = Object.keys(PAGE_HASHES).includes(nextPage)
      ? nextPage
      : 'home';
    page.value = target;
    if (options.scope) options.assignScope?.(options.scope);
    if (location.hash !== PAGE_HASHES[target]) {
      history.pushState(null, '', PAGE_HASHES[target]);
    }
    loadPage(target);
  }

  function columnStorageKey(module) {
    return `xiaoxin:workspace:columns:${me.value?.userid || 'anonymous'}:${module}`;
  }

  function loadColumnPreference(module, fallback) {
    try {
      const raw = localStorage.getItem(columnStorageKey(module));
      if (!raw) return fallback.map((column) => column.key);
      const keys = JSON.parse(raw);
      const valid = fallback.map((column) => column.key);
      const filtered = Array.isArray(keys) ? keys.filter((key) => valid.includes(key)) : [];
      return filtered.length ? filtered : valid;
    } catch {
      return fallback.map((column) => column.key);
    }
  }

  function saveColumnPreference(module, keys) {
    if (!me.value?.userid || !Array.isArray(keys) || keys.length === 0) return;
    localStorage.setItem(columnStorageKey(module), JSON.stringify(keys));
  }

  function setColumnKeys(module, keys) {
    if (module === 'customers') {
      customerColumnKeys.value = [...keys];
      saveColumnPreference('customers', keys);
      return;
    }
    columnKeys.value = [...keys];
    saveColumnPreference('opportunities', keys);
  }

  async function loadSession() {
    session.value = await apiGet('/api/session');
    if (!session.value?.loggedIn) {
      const returnTo = `${location.pathname}${location.search}${location.hash}`;
      location.assign(`/?returnTo=${encodeURIComponent(returnTo)}`);
      return false;
    }
    const [meResult, peopleResult, businessTypeResult] = await Promise.all([
      apiGet('/api/me'),
      optionalApi('/api/people', { people: [] }),
      optionalApi('/api/business-types', { items: [] }),
    ]);
    me.value = meResult;
    staff.value = Array.isArray(peopleResult?.people) ? peopleResult.people : [];
    businessTypes.value = Array.isArray(businessTypeResult?.items) ? businessTypeResult.items : [];
    columnKeys.value = loadColumnPreference('opportunities', COLUMN_OPTIONS);
    customerColumnKeys.value = loadColumnPreference('customers', CUSTOMER_COLUMN_OPTIONS);
    return true;
  }

  async function loadOpportunities() {
    if (loading.opportunities) return;
    loading.opportunities = true;
    clearError('opportunities');
    try {
      const [list, catalog, businessTypeCatalog] = await Promise.all([
        apiGet('/api/opportunities?limit=500'),
        optionalApi('/api/opportunity-fields', { fields: [] }),
        optionalApi('/api/business-types', { items: [] }),
      ]);
      opportunities.value = Array.isArray(list) ? list.map(normalizeOpportunity) : [];
      const typeLabels = new Map(
        (Array.isArray(businessTypeCatalog?.items) ? businessTypeCatalog.items : [])
          .map((item) => [String(item.code || ''), item.name || item.code]),
      );
      fieldCatalog.value = (Array.isArray(catalog?.fields) ? catalog.fields : []).map((field) => {
        if (field.key !== 'categoryCode') return field;
        return {
          ...field,
          label: '业务类型',
          options: (field.options || []).map((option) => ({
            ...option,
            label: typeLabels.get(String(option.code || '')) || option.label || option.code,
          })),
        };
      });
      lastUpdated.value = new Date();
    } catch (error) {
      setError('opportunities', error);
    } finally {
      loading.opportunities = false;
    }
  }

  async function loadWorkbench() {
    if (loading.workbench) return;
    loading.workbench = true;
    clearError('workbench');
    clearError('today');
    try {
      const [workbenchResult, todayResult] = await Promise.allSettled([
        apiGet('/api/workbench'),
        apiGet('/api/assistant/today'),
      ]);
      if (workbenchResult.status === 'rejected') throw workbenchResult.reason;
      workbench.value = workbenchResult.value;
      if (todayResult.status === 'fulfilled') {
        today.value = todayResult.value;
      } else {
        today.value = null;
        setError('today', todayResult.reason);
      }
      lastUpdated.value = new Date();
    } catch (error) {
      setError('workbench', error);
    } finally {
      loading.workbench = false;
    }
  }

  async function loadAccounts() {
    if (loading.accounts) return;
    loading.accounts = true;
    clearError('accounts');
    try {
      const results = await Promise.allSettled([
        apiGet('/api/crm/accounts'),
        apiGet('/api/crm/companies'),
        optionalApi('/api/crm/people', { items: [] }),
        optionalApi('/api/crm/interactions', { items: [] }),
        optionalApi(
          '/api/customers/workspace?syncTwenty=1&scope=all&pageSize=200',
          { items: [] },
        ),
      ]);
      const [
        accountResult,
        companyResult,
        peopleResult,
        interactionResult,
        localCustomerResult,
      ] = results
        .map((result) => result.status === 'fulfilled' ? result.value : null);
      accounts.value = Array.isArray(accountResult?.items) ? accountResult.items : [];
      companies.value = Array.isArray(companyResult?.items) ? companyResult.items : [];
      people.value = Array.isArray(peopleResult?.items) ? peopleResult.items : [];
      interactions.value = Array.isArray(interactionResult?.items) ? interactionResult.items : [];
      customerProfiles.value = Array.isArray(localCustomerResult?.items)
        ? localCustomerResult.items
        : [];
      if (localCustomerResult?.projection?.ok === false) {
        errors.accounts = localCustomerResult.projection.message
          || 'Twenty客户工作区同步失败，当前仅显示本地客户';
      } else if (Number(localCustomerResult?.projection?.warningCount || 0) > 0) {
        errors.accounts = `Twenty客户已同步，但有 ${localCustomerResult.projection.warningCount} 项稳定关系需要核查`;
      }
      const failures = results
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason)
        .filter((error) => error?.status !== 401);
      if (failures.length) {
        const fallbackCompanies = new Set(opportunities.value.map((item) => item.company).filter(Boolean));
        if (
          accounts.value.length
          || companies.value.length
          || customerProfiles.value.length
          || fallbackCompanies.size
        ) {
          errors.accounts ||= `部分客户资料接口暂不可用（${failures[0].message}），已展示可确认的客户记录。`;
        } else {
          throw failures[0];
        }
      }
      lastUpdated.value = new Date();
    } catch (error) {
      setError('accounts', error);
    } finally {
      loading.accounts = false;
    }
  }

  async function loadContracts() {
    if (loading.contracts) return;
    loading.contracts = true;
    clearError('contracts');
    try {
      const [contractResult, qualityResult] = await Promise.allSettled([
        apiGet('/api/finance/contracts'),
        apiGet('/api/finance/data-quality'),
      ]);
      if (contractResult.status === 'rejected') throw contractResult.reason;
      if (qualityResult.status === 'rejected' && qualityResult.reason?.status === 401) {
        throw qualityResult.reason;
      }
      const contractRows = contractResult.value;
      const quality = qualityResult.status === 'fulfilled'
        ? qualityResult.value
        : {
          ...(qualityResult.reason?.details || {}),
          ok: false,
          message: qualityResult.reason?.message || '合同数据质量检查失败',
        };
      contracts.value = Array.isArray(contractRows) ? contractRows : [];
      financeQuality.value = quality || null;
      lastUpdated.value = new Date();
    } catch (error) {
      setError('contracts', error);
    } finally {
      loading.contracts = false;
    }
  }

  async function loadProjects() {
    if (loading.projects) return;
    loading.projects = true;
    clearError('projects');
    try {
      const result = await apiGet('/api/projects?limit=300');
      projects.value = Array.isArray(result)
        ? result
        : (Array.isArray(result?.items) ? result.items : []);
      lastUpdated.value = new Date();
    } catch (error) {
      setError('projects', error);
    } finally {
      loading.projects = false;
    }
  }

  async function loadProjectNumbers() {
    if (loading.numbers) return;
    loading.numbers = true;
    clearError('numbers');
    try {
      const result = await apiGet('/api/project-numbers');
      projectNumbers.value = {
        items: Array.isArray(result?.items) ? result.items : [],
        types: Array.isArray(result?.types) ? result.types : [],
        canGenerate: result?.canGenerate === true,
      };
      lastUpdated.value = new Date();
    } catch (error) {
      setError('numbers', error);
    } finally {
      loading.numbers = false;
    }
  }

  async function loadBusinessTypes() {
    const result = await optionalApi('/api/business-types', { items: [] });
    businessTypes.value = Array.isArray(result?.items) ? result.items : [];
    return businessTypes.value;
  }

  async function loadTasks() {
    if (loading.tasks) return;
    loading.tasks = true;
    clearError('tasks');
    try {
      const [workResult, summaryResult] = await Promise.allSettled([
        apiGet('/api/taskwork?mine=1'),
        apiGet('/api/my-tasks'),
      ]);
      if (workResult.status === 'fulfilled') {
        tasks.value = Array.isArray(workResult.value) ? workResult.value : [];
      } else {
        tasks.value = [];
        if (summaryResult.status === 'rejected') throw workResult.reason;
        errors.tasks = `协作任务接口暂不可用（${workResult.reason?.message || '读取失败'}），当前仅显示汇总数量。`;
      }
      taskSummary.value = summaryResult.status === 'fulfilled'
        ? summaryResult.value
        : { tasks: [], byName: false, unavailable: true };
      lastUpdated.value = new Date();
    } catch (error) {
      setError('tasks', error);
    } finally {
      loading.tasks = false;
    }
  }

  async function loadPendingWork() {
    if (loading.pending) return;
    loading.pending = true;
    clearError('pending');
    try {
      const role = String(me.value?.role || me.value?.roleCode || '');
      const [draftResult, extensionResult] = await Promise.allSettled([
        apiGet('/api/change-drafts'),
        role === 'admin' ? apiGet('/api/extensions') : Promise.resolve([]),
      ]);
      if (draftResult.status === 'rejected') throw draftResult.reason;
      pendingWork.value = {
        toConfirm: Array.isArray(draftResult.value?.toConfirm) ? draftResult.value.toConfirm : [],
        mine: Array.isArray(draftResult.value?.mine) ? draftResult.value.mine : [],
        executed: Array.isArray(draftResult.value?.executed) ? draftResult.value.executed : [],
      };
      pendingExtensions.value = extensionResult.status === 'fulfilled' && Array.isArray(extensionResult.value)
        ? extensionResult.value
        : [];
      if (extensionResult.status === 'rejected' && role === 'admin') {
        errors.pending = `延期审批读取失败：${extensionResult.reason?.message || '请求失败'}`;
      }
      lastUpdated.value = new Date();
    } catch (error) {
      setError('pending', error);
    } finally {
      loading.pending = false;
    }
  }

  async function openDraft(draftOrId) {
    const id = typeof draftOrId === 'string' ? draftOrId : draftOrId?.id;
    if (!id) return null;
    const requestSeq = ++draftRequestSeq;
    selectedDraft.value = {
      ...(typeof draftOrId === 'object' ? draftOrId : { id }),
      id,
      loading: true,
    };
    draftLoading.value = true;
    draftError.value = '';
    try {
      const result = await apiGet(`/api/change-drafts/${encodeURIComponent(id)}`);
      if (requestSeq !== draftRequestSeq) return null;
      selectedDraft.value = {
        ...result.draft,
        items: Array.isArray(result.items) ? result.items : [],
        hiddenFields: Array.isArray(result.hiddenFields) ? result.hiddenFields : [],
        confirmTasks: Array.isArray(result.confirmTasks) ? result.confirmTasks : [],
        hasConfirm: result.hasConfirm === true,
        hint: result.hint || '',
        loading: false,
      };
      return selectedDraft.value;
    } catch (error) {
      if (requestSeq !== draftRequestSeq) return null;
      draftError.value = error?.message || '确认详情读取失败';
      selectedDraft.value = {
        ...selectedDraft.value,
        error: draftError.value,
        loading: false,
      };
      return null;
    } finally {
      if (requestSeq === draftRequestSeq) draftLoading.value = false;
    }
  }

  function closeDraft() {
    draftRequestSeq += 1;
    selectedDraft.value = null;
    draftLoading.value = false;
    draftError.value = '';
  }

  function operationKey(kind, id) {
    const key = `${kind}:${id}`;
    if (!operationKeys.has(key)) operationKeys.set(key, requestId(kind));
    return operationKeys.get(key);
  }

  async function confirmDraft(draftId) {
    if (!draftId) throw new Error('未选择待确认事项');
    const key = operationKey('draft-confirm', draftId);
    const result = await apiPost(`/api/change-drafts/${encodeURIComponent(draftId)}/confirm`, {
      revision: selectedDraft.value?.revision,
      expectedPayloadHash: selectedDraft.value?.payloadHash,
      requestId: key,
    });
    operationKeys.delete(`draft-confirm:${draftId}`);
    await Promise.all([loadPendingWork(), loadPage(page.value), loadWorkbench()]);
    closeDraft();
    toast(result?.status === 'UNKNOWN' ? '执行结果待核实，请刷新查看' : '变更已确认执行');
    return result;
  }

  async function rejectDraft(draftId, reason) {
    const note = String(reason || '').trim();
    if (!draftId) throw new Error('未选择待确认事项');
    if (!note) throw new Error('请填写退回原因');
    const key = operationKey('draft-reject', draftId);
    const result = await apiPost(`/api/change-drafts/${encodeURIComponent(draftId)}/reject`, {
      reason: note,
      requestId: key,
    });
    operationKeys.delete(`draft-reject:${draftId}`);
    await Promise.all([loadPendingWork(), loadPage(page.value)]);
    closeDraft();
    toast('变更已退回');
    return result;
  }

  async function cancelDraft(draftId) {
    if (!draftId) throw new Error('未选择待确认事项');
    const result = await apiPost(`/api/change-drafts/${encodeURIComponent(draftId)}/cancel`, {
      expectedRevision: selectedDraft.value?.revision,
    });
    await Promise.all([loadPendingWork(), loadPage(page.value)]);
    closeDraft();
    toast('变更已撤回');
    return result;
  }

  async function taskAction(taskId, action, payload = {}) {
    if (!taskId) throw new Error('未选择任务');
    const actionPath = action === 'extension-decision'
      ? `/api/extensions/${encodeURIComponent(payload.extensionId)}/decision`
      : `/api/tasks/${encodeURIComponent(taskId)}/${encodeURIComponent(action)}`;
    const body = { ...payload };
    delete body.extensionId;
    if (action === 'accept') body.actionId = operationKey('task-accept', taskId);
    else if (action !== 'extension-decision') body.actionId = requestId(`task-${action}`);
    const result = await apiPost(actionPath, body);
    await Promise.all([loadTasks(), loadWorkbench()]);
    toast(action === 'review' ? '任务验收结果已保存' : '任务状态已更新');
    return result;
  }

  async function openProject(projectOrId) {
    const id = typeof projectOrId === 'string' ? projectOrId : projectOrId?.id;
    if (!id) return null;
    const requestSeq = ++projectRequestSeq;
    selectedProject.value = {
      ...(typeof projectOrId === 'object' ? projectOrId : { id }),
      id,
      loading: true,
    };
    clearError('projectDetail');
    try {
      const encoded = encodeURIComponent(id);
      const [detail, progress] = await Promise.all([
        apiGet(`/api/projects/${encoded}`),
        optionalApi(`/api/projects/${encoded}/progress?limit=20`, { items: [] }),
      ]);
      if (requestSeq !== projectRequestSeq) return null;
      selectedProject.value = {
        ...(detail?.project || detail || {}),
        progress: Array.isArray(progress?.items) ? progress.items : [],
        loading: false,
      };
      return selectedProject.value;
    } catch (error) {
      if (requestSeq !== projectRequestSeq) return null;
      setError('projectDetail', error);
      selectedProject.value = {
        ...selectedProject.value,
        error: error?.message || '项目详情读取失败',
        loading: false,
      };
      return null;
    }
  }

  async function submitProjectDaily(projectId, payload = {}) {
    if (!projectId) throw new Error('未选择项目');
    const result = await apiPost(`/api/projects/${encodeURIComponent(projectId)}/daily`, {
      ...payload,
      requestId: payload.requestId || requestId('project-daily'),
    });
    await openProject(projectId);
    toast('项目日报已提交并写入项目时间线');
    return result;
  }

  function closeProject() {
    projectRequestSeq += 1;
    selectedProject.value = null;
    delete errors.projectDetail;
  }

  async function loadCustomerDetail(account) {
    const requestSeq = ++customerRequestSeq;
    customerRecord.value = null;
    customerRecordError.value = '';
    customerRecordLoading.value = false;
    const crmObjectId = String(
      account?.crmObjectId
      || account?.accountId
      || '',
    ).trim();
    if (!crmObjectId || !['account', 'company'].includes(String(account?.crmObjectType || ''))) {
      return null;
    }
    customerRecordLoading.value = true;
    try {
      const result = await apiGet(`/api/crm/accounts/${encodeURIComponent(crmObjectId)}`);
      if (requestSeq === customerRequestSeq) customerRecord.value = result;
      return result;
    } catch (error) {
      if (requestSeq === customerRequestSeq) {
        customerRecordError.value = error?.message || '客户详情读取失败';
      }
      return null;
    } finally {
      if (requestSeq === customerRequestSeq) customerRecordLoading.value = false;
    }
  }

  async function loadPage(target = page.value) {
    if (!ready.value) return;
    if (target === 'home') {
      await Promise.all([loadWorkbench(), loadOpportunities(), loadAccounts()]);
      return undefined;
    }
    if (target === 'leads') {
      await loadAccounts();
      return undefined;
    }
    if (target === 'opportunities') {
      await Promise.all([loadOpportunities(), loadAccounts()]);
      return undefined;
    }
    if (target === 'customers') {
      // Load the canonical opportunity projection first so a temporary CRM
      // REST outage can still produce a safe company-name fallback list.
      await loadOpportunities();
      await Promise.all([
        loadAccounts(),
        financialPermission.value
          ? Promise.all([loadContracts(), loadProjects()])
          : Promise.resolve(),
      ]);
      return undefined;
    }
    if (target === 'contracts') {
      if (!financialPermission.value) return undefined;
      return loadContracts();
    }
    if (target === 'projects') return loadProjects();
    if (target === 'numbers') return loadProjectNumbers();
    if (target === 'tasks') {
      await Promise.all([loadTasks(), loadProjects()]);
      return undefined;
    }
    if (target === 'pending') return loadPendingWork();
    if (target === 'follow-plans' || target === 'notifications') return undefined;
    return undefined;
  }

  async function openOpportunity(id) {
    const requestSeq = ++opportunityRequestSeq;
    detail.value = { id, loading: true };
    detailFields.value = null;
    followups.value = [];
    extras.value = null;
    opportunityContacts.value = [];
    detailPartialErrors.value = [];
    clearError('detail');
    try {
      const enc = encodeURIComponent(id);
      const [required, optionalResults] = await Promise.all([
        Promise.all([
          apiGet(`/api/opportunities/${enc}`),
          apiGet(`/api/opportunities/${enc}/fields`),
        ]),
        Promise.allSettled([
          apiGet(`/api/opportunities/${enc}/followups`),
          apiGet(`/api/opportunities/${enc}/extras`),
          apiGet(`/api/crm/opportunity-contacts?opportunityId=${enc}`),
        ]),
      ]);
      if (requestSeq !== opportunityRequestSeq) return;
      const [basic, fields] = required;
      const [followupResult, extrasResult, contactsResult] = optionalResults;
      const partialErrors = [];
      const valueOr = (result, fallback, label) => {
        if (result.status === 'fulfilled') return result.value;
        if (result.reason?.status !== 401) {
          partialErrors.push(`${label}：${result.reason?.message || '读取失败'}`);
        }
        return fallback;
      };
      detail.value = {
        ...basic.opportunity,
        amountYuan: basic.opportunity.amountYuan
          ?? (basic.opportunity.amountFen == null ? null : basic.opportunity.amountFen / 100),
        history: basic.history || [],
        profile: fields || null,
        partialErrors,
        loading: false,
      };
      detailFields.value = fields;
      detailPartialErrors.value = partialErrors;
      const followupsResult = valueOr(followupResult, { items: [] }, '跟进记录');
      const extrasValue = valueOr(extrasResult, { data: {} }, '扩展字段');
      const contactsValue = valueOr(contactsResult, { items: [] }, '联系人关系');
      followups.value = Array.isArray(followupsResult?.items) ? followupsResult.items : [];
      opportunityContacts.value = Array.isArray(contactsValue?.items) ? contactsValue.items : [];
      extras.value = extrasValue?.data || {};
    } catch (error) {
      if (requestSeq !== opportunityRequestSeq) return;
      setError('detail', error);
      detail.value = { id, error: error.message, loading: false };
    }
  }

  function closeOpportunity() {
    opportunityRequestSeq += 1;
    detail.value = null;
    detailFields.value = null;
    followups.value = [];
    opportunityContacts.value = [];
    extras.value = null;
    delete errors.detail;
  }

  async function saveFields(changes) {
    if (!detail.value?.id || !Array.isArray(changes) || changes.length === 0) {
      throw new Error('没有需要保存的字段');
    }
    const proposal = await apiPost(
      `/api/opportunities/${encodeURIComponent(detail.value.id)}/proposals`,
      {
        changes,
        currentValues: detailFields.value?.values || {},
        channel: 'web',
        amountUnit: 'fen',
      },
    );
    toast('变更提案已生成，请核对差异后确认');
    return proposal;
  }

  async function confirmFieldProposal(proposal) {
    if (!detail.value?.id || !proposal?.draftId) {
      throw new Error('变更提案已失效，请重新编辑');
    }
    const confirmed = await apiPost(
      `/api/opportunities/${encodeURIComponent(detail.value.id)}/proposals/${encodeURIComponent(proposal.draftId)}/confirm`,
      {
        revision: proposal.revision,
        requestId: proposal.requestId || operationKey('opportunity-field', proposal.draftId),
      },
    );
    const failedResults = (confirmed.results || []).filter((item) => (
      !['SUCCEEDED', 'DONE'].includes(String(item.status || '').toUpperCase())
    ));
    if (
      confirmed.ok === false
      || ['PARTIAL', 'UNKNOWN', 'FAILED', 'EXECUTING'].includes(String(confirmed.status || '').toUpperCase())
      || failedResults.length > 0
    ) {
      const fields = failedResults.map((item) => item.field).filter(Boolean).join('、');
      throw new Error(
        confirmed.status === 'UNKNOWN'
          ? '字段写入结果待核实，请刷新后确认，勿重复提交。'
          : `字段未全部保存${fields ? `：${fields}` : ''}，请刷新后逐项核对。`,
      );
    }
    await Promise.all([openOpportunity(detail.value.id), loadOpportunities()]);
    operationKeys.delete(`opportunity-field:${proposal.draftId}`);
    toast('字段已保存并重新读取');
    return confirmed;
  }

  async function addFollowup(text) {
    if (!detail.value?.id) throw new Error('未选择商机');
    await apiPost(`/api/opportunities/${encodeURIComponent(detail.value.id)}/followup`, {
      text,
      requestId: requestId('followup'),
    });
    await openOpportunity(detail.value.id);
    toast('跟进记录已保存');
  }

  async function advanceStage(toStage) {
    if (!detail.value?.id) throw new Error('未选择商机');
    const opportunityId = detail.value.id;
    const operationScope = `opportunity-stage:${opportunityId}:${toStage}`;
    const key = operationKey('stage-change', `${opportunityId}:${toStage}`);
    try {
      const result = await apiPost(`/api/opportunities/${encodeURIComponent(opportunityId)}/stage`, {
        toStage,
        fromStage: detail.value.stage,
        requestId: key,
      });
      operationKeys.delete(operationScope);
      await Promise.all([openOpportunity(opportunityId), loadOpportunities()]);
      toast(`已推进至${result?.toStageName || FIELD_FALLBACK_LABELS[toStage] || toStage}`);
      return result;
    } catch (error) {
      if (!(error?.status === 0 || error?.status === 202 || error?.status >= 500)) {
        operationKeys.delete(operationScope);
      }
      throw error;
    }
  }

  async function openContract(contract) {
    const requestSeq = ++contractRequestSeq;
    contractDetail.value = { ...contract, loading: true };
    contractPartialErrors.value = [];
    try {
      const id = encodeURIComponent(contract.id);
      const results = await Promise.allSettled([
        apiGet(`/api/finance/summary?contractId=${id}`),
        apiGet(`/api/finance/receivables?contractId=${id}`),
        apiGet(`/api/finance/invoices?contractId=${id}`),
        apiGet(`/api/finance/receipts?contractId=${id}`),
        apiGet(`/api/finance/allocations?contractId=${id}`),
      ]);
      if (requestSeq !== contractRequestSeq) return;
      const labels = ['合同汇总', '应收计划', '发票', '到账记录', '核销记录'];
      const values = results.map((result, index) => {
        if (result.status === 'fulfilled') return result.value;
        contractPartialErrors.value.push(
          `${labels[index]}：${result.reason?.message || '读取失败'}`,
        );
        return labels[index] === '合同汇总' ? {} : [];
      });
      const [summary, receivables, invoices, receipts, allocations] = values;
      contractDetail.value = {
        ...contract,
        summary,
        receivables,
        invoices,
        receipts,
        allocations,
        partialErrors: [...contractPartialErrors.value],
        loading: false,
      };
    } catch (error) {
      if (requestSeq !== contractRequestSeq) return;
      contractDetail.value = { ...contract, error: error.message, loading: false };
    }
  }

  function closeContract() {
    contractRequestSeq += 1;
    contractDetail.value = null;
    contractPartialErrors.value = [];
  }

  async function openDeepLinkedObject(open) {
    const [kind, ...idParts] = String(open || '').split(':');
    const objectId = idParts.join(':');
    if (!kind || !objectId || !/^[A-Za-z0-9_.-]{1,100}$/.test(objectId)) return;
    if (kind === 'opportunity') {
      await openOpportunity(objectId);
      return;
    }
    if (kind === 'project') {
      await openProject(objectId);
      return;
    }
    if (kind === 'change_draft' || kind === 'draft') {
      await openDraft(objectId);
      return;
    }
    if (kind === 'contract') {
      const contract = contracts.value.find((item) => String(item.id) === objectId);
      if (contract) await openContract(contract);
    }
  }

  async function start() {
    try {
      if (!(await loadSession())) return;
      const deepLink = parseWorkspaceDeepLink();
      if (deepLink?.view && Object.hasOwn(PAGE_HASHES, deepLink.view)) {
        page.value = deepLink.view;
        history.replaceState(null, '', PAGE_HASHES[deepLink.view]);
      }
      ready.value = true;
      await loadPage(page.value);
      if (deepLink?.open) await openDeepLinkedObject(deepLink.open);
    } catch (error) {
      setError('session', error);
      ready.value = true;
    }
  }

  const fieldCoverage = computed(() => {
    const values = detailFields.value?.values || {};
    const readableKeys = Object.keys(values);
    const filled = readableKeys.filter((key) => values[key] != null && values[key] !== '');
    return {
      total: ALL_FIELD_KEYS.length,
      readable: readableKeys.length,
      filled: filled.length,
      editable: detailFields.value?.editable?.length || 0,
    };
  });

  function syncPageFromLocation() {
    const next = pageFromHash();
    page.value = next;
    loadPage(next);
  }

  window.addEventListener('hashchange', syncPageFromLocation);
  window.addEventListener('popstate', syncPageFromLocation);

  return {
    page,
    session,
    me,
    ready,
    loading,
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
    fieldCatalog,
    detail,
    detailFields,
    followups,
    opportunityContacts,
    extras,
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
    staff,
    detailPartialErrors,
    contractPartialErrors,
    columnKeys,
    customerColumnKeys,
    stageCounts,
    financialPermission,
    fieldCoverage,
    navigate,
    loadPage,
    loadOpportunities,
    loadWorkbench,
    loadAccounts,
    loadContracts,
    loadProjects,
    loadProjectNumbers,
    loadBusinessTypes,
    loadTasks,
    loadPendingWork,
    loadCustomerDetail,
    openOpportunity,
    closeOpportunity,
    saveFields,
    confirmFieldProposal,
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
    clearError,
    toast,
    start,
  };
}
