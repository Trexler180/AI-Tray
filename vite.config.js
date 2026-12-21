import { resolve } from "node:path";
import { defineConfig } from "vite";

// Puts dev/demo.js in front of both pages, so `npm run dev` opens the panel and
// the widget in an ordinary browser with invented numbers behind them. `serve`
// keeps it out of builds, and the script itself steps aside inside the app.
const demoBackend = {
  name: "demo-backend",
  apply: "serve",
  transformIndexHtml: () => [
    { tag: "script", attrs: { src: "/dev/demo.js" }, injectTo: "head-prepend" },
  ],
};

// Tauri expects a fixed dev port and no clearScreen so Rust logs stay visible.
export default defineConfig({
  plugins: [demoBackend],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  build: {
    target: "es2021",
    // Vite 8's bundler is rolldown/oxc. Asking for the old esbuild minifier
    // here would pull esbuild back in as a separate dependency.
    minify: "oxc",
    sourcemap: false,
    rollupOptions: {
      // Two windows, two documents: the popover panel and the taskbar widget.
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        widget: resolve(import.meta.dirname, "widget.html"),
      },
    },
  },
});
