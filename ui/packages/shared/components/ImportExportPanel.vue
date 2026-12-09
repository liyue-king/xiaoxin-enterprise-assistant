<script setup>
import {
  computed,
  onMounted,
  reactive,
  ref,
} from 'vue';
import AppIcon from './AppIcon.vue';
import StateBlock from './StateBlock.vue';
import StatusPill from './StatusPill.vue';
import {
  ImportOperationKeys,
  arrayBufferToBase64,
  base64ToCsvDownload,
  confirmImportBatch,
  downloadImportTemplate,
  exportWorkspaceRows,
  getImportExportOptions,
  getImportRun,
  inspectImportFile,
  previewImportFile,
} from '../importExport.js';

const props = defineProps({
  module: {
    type: String,
    required: true,
    validator: (value) => ['leads', 'customers', 'opportunities', 'contracts'].includes(value),
  },
  mobile: { type: Boolean, default: false },
  selectedIds: { type: Array, default: () => [] },
  filter: { type: Object, default: () => ({ relation: 'AND', conditions: [] }) },
  sort: { type: Array, default: () => [] },
  page: { type: Number, default: 1 },
  pageSize: { type: Number, default: 20 },
});

const emit = defineEmits(['imported', 'exported', 'close']);

const tabs = [
  { key: 'import', label: '导入资料' },
  { key: 'export', label: '导出资料' },
];
const tab = ref('import');
const options = ref({
  importFields: [],
  exportFields: [],
  canImport: false,
  canExport: false,
});
const loading = ref(false);
const loadError = ref('');
const actionError = ref('');
const actionNotice = ref('');
const fileInput = ref(null);
const selectedFile = ref(null);
const inspecting = ref(false);
const inspection = ref(null);
const mapping = reactive({});
const previewing = ref(false);
const preview = ref(null);
const confirming = ref(false);
const confirmation = ref(null);
const exportRange = ref('all');
const exportColumns = ref([]);
const exporting = ref(false);
const exported = ref(null);
const operationKeys = new ImportOperationKeys();

const canConfirm = computed(() => (
  preview.value?.batchId
  && Number(preview.value.goodCount || 0) > 0
  && !previewing.value
  && !confirming.value
));
const selectedExportFields = computed(() => new Set(exportColumns.value));
const resultItems = computed(() => Array.isArray(confirmation.value?.items)
  ? confirmation.value.items
  : []);
const mappedRequiredMissing = computed(() => {
  const required = (options.value.importFields || []).filter((field) => field.required);
  return required.filter((field) => !mapping[field.key]);
});

function statusTone(status) {
  if (['SUCCEEDED', 'DUPLICATE'].includes(status)) return 'success';
  if (['PARTIAL', 'UNKNOWN', 'IN_PROGRESS'].includes(status)) return 'warning';
  if (['FAILED', 'FORBIDDEN'].includes(status)) return 'danger';
  return 'blue';
}

function resultLabel(status) {
  return {
    SUCCEEDED: '已写入',
    DUPLICATE: '已回放',
    FAILED: '失败',
    UNKNOWN: '结果未知',
    IN_PROGRESS: '执行中',
    PARTIAL: '部分完成',
  }[status] || status || '未知';
}

function resetImport() {
  selectedFile.value = null;
  inspection.value = null;
  preview.value = null;
  confirmation.value = null;
  actionError.value = '';
  actionNotice.value = '';
  for (const key of Object.keys(mapping)) delete mapping[key];
  if (fileInput.value) fileInput.value.value = '';
}

async function loadOptions() {
  loading.value = true;
  loadError.value = '';
  try {
    const result = await getImportExportOptions(props.module);
    options.value = result || options.value;
    if (exportColumns.value.length === 0) {
      exportColumns.value = (options.value.exportFields || []).map((field) => field.key);
    }
  } catch (error) {
    loadError.value = error?.message || '导入导出字段读取失败';
  } finally {
    loading.value = false;
  }
}

