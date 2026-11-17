import { defineConfig } from "vite";
import { resolve } from "node:path";

export default defineConfig({
  root: resolve(import.meta.dirname, "."),
  build: {
    outDir: process.env.PA_BUILD_DIR || resolve(import.meta.dirname, "../../dist"),
    emptyOutDir: true,
  },
});
