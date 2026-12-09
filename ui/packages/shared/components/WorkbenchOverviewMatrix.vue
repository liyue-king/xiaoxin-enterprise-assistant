<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import AppIcon from './AppIcon.vue';
import StateBlock from './StateBlock.vue';
import { useWorkbenchOverview } from '../useWorkbenchOverview.js';
import { moneyFenWan } from '../format.js';

const props = defineProps({
  initialScope: { type: String, default: 'department' },
  initialDepartment: { type: String, default: '' },
  initialDateField: { type: String, default: 'createdAt' },
  departments: { type: Array, default: () => [] },
  mobile: { type: Boolean, default: false },
});

const emit = defineEmits(['drilldown', 'scope-change']);
const periodLabels = Object.freeze({
  today: '今日',
  week: '本周',
  month: '本月',
  year: '今年',
});
const mobilePeriod = ref('today');
const overview = useWorkbenchOverview({
  initialScope: props.initialScope,
  initialDepartment: props.initialDepartment,
  initialDateField: props.initialDateField,
});

const scopeLabel = computed(() => ({
  mine: '我的',
  department: '我的部门',
  all: '授权范围',
})[overview.scope.value] || '我的部门');

function money(value) {
  if (value == null) return '金额不可见';
  return moneyFenWan(value);
}

function cellText(cell) {
  if (!cell || cell.status !== 'OK') return '未知';
  return `${Number(cell.count || 0).toLocaleString('zh-CN')}${cell.amountHidden ? ' · 金额不可见' : ` · ${money(cell.amountFen)}`}`;
}

function cellNumber(cell) {
  if (!cell || cell.status !== 'OK') return '—';
  return Number(cell.count || 0).toLocaleString('zh-CN');
}

function cellAmount(cell) {
  if (!cell || cell.status !== 'OK') return '读取失败';
  if (cell.amountHidden) return '金额不可见';
  return money(cell.amountFen);
}

function mobileMetricLabel(label) {
  return String(label || '').replace(/\s*\/\s*金额\s*$/, '');
}

function selectCell(row, period) {
  const next = overview.drilldown(row.key, period);
  if (next) emit('drilldown', next);
}

async function changeScope(nextScope) {
  await overview.setScope(nextScope);
  emit('scope-change', {
    scope: overview.scope.value,
    department: overview.department.value || null,
  });
}

async function changeDepartment(event) {
  await overview.setDepartment(event.target.value);
  emit('scope-change', {
    scope: overview.scope.value,
    department: overview.department.value || null,
  });
}

async function changeDateField(event) {
  await overview.setDateField(event.target.value);
}

onMounted(() => overview.loadOverview());

watch(
  () => [props.initialScope, props.initialDepartment, props.initialDateField],
  ([scope, department, dateField]) => {
    overview.scope.value = scope;
    overview.department.value = department;
    overview.dateField.value = dateField;
    overview.loadOverview();
  },
);
</script>

