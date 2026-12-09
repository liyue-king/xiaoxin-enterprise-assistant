<script setup>
import { computed, reactive, ref } from 'vue';
import AppIcon from './AppIcon.vue';

const props = defineProps({
  controller: { type: Object, required: true },
  mobile: { type: Boolean, default: false },
  hideViews: { type: Boolean, default: false },
});

const c = reactive(props.controller);
const allViews = computed(() => [
  ...(c.systemViews || []),
  ...(c.sharedViews || []),
  ...(c.mineViews || []),
]);
const personalViews = computed(() => c.mineViews || []);
const saveViewOpen = ref(false);
const saveViewName = ref('');
const saveShared = ref(false);
const actionError = ref('');
const renameId = ref('');
const renameName = ref('');
const viewOrder = ref([]);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function emptyFilter() {
  return { relation: 'AND', conditions: [] };
}

function openFilter() {
  c.filterPanelOpen = !c.filterPanelOpen;
  c.columnPanelOpen = false;
  c.viewPanelOpen = false;
}

function applyFilter() {
  const valid = [];
  for (const condition of c.filter?.conditions || []) {
    if (!condition.field) continue;
    if (['is_empty', 'is_not_empty'].includes(condition.operator)) {
      valid.push({ ...condition, value: null });
      continue;
    }
    if (condition.operator === 'between' && Array.isArray(condition.value)) {
      if (condition.value.some((item) => item === '' || item == null)) {
        actionError.value = '区间筛选需要同时填写起止值';
        return;
      }
    } else if (Array.isArray(condition.value) && condition.value.length === 0) {
      actionError.value = '枚举筛选至少选择一个值';
      return;
    } else if (condition.value == null || condition.value === '') {
      actionError.value = '请填写筛选值';
      return;
    }
    const normalized = { ...condition };
    if (normalized.operator === 'between' && fieldFor(normalized).type === 'date' && Array.isArray(normalized.value)) {
      normalized.value = {
        start: normalized.value[0],
        end: normalized.value[1],
      };
    }
    valid.push(normalized);
  }
  actionError.value = '';
  c.applyFilter({ relation: c.filter.relation || 'AND', conditions: valid });
  c.filterPanelOpen = false;
}

function addCondition() {
  const first = c.fields?.[0];
  c.filter.conditions.push(c.emptyCondition(first));
  actionError.value = '';
}

function removeCondition(index) {
  c.filter.conditions.splice(index, 1);
}

function changeField(condition) {
  const field = c.fields.find((item) => item.key === condition.field);
  const operators = c.operatorOptions(field);
  condition.operator = operators[0]?.value || 'contains';
  if (field?.type === 'owner') condition.value = '$currentUser';
  else if (field?.type === 'enum') condition.value = [];
  else if (condition.operator === 'between') condition.value = ['', ''];
  else condition.value = '';
}

function changeOperator(condition) {
  const field = c.fields.find((item) => item.key === condition.field);
  if (condition.operator === 'between') {
    condition.value = Array.isArray(condition.value) ? condition.value : ['', ''];
  } else if (field?.type === 'enum') {
    condition.value = Array.isArray(condition.value) ? condition.value : [];
  } else if (field?.type === 'owner') {
    condition.value = '$currentUser';
  } else if (['is_empty', 'is_not_empty'].includes(condition.operator)) {
    condition.value = null;
  } else if (Array.isArray(condition.value) || condition.value === '$currentUser' || condition.value == null) {
    condition.value = '';
  }
}

function fieldFor(condition) {
  return c.fields.find((field) => field.key === condition.field) || c.fields[0] || {};
}

function operatorsFor(condition) {
  return c.operatorOptions(fieldFor(condition));
}

function clearFilter() {
  for (const key of Object.keys(c.filter || {})) delete c.filter[key];
  Object.assign(c.filter, emptyFilter());
  c.filterPanelOpen = false;
  actionError.value = '';
  c.clearFilter();
}

function chooseView(view) {
  c.selectView(view);
  c.viewPanelOpen = false;
}

