<script setup>
import {
  computed,
  reactive,
  ref,
  watch,
} from 'vue';
import {
  api,
  apiGet,
  apiPost,
  requestId,
} from '../api.js';
import {
  dateOnly,
  dateTime,
  moneyFen,
} from '../format.js';
import AppIcon from './AppIcon.vue';
import StateBlock from './StateBlock.vue';
import StatusPill from './StatusPill.vue';

const props = defineProps({
  opportunityId: { type: String, default: '' },
  customerId: { type: String, default: '' },
  customerName: { type: String, default: '' },
  mobile: { type: Boolean, default: false },
});

const emit = defineEmits(['changed']);

const loading = ref(false);
const listError = ref('');
const quotations = ref([]);
const selectedQuotationId = ref('');
const selectedVersion = ref(null);
const versionHistory = ref([]);
const versionLoading = ref(false);
const versionError = ref('');
const currentRole = ref('');
const formMode = ref('view');
const formError = ref('');
const formBusy = ref(false);
const reviewReason = ref('');
const reviewBusy = ref(false);
const actionNotice = ref('');
const requestKeys = reactive({
  create: '',
  save: '',
  submit: '',
  review: '',
});
const form = reactive({
  quotationNo: '',
  validUntil: '',
  currency: 'CNY',
  items: [],
});

let listRequestSequence = 0;
let versionRequestSequence = 0;

const STATUS_LABELS = Object.freeze({
  DRAFT: '草稿',
  PENDING_REVIEW: '待审核',
  APPROVED: '已通过',
  RETURNED: '已退回',
  EXPIRED: '已过期',
  SUPERSEDED: '旧版本',
});

const canCreate = computed(() => ['admin', 'partner', 'sales'].includes(currentRole.value));
const canReview = computed(() => ['admin', 'commerce'].includes(currentRole.value));
const selectedSummary = computed(() => (
  quotations.value.find((item) => (
    String(item.quotationId) === String(selectedQuotationId.value)
  )) || null
));
const currentStatus = computed(() => String(
  selectedVersion.value?.status || selectedSummary.value?.status || '',
).toUpperCase());
const canEdit = computed(() => (
  canCreate.value
  && selectedVersion.value
  && ['DRAFT', 'RETURNED'].includes(currentStatus.value)
));
const canSubmit = computed(() => (
  canCreate.value
  && selectedVersion.value
  && currentStatus.value === 'DRAFT'
));
const reviewable = computed(() => (
  canReview.value
  && selectedVersion.value
  && currentStatus.value === 'PENDING_REVIEW'
));
const amountHidden = computed(() => (
  selectedVersion.value?.amountHidden === true
  || selectedSummary.value?.amountHidden === true
));
const previewTotalFen = computed(() => {
  let total = 0n;
  for (const item of form.items) {
    const unitPriceFen = yuanToFen(item.unitPriceYuan);
    const quantityMilli = quantityToMilli(item.quantity);
    const discountBps = percentToBps(item.discountPercent);
    if (unitPriceFen == null || quantityMilli == null || discountBps == null) continue;
    total += calculateSubtotalFen(unitPriceFen, quantityMilli, discountBps);
  }
  return Number(total);
});

function valueOf(payload) {
  return payload?.data && typeof payload.data === 'object'
    ? payload.data
    : payload || {};
}

function statusLabel(value) {
  const code = String(value || '').toUpperCase();
  return STATUS_LABELS[code] || value || '未设置';
}

function statusTone(value) {
  const code = String(value || '').toUpperCase();
  if (code === 'APPROVED') return 'green';
  if (code === 'PENDING_REVIEW') return 'warning';
  if (['RETURNED', 'EXPIRED'].includes(code)) return 'red';
  if (code === 'DRAFT') return 'blue';
  return 'neutral';
}

function itemCount(quotation) {
  return Array.isArray(quotation?.items) ? quotation.items.length : 0;
}

function displayAmount(quotation) {
  if (quotation?.amountHidden || quotation?.amountFen == null) return '金额不可见';
  return moneyFen(quotation.amountFen);
}

function yuanToFen(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  const fen = Math.round(number * 100);
  return Number.isSafeInteger(fen) ? fen : null;
}

function quantityToMilli(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  const milli = Math.round(number * 1000);
  return Number.isSafeInteger(milli) ? milli : null;
}

function percentToBps(value) {
  const number = Number(value || 0);
  if (!Number.isFinite(number) || number < 0 || number > 100) return null;
  return Math.round(number * 100);
}

function calculateSubtotalFen(unitPriceFen, quantityMilli, discountBps) {
  const numerator = BigInt(unitPriceFen)
    * BigInt(quantityMilli)
    * BigInt(10_000 - discountBps);
  const denominator = 10_000_000n;
  return (numerator + denominator / 2n) / denominator;
}

function fenToInputYuan(value) {
  if (value == null) return '';
  return (Number(value) / 100).toFixed(2);
}

function bpsToPercent(value) {
  if (value == null) return '0';
  return String(Number(value) / 100);
}

