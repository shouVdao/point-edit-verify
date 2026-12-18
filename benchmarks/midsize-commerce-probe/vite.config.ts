import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { createApp } from "./server/app.js";

/**
 * Serves the real `/api` router from the same Vite process during `pnpm dev`
 * and `pnpm preview`, so the React pages talk to the actual domain services
 * without a second terminal or any external service.
 */
function commerceApiPlugin(): Plugin {
  return {
    name: "midsize-commerce-api",
    configureServer(server) {
      const app = createApp({ seed: "default" });
      server.middlewares.use((req, res, next) => {
        if (!(req.url ?? "").startsWith("/api/")) {
          next();
          return;
        }
        void app.handle(req, res).catch(next);
      });
    },
    configurePreviewServer(server) {
      const app = createApp({ seed: "default" });
      server.middlewares.use((req, res, next) => {
        if (!(req.url ?? "").startsWith("/api/")) {
          next();
          return;
        }
        void app.handle(req, res).catch(next);
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), commerceApiPlugin()],
  server: {
    host: "127.0.0.1",
    port: 5173,
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
  },
});