function openViewManager() {
  viewOrder.value = personalViews.value.map((view) => view.id);
  c.viewPanelOpen = !c.viewPanelOpen;
  c.filterPanelOpen = false;
  c.columnPanelOpen = false;
}

async function saveView() {
  actionError.value = '';
  try {
    await c.saveView({ name: saveViewName.value, shared: saveShared.value });
    saveViewOpen.value = false;
    saveViewName.value = '';
    saveShared.value = false;
    c.viewPanelOpen = false;
  } catch (error) {
    actionError.value = error?.message || '保存视图失败';
  }
}

async function duplicateView(view) {
  actionError.value = '';
  try {
    await c.duplicateView(view);
    viewOrder.value = personalViews.value.map((item) => item.id);
  } catch (error) {
    actionError.value = error?.message || '复制视图失败';
  }
}

function beginRename(view) {
  renameId.value = view.id;
  renameName.value = view.name;
  actionError.value = '';
}

async function finishRename(view) {
  if (renameId.value !== view.id) return;
  if (!renameName.value.trim()) {
    actionError.value = '视图名称不能为空';
    return;
  }
  try {
    await c.renameView(view, renameName.value);
    renameId.value = '';
    renameName.value = '';
  } catch (error) {
    actionError.value = error?.message || '重命名失败';
  }
}

async function togglePinned(view) {
  actionError.value = '';
  try {
    await c.pinView(view, !view.isPinned);
  } catch (error) {
    actionError.value = error?.message || '固定视图失败';
  }
}

async function removeView(view) {
  actionError.value = '';
  try {
    await c.deleteView(view);
    viewOrder.value = personalViews.value.map((item) => item.id);
  } catch (error) {
    actionError.value = error?.message || '删除视图失败';
  }
}

async function reorderViews() {
  actionError.value = '';
  try {
    await c.reorderViews(viewOrder.value);
  } catch (error) {
    actionError.value = error?.message || '调整视图顺序失败';
  }
}

async function moveView(view, offset) {
  const order = [...viewOrder.value];
  const index = order.indexOf(view.id);
  const target = index + offset;
  if (index < 0 || target < 0 || target >= order.length) return;
  const [item] = order.splice(index, 1);
  order.splice(target, 0, item);
  viewOrder.value = order;
  try {
    await c.reorderViews(order);
  } catch (error) {
    actionError.value = error?.message || '调整视图顺序失败';
  }
}

const columnDraft = ref([]);
const draggingColumn = ref('');

function openColumns() {
  columnDraft.value = clone(c.columns || []);
  c.columnPanelOpen = !c.columnPanelOpen;
  c.filterPanelOpen = false;
  c.viewPanelOpen = false;
  actionError.value = '';
}

function moveColumn(index, offset) {
  const target = index + offset;
  if (target < 0 || target >= columnDraft.value.length) return;
  const next = columnDraft.value.slice();
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item);
  columnDraft.value = next;
}

function dropColumn(index) {
  const source = columnDraft.value.findIndex((column) => column.key === draggingColumn.value);
  if (source < 0 || source === index) return;
  const next = columnDraft.value.slice();
  const [item] = next.splice(source, 1);
  next.splice(index, 0, item);
  columnDraft.value = next;
  draggingColumn.value = '';
}

function applyColumns() {
  if (!columnDraft.value.some((column) => column.visible)) {
    actionError.value = '至少保留一列';
    return;
  }
  c.persistColumns(columnDraft.value);
  c.columnPanelOpen = false;
  actionError.value = '';
}

function resetColumns() {
  c.resetColumns();
  columnDraft.value = clone(c.columns || []);
}

function closePanels() {
  c.filterPanelOpen = false;
  c.columnPanelOpen = false;
  c.viewPanelOpen = false;
}
</script>

