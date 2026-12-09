<script setup>
import { computed, onMounted, ref } from 'vue';
import AppIcon from './AppIcon.vue';
import StateBlock from './StateBlock.vue';
import { useWorkbenchOverview } from '../useWorkbenchOverview.js';

const props = defineProps({
  mobile: { type: Boolean, default: false },
});
const emit = defineEmits(['create', 'configured']);
const quick = useWorkbenchOverview();
const customOpen = ref(false);
const draftKeys = ref([]);
const formError = ref('');

const iconFor = Object.freeze({
  customer: 'customer',
  contact: 'user',
  lead: 'lead',
  followup: 'message',
  contract: 'contract',
  opportunity: 'opportunity',
});

const selectedDraftItems = computed(() => {
  const byKey = new Map(quick.quickAvailable.value.map((item) => [item.key, item]));
  return draftKeys.value.map((key) => byKey.get(key)).filter(Boolean);
});

function openCustomizer() {
  draftKeys.value = quick.quickItems.value.map((item) => item.key);
  formError.value = '';
  customOpen.value = true;
}

function closeCustomizer() {
  customOpen.value = false;
  formError.value = '';
}

function toggleItem(key) {
  const selected = draftKeys.value.includes(key);
  if (selected) {
    draftKeys.value = draftKeys.value.filter((item) => item !== key);
    return;
  }
  if (draftKeys.value.length >= 5) {
    formError.value = '最多选择 5 个快捷项';
    return;
  }
  draftKeys.value = [...draftKeys.value, key];
  formError.value = '';
}

function moveItem(index, offset) {
  const target = index + offset;
  if (target < 0 || target >= draftKeys.value.length) return;
  const next = draftKeys.value.slice();
  [next[index], next[target]] = [next[target], next[index]];
  draftKeys.value = next;
}

async function saveCustomizer() {
  if (!draftKeys.value.length) {
    formError.value = '至少选择 1 个快捷项';
    return;
  }
  try {
    await quick.saveQuickCreate(draftKeys.value, {
      expectedRevision: quick.quick.value.revision,
    });
    customOpen.value = false;
    emit('configured', quick.quick.value);
  } catch (error) {
    formError.value = error?.message || '快捷项保存失败';
  }
}

function createItem(item) {
  emit('create', {
    kind: item.key,
    action: item.action,
    item,
  });
}

onMounted(() => quick.loadQuickCreate());
</script>