function blankItem(index = 0) {
  return {
    clientId: `quote-item-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
    name: '',
    spec: '',
    quantity: '1',
    unitPriceYuan: '',
    discountPercent: '0',
  };
}

function addFormItem() {
  form.items.push(blankItem(form.items.length));
}

function removeFormItem(index) {
  if (form.items.length <= 1) return;
  form.items.splice(index, 1);
}

function fillForm(quotation = null) {
  form.quotationNo = quotation?.quotationNo || '';
  form.validUntil = quotation?.validUntil ? String(quotation.validUntil).slice(0, 10) : '';
  form.currency = quotation?.currency || 'CNY';
  form.items = Array.isArray(quotation?.items) && quotation.items.length
    ? quotation.items.map((item, index) => ({
      clientId: `quote-item-existing-${index}-${Date.now()}`,
      name: item.name || '',
      spec: item.spec || '',
      quantity: String(Number(item.quantityMilli || 1000) / 1000),
      unitPriceYuan: fenToInputYuan(item.unitPriceFen),
      discountPercent: bpsToPercent(item.discountBps),
    }))
    : [blankItem()];
}

function operationKey(scope) {
  if (!requestKeys[scope]) {
    const prefix = {
      create: 'quotation-create',
      save: 'quotation-save',
      submit: 'quotation-submit',
      review: 'quotation-review',
    }[scope];
    requestKeys[scope] = requestId(prefix);
  }
  return requestKeys[scope];
}

function rotateOperationKey(scope) {
  requestKeys[scope] = '';
}

function isUnknownResult(error) {
  return !error?.status
    || error.status >= 500
    || ['REMOTE_UNKNOWN', 'TIMEOUT'].includes(String(error?.code || ''));
}

function failOperation(scope, error, fallback) {
  formError.value = error?.message || fallback;
  if (!isUnknownResult(error)) rotateOperationKey(scope);
}

async function loadCurrentRole() {
  try {
    const profile = valueOf(await apiGet('/api/me'));
    currentRole.value = String(profile.role || profile.roleCode || '');
  } catch {
    currentRole.value = '';
  }
}

async function openQuotation(quotation) {
  if (!quotation?.quotationId) return;
  selectedQuotationId.value = quotation.quotationId;
  versionError.value = '';
  const sequence = ++versionRequestSequence;
  versionLoading.value = true;
  try {
    const payload = valueOf(await apiGet(
      `/api/quotations/${encodeURIComponent(quotation.quotationId)}/versions`,
    ));
    if (sequence !== versionRequestSequence) return;
    versionHistory.value = Array.isArray(payload.versions) ? payload.versions : [];
    const targetVersion = Number(quotation.version || payload.currentVersion || 1);
    await loadVersion(targetVersion, sequence);
  } catch (error) {
    if (sequence !== versionRequestSequence) return;
    selectedVersion.value = null;
    versionError.value = error?.message || '报价版本读取失败';
  } finally {
    if (sequence === versionRequestSequence) versionLoading.value = false;
  }
}

async function loadVersion(version, existingSequence = null) {
  if (!selectedQuotationId.value || !version) return;
  const sequence = existingSequence || ++versionRequestSequence;
  versionLoading.value = true;
  versionError.value = '';
  try {
    const payload = valueOf(await apiGet(
      `/api/quotations/${encodeURIComponent(selectedQuotationId.value)}?version=${encodeURIComponent(version)}`,
    ));
    if (sequence !== versionRequestSequence) return;
    selectedVersion.value = payload.quotation || null;
  } catch (error) {
    if (sequence !== versionRequestSequence) return;
    selectedVersion.value = null;
    versionError.value = error?.message || '报价详情读取失败';
  } finally {
    if (sequence === versionRequestSequence) versionLoading.value = false;
  }
}

async function loadQuotations() {
  if (!props.opportunityId) return;
  const sequence = ++listRequestSequence;
  loading.value = true;
  listError.value = '';
  try {
    const payload = valueOf(await apiGet(
      `/api/opportunities/${encodeURIComponent(props.opportunityId)}/quotations`,
    ));
    if (sequence !== listRequestSequence) return;
    quotations.value = Array.isArray(payload.items) ? payload.items : [];
    const selected = quotations.value.find((item) => (
      String(item.quotationId) === String(selectedQuotationId.value)
    ));
    if (selected) {
      await openQuotation(selected);
    } else if (quotations.value[0]) {
      selectedQuotationId.value = quotations.value[0].quotationId;
      await openQuotation(quotations.value[0]);
    } else {
      selectedQuotationId.value = '';
      selectedVersion.value = null;
      versionHistory.value = [];
    }
  } catch (error) {
    if (sequence !== listRequestSequence) return;
    quotations.value = [];
    selectedQuotationId.value = '';
    selectedVersion.value = null;
    listError.value = error?.message || '报价单读取失败';
  } finally {
    if (sequence === listRequestSequence) loading.value = false;
  }
}

function startCreate() {
  formMode.value = 'create';
  formError.value = '';
  reviewReason.value = '';
  actionNotice.value = '';
  fillForm();
  rotateOperationKey('create');
}

function startEdit() {
  if (!canEdit.value || !selectedVersion.value) return;
  formMode.value = 'edit';
  formError.value = '';
  reviewReason.value = '';
  actionNotice.value = '';
  fillForm(selectedVersion.value);
  rotateOperationKey('save');
}

function cancelForm() {
  formMode.value = 'view';
  formError.value = '';
}

function validateItems() {
  if (!form.items.length) return '报价单至少需要一条明细';
  for (let index = 0; index < form.items.length; index += 1) {
    const item = form.items[index];
    if (!String(item.name || '').trim()) return `第 ${index + 1} 行请填写产品或服务名称`;
    if (quantityToMilli(item.quantity) == null) return `第 ${index + 1} 行数量必须大于 0`;
    if (yuanToFen(item.unitPriceYuan) == null) return `第 ${index + 1} 行单价必须大于等于 0`;
    if (percentToBps(item.discountPercent) == null) return `第 ${index + 1} 行折扣应在 0% 到 100% 之间`;
  }
  return '';
}

function formPayload() {
  return {
    requestId: operationKey(formMode.value === 'create' ? 'create' : 'save'),
    ...(form.quotationNo.trim() ? { quotationNo: form.quotationNo.trim() } : {}),
    customerId: props.customerId || undefined,
    validUntil: form.validUntil || null,
    currency: form.currency,
    items: form.items.map((item) => ({
      name: String(item.name || '').trim(),
      spec: String(item.spec || '').trim() || undefined,
      quantityMilli: quantityToMilli(item.quantity),
      unitPriceFen: yuanToFen(item.unitPriceYuan),
      discountBps: percentToBps(item.discountPercent),
    })),
  };
}

async function saveDraft() {
  const validation = validateItems();
  if (validation) {
    formError.value = validation;
    return;
  }
  const scope = formMode.value === 'create' ? 'create' : 'save';
  const wasCreate = formMode.value === 'create';
  formBusy.value = true;
  formError.value = '';
  actionNotice.value = '';
  try {
    const payload = formMode.value === 'create'
      ? await apiPost('/api/quotations', {
        opportunityId: props.opportunityId,
        ...formPayload(),
      })
      : await api(
        `/api/quotations/${encodeURIComponent(selectedQuotationId.value)}`,
        {
          method: 'PATCH',
          body: {
            ...formPayload(),
            expectedVersion: Number(selectedVersion.value?.version),
          },
        },
      );
    rotateOperationKey(scope);
    const quotation = valueOf(payload).quotation
      || payload?.quotation
      || null;
    formMode.value = 'view';
    if (quotation?.quotationId) {
      selectedQuotationId.value = quotation.quotationId;
    }
    actionNotice.value = wasCreate
      ? `已保存 ${quotation?.quotationNo || '报价草稿'} V${quotation?.version || 1}`
      : '报价版本已保存';
    await loadQuotations();
    if (quotation?.quotationId) {
      const latest = quotations.value.find((item) => (
        String(item.quotationId) === String(quotation.quotationId)
      ));
      if (latest) await openQuotation(latest);
    }
    emit('changed', quotation);
  } catch (error) {
    failOperation(scope, error, '报价草稿保存失败');
  } finally {
    formBusy.value = false;
  }
}

async function submitCurrentVersion() {
  if (!canSubmit.value || !selectedQuotationId.value || !selectedVersion.value) return;
  formBusy.value = true;
  formError.value = '';
  actionNotice.value = '';
  try {
    const payload = await apiPost(
      `/api/quotations/${encodeURIComponent(selectedQuotationId.value)}/versions/${encodeURIComponent(selectedVersion.value.version)}/submit`,
      { requestId: operationKey('submit') },
    );
    rotateOperationKey('submit');
    const quotation = valueOf(payload).quotation || payload?.quotation || null;
    actionNotice.value = quotation?.message || `报价 V${selectedVersion.value.version} 已提交审核`;
    await loadQuotations();
    const latest = quotations.value.find((item) => (
      String(item.quotationId) === String(selectedQuotationId.value)
    ));
    if (latest) await openQuotation(latest);
    emit('changed', quotation);
  } catch (error) {
    failOperation('submit', error, '提交审核失败');
  } finally {
    formBusy.value = false;
  }
}

async function decideCurrentVersion(decision) {
  if (!reviewable.value || !selectedQuotationId.value || !selectedVersion.value) return;
  const reason = reviewReason.value.trim();
  if (decision === 'return' && !reason) {
    formError.value = '退回报价必须填写退回原因';
    return;
  }
  reviewBusy.value = true;
  formError.value = '';
  actionNotice.value = '';
  try {
    const payload = await apiPost(
      `/api/quotations/${encodeURIComponent(selectedQuotationId.value)}/versions/${encodeURIComponent(selectedVersion.value.version)}/decision`,
      {
        requestId: operationKey('review'),
        decision,
        reason: reason || undefined,
      },
    );
    rotateOperationKey('review');
    const quotation = valueOf(payload).quotation || payload?.quotation || null;
    actionNotice.value = decision === 'approve'
      ? `报价 V${selectedVersion.value.version} 已审核通过`
      : `报价 V${selectedVersion.value.version} 已退回`;
    reviewReason.value = '';
    await loadQuotations();
    const latest = quotations.value.find((item) => (
      String(item.quotationId) === String(selectedQuotationId.value)
    ));
    if (latest) await openQuotation(latest);
    emit('changed', quotation);
  } catch (error) {
    failOperation('review', error, decision === 'approve' ? '审核通过失败' : '退回报价失败');
  } finally {
    reviewBusy.value = false;
  }
}

function openExport(version) {
  if (!selectedQuotationId.value || !version) return;
  const url = `/api/quotations/${encodeURIComponent(selectedQuotationId.value)}/versions/${encodeURIComponent(version)}/export`;
  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

watch(
  () => props.opportunityId,
  () => {
    selectedQuotationId.value = '';
    selectedVersion.value = null;
    versionHistory.value = [];
    formMode.value = 'view';
    formError.value = '';
    actionNotice.value = '';
    loadCurrentRole();
    loadQuotations();
  },
  { immediate: true },
);
</script>

<template>
  <section class="quotation-panel" :class="{ mobile }" aria-label="商机报价单">
    <header class="qp-masthead">
      <div class="qp-masthead-copy">
        <span class="qp-series">报价台账</span>
        <h4>商业报价，版本留痕</h4>
        <p>金额、折扣与审核结论都绑定到具体版本。技术资料和商业报价分开授权。</p>
      </div>
      <div class="qp-masthead-actions">
        <button
          class="button secondary compact"
          type="button"
          :disabled="loading"
          @click="loadQuotations"
        >
          <AppIcon name="refresh" :size="15" />
          刷新
        </button>
        <button
          v-if="canCreate"
          class="button primary compact qp-new-button"
          type="button"
          @click="startCreate"
        >
          <AppIcon name="plus" :size="15" />
          新建报价
        </button>
      </div>
    </header>

    <div v-if="actionNotice" class="inline-alert qp-success" role="status">
      <AppIcon name="check" :size="16" />
      <span>{{ actionNotice }}</span>
    </div>
    <div v-if="formError" class="inline-alert" role="alert">
      <AppIcon name="alert" :size="16" />
      <span>{{ formError }}</span>
    </div>

    <StateBlock
      v-if="loading && !quotations.length"
      tone="loading"
      title="正在读取报价单"
      description="读取商机独立报价实体与版本历史。"
    />
    <StateBlock
      v-else-if="listError"
      tone="error"
      title="报价单读取失败"
      :description="listError"
      action-label="重试"
      @action="loadQuotations"
    />

    <div v-else class="qp-workbench">
      <aside class="qp-ledger" aria-label="报价单列表">
        <div class="qp-ledger-heading">
          <div><strong>{{ quotations.length }} 份报价</strong><small>最新版本优先</small></div>
          <StatusPill tone="neutral" compact>{{ customerName || '当前商机' }}</StatusPill>
        </div>
        <div v-if="quotations.length" class="qp-ledger-list">
          <button
            v-for="quotation in quotations"
            :key="quotation.quotationId"
            class="qp-ledger-row"
            :class="{ active: String(quotation.quotationId) === String(selectedQuotationId) }"
            type="button"
            :disabled="formMode !== 'view'"
            @click="openQuotation(quotation)"
          >
            <span class="qp-ledger-main">
              <b>{{ quotation.quotationNo }}</b>
              <small>V{{ quotation.version }} · {{ itemCount(quotation) }} 条明细</small>
            </span>
            <span class="qp-ledger-side">
              <strong>{{ displayAmount(quotation) }}</strong>
              <StatusPill :tone="statusTone(quotation.status)" compact>
                {{ statusLabel(quotation.status) }}
              </StatusPill>
            </span>
          </button>
        </div>
        <div v-else class="qp-empty-ledger">
          <AppIcon name="contract" :size="24" />
          <strong>还没有报价</strong>
          <p>新建后先生成草稿，提交审核前不会对外生效。</p>
          <button
            v-if="canCreate"
            class="button primary compact"
            type="button"
            @click="startCreate"
          >
            新建第一份报价
          </button>
        </div>
      </aside>

      <div class="qp-document">
        <div v-if="formMode !== 'view'" class="qp-form">
          <div class="qp-form-heading">
            <div>
              <span>{{ formMode === 'create' ? '新建报价草稿' : `编辑 ${form.quotationNo || '报价'} 最新版本` }}</span>
              <strong>{{ canCreate ? '填写明细，保存后进入版本链' : '当前岗位无商业报价权限' }}</strong>
            </div>
            <button class="icon-button" type="button" aria-label="关闭报价表单" @click="cancelForm">
              <AppIcon name="close" :size="16" />
            </button>
          </div>

          <div class="qp-form-meta">
            <label>
              <span>报价编号</span>
              <input v-model="form.quotationNo" type="text" maxlength="80" placeholder="留空由系统生成" />
            </label>
            <label>
              <span>有效期至</span>
              <input v-model="form.validUntil" type="date" />
              <small>提交审核前必须填写。</small>
            </label>
            <label>
              <span>客户 / 商机</span>
              <div class="qp-static-field">
                <b>{{ customerName || '未关联客户' }}</b>
                <small>{{ selectedSummary?.opportunityId || opportunityId }}</small>
              </div>
            </label>
          </div>

          <div class="qp-item-editor">
            <div class="qp-item-head">
              <span>产品 / 服务</span>
              <span>规格</span>
              <span>数量</span>
              <span>单价（元）</span>
              <span>折扣</span>
              <span />
            </div>
            <div v-for="(item, index) in form.items" :key="item.clientId" class="qp-item-row">
              <label><span>产品 / 服务</span><input v-model="item.name" type="text" maxlength="200" /></label>
              <label><span>规格</span><input v-model="item.spec" type="text" maxlength="500" /></label>
              <label><span>数量</span><input v-model="item.quantity" type="number" min="0.001" step="0.001" /></label>
              <label><span>单价（元）</span><input v-model="item.unitPriceYuan" type="number" min="0" step="0.01" /></label>
              <label><span>折扣</span><input v-model="item.discountPercent" type="number" min="0" max="100" step="0.01" /></label>
              <button
                class="icon-button qp-remove-item"
                type="button"
                aria-label="删除报价明细"
                :disabled="form.items.length <= 1"
                @click="removeFormItem(index)"
              >
                <AppIcon name="trash" :size="15" />
              </button>
            </div>
            <button class="button ghost compact qp-add-item" type="button" @click="addFormItem">
              <AppIcon name="plus" :size="15" />
              添加明细
            </button>
          </div>

          <div class="qp-form-total">
            <div><small>系统预览合计</small><strong>{{ moneyFen(previewTotalFen) }}</strong></div>
            <p>保存时服务端按整数分重新计算，客户端合计仅用于填写预览。</p>
          </div>
          <div class="qp-form-actions">
            <button class="button ghost" type="button" :disabled="formBusy" @click="cancelForm">取消</button>
            <button class="button primary" type="button" :disabled="formBusy" @click="saveDraft">
              {{ formBusy ? '保存中…' : formMode === 'create' ? '保存报价草稿' : '保存为新版本' }}
            </button>
          </div>
        </div>

        <template v-else-if="versionLoading">
          <StateBlock tone="loading" title="正在读取报价版本" />
        </template>
        <StateBlock
          v-else-if="versionError"
          tone="error"
          title="报价版本读取失败"
          :description="versionError"
          action-label="重试"
          @action="loadQuotations"
        />
        <template v-else-if="selectedVersion">
          <header class="qp-document-head">
            <div>
              <span class="qp-document-no">{{ selectedVersion.quotationNo }}</span>
              <h5>V{{ selectedVersion.version }} 报价单</h5>
              <p>{{ customerName || '未关联客户' }} · 有效期至 {{ dateOnly(selectedVersion.validUntil) }}</p>
            </div>
            <div class="qp-document-status">
              <StatusPill :tone="statusTone(selectedVersion.status)">
                {{ statusLabel(selectedVersion.status) }}
              </StatusPill>
              <small>更新 {{ dateTime(selectedVersion.updatedAt) }}</small>
            </div>
          </header>

          <div class="qp-document-meta">
            <div><small>创建人</small><strong>{{ selectedVersion.createdByName || selectedVersion.createdBy || '未记录' }}</strong></div>
            <div><small>报价币种</small><strong>{{ selectedVersion.currency || 'CNY' }}</strong></div>
            <div><small>明细数量</small><strong>{{ itemCount(selectedVersion) }} 项</strong></div>
            <div><small>审核人</small><strong>{{ selectedVersion.reviewerName || '尚未审核' }}</strong></div>
          </div>

          <div class="qp-version-strip" aria-label="报价版本历史">
            <button
              v-for="version in versionHistory"
              :key="`${version.quotationId}-${version.version}`"
              type="button"
              :class="{ active: Number(version.version) === Number(selectedVersion.version) }"
              @click="loadVersion(version.version)"
            >
              <b>V{{ version.version }}</b>
              <span>{{ statusLabel(version.status) }}</span>
              <small>{{ displayAmount(version) }}</small>
            </button>
          </div>

          <div class="qp-price-sheet">
            <div class="qp-price-head">
              <span>产品 / 服务</span>
              <span>规格</span>
              <span>数量</span>
              <span>单价</span>
              <span>折扣</span>
              <span>小计</span>
            </div>
            <div
              v-for="item in selectedVersion.items"
              :key="item.id"
              class="qp-price-row"
            >
              <strong>{{ item.name }}</strong>
              <span>{{ item.spec || '—' }}</span>
              <span>{{ Number(item.quantityMilli || 0) / 1000 }}</span>
              <span>{{ item.unitPriceFen == null ? '不可见' : moneyFen(item.unitPriceFen) }}</span>
              <span>{{ item.discountBps == null ? '不可见' : `${Number(item.discountBps) / 100}%` }}</span>
              <b>{{ item.subtotalFen == null ? '不可见' : moneyFen(item.subtotalFen) }}</b>
            </div>
            <div class="qp-price-total">
              <span>报价合计</span>
              <strong>{{ displayAmount(selectedVersion) }}</strong>
            </div>
          </div>

          <div v-if="selectedVersion.reviewReason" class="qp-review-note">
            <strong>审核意见</strong>
            <p>{{ selectedVersion.reviewReason }}</p>
            <small>{{ selectedVersion.reviewerName || '审核人' }} · {{ dateTime(selectedVersion.decidedAt) }}</small>
          </div>

          <div v-if="reviewable" class="qp-review-box">
            <label>
              <span>审核意见</span>
              <textarea v-model="reviewReason" rows="3" placeholder="通过可不填，退回必须填写具体原因。" />
            </label>
            <div>
              <button
                class="button secondary"
                type="button"
                :disabled="reviewBusy"
                @click="decideCurrentVersion('return')"
              >
                退回修改
              </button>
              <button
                class="button primary"
                type="button"
                :disabled="reviewBusy"
                @click="decideCurrentVersion('approve')"
              >
                {{ reviewBusy ? '处理中…' : '审核通过' }}
              </button>
            </div>
          </div>

          <footer class="qp-document-actions">
            <span>
              {{ selectedVersion.status === 'APPROVED'
                ? '该版本已审核通过，可导出对外使用。'
                : '未通过版本仅可内部预览，不能作为正式报价。' }}
            </span>
            <div>
              <button class="button secondary" type="button" @click="openExport(selectedVersion.version)">
                <AppIcon name="download" :size="15" />
                {{ selectedVersion.status === 'APPROVED' ? '打开 PDF 预览' : '内部预览' }}
              </button>
              <button
                v-if="canEdit"
                class="button secondary"
                type="button"
                @click="startEdit"
              >
                <AppIcon name="edit" :size="15" />
                编辑新版本
              </button>
              <button
                v-if="canSubmit"
                class="button primary"
                type="button"
                :disabled="formBusy"
                @click="submitCurrentVersion"
              >
                {{ formBusy ? '提交中…' : '提交审核' }}
              </button>
            </div>
          </footer>
        </template>
        <StateBlock
          v-else
          title="选择一份报价查看"
          description="左侧列出当前商机的独立报价单和最新版本。"
        />
      </div>
    </div>
  </section>
</template>

<style scoped>
.quotation-panel {
  --qp-forest: #173e33;
  --qp-forest-soft: #245548;
  --qp-ink: #1d2d27;
  --qp-muted: #68766f;
  --qp-rule: #dfe6e1;
  --qp-paper: #fbfcf9;
  --qp-gold: #b8832d;
  --qp-gold-pale: #fbf1dc;
  display: grid;
  gap: 14px;
  min-width: 0;
  color: var(--qp-ink);
}

.qp-masthead {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 24px;
  padding: 22px 24px 20px;
  border-radius: 11px;
  background:
    radial-gradient(circle at 88% 20%, rgba(196, 160, 87, 0.2), transparent 28%),
    linear-gradient(128deg, var(--qp-forest), var(--qp-forest-soft));
  color: #fff;
}

.qp-series {
  display: inline-block;
  margin-bottom: 10px;
  color: #e6c27e;
  font-size: 11px;
  font-weight: 750;
  letter-spacing: 0.13em;
}

.qp-masthead h4 {
  margin: 0;
  color: #fff;
  font-size: clamp(21px, 2.2vw, 28px);
  letter-spacing: -0.025em;
}

.qp-masthead p {
  max-width: 650px;
  margin: 7px 0 0;
  color: rgba(255, 255, 255, 0.72);
  font-size: 12.5px;
  line-height: 1.65;
}

.qp-masthead-actions {
  display: flex;
  gap: 8px;
  flex: none;
}

.qp-masthead .button.secondary {
  border-color: rgba(255, 255, 255, 0.2);
  background: rgba(255, 255, 255, 0.08);
  color: #fff;
}

.qp-new-button {
  border-color: #e6c27e !important;
  background: #e6c27e !important;
  color: #27362e !important;
  box-shadow: none !important;
}

.qp-success {
  border-color: #cbe8df;
  background: #eef9f5;
  color: #156750;
}

.qp-workbench {
  display: grid;
  grid-template-columns: minmax(240px, 0.78fr) minmax(0, 2.2fr);
  gap: 12px;
  align-items: start;
}

.qp-ledger,
.qp-document {
  min-width: 0;
  border: 1px solid var(--qp-rule);
  border-radius: 10px;
  background: #fff;
  box-shadow: 0 4px 16px rgba(21, 47, 37, 0.04);
}

.qp-ledger {
  position: sticky;
  top: 12px;
  overflow: hidden;
}

.qp-ledger-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 16px;
  border-bottom: 1px solid var(--qp-rule);
}

.qp-ledger-heading div {
  display: grid;
  gap: 3px;
}

.qp-ledger-heading strong {
  font-size: 14px;
}

.qp-ledger-heading small {
  color: var(--qp-muted);
  font-size: 11px;
}

.qp-ledger-list {
  display: grid;
}

.qp-ledger-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  padding: 15px 16px;
  border: 0;
  border-bottom: 1px solid #edf1ee;
  background: #fff;
  text-align: left;
  cursor: pointer;
}

.qp-ledger-row:last-child {
  border-bottom: 0;
}

.qp-ledger-row:hover {
  background: #f8faf7;
}

.qp-ledger-row:disabled {
  cursor: not-allowed;
  opacity: 0.58;
}

.qp-ledger-row.active {
  background: #f3f8f5;
  box-shadow: inset 3px 0 var(--qp-forest);
}

.qp-ledger-main,
.qp-ledger-side {
  display: grid;
  gap: 5px;
}

.qp-ledger-main b {
  font-size: 13px;
  line-height: 1.4;
}

.qp-ledger-main small {
  color: var(--qp-muted);
  font-size: 10.5px;
}

.qp-ledger-side {
  justify-items: end;
  flex: none;
}

.qp-ledger-side > strong {
  font-size: 12px;
  color: var(--qp-forest);
}

.qp-empty-ledger {
  display: grid;
  justify-items: start;
  gap: 8px;
  padding: 30px 18px;
  color: var(--qp-muted);
}

.qp-empty-ledger strong {
  color: var(--qp-ink);
}

.qp-empty-ledger p {
  margin: 0 0 7px;
  font-size: 12px;
  line-height: 1.6;
}

.qp-document {
  padding: 18px;
}

.qp-document-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--qp-rule);
}

.qp-document-no {
  color: var(--qp-gold);
  font-size: 11px;
  font-weight: 750;
  letter-spacing: 0.06em;
}

.qp-document-head h5 {
  margin: 5px 0 3px;
  font-size: 21px;
  letter-spacing: -0.02em;
}

.qp-document-head p {
  margin: 0;
  color: var(--qp-muted);
  font-size: 12px;
}

.qp-document-status {
  display: grid;
  justify-items: end;
  gap: 6px;
}

.qp-document-status small {
  color: var(--qp-muted);
  font-size: 10.5px;
}

.qp-document-meta {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 1px;
  margin: 14px 0;
  overflow: hidden;
  border: 1px solid var(--qp-rule);
  border-radius: 8px;
  background: var(--qp-rule);
}

.qp-document-meta div {
  display: grid;
  gap: 4px;
  padding: 11px 12px;
  background: var(--qp-paper);
}

.qp-document-meta small {
  color: var(--qp-muted);
  font-size: 10.5px;
}

.qp-document-meta strong {
  overflow: hidden;
  font-size: 12.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.qp-version-strip {
  display: flex;
  gap: 7px;
  margin: 14px 0;
  overflow-x: auto;
  padding-bottom: 2px;
}

.qp-version-strip button {
  display: grid;
  min-width: 108px;
  gap: 2px;
  padding: 9px 11px;
  border: 1px solid var(--qp-rule);
  border-radius: 7px;
  background: #fff;
  color: var(--qp-ink);
  text-align: left;
  cursor: pointer;
}

.qp-version-strip button.active {
  border-color: var(--qp-forest);
  background: #f3f8f5;
  box-shadow: inset 0 0 0 1px var(--qp-forest);
}

.qp-version-strip b {
  font-size: 12px;
}

.qp-version-strip span,
.qp-version-strip small {
  color: var(--qp-muted);
  font-size: 10px;
}

.qp-price-sheet {
  overflow: hidden;
  border: 1px solid var(--qp-rule);
  border-radius: 8px;
}

.qp-price-head,
.qp-price-row {
  display: grid;
  grid-template-columns: minmax(150px, 1.45fr) minmax(120px, 1fr) 72px 110px 75px 110px;
  gap: 12px;
  align-items: center;
  padding: 10px 12px;
}

.qp-price-head {
  border-bottom: 1px solid var(--qp-rule);
  background: #f3f6f3;
  color: var(--qp-muted);
  font-size: 10.5px;
  font-weight: 750;
}

.qp-price-row {
  min-width: 0;
  border-bottom: 1px solid #edf1ee;
  font-size: 12px;
}

.qp-price-row span {
  overflow: hidden;
  color: var(--qp-muted);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.qp-price-row b {
  color: var(--qp-forest);
}

.qp-price-total {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 30px;
  padding: 16px;
  background: linear-gradient(90deg, #fff, #fbf7ee);
}

.qp-price-total span {
  color: var(--qp-muted);
  font-size: 12px;
}

.qp-price-total strong {
  min-width: 170px;
  border-top: 2px solid var(--qp-gold);
  padding-top: 7px;
  color: var(--qp-forest);
  font-size: 23px;
  text-align: right;
}

.qp-review-note,
.qp-review-box {
  margin-top: 13px;
  padding: 13px 14px;
  border: 1px solid #ead7b4;
  border-radius: 8px;
  background: var(--qp-gold-pale);
}

.qp-review-note p {
  margin: 5px 0;
  line-height: 1.6;
}

.qp-review-note small {
  color: var(--qp-muted);
}

.qp-review-box {
  display: grid;
  gap: 11px;
}

.qp-review-box label {
  display: grid;
  gap: 6px;
}

.qp-review-box textarea,
.qp-form input,
.qp-form textarea {
  width: 100%;
  min-width: 0;
  border: 1px solid #d8e0db;
  border-radius: 7px;
  background: #fff;
  color: var(--qp-ink);
}

.qp-review-box textarea {
  padding: 10px;
  resize: vertical;
}

.qp-review-box > div {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.qp-document-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  margin-top: 16px;
  padding-top: 15px;
  border-top: 1px solid var(--qp-rule);
}

.qp-document-actions > span {
  max-width: 470px;
  color: var(--qp-muted);
  font-size: 11.5px;
  line-height: 1.6;
}

.qp-document-actions > div {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}

.qp-form {
  display: grid;
  gap: 17px;
}

.qp-form-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--qp-rule);
}

.qp-form-heading > div {
  display: grid;
  gap: 4px;
}

.qp-form-heading span {
  color: var(--qp-gold);
  font-size: 11px;
  font-weight: 750;
}

.qp-form-heading strong {
  font-size: 19px;
}

.qp-form-meta {
  display: grid;
  grid-template-columns: 1fr 0.75fr 1.2fr;
  gap: 12px;
}

.qp-form-meta label,
.qp-item-row label,
.qp-review-box label {
  display: grid;
  gap: 5px;
  min-width: 0;
}

.qp-form-meta label > span,
.qp-review-box label > span {
  color: var(--qp-muted);
  font-size: 11px;
  font-weight: 650;
}

.qp-form input {
  height: 38px;
  padding: 0 10px;
}

.qp-form label small,
.qp-static-field small {
  color: var(--qp-muted);
  font-size: 10px;
  line-height: 1.5;
}

.qp-static-field {
  display: grid;
  gap: 3px;
  min-height: 38px;
  align-content: center;
  padding: 5px 10px;
  overflow: hidden;
  border: 1px solid #e1e7e3;
  border-radius: 7px;
  background: #f7f9f7;
}

.qp-static-field b,
.qp-static-field small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.qp-item-editor {
  overflow: hidden;
  border: 1px solid var(--qp-rule);
  border-radius: 8px;
}

.qp-item-head,
.qp-item-row {
  display: grid;
  grid-template-columns: minmax(160px, 1.4fr) minmax(120px, 1fr) 90px 112px 88px 38px;
  gap: 9px;
  align-items: end;
  padding: 10px 12px;
}

.qp-item-head {
  align-items: center;
  background: #f3f6f3;
  color: var(--qp-muted);
  font-size: 10.5px;
  font-weight: 750;
}

.qp-item-row {
  border-top: 1px solid #edf1ee;
}

.qp-item-row label > span {
  display: none;
}

.qp-item-row .icon-button {
  align-self: center;
}

.qp-add-item {
  margin: 0 12px 12px;
}

.qp-form-total {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  padding: 14px 16px;
  border: 1px solid #ead7b4;
  border-radius: 8px;
  background: #fcf8ef;
}

.qp-form-total div {
  display: grid;
  gap: 4px;
}

.qp-form-total small,
.qp-form-total p {
  color: var(--qp-muted);
  font-size: 11px;
}

.qp-form-total strong {
  color: var(--qp-forest);
  font-size: 22px;
}

.qp-form-total p {
  max-width: 340px;
  margin: 0;
  line-height: 1.55;
}

.qp-form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.quotation-panel.mobile .qp-masthead,
.quotation-panel.mobile .qp-document-head,
.quotation-panel.mobile .qp-document-actions,
.quotation-panel.mobile .qp-form-total {
  align-items: stretch;
  flex-direction: column;
}

.quotation-panel.mobile .qp-masthead {
  padding: 18px;
}

.quotation-panel.mobile .qp-masthead-actions {
  width: 100%;
}

.quotation-panel.mobile .qp-masthead-actions .button {
  flex: 1;
}

.quotation-panel.mobile .qp-workbench {
  grid-template-columns: 1fr;
}

.quotation-panel.mobile .qp-ledger {
  position: static;
}

.quotation-panel.mobile .qp-document {
  padding: 14px;
}

.quotation-panel.mobile .qp-document-meta {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.quotation-panel.mobile .qp-price-head {
  display: none;
}

.quotation-panel.mobile .qp-price-row {
  grid-template-columns: 1fr auto;
  gap: 7px 14px;
  padding: 13px;
}

.quotation-panel.mobile .qp-price-row span:nth-child(2) {
  grid-column: 1 / -1;
}

.quotation-panel.mobile .qp-price-row span:nth-child(3),
.quotation-panel.mobile .qp-price-row span:nth-child(4),
.quotation-panel.mobile .qp-price-row span:nth-child(5) {
  color: var(--qp-muted);
  font-size: 11px;
}

.quotation-panel.mobile .qp-form-meta {
  grid-template-columns: 1fr;
}

.quotation-panel.mobile .qp-item-head {
  display: none;
}

.quotation-panel.mobile .qp-item-row {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: end;
  padding: 13px;
}

.quotation-panel.mobile .qp-item-row label:first-child,
.quotation-panel.mobile .qp-item-row label:nth-child(2) {
  grid-column: 1 / -1;
}

.quotation-panel.mobile .qp-item-row label > span {
  display: block;
  color: var(--qp-muted);
  font-size: 10.5px;
}

.quotation-panel.mobile .qp-remove-item {
  grid-column: 2;
  justify-self: end;
}

.quotation-panel.mobile .qp-document-actions > div,
.quotation-panel.mobile .qp-review-box > div {
  display: grid;
  grid-template-columns: 1fr;
}

.quotation-panel.mobile .qp-document-actions .button,
.quotation-panel.mobile .qp-review-box .button {
  width: 100%;
}

.quotation-panel.mobile .qp-price-total {
  justify-content: space-between;
  padding: 13px;
}

.quotation-panel.mobile .qp-price-total strong {
  min-width: 0;
  font-size: 19px;
}

@media (max-width: 900px) {
  .qp-workbench {
    grid-template-columns: 1fr;
  }

  .qp-ledger {
    position: static;
  }

  .qp-form-meta {
    grid-template-columns: 1fr 1fr;
  }

  .qp-form-meta label:last-child {
    grid-column: 1 / -1;
  }

  .qp-item-head {
    display: none;
  }

  .qp-item-row {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .qp-item-row label:first-child,
  .qp-item-row label:nth-child(2) {
    grid-column: 1 / -1;
  }

  .qp-item-row label > span {
    display: block;
    color: var(--qp-muted);
    font-size: 10.5px;
  }
}
</style>
