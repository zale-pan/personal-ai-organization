import { defineConfig } from "vite";
import { resolve } from "node:path";

export default defineConfig({
  root: resolve(import.meta.dirname, "."),
  build: {
    outDir: process.env.PA_BUILD_DIR || resolve(import.meta.dirname, "../../dist"),
    emptyOutDir: true,
    // Keep React and its scheduler together. Application code follows the
    // import graph, so the review UI and its CSS stay off the startup path.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "react-runtime", test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            { name: "markdown-runtime", test: /[\\/]node_modules[\\/]marked[\\/]/ },
          ],
        },
      },
    },
  },
});