<template>
  <section class="overview-matrix" :class="{ 'is-mobile': mobile }" aria-labelledby="overview-matrix-title">
    <header class="overview-head">
      <div>
        <span class="eyebrow">Sales overview</span>
        <h2 id="overview-matrix-title">业务概览</h2>
        <p>按权限汇总线索、商机与赢单。点击数字进入同口径明细。</p>
      </div>
      <div class="overview-actions">
        <span class="scope-badge">{{ scopeLabel }}</span>
        <button class="icon-button" type="button" aria-label="刷新业务概览" :disabled="overview.loading.value" @click="overview.loadOverview">
          <AppIcon name="refresh" :size="16" />
        </button>
      </div>
    </header>

    <div class="overview-filters" aria-label="概览统计范围">
      <div class="scope-tabs">
        <button type="button" :class="{ active: overview.scope.value === 'mine' }" @click="changeScope('mine')">我的</button>
        <button type="button" :class="{ active: overview.scope.value === 'department' }" @click="changeScope('department')">我的部门</button>
        <button type="button" :class="{ active: overview.scope.value === 'all' }" @click="changeScope('all')">授权范围</button>
      </div>
      <label v-if="departments.length" class="compact-field">
        <span>部门</span>
        <select :value="overview.department.value" @change="changeDepartment">
          <option value="">全部授权部门</option>
          <option v-for="item in departments" :key="item.value || item" :value="item.value || item">
            {{ item.label || item }}
          </option>
        </select>
      </label>
      <label class="compact-field">
        <span>统计时间</span>
        <select :value="overview.dateField.value" @change="changeDateField">
          <option value="createdAt">创建时间</option>
          <option value="updatedAt">更新时间</option>
        </select>
      </label>
    </div>

    <div v-if="overview.partial.value" class="overview-warning" role="status">
      <AppIcon name="alert" :size="16" />
      <span>部分数据源不可用，未知指标没有按 0 统计。</span>
    </div>

    <StateBlock
      v-if="overview.loading.value && !overview.rows.value.length"
      tone="loading"
      title="正在汇总业务数据"
      description="正在按当前权限读取全部分页数据。"
    />
    <StateBlock
      v-else-if="overview.error.value"
      tone="error"
      title="业务概览读取失败"
      :description="overview.error.value"
      action-label="重试"
      @action="overview.loadOverview"
    />
    <StateBlock
      v-else-if="!overview.rows.value.length"
      title="暂无可统计数据"
      description="当前权限范围内没有可汇总的业务记录。"
    />

    <template v-else>
      <div v-if="mobile" class="mobile-period-tabs">
        <button
          v-for="period in overview.periods.value"
          :key="period"
          type="button"
          :class="{ active: mobilePeriod === period }"
          @click="mobilePeriod = period"
        >
          {{ periodLabels[period] || period }}
        </button>
      </div>

      <div v-if="mobile" class="mobile-metric-grid">
        <button
          v-for="row in overview.rows.value"
          :key="row.key"
          class="mobile-metric"
          type="button"
          :aria-label="`${row.label} ${periodLabels[mobilePeriod] || mobilePeriod}`"
          @click="selectCell(row, mobilePeriod)"
        >
          <span>{{ mobile ? mobileMetricLabel(row.label) : row.label }}</span>
          <strong>{{ cellNumber(row.columns?.[mobilePeriod]) }}</strong>
          <small>{{ cellAmount(row.columns?.[mobilePeriod]) }}</small>
          <AppIcon name="chevron-right" :size="15" />
        </button>
      </div>

      <div v-else class="overview-table-wrap">
        <table class="overview-table">
          <thead>
            <tr>
              <th scope="col">业务指标</th>
              <th v-for="period in overview.periods.value" :key="period" scope="col">
                {{ periodLabels[period] || period }}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in overview.rows.value" :key="row.key">
              <th scope="row">{{ row.label }}</th>
              <td v-for="period in overview.periods.value" :key="period">
                <button
                  class="metric-cell"
                  type="button"
                  :disabled="row.columns?.[period]?.status !== 'OK'"
                  :title="cellText(row.columns?.[period])"
                  @click="selectCell(row, period)"
                >
                  <strong>{{ cellNumber(row.columns?.[period]) }}</strong>
                  <span>{{ cellAmount(row.columns?.[period]) }}</span>
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>

    <footer class="overview-foot">
      <span>{{ overview.data.value.asOf ? `数据时间 ${overview.data.value.asOf}` : '数据时间未知' }}</span>
      <span>金额按当前岗位权限显示</span>
    </footer>
  </section>
</template>

