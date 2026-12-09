<script setup>
import {
  computed,
  reactive,
  watch,
} from 'vue';
import AppIcon from './AppIcon.vue';
import { useCustomerAdmin } from '../useCustomerAdmin.js';

const props = defineProps({
  customerId: { type: String, default: '' },
  customerName: { type: String, default: '' },
  open: { type: Boolean, default: true },
  mobile: { type: Boolean, default: false },
  staff: { type: Array, default: () => [] },
});

const emit = defineEmits(['close', 'changed', 'opportunity-draft']);

const idSource = computed(() => String(props.customerId || '').trim());
const admin = useCustomerAdmin({
  customerId: idSource,
  autoLoad: false,
});
const {
  customer,
  entities,
  contacts,
  collaborators,
  bindings,
  stableCompanies,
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
} = admin;

const reattachTargets = reactive({});
const operationStatus = reactive({
  loading: false,
  value: null,
  error: '',
});

const tabs = computed(() => [
  { key: 'overview', label: '概况', visible: true },
  { key: 'contacts', label: '联系人', visible: true },
  { key: 'collaboration', label: '协作成员', visible: canCollaborate.value || collaborators.value.length > 0 },
  { key: 'bindings', label: '稳定关联', visible: canEdit.value || bindings.value.length > 0 },
  { key: 'history', label: '负责人与变更', visible: true },
  { key: 'opportunity', label: '新建商机', visible: canCreateOpportunity.value },
].filter((item) => item.visible));

const title = computed(() => customer.value?.name || props.customerName || '客户档案');
const ownerLabel = computed(() => (
  personName(customer.value?.ownerUserid) || '待分配'
));
const transferOwnerOptions = computed(() => (props.staff || [])
  .filter((person) => person.userid && String(person.userid) !== String(customer.value?.ownerUserid || '')));

function personName(userid) {
  const id = String(userid || '').trim();
  if (!id) return '';
  const person = (props.staff || []).find((item) => String(item.userid || '') === id);
  return person?.name || '未识别成员';
}

function dateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString('zh-CN', { hour12: false })
    : String(value);
}