async function chooseFile(event) {
  actionError.value = '';
  actionNotice.value = '';
  preview.value = null;
  confirmation.value = null;
  const file = event?.target?.files?.[0] || null;
  selectedFile.value = file;
  inspection.value = null;
  if (!file) return;
  inspecting.value = true;
  try {
    const result = await inspectImportFile(props.module, file);
    inspection.value = result;
    for (const key of Object.keys(mapping)) delete mapping[key];
    Object.assign(mapping, result?.suggestedMapping || result?.mapping || {});
  } catch (error) {
    actionError.value = error?.message || '文件读取失败';
  } finally {
    inspecting.value = false;
  }
}

async function preflight() {
  if (!selectedFile.value) {
    actionError.value = '请先选择文件';
    return;
  }
  if (mappedRequiredMissing.value.length) {
    actionError.value = `请映射必填字段：${mappedRequiredMissing.value.map((item) => item.label).join('、')}`;
    return;
  }
  previewing.value = true;
  actionError.value = '';
  actionNotice.value = '';
  confirmation.value = null;
  try {
    preview.value = await previewImportFile(props.module, selectedFile.value, { ...mapping });
  } catch (error) {
    actionError.value = error?.message || '导入预检失败';
  } finally {
    previewing.value = false;
  }
}

async function confirmPreview() {
  const batchId = preview.value?.batchId;
  if (!batchId) return;
  const scope = `confirm:${batchId}`;
  const key = operationKeys.get(scope);
  confirming.value = true;
  actionError.value = '';
  try {
    confirmation.value = await confirmImportBatch(batchId, key);
    if (confirmation.value?.status === 'UNKNOWN') {
      actionNotice.value = '远端结果未知，原请求键已保留。先查询结果，不要换键重试。';
    } else {
      operationKeys.clear(scope);
      actionNotice.value = confirmation.value?.status === 'PARTIAL'
        ? '导入已部分完成，请逐行核对失败项。'
        : '导入已处理完成。';
      emit('imported', confirmation.value);
    }
  } catch (error) {
    if (!operationKeys.retain(error)) operationKeys.clear(scope);
    actionError.value = error?.message || '确认导入失败';
  } finally {
    confirming.value = false;
  }
}

async function queryRun() {
  const batchId = preview.value?.batchId;
  if (!batchId) return;
  const key = operationKeys.get(`confirm:${batchId}`);
  actionError.value = '';
  try {
    confirmation.value = await getImportRun(batchId, key);
    actionNotice.value = confirmation.value?.status === 'IN_PROGRESS'
      ? '任务仍在执行，请稍后刷新。'
      : '已读取当前执行结果。';
  } catch (error) {
    actionError.value = error?.message || '执行结果读取失败';
  }
}

async function downloadTemplate() {
  actionError.value = '';
  try {
    const result = await downloadImportTemplate(props.module);
    if (!result?.csv) throw new Error('模板内容为空');
    const encoded = arrayBufferToBase64(new TextEncoder().encode(result.csv).buffer);
    base64ToCsvDownload(encoded, result.filename || `${props.module}-import-template.csv`, result.mime);
  } catch (error) {
    actionError.value = error?.message || '模板下载失败';
  }
}

function toggleExportField(key) {
  exportColumns.value = selectedExportFields.value.has(key)
    ? exportColumns.value.filter((item) => item !== key)
    : [...exportColumns.value, key];
}

async function runExport() {
  if (!exportColumns.value.length) {
    actionError.value = '至少选择一个导出字段';
    return;
  }
  if (exportRange.value === 'selected' && !props.selectedIds.length) {
    actionError.value = '当前没有勾选记录';
    return;
  }
  exporting.value = true;
  actionError.value = '';
  actionNotice.value = '';
  const scope = `export:${props.module}:${exportRange.value}`;
  try {
    exported.value = await exportWorkspaceRows(props.module, {
      columns: exportColumns.value,
      range: exportRange.value,
      selectedIds: props.selectedIds,
      page: props.page,
      pageSize: props.pageSize,
      filter: props.filter,
      sort: props.sort,
      operationKey: operationKeys.get(scope),
    });
    operationKeys.clear(scope);
    actionNotice.value = exported.value?.empty
      ? '当前范围没有可导出记录。'
      : `已生成 ${exported.value?.count || 0} 条记录。`;
    emit('exported', exported.value);
  } catch (error) {
    if (!operationKeys.retain(error)) operationKeys.clear(scope);
    actionError.value = error?.message || '导出失败';
  } finally {
    exporting.value = false;
  }
}