<template>
  <div class="workspace-list-controls" :class="{ 'is-mobile': mobile }">
    <div v-if="!hideViews" class="list-view-rail">
      <div class="list-view-tabs" role="tablist" :aria-label="`${c.label}视图`">
        <button
          v-for="view in allViews"
          :key="view.id"
          type="button"
          :class="{ active: c.activeViewId === view.id, pinned: view.isPinned }"
          @click="chooseView(view)"
        >
          <span>{{ view.name }}</span>
          <small v-if="view.scope === 'shared'">共享</small>
          <AppIcon v-if="view.isPinned" name="pin" :size="13" />
        </button>
        <button class="view-manage-button" type="button" @click="openViewManager">
          <AppIcon name="plus" :size="14" /> 视图
        </button>
      </div>
      <button class="view-manage-button view-manage-mobile" type="button" @click="openViewManager">
        <AppIcon name="plus" :size="14" /> 视图
      </button>
      <button class="text-button list-manage-link" type="button" @click="openViewManager">
        管理视图
      </button>
    </div>

    <div class="list-primary-toolbar">
      <label class="list-search-field">
        <AppIcon name="search" :size="17" />
        <input v-model="c.search" type="search" :placeholder="`搜索${c.label}名称、客户或负责人`" />
      </label>
      <button class="toolbar-button" type="button" :class="{ active: c.filterPanelOpen }" @click="openFilter">
        <AppIcon name="filter" :size="16" />
        高级筛选
        <span v-if="c.activeFilterCount" class="filter-count">{{ c.activeFilterCount }}</span>
      </button>
      <button class="toolbar-button" type="button" :class="{ active: c.columnPanelOpen }" @click="openColumns">
        <AppIcon name="columns" :size="16" />
        列配置
      </button>
      <button class="toolbar-button" type="button" @click="saveViewOpen = true">
        <AppIcon name="bookmark" :size="16" />
        保存视图
      </button>
      <button
        class="toolbar-button"
        type="button"
        @click="c.fullscreen = !c.fullscreen"
      >
        <AppIcon :name="c.fullscreen ? 'contract' : 'expand'" :size="16" />
        {{ c.fullscreen ? '退出全屏' : '全屏' }}
      </button>
      <button class="toolbar-button icon-only" type="button" :aria-label="c.queryLoading ? '正在刷新列表' : '刷新列表'" :disabled="c.queryLoading" @click="c.refresh()">
        <AppIcon name="refresh" :size="16" :class="{ 'is-spinning': c.queryLoading }" />
      </button>
    </div>

    <div v-if="c.backendDegraded" class="list-degraded-note partial">
      当前正在使用已授权数据的前端查询回退。保存视图和跨 500 条服务端分页将在接口上线后自动启用。
    </div>
    <div v-if="c.queryError || c.viewsError" class="list-degraded-note error">
      {{ c.queryError || c.viewsError }}
    </div>

    <div v-if="c.selectedCount" class="list-selection-bar">
      <div>
        <strong>已选 {{ c.selectedCount }} 条</strong>
        <label>
          <input
            type="radio"
            value="page"
            :checked="c.selectionScope === 'page'"
            @change="c.selectedRange(false)"
          />
          仅当前页
        </label>
        <label>
          <input
            type="radio"
            value="across"
            :checked="c.selectionScope === 'across'"
            @change="c.selectedRange(true)"
          />
          跨页保留
        </label>
      </div>
      <div class="selection-actions">
        <span class="selection-adapter-note">批量转交、编辑、跟进和删除尚未接入受控执行器，请进入记录详情逐项办理；导出请使用导入导出面板。</span>
        <button class="button ghost" type="button" @click="c.clearSelection">清空选择</button>
      </div>
    </div>

    <div v-if="c.filterPanelOpen" class="list-popover filter-builder-panel">
      <header>
        <div><h3>组合筛选</h3><p>条件由服务端白名单校验，旧视图会重新执行当前权限。</p></div>
        <button class="icon-button" type="button" @click="c.filterPanelOpen = false"><AppIcon name="close" /></button>
      </header>
      <div class="filter-builder-head">
        <label>条件关系
          <select v-model="c.filter.relation">
            <option value="AND">全部满足（AND）</option>
            <option value="OR">任一满足（OR）</option>
          </select>
        </label>
        <span>当前用户有权限查看的数据范围</span>
      </div>
      <div class="filter-condition-list">
        <div v-for="(condition, index) in c.filter.conditions" :key="condition.id || index" class="filter-condition-row">
          <label>字段
            <select v-model="condition.field" @change="changeField(condition)">
              <option v-for="field in c.fields" :key="field.key" :value="field.key">{{ field.label }}</option>
            </select>
          </label>
          <label>运算符
            <select v-model="condition.operator" @change="changeOperator(condition)">
              <option v-for="operator in operatorsFor(condition)" :key="operator.value" :value="operator.value">
                {{ operator.label }}
              </option>
            </select>
          </label>
          <label class="filter-value-field">值
            <template v-if="['is_empty','is_not_empty'].includes(condition.operator)">
              <span class="filter-value-empty">无需填写</span>
            </template>
            <template v-else-if="fieldFor(condition).type === 'enum'">
              <select v-model="condition.value" multiple>
                <option v-for="option in fieldFor(condition).options || []" :key="option.value" :value="option.value">
                  {{ option.label }}
                </option>
              </select>
            </template>
            <template v-else-if="condition.operator === 'between'">
              <div class="filter-range">
                <input
                  v-model="condition.value[0]"
                  :type="fieldFor(condition).type === 'date' ? 'date' : 'number'"
                  placeholder="起始"
                />
                <span>至</span>
                <input
                  v-model="condition.value[1]"
                  :type="fieldFor(condition).type === 'date' ? 'date' : 'number'"
                  placeholder="结束"
                />
              </div>
            </template>
            <template v-else>
              <select v-if="fieldFor(condition).type === 'owner' && condition.operator === 'eq'" v-model="condition.value">
                <option value="$currentUser">当前用户</option>
              </select>
              <input
                v-else
                v-model="condition.value"
                :type="fieldFor(condition).type === 'date' ? 'date' : fieldFor(condition).type === 'number' ? 'number' : 'text'"
                :placeholder="fieldFor(condition).label"
              />
            </template>
          </label>
          <button class="icon-button danger" type="button" aria-label="删除条件" @click="removeCondition(index)">
            <AppIcon name="trash" :size="16" />
          </button>
        </div>
      </div>
      <div v-if="actionError" class="inline-filter-error">{{ actionError }}</div>
      <footer>
        <button class="button secondary" type="button" @click="addCondition"><AppIcon name="plus" :size="15" /> 条件</button>
        <button class="button ghost" type="button" @click="clearFilter">清空</button>
        <button class="button primary" type="button" @click="applyFilter">应用筛选</button>
      </footer>
    </div>

    <div v-if="c.columnPanelOpen" class="list-popover column-settings-panel">
      <header>
        <div><h3>表格显示设置</h3><p>按模块和用户分别保存，刷新后继续生效。</p></div>
        <button class="icon-button" type="button" @click="c.columnPanelOpen = false"><AppIcon name="close" /></button>
      </header>
      <div class="column-settings-grid">
        <div class="column-settings-columns">
          <div class="column-settings-head">
            <span>拖动</span><span>显示</span><span>字段名称</span><span>固定</span><span>宽度</span>
          </div>
          <div
            v-for="(column, index) in columnDraft"
            :key="column.key"
            class="column-settings-row"
            draggable="true"
            @dragstart="draggingColumn = column.key"
            @dragover.prevent
            @drop.prevent="dropColumn(index)"
          >
            <button class="drag-handle" type="button" aria-label="调整列顺序" @click="moveColumn(index, -1)">
              <AppIcon name="grip" :size="15" />
            </button>
            <input v-model="column.visible" type="checkbox" />
            <strong>{{ column.label }}</strong>
            <select v-model="column.fixed">
              <option value="">不固定</option>
              <option value="left">左侧</option>
              <option value="right">右侧</option>
            </select>
            <label class="column-width"><input v-model.number="column.width" type="number" min="60" max="800" />px</label>
          </div>
          <div class="column-order-actions">
            <button class="text-button" type="button" @click="moveColumn(0, 1)">下移首列</button>
            <span>拖动手柄或使用按钮调整顺序</span>
          </div>
        </div>
        <aside>
          <h4>行高</h4>
          <label v-for="option in [
            { value: 'compact', label: '紧凑' },
            { value: 'standard', label: '标准' },
            { value: 'comfortable', label: '宽松' },
          ]" :key="option.value">
            <input type="radio" name="density" :value="option.value" :checked="c.density === option.value" @change="c.setDensity(option.value)" />
            {{ option.label }}
          </label>
          <p>分页只在接口实际支持后开放跨页范围，不用前端前 500 条冒充全量。</p>
        </aside>
      </div>
      <footer>
        <button class="button ghost" type="button" @click="resetColumns">恢复默认</button>
        <button class="button secondary" type="button" @click="c.columnPanelOpen = false">取消</button>
        <button class="button primary" type="button" @click="applyColumns">应用</button>
      </footer>
    </div>

    <div v-if="c.viewPanelOpen" class="list-popover saved-view-panel">
      <header>
        <div><h3>保存视图</h3><p>系统视图只读，个人视图按账号隔离。</p></div>
        <button class="icon-button" type="button" @click="c.viewPanelOpen = false"><AppIcon name="close" /></button>
      </header>
      <div class="saved-view-section">
        <h4>个人视图</h4>
        <div v-if="!personalViews.length" class="saved-view-empty">还没有个人视图。保存当前筛选后，可在这里管理。</div>
        <div v-for="view in personalViews" :key="view.id" class="saved-view-row">
          <div>
            <input
              v-if="renameId === view.id"
              v-model="renameName"
              type="text"
              @keyup.enter="finishRename(view)"
            />
            <strong v-else>{{ view.name }}</strong>
            <small>{{ view.scope === 'shared' ? '共享视图' : '仅自己' }}</small>
          </div>
          <div>
            <button class="text-button" type="button" @click="togglePinned(view)">{{ view.isPinned ? '取消固定' : '固定' }}</button>
            <button v-if="renameId !== view.id" class="text-button" type="button" @click="beginRename(view)">重命名</button>
            <button v-else class="text-button" type="button" @click="finishRename(view)">保存</button>
            <button class="text-button" type="button" @click="duplicateView(view)">复制</button>
            <button class="text-button" type="button" @click="moveView(view, -1)">上移</button>
            <button class="text-button" type="button" @click="moveView(view, 1)">下移</button>
            <button class="text-button danger" type="button" @click="removeView(view)">删除</button>
          </div>
        </div>
      </div>
      <div class="saved-view-section">
        <h4>系统视图</h4>
        <div v-for="view in c.systemViews || []" :key="view.id" class="saved-view-row readonly">
          <strong>{{ view.name }}</strong>
          <span>只读</span>
        </div>
      </div>
      <footer>
        <button class="button secondary" type="button" @click="saveViewOpen = true">保存当前视图</button>
        <button class="button primary" type="button" :disabled="!personalViews.length" @click="reorderViews">
          保存当前顺序
        </button>
      </footer>
      <div v-if="actionError" class="inline-filter-error">{{ actionError }}</div>
    </div>

    <div v-if="saveViewOpen" class="list-popover save-view-dialog">
      <header>
        <div><h3>保存当前视图</h3><p>包含筛选、排序、列配置和当前账号的数据范围。</p></div>
        <button class="icon-button" type="button" @click="saveViewOpen = false"><AppIcon name="close" /></button>
      </header>
      <label>视图名称<input v-model="saveViewName" maxlength="80" placeholder="例如：本周重点跟进" /></label>
      <label class="checkbox-row" v-if="['admin','partner'].includes(String(c.userRole || ''))">
        <input v-model="saveShared" type="checkbox" /> 共享给有权查看的同事
      </label>
      <p>查询时会重新执行当前权限和字段白名单，旧视图不会越过权限。</p>
      <div v-if="actionError" class="inline-filter-error">{{ actionError }}</div>
      <footer>
        <button class="button ghost" type="button" @click="saveViewOpen = false">取消</button>
        <button class="button primary" type="button" :disabled="!saveViewName.trim()" @click="saveView">保存</button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.workspace-list-controls {
  position: relative;
  display: grid;
  gap: 12px;
  min-width: 0;
}

