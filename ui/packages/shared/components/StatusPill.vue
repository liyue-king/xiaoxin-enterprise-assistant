<script setup>
defineProps({
  tone: { type: String, default: 'blue' },
  compact: { type: Boolean, default: false },
});
</script>

<template>
  <span class="status-pill" :class="[`tone-${tone}`, { compact }]">
    <slot />
  </span>
</template>