function downloadExport() {
  if (exported.value?.downloadUrl) {
    window.open(exported.value.downloadUrl, '_blank', 'noopener');
    return;
  }
  if (!exported.value?.csv) return;
  const encoded = arrayBufferToBase64(new TextEncoder().encode(exported.value.csv).buffer);
  base64ToCsvDownload(
    encoded,
    exported.value.filename || `${props.module}-export.csv`,
    exported.value.mime,
  );
}

function close() {
  emit('close');
}

onMounted(loadOptions);
</script>

<template>
  <section class="ie-panel" :class="{ 'is-mobile': mobile }" aria-label="导入导出">
    <header class="ie-head">
      <div>
        <p class="ie-kicker">DATA OPERATIONS</p>
        <h3>导入与导出</h3>
        <p>预检不会写入业务数据。逐行确认后，结果按真实写入回执展示。</p>
      </div>
      <button class="icon-button" type="button" aria-label="关闭" @click="close">
        <AppIcon name="close" :size="18" />
      </button>
    </header>

    <div class="ie-tabs" role="tablist">
      <button
        v-for="item in tabs"
        :key="item.key"
        type="button"
        role="tab"
        :aria-selected="tab === item.key"
        :class="{ active: tab === item.key }"
        @click="tab = item.key; actionError = ''; actionNotice = ''"
      >
        {{ item.label }}
      </button>
    </div>

    <StateBlock v-if="loading" tone="loading" title="正在读取字段权限" />
    <StateBlock
      v-else-if="loadError"
      tone="error"
      title="导入导出不可用"
      :description="loadError"
      action-label="重试"
      @action="loadOptions"
    />

    <template v-else-if="tab === 'import'">
      <StateBlock
        v-if="!options.canImport"
        tone="error"
        title="当前岗位无权导入"
        description="请联系管理员调整业务写入权限。"
      />
      <template v-else>
        <div class="ie-guide">
          <div><b>1</b><span>选择文件并映射字段</span></div>
          <div><b>2</b><span>预检，不写正式数据</span></div>
          <div><b>3</b><span>确认并逐行核对结果</span></div>
        </div>

        <div class="ie-upload-row">
          <label class="ie-file">
            <AppIcon name="arrow-up" :size="17" />
            <span>{{ selectedFile?.name || '选择 CSV / XLSX 文件' }}</span>
            <input
              ref="fileInput"
              type="file"
              accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
              @change="chooseFile"
            />
          </label>
          <button class="button secondary" type="button" @click="downloadTemplate">
            <AppIcon name="download" :size="16" /> 下载模板
          </button>
        </div>

        <div v-if="inspecting" class="ie-inline-state">正在读取表头…</div>
        <div v-else-if="inspection" class="ie-section">
          <div class="ie-section-head">
            <h4>字段映射</h4>
            <span>{{ inspection.rowCount }} 行 · {{ inspection.headers?.length || 0 }} 列</span>
          </div>
          <div class="ie-map-grid">
            <label v-for="field in options.importFields" :key="field.key">
              <span>{{ field.label }}<b v-if="field.required">必填</b></span>
              <select v-model="mapping[field.key]">
                <option value="">不导入</option>
                <option v-for="header in inspection.headers.filter(Boolean)" :key="header" :value="header">
                  {{ header }}
                </option>
              </select>
            </label>
          </div>
          <p v-if="inspection.unknownHeaders?.length" class="ie-hint">
            未映射列：{{ inspection.unknownHeaders.join('、') }}
          </p>
          <div class="ie-actions">
            <span>{{ mappedRequiredMissing.length ? `还需映射 ${mappedRequiredMissing.length} 个必填字段` : '必填字段已完成映射' }}</span>
            <button class="button primary" type="button" :disabled="previewing" @click="preflight">
              {{ previewing ? '正在预检…' : '预检文件' }}
            </button>
          </div>
        </div>

        <div v-if="preview" class="ie-section ie-preview">
          <div class="ie-section-head">
            <h4>预检结果</h4>
            <StatusPill :tone="preview.badCount || preview.duplicateCount ? 'warning' : 'success'">
              未写入业务数据
            </StatusPill>
          </div>
          <div class="ie-stat-grid">
            <div><strong>{{ preview.goodCount }}</strong><span>可导入</span></div>
            <div><strong>{{ preview.badCount }}</strong><span>错误行</span></div>
            <div><strong>{{ preview.duplicateCount }}</strong><span>重复行</span></div>
            <div><strong>{{ preview.totalRows }}</strong><span>总行数</span></div>
          </div>
          <div v-if="preview.bad?.length || preview.duplicates?.length" class="ie-row-errors">
            <p
              v-for="item in [...(preview.bad || []), ...(preview.duplicates || [])].slice(0, 8)"
              :key="`${item.lineNo}-${item.reason}`"
            >
              第 {{ item.lineNo }} 行：{{ item.reason }}
            </p>
          </div>
          <div class="ie-actions">
            <button class="button secondary" type="button" @click="resetImport">重新选择</button>
            <button class="button primary" type="button" :disabled="!canConfirm" @click="confirmPreview">
              {{ confirming ? '正在确认…' : `确认导入 ${preview.goodCount} 条` }}
            </button>
          </div>
        </div>

        <div v-if="confirmation" class="ie-section">
          <div class="ie-section-head">
            <h4>导入结果</h4>
            <StatusPill :tone="statusTone(confirmation.status)">
              {{ resultLabel(confirmation.status) }}
            </StatusPill>
          </div>
          <div class="ie-row-results">
            <div v-for="item in resultItems" :key="`${item.lineNo}-${item.requestId}`">
              <StatusPill :tone="statusTone(item.status)">{{ resultLabel(item.status) }}</StatusPill>
              <span>第 {{ item.lineNo }} 行</span>
              <small>{{ item.message || item.objectId || item.code || '已处理' }}</small>
            </div>
          </div>
          <div class="ie-actions">
            <button
              v-if="['UNKNOWN', 'IN_PROGRESS'].includes(confirmation.status)"
              class="button secondary"
              type="button"
              @click="queryRun"
            >
              查询执行结果
            </button>
          </div>
        </div>
      </template>
    </template>

    <template v-else>
      <StateBlock
        v-if="!options.canExport"
        tone="error"
        title="当前岗位无权导出"
        description="请联系管理员调整数据读取权限。"
      />
      <template v-else>
        <div class="ie-section">
          <div class="ie-section-head">
            <h4>导出范围</h4>
          </div>
          <div class="ie-range">
            <button type="button" :class="{ active: exportRange === 'all' }" @click="exportRange = 'all'">
              全部筛选结果
            </button>
            <button type="button" :class="{ active: exportRange === 'page' }" @click="exportRange = 'page'">
              当前页
            </button>
            <button
              type="button"
              :disabled="!selectedIds.length"
              :class="{ active: exportRange === 'selected' }"
              @click="exportRange = 'selected'"
            >
              已选 {{ selectedIds.length }} 条
            </button>
          </div>
        </div>

        <div class="ie-section">
          <div class="ie-section-head">
            <h4>导出字段</h4>
            <span>敏感字段按岗位权限控制</span>
          </div>
          <div class="ie-field-grid">
            <label v-for="field in options.exportFields" :key="field.key">
              <input
                type="checkbox"
                :checked="selectedExportFields.has(field.key)"
                @change="toggleExportField(field.key)"
              />
              <span>{{ field.label }}</span>
            </label>
          </div>
        </div>

        <div class="ie-actions">
          <span>{{ exportColumns.length }} 个字段</span>
          <button class="button primary" type="button" :disabled="exporting" @click="runExport">
            {{ exporting ? '正在生成…' : '生成 CSV' }}
          </button>
        </div>

        <div v-if="exported" class="ie-export-result">
          <div>
            <AppIcon name="contract" :size="22" />
            <div>
              <strong>{{ exported.filename || '导出文件' }}</strong>
              <span>{{ exported.count || 0 }} 条 · 金额保留两位小数</span>
            </div>
          </div>
          <button
            class="button secondary"
            type="button"
            :disabled="!(exported.csv || exported.downloadUrl)"
            @click="downloadExport"
          >
            <AppIcon name="download" :size="16" /> 下载
          </button>
        </div>
      </template>
    </template>

    <div v-if="actionError" class="ie-alert error" role="alert">{{ actionError }}</div>
    <div v-if="actionNotice" class="ie-alert notice">{{ actionNotice }}</div>
  </section>
