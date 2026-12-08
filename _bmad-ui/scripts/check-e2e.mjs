import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const PLAYWRIGHT_CLI = resolve(PROJECT_ROOT, "node_modules", "@playwright", "test", "cli.js")

function runPlaywright(args, env) {
  return new Promise((resolveExitCode, reject) => {
    const runner = spawn(process.execPath, [PLAYWRIGHT_CLI, "test", ...args], {
      cwd: PROJECT_ROOT,
      env,
      stdio: "inherit",
    })

    runner.once("error", reject)
    runner.once("close", (code) => resolveExitCode(code ?? 1))
  })
}

const defaultEnv = { ...process.env }
delete defaultEnv.PLAYWRIGHT_GLOBAL_APP

const defaultExitCode = await runPlaywright(["--grep-invert", "@global-app"], defaultEnv)
const globalAppExitCode = await runPlaywright(["--grep", "@global-app"], {
  ...process.env,
  PLAYWRIGHT_GLOBAL_APP: "1",
})

process.exitCode = defaultExitCode === 0 && globalAppExitCode === 0 ? 0 : 1
