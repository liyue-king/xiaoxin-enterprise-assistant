<script setup>
import {
  computed,
  onMounted,
  reactive,
  ref,
  watch,
} from 'vue';
import {
  api,
  apiGet,
  apiPost,
  optionalApi,
  requestId,
} from '../api.js';
import {
  contractStatusLabel,
  dateOnly,
  dateTime,
  moneyFen,
} from '../format.js';
import {
  OperationKeyStore,
  buildContractPayload,
  buildContractPartiesQuery,
  contractIsWritable,
  contractToForm,
  dateInput,
  eventLabel,
  normalizeContractDetail,
  normalizeContractList,
  normalizeContractPartyResult,
  normalizeGate,
  receivableRemaining,
  receiptCanAllocate,
  statusTone as contractTone,
  validateContractForm,
  verificationCanDecide,
  verificationCanSubmit,
  yuanInputToFen,
} from '../contractOperations.js';
import AppIcon from './AppIcon.vue';
import StateBlock from './StateBlock.vue';
import StatusPill from './StatusPill.vue';

const props = defineProps({
  contractId: { type: String, default: '' },
  createMode: { type: Boolean, default: false },
  initialContract: { type: Object, default: null },
  projectId: { type: String, default: '' },
  projectNumber: { type: String, default: '' },
  opportunityId: { type: String, default: '' },
  customerId: { type: String, default: '' },
  customerName: { type: String, default: '' },
  mobile: { type: Boolean, default: false },
  staff: { type: Array, default: () => [] },
});

const emit = defineEmits(['changed', 'created', 'select', 'close']);

const activeContractId = ref(String(props.contractId || ''));
function personName(userid) {
  const id = String(userid || '').trim();
  if (!id) return '系统';
  const person = (props.staff || []).find((item) => String(item.userid || '') === id);
  return person?.name || '未识别成员';
}
const detail = ref(null);
const contractList = ref([]);
const accounts = ref([]);
const contractParties = ref([]);
const selectedContractParty = ref(null);
const partySearch = ref('');
const partyLoading = ref(false);
const partyError = ref('');
const partyForbidden = ref(false);
const partyDependencyCodes = ref([]);
const activePartyCustomerKey = ref('');
const me = ref(null);
const loading = ref(false);
const listLoading = ref(false);
const listView = ref('list');
const listSearch = ref('');
const listStatus = ref('');
const error = ref('');
const errorCode = ref('');
const errorStatus = ref(0);
const listError = ref('');
const actionError = ref('');
const actionNotice = ref('');
const busyScope = ref('');
const activeTab = ref('overview');
const gate = ref(null);
const gateError = ref('');
const formOpen = ref(false);
const formMode = ref('create');
const formErrors = reactive({});
const uploadState = ref('');
const receiptOpen = ref(false);
const receiptPreview = ref(null);
const allocationOpen = ref(false);
const allocationPreview = ref(null);
const receivableOpen = ref(false);
const invoiceOpen = ref(false);
const rejectionOpen = ref(false);
const operationKeys = new OperationKeyStore((scope) => requestId(scope));
let partyRequestSeq = 0;

const contractForm = reactive({
  projectId: '',
  projectNumber: '',
  customer: '',
  customerId: '',
  opportunityId: '',
  entityId: '',
  contractNo: '',
  amountYuan: '',
  taxMode: '',
  terms: '',
  attachmentFileId: '',
  attachmentName: '',
  signedAt: '',
  effectiveFrom: '',
  effectiveTo: '',
  noExpiry: false,
});
const verificationForm = reactive({
  signedAt: '',
  effectiveFrom: '',
  effectiveTo: '',
  noExpiry: false,
  evidence: '',
});
const rejectionForm = reactive({ reason: '' });
const receivableForm = reactive({
  seq: '1',
  condition: '',
  amountYuan: '',
  dueDate: '',
});
const receiptForm = reactive({
  amountYuan: '',
  receivedDate: todayInput(),
  payer: '',
  evidence: '',
});
const allocationForm = reactive({
  receiptId: '',
  receivableId: '',
  amountYuan: '',
});
const invoiceForm = reactive({
  receivableId: '',
  invoiceNo: '',
  amountYuan: '',
  date: todayInput(),
  evidence: '',
});

const role = computed(() => String(me.value?.role || me.value?.roleCode || ''));
const canWrite = computed(() => ['admin', 'finance'].includes(role.value));
const currentCustomerAccount = computed(() => accounts.value.find(
  (item) => String(item.id) === String(contractForm.customerId || ''),
) || null);
const selectedPartyLabel = computed(() => {
  if (selectedContractParty.value?.fullName) return selectedContractParty.value.fullName;
  if (contractForm.entityId) return '已选择签约主体';
  return '尚未选择';
});
const partyDependencyMessages = computed(() => partyDependencyCodes.value.map((code) => {
  const messages = {
    STABLE_COMPANY_BINDING_REQUIRED_FOR_PROJECT_GATE: '本地主体可用于合同备案；关联项目时必须改选稳定公司/账户主体。',
    SIGNING_ENTITY_CREDIT_CODE_MISSING: '部分主体尚未登记统一社会信用代码。',
    STABLE_COMPANY_METADATA_UNAVAILABLE: '稳定公司 ID 已绑定，但公司名称或信用代码暂时无法从 CRM 读取。',
    CRM_COMPANY_NOT_REGISTERED: '已关联的 CRM 账户下没有可读取的公司主体。',
    CONTRACT_PARTY_SOURCE_NOT_ACCESSIBLE: '客户主体没有返回，可能尚未登记或当前账号不在对象范围内。',
    UPSTREAM_CONTRACT_PARTY_SOURCE_UNAVAILABLE: 'CRM 主体来源暂时不可用，请稍后重试。',
    SELECTED_CONTRACT_PARTY_NOT_ACCESSIBLE: '当前合同主体不在可授权清单中，请重新选择。',
  };
  return messages[code] || code;
}));
const contract = computed(() => detail.value?.contract || null);
const summary = computed(() => detail.value?.summary || contract.value?.summary || null);
const attachments = computed(() => detail.value?.attachments || []);
const receivables = computed(() => detail.value?.receivables || []);
const receipts = computed(() => detail.value?.receipts || []);
const allocations = computed(() => detail.value?.allocations || []);
const invoices = computed(() => detail.value?.invoices || []);
const events = computed(() => detail.value?.events || []);
const canEdit = computed(() => canWrite.value
  && contract.value
  && contractIsWritable(contract.value));
const canSubmit = computed(() => canWrite.value
  && verificationCanSubmit(contract.value));
const canDecide = computed(() => canWrite.value
  && verificationCanDecide(contract.value));
const showList = computed(() => !activeContractId.value && !formOpen.value);
const tabs = computed(() => [
  { key: 'overview', label: '合同信息' },
  { key: 'verification', label: '核验与附件', count: attachments.value.length },
  { key: 'receivables', label: '回款计划', count: receivables.value.length },
  { key: 'receipts', label: '到账与核销', count: receipts.value.length + allocations.value.length },
  { key: 'invoices', label: '发票', count: invoices.value.length },
  { key: 'audit', label: '变更记录', count: events.value.length },
]);
const unallocatedReceipts = computed(() => receipts.value.filter(receiptCanAllocate));
const filteredContractList = computed(() => {
  const keyword = listSearch.value.trim().toLocaleLowerCase('zh-CN');
  return contractList.value.filter((row) => {
    if (listStatus.value && row.status !== listStatus.value && row.verificationStatus !== listStatus.value) {
      return false;
    }
    if (!keyword) return true;
    return [
      row.contractNo,
      row.customer,
      row.projectNumber,
    ].some((value) => String(value || '').toLocaleLowerCase('zh-CN').includes(keyword));
  });
});
const contractBoardGroups = computed(() => {
  const groups = new Map();
  for (const row of filteredContractList.value) {
    const key = row.status || row.verificationStatus || 'UNKNOWN';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.entries()].map(([status, items]) => ({
    status,
    items,
    amountFen: items.some((item) => item.amountHidden || item.amountFen == null)
      ? null
      : items.reduce((total, item) => total + Number(item.amountFen || 0), 0),
  }));
});

function unwrap(payload) {
  return payload?.data && typeof payload.data === 'object'
    ? payload.data
    : payload || {};
}

function todayInput() {
  const date = new Date();
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 10);
}

function statusLabel(code) {
  const value = String(code || '').toUpperCase();
  const labels = {
    DRAFT: '草稿',
    ACTIVE: '履约中',
    RUNNING: '履约中',
    EXECUTING: '履约中',
    COMPLETED: '已完成',
    CLOSED: '已关闭',
    SUSPENDED: '已暂停',
    VOIDED: '已作废',
    EXPIRED: '已过期',
  };
  return labels[value] || code || '未设置';
}

function displayAmount(value) {
  return value == null ? '未填写' : moneyFen(value);
}

function partySourceLabel(source) {
  const labels = {
    local_customer_entity: '本地客户主体',
    customer_entity_binding: '客户稳定主体',
    crm_company: 'CRM 稳定公司',
    crm_account_company: 'CRM 账户下公司',
  };
  return labels[String(source || '')] || '签约主体';
}

