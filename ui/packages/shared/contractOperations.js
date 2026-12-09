const VERIFICATION_STATUSES = new Set([
  'DRAFT',
  'PENDING_REVIEW',
  'VERIFIED',
  'REJECTED',
  'VOIDED',
  'EXPIRED',
  'LEGACY_UNVERIFIED',
]);

function envelope(payload) {
  return payload?.data && typeof payload.data === 'object'
    ? payload.data
    : payload || {};
}

function first(source, ...keys) {
  for (const key of keys) {
    if (source?.[key] !== undefined && source[key] !== null) return source[key];
  }
  return null;
}

function amountNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function normalizeContract(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    id: String(first(row, 'id', 'contractId') || ''),
    projectId: first(row, 'projectId', 'project_id'),
    projectNumber: first(row, 'projectNumber', 'project_number'),
    customer: first(row, 'customer'),
    customerId: first(row, 'customerId', 'customer_id'),
    opportunityId: first(row, 'opportunityId', 'opportunity_id'),
    entityId: first(row, 'entityId', 'entity_id'),
    contractNo: first(row, 'contractNo', 'contract_no') || '',
    amountFen: amountNumber(first(row, 'amountFen', 'amount_fen')),
    amountHidden: row.amountHidden === true || row.amount_hidden === true,
    currency: first(row, 'currency') || 'CNY',
    taxMode: first(row, 'taxMode', 'tax_mode') || '',
    terms: first(row, 'terms') || '',
    verificationStatus: String(
      first(row, 'verificationStatus', 'verification_status') || '',
    ).toUpperCase(),
    status: String(first(row, 'status') || '').toUpperCase(),
    attachmentId: first(row, 'attachmentId', 'attachment_id'),
    evidenceHidden: row.evidenceHidden === true || row.evidence_hidden === true,
    signedAt: first(row, 'signedAt', 'signed_at'),
    effectiveFrom: first(row, 'effectiveFrom', 'effective_from'),
    effectiveTo: first(row, 'effectiveTo', 'effective_to'),
    noExpiry: row.noExpiry === true || Number(row.no_expiry || 0) === 1,
    verifiedBy: first(row, 'verifiedBy', 'verified_by'),
    verifiedAt: first(row, 'verifiedAt', 'verified_at'),
    revision: Number(first(row, 'revision') || 0),
    createdBy: first(row, 'createdBy', 'created_by'),
    createdAt: first(row, 'createdAt', 'created_at'),
    summary: normalizeSummary(row.summary),
  };
}

export function normalizeSummary(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    amountFen: amountNumber(first(row, 'amountFen', 'amount_fen')),
    receivableFen: amountNumber(first(row, 'receivableFen', 'receivable_fen')),
    settledFen: amountNumber(first(row, 'settledFen', 'settled_fen')),
    remainingFen: amountNumber(first(row, 'remainingFen', 'remaining_fen')),
    receiptsFen: amountNumber(first(row, 'receiptsFen', 'receipts_fen')),
    allocatedFen: amountNumber(first(row, 'allocatedFen', 'allocated_fen')),
    unallocatedFen: amountNumber(first(row, 'unallocatedFen', 'unallocated_fen')),
    amountHidden: row.amountHidden === true || row.amount_hidden === true,
  };
}

export function normalizeAttachment(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    id: first(row, 'id'),
    contractId: first(row, 'contractId', 'contract_id'),
    version: Number(first(row, 'version') || 0),
    fileId: first(row, 'fileId', 'file_id'),
    originalName: first(row, 'originalName', 'original_name') || '合同附件',
    mime: first(row, 'mime'),
    size: amountNumber(first(row, 'size')),
    sha256: first(row, 'sha256'),
    status: String(first(row, 'status') || '').toUpperCase(),
    attachedBy: first(row, 'attachedBy', 'attached_by'),
    attachedAt: first(row, 'attachedAt', 'attached_at'),
    verifiedBy: first(row, 'verifiedBy', 'verified_by'),
    verifiedAt: first(row, 'verifiedAt', 'verified_at'),
    changeReason: first(row, 'changeReason', 'change_reason'),
  };
}

function normalizeFinancialRow(row) {
  return row && typeof row === 'object' ? { ...row } : null;
}

export function normalizeContractDetail(payload) {
  const source = envelope(payload);
  return {
    contract: normalizeContract(source.contract || source),
    attachments: Array.isArray(source.attachments)
      ? source.attachments.map(normalizeAttachment).filter(Boolean)
      : [],
    events: Array.isArray(source.events) ? source.events.slice() : [],
    receivables: Array.isArray(source.receivables)
      ? source.receivables.map(normalizeFinancialRow).filter(Boolean)
      : [],
    invoices: Array.isArray(source.invoices)
      ? source.invoices.map(normalizeFinancialRow).filter(Boolean)
      : [],
    receipts: Array.isArray(source.receipts)
      ? source.receipts.map(normalizeFinancialRow).filter(Boolean)
      : [],
    allocations: Array.isArray(source.allocations)
      ? source.allocations.map(normalizeFinancialRow).filter(Boolean)
      : [],
    summary: normalizeSummary(source.summary),
    partial: source.partial === true,
  };
}