<template>
  <section class="quick-create" aria-labelledby="quick-create-title" :class="{ mobile }">
    <header class="quick-head">
      <div>
        <span class="eyebrow">Quick create</span>
        <h2 id="quick-create-title">快捷新建</h2>
      </div>
      <button
        class="configure-button"
        type="button"
        :disabled="quick.quickLoading.value || !quick.quickAvailable.value.length"
        @click="openCustomizer"
      >
        自定义
      </button>
    </header>

    <StateBlock
      v-if="quick.quickLoading.value && !quick.quickItems.value.length"
      tone="loading"
      title="正在读取快捷入口"
    />
    <StateBlock
      v-else-if="quick.quickError.value && !quick.quickItems.value.length"
      tone="error"
      title="快捷入口读取失败"
      :description="quick.quickError.value"
      action-label="重试"
      @action="quick.loadQuickCreate"
    />
    <StateBlock
      v-else-if="!quick.quickItems.value.length"
      title="没有可用的快速新建项"
      description="当前岗位没有这些业务的新增权限。"
    />
    <div v-else class="quick-grid">
      <button
        v-for="item in quick.quickItems.value"
        :key="item.key"
        class="quick-item"
        type="button"
        @click="createItem(item)"
      >
        <span class="quick-icon">
          <AppIcon :name="iconFor[item.key] || 'plus'" :size="18" />
        </span>
        <span>
          <strong>{{ item.label }}</strong>
          <small>{{ item.description }}</small>
        </span>
        <AppIcon name="plus" :size="14" />
      </button>
    </div>

    <div v-if="customOpen" class="customizer-backdrop" role="presentation" @click.self="closeCustomizer">
      <section class="customizer" role="dialog" aria-modal="true" aria-labelledby="quick-custom-title">
        <header>
          <div>
            <span class="eyebrow">Personal layout</span>
            <h3 id="quick-custom-title">自定义快捷新建</h3>
            <p>选择 1–5 项，并按常用顺序排列。</p>
          </div>
          <button class="icon-button" type="button" aria-label="关闭" @click="closeCustomizer">
            <AppIcon name="close" :size="17" />
          </button>
        </header>

        <div class="customizer-body">
          <div class="selected-strip">
            <div v-if="!selectedDraftItems.length" class="selected-empty">尚未选择快捷项</div>
            <div v-for="(item, index) in selectedDraftItems" :key="item.key" class="selected-chip">
              <b>{{ index + 1 }}</b>
              <span>{{ item.label }}</span>
              <button type="button" aria-label="前移" :disabled="index === 0" @click="moveItem(index, -1)">
                <AppIcon name="chevron-left" :size="13" />
              </button>
              <button
                type="button"
                aria-label="后移"
                :disabled="index === selectedDraftItems.length - 1"
                @click="moveItem(index, 1)"
              >
                <AppIcon name="chevron-right" :size="13" />
              </button>
            </div>
          </div>

          <div class="available-list">
            <label
              v-for="item in quick.quickAvailable.value"
              :key="item.key"
              class="available-item"
              :class="{ selected: draftKeys.includes(item.key) }"
            >
              <input
                type="checkbox"
                :checked="draftKeys.includes(item.key)"
                @change="toggleItem(item.key)"
              >
              <span class="quick-icon"><AppIcon :name="iconFor[item.key] || 'plus'" :size="17" /></span>
              <span><strong>{{ item.label }}</strong><small>{{ item.description }}</small></span>
            </label>
          </div>
        </div>

        <p v-if="formError" class="customizer-error" role="alert">{{ formError }}</p>
        <footer>
          <button class="button secondary" type="button" @click="closeCustomizer">取消</button>
          <button class="button primary" type="button" :disabled="quick.quickSaving.value" @click="saveCustomizer">
            {{ quick.quickSaving.value ? '保存中…' : '保存布局' }}
          </button>
        </footer>
      </section>
    </div>
  </section>
</template>

