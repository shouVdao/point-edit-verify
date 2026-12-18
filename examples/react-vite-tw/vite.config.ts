import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { pevVitePlugin } from "@pev/vite";

export default defineConfig({
  plugins: [pevVitePlugin(), react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: 5173,
  },
});
