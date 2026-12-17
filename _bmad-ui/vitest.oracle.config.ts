import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    include: [
      "tests/oracles/story-selection.oracle.test.ts",
      "tests/oracles/acp-permission-lifecycle.oracle.test.ts",
    ],
  },
});
