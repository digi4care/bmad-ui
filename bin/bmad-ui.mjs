#!/usr/bin/env node
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { acquireStartLock } from "./start-lock.mjs"
import { persistChildPid } from "./persist-child-pid.mjs"

const nodeMajor = Number(process.versions.node.split(".")[0])
if (nodeMajor < 24 || nodeMajor === 25) {
  console.error("BMAD UI requires Node.js 24 or 26+; Node.js 25 is unsupported")
  process.exit(1)
}
const { resolveUserDirectories } = await import("../_bmad-ui/scripts/server/platform-paths.ts")

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const servicePath = path.join(__dirname, "..", "_bmad-ui", "scripts", "server", "service.ts")
const userDirectories = resolveUserDirectories()
const instancePath = path.join(userDirectories.dataDir, "instance.json")
const logPath = path.join(userDirectories.dataDir, "logs", "service.log")
const DEFAULT_PORT = 5173
const START_TIMEOUT_MS = 15_000
const STOP_TIMEOUT_MS = 10_000
const CHILD_STOP_TIMEOUT_MS = 5_000
const CHILD_FORCE_STOP_TIMEOUT_MS = 2_000
const POLL_INTERVAL_MS = 150
const RENAME_MAX_ATTEMPTS = 5
const RENAME_RETRY_DELAY_MS = 50
const CONTROL_HEADER = "X-Bmad-UI-Control"

const [, , command, ...args] = process.argv

if (!new Set(["start", "status", "stop"]).has(command)) {
  console.error("Usage: node bin/bmad-ui.mjs <start|status|stop> [--port <port>] [--force]")
  process.exit(2)
}

const port = readPort(args)

if (command === "start") {
  const startLock = await acquireStartLock(userDirectories.dataDir)
  if (!startLock) {
    console.log("BMAD UI is already starting")
  } else {
    try {
      await startService()
    } finally {
      await startLock.release()
    }
  }
}
if (command === "status") await showStatus()
if (command === "stop") await stopService()

async function startService() {
  await mkdir(userDirectories.dataDir, { recursive: true, mode: 0o700 })
  const existing = await readInstanceRecord()
  if (existing && (await isRunning(existing))) {
    console.log(`BMAD UI is already running at ${serviceOrigin(existing.port)}`)
    return
  }

  const record = {
    version: 1,
    pid: null,
    port,
    controlSecret: randomBytes(32).toString("base64url"),
  }
  await writeInstanceRecord(record)
  await mkdir(path.dirname(logPath), { recursive: true, mode: 0o700 })
  const log = await open(logPath, "a", 0o600)
  let child
  let childFailure
  try {
    child = spawn(process.execPath, [servicePath], {
      detached: true,
      env: {
        ...process.env,
        BMAD_UI_INSTANCE_FILE: instancePath,
        BMAD_UI_PORT: String(port),
      },
      stdio: ["ignore", log.fd, log.fd],
      windowsHide: true,
    })
    childFailure = new Promise((resolve) => {
      child.once("error", (error) => resolve({ type: "error", error }))
      child.once("exit", (code, signal) => resolve({ type: "exit", code, signal }))
    })
  } finally {
    await log.close()
  }
  if (!child.pid) {
    const failure = await childFailure
    await removeIfCurrent(record)
    throw new Error(formatStartupFailure(failure))
  }
  await persistChildPid(record, child, {
    writeRecord: writeInstanceRecord,
    stopTree: stopStartupServiceTree,
    readRecord: readInstanceRecord,
    removeRecord: () => rm(instancePath, { force: true }),
  })
  child.unref()

  const startupAbort = new AbortController()
  const startup = await Promise.race([
    waitForStatus(record, START_TIMEOUT_MS, startupAbort.signal).then((ready) => ({
      type: "ready",
      ready,
    })),
    childFailure,
  ])
  startupAbort.abort()
  if (startup.type === "error" || startup.type === "exit") {
    await removeIfCurrent(record)
    throw new Error(formatStartupFailure(startup))
  }
  if (!startup.ready) {
    try {
      await stopStartupServiceTree(child)
    } finally {
      await removeIfCurrent(record)
    }
    throw new Error(
      `BMAD UI did not become ready within ${START_TIMEOUT_MS} ms. Check the service log: ${logPath}`
    )
  }
  console.log(`BMAD UI started at ${serviceOrigin(port)}`)
}

function formatStartupFailure(failure) {
  if (failure.type === "error") {
    return `Could not start the BMAD UI service process: ${String(failure.error)}. Check the service log: ${logPath}`
  }
  const status = failure.signal ? `signal ${failure.signal}` : `exit code ${failure.code}`
  return `BMAD UI service exited before becoming ready (${status}). Check the service log: ${logPath}`
}

async function stopStartupServiceTree(child) {
  if (!child.pid) return
  if (process.platform === "win32") {
    await delay(CHILD_STOP_TIMEOUT_MS)
    await runTaskkillTree(child.pid, CHILD_FORCE_STOP_TIMEOUT_MS)
    return
  }

  try {
    process.kill(-child.pid, "SIGTERM")
  } catch (error) {
    if (error.code === "ESRCH") return
    throw error
  }
  if (await waitForProcessGroup(child.pid, CHILD_STOP_TIMEOUT_MS)) return

  try {
    process.kill(-child.pid, "SIGKILL")
  } catch (error) {
    if (error.code === "ESRCH") return
    throw error
  }
  await waitForProcessGroup(child.pid, CHILD_FORCE_STOP_TIMEOUT_MS)
}

