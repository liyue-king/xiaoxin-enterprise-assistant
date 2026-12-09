<script setup>
import {
  computed,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
} from 'vue';
import AppIcon from './AppIcon.vue';
import StateBlock from './StateBlock.vue';
import StatusPill from './StatusPill.vue';
import { dateTime } from '../format.js';
import { useFollowPlansNotifications } from '../useFollowPlansNotifications.js';

const props = defineProps({
  mobile: { type: Boolean, default: false },
  compact: { type: Boolean, default: false },
  entityType: { type: String, default: '' },
  entityId: { type: String, default: '' },
  entityLabel: { type: String, default: '' },
  staff: { type: Array, default: () => [] },
});
const emit = defineEmits(['open-full', 'changed']);

const {
  plans,
  planLoading,
  planError,
  planActionBusy,
  planFilters,
  selectedPlan,
  planHistory,
  loadFollowPlans,
  createFollowPlan,
  loadFollowPlan,
  closeFollowPlan,
  completeFollowPlan,
  rescheduleFollowPlan,
  cancelFollowPlan,
} = useFollowPlansNotifications();

const createOpen = ref(false);
const completeOpen = ref(false);
const rescheduleOpen = ref(false);
const cancelOpen = ref(false);
const detailOpen = ref(false);
const actionError = ref('');
const completeResult = ref('');
const rescheduleAt = ref('');
const cancelReason = ref('');
const form = reactive({
  title: '',
  description: '',
  entityType: props.entityType,
  entityId: props.entityId,
  remindAt: '',
});

const groups = [
  { key: 'today', label: '今天' },
  { key: 'overdue', label: '逾期' },
  { key: 'upcoming', label: '未来' },
  { key: 'completed', label: '已完成' },
  { key: 'cancelled', label: '已取消' },
];

const selectedList = computed(() => {
  if (!planFilters.group || planFilters.group === 'all') return plans.items;
  return plans.groups[planFilters.group] || [];
});

const compactPlans = computed(() => {
  if (!props.compact) return selectedList.value;
  return [
    ...plans.groups.overdue,
    ...plans.groups.today,
    ...plans.groups.upcoming,
  ].slice(0, 4);
});

function statusLabel(status) {
  return ({
    SCHEDULED: '待完成',
    DONE: '已完成',
    CANCELLED: '已取消',
  }[status] || status || '未设置');
}

function personName(userid) {
  const id = String(userid || '').trim();
  if (!id) return '未设置';
  const person = (props.staff || []).find((item) => String(item.userid || '') === id);
  return person?.name || '未识别成员';
}

function statusTone(plan) {
  if (plan.status === 'DONE') return 'green';
  if (plan.status === 'CANCELLED') return 'neutral';
  const target = Date.parse(plan.remindAt);
  return Number.isFinite(target) && target < Date.now() ? 'red' : 'blue';
}

function planEntityLabel(plan) {
  const labels = {
    customer: '客户',
    company: '客户',
    opportunity: '商机',
    contact: '联系人',
    person: '联系人',
    project: '项目',
    contract: '合同',
  };
  if (!plan.entityType) return '未关联对象';
  return labels[plan.entityType] || plan.entityType;
}

function localDateTime(value) {
  if (!value) return '';
  return String(value).slice(0, 16);
}

