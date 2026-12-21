import { createApp } from "vue";
import App from "./App.vue";

const warnings: string[] = [];
window.__PEV_VUE_WARNINGS__ = warnings;

const app = createApp(App);
app.config.warnHandler = (msg) => {
  warnings.push(msg);
};
app.mount("#app");