function valueText(value) {
  if (value == null || value === '') return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function contactPhoneText(item) {
  if (item.phoneMasked) return '电话已隐藏';
  return item.phone || '未填写电话';
}

function contactEmailText(item) {
  if (item.emailMasked) return '邮箱已隐藏';
  return item.email || '未填写邮箱';
}

const historyEntries = computed(() => {
  const owner = (history.value.ownerHistory || []).map((item) => ({
    id: `owner-${item.id}`,
    category: '负责人变更',
    actor: personName(item.actorUserid),
    createdAt: item.createdAt,
    detail: `${personName(item.fromOwnerUserid) || '未分配'} → ${personName(item.toOwnerUserid)}`,
    reason: item.reason,
  }));
  const changes = (history.value.changes || []).map((item) => ({
    id: `change-${item.id}`,
    category: item.changeType,
    actor: personName(item.actorUserid),
    createdAt: item.createdAt,
    detail: valueText(item.diff),
    reason: '',
  }));
  const contactChanges = (history.value.contactHistory || []).map((item) => ({
    id: `contact-${item.id}`,
    category: item.action,
    actor: personName(item.actorUserid),
    createdAt: item.createdAt,
    detail: valueText(item.diff),
    reason: '',
  }));
  return [...owner, ...changes, ...contactChanges]
    .sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')));
});

async function loadWhenOpen() {
  if (props.open && idSource.value) await load();
}

watch(
  [() => props.open, idSource],
  loadWhenOpen,
  { immediate: true },
);

watch(activeTab, (tab) => {
  if (tab === 'history' && idSource.value && !history.value.changes.length) {
    loadHistory();
  }
});

async function submitCustomer() {
  try {
    await saveCustomer();
    emit('changed', { action: 'customer.updated', customerId: idSource.value });
  } catch {
    // The hook keeps the actionable error visible.
  }
}

async function submitTransfer() {
  try {
    const result = await transferOwner();
    if (result) emit('changed', { action: 'customer.transferred', result });
  } catch {
    // The hook keeps the actionable error visible.
  }
}

async function submitCollaborator() {
  try {
    const result = await addCollaborator();
    if (result) emit('changed', { action: 'customer.collaborator-added', result });
  } catch {
    // The hook keeps the actionable error visible.
  }
}

async function removeCollaboratorMember(item) {
  try {
    const result = await removeCollaborator(item);
    if (result) emit('changed', { action: 'customer.collaborator-removed', result });
  } catch {
    // The hook keeps the actionable error visible.
  }
}

async function submitContact() {
  try {
    const result = await saveContact();
    if (result) emit('changed', { action: 'customer.contact-saved', result });
  } catch {
    // The hook keeps the actionable error visible.
  }
}

async function detachContactRecord(item) {
  if (!item?.id) return;
  try {
    const result = await detachContact(item);
    if (result) emit('changed', { action: 'customer.contact-detached', result });
  } catch {
    // The hook keeps the actionable error visible.
  }
}

async function reattachContactRecord(item) {
  const entityId = reattachTargets[item.id];
  if (!entityId) return;
  try {
    const result = await reattachContact(item, entityId);
    if (result) {
      delete reattachTargets[item.id];
      emit('changed', { action: 'customer.contact-reattached', result });
    }
  } catch {
    // The hook keeps the actionable error visible.
  }
}

async function submitBinding() {
  try {
    const result = await bindStableObject();
    if (result) emit('changed', { action: 'customer.binding-added', result });
  } catch {
    // The hook keeps the actionable error visible.
  }
}

async function submitOpportunityDraft() {
  try {
    const result = await createOpportunityDraft();
    if (result) emit('opportunity-draft', result);
  } catch {
    // The hook keeps the actionable error visible.
  }
}

async function inspectOperation() {
  operationStatus.loading = true;
  operationStatus.error = '';
  try {
    operationStatus.value = await checkOperation();
    if (!operationStatus.value) {
      operationStatus.error = '暂未查到执行结果';
    }
  } finally {
    operationStatus.loading = false;
  }
}

function switchTab(tab) {
  resetFeedback();
  activeTab.value = tab;
}
</script>

<template>
  <section
    v-if="open"
    class="customer-admin"
    :class="{ 'is-mobile': mobile }"
    role="region"
    aria-label="客户业务办理"
  >
    <header class="cap-header">
      <div class="cap-heading">
        <span class="cap-eyebrow">CUSTOMER OPERATIONS</span>
        <h2>{{ title }}</h2>
        <p>负责人 {{ ownerLabel }} · 客户档案已同步</p>
      </div>
      <button class="icon-button" type="button" aria-label="关闭客户办理" @click="emit('close')">
        ×
      </button>
    </header>

    <div v-if="loading" class="cap-state loading">
      <span class="spinner" />
      <strong>正在读取客户档案</strong>
      <p>同时核验客户权限、联系人和历史记录。</p>
    </div>
    <div v-else-if="forbidden" class="cap-state error">
      <AppIcon name="alert" :size="26" />
      <strong>当前账号无权查看该客户</strong>
      <p>客户归属、协作范围或字段权限校验未通过。</p>
    </div>
    <div v-else-if="loadError" class="cap-state error">
      <AppIcon name="alert" :size="26" />
      <strong>客户档案读取失败</strong>
      <p>{{ loadError }}</p>
      <button class="button secondary" type="button" @click="load">重试</button>
    </div>

    <template v-else>
      <nav class="cap-tabs" aria-label="客户详情页签">
        <button
          v-for="tab in tabs"
          :key="tab.key"
          type="button"
          :class="{ active: activeTab === tab.key }"
          @click="switchTab(tab.key)"
        >
          {{ tab.label }}
        </button>
      </nav>

      <div v-if="actionError" class="cap-alert error" role="alert">
        <AppIcon name="alert" :size="18" />
        <div>
          <strong>{{ actionError }}</strong>
          <p v-if="lastFailedOperation?.unknown">
            请求 {{ lastFailedOperation.requestId }} 结果未知。先查询执行状态，不要换新请求重复提交。
          </p>
        </div>
        <button
          v-if="lastFailedOperation?.unknown"
          class="text-button"
          type="button"
          :disabled="operationStatus.loading"
          @click="inspectOperation"
        >
          {{ operationStatus.loading ? '查询中…' : '查询结果' }}
        </button>
      </div>
      <div v-if="operationStatus.value" class="cap-alert neutral">
        <span>执行状态：{{ operationStatus.value.status || 'UNKNOWN' }}</span>
        <code v-if="operationStatus.value.resultKnown">{{ valueText(operationStatus.value.result) }}</code>
      </div>
      <div v-if="operationStatus.error" class="cap-alert warning">{{ operationStatus.error }}</div>
      <div v-if="notice" class="cap-alert success">{{ notice }}</div>

      <div class="cap-body">
        <section v-if="activeTab === 'overview'" class="cap-grid two">
          <article class="cap-card">
            <div class="cap-card-head">
              <div>
                <small>PROFILE</small>
                <h3>客户资料</h3>
              </div>
              <span class="cap-chip">版本 {{ customer?.revision || 1 }}</span>
            </div>
            <form class="cap-form" @submit.prevent="submitCustomer">
              <label>
                客户名称
                <input v-model="customerForm.name" :disabled="!canEdit || saving" maxlength="300" />
              </label>
              <div class="cap-form-row">
                <label>
                  行业
                  <input v-model="customerForm.industry" :disabled="!canEdit || saving" maxlength="120" />
                </label>
                <label>
                  地区
                  <input v-model="customerForm.region" :disabled="!canEdit || saving" maxlength="120" />
                </label>
              </div>
              <label>
                下次跟进
                <input v-model="customerForm.nextFollowupAt" type="date" :disabled="!canEdit || saving" />
              </label>
              <div class="cap-form-actions">
                <span v-if="!canEdit">当前账号只读。</span>
                <button v-else class="button primary" type="submit" :disabled="saving">
                  {{ saving ? '保存中…' : '保存客户资料' }}
                </button>
              </div>
            </form>
          </article>

          <article class="cap-card">
            <div class="cap-card-head">
              <div>
                <small>OWNERSHIP</small>
                <h3>负责人转交</h3>
              </div>
              <AppIcon name="user" :size="22" />
            </div>
            <div v-if="canTransfer" class="cap-form">
              <label>
                接收人
                <select v-model="transferForm.toOwnerUserid" :disabled="saving">
                  <option value="">请选择已认证员工</option>
                  <option v-for="person in transferOwnerOptions" :key="person.userid" :value="person.userid">
                    {{ person.name }}{{ person.dept ? ` · ${person.dept}` : '' }}
                  </option>
                </select>
              </label>
              <label>
                转交原因
                <textarea v-model="transferForm.reason" :disabled="saving" rows="3" maxlength="1000" />
              </label>
              <button class="button secondary danger" type="button" :disabled="saving" @click="submitTransfer">
                确认转交负责人
              </button>
            </div>
            <div v-else class="cap-empty compact">
              <strong>当前账号不能转交客户</strong>
              <p>负责人转交要求客户维护权限和已认证接收人。</p>
            </div>
          </article>

          <article class="cap-card metric-card">
            <small>CONTACTS</small>
            <strong>{{ contacts.length }}</strong>
            <span>有效联系人</span>
          </article>
          <article class="cap-card metric-card">
            <small>COLLABORATORS</small>
            <strong>{{ collaborators.length }}</strong>
            <span>协作成员</span>
          </article>
          <article class="cap-card metric-card">
            <small>STABLE LINKS</small>
            <strong>{{ bindings.length }}</strong>
            <span>稳定对象关联</span>
          </article>
        </section>

        <section v-else-if="activeTab === 'contacts'" class="cap-card">
          <div class="cap-card-head">
            <div>
              <small>CONTACTS</small>
              <h3>联系人</h3>
              <p>电话和邮箱按客户对象范围与岗位权限返回。</p>
            </div>
            <button v-if="canEdit" class="button primary" type="button" @click="openCreateContact">
              <AppIcon name="plus" :size="16" /> 新增联系人
            </button>
          </div>

          <div v-if="!contacts.length" class="cap-empty">
            <strong>暂无联系人</strong>
            <p>新增联系人后可标记主联系人并维护授权电话。</p>
          </div>
          <div v-else class="cap-list">
            <article v-for="item in contacts" :key="item.id" class="cap-row">
              <div class="cap-avatar">{{ String(item.name || '联').slice(0, 1) }}</div>
              <div class="cap-row-main">
                <div>
                  <strong>{{ item.name }}</strong>
                  <span v-if="item.isPrimary" class="cap-chip gold">主联系人</span>
                  <span v-if="item.status === 'DETACHED'" class="cap-chip muted">已解除</span>
                </div>
                <p>{{ item.title || '未填写职务' }} · {{ contactEmailText(item) }}</p>
                <a
                  v-if="!item.phoneMasked && item.phone"
                  :href="`tel:${item.phone}`"
                  class="phone-link"
                >{{ contactPhoneText(item) }}</a>
                <span v-else class="muted-text">{{ contactPhoneText(item) }}</span>
              </div>
              <div v-if="canEdit" class="cap-row-actions">
                <button class="button secondary small" type="button" @click="openEditContact(item)">
                  编辑
                </button>
                <button
                  v-if="item.status !== 'DETACHED'"
                  class="button secondary small danger"
                  type="button"
                  :disabled="saving"
                  @click="detachContactRecord(item)"
                >
                  解除
                </button>
                <template v-else>
                  <select v-model="reattachTargets[item.id]">
                    <option value="">选择主体</option>
                    <option v-for="entity in entities" :key="entity.id" :value="entity.id">
                      {{ entity.full_name || entity.name || entity.id }}
                    </option>
                  </select>
                  <button
                    class="button secondary small"
                    type="button"
                    :disabled="saving || !reattachTargets[item.id]"
                    @click="reattachContactRecord(item)"
                  >
                    重新关联
                  </button>
                </template>
              </div>
            </article>
          </div>
        </section>

        <section v-else-if="activeTab === 'collaboration'" class="cap-grid two">
          <article class="cap-card">
            <div class="cap-card-head">
              <div>
                <small>COLLABORATION</small>
                <h3>协作成员</h3>
              </div>
            </div>
            <form v-if="canCollaborate" class="cap-form compact-form" @submit.prevent="submitCollaborator">
              <label>
                已认证成员
                <select v-model="collaboratorForm.userid" :disabled="saving">
                  <option value="">请选择成员</option>
                  <option v-for="person in staff" :key="person.userid" :value="person.userid">
                    {{ person.name }}{{ person.dept ? ` · ${person.dept}` : '' }}
                  </option>
                </select>
              </label>
              <button class="button primary" type="submit" :disabled="saving">添加协作成员</button>
            </form>
            <div v-if="!collaborators.length" class="cap-empty compact">
              <strong>暂无协作成员</strong>
              <p>只有获得共享范围的成员才能读取客户详情。</p>
            </div>
            <div v-else class="cap-list bordered">
              <article v-for="member in collaborators" :key="member.userid" class="cap-row">
                <div class="cap-avatar small">{{ String(member.name || '协').slice(0, 1) }}</div>
                <div class="cap-row-main">
                  <strong>{{ member.name }}</strong>
                  <p>协作成员 · {{ dateTime(member.createdAt) }}</p>
                </div>
                <button
                  v-if="canCollaborate"
                  class="button secondary small danger"
                  type="button"
                  :disabled="saving"
                  @click="removeCollaboratorMember(member)"
                >
                  移除
                </button>
              </article>
            </div>
          </article>
          <article class="cap-card">
            <small>SHARING SCOPE</small>
            <h3>共享规则</h3>
            <p class="cap-copy">
              协作成员能读取客户、联系人被隐藏字段和客户关联业务。添加成员会写入客户对象共享范围。
            </p>
            <div class="scope-preview">
              <span>负责人</span><strong>{{ ownerLabel }}</strong>
              <span>协作成员</span><strong>{{ collaborators.length }} 人</strong>
              <span>客户版本</span><strong>{{ customer?.revision || 1 }}</strong>
            </div>
          </article>
        </section>

        <section v-else-if="activeTab === 'bindings'" class="cap-grid two">
          <article class="cap-card">
            <div class="cap-card-head">
              <div>
                <small>STABLE IDS</small>
                <h3>稳定对象关联</h3>
              </div>
            </div>
            <form v-if="canEdit" class="cap-form compact-form" @submit.prevent="submitBinding">
              <label>
                对象类型
                <select v-model="bindingForm.objectType" :disabled="saving">
                  <option value="company">公司 companyId</option>
                  <option value="account">账户 accountId</option>
                  <option value="entity">签约主体 entityId</option>
                </select>
              </label>
              <label>
                稳定对象 ID
                <input v-model="bindingForm.objectId" :disabled="saving" />
              </label>
              <button class="button primary" type="submit" :disabled="saving">绑定稳定对象</button>
            </form>
            <div v-if="!bindings.length" class="cap-empty compact">
              <strong>尚未绑定稳定对象</strong>
              <p>未绑定时，不能按名称创建或关联正式商机。</p>
            </div>
            <div v-else class="cap-list bordered">
              <article v-for="binding in bindings" :key="binding.id" class="cap-row">
                <span class="cap-chip">{{ binding.objectType }}</span>
                <div class="cap-row-main">
                  <strong>{{ binding.objectId }}</strong>
                  <p>{{ dateTime(binding.createdAt) }}</p>
                </div>
              </article>
            </div>
          </article>
          <article class="cap-card">
            <small>RELATION KEYS</small>
            <h3>关联原则</h3>
            <p class="cap-copy">
              公司、账户和签约主体分别保存稳定 ID。正式关系不按名称自动选择，同名对象必须人工消歧。
            </p>
          </article>
        </section>

        <section v-else-if="activeTab === 'history'" class="cap-card">
          <div class="cap-card-head">
            <div>
              <small>AUDIT</small>
              <h3>负责人与变更历史</h3>
            </div>
            <button class="button secondary" type="button" :disabled="historyLoading" @click="loadHistory">
              {{ historyLoading ? '读取中…' : '刷新历史' }}
            </button>
          </div>
          <div v-if="!historyEntries.length" class="cap-empty">
            <strong>暂无变更记录</strong>
            <p>客户资料、转交、协作和联系人变更会写入这里。</p>
          </div>
          <div v-else class="cap-history">
            <article v-for="entry in historyEntries" :key="entry.id">
              <span class="history-dot" />
              <div>
                <div class="history-head">
                  <strong>{{ entry.category }}</strong>
                  <time>{{ dateTime(entry.createdAt) }}</time>
                </div>
                <p>{{ entry.detail }}</p>
                <small>操作人 {{ entry.actor || '系统' }}<template v-if="entry.reason"> · {{ entry.reason }}</template></small>
              </div>
            </article>
          </div>
        </section>

        <section v-else-if="activeTab === 'opportunity'" class="cap-grid two">
          <article class="cap-card">
            <div class="cap-card-head">
              <div>
                <small>OPPORTUNITY DRAFT</small>
                <h3>从客户新建商机</h3>
              </div>
            </div>
            <form class="cap-form" @submit.prevent="submitOpportunityDraft">
              <label>
                关联稳定公司
                <select v-model="opportunityForm.companyId" :disabled="saving">
                  <option value="">请选择已绑定公司</option>
                  <option v-for="binding in stableCompanies" :key="binding.id" :value="binding.objectId">
                    {{ binding.objectId }}
                  </option>
                </select>
              </label>
              <label>
                商机名称
                <input v-model="opportunityForm.name" :disabled="saving" maxlength="200" />
              </label>
              <label>
                需求摘要
                <textarea v-model="opportunityForm.requirementSummary" :disabled="saving" rows="4" />
              </label>
              <div class="cap-form-row">
                <label>
                  预计金额（万元）
                  <input v-model="opportunityForm.estimatedAmountYuan" inputmode="decimal" :disabled="saving" />
                </label>
                <label>
                  预计成交日
                  <input v-model="opportunityForm.expectedCloseDate" type="date" :disabled="saving" />
                </label>
              </div>
              <button
                class="button primary"
                type="submit"
                :disabled="saving || !opportunityForm.companyId"
              >
                {{ saving ? '生成中…' : '生成商机草稿' }}
              </button>
            </form>
          </article>
          <article class="cap-card">
            <small>CONFIRMATION</small>
            <h3>先生成草稿，再明确确认</h3>
            <p class="cap-copy">
              本步骤只生成待确认商机，不直接写正式商机。系统会保留客户稳定 ID、负责人和来源关系。
            </p>
            <div v-if="!stableCompanies.length" class="cap-alert warning">
              该客户尚未绑定公司 ID，不能按名称创建正式商机。
            </div>
            <div v-else class="scope-preview">
              <span>客户</span><strong>{{ customer?.name }}</strong>
              <span>稳定公司</span><strong>{{ opportunityForm.companyId }}</strong>
              <span>创建方式</span><strong>商机草稿 + HITL 确认</strong>
            </div>
          </article>
        </section>
      </div>

      <div v-if="contactEditorOpen" class="cap-modal-layer">
        <form class="cap-modal" @submit.prevent="submitContact">
          <header>
            <div>
              <small>CONTACT FORM</small>
              <h3>{{ contactEditorMode === 'create' ? '新增联系人' : '编辑联系人' }}</h3>
            </div>
            <button class="icon-button" type="button" @click="closeContactEditor">×</button>
          </header>
          <div class="cap-form">
            <label>
              所属主体
              <select v-model="contactForm.entityId" :disabled="saving">
                <option value="">请选择客户主体</option>
                <option v-for="entity in entities" :key="entity.id" :value="entity.id">
                  {{ entity.full_name || entity.name || entity.id }}
                </option>
              </select>
            </label>
            <label>
              姓名
              <input v-model="contactForm.name" :disabled="saving" maxlength="120" />
            </label>
            <label>
              职务
              <input v-model="contactForm.title" :disabled="saving" maxlength="120" />
            </label>
            <div class="cap-form-row">
              <label>
                电话
                <input v-model="contactForm.phone" :disabled="saving" maxlength="80" />
              </label>
              <label>
                邮箱
                <input v-model="contactForm.email" type="email" :disabled="saving" maxlength="200" />
              </label>
            </div>
            <label class="cap-check">
              <input v-model="contactForm.isPrimary" type="checkbox" :disabled="saving" />
              <span>设为主联系人</span>
            </label>
          </div>
          <footer>
            <button class="button secondary" type="button" @click="closeContactEditor">取消</button>
            <button class="button primary" type="submit" :disabled="saving">
              {{ saving ? '保存中…' : '保存联系人' }}
            </button>
          </footer>
        </form>
      </div>
    </template>
  </section>
</template>

<style scoped>
.customer-admin {
  --cap-green: #123f34;
  --cap-green-2: #1d594a;
  --cap-gold: #c9a55b;
  --cap-paper: #fbfaf5;
  --cap-ink: #1f2b26;
  --cap-muted: #6d7771;
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 540px;
  overflow: hidden;
  color: var(--cap-ink);
  background: var(--cap-paper);
  border: 1px solid rgb(18 63 52 / 12%);
  border-radius: 22px;
  box-shadow: 0 18px 50px rgb(22 48 39 / 12%);
}

.customer-admin.is-mobile {
  position: fixed;
  z-index: 1500;
  inset: 0;
  min-height: 100dvh;
  border: 0;
  border-radius: 0;
}

.cap-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 18px;
  padding: 22px 24px 18px;
  color: #fff;
  background:
    radial-gradient(circle at 82% 12%, rgb(201 165 91 / 25%), transparent 34%),
    linear-gradient(130deg, #10392f, #1b5546);
}

.cap-heading h2,
.cap-heading p,
.cap-card h3,
.cap-card p {
  margin: 0;
}

.cap-heading h2 {
  margin-top: 4px;
  font: 700 clamp(23px, 3vw, 32px) / 1.15 "Noto Sans SC", "Microsoft YaHei", sans-serif;
}

.cap-heading p {
  margin-top: 8px;
  color: rgb(255 255 255 / 68%);
  font-size: 13px;
}

.cap-eyebrow,
.cap-card small {
  color: var(--cap-gold);
  font: 700 10px / 1.4 "IBM Plex Mono", Consolas, monospace;
  letter-spacing: .12em;
}

.icon-button {
  display: grid;
  flex: none;
  width: 34px;
  height: 34px;
  place-items: center;
  border: 1px solid rgb(255 255 255 / 24%);
  border-radius: 50%;
  color: inherit;
  background: transparent;
  font-size: 22px;
  cursor: pointer;
}

.cap-tabs {
  display: flex;
  gap: 4px;
  padding: 0 18px;
  overflow-x: auto;
  border-bottom: 1px solid rgb(18 63 52 / 12%);
  background: #fff;
  scrollbar-width: thin;
}

.cap-tabs button {
  flex: none;
  padding: 14px 13px 11px;
  border: 0;
  border-bottom: 3px solid transparent;
  color: #65716b;
  background: transparent;
  font-weight: 650;
  cursor: pointer;
}

.cap-tabs button.active {
  color: var(--cap-green);
  border-color: var(--cap-gold);
}

.cap-body {
  min-height: 0;
  padding: 18px;
  overflow: auto;
}

.cap-grid {
  display: grid;
  gap: 14px;
}

.cap-grid.two {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.cap-card {
  min-width: 0;
  padding: 18px;
  border: 1px solid rgb(24 63 50 / 10%);
  border-radius: 17px;
  background: #fff;
}

.cap-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  margin-bottom: 16px;
}

.cap-card h3 {
  margin-top: 4px;
  font-size: 18px;
}

.cap-card p,
.cap-copy {
  color: var(--cap-muted);
  font-size: 13px;
  line-height: 1.65;
}

.cap-form {
  display: grid;
  gap: 12px;
}

.cap-form-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.cap-form label {
  display: grid;
  gap: 6px;
  color: #5d6862;
  font-size: 12px;
  font-weight: 650;
}

.cap-form input,
.cap-form select,
.cap-form textarea,
.cap-row select {
  width: 100%;
  min-height: 40px;
  box-sizing: border-box;
  padding: 9px 11px;
  border: 1px solid #d8ded9;
  border-radius: 9px;
  color: var(--cap-ink);
  background: #fff;
  font: inherit;
}

.cap-form textarea {
  resize: vertical;
}

.cap-form input:focus,
.cap-form select:focus,
.cap-form textarea:focus,
.cap-row select:focus {
  outline: 2px solid rgb(201 165 91 / 40%);
  border-color: var(--cap-gold);
}

.cap-form-actions {
  display: flex;
  justify-content: flex-end;
  color: var(--cap-muted);
  font-size: 12px;
}

.compact-form {
  margin-bottom: 14px;
}

.cap-card-head .button,
.button.small {
  min-height: 34px;
  padding: 7px 11px;
  font-size: 12px;
}

.button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 0;
  border-radius: 9px;
  font: inherit;
  font-weight: 650;
  cursor: pointer;
}