.list-view-rail,
.list-primary-toolbar,
.list-selection-bar,
.batch-preflight-result header,
.filter-builder-head,
.filter-condition-row,
.list-popover header,
.list-popover footer,
.saved-view-row,
.column-settings-head,
.column-settings-row,
.column-order-actions {
  display: flex;
  align-items: center;
}

.list-view-rail {
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
  border-bottom: 1px solid #dde5e0;
}

.list-view-tabs {
  display: flex;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: thin;
}

.list-view-tabs button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  min-height: 38px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: #5d6862;
  padding: 0 14px;
  cursor: pointer;
}

.list-view-tabs button:hover,
.list-view-tabs button.active {
  color: #163f32;
  background: #edf5f1;
}

.list-view-tabs button.active {
  border-bottom-color: #1d5b48;
  font-weight: 700;
}

.list-view-tabs small {
  border-radius: 999px;
  background: #e7eee9;
  padding: 1px 6px;
  font-size: 10px;
}

.view-manage-button {
  color: #215b49 !important;
}

.view-manage-mobile {
  display: none;
}

.list-manage-link {
  flex: 0 0 auto;
}

.list-primary-toolbar {
  gap: 8px;
  flex-wrap: wrap;
}

.list-search-field {
  display: flex;
  flex: 1 1 260px;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  border: 1px solid #d3ddd7;
  border-radius: 8px;
  background: #fff;
  padding: 0 11px;
}

