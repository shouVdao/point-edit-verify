import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { pevVitePlugin } from "@pev/vite";

export default defineConfig({
  plugins: [pevVitePlugin(), vue()],
  server: {
    host: "127.0.0.1",
    port: 5174,
  },
});