.button.primary {
  padding: 10px 15px;
  color: #fff;
  background: var(--cap-green-2);
}

.button.secondary {
  padding: 9px 13px;
  color: var(--cap-green);
  border: 1px solid #d4ddd7;
  background: #fff;
}

.button.danger {
  color: #9d3d36;
  border-color: #ead2cf;
}

.button:disabled {
  cursor: not-allowed;
  opacity: .55;
}

.metric-card {
  display: grid;
  gap: 4px;
}

.metric-card strong {
  color: var(--cap-green);
  font-size: 30px;
}

.metric-card span {
  color: var(--cap-muted);
  font-size: 12px;
}

.cap-empty {
  display: grid;
  min-height: 190px;
  place-content: center;
  place-items: center;
  padding: 24px;
  text-align: center;
  border: 1px dashed #d5ddd7;
  border-radius: 14px;
  background: #fafbf8;
}

.cap-empty.compact {
  min-height: 120px;
}

.cap-empty p {
  max-width: 360px;
}

.cap-list {
  display: grid;
  gap: 10px;
}

.cap-list.bordered {
  padding-top: 8px;
  border-top: 1px solid #edf0ed;
}

.cap-row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  padding: 11px 0;
  border-bottom: 1px solid #edf0ed;
}

.cap-row:last-child {
  border-bottom: 0;
}

