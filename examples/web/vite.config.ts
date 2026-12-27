import { defineConfig } from "vite";

export default defineConfig({
  worker: { format: "es" },
  // Pre-bundling would move the module away from its .wasm file.
  optimizeDeps: { exclude: ["wa-sqlite"] },
  build: { target: "es2023" },
});
