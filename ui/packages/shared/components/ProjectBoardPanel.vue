<template>
  <section class="project-board-shell" data-testid="project-board">
    <template v-if="!selected">
      <header class="pb-head">
        <div class="pb-head-copy">
          <span class="pb-eyebrow">PROJECT BOARD · 项目清单</span>
          <p>按《项目清单》原表维护项目、识别内容与方案状态。点击任意项目卡进入详情页，所有登录员工都可以编辑。</p>
        </div>
        <div class="pb-kpis">
          <div><strong>{{ projects.length }}</strong><small>项目</small></div>
          <div><strong>{{ totalItems }}</strong><small>识别项</small></div>
          <div><strong>{{ plannedCount }}</strong><small>已出方案</small></div>
        </div>
      </header>

      <div class="pb-toolbar">
        <label class="pb-search">
          <span class="pb-search-icon">⌕</span>
          <input v-model.trim="query" type="search" placeholder="搜索项目名、编号、联系人、位置或识别内容" />
        </label>
        <div class="pb-toolbar-actions">
          <button type="button" class="pb-btn ghost" :disabled="loading || saving" @click="load">
            {{ loading ? '刷新中…' : '刷新' }}
          </button>
          <button type="button" class="pb-btn" :disabled="saving || loading" @click="startCreate">＋ 新增项目</button>
        </div>
      </div>

      <div v-if="error" class="pb-alert" role="alert">
        <span>{{ error }}</span>
        <button type="button" class="pb-link" @click="load">重新载入</button>
      </div>
      <div v-if="notice" class="pb-alert success" role="status">{{ notice }}</div>

      <div v-if="loading && !projects.length" class="pb-empty">正在读取项目看板…</div>
      <div v-else-if="!filteredProjects.length" class="pb-empty">
        <strong>{{ projects.length ? '没有匹配的项目' : '还没有项目' }}</strong>
        <p>{{ projects.length ? '换一个关键词，或清空搜索后重试。' : '点击右上角“新增项目”开始维护项目清单。' }}</p>
      </div>

      <div v-else :class="mobile ? 'mobile-card-list' : 'project-workspace-grid pb-card-grid'">
        <button
          v-for="project in filteredProjects"
          :key="project.id"
          :class="mobile ? 'mobile-project-card' : 'project-workspace-card pb-card'"
          type="button"
          @click="openDetail(project)"
        >
          <template v-if="mobile">
            <div class="mobile-card-heading">
              <div>
                <h3>{{ project.name || '未命名项目' }}</h3>
                <p>{{ project.contact || '联系人待补' }} · {{ project.location || '位置待补' }}</p>
              </div>
              <span class="pb-status">{{ project.proposalStatus || '待确认' }}</span>
            </div>
            <strong>{{ project.number || '未编号' }}</strong>
          </template>
          <template v-else>
            <div class="project-workspace-top">
              <span class="project-number">{{ project.number || '未编号' }}</span>
              <span class="pb-status">{{ project.proposalStatus || '待确认' }}</span>
            </div>
            <h3>{{ project.name || '未命名项目' }}</h3>
            <p>{{ project.contact || '联系人待补' }} · {{ project.location || '位置待补' }}</p>
          </template>

          <div class="pb-card-items">
            <span v-for="item in visibleItems(project)" :key="item.id" class="pb-item-chip">
              <b>{{ item.recognitionType || '识别项' }}</b>
              <span>{{ item.recognitionContent || '内容待补' }}</span>
              <em>×{{ item.quantity ?? '—' }}</em>
            </span>
            <small v-if="displayItems(project).length > 3">还有 {{ displayItems(project).length - 3 }} 条识别内容，进入详情查看</small>
          </div>

          <div class="pb-card-foot">
            <span>{{ displayItems(project).length }} 条识别内容</span>
            <span class="pb-open-hint">查看详情 →</span>
          </div>
        </button>
      </div>

      <footer class="pb-foot">
        <span>共 {{ filteredProjects.length }} 个项目 · {{ totalItems }} 条识别内容</span>
        <span>点击项目卡进入详情页编辑</span>
      </footer>
    </template>

    <template v-else>
      <header class="pb-detail-head">
        <button type="button" class="pb-back" @click="closeDetail">← 返回项目看板</button>
        <div class="pb-detail-title">
          <span class="pb-eyebrow">{{ selected._isNew ? 'NEW PROJECT' : 'PROJECT DETAIL' }}</span>
          <h2>{{ selected.name || '新建项目' }}</h2>
          <p>{{ selected.number || '未编号' }} · {{ selected.contact || '联系人待补' }}</p>
        </div>
        <div class="pb-detail-actions">
          <button type="button" class="pb-btn ghost" :disabled="saving" @click="closeDetail">取消</button>
          <button type="button" class="pb-btn primary" :disabled="saving" @click="saveSelected">
            {{ saving ? '保存中…' : '保存' }}
          </button>
          <button v-if="!selected._isNew" type="button" class="pb-btn danger" :disabled="saving" @click="deleteSelected">删除</button>
        </div>
      </header>

      <div v-if="error" class="pb-alert" role="alert"><span>{{ error }}</span></div>

      <section class="pb-detail-card">
        <header class="pb-detail-card-head">
          <div><h3>项目信息</h3><p>项目级字段对应《项目清单》原表的前五列。</p></div>
        </header>
        <div class="pb-form-grid">
          <label class="wide">
            <span>项目名 *</span>
            <textarea v-model="selected.name" rows="2" placeholder="项目名" />
          </label>
          <label>
            <span>项目编号</span>
            <input v-model.trim="selected.number" placeholder="如 AI-26-001" />
          </label>
          <label>
            <span>项目联系人</span>
            <input v-model.trim="selected.contact" placeholder="项目联系人" />
          </label>
          <label class="wide">
            <span>项目位置</span>
            <textarea v-model="selected.location" rows="2" placeholder="项目位置" />
          </label>
          <label>
            <span>是否已出方案</span>
            <select v-model="selected.proposalStatus">
              <option value="">待确认</option>
              <option value="是">是</option>
              <option value="否">否</option>
              <option value="已现场测试">已现场测试</option>
            </select>
          </label>
        </div>
      </section>

      <section class="pb-detail-card">
        <header class="pb-detail-card-head">
          <div><h3>识别内容</h3><p>一个项目可以有多条识别内容，分别填写识别类型、内容和数量（套）。</p></div>
          <button type="button" class="pb-btn" @click="addItem">＋ 添加识别项</button>
        </header>
        <div class="pb-detail-items">
          <article v-for="(item, index) in displayItems(selected)" :key="item.id" class="pb-detail-item">
            <div class="pb-item-index">识别项 {{ index + 1 }}</div>
            <label>
              <span>识别类型</span>
              <input v-model.trim="item.recognitionType" list="pb-recognition-types-detail" placeholder="目标识别 / SOP" />
            </label>
            <label class="grow">
              <span>识别内容</span>
              <textarea v-model="item.recognitionContent" rows="2" placeholder="识别内容" />
            </label>
            <label class="qty">
              <span>数量（套）</span>
              <input v-model="item.quantity" type="number" min="0" step="1" placeholder="—" />
            </label>
            <button
              v-if="displayItems(selected).length > 1"
              type="button"
              class="pb-remove-item"
              title="删除这一条识别内容"
              @click="removeItem(index)"
            >×</button>
          </article>
        </div>
        <datalist id="pb-recognition-types-detail">
          <option value="目标识别" />
          <option value="目标检测" />
          <option value="SOP" />
          <option value="行为识别" />
          <option value="其他" />
        </datalist>
      </section>

      <footer class="pb-detail-foot">
        <span v-if="selected._isNew">新建项目保存后会立即出现在看板中。</span>
        <span v-else>最近保存：{{ selected.updatedAt ? dateTimeText(selected.updatedAt) : '尚无记录' }}</span>
        <button type="button" class="pb-btn primary" :disabled="saving" @click="saveSelected">
          {{ saving ? '保存中…' : '保存项目' }}
        </button>
      </footer>
    </template>
  </section>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue';
