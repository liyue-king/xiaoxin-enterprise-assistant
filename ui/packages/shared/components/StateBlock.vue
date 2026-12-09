<script setup>
import AppIcon from './AppIcon.vue';

defineProps({
  tone: { type: String, default: 'empty' },
  title: { type: String, required: true },
  description: { type: String, default: '' },
  actionLabel: { type: String, default: '' },
});
defineEmits(['action']);
</script>

<template>
  <div class="state-block" :class="`state-${tone}`" role="status">
    <span class="state-mark">
      <AppIcon :name="tone === 'error' ? 'alert' : tone === 'loading' ? 'refresh' : 'dot'" :size="20" />
    </span>
    <strong>{{ title }}</strong>
    <p v-if="description">{{ description }}</p>
    <button v-if="actionLabel" class="button secondary" type="button" @click="$emit('action')">
      {{ actionLabel }}
    </button>
  </div>
</template>