.list-search-field input {
  min-width: 0;
  width: 100%;
  border: 0;
  outline: 0;
  background: transparent;
}

.workspace-list-controls :deep(.toolbar-button),
.toolbar-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 38px;
  border: 1px solid #d3ddd7;
  border-radius: 8px;
  background: #fff;
  color: #2d3b35;
  padding: 0 12px;
  cursor: pointer;
}

.toolbar-button:hover,
.toolbar-button.active {
  border-color: #1d5b48;
  color: #174c3c;
  background: #f0f6f3;
}

.toolbar-button.icon-only {
  width: 38px;
  padding: 0;
}

.toolbar-button.icon-only :deep(.is-spinning) {
  animation: workspace-refresh-spin .8s linear infinite;
}

@keyframes workspace-refresh-spin {
  to { transform: rotate(360deg); }
}

.filter-count {
  display: inline-grid;
  min-width: 18px;
  height: 18px;
  place-items: center;
  border-radius: 999px;
  background: #c18a32;
  color: #fff;
  font-size: 10px;
}

.list-degraded-note {
  border: 1px solid #eed7a9;
  border-radius: 8px;
  background: #fff8e8;
  color: #76551e;
  padding: 8px 11px;
  font-size: 12px;
}

.list-degraded-note.error {
  border-color: #e6b9b3;
  background: #fff2f0;
  color: #8f3429;
}