function formatBytes(value) {
  const bytes = Number(value || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return '大小未知';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function setActionError(cause, fallback = '办理失败') {
  actionError.value = cause?.message || fallback;
  if (cause?.status === 403) {
    actionError.value = '当前岗位无权办理该合同动作。';
  }
}

function clearFormErrors() {
  for (const key of Object.keys(formErrors)) delete formErrors[key];
}

async function loadMe() {
  try {
    const payload = await optionalApi('/api/me', {});
    me.value = unwrap(payload);
  } catch {
    me.value = null;
  }
}

async function loadAccounts() {
  try {
    const payload = await optionalApi('/api/crm/accounts', []);
    const source = unwrap(payload);
    accounts.value = Array.isArray(source)
      ? source
      : Array.isArray(source.items)
        ? source.items
        : [];
  } catch {
    accounts.value = [];
  }
}

function currentContractPartyContext() {
  const id = String(contractForm.customerId || '').trim();
  const account = currentCustomerAccount.value;
  const kind = String(account?.kind || '').toLowerCase();
  return {
    customerId: !account || !['company', 'account'].includes(kind) ? id : '',
    companyId: kind === 'company' ? id : '',
    accountId: kind === 'account' ? id : '',
    projectCompanyId: '',
  };
}

function clearContractPartyPicker() {
  partyRequestSeq += 1;
  contractParties.value = [];
  selectedContractParty.value = null;
  partySearch.value = '';
  partyLoading.value = false;
  partyError.value = '';
  partyForbidden.value = false;
  partyDependencyCodes.value = [];
}

async function loadContractParties() {
  const requestSequence = ++partyRequestSeq;
  const context = currentContractPartyContext();
  const hasCustomer = Boolean(
    context.customerId || context.companyId || context.accountId,
  );
  partyError.value = '';
  partyForbidden.value = false;
  if (!hasCustomer) {
    contractParties.value = [];
    selectedContractParty.value = null;
    partyDependencyCodes.value = [];
    partyLoading.value = false;
    return;
  }

  partyLoading.value = true;
  try {
    const query = buildContractPartiesQuery({
      ...context,
      selectedEntityId: contractForm.entityId,
      q: partySearch.value.trim(),
      page: 1,
      pageSize: 50,
    });
    const payload = await apiGet(`/api/contract-parties${query ? `?${query}` : ''}`);
    if (requestSequence !== partyRequestSeq) return;
    const result = normalizeContractPartyResult(payload);
    contractParties.value = result.items;
    selectedContractParty.value = result.selected;
    partyDependencyCodes.value = result.dependencyCodes;
  } catch (cause) {
    if (requestSequence !== partyRequestSeq) return;
    contractParties.value = [];
    selectedContractParty.value = null;
    partyDependencyCodes.value = [];
    partyForbidden.value = Number(cause?.status || 0) === 403;
    partyError.value = partyForbidden.value
      ? '当前账号无权读取该客户的签约主体。'
      : cause?.message || '签约主体读取失败，请稍后重试。';
  } finally {
    if (requestSequence === partyRequestSeq) partyLoading.value = false;
  }
}

function chooseContractParty(party) {
  if (!party?.entityId) return;
  contractForm.entityId = String(party.entityId);
  selectedContractParty.value = party;
  formErrors.entityId = '';
}

async function loadList() {
  if (activeContractId.value) return;
  listLoading.value = true;
  listError.value = '';
  try {
    contractList.value = normalizeContractList(await apiGet('/api/finance/contracts'));
  } catch (cause) {
    contractList.value = [];
    listError.value = cause?.message || '合同列表读取失败';
  } finally {
    listLoading.value = false;
  }
}

async function loadGate() {
  gate.value = null;
  gateError.value = '';
  const projectId = contract.value?.projectId;
  if (!projectId) return;
  try {
    gate.value = normalizeGate(await apiGet(
      `/api/projects/${encodeURIComponent(projectId)}/implementation-gate`,
    ));
  } catch (cause) {
    gateError.value = cause?.message || '实施门禁读取失败';
  }
}

async function loadDetail(contractId = activeContractId.value) {
  if (!contractId) {
    detail.value = null;
    return null;
  }
  loading.value = true;
  error.value = '';
  errorCode.value = '';
  errorStatus.value = 0;
  try {
    const payload = await apiGet(`/api/contracts/${encodeURIComponent(contractId)}`);
    detail.value = normalizeContractDetail(payload);
    if (!detail.value.contract?.id) {
      throw Object.assign(new Error('合同详情返回为空'), {
        status: 502,
        code: 'EMPTY_CONTRACT_DETAIL',
      });
    }
    Object.assign(verificationForm, {
      signedAt: dateInput(detail.value.contract.signedAt),
      effectiveFrom: dateInput(detail.value.contract.effectiveFrom),
      effectiveTo: dateInput(detail.value.contract.effectiveTo),
      noExpiry: detail.value.contract.noExpiry,
      evidence: detail.value.contract.attachmentId
        ? `合同附件 ${detail.value.contract.attachmentId}`
        : '',
    });
    await loadGate();
    return detail.value;
  } catch (cause) {
    detail.value = null;
    error.value = cause?.status === 403
      ? '当前岗位无权查看该合同。'
      : cause?.message || '合同详情读取失败';
    errorCode.value = cause?.code || '';
    errorStatus.value = Number(cause?.status || 0);
    return null;
  } finally {
    loading.value = false;
  }
}

async function refreshAll() {
  if (activeContractId.value) return loadDetail();
  return loadList();
}

function resetContractForm(mode = 'create') {
  if (mode === 'create' && !canWrite.value) {
    actionError.value = '当前岗位只能查看合同；新建合同需要管理员或财务权限。';
    return;
  }
  clearFormErrors();
  formMode.value = mode;
  const source = mode === 'edit' ? contract.value : {
    projectId: props.projectId,
    projectNumber: props.projectNumber,
    opportunityId: props.opportunityId,
    customerId: props.customerId,
    customer: props.customerName,
    amountFen: null,
  };
  Object.assign(contractForm, contractToForm(source), {
    attachmentName: mode === 'edit'
      ? attachments.value.find((item) => item.fileId === contract.value?.attachmentId)?.originalName || ''
      : '',
  });
  clearContractPartyPicker();
  activePartyCustomerKey.value = String(contractForm.customerId || '');
  uploadState.value = '';
  actionError.value = '';
  actionNotice.value = '';
  formOpen.value = true;
  void loadContractParties();
}

function cancelContractForm() {
  formOpen.value = false;
  partyRequestSeq += 1;
  clearFormErrors();
  uploadState.value = '';
  partyLoading.value = false;
}

function chooseCustomer(event) {
  const id = String(event?.target?.value || '');
  const customerChanged = id !== activePartyCustomerKey.value;
  contractForm.customerId = id;
  const account = accounts.value.find((item) => String(item.id) === id);
  if (account) contractForm.customer = account.name || '';
  if (customerChanged) {
    activePartyCustomerKey.value = id;
    contractForm.entityId = '';
    clearContractPartyPicker();
    if (id) void loadContractParties();
  }
}

async function uploadContractFile(event) {
  const file = event?.target?.files?.[0];
  if (!file) return;
  formErrors.attachmentFileId = '';
  uploadState.value = `正在上传 ${file.name}`;
  const formData = new FormData();
  formData.append('file', file);
  formData.append('linkedType', 'contract');
  if (activeContractId.value) formData.append('linkedId', activeContractId.value);
  try {
    const response = await fetch('/api/files', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
      body: formData,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.ok === false) {
      const cause = new Error(payload.message || `附件上传失败（HTTP ${response.status}）`);
      cause.status = response.status;
      cause.code = payload.code || 'UPLOAD_FAILED';
      throw cause;
    }
    const fileId = payload.id || payload.fileId;
    if (!fileId) throw new Error('附件上传响应缺少文件 ID');
    contractForm.attachmentFileId = String(fileId);
    contractForm.attachmentName = payload.filename || file.name;
    uploadState.value = `已上传 ${contractForm.attachmentName}`;
  } catch (cause) {
    contractForm.attachmentFileId = '';
    contractForm.attachmentName = '';
    uploadState.value = '';
    formErrors.attachmentFileId = cause?.message || '附件上传失败';
  }
}

async function perform(scope, operation, successMessage = '已保存') {
  if (busyScope.value) return null;
  busyScope.value = scope;
  actionError.value = '';
  actionNotice.value = '';
  const key = operationKeys.get(scope);
  try {
    const result = await operation(key);
    operationKeys.settle(scope, null);
    actionNotice.value = result?.message || successMessage;
    await refreshAll();
    emit('changed', result);
    return result;
  } catch (cause) {
    operationKeys.settle(scope, cause);
    setActionError(cause);
    return null;
  } finally {
    busyScope.value = '';
  }
}

async function saveContract() {
  clearFormErrors();
  Object.assign(formErrors, validateContractForm(contractForm, {
    create: formMode.value === 'create',
  }));
  if (Object.keys(formErrors).length) return;
  const payload = buildContractPayload(contractForm, {
    create: formMode.value === 'create',
  });
  if (formMode.value === 'create') {
    const result = await perform('contract.create', (key) => apiPost('/api/finance/contracts', {
      ...payload,
      requestId: key,
    }), '合同草稿已保存');
    if (!result?.id) return;
    formOpen.value = false;
    activeContractId.value = String(result.id);
    emit('created', result);
    await loadDetail(result.id);
    return;
  }
  await perform('contract.update', (key) => api(
    `/api/contracts/${encodeURIComponent(contract.value.id)}`,
    {
      method: 'PATCH',
      body: {
        ...payload,
        expectedRevision: contract.value.revision,
        requestId: key,
      },
    },
  ), '合同变更已保存');
  formOpen.value = false;
}

async function submitVerification() {
  await perform('contract.submit', (key) => apiPost(
    `/api/contracts/${encodeURIComponent(contract.value.id)}/verification-drafts`,
    {
      expectedRevision: contract.value.revision,
      requestId: key,
    },
  ), '合同已提交核验');
}

async function verifyContract() {
  if (!verificationForm.evidence.trim()) {
    actionError.value = '核验必须提供附件或凭据。';
    return;
  }
  await perform('contract.verify', (key) => apiPost(
    `/api/contracts/${encodeURIComponent(contract.value.id)}/verify`,
    {
      evidence: verificationForm.evidence.trim(),
      attachmentId: contract.value.attachmentId,
      signedAt: verificationForm.signedAt || null,
      effectiveFrom: verificationForm.effectiveFrom || null,
      effectiveTo: verificationForm.noExpiry ? null : (verificationForm.effectiveTo || null),
      noExpiry: verificationForm.noExpiry,
      entityId: contract.value.entityId,
      expectedRevision: contract.value.revision,
      requestId: key,
    },
  ), '合同核验已通过');
}

async function rejectVerification() {
  if (!rejectionForm.reason.trim()) {
    actionError.value = '驳回必须填写原因。';
    return;
  }
  const result = await perform('contract.reject', (key) => apiPost(
    `/api/contracts/${encodeURIComponent(contract.value.id)}/reject`,
    {
      reason: rejectionForm.reason.trim(),
      expectedRevision: contract.value.revision,
      requestId: key,
    },
  ), '合同已驳回补正');
  if (result) {
    rejectionOpen.value = false;
    rejectionForm.reason = '';
  }
}

async function addReceivable() {
  const amountFen = yuanInputToFen(receivableForm.amountYuan);
  if (amountFen == null || amountFen <= 0) {
    actionError.value = '应收金额必须大于 0。';
    return;
  }
  const result = await perform('receivable.create', (key) => apiPost('/api/finance/receivables', {
    contractId: contract.value.id,
    seq: Number(receivableForm.seq || 1),
    condition: receivableForm.condition.trim(),
    amountYuan: amountFen / 100,
    dueDate: receivableForm.dueDate || null,
    requestId: key,
  }), '应收节点已登记');
  if (result) {
    receivableOpen.value = false;
    Object.assign(receivableForm, { seq: '1', condition: '', amountYuan: '', dueDate: '' });
  }
}

function openReceipt() {
  Object.assign(receiptForm, {
    amountYuan: '',
    receivedDate: todayInput(),
    payer: '',
    evidence: '',
  });
  receiptPreview.value = null;
  receiptOpen.value = true;
}

async function previewReceiptDraft() {
  const amountFen = yuanInputToFen(receiptForm.amountYuan);
  if (amountFen == null || amountFen <= 0) {
    actionError.value = '到账金额必须大于 0。';
    return;
  }
  busyScope.value = 'receipt.preview';
  actionError.value = '';
  try {
    const payload = unwrap(await apiPost('/api/finance/receipts/preview', {
      contractId: contract.value.id,
      amountYuan: amountFen / 100,
    }));
    receiptPreview.value = payload;
    if (payload.allowed === false) {
      actionError.value = payload.blockers?.map((item) => item.message).join('；') || '到账预检未通过';
    }
  } catch (cause) {
    setActionError(cause, '到账预览失败');
    receiptPreview.value = null;
  } finally {
    busyScope.value = '';
  }
}

async function commitReceipt() {
  if (!receiptPreview.value?.allowed) {
    actionError.value = '请先完成并确认到账预览。';
    return;
  }
  if (!receiptForm.evidence.trim()) {
    actionError.value = '确认到账必须填写流水或凭据。';
    return;
  }
  const result = await perform('receipt.create', (key) => apiPost('/api/finance/receipts', {
    contractId: contract.value.id,
    amountYuan: Number(receiptForm.amountYuan),
    receivedDate: receiptForm.receivedDate || todayInput(),
    payer: receiptForm.payer.trim(),
    evidence: receiptForm.evidence.trim(),
    requestId: key,
  }), '到账记录已确认');
  if (!result) return;
  receiptOpen.value = false;
  const receiptId = result.id || result.receiptId;
  const created = receipts.value.find((item) => String(item.id) === String(receiptId));
  openAllocation(created || {
    id: receiptId,
    amount_fen: result.amount_fen,
    unallocated_fen: result.remaining_fen || result.amount_fen,
  });
}

function openAllocation(receipt, receivable = null) {
  if (!receipt?.id) return;
  allocationForm.receiptId = String(receipt.id);
  allocationForm.receivableId = receivable?.id ? String(receivable.id) : '';
  allocationForm.amountYuan = '';
  allocationPreview.value = null;
  allocationOpen.value = true;
}

async function previewAllocationDraft() {
  const amountFen = yuanInputToFen(allocationForm.amountYuan);
  if (amountFen == null || amountFen <= 0) {
    actionError.value = '核销金额必须大于 0。';
    return;
  }
  if (!allocationForm.receiptId || !allocationForm.receivableId) {
    actionError.value = '请选择到账记录和应收节点。';
    return;
  }
  busyScope.value = 'allocation.preview';
  actionError.value = '';
  try {
    const payload = unwrap(await apiPost('/api/finance/allocations/preview', {
      receiptId: allocationForm.receiptId,
      receivableId: allocationForm.receivableId,
      amountYuan: amountFen / 100,
    }));
    allocationPreview.value = payload;
    if (payload.allowed === false) {
      actionError.value = payload.blockers?.map((item) => item.message).join('；') || '核销预检未通过';
    }
  } catch (cause) {
    setActionError(cause, '核销预览失败');
    allocationPreview.value = null;
  } finally {
    busyScope.value = '';
  }
}

async function commitAllocation() {
  if (!allocationPreview.value?.allowed) {
    actionError.value = '请先完成并确认核销预览。';
    return;
  }
  const result = await perform('allocation.create', (key) => apiPost('/api/finance/allocations', {
    receiptId: allocationForm.receiptId,
    receivableId: allocationForm.receivableId,
    amountYuan: Number(allocationForm.amountYuan),
    requestId: key,
  }), '核销已登记');
  if (result) {
    allocationOpen.value = false;
    allocationPreview.value = null;
  }
}

async function addInvoice() {
  const amountFen = yuanInputToFen(invoiceForm.amountYuan);
  if (amountFen == null || amountFen <= 0) {
    actionError.value = '发票金额必须大于 0。';
    return;
  }
  if (!invoiceForm.invoiceNo.trim() || !invoiceForm.evidence.trim()) {
    actionError.value = '请填写发票号和登记凭据。';
    return;
  }
  const result = await perform('invoice.create', (key) => apiPost('/api/finance/invoices', {
    contractId: contract.value.id,
    receivableId: invoiceForm.receivableId || null,
    invoiceNo: invoiceForm.invoiceNo.trim(),
    amountYuan: amountFen / 100,
    date: invoiceForm.date || todayInput(),
    evidence: invoiceForm.evidence.trim(),
    requestId: key,
  }), '发票已登记');
  if (result) {
    invoiceOpen.value = false;
    Object.assign(invoiceForm, {
      receivableId: '',
      invoiceNo: '',
      amountYuan: '',
      date: todayInput(),
      evidence: '',
    });
  }
}

function openListItem(row) {
  activeContractId.value = row.id;
  emit('select', row);
  loadDetail(row.id);
}

function backToList() {
  activeContractId.value = '';
  detail.value = null;
  gate.value = null;
  actionError.value = '';
  actionNotice.value = '';
  loadList();
}

watch(
  () => props.contractId,
  (value) => {
    const id = String(value || '');
    if (!id || id === activeContractId.value) return;
    activeContractId.value = id;
    loadDetail(id);
  },
);

watch(
  () => props.createMode,
  (value) => {
    if (value) resetContractForm('create');
  },
);

onMounted(async () => {
  await Promise.all([loadMe(), loadAccounts()]);
  if (props.createMode) {
    resetContractForm('create');
  } else if (activeContractId.value) {
    await loadDetail();
  } else if (props.initialContract?.id) {
    activeContractId.value = String(props.initialContract.id);
    await loadDetail();
  } else {
    await loadList();
  }
});
</script>

<template>
  <section class="cop-shell" :class="{ 'is-mobile': mobile }">
    <header class="cop-head">
      <div>
        <p class="cop-eyebrow">CONTRACT OPERATIONS</p>
        <h3>{{ showList ? '合同台账' : contract?.contractNo || '合同办理' }}</h3>
        <p v-if="showList">选择合同后办理核验、回款和核销。</p>
        <p v-else-if="contract">{{ contract.customer || '未关联客户' }} · 修订 {{ contract.revision }}</p>
      </div>
      <div class="cop-head-actions">
        <button class="button secondary" type="button" :disabled="loading || listLoading" @click="refreshAll">
          <AppIcon name="refresh" :size="16" /> 刷新
        </button>
        <button v-if="canWrite && showList" class="button primary" type="button" @click="resetContractForm('create')">
          <AppIcon name="plus" :size="16" /> 新建合同
        </button>
        <button v-if="!showList" class="button secondary" type="button" @click="backToList">返回台账</button>
        <button v-if="mobile && !showList" class="button secondary" type="button" @click="emit('close')">关闭</button>
      </div>
    </header>

    <div v-if="actionNotice" class="cop-alert success" role="status">{{ actionNotice }}</div>
    <div v-if="actionError" class="cop-alert error" role="alert">{{ actionError }}</div>

    <main v-if="showList" class="cop-list">
      <div class="cop-list-toolbar">
        <label class="cop-search">
          <AppIcon name="search" :size="16" />
          <input v-model="listSearch" type="search" placeholder="搜索合同号、客户或项目编号" />
        </label>
        <select v-model="listStatus" aria-label="合同状态筛选">
          <option value="">全部状态</option>
          <option value="DRAFT">草稿</option>
          <option value="PENDING_REVIEW">待核验</option>
          <option value="VERIFIED">已核验</option>
          <option value="REJECTED">已驳回</option>
          <option value="ACTIVE">履约中</option>
          <option value="EXPIRED">已过期</option>
          <option value="VOIDED">已作废</option>
        </select>
        <div class="cop-view-toggle" role="group" aria-label="合同视图">
          <button type="button" :class="{ active: listView === 'list' }" @click="listView = 'list'">列表</button>
          <button type="button" :class="{ active: listView === 'board' }" @click="listView = 'board'">看板</button>
        </div>
      </div>
      <StateBlock v-if="listLoading" tone="loading" title="正在读取合同台账" />
      <StateBlock
        v-else-if="listError"
        tone="error"
        title="合同台账读取失败"
        :description="listError"
        action-label="重试"
        @action="loadList"
      />
      <StateBlock
        v-else-if="!contractList.length"
        title="暂无合同"
        description="合同草稿创建后会显示在这里。"
      />
      <StateBlock
        v-else-if="!filteredContractList.length"
        title="当前筛选无合同"
        description="调整搜索或状态筛选后重试。"
      />
      <div v-else-if="listView === 'list'" class="cop-list-grid" role="list">
        <article v-for="row in filteredContractList" :key="row.id" class="cop-list-card" role="listitem">
          <div class="cop-list-main">
            <div class="cop-list-title">
              <span class="cop-doc-mark"><AppIcon name="contract" :size="18" /></span>
              <div>
                <h4>{{ row.contractNo || '未编号合同' }}</h4>
                <p>{{ row.customer || '未关联客户' }} · {{ row.projectNumber || '无关联项目' }}</p>
              </div>
            </div>
            <div class="cop-list-meta">
              <StatusPill :tone="contractTone(row.verificationStatus)">
                {{ contractStatusLabel(row.verificationStatus) }}
              </StatusPill>
              <span>{{ statusLabel(row.status) }}</span>
              <strong>{{ row.amountHidden || row.amountFen == null ? '金额不可见' : displayAmount(row.amountFen) }}</strong>
            </div>
          </div>
          <button class="button primary" type="button" @click="openListItem(row)">查看详情</button>
        </article>
      </div>
      <div v-else class="cop-board" aria-label="合同履约看板">
        <section v-for="group in contractBoardGroups" :key="group.status" class="cop-board-column">
          <header>
            <div>
              <strong>{{ statusLabel(group.status) }}</strong>
              <small>{{ group.items.length }} 份</small>
            </div>
            <span>{{ group.amountFen == null ? '金额含隐藏项' : displayAmount(group.amountFen) }}</span>
          </header>
          <button
            v-for="row in group.items"
            :key="row.id"
            class="cop-board-card"
            type="button"
            @click="openListItem(row)"
          >
            <b>{{ row.contractNo || '未编号合同' }}</b>
            <span>{{ row.customer || '未关联客户' }}</span>
            <small>{{ contractStatusLabel(row.verificationStatus) }} · {{ displayAmount(row.amountFen) }}</small>
          </button>
        </section>
      </div>
    </main>

    <main v-else class="cop-detail">
      <StateBlock v-if="loading" tone="loading" title="正在读取合同详情" />
      <StateBlock
        v-else-if="errorStatus === 403"
        tone="error"
        title="无权限查看合同"
        :description="error"
      />
      <StateBlock
        v-else-if="error"
        tone="error"
        title="合同详情读取失败"
        :description="error"
        action-label="重试"
        @action="loadDetail()"
      />
      <template v-else-if="contract">
        <div v-if="detail.partial" class="cop-alert warning">
          部分台账读取失败。可读数据已保留，缺失项不会显示成零。
        </div>

        <section class="cop-hero">
          <div class="cop-hero-main">
            <div class="cop-status-row">
              <StatusPill :tone="contractTone(contract.verificationStatus)">
                核验 · {{ contractStatusLabel(contract.verificationStatus) }}
              </StatusPill>
              <StatusPill :tone="contractTone(contract.status)">
                履约 · {{ statusLabel(contract.status) }}
              </StatusPill>
            </div>
            <h2>{{ contract.customer || '未关联客户' }}</h2>
            <p>{{ contract.projectNumber || '未关联项目' }} · {{ contract.contractNo }}</p>
          </div>
          <div class="cop-hero-amount">
            <small>合同金额</small>
            <strong>{{ contract.amountHidden || contract.amountFen == null ? '金额不可见' : displayAmount(contract.amountFen) }}</strong>
            <span>修订 {{ contract.revision }}</span>
          </div>
          <div class="cop-hero-actions">
            <button v-if="canEdit" class="button secondary" type="button" @click="resetContractForm('edit')">
              <AppIcon name="edit" :size="15" /> 编辑
            </button>
          </div>
        </section>

        <section class="cop-summary-grid" aria-label="合同财务摘要">
          <article><small>应收计划</small><strong>{{ displayAmount(summary?.receivableFen) }}</strong></article>
          <article><small>应收余额</small><strong>{{ displayAmount(summary?.remainingFen) }}</strong></article>
          <article><small>确认到账</small><strong>{{ displayAmount(summary?.receiptsFen) }}</strong></article>
          <article><small>已核销</small><strong>{{ displayAmount(summary?.settledFen) }}</strong></article>
          <article><small>未分配到账</small><strong>{{ displayAmount(summary?.unallocatedFen) }}</strong></article>
        </section>

        <nav class="cop-tabs" aria-label="合同详情页签">
          <button
            v-for="tab in tabs"
            :key="tab.key"
            type="button"
            :class="{ active: activeTab === tab.key }"
            @click="activeTab = tab.key"
          >
            {{ tab.label }}
            <span v-if="tab.count != null">{{ tab.count }}</span>
          </button>
        </nav>

        <section v-if="activeTab === 'overview'" class="cop-tab-panel">
          <div class="cop-section-head">
            <div><h3>合同资料</h3><p>核验状态与履约状态独立维护。</p></div>
            <button v-if="canEdit" class="text-button" type="button" @click="resetContractForm('edit')">编辑资料</button>
          </div>
          <dl class="cop-details">
            <div><dt>合同编号</dt><dd>{{ contract.contractNo || '未填写' }}</dd></div>
            <div><dt>客户</dt><dd>{{ contract.customer || '未填写' }}</dd></div>
            <div><dt>签约主体</dt><dd>{{ contract.entityName || (contract.entityId ? '已关联' : '未填写') }}</dd></div>
            <div><dt>项目</dt><dd>{{ contract.projectNumber || (contract.projectId ? '已关联项目' : '未关联') }}</dd></div>
            <div><dt>商机</dt><dd>{{ contract.opportunityName || (contract.opportunityId ? '已关联商机' : '未关联') }}</dd></div>
            <div><dt>签署日期</dt><dd>{{ dateOnly(contract.signedAt) }}</dd></div>
            <div><dt>生效期间</dt><dd>{{ dateOnly(contract.effectiveFrom) }} 至 {{ contract.noExpiry ? '长期' : dateOnly(contract.effectiveTo) }}</dd></div>
            <div><dt>税务口径</dt><dd>{{ contract.taxMode || '未填写' }}</dd></div>
            <div class="wide"><dt>合同条款</dt><dd class="pre-wrap">{{ contract.terms || '未填写' }}</dd></div>
          </dl>
          <div class="cop-gate-card" :class="{ ok: gate?.allowed, blocked: gate && !gate.allowed, unknown: !gate }">
            <div>
              <small>实施门禁</small>
              <h4>{{ gate?.allowed ? '合同满足当前启动检查' : gate ? '合同暂不能启动实施' : '尚未取得门禁结果' }}</h4>
              <p v-if="gateError">{{ gateError }}</p>
              <p v-else-if="!contract.projectId">关联项目后可检查实施启动条件。</p>
              <ul v-else-if="gate?.blockers?.length">
                <li v-for="blocker in gate.blockers" :key="`${blocker.code}-${blocker.message}`">
                  {{ blocker.message || blocker.code }}
                </li>
              </ul>
            </div>
            <StatusPill :tone="gate?.allowed ? 'green' : gate ? 'warning' : 'neutral'">
              {{ gate?.allowed ? '可启动' : gate ? '有阻断' : '待检查' }}
            </StatusPill>
          </div>
        </section>

        <section v-else-if="activeTab === 'verification'" class="cop-tab-panel">
          <div class="cop-section-head">
            <div><h3>核验与附件版本</h3><p>缺附件不能提交，已核验内容变更会重新进入核验。</p></div>
            <button
              v-if="canSubmit"
              class="button primary"
              type="button"
              :disabled="Boolean(busyScope)"
              @click="submitVerification"
            >
              提交核验
            </button>
          </div>

          <div v-if="!attachments.length" class="cop-empty">
            当前没有可读附件版本。新建合同必须绑定真实附件。
          </div>
          <div v-else class="cop-version-list">
            <article v-for="attachment in attachments" :key="attachment.id">
              <div class="cop-version-mark">V{{ attachment.version }}</div>
              <div>
                <strong>{{ attachment.originalName }}</strong>
                <p>{{ formatBytes(attachment.size) }} · {{ attachment.mime || '未知格式' }}</p>
                <small>{{ attachment.changeReason || '附件版本' }} · {{ dateTime(attachment.attachedAt) }}</small>
              </div>
              <StatusPill :tone="contractTone(attachment.status)">{{ contractStatusLabel(attachment.status) }}</StatusPill>
              <a
                v-if="attachment.fileId"
                class="text-button"
                :href="`/api/files/${encodeURIComponent(attachment.fileId)}/download`"
                target="_blank"
                rel="noopener"
              >下载</a>
            </article>
          </div>

          <div v-if="canDecide" class="cop-decision-grid">
            <form class="cop-form-card" @submit.prevent="verifyContract">
              <h4>核验通过</h4>
              <p>填写签署与生效信息。附件凭证沿用当前合同版本。</p>
              <label>签署日期<input v-model="verificationForm.signedAt" type="date" /></label>
              <div class="cop-field-row">
                <label>生效日期<input v-model="verificationForm.effectiveFrom" type="date" /></label>
                <label>到期日期<input v-model="verificationForm.effectiveTo" type="date" :disabled="verificationForm.noExpiry" /></label>
              </div>
              <label class="cop-check"><input v-model="verificationForm.noExpiry" type="checkbox" /> 长期有效</label>
              <label>核验凭据<textarea v-model="verificationForm.evidence" rows="3" required /></label>
              <button class="button primary" type="submit" :disabled="Boolean(busyScope)">确认核验通过</button>
            </form>
            <form class="cop-form-card" @submit.prevent="rejectionOpen = true">
              <h4>退回补正</h4>
              <p>退回应写明原因，合同会保留旧核验记录并要求重新提交。</p>
              <button class="button secondary" type="submit">办理驳回</button>
            </form>
          </div>
          <div v-else-if="contract.verificationStatus === 'VERIFIED'" class="cop-alert success">
            合同已于 {{ dateTime(contract.verifiedAt) }} 由 {{ contract.verifiedBy || '财务' }} 核验。
          </div>
        </section>

        <section v-else-if="activeTab === 'receivables'" class="cop-tab-panel">
          <div class="cop-section-head">
            <div><h3>应收节点</h3><p>按节点跟踪应收、已核销和剩余金额。</p></div>
            <button v-if="canWrite" class="button primary" type="button" @click="receivableOpen = true">新增应收</button>
          </div>
          <StateBlock
            v-if="!receivables.length"
            title="暂无应收计划"
            description="合同可以分多期登记应收节点。"
          />
          <div v-else class="cop-finance-table">
            <div class="cop-finance-head">
              <span>节点</span><span>应收</span><span>已核销</span><span>剩余</span><span>到期</span><span>操作</span>
            </div>
            <article v-for="row in receivables" :key="row.id">
              <span><b>{{ row.condition || `第 ${row.seq || 1} 期` }}</b><small>{{ row.id }}</small></span>
              <span data-label="应收">{{ displayAmount(row.amount_fen) }}</span>
              <span data-label="已核销">{{ displayAmount(row.settled_fen) }}</span>
              <span data-label="剩余">{{ displayAmount(receivableRemaining(row)) }}</span>
              <span data-label="到期">{{ dateOnly(row.due_date) }}</span>
              <button
                v-if="canWrite && unallocatedReceipts.length && Number(receivableRemaining(row) || 0) > 0"
                class="text-button"
                type="button"
                @click="openAllocation(unallocatedReceipts[0], row)"
              >办理核销</button>
              <span v-else>—</span>
            </article>
          </div>
        </section>

        <section v-else-if="activeTab === 'receipts'" class="cop-tab-panel">
          <div class="cop-section-head">
            <div><h3>到账与核销</h3><p>先确认到账，再分配到应收节点。重复确认只会回放原结果。</p></div>
            <button v-if="canWrite" class="button primary" type="button" @click="openReceipt">登记到账</button>
          </div>
          <div class="cop-subsection">
            <h4>到账记录</h4>
            <StateBlock v-if="!receipts.length" title="暂无到账记录" description="财务确认后会显示凭据和可分配余额。" />
            <div v-else class="cop-record-list">
              <article v-for="row in receipts" :key="row.id">
                <div>
                  <strong>{{ displayAmount(row.amount_fen) }}</strong>
                  <p>{{ row.payer || '付款方未填写' }} · {{ dateOnly(row.received_date) }}</p>
                  <small>未分配 {{ displayAmount(row.unallocated_fen) }} · {{ row.evidence || '凭据已登记' }}</small>
                </div>
                <StatusPill :tone="Number(row.unallocated_fen || 0) > 0 ? 'warning' : 'green'">
                  {{ Number(row.unallocated_fen || 0) > 0 ? '待分配' : '已分配' }}
                </StatusPill>
                <button
                  v-if="canWrite && Number(row.unallocated_fen || 0) > 0"
                  class="button secondary"
                  type="button"
                  @click="openAllocation(row)"
                >办理核销</button>
              </article>
            </div>
          </div>
          <div class="cop-subsection">
            <h4>核销记录</h4>
            <StateBlock v-if="!allocations.length" title="暂无核销记录" description="到账分配后，这里保留金额与操作人。" />
            <div v-else class="cop-record-list">
              <article v-for="row in allocations" :key="row.id">
                <div>
                  <strong>{{ displayAmount(row.amount_fen) }}</strong>
                  <p>{{ row.by_user || row.byUser || '财务' }} · {{ dateTime(row.created_at) }}</p>
                  <small>{{ row.receipt_id }} → {{ row.receivable_id }}</small>
                </div>
              </article>
            </div>
          </div>
        </section>

        <section v-else-if="activeTab === 'invoices'" class="cop-tab-panel">
          <div class="cop-section-head">
            <div><h3>发票登记</h3><p>仅登记发票和关联应收，不调用税务开票。</p></div>
            <button v-if="canWrite" class="button primary" type="button" @click="invoiceOpen = true">登记发票</button>
          </div>
          <StateBlock v-if="!invoices.length" title="暂无发票记录" description="发票登记后可按应收节点核对。" />
          <div v-else class="cop-record-list">
            <article v-for="row in invoices" :key="row.id">
              <div>
                <strong>{{ row.invoice_no || '未填写发票号' }}</strong>
                <p>{{ displayAmount(row.amount_fen) }} · {{ dateOnly(row.date) }}</p>
                <small>{{ row.evidence || '无凭据摘要' }}</small>
              </div>
            </article>
          </div>
        </section>

        <section v-else class="cop-tab-panel">
          <div class="cop-section-head">
            <div><h3>变更记录</h3><p>记录操作人、状态、版本和字段差异。</p></div>
          </div>
          <StateBlock v-if="!events.length" title="暂无变更记录" description="后续办理会在此保留审计链。" />
          <ol v-else class="cop-timeline">
            <li v-for="event in events" :key="event.id">
              <span></span>
              <div>
                <strong>{{ eventLabel(event) }}</strong>
                <p>
                  {{ event.actorName || personName(event.actorUserid || event.actor_userid) }}
                  · {{ dateTime(event.createdAt || event.created_at) }}
                  · 修订 {{ event.revision }}
                </p>
                <pre v-if="event.payload && Object.keys(event.payload).length">{{ JSON.stringify(event.payload, null, 2) }}</pre>
              </div>
            </li>
          </ol>
        </section>
      </template>
    </main>

    <div v-if="formOpen" class="cop-overlay" role="presentation" @click.self="cancelContractForm">
      <form class="cop-dialog cop-form-dialog" role="dialog" aria-modal="true" @submit.prevent="saveContract">
        <header>
          <div>
            <p class="cop-eyebrow">{{ formMode === 'create' ? 'NEW CONTRACT' : 'EDIT CONTRACT' }}</p>
            <h3>{{ formMode === 'create' ? '新建合同草稿' : '编辑合同资料' }}</h3>
          </div>
          <button class="icon-button" type="button" aria-label="关闭" @click="cancelContractForm">×</button>
        </header>
        <div class="cop-form-grid">
          <label>
            合同编号
            <input v-model="contractForm.contractNo" required placeholder="例如 HT-26-001" />
            <small v-if="formErrors.contractNo" class="field-error">{{ formErrors.contractNo }}</small>
          </label>
          <label>
            关联客户
            <select v-model="contractForm.customerId" @change="chooseCustomer">
              <option value="">不关联客户账户</option>
              <option v-for="account in accounts" :key="account.id" :value="String(account.id)">
                {{ account.name }}
              </option>
            </select>
            <input v-model="contractForm.customer" required placeholder="客户名称（可直接填写）" />
            <small v-if="formErrors.customer" class="field-error">{{ formErrors.customer }}</small>
          </label>
          <div class="cop-party-field wide">
            <div class="cop-party-heading">
              <div>
                <strong>客户签约主体</strong>
                <small>按稳定 ID 选择。切换客户会清空原主体，系统不会按名称代选。</small>
              </div>
              <button
                class="text-button"
                type="button"
                :disabled="partyLoading || !contractForm.customerId"
                @click="loadContractParties"
              >刷新主体</button>
            </div>
            <div class="cop-party-search">
              <AppIcon name="search" :size="16" />
              <input
                v-model="partySearch"
                type="search"
                :disabled="!contractForm.customerId"
                placeholder="搜索主体名称、信用代码或稳定 ID"
                aria-label="搜索客户签约主体"
                @keydown.enter.prevent="loadContractParties"
              />
              <button
                class="button secondary"
                type="button"
                :disabled="partyLoading || !contractForm.customerId"
                @click="loadContractParties"
              >搜索</button>
            </div>
            <div class="cop-party-selection" :class="{ empty: !contractForm.entityId }">
              <div>
                <small>已选择</small>
                <strong>{{ selectedPartyLabel }}</strong>
                <span v-if="selectedContractParty?.customerName">
                  客户 {{ selectedContractParty.customerName }}
                </span>
              </div>
              <StatusPill v-if="selectedContractParty" :tone="selectedContractParty.gateCompatible ? 'green' : 'warning'">
                {{ selectedContractParty.gateCompatible ? '可用于项目门禁' : '仅合同备案' }}
              </StatusPill>
            </div>
            <div v-if="!contractForm.customerId" class="cop-party-state">
              先在左侧关联一个客户账户，再选择该客户的签约主体。
            </div>
            <div v-else-if="partyLoading" class="cop-party-state loading">正在读取可授权主体…</div>
            <div v-else-if="partyError" class="cop-party-state error">
              {{ partyError }}
              <button v-if="!partyForbidden" class="text-button" type="button" @click="loadContractParties">重试</button>
            </div>
            <div v-else-if="!contractParties.length" class="cop-party-state">
              当前客户没有返回可授权的签约主体。请先维护本地主体或稳定公司/账户关联。
            </div>
            <div v-else class="cop-party-options" role="listbox" aria-label="可用签约主体">
              <button
                v-for="party in contractParties"
                :key="party.entityId"
                class="cop-party-option"
                :class="{ selected: party.entityId === contractForm.entityId }"
                type="button"
                role="option"
                :aria-selected="party.entityId === contractForm.entityId"
                @click="chooseContractParty(party)"
              >
                <span class="cop-party-option-mark">{{ party.fullName.slice(0, 1) }}</span>
                <span class="cop-party-option-main">
                  <strong>{{ party.fullName }}</strong>
                  <small>{{ party.creditCode || '统一社会信用代码未登记' }}</small>
                  <small>{{ partySourceLabel(party.identitySource) }} · 客户 {{ party.customerName || '未命名' }}</small>
                </span>
                <span class="cop-party-option-side">
                  <StatusPill :tone="party.gateCompatible ? 'green' : 'warning'">
                    {{ party.gateCompatible ? '门禁可核验' : '需关联稳定公司' }}
                  </StatusPill>
                </span>
              </button>
            </div>
            <ul v-if="partyDependencyMessages.length" class="cop-party-dependencies">
              <li v-for="message in partyDependencyMessages" :key="message">{{ message }}</li>
            </ul>
            <small v-if="formErrors.entityId" class="field-error">{{ formErrors.entityId }}</small>
          </div>
          <label>
            合同金额（元）
            <input v-model="contractForm.amountYuan" inputmode="decimal" placeholder="0.00" />
            <small v-if="formErrors.amountYuan" class="field-error">{{ formErrors.amountYuan }}</small>
          </label>
          <label>
            关联项目 ID
            <input v-model="contractForm.projectId" placeholder="可选，用于实施门禁" />
          </label>
          <label>
            项目编号
            <input v-model="contractForm.projectNumber" placeholder="可自动带入" />
          </label>
          <label>
            关联商机 ID
            <input v-model="contractForm.opportunityId" placeholder="可选" />
          </label>
          <label>
            税务口径
            <select v-model="contractForm.taxMode">
              <option value="">未设置</option>
              <option value="INCLUSIVE">含税</option>
              <option value="EXCLUSIVE">不含税</option>
            </select>
          </label>
          <label class="wide">
            合同附件
            <input type="file" accept=".pdf,.doc,.docx,.png,.jpg,.jpeg" @change="uploadContractFile" />
            <span v-if="uploadState" class="file-state">{{ uploadState }}</span>
            <span v-else-if="contractForm.attachmentName" class="file-state">{{ contractForm.attachmentName }}</span>
            <small v-if="formErrors.attachmentFileId" class="field-error">{{ formErrors.attachmentFileId }}</small>
          </label>
          <label class="wide">
            合同条款
            <textarea v-model="contractForm.terms" rows="5" placeholder="交付、验收、违约与变更条款摘要" />
          </label>
        </div>
        <div class="cop-dialog-note">
          新建后先进入草稿。附件、主体和版本会随合同保留。提交核验前不会启动实施。
        </div>
        <footer>
          <button class="button secondary" type="button" :disabled="Boolean(busyScope)" @click="cancelContractForm">取消</button>
          <button class="button primary" type="submit" :disabled="Boolean(busyScope) || uploadState.startsWith('正在上传')">
            {{ busyScope ? '正在保存' : '保存合同' }}
          </button>
        </footer>
      </form>
    </div>

    <div v-if="receivableOpen" class="cop-overlay" @click.self="receivableOpen = false">
      <form class="cop-dialog" @submit.prevent="addReceivable">
        <header><h3>新增应收节点</h3><button class="icon-button" type="button" @click="receivableOpen = false">×</button></header>
        <div class="cop-form-grid">
          <label>期次<input v-model="receivableForm.seq" type="number" min="1" /></label>
          <label>到期日期<input v-model="receivableForm.dueDate" type="date" /></label>
          <label>金额（元）<input v-model="receivableForm.amountYuan" inputmode="decimal" required /></label>
          <label class="wide">节点说明<input v-model="receivableForm.condition" placeholder="例如 预付款、验收款" /></label>
        </div>
        <footer>
          <button class="button secondary" type="button" @click="receivableOpen = false">取消</button>
          <button class="button primary" type="submit" :disabled="Boolean(busyScope)">保存应收</button>
        </footer>
      </form>
    </div>

    <div v-if="receiptOpen" class="cop-overlay" @click.self="receiptOpen = false">
      <form class="cop-dialog" @submit.prevent="commitReceipt">
        <header><h3>登记到账</h3><button class="icon-button" type="button" @click="receiptOpen = false">×</button></header>
        <div class="cop-form-grid">
          <label>到账金额（元）<input v-model="receiptForm.amountYuan" inputmode="decimal" required @input="receiptPreview = null" /></label>
          <label>到账日期<input v-model="receiptForm.receivedDate" type="date" /></label>
          <label>付款方<input v-model="receiptForm.payer" /></label>
          <label>流水/凭据<textarea v-model="receiptForm.evidence" rows="3" required /></label>
        </div>
        <div v-if="receiptPreview" class="cop-preview-box">
          <strong>{{ receiptPreview.allowed ? '预览通过' : '预览有阻断' }}</strong>
          <p>新增到账 {{ displayAmount(receiptPreview.preview?.amountFen) }}，到账后未分配 {{ displayAmount(receiptPreview.preview?.unallocatedAfterFen) }}。</p>
          <ul v-if="receiptPreview.blockers?.length">
            <li v-for="blocker in receiptPreview.blockers" :key="blocker.code">{{ blocker.message }}</li>
          </ul>
        </div>
        <footer>
          <button class="button secondary" type="button" :disabled="Boolean(busyScope)" @click="previewReceiptDraft">先预检</button>
          <button class="button primary" type="submit" :disabled="Boolean(busyScope) || !receiptPreview?.allowed">确认到账</button>
        </footer>
      </form>
    </div>

    <div v-if="allocationOpen" class="cop-overlay" @click.self="allocationOpen = false">
      <form class="cop-dialog" @submit.prevent="commitAllocation">
        <header><h3>核销到账</h3><button class="icon-button" type="button" @click="allocationOpen = false">×</button></header>
        <div class="cop-form-grid">
          <label>
            到账记录
            <select v-model="allocationForm.receiptId" @change="allocationPreview = null">
              <option v-for="row in unallocatedReceipts" :key="row.id" :value="String(row.id)">
                {{ displayAmount(row.amount_fen) }} · 可分配 {{ displayAmount(row.unallocated_fen) }}
              </option>
            </select>
          </label>
          <label>
            应收节点
            <select v-model="allocationForm.receivableId" @change="allocationPreview = null">
              <option value="">请选择</option>
              <option v-for="row in receivables" :key="row.id" :value="String(row.id)">
                {{ row.condition || `第 ${row.seq || 1} 期` }} · 剩余 {{ displayAmount(receivableRemaining(row)) }}
              </option>
            </select>
          </label>
          <label class="wide">核销金额（元）<input v-model="allocationForm.amountYuan" inputmode="decimal" required @input="allocationPreview = null" /></label>
        </div>
        <div v-if="allocationPreview" class="cop-preview-box">
          <strong>{{ allocationPreview.allowed ? '预览通过' : '预览有阻断' }}</strong>
          <p>核销后，到账余额 {{ displayAmount(allocationPreview.preview?.receiptRemainingAfterFen) }}，应收余额 {{ displayAmount(allocationPreview.preview?.receivableRemainingAfterFen) }}。</p>
          <ul v-if="allocationPreview.blockers?.length">
            <li v-for="blocker in allocationPreview.blockers" :key="blocker.code">{{ blocker.message }}</li>
          </ul>
        </div>
        <footer>
          <button class="button secondary" type="button" :disabled="Boolean(busyScope)" @click="previewAllocationDraft">先预检</button>
          <button class="button primary" type="submit" :disabled="Boolean(busyScope) || !allocationPreview?.allowed">确认核销</button>
        </footer>
      </form>
    </div>

    <div v-if="invoiceOpen" class="cop-overlay" @click.self="invoiceOpen = false">
      <form class="cop-dialog" @submit.prevent="addInvoice">
        <header><h3>登记发票</h3><button class="icon-button" type="button" @click="invoiceOpen = false">×</button></header>
        <div class="cop-form-grid">
          <label>发票号<input v-model="invoiceForm.invoiceNo" required /></label>
          <label>开票日期<input v-model="invoiceForm.date" type="date" /></label>
          <label>金额（元）<input v-model="invoiceForm.amountYuan" inputmode="decimal" required /></label>
          <label>关联应收节点<select v-model="invoiceForm.receivableId"><option value="">不指定</option><option v-for="row in receivables" :key="row.id" :value="String(row.id)">{{ row.condition || `第 ${row.seq || 1} 期` }}</option></select></label>
          <label class="wide">登记凭据<textarea v-model="invoiceForm.evidence" rows="3" required /></label>
        </div>
        <footer>
          <button class="button secondary" type="button" @click="invoiceOpen = false">取消</button>
          <button class="button primary" type="submit" :disabled="Boolean(busyScope)">保存发票记录</button>
        </footer>
      </form>
    </div>

    <div v-if="rejectionOpen" class="cop-overlay" @click.self="rejectionOpen = false">
      <form class="cop-dialog" @submit.prevent="rejectVerification">
        <header><h3>驳回合同核验</h3><button class="icon-button" type="button" @click="rejectionOpen = false">×</button></header>
        <label>退回原因<textarea v-model="rejectionForm.reason" rows="4" required placeholder="写清需补正的主体、附件或条款" /></label>
        <footer>
          <button class="button secondary" type="button" @click="rejectionOpen = false">取消</button>
          <button class="button primary" type="submit" :disabled="Boolean(busyScope)">确认驳回</button>
        </footer>
      </form>
    </div>
  </section>
</template>

<style scoped>
.cop-shell {
  --cop-green: #123d31;
  --cop-deep: #0d2f27;
  --cop-gold: #d7b66d;
  --cop-cream: #f7f5ee;
  --cop-line: #dfe5df;
  --cop-muted: #68746d;
  display: grid;
  gap: 16px;
  color: #1e2d26;
}

.cop-head,
.cop-section-head,
.cop-list-card,
.cop-dialog header,
.cop-dialog footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.cop-head h3,
.cop-section-head h3,
.cop-dialog h3 {
  margin: 3px 0 0;
  color: var(--cop-deep);
}

.cop-head p,
.cop-section-head p {
  margin: 4px 0 0;
  color: var(--cop-muted);
}

.cop-eyebrow {
  margin: 0;
  color: #8a6a27;
  font-size: 11px;
  font-weight: 800;
  letter-spacing: .14em;
}

.cop-head-actions,
.cop-hero-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.cop-alert {
  border: 1px solid;
  border-radius: 10px;
  padding: 10px 12px;
  font-size: 13px;
}

.cop-alert.success {
  border-color: #b8d9c7;
  background: #edf8f1;
  color: #24583c;
}

.cop-alert.warning {
  border-color: #ead8a7;
  background: #fff9e9;
  color: #745614;
}

.cop-alert.error {
  border-color: #e4bab5;
  background: #fff3f2;
  color: #8b2f2b;
}

.cop-list-grid,
.cop-record-list,
.cop-version-list {
  display: grid;
  gap: 10px;
}

.cop-list-toolbar {
  display: flex;
  align-items: center;
  gap: 9px;
  border: 1px solid var(--cop-line);
  border-radius: 13px;
  padding: 9px;
  background: #fff;
}

.cop-search {
  display: flex;
  align-items: center;
  flex: 1;
  gap: 7px;
  min-width: 180px;
  border: 1px solid var(--cop-line);
  border-radius: 9px;
  padding: 0 10px;
  color: var(--cop-muted);
}

.cop-search input {
  border: 0;
  outline: 0;
  box-shadow: none;
}

.cop-view-toggle {
  display: flex;
  gap: 3px;
  border-radius: 9px;
  padding: 3px;
  background: #edf2ee;
}

.cop-view-toggle button {
  border: 0;
  border-radius: 7px;
  padding: 7px 11px;
  background: transparent;
  color: var(--cop-muted);
  cursor: pointer;
}

.cop-view-toggle button.active {
  background: var(--cop-green);
  color: #fff;
}

.cop-board {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(260px, 1fr);
  gap: 10px;
  overflow-x: auto;
  padding-bottom: 8px;
}

.cop-board-column {
  display: grid;
  align-content: start;
  gap: 8px;
  border: 1px solid var(--cop-line);
  border-radius: 13px;
  padding: 10px;
  background: #f3f6f3;
}

.cop-board-column > header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.cop-board-column > header div {
  display: grid;
  gap: 2px;
}

.cop-board-column > header small,
.cop-board-column > header span {
  color: var(--cop-muted);
  font-size: 11px;
}

.cop-board-card {
  display: grid;
  gap: 5px;
  border: 1px solid #dbe2dd;
  border-radius: 10px;
  padding: 11px;
  background: #fff;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.cop-board-card span,
.cop-board-card small {
  color: var(--cop-muted);
}

.cop-list-card {
  border: 1px solid var(--cop-line);
  border-radius: 14px;
  background: #fff;
  padding: 16px;
}

.cop-list-main {
  display: grid;
  gap: 12px;
}

.cop-list-title,
.cop-version-list article,
.cop-record-list article {
  display: flex;
  align-items: center;
  gap: 12px;
}

.cop-list-title h4,
.cop-list-title p,
.cop-version-list p,
.cop-version-list small,
.cop-record-list p,
.cop-record-list small {
  margin: 0;
}

.cop-list-title p,
.cop-version-list p,
.cop-version-list small,
.cop-record-list p,
.cop-record-list small {
  color: var(--cop-muted);
}

.cop-doc-mark {
  display: grid;
  width: 38px;
  height: 38px;
  place-items: center;
  border-radius: 11px;
  background: #e9f1ed;
  color: var(--cop-green);
}

.cop-list-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  color: var(--cop-muted);
}

.cop-list-meta strong {
  color: var(--cop-green);
}

.cop-hero {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  gap: 18px;
  align-items: center;
  overflow: hidden;
  border-radius: 18px;
  padding: 22px;
  background:
    radial-gradient(circle at 86% 10%, rgba(215, 182, 109, .22), transparent 32%),
    linear-gradient(120deg, var(--cop-deep), #164c3d);
  color: #fff;
}

.cop-hero h2 {
  margin: 12px 0 4px;
  font-size: clamp(24px, 4vw, 34px);
}

.cop-hero p,
.cop-hero small,
.cop-hero span {
  margin: 0;
  color: rgba(255, 255, 255, .72);
}

.cop-status-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.cop-hero-amount {
  display: grid;
  gap: 5px;
  min-width: 180px;
  padding: 14px 18px;
  border: 1px solid rgba(255, 255, 255, .17);
  border-radius: 12px;
  background: rgba(255, 255, 255, .08);
}

.cop-hero-amount strong {
  color: #f2d28f;
  font-size: 22px;
}

.cop-summary-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 10px;
}

.cop-summary-grid article {
  display: grid;
  gap: 8px;
  border: 1px solid var(--cop-line);
  border-radius: 12px;
  padding: 14px;
  background: #fff;
}

.cop-summary-grid small {
  color: var(--cop-muted);
}

.cop-summary-grid strong {
  color: var(--cop-deep);
  font-size: 17px;
}

.cop-tabs {
  display: flex;
  gap: 6px;
  overflow-x: auto;
  padding: 4px;
  border: 1px solid var(--cop-line);
  border-radius: 12px;
  background: #f3f6f3;
  scrollbar-width: thin;
}

.cop-tabs button {
  flex: 0 0 auto;
  border: 0;
  border-radius: 9px;
  padding: 9px 13px;
  background: transparent;
  color: var(--cop-muted);
  font: inherit;
  cursor: pointer;
}

.cop-tabs button.active {
  background: #fff;
  color: var(--cop-green);
  box-shadow: 0 2px 10px rgba(18, 61, 49, .08);
}

.cop-tabs span {
  display: inline-grid;
  min-width: 20px;
  height: 20px;
  place-items: center;
  margin-left: 4px;
  border-radius: 10px;
  background: #e5ece8;
  font-size: 11px;
}

.cop-tab-panel {
  display: grid;
  gap: 16px;
  border: 1px solid var(--cop-line);
  border-radius: 16px;
  padding: 18px;
  background: #fff;
}

.cop-details {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0;
  margin: 0;
  border: 1px solid var(--cop-line);
  border-radius: 12px;
  overflow: hidden;
}

.cop-details div {
  display: grid;
  grid-template-columns: 120px 1fr;
  min-height: 48px;
  border-right: 1px solid var(--cop-line);
  border-bottom: 1px solid var(--cop-line);
}

.cop-details div:nth-child(even) {
  border-right: 0;
}

.cop-details div:nth-last-child(-n + 2) {
  border-bottom: 0;
}

.cop-details .wide {
  grid-column: 1 / -1;
  border-right: 0;
}

.cop-details dt,
.cop-details dd {
  margin: 0;
  padding: 12px;
}

.cop-details dt {
  background: #f6f8f6;
  color: var(--cop-muted);
}

.pre-wrap {
  white-space: pre-wrap;
}

.cop-gate-card {
  display: flex;
  justify-content: space-between;
  gap: 18px;
  border: 1px solid #d9dfdb;
  border-left: 4px solid #8a958f;
  border-radius: 12px;
  padding: 15px;
  background: #f8faf8;
}

.cop-gate-card.ok {
  border-left-color: #2f7b54;
  background: #f1faf5;
}

.cop-gate-card.blocked {
  border-left-color: #b27a22;
  background: #fff9ec;
}

.cop-gate-card h4 {
  margin: 4px 0;
}

.cop-gate-card p,
.cop-gate-card ul {
  margin: 4px 0 0;
  color: var(--cop-muted);
}

.cop-version-list article,
.cop-record-list article {
  border: 1px solid var(--cop-line);
  border-radius: 12px;
  padding: 13px;
  background: #fff;
}

.cop-version-list article > div:nth-child(2),
.cop-record-list article > div:first-child {
  min-width: 0;
  flex: 1;
}

.cop-version-mark {
  display: grid;
  width: 44px;
  height: 44px;
  place-items: center;
  border-radius: 12px;
  background: var(--cop-green);
  color: #fff;
  font-weight: 800;
}

.cop-decision-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, .8fr);
  gap: 12px;
}

