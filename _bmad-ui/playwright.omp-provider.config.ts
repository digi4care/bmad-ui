import { defineConfig, devices } from "@playwright/test"
import os from "node:os"
import path from "node:path"

if (process.platform !== "linux") {
  throw new Error(
    "playwright.omp-provider.config.ts supports Linux only; the configured OMP provider flow " +
      "is not supported on " + process.platform
  )
}

function requireRawAbsolutePath(
  value: string | undefined,
  variableName: string,
  hint: string
): string {
  if (!value || value.trim() === "") {
    throw new Error(`playwright.omp-provider.config.ts requires ${variableName}; ${hint}`)
  }
  if (!path.isAbsolute(value)) {
    throw new Error(
      `playwright.omp-provider.config.ts requires ${variableName} to be an absolute path; ` +
        "relative values are not allowed"
    )
  }
  return value
}

const resolvedRunnerDataHome = path.resolve(
  requireRawAbsolutePath(
    process.env.BMAD_UI_ACP_PROVIDER_DATA_HOME,
    "BMAD_UI_ACP_PROVIDER_DATA_HOME",
    "the dedicated runner marker is required; run via `pnpm run test:e2e:acp-omp`"
  )
)
const resolvedXdgDataHome = path.resolve(
  requireRawAbsolutePath(
    process.env.XDG_DATA_HOME,
    "XDG_DATA_HOME",
    "runner-provided XDG_DATA_HOME is required; run via `pnpm run test:e2e:acp-omp` " +
      "and never fall back to ~/.local/share/bmad-ui"
  )
)
if (resolvedRunnerDataHome !== resolvedXdgDataHome) {
  throw new Error(
    "playwright.omp-provider.config.ts requires BMAD_UI_ACP_PROVIDER_DATA_HOME to equal " +
      "XDG_DATA_HOME; direct invocation is not allowed"
  )
}

const tmpRoot = path.resolve(os.tmpdir())
const relativeToTmp = path.relative(tmpRoot, resolvedXdgDataHome)
if (
  relativeToTmp === "" ||
  relativeToTmp.startsWith("..") ||
  path.isAbsolute(relativeToTmp)
) {
  throw new Error(
    "playwright.omp-provider.config.ts requires the app data home to be a child of " +
      os.tmpdir() + "; direct invocation is not allowed"
  )
}

const dataHomeBaseName = path.basename(resolvedXdgDataHome)
if (!dataHomeBaseName.startsWith("bmad-ui-acp-data-")) {
  throw new Error(
    "playwright.omp-provider.config.ts requires the runner-created bmad-ui-acp-data-* " +
      "prefix; direct invocation is not allowed"
  )
}

const TEST_TIMEOUT_MS = 300_000
const WEB_SERVER_TIMEOUT_MS = 120_000
const WEB_SERVER_PORT = Number(process.env.PLAYWRIGHT_PORT ?? 5187)
if (
  !Number.isInteger(WEB_SERVER_PORT) ||
  WEB_SERVER_PORT < 1 ||
  WEB_SERVER_PORT > 65_535
) {
  throw new Error(
    "playwright.omp-provider.config.ts requires PLAYWRIGHT_PORT to be a valid TCP port (1-65535)"
  )
}

const INSTANCE_BOOTSTRAP_SCRIPT = [
  "const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto')",
  "const dataHome=process.env.XDG_DATA_HOME,marker=process.env.BMAD_UI_ACP_PROVIDER_DATA_HOME",
  "if(!dataHome||!path.isAbsolute(dataHome)||dataHome!==marker)throw new Error('Isolated XDG_DATA_HOME mismatch')",
  "const port=Number(process.env.BMAD_UI_PORT)",
  "if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Invalid BMAD_UI_PORT')",
  "const dataDir=path.join(dataHome,'bmad-ui')",
  "fs.mkdirSync(dataDir,{recursive:true,mode:0o700})",
  "fs.writeFileSync(path.join(dataDir,'instance.json'),JSON.stringify({version:1,pid:process.pid,port,controlSecret:crypto.randomBytes(32).toString('base64url')}),{mode:0o600})",
  "import('./scripts/server/service.ts')",
].join(";")

export default defineConfig({
  testDir: "./tests",
  testMatch: "acp-omp-provider.spec.ts",
  timeout: TEST_TIMEOUT_MS,
  outputDir: "test-results",
  use: {
    baseURL: `http://127.0.0.1:${WEB_SERVER_PORT}`,
  },
  webServer: {
    command: `pnpm exec vp build --mode global && node -e "${INSTANCE_BOOTSTRAP_SCRIPT}"`,
    port: WEB_SERVER_PORT,
    reuseExistingServer: false,
    gracefulShutdown: {
      signal: "SIGTERM",
      timeout: 5_000,
    },
    timeout: WEB_SERVER_TIMEOUT_MS,
    env: {
      BMAD_UI_PORT: String(WEB_SERVER_PORT),
      BMAD_UI_ACP_PROVIDER_DATA_HOME: resolvedRunnerDataHome,
      XDG_DATA_HOME: resolvedXdgDataHome,
    },
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
})