.list-selection-bar {
  justify-content: space-between;
  gap: 12px;
  border: 1px solid #c8dad1;
  border-radius: 8px;
  background: #f0f7f3;
  padding: 9px 12px;
}

.list-selection-bar > div,
.selection-actions {
  display: flex;
  align-items: center;
  gap: 9px;
  flex-wrap: wrap;
}

.list-selection-bar label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
}

.selection-actions select {
  min-height: 34px;
  border: 1px solid #becac3;
  border-radius: 7px;
  background: #fff;
  padding: 0 9px;
}

.selection-adapter-note {
  max-width: 640px;
  color: #5f6f67;
  font-size: 12px;
  line-height: 1.55;
}

.batch-preflight-result {
  border: 1px solid #d6e2dc;
  border-radius: 10px;
  background: #fff;
}

.batch-preflight-result header,
.batch-preflight-result > p {
  padding: 10px 12px;
}

.batch-preflight-result header {
  justify-content: space-between;
  border-bottom: 1px solid #e2e8e4;
}

.batch-preflight-result header div {
  display: grid;
  gap: 2px;
}

.batch-preflight-result header span,
.batch-preflight-result > p {
  color: #6d7872;
  font-size: 11px;
}

.batch-preflight-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.batch-execution-result {
  border-top: 1px solid #e2e8e4;
}

.batch-execution-result > header {
  align-items: flex-start;
  gap: 2px;
  flex-direction: column;
}

.batch-result-table {
  max-height: 210px;
  overflow: auto;
}

