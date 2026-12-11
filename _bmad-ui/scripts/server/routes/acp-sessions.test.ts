import { once } from "node:events"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { type AddressInfo, createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AcpSessionManager } from "../acp-session-manager.ts"
import { checkHarnessConnection } from "../harness-connection.ts"
import { setActiveProjectRoot } from "../project-context.ts"
import { ProjectRegistry } from "../project-registry.ts"
import { resolveProjectDataDirectory } from "../platform-paths.ts"
import type { HarnessRuntimeConfig } from "../harness-registry.ts"
import { fakeAcpAgentScript } from "../runtime/acp-test-agent.ts"
import { handleApiRequest } from "./index.ts"
import { handleAcpSessionRoutes } from "./acp-sessions.ts"
import type { HarnessRegistryPort } from "./harnesses.ts"

const temporaryRoots: string[] = []
const activeServers = new Set<Server>()
const sessionManagers = new Set<AcpSessionManager>()

async function createFixture(
  mode: "stream" | "cancel" | "prompt-error" | "permission" | "session-options" | "session-options-no-mode-update" | "session-options-config-rejected" | "connection-close",
  initialSessionManager: AcpSessionManager = new AcpSessionManager(),
  initialLocalWorkspaceRoot?: string,
  initialEnv?: Record<string, string>
) {
  sessionManagers.add(initialSessionManager)
  const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-session-"))
  temporaryRoots.push(root)
  const projectRoot = path.join(root, "project")
  const otherProjectRoot = path.join(root, "other-project")
  const capturePath = path.join(root, "agent-request.json")
  const closeSignalPath = `${capturePath}.close`
  await Promise.all([mkdir(projectRoot), mkdir(otherProjectRoot)])
  const projectRegistry = new ProjectRegistry({ dataDir: path.join(root, "data") })
  await projectRegistry.open(projectRoot)

  const harness: HarnessRuntimeConfig = {
    id: "9f2ac33d-5e1b-4b24-8e99-52ae06a5d170",
    label: "Test ACP",
    command: process.execPath,
    args: ["--input-type=module", "-e", fakeAcpAgentScript(capturePath, mode)],
    cwd: null,
    enabled: true,
    env: initialEnv ?? {},
  }
  const harnessRegistry: HarnessRegistryPort = {
    list: async () => [harness],
    create: async (input) => input,
    update: async (_id, input) => input,
    setEnabled: async (_id, enabled) => ({ ...harness, enabled }),
    remove: async () => true,
    getRuntimeConfig: async (id) => {
      if (id !== harness.id) throw new Error("Harness not found")
      return harness
    },
  }

  expect(await checkHarnessConnection(harness, projectRoot, 5_000)).toMatchObject({ ok: true })
  setActiveProjectRoot(projectRoot)
  let localWorkspaceRoot = initialLocalWorkspaceRoot
  let sessionManager = initialSessionManager
  const fixtureServer = createServer((req, res) => {
    const requestUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`)
    void (async () => {
      if (
        await handleAcpSessionRoutes(
          requestUrl,
          req,
          res,
          harnessRegistry,
          sessionManager,
          localWorkspaceRoot
        )
      ) {
        return
      }
      await handleApiRequest(requestUrl, req, res, { harnessRegistry, projectRegistry })
    })()
  })
  activeServers.add(fixtureServer)
  fixtureServer.listen(0, "127.0.0.1")
  await once(fixtureServer, "listening")
  const address = fixtureServer.address()
  if (
    address === null ||
    typeof address === "string" ||
    !Number.isInteger(address.port) ||
    address.port <= 0
  ) {
    throw new Error(`Fixture server for ${mode} has invalid address: ${JSON.stringify(address)}`)
  }
  return {
    root,
    projectRoot,
    otherProjectRoot,
    capturePath,
    closeSignalPath,
    harness,
    origin: `http://127.0.0.1:${address.port}`,
    getSessionManager() {
      return sessionManager
    },
    setSessionManager(manager: AcpSessionManager) {
      sessionManagers.add(manager)
      sessionManager = manager
    },
    setLocalWorkspaceRoot(root: string | undefined) {
      localWorkspaceRoot = root
    },
  }
}

async function startSession(origin: string, harnessId: string) {
  const response = await fetch(`${origin}/api/acp/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ harnessId }),
  })
  expect(response.status).toBe(201)
  const payload = (await response.json()) as { sessionId: string }
  expect(payload.sessionId).toEqual(expect.any(String))
  return payload.sessionId
}

function createEventReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder()
  let buffer = ""
  return async function nextEvent() {
    while (true) {
      const separator = buffer.indexOf("\n\n")
      if (separator !== -1) {
        const frame = buffer.slice(0, separator)
        buffer = buffer.slice(separator + 2)
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice("data:".length).trimStart())
          .join("\n")
        if (data) return JSON.parse(data) as { seq: number; type: string; [key: string]: unknown }
        continue
      }
      const { done, value } = await reader.read()
      if (done) throw new Error("ACP event stream ended before the expected event arrived")
      buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n")
    }
  }
}

type FakeAgentCapture = {
  cwd: string
  pid: number
  prompt?: string
  promptReady?: boolean
  cancelReceived?: boolean
  permissionPending?: boolean
  permissionRequest?: {
    sessionId: string
    toolCall: Record<string, unknown>
    options: Array<Record<string, unknown>>
  }
  permissionResponse?: {
    outcome:
      | { outcome: "selected"; optionId: string }
      | { outcome: "cancelled" }
  }
  setModeRequests?: Array<{ sessionId: string; modeId: string }>
  setConfigOptionRequests?: Array<{ sessionId: string; configId: string; value: string }>
  orphanPid?: number
}

function delay(milliseconds: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, milliseconds)
  return promise
}

async function nextEventWithin(nextEvent: () => Promise<{ seq: number; type: string; [key: string]: unknown }>) {
  const { promise: timeout, reject } = Promise.withResolvers<never>()
  // Bound a real SSE stream read so a missing event fails rather than hanging the test.
  const timer = setTimeout(() => reject(new Error("Timed out waiting for an ACP event")), 3_000)
  try {
    return await Promise.race([nextEvent(), timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function waitForCapture(
  capturePath: string,
  predicate: (capture: FakeAgentCapture) => boolean
) {
  const deadline = Date.now() + 3_000
  // The actual fake child signals prompt readiness through its capture file.
  while (Date.now() < deadline) {
    try {
      const capture = await readCapture(capturePath)
      if (predicate(capture)) return capture
    } catch {}
    await delay(25)
  }
  throw new Error("Fake ACP child did not reach the expected prompt state")
}

function isProcessTreeAlive(pid: number): boolean {
  try {
    process.kill(process.platform === "win32" ? pid : -pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false
    throw error
  }
}

async function expectProcessTreeStopped(pid: number) {
  const deadline = Date.now() + 5_000
  // Poll the OS group so detached descendants cannot be hidden by Node's child handle.
  while (Date.now() < deadline && isProcessTreeAlive(pid)) await delay(25)
  expect(isProcessTreeAlive(pid), `fake ACP process tree ${pid} must be gone`).toBe(false)
}
async function waitForChildCleanup(pid: number, sessions: AcpSessionManager) {
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    const tracked = sessions.processChildren().some((child) => child.pid === pid)
    const alive = isProcessTreeAlive(pid)
    if (!tracked && !alive) return { tracked, alive }
    await delay(25)
  }
  return {
    tracked: sessions.processChildren().some((child) => child.pid === pid),
    alive: isProcessTreeAlive(pid),
  }
}

async function stopChildAndCheckExit(manager: AcpSessionManager, pid: number) {
  const child = manager.processChildren().find((candidate) => candidate.pid === pid)
  expect(child, `ACP manager must track fake child ${pid} before shutdown`).toBeDefined()
  await manager.shutdown()
  await expectProcessTreeStopped(pid)
  expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true)
}

async function readCapture(capturePath: string): Promise<FakeAgentCapture> {
  return JSON.parse(await readFile(capturePath, "utf8")) as FakeAgentCapture
}
async function readFilesRecursively(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  })
  const contents = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directory, entry.name)
      if (entry.isDirectory()) return readFilesRecursively(entryPath)
      if (entry.isFile()) return [await readFile(entryPath, "utf8")]
      return []
    })
  )
  return contents.flat()
}


afterEach(async () => {
  await Promise.all([...sessionManagers].map((manager) => manager.shutdown()))
  sessionManagers.clear()
  await Promise.all(
    [...activeServers].map(async (fixtureServer) => {
      fixtureServer.closeAllConnections()
      const { promise, resolve } = Promise.withResolvers<void>()
      fixtureServer.close(resolve)
      await promise
    })
  )
  activeServers.clear()
  setActiveProjectRoot(null)
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})


describe("ACP session API", () => {
  it("exposes advertised session options and forwards only supported choices", async () => {
    const fixture = await createFixture("session-options")
    const sessionId = await startSession(fixture.origin, fixture.harness.id)
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`

    const snapshotResponse = await fetch(sessionUrl)
    expect(snapshotResponse.status).toBe(200)
    const snapshot = (await snapshotResponse.json()) as {
      session: Record<string, unknown>
    }
    expect(snapshot.session.modes).toEqual({
      availableModes: [
        { id: "balanced", name: "Balanced" },
        { id: "fast", name: "Fast" },
      ],
      currentModeId: "balanced",
    })
    expect(snapshot.session.configOptions).toEqual([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "model-a",
        options: [
          { name: "Model A", value: "model-a" },
          { name: "Model B", value: "model-b" },
        ],
      },
      {
        id: "reasoning-effort",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { name: "Low", value: "low" },
          { name: "Medium", value: "medium" },
          { name: "High", value: "high" },
        ],
      },
    ])

    const eventsResponse = await fetch(`${sessionUrl}/events`)
    const reader = eventsResponse.body?.getReader()
    try {
      expect(eventsResponse.status).toBe(200)
      if (!reader) throw new Error("ACP event stream did not have a response body")
      const nextEvent = createEventReader(reader)
      const events = [
        await nextEventWithin(nextEvent),
        await nextEventWithin(nextEvent),
      ]
      expect(events).toEqual([
        { seq: 0, type: "session_status", status: "active" },
        {
          seq: 1,
          type: "available_commands_update",
          availableCommands: [
            { name: "review", description: "Review the current changes" },
          ],
        },
      ])

      const unsupportedModeResponse = await fetch(`${sessionUrl}/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modeId: "unadvertised-mode" }),
      })
      expect(unsupportedModeResponse.status).toBe(400)
      const unsupportedOptionResponse = await fetch(`${sessionUrl}/config-option`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configId: "unadvertised-option", value: "private" }),
      })
      expect(unsupportedOptionResponse.status).toBe(400)
      const unsupportedValueResponse = await fetch(`${sessionUrl}/config-option`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configId: "model", value: "model-c" }),
      })
      expect(unsupportedValueResponse.status).toBe(400)
      const rejectedCapture = await readCapture(fixture.capturePath)
      expect(rejectedCapture.setModeRequests ?? []).toEqual([])
      expect(rejectedCapture.setConfigOptionRequests ?? []).toEqual([])

      const modeResponse = await fetch(`${sessionUrl}/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modeId: "fast" }),
      })
      expect(modeResponse.status).toBe(202)
      const modelResponse = await fetch(`${sessionUrl}/config-option`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configId: "model", value: "model-b" }),
      })
      expect(modelResponse.status).toBe(202)
      const effortResponse = await fetch(`${sessionUrl}/config-option`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configId: "reasoning-effort", value: "high" }),
      })
      expect(effortResponse.status).toBe(202)

      const optionEvents = [
        await nextEventWithin(nextEvent),
        await nextEventWithin(nextEvent),
        await nextEventWithin(nextEvent),
      ]
      expect(optionEvents).toEqual([
        { seq: 2, type: "current_mode_update", currentModeId: "fast" },
        {
          seq: 3,
          type: "config_option_update",
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "model-b",
              options: [
                { name: "Model A", value: "model-a" },
                { name: "Model B", value: "model-b" },
              ],
            },
            {
              id: "reasoning-effort",
              name: "Reasoning effort",
              category: "thought_level",
              type: "select",
              currentValue: "medium",
              options: [
                { name: "Low", value: "low" },
                { name: "Medium", value: "medium" },
                { name: "High", value: "high" },
              ],
            },
          ],
        },
        {
          seq: 4,
          type: "config_option_update",
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "model-b",
              options: [
                { name: "Model A", value: "model-a" },
                { name: "Model B", value: "model-b" },
              ],
            },
            {
              id: "reasoning-effort",
              name: "Reasoning effort",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [
                { name: "Low", value: "low" },
                { name: "Medium", value: "medium" },
                { name: "High", value: "high" },
              ],
            },
          ],
        },
      ])

      const capture = await waitForCapture(
        fixture.capturePath,
        (value) =>
          value.setModeRequests?.length === 1 &&
          value.setConfigOptionRequests?.length === 2
      )
      expect(capture.setModeRequests).toEqual([
        { sessionId: "test-acp-session", modeId: "fast" },
      ])
      expect(capture.setConfigOptionRequests).toEqual([
        {
          sessionId: "test-acp-session",
          configId: "model",
          value: "model-b",
        },
        {
          sessionId: "test-acp-session",
          configId: "reasoning-effort",
          value: "high",
        },
      ])
    } finally {
      await reader?.cancel().catch(() => undefined)
    }
  }, 10_000)

  it("updates the session snapshot and SSE mode state when setMode omits its notification", async () => {
    const fixture = await createFixture("session-options-no-mode-update")
    const sessionId = await startSession(fixture.origin, fixture.harness.id)
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`
    const eventsResponse = await fetch(`${sessionUrl}/events`)
    const reader = eventsResponse.body?.getReader()
    try {
      expect(eventsResponse.status).toBe(200)
      if (!reader) throw new Error("ACP event stream did not have a response body")
      const nextEvent = createEventReader(reader)
      await nextEventWithin(nextEvent)
      await nextEventWithin(nextEvent)

      const modeResponse = await fetch(`${sessionUrl}/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modeId: "fast" }),
      })
      expect(modeResponse.status).toBe(202)
      const capture = await waitForCapture(
        fixture.capturePath,
        (value) => value.setModeRequests?.length === 1
      )
      expect(capture.setModeRequests).toEqual([
        { sessionId: "test-acp-session", modeId: "fast" },
      ])

      const modeEvent = await nextEventWithin(nextEvent).then(
        (event) => event,
        () => null
      )
      const snapshotResponse = await fetch(sessionUrl)
      expect(snapshotResponse.status).toBe(200)
      const snapshot = (await snapshotResponse.json()) as {
        session: { modes: { currentModeId: string } }
      }
      expect(snapshot.session.modes.currentModeId).toBe("fast")
      expect(modeEvent).toEqual({
        seq: 2,
        type: "current_mode_update",
        currentModeId: "fast",
      })
    } finally {
      await reader?.cancel().catch(() => undefined)
    }
  }, 10_000)

  it("applies later config updates after setConfigOption rejects", async () => {
    const fixture = await createFixture("session-options-config-rejected")
    const sessionId = await startSession(fixture.origin, fixture.harness.id)
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`
    const eventsResponse = await fetch(`${sessionUrl}/events`)
    const reader = eventsResponse.body?.getReader()
    try {
      expect(eventsResponse.status).toBe(200)
      if (!reader) throw new Error("ACP event stream did not have a response body")
      const nextEvent = createEventReader(reader)
      await nextEventWithin(nextEvent)
      await nextEventWithin(nextEvent)

      const optionResponse = await fetch(`${sessionUrl}/config-option`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configId: "model", value: "model-b" }),
      })
      expect(optionResponse.status).toBe(500)
      const capture = await waitForCapture(
        fixture.capturePath,
        (value) => value.setConfigOptionRequests?.length === 1
      )
      expect(capture.setConfigOptionRequests).toEqual([
        {
          sessionId: "test-acp-session",
          configId: "model",
          value: "model-b",
        },
      ])

      const optionEvent = await nextEventWithin(nextEvent).then(
        (event) => event,
        () => null
      )
      const snapshotResponse = await fetch(sessionUrl)
      expect(snapshotResponse.status).toBe(200)
      const snapshot = (await snapshotResponse.json()) as {
        session: { configOptions: Array<{ id: string; currentValue: string }> }
      }
      expect(snapshot.session.configOptions).toMatchObject([
        { id: "model", currentValue: "model-a" },
        { id: "reasoning-effort", currentValue: "high" },
      ])
      expect(optionEvent).toMatchObject({
        seq: 2,
        type: "config_option_update",
        configOptions: [
          { id: "model", currentValue: "model-a" },
          { id: "reasoning-effort", currentValue: "high" },
        ],
      })
    } finally {
      await reader?.cancel().catch(() => undefined)
    }
  }, 10_000)



  it("uses the local workspace root for ACP session ownership without an active project", async () => {
    const sessions = new AcpSessionManager()
    const fixture = await createFixture("stream", sessions)
    setActiveProjectRoot(null)
    const fallbackRoot = fixture.otherProjectRoot
    fixture.setLocalWorkspaceRoot(fallbackRoot)
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      const sessionId = await startSession(fixture.origin, fixture.harness.id)
      const capture = await waitForCapture(
        fixture.capturePath,
        (value) => Number.isInteger(value.pid)
      )
      expect(capture.cwd).toBe(fallbackRoot)

      const listResponse = await fetch(`${fixture.origin}/api/acp/sessions`)
      expect(listResponse.status).toBe(200)
      await expect(listResponse.json()).resolves.toMatchObject({
        sessions: [expect.objectContaining({ id: sessionId, projectRoot: fallbackRoot })],
      })

      const sessionResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`
      )
      expect(sessionResponse.status).toBe(200)
      await expect(sessionResponse.json()).resolves.toMatchObject({
        session: {
          id: sessionId,
          projectRoot: fallbackRoot,
          status: "active",
        },
      })

      const eventsResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`
      )
      expect(eventsResponse.status).toBe(200)
      reader = eventsResponse.body?.getReader()
      if (!reader) throw new Error("ACP event stream did not have a response body")
      const nextEvent = createEventReader(reader)
      expect(await nextEventWithin(nextEvent)).toMatchObject({
        type: "session_status",
        status: "active",
      })
    } finally {
      await reader?.cancel().catch(() => undefined)
      await sessions.shutdown()
    }
  }, 10_000)

  it("requires an active project or local workspace before starting an ACP session", async () => {
    const start = vi.fn()
    const sessions = { start, shutdown: vi.fn() } as unknown as AcpSessionManager
    const fixture = await createFixture("stream", sessions)
    setActiveProjectRoot(null)
    fixture.setLocalWorkspaceRoot(undefined)

    const response = await fetch(`${fixture.origin}/api/acp/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ harnessId: fixture.harness.id }),
    })

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      error: "Open a project before starting an ACP session",
    })
    expect(start).not.toHaveBeenCalled()
  })

  it("fails and stops an ACP child when its protocol connection closes", async () => {
    const sessions = new AcpSessionManager()
    const fixture = await createFixture("connection-close", sessions)
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let pid: number | undefined
    try {
      const sessionId = await startSession(fixture.origin, fixture.harness.id)
      const eventsResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`
      )
      reader = eventsResponse.body?.getReader()
      expect(eventsResponse.status).toBe(200)
      if (!reader) throw new Error("ACP event stream did not have a response body")
      const nextEvent = createEventReader(reader)
      expect(await nextEventWithin(nextEvent)).toMatchObject({
        type: "session_status",
        status: "active",
      })

      const capture = await waitForCapture(fixture.capturePath, (value) => Number.isInteger(value.pid))
      pid = capture.pid
      expect(isProcessTreeAlive(pid)).toBe(true)
      expect(sessions.processChildren().some((child) => child.pid === pid)).toBe(true)
      await writeFile(fixture.closeSignalPath, "close")

      expect(await nextEventWithin(nextEvent)).toMatchObject({
        type: "session_error",
        message: "ACP connection closed unexpectedly",
      })
      const snapshotResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`
      )
      await expect(snapshotResponse.json()).resolves.toMatchObject({
        session: {
          id: sessionId,
          status: "failed",
          lastError: "ACP connection closed unexpectedly",
        },
      })
      expect(await waitForChildCleanup(pid, sessions)).toEqual({ tracked: false, alive: false })
    } finally {
      await reader?.cancel().catch(() => undefined)
      await sessions.shutdown()
      if (pid !== undefined) await expectProcessTreeStopped(pid)
    }
  }, 10_000)

  it("does not expose internal ACP start errors", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-session-error-"))
    temporaryRoots.push(root)
    setActiveProjectRoot(root)

    const harness: HarnessRuntimeConfig = {
      id: "9f2ac33d-5e1b-4b24-8e99-52ae06a5d170",
      label: "Test ACP",
      command: process.execPath,
      args: [],
      cwd: null,
      enabled: true,
      env: {},
    }
    const harnessRegistry: HarnessRegistryPort = {
      list: async () => [harness],
      create: async (input) => input,
      update: async (_id, input) => input,
      setEnabled: async (_id, enabled) => ({ ...harness, enabled }),
      remove: async () => true,
      getRuntimeConfig: async () => harness,
    }
    const sessions = {
      start: async () => {
        throw new Error("Internal ACP failure at /private/path: INTERNAL_ACP_START_SENTINEL")
      },
    } as unknown as AcpSessionManager

    const fixtureServer = createServer((req, res) => {
      void handleAcpSessionRoutes(
        new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`),
        req,
        res,
        harnessRegistry,
        sessions
      )
    })
    activeServers.add(fixtureServer)
    fixtureServer.listen(0, "127.0.0.1")
    await once(fixtureServer, "listening")
    const address = fixtureServer.address()
    if (
      address === null ||
      typeof address === "string" ||
      !Number.isInteger(address.port) ||
      address.port <= 0
    ) {
      throw new Error(`Fixture server for internal ACP start error test has invalid address: ${JSON.stringify(address)}`)
    }
    const response = await fetch(`http://127.0.0.1:${address.port}/api/acp/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ harnessId: harness.id }),
    })

    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toEqual({
      error: "ACP agent could not start safely",
    })
  })

  it("streams typed output and preserves the owner and process across disconnect and project switch", async () => {
    const fixture = await createFixture("stream")
    const sessionId = await startSession(fixture.origin, fixture.harness.id)
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`
    )
    const reader = eventsResponse.body?.getReader()
    try {
      expect(eventsResponse.status).toBe(200)
      expect(eventsResponse.headers.get("content-type")).toContain("text/event-stream")
      if (!reader) throw new Error("ACP event stream did not have a response body")
      const nextEvent = createEventReader(reader)
      expect(await nextEventWithin(nextEvent)).toMatchObject({
        seq: 0,
        type: "session_status",
        status: "active",
      })

      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Say hello" }),
        }
      )
      expect(promptResponse.status).toBe(202)
      const streamed = [
        await nextEventWithin(nextEvent),
        await nextEventWithin(nextEvent),
        await nextEventWithin(nextEvent),
        await nextEventWithin(nextEvent),
      ]
      expect(streamed.map((event) => event.type)).toEqual([
        "prompt_sent",
        "agent_message_chunk",
        "agent_message_chunk",
        "prompt_completed",
      ])
      expect(streamed[0]).toMatchObject({ type: "prompt_sent", message: "Say hello" })
      expect(streamed[1]).toMatchObject({
        content: { type: "text", text: "Reply: " },
      })
      expect(streamed[2]).toMatchObject({
        content: { type: "text", text: "Say hello" },
      })
      expect(streamed.map((event) => event.seq)).toEqual([1, 2, 3, 4])
      expect(JSON.stringify(streamed)).not.toContain("FAKE_STDERR_DIAGNOSTIC")

      const capture = await readCapture(fixture.capturePath)
      expect(capture).toMatchObject({ cwd: fixture.projectRoot, prompt: "Say hello" })
      expect(Number.isInteger(capture.pid)).toBe(true)
      const pid = capture.pid

      await reader.cancel()
      expect(isProcessTreeAlive(pid)).toBe(true)
      const projectSwitchResponse = await fetch(`${fixture.origin}/api/projects/open`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: fixture.otherProjectRoot }),
      })
      expect(projectSwitchResponse.status).toBe(200)
      await expect(projectSwitchResponse.json()).resolves.toMatchObject({
        activeProject: { path: fixture.otherProjectRoot },
      })
      const snapshotResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`
      )
      expect(snapshotResponse.status).toBe(200)
      await expect(snapshotResponse.json()).resolves.toMatchObject({
        session: {
          id: sessionId,
          projectRoot: fixture.projectRoot,
          harnessLabel: "Test ACP",
          status: "active",
        },
      })
      expect(isProcessTreeAlive(pid)).toBe(true)
      const sessionsResponse = await fetch(`${fixture.origin}/api/acp/sessions`)
      await expect(sessionsResponse.json()).resolves.toMatchObject({
        sessions: [expect.objectContaining({ id: sessionId, projectRoot: fixture.projectRoot })],
      })

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`
      )
      const replayReader = replayResponse.body?.getReader()
      try {
        if (!replayReader) throw new Error("ACP replay stream did not have a response body")
        const nextReplay = createEventReader(replayReader)
        const replayed = [
          await nextEventWithin(nextReplay),
          await nextEventWithin(nextReplay),
          await nextEventWithin(nextReplay),
          await nextEventWithin(nextReplay),
          await nextEventWithin(nextReplay),
        ]
        expect(replayed.map((event) => event.seq)).toEqual([0, 1, 2, 3, 4])
        expect(replayed.map((event) => event.type)).toEqual([
          "session_status",
          "prompt_sent",
          "agent_message_chunk",
          "agent_message_chunk",
          "prompt_completed",
        ])
      } finally {
        await replayReader?.cancel()
      }

      await stopChildAndCheckExit(fixture.getSessionManager(), pid)
      // The manager's active-child snapshot must not retain an exited process.
      expect(fixture.getSessionManager().processChildren().some((child) => child.pid === pid)).toBe(false)
    } finally {
      await reader?.cancel().catch(() => undefined)
    }
  }, 10_000)
  it("records the accepted user prompt before streamed assistant output", async () => {
    const fixture = await createFixture("stream")
    const sessionId = await startSession(fixture.origin, fixture.harness.id)
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`
    )
    const reader = eventsResponse.body?.getReader()
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body")
      const nextEvent = createEventReader(reader)
      await nextEventWithin(nextEvent)
      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Show my prompt" }),
        }
      )
      expect(promptResponse.status).toBe(202)
      const events = [
        await nextEventWithin(nextEvent),
        await nextEventWithin(nextEvent),
        await nextEventWithin(nextEvent),
      ]
      const pid = (await readCapture(fixture.capturePath)).pid
      await stopChildAndCheckExit(fixture.getSessionManager(), pid)
      expect(events[0]).toMatchObject({ type: "prompt_sent", message: "Show my prompt" })
      expect(events[1].type).toBe("agent_message_chunk")
      expect(events[2].type).toBe("agent_message_chunk")
    } finally {
      await reader?.cancel().catch(() => undefined)
    }
  }, 10_000)


  it("delivers cancellation output before the prompt-cancelled event", async () => {
    const fixture = await createFixture("cancel")
    const sessionId = await startSession(fixture.origin, fixture.harness.id)
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`
    )
    const reader = eventsResponse.body?.getReader()
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body")
      const nextEvent = createEventReader(reader)
      await nextEventWithin(nextEvent)
      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Hold until cancelled" }),
        }
      )
      expect(promptResponse.status).toBe(202)
      const promptSent = await nextEventWithin(nextEvent)
      expect(promptSent).toMatchObject({ type: "prompt_sent", message: "Hold until cancelled" })
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true)
      const cancelResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/cancel`,
        { method: "POST" }
      )
      expect(cancelResponse.status).toBe(202)
      const output = await nextEventWithin(nextEvent)
      const cancelled = await nextEventWithin(nextEvent)
      expect(output).toMatchObject({
        type: "agent_message_chunk",
        content: { type: "text", text: "Drained output" },
      })
      expect(cancelled).toMatchObject({ type: "prompt_cancelled" })
      expect(cancelled.seq).toBe(output.seq + 1)
      await expect(readCapture(fixture.capturePath)).resolves.toMatchObject({
        cwd: fixture.projectRoot,
        prompt: "Hold until cancelled",
        cancelReceived: true,
      })
      const snapshotResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`
      )
      await expect(snapshotResponse.json()).resolves.toMatchObject({
        session: { status: "active", projectRoot: fixture.projectRoot },
      })
      const pid = (await readCapture(fixture.capturePath)).pid
      expect(isProcessTreeAlive(pid)).toBe(true)
      await stopChildAndCheckExit(fixture.getSessionManager(), pid)
    } finally {
      await reader?.cancel().catch(() => undefined)
    }
  }, 10_000)

  it("separates prompt rejection from partial assistant output and stderr diagnostics", async () => {
    const fixture = await createFixture("prompt-error")
    const sessionId = await startSession(fixture.origin, fixture.harness.id)
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`
    )
    const reader = eventsResponse.body?.getReader()
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body")
      const nextEvent = createEventReader(reader)
      await nextEventWithin(nextEvent)
      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Fail after partial output" }),
        }
      )
      expect(promptResponse.status).toBe(202)
      const promptSent = await nextEventWithin(nextEvent)
      const partial = await nextEventWithin(nextEvent)
      const error = await nextEventWithin(nextEvent)
      expect(promptSent).toMatchObject({ type: "prompt_sent", message: "Fail after partial output" })
      expect(partial).toMatchObject({
        type: "agent_message_chunk",
        content: { type: "text", text: "Partial before failure" },
      })
      expect(error).toMatchObject({ type: "session_error", message: "Internal error" })
      expect(JSON.stringify([partial, error])).not.toContain("FAKE_STDERR_DIAGNOSTIC")
      const snapshotResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`
      )
      await expect(snapshotResponse.json()).resolves.toMatchObject({
        session: { status: "active", projectRoot: fixture.projectRoot },
      })
      const pid = (await readCapture(fixture.capturePath)).pid
      expect(isProcessTreeAlive(pid)).toBe(true)
      await stopChildAndCheckExit(fixture.getSessionManager(), pid)
    } finally {
      await reader?.cancel().catch(() => undefined)
    }
  }, 10_000)
  it("keeps a permission request pending across SSE disconnect and forwards the selected option", async () => {
    const fixture = await createFixture("permission")
    const sessionId = await startSession(fixture.origin, fixture.harness.id)
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`
    )
    const reader = eventsResponse.body?.getReader()
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body")
      const nextEvent = createEventReader(reader)
      expect(await nextEventWithin(nextEvent)).toMatchObject({
        type: "session_status",
        status: "active",
      })

      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Request permission to read a file" }),
        }
      )
      expect(promptResponse.status).toBe(202)
      expect(await nextEventWithin(nextEvent)).toMatchObject({
        type: "prompt_sent",
        message: "Request permission to read a file",
      })
      const permissionRequest = await nextEventWithin(nextEvent)
      expect(permissionRequest).toMatchObject({
        type: "permission_request",
        requestId: expect.any(String),
        title: "Read a protected file",
        toolCall: {
          toolCallId: "permission-tool-call",
          title: "Read a protected file",
          kind: "read",
          status: "pending",
          rawInput: { path: "secrets.txt" },
        },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
        ],
      })
      const requestId = permissionRequest.requestId as string
      await waitForCapture(fixture.capturePath, (capture) => capture.permissionPending === true)

      await reader.cancel()
      await delay(100)
      const afterDisconnect = await readCapture(fixture.capturePath)
      expect(afterDisconnect.permissionPending).toBe(true)
      expect(afterDisconnect).not.toHaveProperty("permissionResponse")

      const decisionResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ optionId: "allow-once" }),
        }
      )
      expect(decisionResponse.status).toBe(202)

      const resolvedCapture = await waitForCapture(
        fixture.capturePath,
        (capture) => capture.permissionResponse !== undefined
      )
      expect(resolvedCapture).toMatchObject({
        permissionPending: false,
        permissionResponse: {
          outcome: { outcome: "selected", optionId: "allow-once" },
        },
      })

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`
      )
      expect(replayResponse.status).toBe(200)
      const replayReader = replayResponse.body?.getReader()
      try {
        if (!replayReader) throw new Error("ACP replay stream did not have a response body")
        const nextReplay = createEventReader(replayReader)
        const replayed = []
        for (let index = 0; index < 6; index += 1) {
          replayed.push(await nextEventWithin(nextReplay))
        }
        expect(replayed.map((event) => event.type)).toEqual([
          "session_status",
          "prompt_sent",
          "permission_request",
          "permission_resolved",
          "tool_call_update",
          "prompt_completed",
        ])
        expect(replayed[3]).toMatchObject({
          type: "permission_resolved",
          requestId,
        })
        expect(replayed[4]).toMatchObject({
          type: "tool_call_update",
          toolCallId: "permission-tool-call",
          status: "completed",
        })
        expect(replayed[5]).toMatchObject({
          type: "prompt_completed",
          stopReason: "end_turn",
        })
      } finally {
        await replayReader?.cancel()
      }
    } finally {
      await reader?.cancel().catch(() => undefined)
    }
  }, 10_000)

  it("cancels an unanswered permission request after its bounded timeout", async () => {
    const permissionManager = new AcpSessionManager({ permissionTimeoutMs: 250 })
    const fixture = await createFixture("permission", permissionManager)
    const sessionId = await startSession(fixture.origin, fixture.harness.id)
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`
    )
    const reader = eventsResponse.body?.getReader()
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body")
      const nextEvent = createEventReader(reader)
      await nextEventWithin(nextEvent)
      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Wait for a permission decision" }),
        }
      )
      expect(promptResponse.status).toBe(202)
      expect(await nextEventWithin(nextEvent)).toMatchObject({ type: "prompt_sent" })
      const permissionRequest = await nextEventWithin(nextEvent)
      expect(permissionRequest).toMatchObject({ type: "permission_request" })
      await waitForCapture(fixture.capturePath, (capture) => capture.permissionPending === true)

      await reader.cancel()
      const resolvedCapture = await waitForCapture(
        fixture.capturePath,
        (capture) => capture.permissionResponse !== undefined
      )
      expect(resolvedCapture).toMatchObject({
        permissionPending: false,
        permissionResponse: { outcome: { outcome: "cancelled" } },
      })

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`
      )
      expect(replayResponse.status).toBe(200)
      const replayReader = replayResponse.body?.getReader()
      try {
        if (!replayReader) throw new Error("ACP replay stream did not have a response body")
        const nextReplay = createEventReader(replayReader)
        const replayed = []
        for (let index = 0; index < 6; index += 1) {
          replayed.push(await nextEventWithin(nextReplay))
        }
        expect(replayed.map((event) => event.type)).toEqual([
          "session_status",
          "prompt_sent",
          "permission_request",
          "permission_resolved",
          "tool_call_update",
          "prompt_completed",
        ])
        expect(replayed[4]).toMatchObject({
          type: "tool_call_update",
          toolCallId: "permission-tool-call",
          status: "failed",
        })
        expect(replayed[5]).toMatchObject({
          type: "prompt_completed",
          stopReason: "end_turn",
        })
      } finally {
        await replayReader?.cancel()
      }
    } finally {
      await reader?.cancel().catch(() => undefined)
      await permissionManager.shutdown()
    }
  }, 10_000)

  it("restores session metadata and prior events from project user data after restart", async () => {
    const previousXdgDataHome = process.env.XDG_DATA_HOME
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-user-data-"))
    temporaryRoots.push(userDataHome)
    process.env.XDG_DATA_HOME = userDataHome

    const firstManager = new AcpSessionManager()
    const restartedManager = new AcpSessionManager()
    try {
      const fixture = await createFixture("stream", firstManager)
      const sessionId = await startSession(fixture.origin, fixture.harness.id)
      const eventsResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`
      )
      const reader = eventsResponse.body?.getReader()
      try {
        expect(eventsResponse.status).toBe(200)
        if (!reader) throw new Error("ACP event stream did not have a response body")
        const nextEvent = createEventReader(reader)
        expect(await nextEventWithin(nextEvent)).toMatchObject({
          seq: 0,
          type: "session_status",
          status: "active",
        })

        const promptResponse = await fetch(
          `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message: "Say hello" }),
          }
        )
        expect(promptResponse.status).toBe(202)
        const promptedEvents = [
          await nextEventWithin(nextEvent),
          await nextEventWithin(nextEvent),
          await nextEventWithin(nextEvent),
          await nextEventWithin(nextEvent),
        ]
        expect(promptedEvents.map((event) => event.type)).toEqual([
          "prompt_sent",
          "agent_message_chunk",
          "agent_message_chunk",
          "prompt_completed",
        ])
      } finally {
        await reader?.cancel()
      }

      await firstManager.shutdown()
      fixture.setSessionManager(restartedManager)
      setActiveProjectRoot(fixture.projectRoot)

      const sessionsResponse = await fetch(`${fixture.origin}/api/acp/sessions`)
      const sessionsPayload = (await sessionsResponse.json()) as {
        sessions: Array<Record<string, unknown>>
      }
      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`
      )
      let replayedEvents: Array<{ seq: number; type: string; [key: string]: unknown }> = []
      let replayError: Record<string, unknown> | null = null
      if (replayResponse.status === 200) {
        const replayReader = replayResponse.body?.getReader()
        try {
          if (!replayReader) throw new Error("ACP replay stream did not have a response body")
          const nextReplay = createEventReader(replayReader)
          replayedEvents = [await nextEventWithin(nextReplay), await nextEventWithin(nextReplay)]
        } finally {
          await replayReader?.cancel()
        }
      } else {
        replayError = (await replayResponse.json()) as Record<string, unknown>
      }

      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot)
      const persistedContents = (await readFilesRecursively(projectDataDirectory)).join("\n")
      expect(sessionsResponse.status).toBe(200)
      expect({
        sessions: sessionsPayload.sessions,
        replayStatus: replayResponse.status,
        replayedEvents,
      }).toEqual({
        sessions: expect.arrayContaining([
          expect.objectContaining({
            id: sessionId,
            harnessId: fixture.harness.id,
            harnessLabel: "Test ACP",
            projectRoot: fixture.projectRoot,
          }),
        ]),
        replayStatus: 200,
        replayedEvents: expect.arrayContaining([
          expect.objectContaining({ seq: 0, type: "session_status", status: "active" }),
          expect.objectContaining({ seq: 1, type: "prompt_sent", message: "Say hello" }),
        ]),
      })
      expect(path.dirname(path.dirname(projectDataDirectory))).toBe(
        path.join(userDataHome, "bmad-ui")
      )
      expect(persistedContents).toContain(sessionId)
      expect(persistedContents).toContain("prompt_sent")
      expect(persistedContents).toContain("Say hello")
      expect(await readdir(fixture.projectRoot)).toEqual([])
    } finally {
      await Promise.all([firstManager.shutdown(), restartedManager.shutdown()])
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = previousXdgDataHome
    }
  }, 10_000)

  it("does not leak configured env secrets from child stderr into logs, state, or browser responses", async () => {
    const secret = "split-secret-value-ABC123"
    const fixture = await createFixture("stream", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    })
    const sessionId = await startSession(fixture.origin, fixture.harness.id)
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`
    )
    const reader = eventsResponse.body?.getReader()
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body")
      const nextEvent = createEventReader(reader)
      await nextEventWithin(nextEvent)
      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Trigger stderr diagnostics" }),
        }
      )
      expect(promptResponse.status).toBe(202)
      const promptSent = await nextEventWithin(nextEvent)
      expect(promptSent).toMatchObject({ type: "prompt_sent" })
      let promptCompleted: { seq: number; type: string; [key: string]: unknown } | undefined
      while (true) {
        const streamedEvent = await nextEventWithin(nextEvent)
        if (streamedEvent.type === "prompt_completed") {
          promptCompleted = streamedEvent
          break
        }
        expect(streamedEvent.type).toBe("agent_message_chunk")
      }
      expect(promptCompleted).toMatchObject({ type: "prompt_completed" })
      await delay(100)

      const pid = (await readCapture(fixture.capturePath)).pid
      process.kill(pid, "SIGKILL")
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline) {
        const snapshotResponse = await fetch(
          `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`
        )
        if (snapshotResponse.status === 200) {
          const payload = (await snapshotResponse.json()) as { session: { status: string } }
          if (payload.session.status === "failed") break
        }
        await delay(25)
      }

      const snapshotResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`
      )
      expect(snapshotResponse.status).toBe(200)
      const snapshot = (await snapshotResponse.json()) as {
        session: { status: string; lastError: string | null; stderrLogPath: string }
      }
      expect(snapshot.session.status).toBe("failed")
      expect(JSON.stringify(snapshot)).not.toContain(secret)
      if (snapshot.session.lastError !== null) {
        expect(snapshot.session.lastError).not.toContain(secret)
        if (snapshot.session.lastError.includes("FAKE_STDERR_DIAGNOSTIC")) {
          expect(snapshot.session.lastError).toContain("[REDACTED]")
        }
      }

      const persistedStderr = await readFile(snapshot.session.stderrLogPath, "utf8")
      expect(persistedStderr).not.toContain(secret)
      expect(persistedStderr).toContain("FAKE_STDERR_DIAGNOSTIC")
      expect(persistedStderr).toContain("[REDACTED]")

      const sessionDataDirectory = path.join(resolveProjectDataDirectory(fixture.projectRoot), "agents", "acp-sessions", sessionId)
      const persistedEventFiles = await readFilesRecursively(sessionDataDirectory)
      const persistedEvents = persistedEventFiles.join("\n")
      expect(persistedEvents).not.toContain(secret)
      expect(persistedEvents).toContain("session_error")
      if (persistedEvents.includes("FAKE_STDERR_DIAGNOSTIC")) {
        expect(persistedEvents).toContain("[REDACTED]")
      }

      const streamedAfterKill: Array<{ seq: number; type: string; [key: string]: unknown }> = []
      while (true) {
        try {
          const streamedEvent = await nextEventWithin(nextEvent)
          streamedAfterKill.push(streamedEvent)
          if (streamedEvent.type === "session_closed") break
        } catch (error) {
          if (!(error instanceof Error && error.message === "ACP event stream ended before the expected event arrived")) {
            throw error
          }
          break
        }
      }
      expect(JSON.stringify(streamedAfterKill)).not.toContain(secret)

      const allPersisted = await readFilesRecursively(path.dirname(snapshot.session.stderrLogPath))
      for (const content of allPersisted) {
        expect(content).not.toContain(secret)
      }
    } finally {
      await reader?.cancel().catch(() => undefined)
    }
  }, 10_000)

})
