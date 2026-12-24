// The browser version of Blesus, served by the server in server/.

import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { readFileSync } from "fs";

const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "package.json"), "utf8")) as { version: string };
const web = (file: string) => path.resolve(__dirname, "src/web/tauri", file);
const plugins = web("plugins.ts");

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@tauri-apps/api/core": web("core.ts"),
      "@tauri-apps/api/event": web("event.ts"),
      "@tauri-apps/api/window": web("window.ts"),
      "@tauri-apps/api/path": plugins,
      "@tauri-apps/plugin-sql": web("sql.ts"),
      "@tauri-apps/plugin-dialog": web("dialog.ts"),
      "@tauri-apps/plugin-fs": web("fs.ts"),
      "@tauri-apps/plugin-opener": plugins,
      "@tauri-apps/plugin-notification": plugins,
      "@tauri-apps/plugin-clipboard-manager": plugins,
      "@tauri-apps/plugin-http": plugins,
      "@tauri-apps/plugin-updater": plugins,
      "@tauri-apps/plugin-process": plugins,
      "@tauri-apps/plugin-autostart": plugins,
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __WEB__: "true",
  },
  build: {
    outDir: "dist-web",
    rollupOptions: { input: path.resolve(__dirname, "web.html") },
  },
});
