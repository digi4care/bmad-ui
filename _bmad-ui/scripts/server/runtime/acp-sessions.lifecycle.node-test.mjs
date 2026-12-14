import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { access, mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { resolveUserDirectories } from "../platform-paths.ts"
import { fakeAcpCancelAgentScript } from "./acp-test-agent.ts"

const temporaryRoots = []
const launcherPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../bin/bmad-ui.mjs"
)
const distDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../dist")
const distIndexPath = path.join(distDirectory, "index.html")
let createdDistDirectory = false
let createdDistIndex = false

async function ensureBuiltUiFixture() {
  try {
    await access(distIndexPath)
    return
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  try {
    await mkdir(distDirectory)
    createdDistDirectory = true
  } catch (error) {
    if (error.code !== "EEXIST") throw error
  }
  try {
    await writeFile(distIndexPath, "<!doctype html><html><body></body></html>\n", { flag: "wx" })
    createdDistIndex = true
  } catch (error) {
    if (error.code !== "EEXIST") throw error
  }
}

async function newRoot() {
  const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-lifecycle-"))
  temporaryRoots.push(root)
  return root
}

after(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  if (createdDistIndex) await rm(distIndexPath, { force: true })
  if (createdDistDirectory) {
    try {
      await rmdir(distDirectory)
    } catch (error) {
      if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") throw error
    }
  }
})

async function reservePort() {
  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve))
  const port = probe.address().port
  await new Promise((resolve, reject) => probe.close((error) => (error ? reject(error) : resolve())))
  return port
}

async function waitForInstanceRecord(filePath) {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    try {
      const record = JSON.parse(await readFile(filePath, "utf8"))
      if (Number.isInteger(record.pid)) return record
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error("Launcher did not write a running instance record")
}

async function startService(env, dataDir, port) {
  const instancePath = path.join(dataDir, "instance.json")
  const launcher = spawn(process.execPath, [launcherPath, "start", "--port", String(port)], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  launcher.stdout.setEncoding("utf8")
  launcher.stderr.setEncoding("utf8")
  launcher.stdout.on("data", (chunk) => { stdout += chunk })
  launcher.stderr.on("data", (chunk) => { stderr += chunk })
  const close = once(launcher, "close")
  const record = await waitForInstanceRecord(instancePath)
  const [code] = await close
  assert.equal(code, 0, `launcher failed: ${stdout}\n${stderr}`)
  const origin = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const response = await fetch(`${origin}/__bmad/control/status`, {
      headers: { "X-Bmad-UI-Control": record.controlSecret },
    }).catch(() => null)
    if (response?.ok) return { record, origin, instancePath }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`Service did not become ready: ${stdout}\n${stderr}`)
}

async function browserSession(origin) {
  const response = await fetch(`${origin}/api/browser-session`, { headers: { Origin: origin } })
  assert.equal(response.status, 200)
  const payload = await response.json()
  const setCookie = response.headers.get("set-cookie")
  assert.ok(setCookie, "browser-session bootstrap must return a cookie")
  return { cookie: setCookie.split(";", 1)[0], csrfToken: payload.csrfToken }
}

function postJson(origin, session, pathname, payload) {
  return fetch(`${origin}${pathname}`, {
    method: "POST",
    headers: {
      Origin: origin,
      Cookie: session.cookie,
      "Content-Type": "application/json",
      "X-CSRF-Token": session.csrfToken,
    },
    body: JSON.stringify(payload),
  })
}

async function runStop(env, answer) {
  const root = env.BMAD_UI_TEST_ROOT
  const preloadPath = path.join(root, "pretend-tty.mjs")
  await writeFile(
    preloadPath,
    "Object.defineProperty(process.stdin, 'isTTY', { value: true })\n"
  )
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
  const close = once(child, "close")
  child.stdin.end(answer)
  const [code, signal] = await close
  return { code, signal, stdout, stderr }
}

function parseSseEvents(buffer) {
  return buffer
    .replaceAll("\r\n", "\n")
    .split("\n\n")
    .flatMap((frame) => {
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trimStart())
        .join("\n")
      return data ? [JSON.parse(data)] : []
    })
}