.batch-result-table > div {
  display: grid;
  grid-template-columns: minmax(160px, .8fr) 110px minmax(180px, 1.2fr);
  align-items: center;
  gap: 10px;
  border-bottom: 1px solid #edf0ee;
  padding: 8px 12px;
  font-size: 12px;
}

.batch-result-table code {
  overflow: hidden;
  text-overflow: ellipsis;
}

.list-popover {
  position: absolute;
  z-index: 35;
  top: 82px;
  left: 0;
  right: 0;
  border: 1px solid #d6dfda;
  border-radius: 12px;
  background: #fff;
  box-shadow: 0 18px 50px rgb(27 49 39 / 16%);
}

.list-popover > header {
  justify-content: space-between;
  gap: 16px;
  border-bottom: 1px solid #e3e8e5;
  padding: 14px 16px;
}

.list-popover h3,
.list-popover p {
  margin: 0;
}

.list-popover header p {
  margin-top: 3px;
  color: #7a857f;
  font-size: 12px;
}

.list-popover footer {
  justify-content: flex-end;
  gap: 8px;
  border-top: 1px solid #e3e8e5;
  padding: 12px 16px;
}

.filter-builder-head {
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
}

.filter-builder-head label {
  display: flex;
  align-items: center;
  gap: 8px;
}

.filter-builder-head select,
.filter-condition-row input,
.filter-condition-row select,
.list-popover > label input,
.column-settings-row select,
.column-settings-row input[type="number"] {
  min-height: 34px;
  border: 1px solid #cfdad4;
  border-radius: 7px;
  background: #fff;
  padding: 0 9px;
}

.filter-builder-head > span {
  color: #7b857f;
  font-size: 11px;
}

.filter-condition-list {
  display: grid;
  padding: 0 16px 12px;
}

.filter-condition-row {
  align-items: end;
  gap: 8px;
  border-top: 1px solid #edf0ee;
  padding: 9px 0;
}

.filter-condition-row label {
  display: grid;
  flex: 1 1 180px;
  gap: 4px;
  color: #6b756f;
  font-size: 11px;
}

.filter-condition-row .filter-value-field {
  flex-grow: 1.5;
}

.filter-condition-row select[multiple] {
  min-height: 72px;
}

.filter-value-empty {
  display: flex;
  align-items: center;
  min-height: 34px;
  color: #8d9691;
}

.filter-range {
  display: flex;
  align-items: center;
  gap: 5px;
}

.filter-range input {
  min-width: 0;
  width: 50%;
}

.inline-filter-error {
  margin: 0 16px 10px;
  color: #a0392d;
  font-size: 12px;
}

.column-settings-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 220px;
}

.column-settings-columns {
  min-width: 0;
  padding: 10px 16px 14px;
}