.cap-row-main {
  min-width: 0;
  flex: 1;
}

.cap-row-main > div,
.cap-row-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
}

.cap-row-main p {
  margin-top: 3px;
  text-align: left;
}

.cap-avatar {
  display: grid;
  flex: none;
  width: 38px;
  height: 38px;
  place-items: center;
  border-radius: 50%;
  color: #fff;
  background: linear-gradient(135deg, var(--cap-green), #2e7560);
  font-weight: 750;
}

.cap-avatar.small {
  width: 32px;
  height: 32px;
  font-size: 12px;
}

.cap-row-actions {
  margin-left: auto;
}

.cap-row-actions select {
  width: 150px;
}

.phone-link {
  color: var(--cap-green-2);
  font-size: 12px;
  text-decoration: none;
}

.muted-text {
  color: var(--cap-muted);
  font-size: 12px;
}

.cap-chip {
  display: inline-flex;
  padding: 3px 7px;
  border-radius: 99px;
  color: #55625b;
  background: #eef2ee;
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
}

.cap-chip.gold {
  color: #7a5a19;
  background: #f5ead2;
}

.cap-chip.muted {
  color: #777;
  background: #f0f0ed;
}

.cap-alert {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin: 12px 18px 0;
  padding: 11px 13px;
  border-radius: 11px;
  font-size: 12px;
}

.cap-alert p {
  margin: 3px 0 0;
}

.cap-alert.error {
  color: #813830;
  border: 1px solid #ecd2ce;
  background: #fff6f4;
}

.cap-alert.warning {
  color: #75571f;
  border: 1px solid #eadcbb;
  background: #fffaf0;
}

.cap-alert.success {
  color: #285a42;
  border: 1px solid #cfe3d6;
  background: #f2faf5;
}

.cap-alert.neutral {
  color: #3e554c;
  border: 1px solid #d6e0da;
  background: #f7faf8;
}

.text-button {
  margin-left: auto;
  border: 0;
  color: var(--cap-green-2);
  background: transparent;
  font-weight: 700;
  cursor: pointer;
}

.cap-state {
  display: grid;
  min-height: 360px;
  place-content: center;
  place-items: center;
  padding: 30px;
  text-align: center;
}

.cap-state p {
  max-width: 420px;
  color: var(--cap-muted);
}

.cap-state.error {
  color: #863f37;
}

.spinner {
  width: 28px;
  height: 28px;
  margin-bottom: 10px;
  border: 3px solid #dfe7e1;
  border-top-color: var(--cap-green);
  border-radius: 50%;
  animation: spin .8s linear infinite;
}

.scope-preview {
  display: grid;
  grid-template-columns: minmax(90px, .7fr) 1.3fr;
  gap: 0;
  margin-top: 16px;
  overflow: hidden;
  border: 1px solid #e2e8e3;
  border-radius: 12px;
}

.scope-preview span,
.scope-preview strong {
  padding: 10px 12px;
  border-bottom: 1px solid #e2e8e3;
  font-size: 12px;
}

.scope-preview span {
  color: var(--cap-muted);
  background: #f7f9f6;
}

.cap-history {
  display: grid;
}

.cap-history article {
  position: relative;
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr);
  gap: 10px;
  padding: 10px 0;
}