</template>

<style scoped>
.ie-panel {
  --ie-forest: #183f32;
  --ie-forest-ink: #0f2c23;
  --ie-mint: #dcebe3;
  --ie-gold: #d8b66d;
  --ie-paper: #fbfcf8;
  --ie-line: #dbe3dd;
  color: var(--ie-forest-ink);
  background: var(--ie-paper);
  border: 1px solid var(--ie-line);
  border-radius: 18px;
  overflow: hidden;
}

.ie-head {
  display: flex;
  justify-content: space-between;
  gap: 24px;
  padding: 24px 26px 20px;
  color: #fff;
  background:
    radial-gradient(circle at 90% 20%, rgba(216, 182, 109, .22), transparent 38%),
    var(--ie-forest);
}

.ie-head h3 {
  margin: 2px 0 6px;
  font-size: 24px;
  line-height: 1.2;
}

.ie-head p {
  margin: 0;
  max-width: 620px;
  color: rgba(255, 255, 255, .72);
  line-height: 1.55;
}

.ie-kicker {
  font-size: 11px;
  letter-spacing: .14em;
}

.icon-button {
  align-self: flex-start;
  width: 36px;
  height: 36px;
  border: 1px solid rgba(255, 255, 255, .28);
  border-radius: 999px;
  color: #fff;
  background: rgba(255, 255, 255, .08);
}

