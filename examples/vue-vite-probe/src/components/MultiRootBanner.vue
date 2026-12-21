<script setup lang="ts">
defineOptions({
  name: "MultiRootBanner",
  inheritAttrs: false,
});

defineProps<{
  title: string;
  secretToken: string;
}>();
</script>

<template>
  <header class="banner-header">
    <h1 id="vue-banner-title">{{ title }}</h1>
  </header>
  <p v-bind="$attrs" id="vue-banner-subtitle">
    Multi-root Vue 3 component with inheritAttrs disabled (zero runtime warnings expected).
  </p>
</template>
