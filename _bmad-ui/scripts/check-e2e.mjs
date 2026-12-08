import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const PLAYWRIGHT_CLI = resolve(PROJECT_ROOT, "node_modules", "@playwright", "test", "cli.js")

function runPlaywright(grepArgs, env) {
  return new Promise((resolveExitCode) => {
    const runner = spawn(
      process.execPath,
      [PLAYWRIGHT_CLI, "test", ...grepArgs],
      {
        cwd: PROJECT_ROOT,
        env,
        stdio: "inherit",
      },
    )

    runner.once("error", (error) => {
      console.error(`Failed to start Playwright: ${error.message}`)
      resolveExitCode(1)
    })
    runner.once("close", (code) => resolveExitCode(code ?? 1))
  })
}

const localEnv = { ...process.env }
delete localEnv.PLAYWRIGHT_GLOBAL_APP
const localExitCode = await runPlaywright(["--grep-invert", "@global-app"], localEnv)

const globalEnv = { ...process.env, PLAYWRIGHT_GLOBAL_APP: "1" }
const globalExitCode = await runPlaywright(["--grep", "@global-app"], globalEnv)

process.exitCode = localExitCode === 0 && globalExitCode === 0 ? 0 : 1