export function normalizeContractList(payload) {
  const source = envelope(payload);
  const rows = Array.isArray(source)
    ? source
    : Array.isArray(source.items)
      ? source.items
      : Array.isArray(source.contracts)
        ? source.contracts
        : [];
  return rows.map(normalizeContract).filter((row) => row?.id);
}

export function normalizeContractParty(row) {
  if (!row || typeof row !== 'object') return null;
  const entityId = first(row, 'entityId', 'entity_id');
  if (!entityId) return null;
  const gateCompatible = first(row, 'gateCompatible', 'gate_compatible');
  return {
    entityId: String(entityId),
    localEntityId: first(row, 'localEntityId', 'local_entity_id'),
    customerId: first(row, 'customerId', 'customer_id'),
    customerName: first(row, 'customerName', 'customer_name'),
    companyId: first(row, 'companyId', 'company_id'),
    accountId: first(row, 'accountId', 'account_id'),
    fullName: first(row, 'fullName', 'full_name') || String(entityId),
    creditCode: first(row, 'creditCode', 'credit_code'),
    identitySource: first(row, 'identitySource', 'identity_source') || '',
    gateCompatible: gateCompatible === true,
    dependencyCodes: Array.isArray(first(row, 'dependencyCodes', 'dependency_codes'))
      ? first(row, 'dependencyCodes', 'dependency_codes').map(String)
      : [],
    sourceTypes: Array.isArray(first(row, 'sourceTypes', 'source_types'))
      ? first(row, 'sourceTypes', 'source_types').map(String)
      : [],
  };
}

export function normalizeContractPartyResult(payload) {
  const source = envelope(payload);
  const items = Array.isArray(source.items)
    ? source.items.map(normalizeContractParty).filter(Boolean)
    : [];
  const selected = normalizeContractParty(source.selected)
    || items.find((item) => item.entityId === String(source.selectedEntityId || source.selected_entity_id || ''))
    || null;
  const dependencyCodes = Array.isArray(source.dependencyCodes)
    ? source.dependencyCodes.map(String)
    : Array.isArray(source.dependency_codes)
      ? source.dependency_codes.map(String)
      : [];
  return {
    items,
    selected,
    selectedEntityId: source.selectedEntityId || source.selected_entity_id || null,
    page: Number(source.page || 1),
    pageSize: Number(source.pageSize || source.page_size || 20),
    total: Number(source.total || 0),
    pageCount: Number(source.pageCount || source.page_count || 0),
    hasMore: source.hasMore === true || source.has_more === true,
    dependencyCodes,
  };
}

export function buildContractPartiesQuery({
  customerId = '',
  companyId = '',
  accountId = '',
  projectCompanyId = '',
  selectedEntityId = '',
  q = '',
  page = 1,
  pageSize = 50,
} = {}) {
  const params = new URLSearchParams();
  const values = {
    customerId,
    companyId,
    accountId,
    projectCompanyId,
    selectedEntityId,
    q,
    page,
    pageSize,
  };
  for (const [key, value] of Object.entries(values)) {
    const text = String(value ?? '').trim();
    if (text) params.set(key, text);
  }
  return params.toString();
}

export function normalizeGate(payload) {
  const source = envelope(payload);
  return {
    allowed: source.allowed === true,
    blockers: Array.isArray(source.blockers) ? source.blockers.slice() : [],
    checkedAt: source.checkedAt || source.checked_at || null,
  };
}

export function fenToYuanInput(value) {
  const fen = amountNumber(value);
  if (fen == null) return '';
  return (fen / 100).toFixed(2);
}

export function yuanInputToFen(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+(?:\.\d{0,2})?$/.test(text)) return null;
  const [major, minor = ''] = text.split('.');
  const fen = BigInt(major) * 100n + BigInt(minor.padEnd(2, '0'));
  return fen <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(fen) : null;
}

export function contractToForm(contract) {
  return {
    projectId: contract?.projectId ? String(contract.projectId) : '',
    projectNumber: contract?.projectNumber || '',
    customer: contract?.customer || '',
    customerId: contract?.customerId ? String(contract.customerId) : '',
    opportunityId: contract?.opportunityId ? String(contract.opportunityId) : '',
    entityId: contract?.entityId ? String(contract.entityId) : '',
    contractNo: contract?.contractNo || '',
    amountYuan: fenToYuanInput(contract?.amountFen),
    taxMode: contract?.taxMode || '',
    terms: contract?.terms || '',
    attachmentFileId: contract?.attachmentId ? String(contract.attachmentId) : '',
    signedAt: dateInput(contract?.signedAt),
    effectiveFrom: dateInput(contract?.effectiveFrom),
    effectiveTo: dateInput(contract?.effectiveTo),
    noExpiry: Boolean(contract?.noExpiry),
  };
}

