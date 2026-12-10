/*
This Oracle exercises one ACP permission request through the public ACP session
routes, SSE stream, and replay endpoint. Its small state model is based on ACP v1
Tool Calls and the accepted PR #22 lifecycle behavior; it does not inspect the
manager's private pending-permission map.

Generated histories offer 2–4 distinct IDs, include 0–2 SSE disconnect/reconnect
interruptions, and have exactly one accepted terminal action. Constructed cases
force reconnect-then-select, invalid-option-then-valid, duplicate resolution,
explicit cancellation, timeout, and session shutdown. This is bounded evidence
for these laws, not a proof or live-agent integration test.
*/
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import fc from "fast-check"
import { differs, oracleProperty, pass } from "@tanstack/oracles"
import { AcpSessionManager } from "../../scripts/server/acp-session-manager.ts"
import type { HarnessRuntimeConfig } from "../../scripts/server/harness-registry.ts"
import { setActiveProjectRoot } from "../../scripts/server/project-context.ts"
import { fakeAcpAgentScript, type FakeAgentCapture } from "../../scripts/server/runtime/acp-test-agent.ts"
import { handleAcpSessionRoutes } from "../../scripts/server/routes/acp-sessions.ts"
import type { HarnessRegistryPort } from "../../scripts/server/routes/harnesses.ts"

const permissionLifecycleLaw =
  "A single permission request remains pending through SSE reconnects, accepts only one offered option or settles as cancelled, and emits one matching resolution"
const unofferedOptionId = "__not_offered__"
// Exercise the real manager timer across the HTTP server and spawned ACP client boundary.
const permissionTimeoutMs = 250
const setupWaitMs = 5_000
const terminalWaitMs = 1_500

type PermissionOutcome =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" }

type TerminalKind = "select" | "cancel" | "timeout" | "shutdown"
type TerminalAction =
  | { type: "terminal"; kind: "select"; optionId: string }
  | { type: "terminal"; kind: "cancel" }
  | { type: "terminal"; kind: "timeout" }
  | { type: "terminal"; kind: "shutdown" }
type PermissionAction =
  | { type: "disconnect-reconnect" }
  | { type: "invalid-option"; optionId: string }
  | TerminalAction
  | { type: "duplicate-resolution"; optionId: string }
type HistoryScenario =
  | "valid"
  | "reconnect-then-select"
  | "invalid-option-then-valid"
  | "duplicate-resolution"
  | "explicit-cancellation"
  | "timeout"
  | "session-shutdown"
type PermissionHistory = {
  optionNumbers: number[]
  disconnectCount: number
  terminalKind: TerminalKind
  selectedIndex: number
  scenario: HistoryScenario
}
type SseEvent = { seq?: number; type: string; [key: string]: unknown }
type ExpectedLifecycle = {
  sessionStatusEventType: string | null
  sessionStatus: string | null
  promptStatus: number | null
  promptSentEventType: string | null
  permissionRequestEventType: string | null
  permissionRequestIdIsValid: boolean
  permissionRequestOptionIds: string[]
  pendingBeforeTerminal: boolean
  reconnects: Array<{
    eventTypes: string[]
    requestIdMatches: boolean
    optionIds: string[]
    pending: boolean
  }>
  invalidAttempts: Array<{ status: number; pending: boolean; outcome: PermissionOutcome | null }>
  terminalStatus: number | null
  duplicateStatuses: number[]
  permissionPendingAfterTerminal: boolean | null
  agentOutcome: PermissionOutcome | null
  replayedPermissionRequestCount: number
  resolvedEvents: Array<{ requestIdMatches: boolean; outcome: PermissionOutcome | null }>
}

type ModelState = { kind: "pending" } | { kind: "settled"; outcome: PermissionOutcome }

const optionNumbersArbitrary = fc.uniqueArray(fc.integer({ min: 0, max: 1_000_000 }), {
  minLength: 2,
  maxLength: 4,
})
const constructedScenarios: readonly Exclude<HistoryScenario, "valid">[] = [
  "reconnect-then-select",
  "invalid-option-then-valid",
  "duplicate-resolution",
  "explicit-cancellation",
  "timeout",
  "session-shutdown",
]