.cop-form-card {
  display: grid;
  gap: 10px;
  border: 1px solid var(--cop-line);
  border-radius: 12px;
  padding: 15px;
  background: var(--cop-cream);
}

.cop-form-card h4,
.cop-form-card p {
  margin: 0;
}

.cop-field-row,
.cop-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.cop-form-card label,
.cop-form-grid label,
.cop-dialog > label {
  display: grid;
  gap: 6px;
  color: #42534a;
  font-size: 13px;
}

.cop-form-grid .wide,
.cop-form-card .wide {
  grid-column: 1 / -1;
}

.cop-party-field {
  display: grid;
  gap: 11px;
  border: 1px solid #d9e1db;
  border-radius: 14px;
  padding: 14px;
  background:
    linear-gradient(135deg, rgba(18, 61, 49, .035), transparent 46%),
    #fbfcfa;
}

.cop-party-heading,
.cop-party-heading > div,
.cop-party-selection,
.cop-party-selection > div {
  display: grid;
  gap: 4px;
}

.cop-party-heading {
  grid-template-columns: 1fr auto;
  align-items: start;
}

.cop-party-heading strong {
  color: var(--cop-deep);
  font-size: 14px;
}

.cop-party-heading small,
.cop-party-selection small,
.cop-party-selection span,
.cop-party-option small,
.cop-party-state,
.cop-party-dependencies {
  color: var(--cop-muted);
  font-size: 12px;
}

