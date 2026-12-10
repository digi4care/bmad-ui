import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { GenericContainer, Wait } from "testcontainers"

const PLAYWRIGHT_VERSION = "1.65.2"
const PLAYWRIGHT_IMAGE = `mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble`
const BROWSER_SERVER_PORT = 3000
const LOOPBACK_HOST = "127.0.0.1"
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const NODE_MODULES = resolve(PROJECT_ROOT, "node_modules")
const PLAYWRIGHT_CLI = resolve(NODE_MODULES, "@playwright/test", "cli.js")
const ACP_SPEC = "tests/acp-sessions.spec.ts"

class LoopbackBrowserContainer extends GenericContainer {
  withLoopbackPort(port) {
    this.withExposedPorts(port)

    // Testcontainers 12.2.2 exposes a host port but not its bind address.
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

function runPlaywright(endpoint) {
  const env = {
    ...process.env,
    PW_TEST_CONNECT_WS_ENDPOINT: endpoint,
    PW_TEST_CONNECT_EXPOSE_NETWORK: LOOPBACK_HOST,
    PLAYWRIGHT_GLOBAL_APP: process.env.PLAYWRIGHT_GLOBAL_APP ?? "1",
    PLAYWRIGHT_PORT: "5187",
  }
  delete env.PLAYWRIGHT_EXECUTABLE_PATH

  return new Promise((resolveExitCode, reject) => {
    const runner = spawn(
      process.execPath,
      [PLAYWRIGHT_CLI, "test", ACP_SPEC, ...process.argv.slice(2)],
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

  try {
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
    exitCode = await runPlaywright(endpoint)
  } catch (error) {
    console.error("ACP Playwright Testcontainers run failed:")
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
    console.log(`Testcontainers harness duration: ${((performance.now() - startedAt) / 1000).toFixed(1)}s`)
  }

  process.exitCode = exitCode
}

await main()