const generatedHistories: fc.Arbitrary<PermissionHistory> = fc.record({
  optionNumbers: optionNumbersArbitrary,
  disconnectCount: fc.integer({ min: 0, max: 2 }),
  terminalKind: fc.constantFrom<TerminalKind>("select", "cancel", "timeout", "shutdown"),
  selectedIndex: fc.nat({ max: 3 }),
  scenario: fc.oneof(
    { weight: 8, arbitrary: fc.constant("valid") },
    { weight: 1, arbitrary: fc.constantFrom(...constructedScenarios) }
  ),
})

function optionIdsOf(history: PermissionHistory): string[] {
  return history.optionNumbers.map((number) => `permission-option-${number}`)
}

function selectedTerminal(optionId: string): TerminalAction {
  return { type: "terminal", kind: "select", optionId }
}

function actionsOf(
  history: PermissionHistory,
  optionIds = optionIdsOf(history)
): PermissionAction[] {
  const selectedOption = optionIds[history.selectedIndex % optionIds.length]!
  const firstOption = optionIds[0]!
  const terminal: TerminalAction =
    history.terminalKind === "select"
      ? selectedTerminal(selectedOption)
      : { type: "terminal", kind: history.terminalKind }

  switch (history.scenario) {
    case "valid":
      return [
        ...Array.from(
          { length: history.disconnectCount },
          (): PermissionAction => ({ type: "disconnect-reconnect" })
        ),
        terminal,
      ]
    case "reconnect-then-select":
      return [{ type: "disconnect-reconnect" }, selectedTerminal(firstOption)]
    case "invalid-option-then-valid":
      return [
        { type: "invalid-option", optionId: unofferedOptionId },
        selectedTerminal(firstOption),
      ]
    case "duplicate-resolution":
      return [
        selectedTerminal(firstOption),
        { type: "duplicate-resolution", optionId: firstOption },
      ]
    case "explicit-cancellation":
      return [{ type: "terminal", kind: "cancel" }]
    case "timeout":
      return [
        { type: "disconnect-reconnect" },
        { type: "terminal", kind: "timeout" },
      ]
    case "session-shutdown":
      return [{ type: "terminal", kind: "shutdown" }]
    default:
      throw new Error(`Unknown permission history scenario: ${history.scenario}`)
  }
}

function constructedHistory(
  base: PermissionHistory,
  scenario: Exclude<HistoryScenario, "valid">,
  changes: Partial<Omit<PermissionHistory, "scenario">> = {}
): PermissionHistory {
  return { ...base, ...changes, scenario }
}

function terminalOf(actions: readonly PermissionAction[]): TerminalAction {
  const terminal = actions.find((action): action is TerminalAction => action.type === "terminal")
  if (!terminal) throw new Error("Permission history has no terminal action")
  return terminal
}


