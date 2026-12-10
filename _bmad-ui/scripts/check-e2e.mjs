#!/usr/bin/env node
import { fileURLToPath } from "node:url"
import { GenericContainer } from "testcontainers"

const PLAYWRIGHT_IMAGE = "bmad-ui-playwright:v1.65.2-noble"
const PLAYWRIGHT_IMAGE_CONTEXT = fileURLToPath(
  new URL("./playwright-image/", import.meta.url),
)
const PNPM_VERSION = "12.26.0"
const CONTAINER_WORKSPACE = "/workspace"
const workspacePath = fileURLToPath(new URL("..", import.meta.url))

const forwardedArgs = process.argv.slice(2)
if (forwardedArgs[0] === "--") {
  forwardedArgs.shift()
}

const invocations =
  forwardedArgs.length === 0
    ? [
        {
          mode: "default",
          args: ["--grep-invert", "@global-app"],
          globalApp: false,
        },
        {
          mode: "global-app",
          args: ["--grep", "@global-app"],
          globalApp: true,
        },
      ]
    : [{ mode: "filtered", args: forwardedArgs, globalApp: false }]

const containerEnvironment = {}
if (process.env.PLAYWRIGHT_PORT !== undefined) {
  containerEnvironment.PLAYWRIGHT_PORT = process.env.PLAYWRIGHT_PORT
}

const execOptions = {
  workingDir: CONTAINER_WORKSPACE,
}

function printOutput(result) {
  if (result.stdout) {
    process.stdout.write(result.stdout)
  }
  if (result.stderr) {
    process.stderr.write(result.stderr)
  }
}

let container
let exitCode = 0

try {
  console.log(`Building Playwright image (${PLAYWRIGHT_IMAGE})...`)
  const playwrightContainerImage = await GenericContainer.fromDockerfile(
    PLAYWRIGHT_IMAGE_CONTEXT,
  ).build(PLAYWRIGHT_IMAGE)
  console.log(`Starting Playwright container (${PLAYWRIGHT_IMAGE})...`)
  container = await playwrightContainerImage
    .withCommand(["sleep", "infinity"])
    .withWorkingDir(CONTAINER_WORKSPACE)
    .withBindMounts([{ source: workspacePath, target: CONTAINER_WORKSPACE }])
    .withTmpFs({ [`${CONTAINER_WORKSPACE}/node_modules`]: "rw,exec" })
    .withSharedMemorySize(512 * 1024 * 1024)
    .withEnvironment(containerEnvironment)
    .start()

  const packageManager = await container.exec(
    ["npm", "install", "--global", `pnpm@${PNPM_VERSION}`],
    execOptions,
  )
  printOutput(packageManager)
  exitCode = packageManager.exitCode

  if (exitCode === 0) {
    const install = await container.exec(
      ["pnpm", "--dir", CONTAINER_WORKSPACE, "install", "--frozen-lockfile", "--prod=false"],
      execOptions,
    )
    printOutput(install)
    exitCode = install.exitCode
  }

  if (exitCode === 0) {
    for (const invocation of invocations) {
      console.log(`\nRunning ${invocation.mode} E2E tests...`)
      const result = await container.exec(
        ["pnpm", "--dir", CONTAINER_WORKSPACE, "exec", "playwright", "test", ...invocation.args],
        {
          ...execOptions,
          env: invocation.globalApp
            ? { PLAYWRIGHT_GLOBAL_APP: "1" }
            : {},
        },
      )
      printOutput(result)
      if (result.exitCode !== 0 && exitCode === 0) {
        exitCode = result.exitCode
      }
    }
  }
} catch (error) {
  console.error("Could not run E2E tests in the Playwright container:", error)
  if (exitCode === 0) {
    exitCode = 1
  }
} finally {
  if (container) {
    try {
      await container.stop({ remove: true })
    } catch (error) {
      console.error("Could not clean up the Playwright container:", error)
      if (exitCode === 0) {
        exitCode = 1
      }
    }
  }
}

process.exitCode = exitCode