import { api, apiGet, apiPost } from '../api.js';

defineProps({
  mobile: { type: Boolean, default: false },
});

const projects = ref([]);
const selected = ref(null);
const query = ref('');
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const notice = ref('');
let toastTimer = null;

const totalItems = computed(() => projects.value.reduce((sum, project) => sum + displayItems(project).length, 0));
const plannedCount = computed(() => projects.value.filter((project) => ['是', '已现场测试'].includes(String(project.proposalStatus || ''))).length);
const filteredProjects = computed(() => {
  const keyword = String(query.value || '').trim().toLowerCase();
  if (!keyword) return projects.value;
  return projects.value.filter((project) => {
    const haystack = [
      project.name,
      project.number,
      project.contact,
      project.location,
      project.proposalStatus,
      ...displayItems(project).flatMap((item) => [item.recognitionType, item.recognitionContent]),
    ].join(' ').toLowerCase();
    return haystack.includes(keyword);
  });
});

function localId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function blankItem() {
  return { id: localId('pbi-local'), recognitionType: '', recognitionContent: '', quantity: null };
}

function displayItems(project) {
  if (!project) return [];
  if (!Array.isArray(project.items) || project.items.length === 0) {
    project.items = [blankItem()];
  }
  return project.items;
}

function visibleItems(project) {
  return displayItems(project).slice(0, 3);
}

