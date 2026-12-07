import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 600_000,
    projects: [
      {
        extends: true,
        test: { name: "node", include: ["packages/*/test/**/*.test.ts", "examples/**/*.test.ts"] },
      },
      {
        // Core must run outside Node: the same tests under browser-like
        // globals. The ESLint ban on `node:*`, `process` and `Buffer` in core
        // tests keeps them portable.
        extends: true,
        test: { name: "core-browser", include: ["packages/core/test/**/*.test.ts"], environment: "happy-dom" },
      },
    ],
  },
});