.history-dot {
  width: 9px;
  height: 9px;
  margin-top: 7px;
  border: 2px solid #fff;
  border-radius: 50%;
  background: var(--cap-gold);
  box-shadow: 0 0 0 1px var(--cap-gold);
}

.history-head {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}

.history-head time,
.cap-history small {
  color: var(--cap-muted);
  font-size: 11px;
}

.cap-history p {
  margin: 4px 0;
  overflow-wrap: anywhere;
}

.cap-modal-layer {
  position: absolute;
  z-index: 10;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 18px;
  background: rgb(10 32 26 / 55%);
  backdrop-filter: blur(3px);
}

.cap-modal {
  width: min(620px, 100%);
  max-height: calc(100dvh - 36px);
  overflow: auto;
  border-radius: 18px;
  background: #fff;
  box-shadow: 0 25px 80px rgb(4 22 17 / 28%);
}

.cap-modal > header,
.cap-modal > footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 18px;
  border-bottom: 1px solid #edf0ed;
}

.cap-modal > header h3 {
  margin: 3px 0 0;
}

.cap-modal > header .icon-button {
  color: #536159;
  border-color: #dde4df;
}

.cap-modal > .cap-form {
  padding: 18px;
}

.cap-modal > footer {
  justify-content: flex-end;
  border-top: 1px solid #edf0ed;
  border-bottom: 0;
}