.cop-party-search {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 42px;
  border: 1px solid #d8e0da;
  border-radius: 10px;
  padding: 4px 5px 4px 11px;
  background: #fff;
}

.cop-party-search:focus-within {
  border-color: #6b9582;
  box-shadow: 0 0 0 3px rgba(18, 61, 49, .09);
}

.cop-party-search input {
  min-width: 0;
  flex: 1;
  border: 0;
  outline: 0;
  box-shadow: none;
  background: transparent;
}

.cop-party-selection {
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  border-left: 3px solid var(--cop-gold);
  border-radius: 9px;
  padding: 10px 12px;
  background: #fff9ea;
}

.cop-party-selection.empty {
  border-left-color: #a8b3ad;
  background: #f3f6f3;
}

.cop-party-selection strong {
  overflow-wrap: anywhere;
  color: var(--cop-deep);
}

.cop-party-state {
  border: 1px dashed #c8d2cc;
  border-radius: 10px;
  padding: 13px;
  background: rgba(255, 255, 255, .72);
}

.cop-party-state.loading {
  border-style: solid;
  background: #eef5f1;
}

.cop-party-state.error {
  border-color: #e5b9b4;
  background: #fff3f2;
  color: #8b2f2b;
}

.cop-party-state .text-button {
  margin-left: 8px;
}