async function waitForProcessGroup(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(-pid, 0)
    } catch (error) {
      if (error.code === "ESRCH") return true
      throw error
    }
    await delay(Math.min(POLL_INTERVAL_MS, deadline - Date.now()))
  }
  return false
}

async function runTaskkillTree(pid, timeoutMs) {
  const taskkill = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true,
  })
  const { promise, resolve } = Promise.withResolvers()
  const timeout = setTimeout(resolve, timeoutMs)
  taskkill.once("close", () => {
    clearTimeout(timeout)
    resolve()
  })
  taskkill.once("error", () => {
    clearTimeout(timeout)
    resolve()
  })
  await promise
}

async function showStatus() {
  const record = await readInstanceRecord()
  if (!record || !(await isRunning(record))) {
    console.log("BMAD UI is not running")
    return
  }
  console.log(`BMAD UI is running at ${serviceOrigin(record.port)} (PID ${record.pid})`)
}

async function stopService() {
  const record = await readInstanceRecord()
  if (!record || !(await isRunning(record))) {
    console.log("BMAD UI is not running")
    return
  }

  const activeAcpSessions = await readActiveAcpSessions(record)
  if (activeAcpSessions > 0 && !args.includes("--force")) {
    console.error(
      `BMAD UI has ${activeAcpSessions} active ACP session${activeAcpSessions === 1 ? "" : "s"}.` +
        " Stopping will cancel in-flight prompts, drain output, and end those sessions."
    )
    if (!process.stdin.isTTY) {
      console.error("Re-run with --force to stop without confirmation.")
      process.exitCode = 1
      return
    }
    const confirmed = await confirmStop()
    if (!confirmed) {
      console.log("Keep running")
      return
    }
  }

  try {
    const response = await fetch(`${serviceOrigin(record.port)}/__bmad/control/shutdown`, {
      method: "POST",
      headers: { [CONTROL_HEADER]: record.controlSecret, "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(2_000),
    })
    if (!response.ok) throw new Error(`Service rejected shutdown with HTTP ${response.status}`)
  } catch (error) {
    throw new Error(`Could not request graceful shutdown: ${String(error)}`)
  }

  const stopped = await waitUntilStopped(record, STOP_TIMEOUT_MS)
  if (!stopped) {
    console.error(`BMAD UI did not stop within ${STOP_TIMEOUT_MS}ms; it was not force-killed`)
    process.exitCode = 1
    return
  }
  await removeIfCurrent(record)
  console.log("BMAD UI stopped")
}

async function readActiveAcpSessions(record) {
  try {
    const response = await fetch(`${serviceOrigin(record.port)}/__bmad/control/status`, {
      headers: { [CONTROL_HEADER]: record.controlSecret },
      signal: AbortSignal.timeout(1_000),
    })
    if (!response.ok) return 0
    const payload = await response.json()
    return Number.isInteger(payload.activeAcpSessions) ? payload.activeAcpSessions : 0
  } catch {
    return 0
  }
}

async function confirmStop() {
  const readline = await import("node:readline/promises")
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = (await rl.question("Stop BMAD UI anyway? [y/N] ")).trim().toLowerCase()
    return answer === "y" || answer === "yes"
  } finally {
    rl.close()
  }
}

async function isRunning(record, signal) {
  try {
    const response = await fetch(`${serviceOrigin(record.port)}/__bmad/control/status`, {
      headers: { [CONTROL_HEADER]: record.controlSecret },
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(1_000)])
        : AbortSignal.timeout(1_000),
    })
    if (!response.ok) return false
    const result = await response.json()
    return result?.version === 1 && result?.pid === record.pid
  } catch {
    return false
  }
}

async function waitForStatus(record, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && !signal.aborted) {
    if (await isRunning(record, signal)) return true
    await delay(POLL_INTERVAL_MS)
  }
  return false
}

async function waitUntilStopped(record, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await isRunning(record))) return true
    await delay(POLL_INTERVAL_MS)
  }
  return false
}

async function readInstanceRecord() {
  try {
    const parsed = JSON.parse(await readFile(instancePath, "utf8"))
    if (
      parsed?.version !== 1 ||
      !Number.isInteger(parsed.port) ||
      parsed.port < 1 ||
      parsed.port > 65_535 ||
      !(parsed.pid === null || Number.isInteger(parsed.pid)) ||
      typeof parsed.controlSecret !== "string" ||
      parsed.controlSecret.length < 32
    ) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

async function writeInstanceRecord(record) {
  await mkdir(path.dirname(instancePath), { recursive: true })
  const temporaryPath = `${instancePath}.${process.pid}.tmp`
  try {
    await writeFile(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    })
    await renameWithRetry(temporaryPath, instancePath)
  } catch (error) {
    await rm(temporaryPath, { force: true })
    throw error
  }
}

async function renameWithRetry(fromPath, toPath) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(fromPath, toPath)
      return
    } catch (error) {
      if (
        (error?.code !== "EPERM" && error?.code !== "EBUSY") ||
        attempt >= RENAME_MAX_ATTEMPTS
      ) {
        throw error
      }
      await delay(RENAME_RETRY_DELAY_MS)
    }
  }
}

async function removeIfCurrent(record) {
  const current = await readInstanceRecord()
  if (current?.pid === record.pid && current?.controlSecret === record.controlSecret) {
    await rm(instancePath, { force: true })
  }
}

function readPort(values) {
  const index = values.indexOf("--port")
  const value = index < 0 ? String(DEFAULT_PORT) : values[index + 1]
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("--port must be a valid TCP port")
  }
  return port
}

function serviceOrigin(servicePort) {
  return `http://127.0.0.1:${servicePort}`
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