.column-settings-head,
.column-settings-row {
  display: grid;
  grid-template-columns: 42px 50px minmax(130px, 1fr) 110px 110px;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.column-settings-head {
  min-height: 34px;
  color: #7a857f;
  font-size: 11px;
}

.column-settings-row {
  border-top: 1px solid #edf0ee;
  padding: 7px 0;
}

.column-settings-row strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.drag-handle {
  border: 0;
  background: transparent;
  color: #87918b;
  cursor: grab;
}

.column-width {
  display: flex;
  align-items: center;
  gap: 3px;
}

.column-width input {
  width: 72px;
}

.column-order-actions {
  justify-content: space-between;
  gap: 8px;
  padding-top: 8px;
  color: #7d8781;
  font-size: 11px;
}

.column-settings-grid aside {
  display: grid;
  align-content: start;
  gap: 8px;
  border-left: 1px solid #e3e8e5;
  background: #f8faf9;
  padding: 14px;
}

.column-settings-grid aside h4,
.column-settings-grid aside p {
  margin: 0;
}

.column-settings-grid aside p {
  color: #758079;
  font-size: 11px;
  line-height: 1.5;
}

.saved-view-panel {
  left: max(0px, calc(100% - 620px));
  width: min(620px, 100%);
}

.saved-view-section {
  padding: 10px 16px;
}

.saved-view-section h4 {
  margin: 0 0 8px;
}

.saved-view-row {
  justify-content: space-between;
  gap: 12px;
  border-top: 1px solid #edf0ee;
  padding: 8px 0;
}

.saved-view-row > div {
  display: flex;
  align-items: center;
  gap: 6px;
}

.saved-view-row small,
.saved-view-row > span {
  color: #7b857f;
  font-size: 11px;
}

.saved-view-row input {
  min-height: 30px;
  border: 1px solid #cad6d0;
  border-radius: 6px;
  padding: 0 7px;
}

.saved-view-row.readonly {
  justify-content: flex-start;
}

.saved-view-empty {
  border: 1px dashed #d5ded9;
  border-radius: 8px;
  color: #77827c;
  padding: 14px;
  text-align: center;
  font-size: 12px;
}

.save-view-dialog {
  left: auto;
  right: 0;
  width: min(420px, 100%);
  padding-bottom: 1px;
}

.save-view-dialog > label {
  display: grid;
  gap: 5px;
  margin: 14px 16px 8px;
}

.save-view-dialog .checkbox-row {
  display: flex;
  align-items: center;
}

.save-view-dialog > p {
  margin: 8px 16px;
  color: #748078;
  font-size: 11px;
  line-height: 1.5;
}

.text-button.danger,
.icon-button.danger {
  color: #a53c30;
}

.is-mobile .list-manage-link,
.is-mobile .list-primary-toolbar .toolbar-button:nth-of-type(3),
.is-mobile .list-primary-toolbar .toolbar-button:nth-of-type(4) {
  display: none;
}

.is-mobile .list-view-rail {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 6px;
}

.is-mobile .list-view-tabs .view-manage-button {
  display: none;
}

.is-mobile .view-manage-mobile {
  display: inline-flex;
  min-height: 34px;
  align-items: center;
  gap: 3px;
  border: 1px solid var(--line, #e4e9f1);
  border-radius: 9px;
  background: #fff;
  padding: 0 8px;
  font-size: 11.5px;
  white-space: nowrap;
}

.is-mobile .list-primary-toolbar {
  display: grid;
  grid-template-columns: minmax(0, 1fr) repeat(3, auto);
}

.is-mobile .list-search-field {
  grid-column: 1 / -1;
}

.is-mobile .list-view-tabs button {
  min-height: 35px;
  gap: 4px;
  padding: 0 7px;
  font-size: 11.5px;
}

.is-mobile .list-selection-bar {
  align-items: stretch;
  flex-direction: column;
}

.is-mobile .selection-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
}

.is-mobile .list-popover {
  position: fixed;
  z-index: 90;
  inset: auto 10px 74px;
  max-height: min(680px, calc(100dvh - 100px));
  overflow: auto;
}

.is-mobile .filter-condition-row {
  align-items: stretch;
  flex-direction: column;
}

.is-mobile .column-settings-grid {
  grid-template-columns: 1fr;
}

.is-mobile .column-settings-head,
.is-mobile .column-settings-row {
  grid-template-columns: 32px 34px minmax(110px, 1fr) 88px 82px;
}

.is-mobile .column-settings-grid aside {
  border-top: 1px solid #e3e8e5;
  border-left: 0;
}

.is-mobile .batch-result-table > div {
  grid-template-columns: minmax(120px, 1fr) 90px;
}

.is-mobile .batch-result-table > div > span {
  grid-column: 1 / -1;
}

@media (max-width: 780px) {
  .list-view-rail {
    align-items: stretch;
    flex-direction: column;
  }

  .list-manage-link {
    align-self: flex-end;
  }

  .list-selection-bar {
    align-items: stretch;
    flex-direction: column;
  }

  .list-popover {
    position: fixed;
    z-index: 90;
    inset: 14px 14px 14px;
    max-height: calc(100dvh - 28px);
    overflow: auto;
  }

  .column-settings-grid {
    grid-template-columns: 1fr;
  }

  .column-settings-head,
  .column-settings-row {
    grid-template-columns: 34px 36px minmax(115px, 1fr) 96px 88px;
  }

  .column-settings-grid aside {
    border-top: 1px solid #e3e8e5;
    border-left: 0;
  }
}
</style>
