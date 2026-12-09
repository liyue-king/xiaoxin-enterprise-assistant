<script setup>
import { computed, reactive } from 'vue';
import AppIcon from './AppIcon.vue';

const props = defineProps({
  controller: { type: Object, required: true },
  mobile: { type: Boolean, default: false },
});

const c = reactive(props.controller);

const pageNumbers = computed(() => {
  const total = Math.max(1, Number(c.pageCount) || 1);
  const current = Math.max(1, Number(c.page) || 1);
  if (total <= 7) return Array.from({ length: total }, (_, index) => index + 1);
  const values = new Set([1, total, current - 1, current, current + 1]);
  return [...values]
    .filter((value) => value >= 1 && value <= total)
    .sort((left, right) => left - right);
});

function labelFor(index, values) {
  if (index === 0) return '';
  const previous = values[index - 1];
  return values[index] - previous > 1 ? '…' : '';
}
</script>

<template>
  <footer class="workspace-list-pager" :class="{ 'is-mobile': mobile }">
    <div>
      <strong>共 {{ c.total }} 条</strong>
      <span v-if="c.selectedCount">· 已选 {{ c.selectedCount }} 条</span>
      <span v-if="c.backendDegraded">· 本地回退分页</span>
    </div>
    <div class="pager-actions">
      <label>每页
        <select :value="c.pageSize" @change="c.setPageSize($event.target.value)">
          <option :value="20">20</option>
          <option :value="50">50</option>
          <option :value="100">100</option>
          <option :value="200">200</option>
        </select>
      </label>
      <button type="button" :disabled="c.page <= 1" aria-label="上一页" @click="c.setPage(c.page - 1)">
        <AppIcon name="chevron-left" :size="15" />
      </button>
      <template v-for="(number, index) in pageNumbers" :key="number">
        <span v-if="labelFor(index, pageNumbers)" class="pager-gap">…</span>
        <button type="button" :class="{ active: c.page === number }" @click="c.setPage(number)">{{ number }}</button>
      </template>
      <button type="button" :disabled="!c.hasMore && c.page >= c.pageCount" aria-label="下一页" @click="c.setPage(c.page + 1)">
        <AppIcon name="chevron-right" :size="15" />
      </button>
    </div>
  </footer>
</template>

<style scoped>
.workspace-list-pager {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  border-top: 1px solid #e2e8e4;
  padding: 14px 4px 8px;
  color: #66716b;
  font-size: 12px;
}

.workspace-list-pager > div {
  display: flex;
  align-items: center;
  gap: 5px;
}

.workspace-list-pager strong {
  color: #2e3c35;
}

.pager-actions {
  width: 100%;
  flex-wrap: wrap;
  justify-content: center;
}

.pager-actions label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-right: 4px;
}

.pager-actions select {
  min-height: 30px;
  border: 1px solid #d2dcd6;
  border-radius: 6px;
  background: #fff;
  padding: 0 6px;
}

.pager-actions button {
  display: inline-grid;
  min-width: 30px;
  height: 30px;
  place-items: center;
  border: 1px solid #d2dcd6;
  border-radius: 6px;
  background: #fff;
  color: #48534d;
  cursor: pointer;
}

.pager-actions button:hover,
.pager-actions button.active {
  border-color: #1d5b48;
  background: #1d5b48;
  color: #fff;
}

.pager-actions button:disabled {
  cursor: default;
  opacity: .45;
}

.pager-gap {
  color: #87918b;
}

.workspace-list-pager.is-mobile {
  align-items: stretch;
  flex-direction: column;
}

.workspace-list-pager.is-mobile .pager-actions {
  justify-content: space-between;
}
</style>
