<script setup>
import { onBeforeUnmount, watch } from 'vue';
import AppIcon from './AppIcon.vue';

const props = defineProps({
  open: { type: Boolean, default: false },
  title: { type: String, default: '详情' },
  subtitle: { type: String, default: '' },
  mobile: { type: Boolean, default: false },
  hideMobileTitle: { type: Boolean, default: false },
});
const emit = defineEmits(['close']);

function onKeydown(event) {
  if (event.key === 'Escape' && props.open) emit('close');
}

watch(() => props.open, (open) => {
  document.body.classList.toggle('drawer-open', open);
});

window.addEventListener('keydown', onKeydown);
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown);
  document.body.classList.remove('drawer-open');
});
</script>

<template>
  <Teleport to="body">
    <Transition name="drawer-fade">
      <div v-if="open" class="drawer-layer" :class="{ mobile }" @mousedown.self="$emit('close')">
        <section class="entity-drawer" :class="{ mobile }" role="dialog" aria-modal="true" :aria-label="title">
          <header class="drawer-header">
            <div class="drawer-heading" :class="{ 'mobile-hidden-copy': mobile && hideMobileTitle }">
              <button v-if="mobile" class="icon-button back" type="button" aria-label="返回" @click="$emit('close')">
                <AppIcon name="chevron-left" :size="22" />
              </button>
              <div>
                <h2>{{ title }}</h2>
                <p v-if="subtitle">{{ subtitle }}</p>
              </div>
            </div>
            <button class="icon-button" type="button" aria-label="关闭详情" @click="$emit('close')">
              <AppIcon name="close" :size="20" />
            </button>
          </header>
          <div class="drawer-content">
            <slot />
          </div>
          <footer v-if="$slots.footer" class="drawer-footer">
            <slot name="footer" />
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>