.ie-tabs {
  display: flex;
  gap: 6px;
  padding: 12px 18px 0;
  border-bottom: 1px solid var(--ie-line);
}

.ie-tabs button {
  border: 0;
  border-bottom: 3px solid transparent;
  padding: 10px 13px 12px;
  color: #617068;
  background: transparent;
  font-weight: 700;
}

.ie-tabs button.active {
  color: var(--ie-forest);
  border-bottom-color: var(--ie-gold);
}

.ie-guide {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 1px;
  margin: 20px 22px 0;
  background: var(--ie-line);
  border: 1px solid var(--ie-line);
  border-radius: 12px;
  overflow: hidden;
}

.ie-guide div {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 13px 15px;
  background: #fff;
}

.ie-guide b {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  color: var(--ie-forest);
  background: var(--ie-mint);
}

.ie-guide span {
  color: #59675f;
  font-size: 13px;
}

.ie-upload-row,
.ie-actions,
.ie-section-head,
.ie-export-result {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.ie-upload-row {
  padding: 18px 22px;
}

.ie-file {
  min-height: 44px;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 0 15px;
  border: 1px dashed #9daf9f;
  border-radius: 10px;
  background: #f4f8f4;
  color: var(--ie-forest);
  cursor: pointer;
}

.ie-file input {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
}

.ie-section {
  margin: 0 22px 18px;
  padding: 18px;
  border: 1px solid var(--ie-line);
  border-radius: 14px;
  background: #fff;
}

.ie-section-head h4 {
  margin: 0;
  font-size: 16px;
}

.ie-section-head span {
  color: #69766e;
  font-size: 12px;
}

.ie-map-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  margin-top: 15px;
}

.ie-map-grid label {
  display: grid;
  gap: 6px;
}

.ie-map-grid label > span {
  display: flex;
  align-items: center;
  gap: 6px;
  color: #536259;
  font-size: 12px;
  font-weight: 700;
}

.ie-map-grid b {
  color: #9a6512;
  font-size: 10px;
  font-weight: 700;
}

.ie-map-grid select {
  width: 100%;
  min-height: 38px;
  border: 1px solid #cfd8d1;
  border-radius: 8px;
  padding: 0 10px;
  color: #20352c;
  background: #fff;
}