export function dateInput(value) {
  if (!value) return '';
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  const parsed = new Date(text);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString().slice(0, 10) : '';
}

export function validateContractForm(form, { create = false } = {}) {
  const errors = {};
  if (!String(form?.contractNo || '').trim()) errors.contractNo = '请填写合同编号';
  if (!String(form?.customer || '').trim()) errors.customer = '请填写客户名称';
  if (!String(form?.entityId || '').trim()) errors.entityId = '请选择客户签约主体';
  const amountFen = yuanInputToFen(form?.amountYuan);
  if (amountFen == null) errors.amountYuan = '金额必须是非负数字，最多两位小数';
  if (create && !String(form?.attachmentFileId || '').trim()) {
    errors.attachmentFileId = '新建合同必须上传合同附件';
  }
  return errors;
}

export function buildContractPayload(form, { create = false } = {}) {
  const amountFen = yuanInputToFen(form?.amountYuan);
  const payload = {
    projectId: String(form?.projectId || '').trim() || null,
    projectNumber: String(form?.projectNumber || '').trim() || null,
    customer: String(form?.customer || '').trim(),
    customerId: String(form?.customerId || '').trim() || null,
    opportunityId: String(form?.opportunityId || '').trim() || null,
    entityId: String(form?.entityId || '').trim() || null,
    contractNo: String(form?.contractNo || '').trim(),
    amountYuan: amountFen == null ? null : amountFen / 100,
    taxMode: String(form?.taxMode || '').trim() || null,
    terms: String(form?.terms || '').trim() || null,
    attachmentFileId: String(form?.attachmentFileId || '').trim() || null,
  };
  if (create) {
    delete payload.signedAt;
    delete payload.effectiveFrom;
    delete payload.effectiveTo;
    delete payload.noExpiry;
  }
  return payload;
}

export function statusTone(value) {
  const code = String(value || '').toUpperCase();
  if (code === 'VERIFIED' || code === 'ACTIVE' || code === 'RUNNING') return 'green';
  if (['PENDING_REVIEW', 'DRAFT', 'PENDING'].includes(code)) return 'warning';
  if (['REJECTED', 'VOIDED', 'EXPIRED', 'SUSPENDED'].includes(code)) return 'red';
  return 'neutral';
}

export function verificationCanSubmit(contract) {
  const status = String(contract?.verificationStatus || '').toUpperCase();
  return Boolean(
    contract?.id
    && contract?.attachmentId
    && ['DRAFT', 'REJECTED', 'LEGACY_UNVERIFIED'].includes(status),
  );
}

export function verificationCanDecide(contract) {
  return String(contract?.verificationStatus || '').toUpperCase() === 'PENDING_REVIEW';
}

export function contractIsWritable(contract) {
  return !['VOIDED', 'EXPIRED'].includes(
    String(contract?.verificationStatus || '').toUpperCase(),
  );
}

export function isVerificationStatus(value) {
  return VERIFICATION_STATUSES.has(String(value || '').toUpperCase());
}

export class OperationKeyStore {
  constructor(factory) {
    this.factory = typeof factory === 'function'
      ? factory
      : (scope) => `${scope}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    this.keys = new Map();
  }

  get(scope) {
    const normalized = String(scope || 'operation');
    if (!this.keys.has(normalized)) this.keys.set(normalized, this.factory(normalized));
    return this.keys.get(normalized);
  }

  rotate(scope) {
    const normalized = String(scope || 'operation');
    const key = this.factory(normalized);
    this.keys.set(normalized, key);
    return key;
  }

  settle(scope, error = null) {
    const status = Number(error?.status || 0);
    if (!error || ![0, 202].includes(status) && status < 500) {
      this.rotate(scope);
      return true;
    }
    return false;
  }

  clear() {
    this.keys.clear();
  }
}

export function receiptCanAllocate(receipt) {
  const unallocated = amountNumber(
    first(receipt, 'unallocated_fen', 'unallocatedFen'),
  );
  return unallocated != null && unallocated > 0;
}

export function receivableRemaining(row) {
  return amountNumber(first(row, 'remaining_fen', 'remainingFen'));
}

export function eventLabel(event) {
  const type = String(event?.eventType || event?.event_type || '').toUpperCase();
  const labels = {
    'CONTRACT.CREATED': '创建草稿',
    'CONTRACT.UPDATED': '更新合同',
    'CONTRACT.SUBMIT_VERIFICATION': '提交核验',
    'CONTRACT.VERIFIED': '核验通过',
    'CONTRACT.REJECTED': '核验驳回',
    'CONTRACT.VOIDED': '合同作废',
    'CONTRACT.EXPIRED': '合同过期',
  };
  return labels[type] || type || '状态变更';
}