function toIso(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

function resetCreate() {
  Object.assign(form, {
    title: '',
    description: '',
    entityType: props.entityType,
    entityId: props.entityId,
    remindAt: '',
  });
  actionError.value = '';
}

function openCreate() {
  resetCreate();
  createOpen.value = true;
}

async function submitCreate() {
  actionError.value = '';
  if (!form.title.trim()) {
    actionError.value = '请填写计划事项';
    return;
  }
  const remindAt = toIso(form.remindAt);
  if (!remindAt) {
    actionError.value = '请选择计划时间';
    return;
  }
  try {
    await createFollowPlan({
      title: form.title.trim(),
      description: form.description.trim(),
      entityType: form.entityType || null,
      entityId: form.entityId.trim() || null,
      remindAt,
      timezone: 'Asia/Shanghai',
    });
    createOpen.value = false;
    emit('changed');
  } catch (error) {
    actionError.value = error?.message || '计划创建失败';
  }
}

async function showDetail(plan) {
  actionError.value = '';
  detailOpen.value = true;
  try {
    await loadFollowPlan(plan);
  } catch (error) {
    actionError.value = error?.message || '计划详情读取失败';
  }
}

function closeDetail() {
  detailOpen.value = false;
  closeFollowPlan();
}

function openComplete(plan) {
  rescheduleOpen.value = false;
  cancelOpen.value = false;
  completeOpen.value = true;
  completeResult.value = '';
  actionError.value = '';
  void showDetail(plan);
}

async function submitComplete() {
  if (!selectedPlan.value?.id) return;
  if (!completeResult.value.trim()) {
    actionError.value = '请填写实际办理结果';
    return;
  }
  try {
    await completeFollowPlan(selectedPlan.value, completeResult.value.trim());
    completeOpen.value = false;
    emit('changed');
  } catch (error) {
    actionError.value = error?.message || '计划完成失败';
  }
}

function openReschedule(plan) {
  completeOpen.value = false;
  cancelOpen.value = false;
  rescheduleOpen.value = true;
  rescheduleAt.value = localDateTime(plan?.remindAt);
  actionError.value = '';
  void showDetail(plan);
}

async function submitReschedule() {
  if (!selectedPlan.value?.id) return;
  const remindAt = toIso(rescheduleAt.value);
  if (!remindAt) {
    actionError.value = '请选择新的计划时间';
    return;
  }
  try {
    await rescheduleFollowPlan(selectedPlan.value, remindAt, 'Asia/Shanghai');
    rescheduleOpen.value = false;
    emit('changed');
  } catch (error) {
    actionError.value = error?.message || '计划改期失败';
  }
}

function openCancel(plan) {
  completeOpen.value = false;
  rescheduleOpen.value = false;
  cancelOpen.value = true;
  cancelReason.value = '';
  actionError.value = '';
  void showDetail(plan);
}

async function submitCancel() {
  if (!selectedPlan.value?.id) return;
  try {
    await cancelFollowPlan(selectedPlan.value, cancelReason.value.trim());
    cancelOpen.value = false;
    emit('changed');
  } catch (error) {
    actionError.value = error?.message || '计划取消失败';
  }
}

function switchGroup(group) {
  planFilters.group = group;
  void loadFollowPlans({ group });
}

function refreshFromWorkspace() {
  const scopedFilters = {
    group: props.compact ? 'all' : planFilters.group,
    entityType: props.entityType || null,
    entityId: props.entityId || null,
  };
  planFilters.entityType = props.entityType || '';
  planFilters.entityId = props.entityId || '';
  void loadFollowPlans(scopedFilters);
}

watch(
  () => [props.entityType, props.entityId],
  () => {
    refreshFromWorkspace();
  },
);

onMounted(() => {
  window.addEventListener('workspace:refresh', refreshFromWorkspace);
  refreshFromWorkspace();
});
onBeforeUnmount(() => {
  window.removeEventListener('workspace:refresh', refreshFromWorkspace);
});
</script>

<template>
  <section
    class="follow-plans"
    :class="{ 'is-mobile': mobile, 'is-compact': compact }"
    aria-label="跟进计划"
  >
    <header class="follow-plans-head">
      <div>
        <p>个人跟进计划</p>
        <h2>{{ compact ? '接下来要做的事' : '跟进计划 · 独立办理' }}</h2>
        <span v-if="compact">按截止时间统一展示，完成时保留实际结果。</span>
        <span v-else>计划、历史与提醒使用同一实体，逾期口径按北京时间。</span>
      </div>
      <div class="follow-plans-actions">
        <button
          v-if="compact"
          class="text-button"
          type="button"
          @click="$emit('open-full')"
        >
          全部计划
        </button>
        <button class="button secondary" type="button" @click="loadFollowPlans()">
          <AppIcon name="refresh" :size="16" /> 刷新
        </button>
        <button class="button primary" type="button" @click="openCreate">
          <AppIcon name="plus" :size="16" /> 新建
        </button>
      </div>
    </header>

    <div v-if="!compact" class="plan-tabs" role="tablist" aria-label="计划分组">
      <button
        v-for="group in groups"
        :key="group.key"
        type="button"
        :class="{ active: planFilters.group === group.key }"
        @click="switchGroup(group.key)"
      >
        {{ group.label }}
        <span>{{ plans.counts[group.key] || 0 }}</span>
      </button>
    </div>

    <StateBlock
      v-if="planError && !selectedList.length"
      tone="error"
      title="跟进计划读取失败"
      :description="planError"
      action-label="重试"
      @action="loadFollowPlans()"
    />
    <StateBlock
      v-else-if="planLoading && !selectedList.length"
      tone="loading"
      title="正在读取跟进计划"
    />
    <StateBlock
      v-else-if="!compactPlans.length"
      title="当前分组没有计划"
      description="新建计划后会同步到提醒服务。"
      action-label="新建计划"
      @action="openCreate"
    />
    <div v-else class="plan-list">
      <article v-for="plan in compactPlans" :key="plan.id" class="plan-row">
        <button class="plan-main" type="button" @click="showDetail(plan)">
          <span class="plan-marker" :class="{ overdue: statusTone(plan) === 'red' }" />
          <div>
            <h3>{{ plan.title }}</h3>
            <p>{{ plan.description || '未填写补充说明' }}</p>
            <small>{{ planEntityLabel(plan) }} · {{ dateTime(plan.remindAt) }}</small>
          </div>
        </button>
        <div class="plan-row-side">
          <StatusPill :tone="statusTone(plan)">{{ statusLabel(plan.status) }}</StatusPill>
          <div v-if="plan.status === 'SCHEDULED'" class="plan-row-actions">
            <button type="button" @click="openComplete(plan)">完成</button>
            <button type="button" @click="openReschedule(plan)">改期</button>
            <button type="button" @click="openCancel(plan)">取消</button>
          </div>
          <button v-else class="text-button" type="button" @click="showDetail(plan)">详情</button>
        </div>
      </article>
    </div>
    <div v-if="planError && selectedList.length" class="inline-warning">
      <AppIcon name="alert" :size="16" /> {{ planError }}
    </div>

    <div v-if="createOpen" class="panel-overlay" role="presentation" @click.self="createOpen = false">
      <section class="panel-dialog" role="dialog" aria-modal="true" aria-labelledby="create-plan-title">
        <header>
          <div><span>新建计划</span><h2 id="create-plan-title">把下一步变成有时间的行动</h2></div>
          <button type="button" aria-label="关闭" @click="createOpen = false"><AppIcon name="close" /></button>
        </header>
        <div class="form-grid">
          <label class="span-2">计划事项<input v-model="form.title" maxlength="240" placeholder="例如：核对客户现场设备清单" /></label>
          <label class="span-2">补充说明<textarea v-model="form.description" rows="3" maxlength="4000" placeholder="需要完成什么、交付什么" /></label>
          <label>
            关联类型
            <select v-model="form.entityType" :disabled="Boolean(entityType)">
              <option value="">不关联业务对象</option>
              <option value="customer">客户</option>
              <option value="opportunity">商机</option>
              <option value="contact">联系人</option>
              <option value="project">项目</option>
              <option value="contract">合同</option>
            </select>
          </label>
          <label>
            关联对象 ID
            <input v-model="form.entityId" :disabled="Boolean(entityId)" placeholder="可选，选择后填写准确 ID" />
          </label>
          <label class="span-2">
            计划时间
            <input v-model="form.remindAt" type="datetime-local" />
          </label>
        </div>
        <p v-if="entityLabel || form.entityType" class="object-context">当前关联：{{ entityLabel || planEntityLabel(form) }}</p>
        <p v-if="actionError" class="form-error">{{ actionError }}</p>
        <footer>
          <button class="button secondary" type="button" @click="createOpen = false">取消</button>
          <button class="button primary" type="button" :disabled="planActionBusy" @click="submitCreate">
            {{ planActionBusy ? '正在保存…' : '创建并设置提醒' }}
          </button>
        </footer>
      </section>
    </div>

    <div
      v-if="completeOpen || rescheduleOpen || cancelOpen || detailOpen"
      class="panel-overlay"
      role="presentation"
      @click.self="closeDetail(); completeOpen = false; rescheduleOpen = false; cancelOpen = false"
    >
      <section class="panel-dialog detail-dialog" role="dialog" aria-modal="true" aria-labelledby="plan-detail-title">
        <header>
          <div>
            <span>{{ completeOpen ? '完成计划' : rescheduleOpen ? '计划改期' : cancelOpen ? '取消计划' : '计划详情' }}</span>
            <h2 id="plan-detail-title">{{ selectedPlan?.title || '正在读取计划…' }}</h2>
          </div>
          <button
            type="button"
            aria-label="关闭"
            @click="closeDetail(); completeOpen = false; rescheduleOpen = false; cancelOpen = false"
          >
            <AppIcon name="close" />
          </button>
        </header>
        <div v-if="selectedPlan" class="plan-detail-body">
          <dl>
            <div><dt>关联对象</dt><dd>{{ planEntityLabel(selectedPlan) }}</dd></div>
            <div><dt>计划时间</dt><dd>{{ dateTime(selectedPlan.remindAt) }}</dd></div>
            <div><dt>当前状态</dt><dd>{{ statusLabel(selectedPlan.status) }}</dd></div>
            <div><dt>负责人</dt><dd>{{ personName(selectedPlan.ownerUserId) }}</dd></div>
          </dl>
          <p>{{ selectedPlan.description || '未填写补充说明' }}</p>
          <div v-if="selectedPlan.result" class="plan-result">
            <strong>实际办理结果</strong>
            <p>{{ selectedPlan.result }}</p>
          </div>
          <label v-if="completeOpen">实际办理结果<textarea v-model="completeResult" rows="4" placeholder="填写实际完成情况，不能只写“已完成”" /></label>
          <label v-else-if="rescheduleOpen">新的计划时间<input v-model="rescheduleAt" type="datetime-local" /></label>
          <label v-else-if="cancelOpen">取消原因（可选）<textarea v-model="cancelReason" rows="3" /></label>
          <p v-if="actionError" class="form-error">{{ actionError }}</p>
          <div class="history-block">
            <strong>办理历史</strong>
            <StateBlock v-if="!planHistory.length" title="暂无历史" />
            <ol v-else>
              <li v-for="event in planHistory" :key="event.id">
                <span>{{ event.eventType }}</span>
                <b>{{ personName(event.actorUserId) }}</b>
                <small>{{ dateTime(event.createdAt) }}</small>
              </li>
            </ol>
          </div>
        </div>
        <StateBlock v-else-if="planLoading" tone="loading" title="正在读取计划详情" />
        <p v-else class="form-error">{{ actionError || '计划不存在或无权查看' }}</p>
        <footer>
          <button
            class="button secondary"
            type="button"
            @click="closeDetail(); completeOpen = false; rescheduleOpen = false; cancelOpen = false"
          >
            关闭
          </button>
          <button
            v-if="completeOpen"
            class="button primary"
            type="button"
            :disabled="planActionBusy"
            @click="submitComplete"
          >
            {{ planActionBusy ? '正在完成…' : '确认完成' }}
          </button>
          <button
            v-else-if="rescheduleOpen"
            class="button primary"
            type="button"
            :disabled="planActionBusy"
            @click="submitReschedule"
          >
            {{ planActionBusy ? '正在改期…' : '确认改期' }}
          </button>
          <button
            v-else-if="cancelOpen"
            class="button danger"
            type="button"
            :disabled="planActionBusy"
            @click="submitCancel"
          >
            {{ planActionBusy ? '正在取消…' : '确认取消' }}
          </button>
        </footer>
      </section>
    </div>
  </section>
</template>

<style scoped>
.follow-plans {
  border: 1px solid #dfe7df;
  border-radius: 18px;
  background: #fff;
  box-shadow: 0 12px 32px rgba(24, 57, 43, 0.06);
  overflow: hidden;
}
.follow-plans-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  padding: 22px 24px 18px;
  border-bottom: 1px solid #e8ede9;
}
.follow-plans-head p {
  margin: 0 0 5px;
  color: #a4772f;
  font-size: 11px;
  font-weight: 750;
  letter-spacing: .12em;
  text-transform: uppercase;
}
.follow-plans-head h2 {
  margin: 0;
  color: #17372b;
  font-size: 22px;
}
.follow-plans-head span {
  display: block;
  margin-top: 6px;
  color: #66756d;
  font-size: 13px;
}
.follow-plans-actions {
  display: flex;
  gap: 8px;
  align-items: center;
}
.plan-tabs {
  display: flex;
  gap: 4px;
  padding: 14px 24px;
  border-bottom: 1px solid #edf0ed;
  background: #f8faf8;
}
.plan-tabs button {
  border: 0;
  border-radius: 9px;
  background: transparent;
  padding: 8px 14px;
  color: #5d6d64;
  font-weight: 650;
}
.plan-tabs button.active {
  background: #fff;
  color: #126346;
  box-shadow: 0 3px 12px rgba(22, 67, 50, 0.1);
}
.plan-tabs span {
  margin-left: 5px;
  color: #9a6b21;
  font-size: 11px;
}
.plan-list {
  padding: 0 24px;
}
.plan-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 16px;
  padding: 16px 0;
  border-bottom: 1px solid #edf0ed;
}
.plan-row:last-child {
  border-bottom: 0;
}
.plan-main {
  display: grid;
  grid-template-columns: 10px minmax(0, 1fr);
  gap: 14px;
  border: 0;
  background: transparent;
  padding: 0;
  text-align: left;
}
.plan-marker {
  width: 8px;
  height: 8px;
  margin-top: 7px;
  border-radius: 50%;
  background: #1d8365;
  box-shadow: 0 0 0 5px #e9f5f0;
}
.plan-marker.overdue {
  background: #c34c43;
  box-shadow: 0 0 0 5px #faeeed;
}
.plan-main h3 {
  margin: 0;
  color: #20352c;
  font-size: 15px;
}
.plan-main p {
  margin: 4px 0;
  color: #5f6d65;
  font-size: 13px;
}
.plan-main small {
  color: #87928c;
}
.plan-row-side {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  justify-content: center;
  gap: 8px;
}
.plan-row-actions {
  display: flex;
  gap: 12px;
}
.plan-row-actions button,
.text-button {
  border: 0;
  background: transparent;
  padding: 0;
  color: #176d50;
  font-weight: 650;
  cursor: pointer;
}
.inline-warning {
  display: flex;
  gap: 8px;
  align-items: center;
  margin: 0 24px 18px;
  border-radius: 10px;
  background: #fff7e8;
  padding: 10px 12px;
  color: #825a16;
  font-size: 12px;
}
.panel-overlay {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgba(9, 30, 22, .46);
  backdrop-filter: blur(7px);
}
.panel-dialog {
  width: min(720px, 100%);
  max-height: calc(100vh - 48px);
  overflow: auto;
  border-radius: 20px;
  background: #fffdf8;
  box-shadow: 0 30px 80px rgba(10, 32, 23, .28);
}
.panel-dialog > header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  padding: 24px 26px 18px;
  border-bottom: 1px solid #e6e9e4;
}
.panel-dialog > header span {
  color: #9b722f;
  font-size: 11px;
  font-weight: 750;
  letter-spacing: .12em;
  text-transform: uppercase;
}
.panel-dialog > header h2 {
  margin: 5px 0 0;
  color: #17382c;
  font-size: 21px;
}
.panel-dialog > header button {
  display: grid;
  place-items: center;
  border: 1px solid #dce3dd;
  border-radius: 10px;
  background: #fff;
  padding: 8px;
  color: #506259;
}
.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
  padding: 22px 26px 10px;
}
.form-grid label,
.plan-detail-body > label {
  display: grid;
  gap: 7px;
  color: #4f6057;
  font-size: 12px;
  font-weight: 650;
}
.span-2 {
  grid-column: span 2;
}
.form-grid input,
.form-grid textarea,
.form-grid select,
.plan-detail-body input,
.plan-detail-body textarea {
  width: 100%;
  border: 1px solid #d8dfd9;
  border-radius: 10px;
  background: #fff;
  padding: 10px 12px;
  color: #23352c;
  font: inherit;
  font-weight: 450;
}
.object-context,
.form-error {
  margin: 8px 26px;
  color: #8b651f;
  font-size: 12px;
}
.form-error {
  color: #b43e35;
}
.panel-dialog > footer {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  padding: 18px 26px 24px;
}
.plan-detail-body {
  padding: 22px 26px 4px;
}
.plan-detail-body dl {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
  margin: 0 0 16px;
}
.plan-detail-body dl div {
  border-radius: 10px;
  background: #f4f7f4;
  padding: 10px 12px;
}
.plan-detail-body dt {
  color: #89938e;
  font-size: 11px;
}
.plan-detail-body dd {
  margin: 4px 0 0;
  color: #263a31;
  font-weight: 650;
}
.plan-result {
  margin: 14px 0;
  border-left: 3px solid #a77b32;
  background: #fff8e9;
  padding: 11px 14px;
}
.plan-result p {
  margin: 4px 0 0;
}
.history-block {
  margin-top: 20px;
}
.history-block ol {
  margin: 10px 0;
  padding: 0;
  list-style: none;
}
.history-block li {
  display: grid;
  grid-template-columns: 120px 1fr auto;
  gap: 8px;
  border-bottom: 1px solid #e9ede9;
  padding: 9px 0;
  color: #506057;
  font-size: 12px;
}
.button.danger {
  border-color: #b8463d;
  background: #b8463d;
  color: #fff;
}
.is-mobile {
  border: 0;
  border-radius: 0;
  box-shadow: none;
}
.is-mobile .follow-plans-head {
  display: block;
  padding: 18px;
}
.is-mobile .follow-plans-actions {
  margin-top: 14px;
  flex-wrap: wrap;
}
.is-mobile .plan-tabs {
  overflow-x: auto;
  padding: 10px 18px;
  white-space: nowrap;
}
.is-mobile .plan-tabs button {
  flex: 0 0 auto;
}
.is-mobile .plan-list {
  padding: 0 18px;
}
.is-mobile .plan-row {
  grid-template-columns: 1fr;
  gap: 10px;
}
.is-mobile .plan-row-side {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  padding-left: 24px;
}
.is-mobile .plan-row-actions {
  gap: 14px;
}
.is-mobile .panel-overlay {
  padding: 0;
}
.is-mobile .panel-dialog {
  width: 100%;
  height: 100%;
  max-height: none;
  border-radius: 0;
}
.is-mobile .form-grid,
.is-mobile .plan-detail-body dl {
  grid-template-columns: 1fr;
}
.is-mobile .span-2 {
  grid-column: auto;
}
.is-mobile .panel-dialog > footer {
  position: sticky;
  bottom: 0;
  background: #fffdf8;
  box-shadow: 0 -8px 20px rgba(28, 60, 44, .06);
}
.is-compact .follow-plans-head {
  padding-bottom: 14px;
}
.is-compact .plan-list {
  padding-bottom: 8px;
}
@media (max-width: 680px) {
  .follow-plans-head {
    display: block;
    padding: 18px;
  }
  .follow-plans-actions {
    margin-top: 14px;
    flex-wrap: wrap;
  }
  .plan-tabs {
    overflow-x: auto;
    padding: 10px 18px;
    white-space: nowrap;
  }
  .plan-list {
    padding: 0 18px;
  }
  .plan-row {
    grid-template-columns: 1fr;
  }
  .plan-row-side {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
  }
  .form-grid,
  .plan-detail-body dl {
    grid-template-columns: 1fr;
  }
  .span-2 {
    grid-column: auto;
  }
}
</style>