async function collectSse(reader) {
  const decoder = new TextDecoder()
  let buffer = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) return parseSseEvents(buffer)
    buffer += decoder.decode(value, { stream: true })
  }
}

function isProcessTreeAlive(pid) {
  try {
    process.kill(process.platform === "win32" ? pid : -pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    throw error
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    throw error
  }
}

async function waitForProcessTreeExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  // Poll the OS process-group state: the test must detect detached descendants, not only Node's child handle.
  while (Date.now() < deadline && isProcessTreeAlive(pid)) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return !isProcessTreeAlive(pid)
}

async function waitForPidExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  // Read the descendant PID directly so group cleanup cannot hide an orphan.
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return !isPidAlive(pid)
}

async function waitForCapture(filePath, predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  // The fake ACP process signals readiness by atomically rewriting its capture file.
  while (Date.now() < deadline) {
    try {
      const capture = JSON.parse(await readFile(filePath, "utf8"))
      if (predicate(capture)) return capture
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error("Fake ACP child did not reach the expected prompt state")
}

async function waitForServiceGone(origin, controlSecret, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const response = await fetch(`${origin}/__bmad/control/status`, {
      headers: { "X-Bmad-UI-Control": controlSecret },
      signal: AbortSignal.timeout(250),
    }).catch(() => null)
    if (!response) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return false
}

async function emergencyStop(origin, record) {
  if (!record) return
  await fetch(`${origin}/__bmad/control/shutdown`, {
    method: "POST",
    headers: { "X-Bmad-UI-Control": record.controlSecret },
  }).catch(() => undefined)
  await waitForServiceGone(origin, record.controlSecret)
}

describe("ACP service lifecycle", () => {
  it("confirms stop, preserves a cancelled prompt's drained output, and leaves no process tree or resurrected session", {
    timeout: 35_000,
  }, async () => {
    await ensureBuiltUiFixture()
    const root = await newRoot()
    const env = {
      ...process.env,
      HOME: root,
      XDG_DATA_HOME: path.join(root, "data"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      APPDATA: root,
      LOCALAPPDATA: root,
      BMAD_UI_TEST_ROOT: root,
    }
    const { dataDir, configDir } = resolveUserDirectories({ homeDirectory: root, env })
    await mkdir(dataDir, { recursive: true })
    await mkdir(configDir, { recursive: true })
    const projectRoot = path.join(root, "project")
    await mkdir(projectRoot)
    const capturePath = path.join(root, "fake-agent.json")
    const port = await reservePort()
    let service = null
    let fakePid = null
    let orphanPid = null
    let eventReader = null
    let expectedServiceStop = false

    try {
      service = await startService(env, dataDir, port)
      const browser = await browserSession(service.origin)
      const openProject = await postJson(service.origin, browser, "/api/projects/open", {
        path: projectRoot,
      })
      assert.equal(openProject.status, 200)

      const createHarness = await postJson(service.origin, browser, "/api/harnesses", {
        label: "Lifecycle ACP",
        command: process.execPath,
        args: ["--input-type=module", "-e", fakeAcpCancelAgentScript(capturePath)],
        cwd: null,
        enabled: true,
        env: {},
      })
      assert.equal(createHarness.status, 201)
      const { harness } = await createHarness.json()
      assert.equal(harness.enabled, true)

      const start = await postJson(service.origin, browser, "/api/acp/sessions", {
        harnessId: harness.id,
      })
      const startPayload = await start.text()
      assert.equal(start.status, 201, startPayload)
      const { sessionId } = JSON.parse(startPayload)
      const eventsResponse = await fetch(
        `${service.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`
      )
      assert.equal(eventsResponse.status, 200)
      eventReader = eventsResponse.body.getReader()

      const prompt = await postJson(
        service.origin,
        browser,
        `/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        { message: "Hold while the service stops" }
      )
      assert.equal(prompt.status, 202)
      const capture = await waitForCapture(capturePath, (value) => value.prompt)
      fakePid = capture.pid
      orphanPid = capture.orphanPid
      assert.equal(capture.cwd, projectRoot)
      const status = await fetch(`${service.origin}/__bmad/control/status`, {
        headers: { "X-Bmad-UI-Control": service.record.controlSecret },
      })
      assert.equal(status.status, 200)
      assert.equal((await status.json()).activeAcpSessions, 1)

      const cancelStop = await runStop(env, "n\n")
      assert.equal(cancelStop.code, 0, cancelStop.stderr)
      assert.match(cancelStop.stderr, /1 active ACP session/)
      assert.match(cancelStop.stderr, /Stopping will cancel in-flight prompts, drain output, and end those sessions/)
      assert.match(cancelStop.stderr, /Stop BMAD UI anyway\? \[y\/N\]/)
      assert.match(cancelStop.stdout, /Keep running/)
      assert.equal(isProcessTreeAlive(fakePid), true)
      assert.equal(isPidAlive(orphanPid), true, "fake child descendant must remain alive before confirmation")
      const stillRunning = await fetch(`${service.origin}/__bmad/control/status`, {
        headers: { "X-Bmad-UI-Control": service.record.controlSecret },
      })
      assert.equal(stillRunning.status, 200, "cancelling confirmation must not stop the service")
      assert.equal((await stillRunning.json()).activeAcpSessions, 1)

      const stopStartedAt = Date.now()
      const confirmedStop = await runStop(env, "y\n")
      const stopDurationMs = Date.now() - stopStartedAt
      assert.equal(confirmedStop.code, 0, confirmedStop.stderr)
      assert.match(confirmedStop.stderr, /1 active ACP session/)
      assert.match(confirmedStop.stdout, /BMAD UI stopped/)
      assert.ok(stopDurationMs < 8_000, `graceful stop exceeded its bound: ${stopDurationMs}ms`)
      expectedServiceStop = true
      assert.equal(await waitForServiceGone(service.origin, service.record.controlSecret), true)
      assert.equal(await waitForProcessTreeExit(fakePid, 5_000), true, "ACP process group must be gone")
      assert.equal(await waitForPidExit(orphanPid, 5_000), true, "detached ACP descendant must be gone")

      const drainedEvents = await collectSse(eventReader)
      eventReader = null
      const eventTypes = drainedEvents.map((event) => event.type)
      assert.ok(eventTypes.includes("session_status"), "session must publish its stopping status")
      assert.ok(eventTypes.includes("agent_message_chunk"), "final assistant output must be drained")
      assert.ok(eventTypes.includes("prompt_cancelled"), "shutdown must cancel the active prompt")
      const finalOutputIndex = drainedEvents.findIndex(
        (event) => event.type === "agent_message_chunk" && event.content?.text === "Drained output"
      )
      const cancelledIndex = eventTypes.indexOf("prompt_cancelled")
      assert.ok(finalOutputIndex >= 0 && finalOutputIndex < cancelledIndex)
      assert.ok(!JSON.stringify(drainedEvents).includes("FAKE_STDERR_DIAGNOSTIC"))
      assert.ok(!isProcessTreeAlive(fakePid), "shutdown must not leave the detached child or an orphan")

      await assert.rejects(readFile(service.instancePath, "utf8"), { code: "ENOENT" })
      service = null
      expectedServiceStop = false

      const restarted = await startService(env, dataDir, port)
      service = restarted
      const sessionList = await fetch(`${service.origin}/api/acp/sessions`)
      assert.equal(sessionList.status, 200)
      assert.deepEqual((await sessionList.json()).sessions, [], "closed in-memory sessions must not resurrect")
      const stopAfterRestart = await runStop(env, "")
      assert.equal(stopAfterRestart.code, 0, stopAfterRestart.stderr)
      assert.match(stopAfterRestart.stdout, /BMAD UI stopped/)
      expectedServiceStop = true
      assert.equal(await waitForServiceGone(service.origin, service.record.controlSecret), true)
      service = null
    } finally {
      await eventReader?.cancel().catch(() => undefined)
      if (service && !expectedServiceStop) await emergencyStop(service.origin, service.record)
      if (fakePid && isProcessTreeAlive(fakePid)) {
        try {
          process.kill(process.platform === "win32" ? fakePid : -fakePid, "SIGKILL")
        } catch (error) {
          if (error.code !== "ESRCH") throw error
        }
      }
      if (orphanPid && isPidAlive(orphanPid)) {
        try {
          process.kill(orphanPid, "SIGKILL")
        } catch (error) {
          if (error.code !== "ESRCH") throw error
        }
      }
    }
  })
})
