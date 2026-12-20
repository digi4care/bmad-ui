import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { access, mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createInterface } from "node:readline"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, describe, it } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolveUserDirectories } from "../platform-paths.ts"
import {
  assertChildLaunchAdmissionOpen,
  createChildLaunchGate,
  isChildLaunchRequest,
  stopRuntimeProcessTrees,
  stopWindowsProcessTree,
} from "./sessions.ts"
import {
  releaseAllWindowsJobHelpers,
  snapshotWindowsJobHelpers,
  spawnManagedChild,
} from "./windows-job-runner.ts"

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

async function temporaryRoot() {
  const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-lifecycle-"))
  temporaryRoots.push(root)
  return root
}

after(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  )
  if (createdDistIndex) await rm(distIndexPath, { force: true })
  if (createdDistDirectory) {
    try {
      await rmdir(distDirectory)
    } catch (error) {
      if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") throw error
    }
  }
})

async function waitForInstanceRecord(filePath, child, getStderr = () => "") {
  const deadline = Date.now() + 20_000
  let exited = false
  let exitInfo = null
  const exitPromise = new Promise((resolve) => {
    if (!child) {
      resolve()
      return
    }
    let settled = false
    const onClose = (code, signal) => {
      if (settled) return
      settled = true
      exited = true
      exitInfo = { code, signal }
      resolve()
    }
    const onError = (error) => {
      if (settled) return
      settled = true
      exited = true
      exitInfo = { error }
      resolve()
    }
    child.once("close", onClose)
    child.once("error", onError)
  })
  while (Date.now() < deadline) {
    try {
      const record = JSON.parse(await readFile(filePath, "utf8"))
      if (Number.isInteger(record.pid)) return record
    } catch {}
    if (exited) {
      const stderr = getStderr()
      if (exitInfo?.error) {
        throw new Error(`Launcher process errored before writing an instance record: ${exitInfo.error}\n${stderr}`)
      }
      throw new Error(
        `Launcher exited before writing an instance record (code ${exitInfo?.code}, signal ${exitInfo?.signal})\n${stderr}`
      )
    }
    await Promise.race([new Promise((resolve) => setTimeout(resolve, 25)), exitPromise])
  }
  throw new Error(`Launcher did not write a running instance record within 20000ms\n${getStderr()}`)
}

