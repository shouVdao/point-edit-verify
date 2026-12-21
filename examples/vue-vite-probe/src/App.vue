<script setup lang="ts">
import ActionCard from "./components/ActionCard.vue";
import MultiRootBanner from "./components/MultiRootBanner.vue";

defineOptions({
  name: "App",
});

const internalSecret = "SUPER_SECRET_VUE_TOKEN_999";
</script>

<template>
  <main class="vue-probe-shell">
    <MultiRootBanner
      class="fallthrough-subtitle"
      title="Point. Edit. Verify. — Vue 3 Probe"
      :secret-token="internalSecret"
    />
    <ActionCard label="v0.2.0 Release Check" :api-secret="internalSecret" />
  </main>
</template>
