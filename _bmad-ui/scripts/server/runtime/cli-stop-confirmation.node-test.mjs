import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { resolveUserDirectories } from "../platform-paths.ts"

const roots = []
const launcherPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../bin/bmad-ui.mjs"
)

after(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function createServiceStub({ activeAcpSessions, closeOnStop }) {
  const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-stop-confirmation-"))
  roots.push(root)
  const env = {
    ...process.env,
    HOME: root,
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    APPDATA: root,
    LOCALAPPDATA: root,
    BMAD_UI_TEST_ROOT: root,
  }
  const { dataDir } = resolveUserDirectories({ homeDirectory: root, env })
  await mkdir(dataDir, { recursive: true })
  const server = createServer((request, response) => {
    if (request.url === "/__bmad/control/status" && request.method === "GET") {
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ pid: process.pid, version: 1, activeAcpSessions }))
      return
    }
    if (request.url === "/__bmad/control/shutdown" && request.method === "POST") {
      state.shutdownRequests += 1
      response.writeHead(202, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ stopping: true }))
      if (closeOnStop) setImmediate(() => server.close())
      return
    }
    response.writeHead(404)
    response.end()
  })
  const listening = once(server, "listening")
  server.listen(0, "127.0.0.1")
  await listening
  const port = server.address().port
  const controlSecret = "c".repeat(43)
  const instancePath = path.join(dataDir, "instance.json")
  await writeFile(
    instancePath,
    JSON.stringify({ version: 1, pid: process.pid, port, controlSecret })
  )
  const state = { shutdownRequests: 0 }
  return {
    env,
    origin: `http://127.0.0.1:${port}`,
    server,
    instancePath,
    controlSecret,
    state,
  }
}

async function runStop(env, answer) {
  const preloadPath = path.join(env.BMAD_UI_TEST_ROOT, "pretend-tty.mjs")
  await writeFile(preloadPath, "Object.defineProperty(process.stdin, 'isTTY', { value: true })\n")
  const child = spawn(process.execPath, ["--import", preloadPath, launcherPath, "stop"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk) => { stdout += chunk })
  child.stderr.on("data", (chunk) => { stderr += chunk })
  const closed = once(child, "close")
  child.stdin.end(answer)
  const [code, signal] = await closed
  return { code, signal, stdout, stderr }
}

async function closeServer(server) {
  if (!server.listening) return
  const closed = once(server, "close")
  server.close()
  await closed
}

describe("CLI stop confirmation", () => {
  it("keeps the service running when the user declines active-session shutdown", {
    timeout: 10_000,
  }, async () => {
    const service = await createServiceStub({ activeAcpSessions: 1, closeOnStop: false })
    try {
      const result = await runStop(service.env, "n\n")
      assert.equal(result.code, 0, result.stderr)
      assert.match(result.stderr, /1 active ACP session/)
      assert.match(result.stderr, /Stopping will cancel in-flight prompts, drain output, and end those sessions/)
      assert.match(result.stdout, /Keep running/)
      assert.equal(service.state.shutdownRequests, 0)
      const status = await fetch(`${service.origin}/__bmad/control/status`)
      assert.equal(status.status, 200)
      await readFile(service.instancePath, "utf8")
    } finally {
      await closeServer(service.server)
    }
  })

  it("requests shutdown only after affirmative confirmation", { timeout: 10_000 }, async () => {
    const service = await createServiceStub({ activeAcpSessions: 1, closeOnStop: true })
    try {
      const result = await runStop(service.env, "y\n")
      assert.equal(result.code, 0, result.stderr)
      assert.match(result.stderr, /1 active ACP session/)
      assert.match(result.stderr, /Stop BMAD UI anyway\? \[y\/N\]/)
      assert.match(result.stdout, /BMAD UI stopped/)
      assert.equal(service.state.shutdownRequests, 1)
      await assert.rejects(readFile(service.instancePath, "utf8"), { code: "ENOENT" })
    } finally {
      await closeServer(service.server)
    }
  })
})