describe("launcher and process-tree lifecycle", () => {
  it("removes the instance record when the service exits before readiness", {
    timeout: 10_000,
  }, async () => {
    const root = await temporaryRoot()
    const env = {
      ...process.env,
      HOME: root,
      XDG_DATA_HOME: path.join(root, "data"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      APPDATA: root,
      LOCALAPPDATA: root,
    }
    const { dataDir } = resolveUserDirectories({ homeDirectory: root, env })
    const blocker = createServer((_request, response) => {
      response.writeHead(404)
      response.end()
    })
    await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve))
    const port = blocker.address().port

    try {
      let failure
      try {
        await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [launcherPath, "start", "--port", String(port)], {
            env,
            stdio: ["ignore", "pipe", "pipe"],
          })
          let stderr = ""
          child.stderr.setEncoding("utf8")
          child.stderr.on("data", (chunk) => {
            stderr += chunk
          })
          child.once("error", reject)
          child.once("close", (code) => {
            if (code === 0) resolve()
            else {
              const error = new Error(`launcher exited with code ${code}`)
              error.stderr = stderr
              reject(error)
            }
          })
        })
      } catch (error) {
        failure = error
      }

      assert.match(failure?.stderr ?? "", /exited before becoming ready/)
      await assert.rejects(readFile(path.join(dataDir, "instance.json"), "utf8"), {
        code: "ENOENT",
      })
    } finally {
      await new Promise((resolve, reject) =>
        blocker.close((error) => (error ? reject(error) : resolve()))
      )
    }
  })

  it("removes the instance record when readiness times out", { timeout: 35_000 }, async () => {
    await ensureBuiltUiFixture()
    const root = await temporaryRoot()
    const env = {
      ...process.env,
      HOME: root,
      XDG_DATA_HOME: path.join(root, "data"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      APPDATA: root,
      LOCALAPPDATA: root,
    }
    const { dataDir } = resolveUserDirectories({ homeDirectory: root, env })
    const portProbe = createServer()
    await new Promise((resolve) => portProbe.listen(0, "127.0.0.1", resolve))
    const port = portProbe.address().port
    await new Promise((resolve, reject) =>
      portProbe.close((error) => (error ? reject(error) : resolve()))
    )
    const preloadPath = path.join(root, "disable-launcher-readiness.mjs")
    await writeFile(
      preloadPath,
      `if (process.argv[1]?.endsWith("bmad-ui.mjs")) globalThis.fetch = async () => ({ ok: false })\n`
    )
    env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${pathToFileURL(preloadPath).href}`].filter(Boolean).join(" ")
    const instancePath = path.join(dataDir, "instance.json")
    let record
    let child

    try {
      child = spawn(process.execPath, [launcherPath, "start", "--port", String(port)], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stderr = ""
      child.stderr.setEncoding("utf8")
      child.stderr.on("data", (chunk) => {
        stderr += chunk
      })
      const launcherExit = new Promise((resolve, reject) => {
        child.once("error", reject)
        child.once("close", (code) => resolve({ code, stderr: () => stderr }))
      })
      record = await waitForInstanceRecord(instancePath, child, () => stderr)
      const result = await launcherExit
      assert.notEqual(result.code, 0)
      assert.match(result.stderr(), /did not become ready within 15000 ms/)
      const serviceResponse = await fetch(`http://127.0.0.1:${port}/__bmad/control/status`, {
        headers: { "X-Bmad-UI-Control": record.controlSecret },
        signal: AbortSignal.timeout(250),
      }).catch(() => null)
      assert.equal(serviceResponse, null, "readiness timeout must terminate the detached service")
      if (process.platform !== "win32") {
        assert.throws(() => process.kill(-record.pid, 0), { code: "ESRCH" })
      }
      await assert.rejects(readFile(instancePath, "utf8"), { code: "ENOENT" })
    } finally {
      if (record) {
        await fetch(`http://127.0.0.1:${port}/__bmad/control/shutdown`, {
          method: "POST",
          headers: { "X-Bmad-UI-Control": record.controlSecret },
        }).catch(() => undefined)
        const deadline = Date.now() + 5_000
        while (Date.now() < deadline) {
          const response = await fetch(`http://127.0.0.1:${port}/__bmad/control/status`, {
            headers: { "X-Bmad-UI-Control": record.controlSecret },
            signal: AbortSignal.timeout(250),
          }).catch(() => null)
          if (!response) break
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
      } else if (child?.pid) {
        try {
          process.kill(child.pid, "SIGTERM")
        } catch {}
      }
    }
  })
  it("closes child-launch admission without waiting for stalled admitted requests", async () => {
    const gate = createChildLaunchGate()
    assertChildLaunchAdmissionOpen()
    const admitted = gate.admit()
    assert.equal(admitted, true)
    const childLaunchRoutes = [
      "/api/orchestrator/run",
      "/api/session/id/start",
      "/api/session/id/input",
      "/api/harnesses/id/check",
      "/api/workflow/run-skill",
    ]
    for (const pathname of childLaunchRoutes) {
      assert.equal(isChildLaunchRequest(pathname, "POST"), true, `${pathname} is gated`)
    }
    assert.equal(isChildLaunchRequest("/api/session/id/input", undefined), false)

    let resumeStalledRequest
    const children = []
    const stalledRequest = new Promise((resolve) => {
      resumeStalledRequest = resolve
    }).then(() => {
      gate.assertOpen()
      children.push("late child")
    })
    assert.equal(gate.close(), undefined, "closing admission must not await admitted handlers")
    const childrenAtSnapshot = [...children]
    assert.equal(gate.admit(), false, "shutdown closes admission synchronously")
    assert.doesNotThrow(assertChildLaunchAdmissionOpen, "factory gates must be isolated")
    resumeStalledRequest()
    await assert.rejects(stalledRequest, /admission is closed/)
    assert.deepEqual(children, childrenAtSnapshot, "a stalled request cannot spawn after the snapshot")
  })

  it("waits for the Windows tree-aware force stop before signaling the root", async () => {
    const events = []
    const child = { pid: 123, kill: () => events.push("root-kill") }

    await stopWindowsProcessTree(
      child,
      5_000,
      2_000,
      async (milliseconds) => events.push(`grace-${milliseconds}`),
      async (pid) => events.push(`tree-${pid}`)
    )

    assert.deepEqual(events, ["grace-5000", "tree-123"])
  })

  it("keeps an exited tracked root in the service shutdown snapshot", {
    skip: process.platform === "win32",
  }, async () => {
    await ensureBuiltUiFixture()
    const root = await temporaryRoot()
    const child = spawn("sleep 30 >/dev/null 2>&1 & echo $!; exit", {
      shell: true,
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
    const childOutput = createInterface({ input: child.stdout })
    const childReady = once(childOutput, "line")
    const childClosed = once(child, "close")
    const processGroupId = child.pid
    assert.ok(processGroupId, "spawned shell must have a process id")
    const portProbe = createServer()
    await new Promise((resolve) => portProbe.listen(0, "127.0.0.1", resolve))
    const port = portProbe.address().port
    await new Promise((resolve, reject) =>
      portProbe.close((error) => (error ? reject(error) : resolve()))
    )
    const serviceUrl = new URL("../service.ts", import.meta.url).href
    await writeFile(
      path.join(root, "instance.json"),
      JSON.stringify({ version: 1, pid: null, port, controlSecret: "x".repeat(32) })
    )
    const script = `const { snapshotShutdownChildren } = await import(${JSON.stringify(serviceUrl)}); const root = { pid: Number(process.env.TRACKED_PID), exitCode: 0, signalCode: null }; console.log("SNAPSHOT:" + snapshotShutdownChildren([root], null, []).includes(root)); process.exit(0)`
    const serviceProbe = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: {
        ...process.env,
        BMAD_UI_PORT: String(port),
        BMAD_UI_INSTANCE_FILE: path.join(root, "instance.json"),
        TRACKED_PID: String(processGroupId),
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    let errorOutput = ""
    serviceProbe.stdout.setEncoding("utf8")
    serviceProbe.stderr.setEncoding("utf8")
    serviceProbe.stdout.on("data", (chunk) => {
      output += chunk
    })
    serviceProbe.stderr.on("data", (chunk) => {
      errorOutput += chunk
    })
    const serviceProbeClosed = once(serviceProbe, "close")

    try {
      const [readyLine] = await childReady
      childOutput.close()
      const descendantPid = Number(readyLine.trim())
      assert.ok(Number.isInteger(descendantPid) && descendantPid > 0, "orphaned descendant pid must be known")
      await childClosed
      assert.notEqual(child.exitCode, null, "tracked root must have exited")
      const [serviceCode] = await serviceProbeClosed
      assert.equal(serviceCode, 0, errorOutput)
      assert.match(output, /SNAPSHOT:true/)

      await stopRuntimeProcessTrees([child], 5_000, 2_000)
      let descendantGone = false
      const shutdownDeadline = Date.now() + 5_000
      while (Date.now() < shutdownDeadline) {
        try {
          process.kill(descendantPid, 0)
        } catch (error) {
          if (error.code === "ESRCH") {
            descendantGone = true
            break
          }
          throw error
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      assert.ok(descendantGone, "stopRuntimeProcessTrees must terminate the orphaned descendant")
    } finally {
      try {
        process.kill(-processGroupId, "SIGKILL")
      } catch {
        // The helper already stopped the group.
      }
    }
  })


  it("terminates shell descendants within the graceful-stop deadline", {
    skip: process.platform === "win32",
  }, async () => {
    const child = spawn("sleep 30 & echo READY; wait", {
      shell: true,
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
    const processGroupId = child.pid
    assert.ok(processGroupId, "spawned shell must have a process id")

    try {
      await once(child.stdout, "data")
      const startedAt = Date.now()
      await stopRuntimeProcessTrees([child], 5_000, 2_000)

      assert.ok(
        Date.now() - startedAt < 5_000,
        "graceful process-tree stop should finish within its deadline"
      )
      assert.throws(() => process.kill(-processGroupId, 0), { code: "ESRCH" })
    } finally {
      try {
        process.kill(-processGroupId, "SIGKILL")
      } catch {
        // The helper already stopped the group.
      }
    }
  })

  it("stops a tracked root's lingering descendant on Windows after the root exits", {
    skip: process.platform !== "win32",
  }, async () => {
    const rootScript = [
      "const { spawn } = require('node:child_process');",
      "const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', windowsHide: true });",
      "descendant.on('error', (error) => { console.error('DESCENDANT_ERROR:' + (error && error.message ? error.message : error)); process.exit(1); });",
      "descendant.on('spawn', () => {",
      "  descendant.unref();",
      "  console.log('DESCENDANT:' + descendant.pid);",
      "  setTimeout(() => process.exit(0), 100);",
      "});",
    ].join("\n")
    const root = spawnManagedChild(process.execPath, ["-e", rootScript], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    assert.ok(root.pid, "tracked root must have a pid")

    let descendantPid = null
    let stdout = ""
    root.stdout.setEncoding("utf8")
    root.stdout.on("data", (chunk) => {
      stdout += chunk
    })
    let stderr = ""
    root.stderr.setEncoding("utf8")
    root.stderr.on("data", (chunk) => {
      stderr += chunk
    })

    const cleanup = async () => {
      if (descendantPid !== null) {
        try {
          process.kill(descendantPid, "SIGKILL")
        } catch {
          // Already gone.
        }
      }
      try {
        root.kill("SIGKILL")
      } catch {
        // Already gone.
      }
    }

    try {
      const descendantPidPromise = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("descendant pid was not reported: " + stderr)), 5_000)
        const onData = () => {
          const match = stdout.match(/DESCENDANT:(\d+)/)
          if (match) {
            clearTimeout(timeout)
            root.stdout.off("data", onData)
            resolve(Number(match[1]))
          }
        }
        root.stdout.on("data", onData)
      })

      descendantPid = await descendantPidPromise
      assert.ok(Number.isInteger(descendantPid) && descendantPid > 0, "descendant pid must be known")

      await once(root, "exit")
      assert.notEqual(root.exitCode, null, "tracked root must have exited")

      let descendantAlive = false
      try {
        process.kill(descendantPid, 0)
        descendantAlive = true
      } catch (error) {
        if (error.code !== "ESRCH") throw error
      }
      assert.ok(descendantAlive, "descendant must remain alive after the tracked root exits")

      const liveChildren = [...new Set([root, ...snapshotWindowsJobHelpers()])]
      await stopRuntimeProcessTrees(liveChildren, 1_000, 1_000)
      releaseAllWindowsJobHelpers()
      let descendantGone = false
      const shutdownDeadline = Date.now() + 5_000
      while (Date.now() < shutdownDeadline) {
        try {
          process.kill(descendantPid, 0)
        } catch (error) {
          if (error.code === "ESRCH") {
            descendantGone = true
            break
          }
          throw error
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      assert.ok(descendantGone, "stopRuntimeProcessTrees must terminate the lingering descendant")
    } finally {
      await cleanup()
    }
  })

  it("releases a managed helper with no descendants after normal root exit", {
    skip: process.platform !== "win32",
  }, async () => {
    const rootScript = [
      "console.log('READY');",
      "setTimeout(() => process.exit(0), 50);",
    ].join("\n")
    const beforeHolders = snapshotWindowsJobHelpers().length
    const root = spawnManagedChild(process.execPath, ["-e", rootScript], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    assert.ok(root.pid, "managed root must have a pid")

    let stdout = ""
    root.stdout.setEncoding("utf8")
    root.stdout.on("data", (chunk) => { stdout += chunk })

    await once(root, "exit")
    assert.notEqual(root.exitCode, null, "managed root must have exited")

    // Wait, with a bounded deadline, until this specific wrapper releases
    // itself instead of assuming a fixed 100 ms settle window.
    const releaseDeadline = Date.now() + 5_000
    while (snapshotWindowsJobHelpers().includes(root) && Date.now() < releaseDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }

    const afterHolders = snapshotWindowsJobHelpers().length
    assert.ok(
      !snapshotWindowsJobHelpers().includes(root),
      "helper must release itself after normal root exit with no descendants"
    )
    assert.ok(
      afterHolders <= beforeHolders,
      "helper count must not grow after normal root exit with no descendants"
    )

    const liveChildren = [...new Set([root, ...snapshotWindowsJobHelpers()])]
    await stopRuntimeProcessTrees(liveChildren, 1_000, 1_000)
    releaseAllWindowsJobHelpers()
  })

  it("preserves argv spaces and custom environment through the managed wrapper", {
    skip: process.platform !== "win32",
  }, async () => {
    const token = "value with spaces and $pecial"
    const rootScript = [
      "console.log('ARGV:' + JSON.stringify(process.argv.slice(1)));",
      "console.log('ENV:' + process.env.BMAD_TEST_TOKEN);",
      "setTimeout(() => process.exit(0), 50);",
    ].join("\n")
    const root = spawnManagedChild(process.execPath, ["-e", rootScript, "arg one", "arg two"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, BMAD_TEST_TOKEN: token },
    })
    assert.ok(root.pid, "managed root must have a pid")

    let stdout = ""
    root.stdout.setEncoding("utf8")
    root.stdout.on("data", (chunk) => { stdout += chunk })

    await once(root, "exit")
    assert.match(stdout, /ARGV:\["arg one","arg two"\]/, "argv with spaces must survive the helper")
    assert.ok(stdout.includes("ENV:" + token), "custom env must survive the helper")

    const liveChildren = [...new Set([root, ...snapshotWindowsJobHelpers()])]
    await stopRuntimeProcessTrees(liveChildren, 1_000, 1_000)
    releaseAllWindowsJobHelpers()
  })

  it("drains complete stdout and stderr tails before wrapper close", {
    skip: process.platform !== "win32",
  }, async () => {
    const payload = "a".repeat(256 * 1024)
    const rootScript = [
      "const fs = require('node:fs');",
      "const payload = 'a'.repeat(256 * 1024);",
      "fs.writeSync(1, payload);",
      "fs.writeSync(1, 'STDOUT_TAIL_MARKER');",
      "fs.writeSync(2, payload);",
      "fs.writeSync(2, 'STDERR_TAIL_MARKER');",
      "process.exit(0);",
    ].join("\n")
    const root = spawnManagedChild(process.execPath, ["-e", rootScript], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    assert.ok(root.pid, "managed root must have a pid")

    let stdout = ""
    let stderr = ""
    root.stdout.setEncoding("utf8")
    root.stdout.on("data", (chunk) => { stdout += chunk })
    root.stderr.setEncoding("utf8")
    root.stderr.on("data", (chunk) => { stderr += chunk })

    await once(root, "close")

    assert.ok(stdout.includes("STDOUT_TAIL_MARKER"), "stdout tail marker must survive the helper")
    assert.ok(stderr.includes("STDERR_TAIL_MARKER"), "stderr tail marker must survive the helper")
    assert.ok(stdout.includes(payload.slice(-1024)), "stdout payload tail must not be truncated")
    assert.ok(stderr.includes(payload.slice(-1024)), "stderr payload tail must not be truncated")

    const liveChildren = [...new Set([root, ...snapshotWindowsJobHelpers()])]
    await stopRuntimeProcessTrees(liveChildren, 1_000, 1_000)
    releaseAllWindowsJobHelpers()
  })

  it("retains a released helper in the holder registry until helper exit", {
    skip: process.platform !== "win32",
  }, async () => {
    const root = spawnManagedChild(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    assert.ok(root.pid, "managed root must have a pid")

    assert.ok(
      snapshotWindowsJobHelpers().includes(root),
      "helper must be registered in the holder registry at spawn"
    )

    releaseAllWindowsJobHelpers()

    // release() must not drop the holder synchronously; retention lasts until
    // the helper process actually exits (service shutdown observability).
    assert.ok(
      snapshotWindowsJobHelpers().includes(root),
      "released helper must remain registered until helper exit"
    )

    const exitDeadline = Date.now() + 5_000
    while (snapshotWindowsJobHelpers().includes(root) && Date.now() < exitDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }

    assert.ok(
      !snapshotWindowsJobHelpers().includes(root),
      "helper must be removed from the holder registry after helper exit"
    )

    const liveChildren = [...new Set([root, ...snapshotWindowsJobHelpers()])]
    await stopRuntimeProcessTrees(liveChildren, 1_000, 1_000)
    releaseAllWindowsJobHelpers()
  })

  it("retries a transient EPERM rename failure while writing the instance record", {
    timeout: 35_000,
  }, async () => {
    await ensureBuiltUiFixture()
    const root = await temporaryRoot()
    const env = {
      ...process.env,
      HOME: root,
      XDG_DATA_HOME: path.join(root, "data"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      APPDATA: root,
      LOCALAPPDATA: root,
    }
    const { dataDir } = resolveUserDirectories({ homeDirectory: root, env })
    const portProbe = createServer()
    await new Promise((resolve) => portProbe.listen(0, "127.0.0.1", resolve))
    const port = portProbe.address().port
    await new Promise((resolve, reject) =>
      portProbe.close((error) => (error ? reject(error) : resolve()))
    )
    const sentinelPath = path.join(root, "rename-injected.txt")
    const preloadPath = path.join(root, "fail-rename-once.mjs")
    await writeFile(
      preloadPath,
      'import { writeFileSync } from "node:fs";\n' +
      'if (process.argv[1]?.endsWith("bmad-ui.mjs")) {\n' +
        '  const binding = process.binding("fs");\n' +
        '  const original = binding.rename;\n' +
        '  let failed = false;\n' +
        '  binding.rename = function (oldPath, newPath, callback) {\n' +
        '    if (!failed && typeof oldPath === "string" && oldPath.endsWith(".tmp") && typeof newPath === "string" && newPath.endsWith("instance.json")) {\n' +
        '      failed = true;\n' +
        '      const sentinelPath = process.env.BMAD_UI_RENAME_SENTINEL;\n' +
        '      if (sentinelPath) {\n' +
        '        try { writeFileSync(sentinelPath, "1\\n", { flag: "w" }); } catch {}\n' +
        '      }\n' +
        '      const error = new Error("EPERM: operation not permitted, rename");\n' +
        '      error.code = "EPERM";\n' +
        '      if (typeof callback === "function") {\n' +
        '        process.nextTick(() => callback(error));\n' +
        '        return;\n' +
        '      }\n' +
        '      throw error;\n' +
        '    }\n' +
        '    return original.call(this, oldPath, newPath, callback);\n' +
        '  };\n' +
        '}\n'
    )
    env.BMAD_UI_RENAME_SENTINEL = sentinelPath
    env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${pathToFileURL(preloadPath).href}`]
      .filter(Boolean)
      .join(" ")
    const instancePath = path.join(dataDir, "instance.json")
    let child
    let stderr = ""
    try {
      child = spawn(process.execPath, [launcherPath, "start", "--port", String(port)], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      })
      child.stderr.setEncoding("utf8")
      child.stderr.on("data", (chunk) => {
        stderr += chunk
      })
      const exitCode = await new Promise((resolve, reject) => {
        child.once("error", reject)
        child.once("close", (code) => resolve(code))
      })
      assert.equal(exitCode, 0, stderr)
      const record = JSON.parse(await readFile(instancePath, "utf8"))
      assert.equal(Number.isInteger(record.pid), true, "instance record must contain an integer pid")
      assert.equal(
        await readFile(sentinelPath, "utf8"),
        "1\n",
        "transient EPERM injection must have occurred"
      )
    } finally {
      try {
        const record = JSON.parse(await readFile(instancePath, "utf8"))
        if (record?.controlSecret) {
          await fetch(`http://127.0.0.1:${port}/__bmad/control/shutdown`, {
            method: "POST",
            headers: { "X-Bmad-UI-Control": record.controlSecret },
          }).catch(() => undefined)
          const shutdownDeadline = Date.now() + 5_000
          while (Date.now() < shutdownDeadline) {
            const statusResponse = await fetch(`http://127.0.0.1:${port}/__bmad/control/status`, {
              headers: { "X-Bmad-UI-Control": record.controlSecret },
              signal: AbortSignal.timeout(250),
            }).catch(() => null)
            if (!statusResponse) break
            await new Promise((resolve) => setTimeout(resolve, 50))
          }
        }
      } catch {
        // No instance record was written.
      }
      if (child?.pid) {
        try {
          process.kill(child.pid)
        } catch {
          // Already exited.
        }
      }
    }
  })

})
