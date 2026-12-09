<script setup>
defineProps({
  name: { type: String, default: 'dot' },
  size: { type: [Number, String], default: 18 },
});
</script>

<template>
  <svg
    class="app-icon"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <template v-if="name === 'home'">
      <path d="M3.5 10.5 12 3.8l8.5 6.7v9a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5z" />
      <path d="M9 21v-6h6v6" />
    </template>
    <template v-else-if="name === 'lead'">
      <path d="m12 2 6.5 4.1v8.2L12 18.4l-6.5-4.1V6.1z" />
      <path d="m8.8 9.9 2.1 2.2 4.5-4.6" />
    </template>
    <template v-else-if="name === 'customer'">
      <circle cx="12" cy="8" r="4" />
      <path d="M4.5 21a7.5 7.5 0 0 1 15 0" />
    </template>
    <template v-else-if="name === 'opportunity'">
      <rect x="3" y="3" width="7" height="7" rx="1.2" />
      <rect x="14" y="3" width="7" height="7" rx="1.2" />
      <rect x="3" y="14" width="7" height="7" rx="1.2" />
      <rect x="14" y="14" width="7" height="7" rx="1.2" />
    </template>
    <template v-else-if="name === 'contract'">
      <path d="M6 2.8h9l3 3v15.4H6z" />
      <path d="M15 2.8v3h3M9 11h6M9 15h6M9 19h4" />
    </template>
    <template v-else-if="name === 'work'">
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <path d="M8 3v4M16 3v4M3 10h18M8 14h2M14 14h2" />
    </template>
    <template v-else-if="name === 'search'">
      <circle cx="10.8" cy="10.8" r="6.8" />
      <path d="m16 16 4.3 4.3" />
    </template>
    <template v-else-if="name === 'plus'">
      <path d="M12 5v14M5 12h14" />
    </template>
    <template v-else-if="name === 'filter'">
      <path d="M3 5h18M6 12h12M9.5 19h5" />
    </template>
    <template v-else-if="name === 'columns'">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16M15 4v16" />
    </template>
    <template v-else-if="name === 'refresh'">
      <path d="M20 7v5h-5M4 17v-5h5" />
      <path d="M6.1 8.1A7.5 7.5 0 0 1 19 10.5M18 15.9A7.5 7.5 0 0 1 5 13.5" />
    </template>
    <template v-else-if="name === 'download'">
      <path d="M12 3v12M7.5 10.5 12 15l4.5-4.5M4 20h16" />
    </template>
    <template v-else-if="name === 'chevron-right'">
      <path d="m9 5 7 7-7 7" />
    </template>
    <template v-else-if="name === 'chevron-left'">
      <path d="m15 5-7 7 7 7" />
    </template>
    <template v-else-if="name === 'close'">
      <path d="M5 5 19 19M19 5 5 19" />
    </template>
    <template v-else-if="name === 'edit'">
      <path d="M4 20h4l11.2-11.2a2.2 2.2 0 0 0 0-3.1l-.9-.9a2.2 2.2 0 0 0-3.1 0L4 16z" />
      <path d="m13.8 6.2 4 4" />
    </template>
    <template v-else-if="name === 'message'">
      <path d="M4.5 4.5h15v12h-9l-4.5 3v-3h-1.5z" />
      <path d="M8 9h8M8 12.5h5" />
    </template>
    <template v-else-if="name === 'check'">
      <path d="m4.5 12.5 4.6 4.6L20 6.5" />
    </template>
    <template v-else-if="name === 'alert'">
      <path d="M12 3 2.8 20h18.4z" />
      <path d="M12 9v5M12 17v.2" />
    </template>
    <template v-else-if="name === 'more'">
      <circle cx="5" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="19" cy="12" r="1" fill="currentColor" stroke="none" />
    </template>
    <template v-else-if="name === 'arrow-up'">
      <path d="M12 19V5M6.5 10.5 12 5l5.5 5.5" />
    </template>
    <template v-else-if="name === 'user'">
      <circle cx="12" cy="7" r="4" />
      <path d="M5 21a7 7 0 0 1 14 0" />
    </template>
    <template v-else-if="name === 'briefcase'">
      <rect x="3" y="7" width="18" height="13" rx="2" />
      <path d="M9 7V4h6v3M3 12h18" />
    </template>
    <template v-else-if="name === 'number'">
      <path d="M8 3 6.5 21M17.5 3 16 21M3.5 9h17M2.5 15h17" />
    </template>
    <template v-else-if="name === 'bookmark'">
      <path d="M6 3.5h12v17L12 17l-6 3.5z" />
    </template>
    <template v-else-if="name === 'pin'">
      <path d="m9 4 6 6M8 9l7 7M4.5 19.5l5-5M14.5 3.5 20.5 9.5l-4 1-5 5-1 4-1-1-4-4-1-1 4-1 5-5z" />
    </template>
    <template v-else-if="name === 'expand'">
      <path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5" />
    </template>
    <template v-else-if="name === 'grip'">
      <circle cx="8" cy="7" r="1" fill="currentColor" stroke="none" />
      <circle cx="16" cy="7" r="1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="16" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="17" r="1" fill="currentColor" stroke="none" />
      <circle cx="16" cy="17" r="1" fill="currentColor" stroke="none" />
    </template>
    <template v-else-if="name === 'trash'">
      <path d="M4 7h16M9 3h6l1 4H8zM7 7l1 14h8l1-14M10 11v6M14 11v6" />
    </template>
    <template v-else>
      <circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" />
    </template>
  </svg>
</template>
