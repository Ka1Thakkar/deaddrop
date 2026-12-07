import tseslint from "typescript-eslint";

const ambientIo = "byob-sync core must not use ambient I/O; take it through a port.";

export default tseslint.config(
  { ignores: ["node_modules/**", "plans/**", "**/dist/**"] },
  ...tseslint.configs.recommended,
  {
    files: ["packages/core/src/**/*.ts"],
    rules: {
      "no-restricted-globals": ["error",
        { name: "Date", message: ambientIo },
        { name: "fetch", message: ambientIo },
        { name: "process", message: ambientIo },
        { name: "setTimeout", message: ambientIo },
        { name: "setInterval", message: ambientIo },
        { name: "crypto", message: ambientIo },
      ],
      "no-restricted-properties": ["error",
        { object: "Math", property: "random", message: ambientIo },
        { object: "performance", property: "now", message: ambientIo },
      ],
      "no-restricted-imports": ["error", { patterns: [{ group: ["node:*", "fs", "path", "crypto", "os"], message: ambientIo }] }],
    },
  },
  {
    files: ["packages/core/test/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [{ group: ["node:*", "fs", "path", "crypto", "os"], message: "Core tests also run under browser-like globals; put Node-only tests in packages/sim/test." }] }],
      "no-restricted-globals": ["error", { name: "process", message: "Core tests must not depend on Node." }, { name: "Buffer", message: "Core tests must not depend on Node." }],
    },
  },
);
