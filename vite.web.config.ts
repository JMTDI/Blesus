// The browser version of Blesus, served by the server in server/.

import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { readFileSync } from "fs";

const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "package.json"), "utf8")) as { version: string };
const web = (file: string) => path.resolve(__dirname, "src/web/tauri", file);
const plugins = web("plugins.ts");

const icons = [
  { name: "app-icon-180.png", file: "ios/AppIcon-60x60@3x.png", size: 180 },
  { name: "app-icon-512.png", file: "icon.png", size: 512 },
];

/** Lets phones add Blesus to the home screen and open it full screen. */
const homeScreen = (): Plugin => ({
  name: "blesus-home-screen",
  generateBundle() {
    // At the root, so it covers the whole site; it shows notifications.
    this.emitFile({ type: "asset", fileName: "sw.js", source: readFileSync(path.resolve(__dirname, "src/web/sw.js")) });
    for (const { name, file } of icons) {
      const source = readFileSync(path.resolve(__dirname, "src-tauri/icons", file));
      this.emitFile({ type: "asset", fileName: name, source });
    }
    this.emitFile({
      type: "asset",
      fileName: "manifest.webmanifest",
      source: JSON.stringify({
        name: "Blesus",
        short_name: "Blesus",
        start_url: "/",
        display: "standalone",
        // The installed app can be chosen for email links.
        protocol_handlers: [{ protocol: "mailto", url: "/#mailto=%s" }],
        background_color: "#14161d",
        theme_color: "#14161d",
        icons: icons.map(({ name, size }) => ({ src: `/${name}`, sizes: `${size}x${size}`, type: "image/png" })),
      }),
    });
  },
});

export default defineConfig({
  plugins: [react(), tailwindcss(), homeScreen()],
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