.ie-actions {
  margin-top: 16px;
}

.ie-actions > span,
.ie-hint,
.ie-inline-state {
  color: #69766e;
  font-size: 12px;
}

.ie-stat-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  margin-top: 14px;
}

.ie-stat-grid div {
  display: grid;
  gap: 3px;
  padding: 13px;
  border-radius: 10px;
  background: #f2f6f2;
}

.ie-stat-grid strong {
  color: var(--ie-forest);
  font-size: 24px;
}

.ie-stat-grid span {
  color: #69766e;
  font-size: 11px;
}

.ie-row-errors {
  margin-top: 12px;
  padding: 12px 14px;
  border-left: 3px solid var(--ie-gold);
  background: #fffaf0;
}

.ie-row-errors p {
  margin: 4px 0;
  font-size: 12px;
}

.ie-row-results {
  display: grid;
  gap: 8px;
  margin-top: 14px;
}

.ie-row-results > div {
  display: grid;
  grid-template-columns: auto 86px 1fr;
  align-items: center;
  gap: 10px;
  padding: 9px 0;
  border-bottom: 1px solid #edf0ed;
}

.ie-row-results small {
  color: #68766e;
}

.ie-range {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 13px;
}

.ie-range button {
  min-height: 38px;
  padding: 0 14px;
  border: 1px solid #cfd8d1;
  border-radius: 9px;
  color: #4e5d55;
  background: #fff;
}

.ie-range button.active {
  border-color: var(--ie-forest);
  color: #fff;
  background: var(--ie-forest);
}

.ie-field-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 9px;
  margin-top: 14px;
}

.ie-field-grid label {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  padding: 0 11px;
  border: 1px solid #dde4df;
  border-radius: 8px;
  background: #fbfcfa;
  font-size: 13px;
}

.ie-export-result {
  margin: 0 22px 20px;
  padding: 14px 16px;
  border: 1px solid #cddbd1;
  border-radius: 12px;
  background: #f3f8f4;
}

.ie-export-result > div {
  display: flex;
  align-items: center;
  gap: 10px;
}

.ie-export-result > div > div {
  display: grid;
  gap: 2px;
}

.ie-export-result span {
  color: #66746c;
  font-size: 12px;
}

.ie-alert {
  margin: 0 22px 20px;
  padding: 11px 13px;
  border-radius: 9px;
  font-size: 13px;
}

.ie-alert.error {
  color: #8d2d25;
  background: #fff0ee;
}

.ie-alert.notice {
  color: #26543e;
  background: #edf7f0;
}

.ie-panel.is-mobile {
  border-radius: 0;
  border: 0;
  min-height: 100%;
}

.ie-panel.is-mobile .ie-head {
  padding: calc(18px + env(safe-area-inset-top)) 18px 16px;
}

.ie-panel.is-mobile .ie-guide {
  grid-template-columns: 1fr;
  margin: 14px 14px 0;
}

.ie-panel.is-mobile .ie-upload-row {
  align-items: stretch;
  flex-direction: column;
  padding: 14px;
}

.ie-panel.is-mobile .ie-section {
  margin: 0 14px 14px;
  padding: 15px;
}

.ie-panel.is-mobile .ie-map-grid,
.ie-panel.is-mobile .ie-field-grid {
  grid-template-columns: 1fr;
}

.ie-panel.is-mobile .ie-stat-grid {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.ie-panel.is-mobile .ie-row-results > div {
  grid-template-columns: auto 1fr;
}

.ie-panel.is-mobile .ie-row-results small {
  grid-column: 1 / -1;
}

.ie-panel.is-mobile .ie-actions {
  align-items: stretch;
  flex-direction: column;
}

.ie-panel.is-mobile .ie-actions .button {
  width: 100%;
}

.ie-panel.is-mobile .ie-export-result {
  align-items: stretch;
  flex-direction: column;
  margin: 0 14px 20px;
}

@media (max-width: 760px) {
  .ie-map-grid,
  .ie-field-grid {
    grid-template-columns: 1fr;
  }
}
</style>