function normalizeProject(project = {}) {
  return {
    id: project.id || localId('pbp-local'),
    projectId: project.projectId || '',
    revision: Number(project.revision || 0),
    number: project.number || '',
    name: project.name || '',
    contact: project.contact || '',
    location: project.location || '',
    proposalStatus: project.proposalStatus || '',
    updatedAt: project.updatedAt || null,
    items: Array.isArray(project.items) && project.items.length
      ? project.items.map((item) => ({
        id: item.id || localId('pbi-local'),
        recognitionType: item.recognitionType || '',
        recognitionContent: item.recognitionContent || '',
        quantity: item.quantity == null ? null : item.quantity,
      }))
      : [blankItem()],
    _isNew: Boolean(project._isNew),
  };
}

function cloneProject(project) {
  return normalizeProject(JSON.parse(JSON.stringify(project)));
}

function dateTimeText(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { hour12: false });
}

function showNotice(message) {
  notice.value = message;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { notice.value = ''; }, 2600);
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const result = await apiGet('/api/project-board');
    projects.value = (Array.isArray(result?.projects) ? result.projects : []).map(normalizeProject);
  } catch (loadError) {
    error.value = loadError?.message || '项目看板读取失败';
  } finally {
    loading.value = false;
  }
}

function openDetail(project) {
  selected.value = cloneProject(project);
  error.value = '';
}

function startCreate() {
  selected.value = normalizeProject({
    name: '',
    number: '',
    contact: '',
    location: '',
    proposalStatus: '',
    items: [blankItem()],
    _isNew: true,
  });
  error.value = '';
}

function closeDetail() {
  selected.value = null;
  error.value = '';
}

function addItem() {
  if (!selected.value) return;
  displayItems(selected.value).push(blankItem());
}

function removeItem(index) {
  if (!selected.value) return;
  if (displayItems(selected.value).length <= 1) return;
  selected.value.items.splice(index, 1);
}

function payloadOf(project) {
  return {
    projectId: project.projectId || '',
    name: project.name,
    number: project.number,
    contact: project.contact,
    location: project.location,
    proposalStatus: project.proposalStatus,
    items: displayItems(project).map((item) => ({
      recognitionType: item.recognitionType,
      recognitionContent: item.recognitionContent,
      quantity: item.quantity === '' ? null : item.quantity,
    })),
  };
}

function replaceProject(project, next) {
  const index = projects.value.findIndex((item) => item.id === project.id);
  if (index >= 0) projects.value.splice(index, 1, normalizeProject(next));
  else projects.value.unshift(normalizeProject(next));
}

async function saveSelected() {
  if (!selected.value) return false;
  if (!String(selected.value.name || '').trim()) {
    error.value = '项目名不能为空，请先填写项目名。';
    return false;
  }
  saving.value = true;
  error.value = '';
  try {
    const payload = payloadOf(selected.value);
    const result = selected.value._isNew
      ? await apiPost('/api/project-board/projects', payload)
      : await api(`/api/project-board/projects/${encodeURIComponent(selected.value.id)}`, {
        method: 'PATCH',
        body: { ...payload, expectedRevision: selected.value.revision },
      });
    replaceProject(selected.value, result.project);
    selected.value = null;
    showNotice(`已保存：${result.project.name}`);
    return true;
  } catch (saveError) {
    error.value = saveError?.message || '保存失败，请稍后重试';
    if (String(saveError?.code || '') === 'STALE_REVISION') {
      error.value = '该项目已被其他人修改。请返回项目看板刷新后再编辑，避免覆盖别人的修改。';
    }
    return false;
  } finally {
    saving.value = false;
  }
}

async function deleteSelected() {
  if (!selected.value || selected.value._isNew) return;
  const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function'
    ? window.confirm(`确定删除“${selected.value.name || '未命名项目'}”吗？删除后可在审计记录中追溯。`)
    : true;
  if (!confirmed) return;
  saving.value = true;
  error.value = '';
  try {
    await apiPost(`/api/project-board/projects/${encodeURIComponent(selected.value.id)}/delete`, {});
    projects.value = projects.value.filter((item) => item.id !== selected.value.id);
    selected.value = null;
    showNotice('项目已删除');
  } catch (deleteError) {
    error.value = deleteError?.message || '删除失败，请稍后重试';
  } finally {
    saving.value = false;
  }
}