<style scoped>
.quick-create {
  grid-column: 1 / -1;
  min-width: 0;
  border: 1px solid var(--line, #e4e9f1);
  border-radius: 16px;
  background: var(--surface, #fff);
  box-shadow: var(--shadow-sm, 0 1px 2px rgba(24, 38, 65, 0.04));
  padding: 20px 22px 22px;
}

.quick-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 14px;
}

.quick-head h2 {
  margin: 3px 0 0;
  color: var(--text, #202c3f);
  font-size: 19px;
  line-height: 1.25;
}

.eyebrow {
  color: var(--gold, #cb8a28);
  font-size: 10px;
  font-weight: 800;
  letter-spacing: .13em;
  text-transform: uppercase;
}

.configure-button {
  border: 1px solid var(--line-strong, #d5dde9);
  border-radius: 7px;
  background: #fff;
  color: var(--text-soft, #69758a);
  padding: 7px 11px;
  font-size: 11.5px;
  font-weight: 650;
  cursor: pointer;
}

.configure-button:hover:not(:disabled) {
  border-color: var(--blue, #2764e7);
  color: var(--blue, #2764e7);
}

.quick-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(120px, 1fr));
  gap: 9px;
}

.quick-item {
  display: grid;
  grid-template-columns: auto 1fr auto;
  align-items: center;
  gap: 9px;
  min-height: 58px;
  border: 1px solid var(--line, #e4e9f1);
  border-radius: 9px;
  background: #fff;
  padding: 9px 11px;
  text-align: left;
  cursor: pointer;
  transition: border-color 140ms ease, transform 140ms ease, box-shadow 140ms ease;
}

.quick-item:hover {
  border-color: #b7c5d8;
  box-shadow: var(--shadow-sm, 0 1px 2px rgba(24, 38, 65, 0.04));
  transform: translateY(-1px);
}

.quick-icon {
  display: grid;
  width: 31px;
  height: 31px;
  place-items: center;
  border-radius: 8px;
  background: var(--blue-pale, #eaf1ff);
  color: var(--blue, #2764e7);
}

.quick-item > span:nth-child(2),
.available-item > span:last-child {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.quick-item strong,
.available-item strong {
  color: var(--text, #202c3f);
  font-size: 12.5px;
}

.quick-item small,
.available-item small {
  overflow: hidden;
  color: var(--text-faint, #98a3b5);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.quick-item > :deep(.app-icon:last-child) {
  color: var(--text-faint, #98a3b5);
}

.customizer-backdrop {
  position: fixed;
  z-index: 90;
  inset: 0;
  display: grid;
  place-items: center;
  background: rgba(15, 28, 42, .42);
  padding: 20px;
}

.customizer {
  width: min(620px, 100%);
  max-height: min(760px, calc(100vh - 40px));
  overflow: auto;
  border-radius: 16px;
  background: #fff;
  box-shadow: 0 24px 60px rgba(18, 31, 45, .25);
  padding: 22px;
}

.customizer header,
.customizer footer {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.customizer h3 {
  margin: 4px 0 5px;
  font-size: 20px;
}

.customizer header p {
  margin: 0;
  color: var(--text-soft, #69758a);
  font-size: 12px;
}

.customizer-body {
  display: grid;
  gap: 16px;
  margin: 20px 0;
}

.selected-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  min-height: 42px;
  border-radius: 9px;
  background: var(--surface-subtle, #f8faff);
  padding: 8px;
}

.selected-empty {
  color: var(--text-faint, #98a3b5);
  padding: 8px;
  font-size: 12px;
}

.selected-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid var(--line, #e4e9f1);
  border-radius: 7px;
  background: #fff;
  padding: 5px 6px 5px 8px;
  font-size: 11.5px;
}

.selected-chip b {
  color: var(--blue, #2764e7);
}

.selected-chip button {
  display: grid;
  width: 22px;
  height: 22px;
  place-items: center;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text-soft, #69758a);
  cursor: pointer;
}

.selected-chip button:hover:not(:disabled) {
  background: var(--blue-pale, #eaf1ff);
}

.selected-chip button:disabled {
  opacity: .25;
}

.available-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.available-item {
  display: grid;
  grid-template-columns: auto auto 1fr;
  align-items: center;
  gap: 9px;
  border: 1px solid var(--line, #e4e9f1);
  border-radius: 9px;
  padding: 10px;
  cursor: pointer;
}

.available-item.selected {
  border-color: #b8cbf2;
  background: #f7faff;
}

.available-item input {
  accent-color: var(--blue, #2764e7);
}

.customizer-error {
  margin: 0 0 12px;
  color: var(--red, #d84c5b);
  font-size: 12px;
}

.customizer footer {
  justify-content: flex-end;
}

@media (max-width: 1100px) {
  .quick-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

@media (max-width: 767px) {
  .quick-create {
    padding: 17px 16px 18px;
  }

  .quick-head h2 {
    font-size: 18px;
  }

  .quick-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .quick-item {
    min-height: 54px;
    padding: 8px;
  }

  .quick-item small {
    display: none;
  }

  .customizer-backdrop {
    align-items: end;
    padding: 0;
  }

  .customizer {
    width: 100%;
    max-height: calc(100dvh - 20px);
    border-radius: 16px 16px 0 0;
    padding: 18px 16px calc(18px + env(safe-area-inset-bottom));
  }

  .available-list {
    grid-template-columns: 1fr;
  }
}
</style>