function model(history: PermissionHistory): ExpectedLifecycle {
  const optionIds = optionIdsOf(history)
  const actions = actionsOf(history, optionIds)
  const offered = new Set(optionIds)
  let state: ModelState = { kind: "pending" }
  let terminalCount = 0
  const reconnects: ExpectedLifecycle["reconnects"] = []
  const invalidAttempts: ExpectedLifecycle["invalidAttempts"] = []
  const duplicateStatuses: number[] = []

  for (const action of actions) {
    if (action.type === "disconnect-reconnect") {
      if (state.kind !== "pending") throw new Error("A reconnect must precede the terminal action")
      reconnects.push({
        eventTypes: ["session_status", "prompt_sent", "permission_request"],
        requestIdMatches: true,
        optionIds,
        pending: true,
      })
      continue
    }

    if (action.type === "invalid-option") {
      if (state.kind !== "pending" || offered.has(action.optionId)) {
        throw new Error("The invalid option action must use an unoffered ID while pending")
      }
      invalidAttempts.push({ status: 400, pending: true, outcome: null })
      continue
    }

    if (action.type === "terminal") {
      if (state.kind !== "pending") throw new Error("A permission request may settle only once")
      terminalCount += 1
      if (action.kind === "select") {
        if (!offered.has(action.optionId)) throw new Error("A selected option must have been offered")
        state = { kind: "settled", outcome: { outcome: "selected", optionId: action.optionId } }
      } else {
        state = { kind: "settled", outcome: { outcome: "cancelled" } }
      }
      continue
    }

    if (state.kind !== "settled") {
      throw new Error("A duplicate resolution attempt must follow the terminal action")
    }
    if (!offered.has(action.optionId)) {
      throw new Error("The duplicate attempt uses the already selected offered option")
    }
    duplicateStatuses.push(404)
  }

  if (terminalCount !== 1 || state.kind !== "settled") {
    throw new Error("A permission history must have exactly one terminal action")
  }

  const terminal = terminalOf(actions)
  return {
    sessionStatusEventType: "session_status",
    sessionStatus: "active",
    promptStatus: 202,
    promptSentEventType: "prompt_sent",
    permissionRequestEventType: "permission_request",
    permissionRequestIdIsValid: true,
    permissionRequestOptionIds: optionIds,
    pendingBeforeTerminal: true,
    reconnects,
    invalidAttempts,
    terminalStatus: terminal.kind === "select" || terminal.kind === "cancel" ? 202 : null,
    duplicateStatuses,
    permissionPendingAfterTerminal: false,
    agentOutcome: state.outcome,
    replayedPermissionRequestCount: 1,
    resolvedEvents: [{ requestIdMatches: true, outcome: state.outcome }],
  }
}

function reached(history: PermissionHistory): Iterable<string> {
  const states = new Set<string>(["permission-request-pending"])
  for (const action of actionsOf(history)) {
    if (action.type === "disconnect-reconnect") states.add("disconnect-reconnect")
    if (action.type === "invalid-option") states.add("invalid-option-rejected")
    if (action.type === "duplicate-resolution") states.add("duplicate-resolution-rejected")
    if (action.type === "terminal") {
      if (action.kind === "select") states.add("selected-option")
      if (action.kind === "cancel") states.add("cancelled")
      if (action.kind === "timeout") states.add("timed-out")
      if (action.kind === "shutdown") states.add("session-shutdown")
    }
  }
  return states
}

function optionIdsFrom(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((option) => {
    if (!option || typeof option !== "object") return []
    const optionId = (option as Record<string, unknown>).optionId
    return typeof optionId === "string" ? [optionId] : []
  })
}

function normalizedOutcome(value: unknown): PermissionOutcome | null {
  if (!value || typeof value !== "object") return null
  const record = value as Record<string, unknown>
  if (record.outcome === "cancelled") return { outcome: "cancelled" }
  if (record.outcome === "selected" && typeof record.optionId === "string") {
    return { outcome: "selected", optionId: record.optionId }
  }
  return null
}

function isSettled(capture: FakeAgentCapture | null): boolean {
  return capture?.permissionPending === false && capture.permissionResponse !== undefined
}

async function readCapture(capturePath: string): Promise<FakeAgentCapture | null> {
  try {
    return JSON.parse(await readFile(capturePath, "utf8")) as FakeAgentCapture
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || error instanceof SyntaxError) return null
    throw error
  }
}

async function waitForCapture(
  capturePath: string,
  predicate: (capture: FakeAgentCapture | null) => boolean,
  timeoutMs: number
): Promise<FakeAgentCapture | null> {
  const deadline = Date.now() + timeoutMs
  let capture = await readCapture(capturePath)
  while (Date.now() < deadline) {
    if (predicate(capture)) return capture
    await new Promise((resolve) => setTimeout(resolve, 20))
    capture = await readCapture(capturePath)
  }
  return capture
}

function createEventReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder()
  let buffer = ""
  function parseFrame(frame: string): SseEvent | null {
    const data = frame
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trimStart())
      .join("\n")
    return data ? (JSON.parse(data) as SseEvent) : null
  }
  function takeFrame(): { complete: boolean; event: SseEvent | null } {
    const separator = buffer.indexOf("\n\n")
    if (separator === -1) return { complete: false, event: null }
    const frame = buffer.slice(0, separator)
    buffer = buffer.slice(separator + 2)
    return { complete: true, event: parseFrame(frame) }
  }
  async function nextEvent(): Promise<SseEvent> {
    while (true) {
      const parsed = takeFrame()
      if (parsed.complete) {
        if (parsed.event) return parsed.event
        continue
      }
      const { done, value } = await reader.read()
      if (done) throw new Error("ACP event stream ended before the expected event arrived")
      buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n")
    }
  }
  async function readAllEvents(): Promise<SseEvent[]> {
    const events: SseEvent[] = []
    while (true) {
      const parsed = takeFrame()
      if (parsed.complete) {
        if (parsed.event) events.push(parsed.event)
        continue
      }
      const { done, value } = await reader.read()
      if (done) {
        buffer += decoder.decode()
        if (buffer) {
          const event = parseFrame(buffer)
          if (event) events.push(event)
          buffer = ""
        }
        return events
      }
      buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n")
    }
  }
  return { nextEvent, readAllEvents }
}