<style scoped>
.overview-matrix {
  border: 1px solid var(--line, #e4e9f1);
  border-radius: 16px;
  background: var(--surface, #fff);
  box-shadow: var(--shadow-sm, 0 1px 2px rgba(24, 38, 65, 0.04));
  overflow: hidden;
}

.overview-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  padding: 22px 24px 14px;
}

.overview-head h2 {
  margin: 3px 0 5px;
  color: var(--text, #202c3f);
  font-size: 20px;
  line-height: 1.25;
}

.overview-head p {
  margin: 0;
  color: var(--text-soft, #69758a);
  font-size: 12.5px;
}

.eyebrow {
  color: var(--green, #13866d);
  font-size: 10px;
  font-weight: 800;
  letter-spacing: .13em;
  text-transform: uppercase;
}

.overview-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.scope-badge {
  border-radius: 999px;
  background: var(--blue-pale, #eaf1ff);
  color: #245bd1;
  padding: 5px 10px;
  font-size: 11px;
  font-weight: 700;
}

.overview-filters {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  padding: 0 24px 16px;
}

.scope-tabs,
.mobile-period-tabs {
  display: flex;
  gap: 3px;
  border-radius: 8px;
  background: var(--surface-subtle, #f8faff);
  padding: 3px;
}

.scope-tabs button,
.mobile-period-tabs button {
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-soft, #69758a);
  padding: 7px 11px;
  font-size: 12px;
  font-weight: 650;
  cursor: pointer;
}

.scope-tabs button.active,
.mobile-period-tabs button.active {
  background: #fff;
  color: var(--blue, #2764e7);
  box-shadow: var(--shadow-sm, 0 1px 2px rgba(24, 38, 65, 0.04));
}

.compact-field {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: var(--text-soft, #69758a);
  font-size: 11.5px;
}

.compact-field select {
  height: 32px;
  border: 1px solid var(--line, #e4e9f1);
  border-radius: 7px;
  background: #fff;
  color: var(--text, #202c3f);
  padding: 0 28px 0 9px;
}

.overview-warning {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 24px 14px;
  border: 1px solid var(--gold, #cb8a28);
  border-radius: 8px;
  background: var(--gold-pale, #fff4dc);
  color: #74551a;
  padding: 9px 11px;
  font-size: 12px;
}

.overview-table-wrap {
  overflow-x: auto;
  padding: 0 24px;
}

.overview-table {
  width: 100%;
  border-collapse: collapse;
}

.overview-table th,
.overview-table td {
  border-top: 1px solid var(--line, #e4e9f1);
  padding: 0;
  text-align: left;
}

.overview-table thead th {
  color: var(--text-soft, #69758a);
  padding: 10px 12px;
  font-size: 11.5px;
  font-weight: 650;
}

.overview-table tbody th {
  width: 28%;
  color: var(--text, #202c3f);
  padding: 15px 12px;
  font-size: 13px;
}

.metric-cell {
  display: grid;
  min-width: 130px;
  width: 100%;
  min-height: 70px;
  border: 0;
  background: transparent;
  padding: 11px 12px;
  text-align: left;
  cursor: pointer;
}

.metric-cell:hover:not(:disabled) {
  background: var(--surface-subtle, #f8faff);
}

.metric-cell:disabled {
  cursor: default;
}

.metric-cell strong {
  color: var(--blue, #2764e7);
  font-size: 17px;
  line-height: 1.2;
}

.metric-cell span {
  margin-top: 5px;
  color: var(--text-soft, #69758a);
  font-size: 11.5px;
}

.mobile-period-tabs {
  margin: 0 18px 14px;
}

.mobile-period-tabs button {
  flex: 1;
}

.mobile-metric-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 9px;
  padding: 0 18px 18px;
}

.mobile-metric {
  position: relative;
  display: grid;
  gap: 5px;
  min-height: 104px;
  border: 1px solid var(--line, #e4e9f1);
  border-radius: 10px;
  background: var(--surface-subtle, #f8faff);
  padding: 13px;
  text-align: left;
}

.mobile-metric:last-child:nth-child(odd) {
  grid-column: 1 / -1;
}

.mobile-metric > span {
  color: var(--text-soft, #69758a);
  font-size: 12px;
}

.mobile-metric strong {
  color: var(--blue, #2764e7);
  font-size: 22px;
}

.mobile-metric small {
  color: var(--text, #202c3f);
  font-size: 11.5px;
}

.mobile-metric :deep(.app-icon) {
  position: absolute;
  right: 10px;
  top: 12px;
  color: var(--text-faint, #98a3b5);
}

.overview-foot {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  border-top: 1px solid var(--line, #e4e9f1);
  color: var(--text-faint, #98a3b5);
  padding: 10px 24px;
  font-size: 10.5px;
}

.overview-matrix.is-mobile {
  border-radius: 18px;
  box-shadow: 0 10px 26px rgba(27, 45, 75, 0.07);
}

.overview-matrix.is-mobile .overview-head {
  align-items: flex-start;
  gap: 10px;
  padding: 16px 16px 10px;
}

.overview-matrix.is-mobile .overview-head h2 {
  margin: 2px 0 4px;
  font-size: 18px;
}

.overview-matrix.is-mobile .overview-head p {
  max-width: none;
  font-size: 11.5px;
  line-height: 1.55;
}

.overview-matrix.is-mobile .overview-actions {
  flex: 0 0 auto;
  padding-top: 1px;
}

.overview-matrix.is-mobile .scope-badge {
  display: none;
}

.overview-matrix.is-mobile .overview-actions .icon-button {
  width: 34px;
  height: 34px;
  border-radius: 10px;
  background: var(--surface-subtle, #f8faff);
}

.overview-matrix.is-mobile .overview-filters {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 9px;
  padding: 0 16px 13px;
}

.overview-matrix.is-mobile .scope-tabs {
  grid-column: 1 / -1;
  width: 100%;
  gap: 3px;
  border-radius: 12px;
  background: #f1f4f9;
  padding: 4px;
}

.overview-matrix.is-mobile .scope-tabs button {
  flex: 1;
  min-width: 0;
  padding: 9px 5px;
  border-radius: 9px;
  font-size: 12px;
  white-space: nowrap;
}

.overview-matrix.is-mobile .scope-tabs button.active {
  background: #fff;
  color: var(--green, #13866d);
  box-shadow: 0 2px 6px rgba(27, 45, 75, 0.08);
}

.overview-matrix.is-mobile .compact-field {
  display: grid;
  align-items: start;
  gap: 5px;
  min-width: 0;
  color: var(--text-soft, #69758a);
  font-size: 11px;
}

.overview-matrix.is-mobile .compact-field select {
  width: 100%;
  min-width: 0;
  height: 38px;
  border-radius: 10px;
  padding: 0 25px 0 10px;
  background: #fff;
  font-size: 12.5px;
}

.overview-matrix.is-mobile .mobile-period-tabs {
  gap: 3px;
  margin: 0 16px 12px;
  border-radius: 12px;
  background: #f1f4f9;
  padding: 4px;
}

.overview-matrix.is-mobile .mobile-period-tabs button {
  flex: 1;
  min-width: 0;
  padding: 9px 4px;
  border-radius: 9px;
  font-size: 12px;
}

.overview-matrix.is-mobile .mobile-period-tabs button.active {
  background: #fff;
  color: var(--green, #13866d);
  box-shadow: 0 2px 6px rgba(27, 45, 75, 0.08);
}

.overview-matrix.is-mobile .mobile-metric-grid {
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  padding: 0 16px 16px;
}

.overview-matrix.is-mobile .mobile-metric {
  display: flex;
  min-width: 0;
  min-height: 108px;
  flex-direction: column;
  gap: 4px;
  border-color: #e6ecf4;
  border-radius: 14px;
  background: linear-gradient(180deg, #fff 0%, #f8fbff 100%);
  padding: 12px 10px 11px;
  box-shadow: 0 2px 7px rgba(27, 45, 75, 0.04);
}

.overview-matrix.is-mobile .mobile-metric:last-child:nth-child(odd) {
  grid-column: auto;
}

.overview-matrix.is-mobile .mobile-metric > span {
  min-height: 31px;
  color: #5f6d80;
  font-size: 11px;
  line-height: 1.4;
}

.overview-matrix.is-mobile .mobile-metric strong {
  margin-top: auto;
  color: var(--green, #13866d);
  font-size: 24px;
  line-height: 1;
}

.overview-matrix.is-mobile .mobile-metric small {
  overflow: hidden;
  color: #6d7889;
  font-size: 10.5px;
  line-height: 1.3;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.overview-matrix.is-mobile .mobile-metric :deep(.app-icon) {
  top: 9px;
  right: 8px;
  width: 13px;
  height: 13px;
  color: #aab4c3;
}

.overview-matrix.is-mobile .overview-foot {
  flex-direction: column;
  gap: 4px;
  padding: 10px 16px 12px;
  font-size: 10px;
  line-height: 1.5;
}

@media (max-width: 767px) {
  .overview-head {
    padding: 18px 18px 12px;
  }

  .overview-head h2 {
    font-size: 19px;
  }

  .overview-head p {
    max-width: 260px;
  }

  .overview-filters {
    padding: 0 18px 14px;
  }

  .scope-tabs {
    width: 100%;
  }

  .scope-tabs button {
    flex: 1;
  }

  .overview-warning {
    margin: 0 18px 14px;
  }

  .overview-foot {
    flex-direction: column;
    padding: 11px 18px calc(12px + env(safe-area-inset-bottom));
  }
}
</style>
