import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { setActiveProjectRoot } from "../project-context.ts"
import { withProjectTransition } from "../project-registry.ts"
import { getProjectPaths } from "../paths.ts"
import { getAnalyticsStorePath } from "../analytics/store.ts"
import { runningProcess, setRunningProcess, stopRuntimeProcessTrees } from "../runtime/index.ts"
import { handleOrchestratorRoutes } from "./orchestrator.ts"

const temporaryRoots: string[] = []

afterEach(async () => {
  setActiveProjectRoot(null)
  setRunningProcess(null)
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  )
})
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function response() {
  let statusCode = 0
  let body = ""
  const res = {
    writeHead(status: number) {
      statusCode = status
      return res
    },
    end(value = "") {
      body = value
    },
  } as unknown as ServerResponse
  return { res, get statusCode() { return statusCode }, json: () => JSON.parse(body) as { sessionId: string } }
}

describe("orchestrator project transitions", () => {
  it("uses the project active after request-body parsing for stage queue creation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-orchestrator-transition-"))
    temporaryRoots.push(root)
    const projectA = path.join(root, "project-a")
    const projectB = path.join(root, "project-b")
    await Promise.all([mkdir(projectA), mkdir(projectB)])
    setActiveProjectRoot(projectA)
    const projectALogs = path.join(getProjectPaths().agentsDir, "logs")
    const projectAAnalytics = getAnalyticsStorePath()

    const bodyStarted = deferred()
    const releaseBody = deferred()
    const req = {
      method: "POST",
      async *[Symbol.asyncIterator]() {
        bodyStarted.resolve()
        await releaseBody.promise
        yield JSON.stringify({ stage: "planning", epicId: "epic-1" })
      },
    } as IncomingMessage
    const routeResponse = response()
    const stage = handleOrchestratorRoutes(
      new URL("http://localhost/api/orchestrator/run-stage"),
      req,
      routeResponse.res
    )
    await bodyStarted.promise

    await withProjectTransition(async () => {
      setActiveProjectRoot(projectB)
    })

    releaseBody.resolve()
    await stage
    expect(getProjectPaths().projectRoot).toBe(projectB)
    expect(routeResponse.statusCode).toBe(202)
    const { sessionId } = routeResponse.json()
    const projectBLogs = path.join(getProjectPaths().agentsDir, "logs")
    const projectBAnalytics = getAnalyticsStorePath()
    expect(await readFile(path.join(projectBLogs, `${sessionId}.prompt.txt`), "utf8")).toContain(
      "epic-1"
    )
    expect(await readFile(path.join(projectBLogs, `${sessionId}.log`), "utf8")).toBe("")
    const analyticsStore = JSON.parse(await readFile(projectBAnalytics, "utf8")) as {
      sessions: Record<string, unknown>
    }
    expect(analyticsStore.sessions[sessionId]).toBeDefined()
    await expect(
      readFile(path.join(projectALogs, `${sessionId}.prompt.txt`), "utf8")
    ).rejects.toMatchObject({ code: "ENOENT" })
    await expect(readFile(projectAAnalytics, "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })
})

describe("orchestrator process lifecycle", () => {
  it.skipIf(process.platform === "win32")(
    "starts a shell-launched orchestrator in its own process group",
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-orchestrator-"))
      temporaryRoots.push(root)
      const binDirectory = path.join(root, "bin")
      const descendantPidPath = path.join(root, "descendant.pid")
      await mkdir(binDirectory)
      const pnpmPath = path.join(binDirectory, "pnpm")
      await writeFile(pnpmPath, `#!/bin/sh\nsleep 30 &\necho $! > "$DESCENDANT_PID_FILE"\nwait\n`)
      await chmod(pnpmPath, 0o755)

      const originalPath = process.env.PATH
      const originalDescendantPidPath = process.env.DESCENDANT_PID_FILE
      process.env.PATH = `${binDirectory}${path.delimiter}${originalPath ?? ""}`
      process.env.DESCENDANT_PID_FILE = descendantPidPath
      setActiveProjectRoot(root)
      let child = null
      let descendantPid = null

      try {
        let statusCode = 0
        const response = {
          writeHead(code: number) {
            statusCode = code
            return this
          },
          end() {},
        } as unknown as ServerResponse
        const handled = await handleOrchestratorRoutes(
          new URL("http://localhost/api/orchestrator/run"),
          { method: "POST" } as IncomingMessage,
          response
        )
        const trackedChild = runningProcess
        if (!trackedChild?.pid) throw new Error("orchestrator process was not started")
        child = trackedChild
        const processGroupId = trackedChild.pid
        expect(handled).toBe(true)
        expect(statusCode).toBe(202)

        const deadline = Date.now() + 3_000
        while (Date.now() < deadline) {
          try {
            descendantPid = Number(await readFile(descendantPidPath, "utf8"))
            break
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 20))
          }
        }
        expect(descendantPid).toBeTruthy()
        expect(() => process.kill(-processGroupId, 0)).not.toThrow()

        await stopRuntimeProcessTrees([trackedChild], 5_000, 2_000)
        expect(() => process.kill(-processGroupId, 0)).toThrow(
          expect.objectContaining({ code: "ESRCH" })
        )
      } finally {
        if (originalPath === undefined) delete process.env.PATH
        else process.env.PATH = originalPath
        if (originalDescendantPidPath === undefined) delete process.env.DESCENDANT_PID_FILE
        else process.env.DESCENDANT_PID_FILE = originalDescendantPidPath
        if (child?.pid) {
          try {
            process.kill(-child.pid, "SIGKILL")
          } catch {
            try {
              child.kill("SIGKILL")
            } catch {}
          }
        }
        if (descendantPid) {
          try {
            process.kill(descendantPid, "SIGKILL")
          } catch {}
        }
      }
    }
  )
})