.cap-check {
  display: flex !important;
  grid-template-columns: auto 1fr;
  align-items: center;
  gap: 8px !important;
}

.cap-check input {
  width: auto;
  min-height: auto;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

@media (max-width: 760px) {
  .cap-header {
    padding: 18px 16px 15px;
  }

  .cap-tabs {
    padding: 0 10px;
  }

  .cap-body {
    padding: 12px;
    padding-bottom: calc(88px + env(safe-area-inset-bottom));
  }

  .cap-grid.two,
  .cap-form-row {
    grid-template-columns: 1fr;
  }

  .cap-alert {
    margin-inline: 12px;
  }

  .cap-row {
    align-items: flex-start;
    flex-wrap: wrap;
  }

  .cap-row-actions {
    width: 100%;
    margin-left: 50px;
  }

  .cap-row-actions select {
    flex: 1;
    width: auto;
  }

  .cap-modal-layer {
    position: fixed;
    align-items: end;
    padding: 0;
  }

  .cap-modal {
    width: 100%;
    max-height: 92dvh;
    border-radius: 20px 20px 0 0;
  }

  .cap-modal > footer {
    position: sticky;
    bottom: 0;
    padding-bottom: calc(14px + env(safe-area-inset-bottom));
    background: #fff;
  }
}
</style>
