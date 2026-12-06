import { defineConfig, devices } from "@playwright/test"

const TEST_TIMEOUT_MS = 30_000
const WEB_SERVER_TIMEOUT_MS = 120_000
const WEB_SERVER_PORT = Number(process.env.PLAYWRIGHT_PORT ?? 5187)
const PLAYWRIGHT_EXECUTABLE_PATH = process.env.PLAYWRIGHT_EXECUTABLE_PATH

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.spec.ts",
  timeout: TEST_TIMEOUT_MS,
  outputDir: "test-results",
  use: {
    baseURL: `http://127.0.0.1:${WEB_SERVER_PORT}`,
    ...(PLAYWRIGHT_EXECUTABLE_PATH
      ? { launchOptions: { executablePath: PLAYWRIGHT_EXECUTABLE_PATH } }
      : {}),
  },
  webServer: {
    command: `pnpm exec vite --host 127.0.0.1 --port ${WEB_SERVER_PORT} --strictPort`,
    port: WEB_SERVER_PORT,
    reuseExistingServer: false,
    timeout: WEB_SERVER_TIMEOUT_MS,
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
})