.cop-party-options {
  display: grid;
  gap: 7px;
  max-height: 270px;
  overflow: auto;
  padding: 2px;
}

.cop-party-option {
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  width: 100%;
  border: 1px solid #dce3de;
  border-radius: 11px;
  padding: 10px;
  background: #fff;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.cop-party-option:hover {
  border-color: #91aa9e;
}

.cop-party-option:focus-visible {
  outline: 3px solid rgba(18, 61, 49, .18);
  outline-offset: 1px;
}

.cop-party-option.selected {
  border-color: var(--cop-green);
  box-shadow: inset 0 0 0 1px var(--cop-green);
  background: #f3f8f5;
}

.cop-party-option-mark {
  display: grid;
  width: 34px;
  height: 34px;
  place-items: center;
  border-radius: 9px;
  background: #e8efeb;
  color: var(--cop-green);
  font-weight: 800;
}

.cop-party-option-main,
.cop-party-option-side {
  display: grid;
  gap: 3px;
  min-width: 0;
}

.cop-party-option-main strong {
  overflow: hidden;
  color: var(--cop-deep);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cop-party-option-side {
  justify-items: end;
}

.cop-party-option-side > small {
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cop-party-dependencies {
  display: grid;
  gap: 4px;
  margin: 0;
  padding-left: 18px;
}

.cop-check {
  display: flex !important;
  align-items: center;
  gap: 8px !important;
}

.cop-finance-table {
  overflow: hidden;
  border: 1px solid var(--cop-line);
  border-radius: 12px;
}

.cop-finance-head,
.cop-finance-table article {
  display: grid;
  grid-template-columns: 1.5fr repeat(4, minmax(90px, 1fr)) 100px;
  align-items: center;
  gap: 10px;
  padding: 12px;
}

.cop-finance-head {
  background: #f3f6f3;
  color: var(--cop-muted);
  font-size: 12px;
}

.cop-finance-table article {
  border-top: 1px solid var(--cop-line);
}

.cop-finance-table article span:first-child {
  display: grid;
  gap: 3px;
}

.cop-finance-table article small {
  overflow: hidden;
  color: var(--cop-muted);
  text-overflow: ellipsis;
}

.cop-subsection {
  display: grid;
  gap: 10px;
}

.cop-subsection h4 {
  margin: 0;
}

.cop-timeline {
  display: grid;
  gap: 0;
  margin: 0;
  padding: 0;
  list-style: none;
}

.cop-timeline li {
  display: grid;
  grid-template-columns: 20px 1fr;
  gap: 10px;
  padding: 0 0 16px;
}

.cop-timeline li > span {
  width: 10px;
  height: 10px;
  margin: 4px auto;
  border-radius: 50%;
  background: var(--cop-gold);
  box-shadow: 0 0 0 5px #f4ead5;
}

.cop-timeline p {
  margin: 4px 0;
  color: var(--cop-muted);
}

.cop-timeline pre {
  overflow: auto;
  margin: 7px 0 0;
  border-radius: 8px;
  padding: 9px;
  background: #f3f6f3;
  font-size: 11px;
}

.cop-overlay {
  position: fixed;
  z-index: 1200;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgba(9, 28, 23, .58);
  backdrop-filter: blur(7px);
}

.cop-dialog {
  width: min(760px, 100%);
  max-height: min(88vh, 900px);
  overflow: auto;
  border-radius: 18px;
  padding: 20px;
  background: #fff;
  box-shadow: 0 24px 70px rgba(7, 27, 21, .26);
}

.cop-dialog header {
  margin-bottom: 16px;
}

.cop-form-dialog {
  width: min(900px, 100%);
}

.cop-dialog footer {
  margin-top: 18px;
  justify-content: flex-end;
}

.cop-dialog-note,
.cop-preview-box {
  margin-top: 12px;
  border: 1px solid #ead8a7;
  border-radius: 10px;
  padding: 11px;
  background: #fff9e9;
  color: #745614;
}

.cop-preview-box p,
.cop-preview-box ul {
  margin: 5px 0 0;
}

.file-state {
  color: #2d684b;
  font-size: 12px;
}

.field-error {
  color: #a23b34;
}

.icon-button {
  border: 0;
  background: transparent;
  color: #67736c;
  font-size: 22px;
  cursor: pointer;
}

.cop-empty {
  border: 1px dashed #cfd8d2;
  border-radius: 12px;
  padding: 18px;
  color: var(--cop-muted);
  text-align: center;
}

@media (max-width: 900px) {
  .cop-summary-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }

  .cop-hero {
    grid-template-columns: 1fr;
  }

  .cop-decision-grid {
    grid-template-columns: 1fr;
  }

  .cop-finance-head {
    display: none;
  }

  .cop-finance-table article {
    grid-template-columns: 1fr 1fr;
  }

  .cop-finance-table article span::before {
    content: attr(data-label) '：';
    color: var(--cop-muted);
  }
}

@media (max-width: 640px) {
  .cop-shell {
    gap: 12px;
  }

  .cop-head {
    align-items: flex-start;
  }

  .cop-head-actions {
    justify-content: flex-end;
  }

  .cop-list-card,
  .cop-section-head {
    align-items: flex-start;
    flex-direction: column;
  }

  .cop-list-toolbar {
    align-items: stretch;
    flex-wrap: wrap;
  }

  .cop-search,
  .cop-list-toolbar select {
    flex: 1 0 100%;
  }

  .cop-view-toggle {
    flex: 1;
  }

  .cop-view-toggle button {
    flex: 1;
  }

  .cop-board {
    grid-auto-columns: minmax(240px, 82vw);
  }

  .cop-list-card > .button {
    width: 100%;
  }

  .cop-summary-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .cop-summary-grid article:nth-child(5) {
    grid-column: 1 / -1;
  }

  .cop-details,
  .cop-form-grid,
  .cop-field-row {
    grid-template-columns: 1fr;
  }

  .cop-party-heading,
  .cop-party-selection {
    grid-template-columns: 1fr;
  }

  .cop-party-search {
    align-items: stretch;
    flex-wrap: wrap;
    padding: 8px;
  }

  .cop-party-search input {
    min-height: 32px;
  }

  .cop-party-search .button {
    width: 100%;
  }

  .cop-party-option {
    grid-template-columns: 32px minmax(0, 1fr);
  }

  .cop-party-option-side {
    grid-column: 2;
    justify-items: start;
  }

  .cop-party-option-side > small {
    max-width: 100%;
  }

  .cop-details div,
  .cop-details div:nth-child(even),
  .cop-details div:nth-last-child(-n + 2) {
    border-right: 0;
    border-bottom: 1px solid var(--cop-line);
  }

  .cop-details div:last-child {
    border-bottom: 0;
  }

  .cop-tab-panel {
    padding: 13px;
  }

  .cop-version-list article,
  .cop-record-list article {
    align-items: flex-start;
    flex-wrap: wrap;
  }

  .cop-overlay {
    align-items: end;
    padding: 0;
  }

  .cop-dialog {
    width: 100%;
    max-height: calc(100dvh - 12px);
    border-radius: 18px 18px 0 0;
    padding: 18px 16px calc(20px + env(safe-area-inset-bottom));
  }

  .cop-dialog footer {
    position: sticky;
    bottom: calc(-20px - env(safe-area-inset-bottom));
    margin: 18px -16px calc(-20px - env(safe-area-inset-bottom));
    padding: 12px 16px calc(12px + env(safe-area-inset-bottom));
    border-top: 1px solid var(--cop-line);
    background: #fff;
  }

  .cop-finance-table article {
    grid-template-columns: 1fr;
    gap: 7px;
  }
}
</style>
