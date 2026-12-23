import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => ({
  plugins: [react(), {
    name: "koma-web-entry",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        return mode === "hosted" ? html.replace("/src/main.tsx", "/src/hosted.tsx") : html;
      },
    },
  }],
  server: {
    fs: { allow: [".", "../shared"] },
    proxy: mode === "hosted" ? {
      "/api/": "http://127.0.0.1:4823",
      "/v1/": "http://127.0.0.1:4823",
    } : undefined,
    port: 1420,
    strictPort: true,
  },
}));
