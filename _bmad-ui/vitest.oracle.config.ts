import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: [
      "tests/oracles/story-selection.oracle.test.ts",
      "tests/oracles/acp-permission-lifecycle.oracle.test.ts",
    ],
  },
})