onMounted(async () => {
  await load();
  const boardProjectId = (() => {
    try { return new URLSearchParams(location.search).get('boardProject') || ''; } catch { return ''; }
  })();
  if (!boardProjectId) return;
  const project = projects.value.find((item) => String(item.id) === boardProjectId);
  if (project) openDetail(project);
});

defineExpose({ load });
</script>

<style scoped>
.project-board-shell { display: flex; flex-direction: column; gap: 12px; }
.pb-head { display: flex; gap: 20px; align-items: flex-start; justify-content: space-between; padding: 2px 2px 0; }
.pb-head-copy p { margin: 4px 0 0; max-width: 780px; color: #6b8178; font-size: 13px; line-height: 1.7; }
.pb-eyebrow { color: #19856c; font-size: 10px; font-weight: 800; letter-spacing: .16em; }
.pb-kpis { display: flex; gap: 10px; flex: none; }
.pb-kpis div { min-width: 74px; padding: 10px 12px; border: 1px solid #dcece5; border-radius: 12px; background: #fff; text-align: center; }
.pb-kpis strong { display: block; color: #126b55; font-size: 20px; line-height: 1.1; }
.pb-kpis small { color: #78938a; font-size: 11px; }
.pb-toolbar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; }
.pb-search { display: flex; flex: 1; min-width: 260px; max-width: 560px; align-items: center; gap: 8px; padding: 0 12px; border: 1px solid #cfe0d9; border-radius: 10px; background: #fff; }
.pb-search input { flex: 1; min-width: 0; padding: 9px 0; border: 0; outline: 0; background: transparent; color: #23483b; font: inherit; font-size: 13px; }
.pb-search-icon { color: #8aa49a; font-size: 16px; }
.pb-toolbar-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.pb-btn { padding: 8px 14px; border: 1px solid #cfe0d9; border-radius: 9px; background: #fff; color: #1c6b56; cursor: pointer; font: inherit; font-size: 12.5px; }
.pb-btn:hover:not(:disabled) { background: #f2faf6; }
.pb-btn.primary { border-color: #126b55; background: #126b55; color: #fff; }
.pb-btn.primary:hover:not(:disabled) { background: #0f5a48; }
.pb-btn.danger { border-color: #f0cfca; background: #fff7f5; color: #a33b2b; }
.pb-btn.ghost { color: #6b8178; }
.pb-btn:disabled { cursor: not-allowed; opacity: .55; }
.pb-alert { display: flex; gap: 12px; align-items: center; padding: 10px 13px; border: 1px solid #f0d2cc; border-radius: 10px; background: #fff7f5; color: #a33b2b; font-size: 12.5px; }
.pb-alert.success { border-color: #cfe8dc; background: #f3fbf6; color: #1a7a5c; }
.pb-link { padding: 0; border: 0; background: none; color: #177a62; cursor: pointer; font: inherit; font-size: 12px; text-decoration: underline; text-underline-offset: 3px; }
.pb-empty { padding: 52px 20px; border: 1px dashed #cfe0d9; border-radius: 14px; background: #fff; text-align: center; color: #6b8178; }
.pb-empty strong { display: block; margin-bottom: 6px; color: #23483b; font-size: 16px; }
.pb-empty p { margin: 0; font-size: 12.5px; }
.pb-card-grid { border: 1px solid #e1ebe6; border-radius: 12px; }
.pb-card { min-height: 240px; }
.pb-card:hover .pb-open-hint { color: #126b55; transform: translateX(2px); }
.pb-status { display: inline-flex; align-items: center; min-height: 22px; padding: 0 8px; border-radius: 999px; background: #eaf7f1; color: #126b55; font-size: 11px; font-weight: 700; white-space: nowrap; }
.pb-card-items { display: flex; flex-direction: column; gap: 5px; margin-top: 12px; }
.pb-item-chip { display: flex; gap: 6px; align-items: baseline; padding: 5px 7px; border-radius: 7px; background: #f7fbf9; color: #45665a; font-size: 11.5px; line-height: 1.45; }
.pb-item-chip b { flex: none; color: #126b55; font-size: 10.5px; }
.pb-item-chip span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pb-item-chip em { flex: none; color: #8a7460; font-style: normal; font-size: 10.5px; }
.pb-card-items small { color: #8aa49a; font-size: 10.5px; padding-left: 2px; }
.pb-card-foot { display: flex; gap: 12px; justify-content: space-between; align-items: center; margin-top: auto; padding-top: 12px; color: #8aa49a; font-size: 10.5px; }
.pb-open-hint { color: #7c97a5; transition: color 150ms ease, transform 150ms ease; }
.pb-foot { display: flex; flex-wrap: wrap; gap: 12px; justify-content: space-between; color: #8aa49a; font-size: 11.5px; padding: 0 2px; }

.pb-detail-head { display: flex; gap: 16px; align-items: flex-start; padding: 2px 2px 0; }
.pb-back { flex: none; padding: 8px 12px; border: 1px solid #cfe0d9; border-radius: 9px; background: #fff; color: #1c6b56; cursor: pointer; font: inherit; font-size: 12px; }
.pb-back:hover { background: #f2faf6; }
.pb-detail-title { flex: 1; min-width: 0; }
.pb-detail-title h2 { margin: 2px 0 3px; color: #16392d; font-size: 24px; line-height: 1.25; }
.pb-detail-title p { margin: 0; color: #6b8178; font-size: 12.5px; }
.pb-detail-actions { display: flex; flex-wrap: wrap; gap: 8px; flex: none; }
.pb-detail-card { padding: 18px 20px; border: 1px solid #dbe7e1; border-radius: 14px; background: #fff; box-shadow: 0 10px 26px rgba(22, 57, 45, .04); }
.pb-detail-card-head { display: flex; gap: 16px; align-items: flex-start; justify-content: space-between; margin-bottom: 14px; }
.pb-detail-card-head h3 { margin: 0 0 4px; color: #16392d; font-size: 17px; }
.pb-detail-card-head p { margin: 0; color: #78938a; font-size: 11.5px; line-height: 1.6; }
.pb-form-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
.pb-form-grid label { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.pb-form-grid label.wide { grid-column: span 2; }
.pb-form-grid label span, .pb-detail-item label span { color: #5e7a70; font-size: 11.5px; font-weight: 600; }
.pb-form-grid input, .pb-form-grid textarea, .pb-form-grid select, .pb-detail-item input, .pb-detail-item textarea { width: 100%; box-sizing: border-box; padding: 9px 10px; border: 1px solid #cfe0d9; border-radius: 8px; background: #fbfdfc; color: #24463a; font: inherit; font-size: 12.5px; line-height: 1.5; resize: vertical; }
.pb-form-grid input:focus, .pb-form-grid textarea:focus, .pb-form-grid select:focus, .pb-detail-item input:focus, .pb-detail-item textarea:focus { outline: 0; border-color: #2fb89a; background: #fff; box-shadow: 0 0 0 3px rgba(47, 184, 154, .12); }
.pb-detail-items { display: flex; flex-direction: column; gap: 10px; }
.pb-detail-item { position: relative; display: grid; grid-template-columns: 140px minmax(0, 1fr) 100px; gap: 12px; padding: 12px; border: 1px solid #e1ebe6; border-radius: 10px; background: #fbfdfc; }
.pb-detail-item .pb-item-index { grid-column: 1 / -1; color: #19856c; font-size: 11px; font-weight: 800; letter-spacing: .04em; }
.pb-detail-item label { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.pb-detail-item label.grow { min-width: 0; }
.pb-detail-item label.qty { width: 100px; }
.pb-remove-item { position: absolute; top: 9px; right: 9px; width: 24px; height: 24px; border: 1px solid #f0d2cc; border-radius: 50%; background: #fff; color: #b23b2e; cursor: pointer; font-size: 14px; line-height: 1; }
.pb-remove-item:hover { background: #fff3f0; }
.pb-detail-foot { display: flex; gap: 12px; align-items: center; justify-content: space-between; color: #8aa49a; font-size: 11.5px; padding: 2px 2px 8px; }
@media (max-width: 760px) {
  .pb-head, .pb-detail-head { flex-direction: column; gap: 12px; }
  .pb-kpis { width: 100%; }
  .pb-kpis div { flex: 1; }
  .pb-search { max-width: none; }
  .pb-toolbar-actions, .pb-detail-actions { width: 100%; }
  .pb-toolbar-actions .pb-btn, .pb-detail-actions .pb-btn { flex: 1; }
  .pb-detail-title h2 { font-size: 21px; }
  .pb-form-grid { grid-template-columns: 1fr; }
  .pb-form-grid label.wide { grid-column: auto; }
  .pb-detail-item { grid-template-columns: 1fr; }
  .pb-detail-item label.qty { width: auto; }
  .pb-detail-foot { flex-direction: column; align-items: stretch; }
  .pb-card { min-height: 220px; }
}
</style>