async function nextEventWithin(nextEvent: () => Promise<SseEvent>, timeoutMs = setupWaitMs) {
  const { promise: timeout, reject } = Promise.withResolvers<never>()
  const timer = setTimeout(() => reject(new Error("Timed out waiting for an ACP event")), timeoutMs)
  try {
    return await Promise.race([nextEvent(), timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function openEvents(origin: string, sessionId: string) {
  const response = await fetch(`${origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`)
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel()
    throw new Error(`ACP events endpoint returned ${response.status}`)
  }
  const reader = response.body.getReader()
  return { reader, ...createEventReader(reader) }
}


async function postJson(url: string, body: unknown): Promise<number> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  await response.text()
  return response.status
}

async function createFixture(optionIds: string[], terminal: TerminalAction) {
  const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-permission-oracle-"))
  const projectRoot = path.join(root, "project")
  const capturePath = path.join(root, "agent-capture.json")
  await mkdir(projectRoot, { recursive: true })
  const manager = new AcpSessionManager({
    permissionTimeoutMs: terminal.kind === "timeout" ? permissionTimeoutMs : 15_000,
  })
  const harness: HarnessRuntimeConfig = {
    id: "9f2ac33d-5e1b-4b24-8e99-52ae06a5d170",
    label: "Permission Oracle ACP",
    command: process.execPath,
    args: ["--input-type=module", "-e", fakeAcpAgentScript(capturePath, "permission", optionIds)],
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
    getRuntimeConfig: async (id) => {
      if (id !== harness.id) throw new Error("Harness not found")
      return harness
    },
  }

  setActiveProjectRoot(projectRoot)
  const server: Server = createServer((req, res) => {
    const host = typeof req.headers.host === "string" ? req.headers.host : "127.0.0.1"
    const requestUrl = new URL(req.url ?? "/", `http://${host}`)
    void handleAcpSessionRoutes(requestUrl, req, res, harnessRegistry, manager).then((matched) => {
      if (!matched) {
        res.writeHead(404)
        res.end()
      }
    }).catch(() => {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "ACP test route failed" }))
    })
  })

  try {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string" || address.port <= 0) {
      throw new Error("Permission Oracle fixture failed to bind an HTTP port")
    }
    return {
      origin: `http://127.0.0.1:${address.port}`,
      capturePath,
      harness,
      manager,
      async dispose() {
        await manager.shutdown()
        setActiveProjectRoot(null)
        if (server.listening) {
          server.closeAllConnections()
          await new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()))
          })
        }
        await rm(root, { recursive: true, force: true })
      },
    }
  } catch (error) {
    await manager.shutdown()
    setActiveProjectRoot(null)
    server.closeAllConnections()
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

async function startSession(origin: string, harnessId: string): Promise<string> {
  const response = await fetch(`${origin}/api/acp/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ harnessId }),
  })
  const payload = (await response.json()) as { sessionId?: unknown }
  if (response.status !== 201 || typeof payload.sessionId !== "string") {
    throw new Error(`ACP session start returned ${response.status}`)
  }
  return payload.sessionId
}

async function drive(history: PermissionHistory): Promise<ExpectedLifecycle> {
  const optionIds = optionIdsOf(history)
  const actions = actionsOf(history, optionIds)
  const fixture = await createFixture(optionIds, terminalOf(actions))
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = []
  try {
    const sessionId = await startSession(fixture.origin, fixture.harness.id)
    const initialStream = await openEvents(fixture.origin, sessionId)
    readers.push(initialStream.reader)
    const initialStatus = await nextEventWithin(initialStream.nextEvent)
    const promptStatus = await postJson(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
      { message: "Check permission lifecycle" }
    )
    const promptSent = await nextEventWithin(initialStream.nextEvent)
    const permissionRequest = await nextEventWithin(initialStream.nextEvent)
    const requestId = typeof permissionRequest.requestId === "string" ? permissionRequest.requestId : null

    const initialCapture = await waitForCapture(
      fixture.capturePath,
      (capture) => capture?.permissionPending === true,
      setupWaitMs
    )
    if (!initialCapture?.permissionPending) {
      throw new Error("Fake ACP agent did not expose a pending permission request")
    }

    const reconnects: ExpectedLifecycle["reconnects"] = []
    const invalidAttempts: ExpectedLifecycle["invalidAttempts"] = []
    const duplicateStatuses: number[] = []
    let activeReader = initialStream.reader
    let activeNextEvent = initialStream.nextEvent
    let terminalStatus: number | null = null
    let shutdownTerminal = false
    const finalReplay = await openEvents(fixture.origin, sessionId)
    readers.push(finalReplay.reader)
    for (const action of actions) {
      if (action.type === "disconnect-reconnect") {
        await activeReader.cancel().catch(() => undefined)
        const replay = await openEvents(fixture.origin, sessionId)
        readers.push(replay.reader)
        const replayed = [
          await nextEventWithin(replay.nextEvent),
          await nextEventWithin(replay.nextEvent),
          await nextEventWithin(replay.nextEvent),
        ]
        const replayedRequest = replayed.find((event) => event.type === "permission_request")
        const pending = (await readCapture(fixture.capturePath))?.permissionPending === true
        reconnects.push({
          eventTypes: replayed.map((event) => event.type),
          requestIdMatches:
            requestId !== null && replayedRequest?.requestId === requestId,
          optionIds: optionIdsFrom(replayedRequest?.options),
          pending,
        })
        activeReader = replay.reader
        activeNextEvent = replay.nextEvent
        continue
      }

      if (action.type === "invalid-option") {
        const status = await postJson(
          `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId ?? "")}`,
          { optionId: action.optionId }
        )
        const capture = await readCapture(fixture.capturePath)
        invalidAttempts.push({
          status,
          pending: capture?.permissionPending === true,
          outcome: normalizedOutcome(capture?.permissionResponse?.outcome),
        })
        continue
      }

      if (action.type === "duplicate-resolution") {
        const status = await postJson(
          `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId ?? "")}`,
          { optionId: action.optionId }
        )
        duplicateStatuses.push(status)
        continue
      }

      if (action.kind === "select" || action.kind === "cancel") {
        terminalStatus = await postJson(
          `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId ?? "")}`,
          action.kind === "select" ? { optionId: action.optionId } : { outcome: "cancelled" }
        )
        await waitForCapture(fixture.capturePath, isSettled, terminalWaitMs)
      } else if (action.kind === "timeout") {
        await waitForCapture(fixture.capturePath, isSettled, terminalWaitMs)
      } else {
        shutdownTerminal = true
      }
    }

    await activeReader.cancel().catch(() => undefined)
    await fixture.manager.shutdown()
    if (shutdownTerminal) {
      await waitForCapture(fixture.capturePath, isSettled, terminalWaitMs)
    }
    const currentCapture = await readCapture(fixture.capturePath)
    const replayEvents = await finalReplay.readAllEvents()
    const actual: ExpectedLifecycle = {
      sessionStatusEventType: initialStatus.type,
      sessionStatus: typeof initialStatus.status === "string" ? initialStatus.status : null,
      promptStatus,
      promptSentEventType: promptSent.type,
      permissionRequestEventType: permissionRequest.type,
      permissionRequestIdIsValid: requestId !== null && requestId.length > 0,
      permissionRequestOptionIds: optionIdsFrom(permissionRequest.options),
      pendingBeforeTerminal: initialCapture.permissionPending === true,
      reconnects,
      invalidAttempts,
      terminalStatus,
      duplicateStatuses,
      permissionPendingAfterTerminal:
        typeof currentCapture?.permissionPending === "boolean" ? currentCapture.permissionPending : null,
      agentOutcome: normalizedOutcome(currentCapture?.permissionResponse?.outcome),
      replayedPermissionRequestCount: replayEvents.filter((event) => event.type === "permission_request").length,
      resolvedEvents: replayEvents
        .filter((event) => event.type === "permission_resolved")
        .map((event) => ({
          requestIdMatches: requestId !== null && event.requestId === requestId,
          outcome: normalizedOutcome(event.outcome),
        }))

    }
    return actual
  } finally {
    await Promise.all(readers.map((reader) => reader.cancel().catch(() => undefined)))
    await fixture.dispose()
  }
}

function corruptLifecycle(
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  patch: Partial<ExpectedLifecycle>
): ReadonlyArray<{ checkpoint: string; value: unknown }> | undefined {
  let changed = false
  const corrupted = trace.map((observation) => {
    if (observation.checkpoint !== "lifecycle" || !observation.value || typeof observation.value !== "object") {
      return observation
    }
    changed = true
    return {
      ...observation,
      value: { ...(observation.value as ExpectedLifecycle), ...patch },
    }
  })
  return changed ? corrupted : undefined
}

oracleProperty<PermissionHistory, ExpectedLifecycle>({
  id: "acp-permission/single-request-lifecycle",
  owns: [
    "scripts/server/acp-session-manager.ts#AcpSessionManager.handlePermissionRequest",
    "scripts/server/acp-session-manager.ts#AcpSessionManager.resolvePermission",
    "scripts/server/acp-session-manager.ts#AcpSessionManager.cancelPendingPermissions",
    "scripts/server/routes/acp-sessions.ts#handleAcpSessionRoutes",
  ],
  law: {
    statement:
      "A permission request remains pending across SSE disconnect/reconnect; a selected outcome names an offered optionId; invalid and duplicate decisions do not settle it twice; valid selection, cancellation, timeout, or session shutdown produces exactly one matching terminal resolution.",
    authority:
      "ACP v1 Tool Calls (https://agentclientprotocol.com/protocol/v1/tool-calls): a selected outcome uses an offered optionId and prompt cancellation returns cancelled. PR #22 accepted behavior: permission remains pending across SSE disconnect and resolves on valid decision or cancellation, timeout, or teardown.",
    limits:
      "This covers a single active session and one permission request with 2–4 distinct option IDs, 0–2 SSE interruptions, and one accepted terminal action. It observes route HTTP statuses, permission SSE/replay events, and the fake agent's pending/outcome capture. It does not prove correctness, exercise a live ACP agent, cover concurrent requests/sessions, or establish behavior outside the generated histories and constructed cases.",
  },
  histories: {
    arbitrary: generatedHistories,
    runs: 8,
    fixedSeeds: [1776],
    states: [
      "permission-request-pending",
      "disconnect-reconnect",
      "invalid-option-rejected",
      "selected-option",
      "duplicate-resolution-rejected",
      "cancelled",
      "timed-out",
      "session-shutdown",
    ],
    constructed: [
      {
        name: "reconnect-then-select",
        enters: ["permission-request-pending", "disconnect-reconnect", "selected-option"],
        build: (base: PermissionHistory) =>
          constructedHistory(base, "reconnect-then-select", {
            disconnectCount: 1,
            terminalKind: "select",
            selectedIndex: 0,
          }),
      },
      {
        name: "invalid-option-then-valid",
        enters: ["permission-request-pending", "invalid-option-rejected", "selected-option"],
        build: (base: PermissionHistory) =>
          constructedHistory(base, "invalid-option-then-valid", {
            terminalKind: "select",
            selectedIndex: 0,
          }),
      },
      {
        name: "duplicate-resolution",
        enters: [
          "permission-request-pending",
          "selected-option",
          "duplicate-resolution-rejected",
        ],
        build: (base: PermissionHistory) =>
          constructedHistory(base, "duplicate-resolution", {
            terminalKind: "select",
            selectedIndex: 0,
          }),
      },
      {
        name: "explicit-cancellation",
        enters: ["permission-request-pending", "cancelled"],
        build: (base: PermissionHistory) =>
          constructedHistory(base, "explicit-cancellation", {
            terminalKind: "cancel",
            selectedIndex: 0,
          }),
      },
      {
        name: "timeout",
        enters: ["permission-request-pending", "disconnect-reconnect", "timed-out"],
        build: (base: PermissionHistory) =>
          constructedHistory(base, "timeout", {
            disconnectCount: 1,
            terminalKind: "timeout",
            selectedIndex: 0,
          }),
      },
      {
        name: "session-shutdown",
        enters: ["permission-request-pending", "session-shutdown"],
        build: (base: PermissionHistory) =>
          constructedHistory(base, "session-shutdown", {
            terminalKind: "shutdown",
            selectedIndex: 0,
          }),
      },
    ],
  },
  model,
  reached,
  driver: async (history, observe) => {
    observe("lifecycle", await drive(history))
  },
  check: (_history, observations, expected) => {
    const actual = observations.find(({ checkpoint }) => checkpoint === "lifecycle")?.value
    return differs("lifecycle", permissionLifecycleLaw, actual, expected) ?? pass
  },
  calibrations: [
    {
      name: "SSE disconnect cancels a still-pending permission request",
      law: permissionLifecycleLaw,
      history: { constructed: "reconnect-then-select" },
      corrupt: (trace) => corruptLifecycle(trace, { agentOutcome: { outcome: "cancelled" } }),
    },
    {
      name: "the agent receives a selected option that was not offered",
      law: permissionLifecycleLaw,
      history: { constructed: "reconnect-then-select" },
      corrupt: (trace) =>
        corruptLifecycle(trace, {
          agentOutcome: { outcome: "selected", optionId: unofferedOptionId },
        }),
    },
    {
      name: "a duplicate terminal resolution is accepted",
      law: permissionLifecycleLaw,
      history: { constructed: "duplicate-resolution" },
      corrupt: (trace) => corruptLifecycle(trace, { duplicateStatuses: [202] }),
    },
    {
      name: "a second permission_resolved event appears in the replay",
      law: permissionLifecycleLaw,
      history: { constructed: "duplicate-resolution" },
      corrupt: (trace) => {
        const lifecycle = trace.find(({ checkpoint }) => checkpoint === "lifecycle")?.value
        if (!lifecycle || typeof lifecycle !== "object") return undefined
        const resolvedEvents = (lifecycle as ExpectedLifecycle).resolvedEvents
        const firstResolvedEvent = resolvedEvents[0]
        if (!firstResolvedEvent) return undefined
        return corruptLifecycle(trace, {
          resolvedEvents: [...resolvedEvents, { ...firstResolvedEvent }],
        })
      },
    },
    {
      name: "timeout fails to settle the permission request",
      law: permissionLifecycleLaw,
      history: { constructed: "timeout" },
      corrupt: (trace) =>
        corruptLifecycle(trace, { permissionPendingAfterTerminal: true, agentOutcome: null }),
    },
    {
      name: "session shutdown fails to settle the permission request",
      law: permissionLifecycleLaw,
      history: { constructed: "session-shutdown" },
      corrupt: (trace) =>
        corruptLifecycle(trace, { permissionPendingAfterTerminal: true, agentOutcome: null }),
    },
  ],
  timeout: 120_000,
})
