import { defineConfig, devices } from "@playwright/test"

const TEST_TIMEOUT_MS = 30_000
const WEB_SERVER_TIMEOUT_MS = 120_000
const WEB_SERVER_PORT = Number(process.env.PLAYWRIGHT_PORT ?? 5187)
const GLOBAL_APP_MODE_ARGUMENT =
  process.env.PLAYWRIGHT_GLOBAL_APP === "1" ? " --mode global" : ""

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.spec.ts",
  testIgnore: ["**/acp-omp-provider.spec.ts"],
  timeout: TEST_TIMEOUT_MS,
  outputDir: "test-results",
  use: {
    baseURL: `http://127.0.0.1:${WEB_SERVER_PORT}`,
  },
  webServer: {
    command: `pnpm exec vp dev --host 127.0.0.1 --port ${WEB_SERVER_PORT} --strictPort${GLOBAL_APP_MODE_ARGUMENT}`,
    port: WEB_SERVER_PORT,
    reuseExistingServer: false,
    gracefulShutdown: {
      signal: "SIGTERM",
      timeout: 5_000,
    },
    timeout: WEB_SERVER_TIMEOUT_MS,
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
})
