<script setup lang="ts">
import { computed, ref } from "vue";

defineOptions({
  name: "ActionCard",
});

const props = defineProps<{
  label: string;
  apiSecret: string;
}>();

const active = ref(true);
const badgeClass = computed(() =>
  active.value ? "badge badge-active" : "badge badge-idle"
);
const badgeStyle = computed(() => ({
  color: active.value ? "#065f46" : "#6b7280",
}));
const statusText = computed(() => (active.value ? "Live Vue 3" : "Idle"));

function toggleStatus(): void {
  active.value = !active.value;
}
</script>

<template>
  <section class="action-card" data-role="vue-action-card">
    <h2 class="card-heading">Release Readiness Controls</h2>
    <button
      id="vue-primary-btn"
      class="px-4 py-2 rounded bg-blue-600 text-white"
      style="letter-spacing: 0.02em"
      type="button"
      @click="toggleStatus"
    >
      Save Changes
    </button>
    <span id="vue-dynamic-badge" :class="badgeClass" :style="badgeStyle">{{ statusText }}</span>
    <small id="vue-prop-echo">{{ props.label }}</small>
  </section>
</template>

<style scoped>
.action-card {
  border: 1px solid #d4d4d8;
  border-radius: 12px;
  padding: 16px;
}
</style>
