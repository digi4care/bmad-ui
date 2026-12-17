#!/usr/bin/env node
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { GenericContainer, Wait } from "testcontainers"

const PLAYWRIGHT_VERSION = "1.66.0"
const PLAYWRIGHT_IMAGE = `mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble`
const BROWSER_SERVER_PORT = 3000
const LOOPBACK_HOST = "127.0.0.1"
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const NODE_MODULES = resolve(PROJECT_ROOT, "node_modules")
const PLAYWRIGHT_CLI = resolve(NODE_MODULES, "@playwright/test", "cli.js")
const ACP_SPEC = "tests/acp-omp-provider.spec.ts"

class LoopbackBrowserContainer extends GenericContainer {
  withLoopbackPort(port) {
    this.withExposedPorts(port)

    const bindingKey = `${port}/tcp`
    const bindings = this.hostConfig.PortBindings?.[bindingKey]
    if (!bindings?.length) {
      throw new Error(`Testcontainers did not configure the expected ${bindingKey} binding`)
    }

    this.hostConfig.PortBindings[bindingKey] = bindings.map((binding) => ({
      ...binding,
      HostIp: LOOPBACK_HOST,
    }))
    return this
  }
}

async function reserveLoopbackPort() {
  const probe = createServer()
  await new Promise((resolveListen, rejectListen) => {
    probe.once("error", rejectListen)
    probe.listen(0, LOOPBACK_HOST, resolveListen)
  })
  const address = probe.address()
  const port = typeof address === "object" && address !== null ? address.port : null
  await new Promise((resolveClose, rejectClose) =>
    probe.close((error) => (error ? rejectClose(error) : resolveClose()))
  )
  if (!port) {
    throw new Error("Could not reserve an ephemeral loopback port for the isolated app server")
  }
  return port
}

function runPlaywright(endpoint, dataHome, appPort) {
  const env = {
    ...process.env,
    PW_TEST_CONNECT_WS_ENDPOINT: endpoint,
    PW_TEST_CONNECT_EXPOSE_NETWORK: LOOPBACK_HOST,
    PLAYWRIGHT_GLOBAL_APP: "1",
    PLAYWRIGHT_PORT: String(appPort),
    BMAD_UI_PORT: String(appPort),
    BMAD_UI_ACP_PROVIDER_DATA_HOME: dataHome,
    XDG_DATA_HOME: dataHome,
  }
  delete env.PLAYWRIGHT_EXECUTABLE_PATH

  return new Promise((resolveExitCode, reject) => {
    const runner = spawn(
      process.execPath,
      [PLAYWRIGHT_CLI, "test", "--config", "playwright.omp-provider.config.ts", ...process.argv.slice(2)],
      {
        cwd: PROJECT_ROOT,
        env,
        stdio: "inherit",
      },
    )

    runner.once("error", reject)
    runner.once("close", (code) => resolveExitCode(code ?? 1))
  })
}

async function main() {
  const startedAt = performance.now()
  let browserContainer
  let exitCode = 1
  let browserLogs = ""
  const dataHome = mkdtempSync(`${tmpdir()}/bmad-ui-acp-data-`)

  try {
    const appPort = await reserveLoopbackPort()
    const runnerPackage = JSON.parse(
      await readFile(resolve(NODE_MODULES, "@playwright/test/package.json"), "utf8"),
    )
    if (runnerPackage.version !== PLAYWRIGHT_VERSION) {
      throw new Error(
        `Expected @playwright/test ${PLAYWRIGHT_VERSION}, found ${runnerPackage.version}`,
      )
    }

    console.log(`Starting matching Playwright browser image: ${PLAYWRIGHT_IMAGE}`)
    browserContainer = await new LoopbackBrowserContainer(PLAYWRIGHT_IMAGE)
      .withWorkingDir("/workspace")
      .withBindMounts([
        {
          source: NODE_MODULES,
          target: "/workspace/node_modules",
          mode: "ro",
        },
      ])
      .withCommand([
        "node",
        "/workspace/node_modules/@playwright/test/cli.js",
        "run-server",
        "--port",
        String(BROWSER_SERVER_PORT),
        "--host",
        "0.0.0.0",
      ])
      .withLoopbackPort(BROWSER_SERVER_PORT)
      .withLogConsumer((stream) => {
        stream.on("data", (chunk) => {
          browserLogs += chunk.toString()
        })
      })
      .withWaitStrategy(Wait.forListeningPorts())
      .withStartupTimeout(120_000)
      .start()

    const mappedPort = browserContainer.getMappedPort(BROWSER_SERVER_PORT)
    const endpoint = `ws://${LOOPBACK_HOST}:${mappedPort}/`
    console.log(`Running ${ACP_SPEC} with host runner @playwright/test ${runnerPackage.version}`)
    console.log(`Remote browser server endpoint: ${endpoint}`)
    console.log(`Isolated app data home: ${dataHome}`)
    console.log(`Isolated app server port: ${appPort}`)
    exitCode = await runPlaywright(endpoint, dataHome, appPort)
  } catch (error) {
    console.error("ACP OMP provider Playwright Testcontainers run failed:")
    console.error(error instanceof Error ? error.stack ?? error.message : error)
    if (browserLogs) {
      console.error("Playwright browser container output:")
      console.error(browserLogs.trimEnd())
    }
    exitCode = 1
  } finally {
    if (browserContainer) {
      try {
        await browserContainer.stop()
      } catch (error) {
        console.error("Failed to stop the disposable Playwright container:")
        console.error(error instanceof Error ? error.stack ?? error.message : error)
        exitCode = 1
      }
    }
    try {
      rmSync(dataHome, { recursive: true, force: true })
    } catch (error) {
      console.error("Failed to remove isolated app data home:")
      console.error(error instanceof Error ? error.stack ?? error.message : error)
      if (exitCode === 0) exitCode = 1
    }
    console.log(`Testcontainers harness duration: ${((performance.now() - startedAt) / 1000).toFixed(1)}s`)
  }

  process.exitCode = exitCode
}

await main()
