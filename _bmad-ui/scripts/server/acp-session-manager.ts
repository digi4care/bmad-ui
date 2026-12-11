import { type ChildProcess, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createWriteStream } from "node:fs"
import { appendFile, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import type { ServerResponse } from "node:http"
import path from "node:path"
import { Readable, Writable } from "node:stream"
import * as acp from "@agentclientprotocol/sdk"
import type { SessionNotification } from "@agentclientprotocol/sdk"
import { resolveHarnessWorkingDirectory } from "./harness-connection.ts"
import type { HarnessRuntimeConfig } from "./harness-registry.ts"
import { resolveProjectDataDirectory } from "./platform-paths.ts"
import { assertChildLaunchAdmissionOpen, stopRuntimeProcessTrees } from "./runtime/sessions.ts"

const INITIALIZE_TIMEOUT_MS = 15_000
const SESSION_NEW_TIMEOUT_MS = 15_000
const MAX_BUFFERED_EVENTS = 5_000
const MAX_PERSISTED_EVENTS = MAX_BUFFERED_EVENTS * 2
const SESSION_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const STDERR_TAIL_BYTES = 8 * 1024
const CHILD_STOP_TIMEOUT_MS = 3_000
const CHILD_FORCE_STOP_TIMEOUT_MS = 2_000
const SHUTDOWN_DRAIN_TIMEOUT_MS = 2_000

export class AcpSessionNotFoundError extends Error {
  constructor() {
    super("ACP session not found")
    this.name = "AcpSessionNotFoundError"
  }
}

export class AcpSessionInactiveError extends Error {
  constructor() {
    super("ACP session is not active")
    this.name = "AcpSessionInactiveError"
  }
}

export class AcpSessionBusyError extends Error {
  constructor() {
    super("A prompt is already running for this ACP session")
    this.name = "AcpSessionBusyError"
  }
}

export class AcpPermissionRequestNotFoundError extends Error {
  constructor() {
    super("ACP permission request not found")
    this.name = "AcpPermissionRequestNotFoundError"
  }
}

export class AcpPermissionOptionError extends Error {
  constructor() {
    super("Invalid permission option")
    this.name = "AcpPermissionOptionError"
  }
}

export class AcpSessionOptionError extends Error {
  constructor(message = "ACP session option is not advertised") {
    super(message)
    this.name = "AcpSessionOptionError"
  }
}

export type AcpSessionStatus = "starting" | "active" | "stopping" | "closed" | "failed"

export type AcpSessionState = {
  id: string
  harnessId: string
  harnessLabel: string
  projectRoot: string
  status: AcpSessionStatus
  createdAt: string
  endedAt: string | null
  agentSessionId: string | null
  lastError: string | null
  stderrLogPath: string
  modes?: acp.SessionModeState | null
  configOptions?: Array<acp.SessionConfigOption> | null
  availableCommands?: Array<acp.AvailableCommand> | null
}

type SessionEvent = Record<string, unknown> & { seq: number; type: string }

type SessionRuntime = {
  state: AcpSessionState
  child: ChildProcess
  connection: acp.ClientConnection | null
  events: SessionEvent[]
  nextSeq: number
  subscribers: Set<ServerResponse>
  stderrTail: string
  stderrCarry: string
  promptInFlight: boolean
  promptSettled: Promise<void> | null
  cancelRequested: boolean
  pendingPermissions: Map<string, PendingPermission>
  pendingConfigOption: { configId: string; value: string } | null
  lastSetConfigOption: { configId: string; value: string } | null
  statePath: string
  eventsPath: string
  persistenceQueue: Promise<void>
  persistedEventCount: number
  persistenceError: string | null
  secretValues: readonly string[]
  flushStderr: () => void
}
type PendingPermission = {
  requestId: string
  resolve: (response: { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }) => void
  timer: NodeJS.Timeout
  signal: AbortSignal
  abortHandler: () => void
  settled: boolean
  options: Array<{ optionId: string; [key: string]: unknown }>
}

type RestoredSession = {
  state: AcpSessionState
  events: SessionEvent[]
}

function isAcpSessionState(value: unknown): value is AcpSessionState {
  if (!value || typeof value !== "object") return false
  const state = value as Record<string, unknown>
  return (
    typeof state.id === "string" &&
    typeof state.harnessId === "string" &&
    typeof state.harnessLabel === "string" &&
    typeof state.projectRoot === "string" &&
    ["starting", "active", "stopping", "closed", "failed"].includes(String(state.status)) &&
    typeof state.createdAt === "string" &&
    (state.endedAt === null || typeof state.endedAt === "string") &&
    (state.agentSessionId === null || typeof state.agentSessionId === "string") &&
    (state.lastError === null || typeof state.lastError === "string") &&
    typeof state.stderrLogPath === "string"
  )
}

function isSessionEvent(value: unknown): value is SessionEvent {
  if (!value || typeof value !== "object") return false
  const event = value as Record<string, unknown>
  return Number.isSafeInteger(event.seq) && typeof event.type === "string"
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

async function writeAtomicJson(filePath: string, value: unknown): Promise<void> {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    })
    await rename(temporaryPath, filePath)
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined)
    throw error
  }
}

function parsePersistedEvents(contents: string): SessionEvent[] {
  const events: SessionEvent[] = []
  for (const line of contents.split(/\r?\n/)) {
    if (!line) continue
    try {
      const event: unknown = JSON.parse(line)
      if (isSessionEvent(event)) events.push(event)
    } catch {
      // Ignore a truncated final JSONL record; earlier records remain usable.
    }
  }
  return events
}

const REDACTED_SECRET_MARKER = "[REDACTED]"

function normalizeSecretValues(values: Iterable<string>): readonly string[] {
  return [...new Set([...values].filter((value): value is string => typeof value === "string" && value.length > 0))].sort(
    (a, b) => b.length - a.length
  )
}

function redactSecretValues(text: string, secretValues: readonly string[]): string {
  if (secretValues.length === 0 || text.length === 0) return text
  let redacted = text
  for (const secret of secretValues) {
    if (!redacted.includes(secret)) continue
    redacted = redacted.split(secret).join(REDACTED_SECRET_MARKER)
  }
  return redacted
}

function secretCarryLength(text: string, secretValues: readonly string[]): number {
  let carry = 0
  for (const secret of secretValues) {
    const max = Math.min(secret.length - 1, text.length)
    if (max <= carry) continue
    const matched = longestSuffixPrefixMatch(text, secret, max)
    if (matched > carry) carry = matched
  }
  return carry
}

function longestSuffixPrefixMatch(text: string, secret: string, max: number): number {
  // Longest suffix of text that is also a prefix of secret, bounded to max
  // (secret.length - 1) so a fully redacted secret never stays in the carry.
  const table = buildPrefixTable(secret, max)
  let matched = 0
  const start = text.length - max
  for (let index = start; index < text.length; index += 1) {
    const char = text.charCodeAt(index)
    while (matched > 0 && secret.charCodeAt(matched) !== char) {
      matched = table[matched - 1] as number
    }
    if (secret.charCodeAt(matched) === char) {
      matched += 1
      if (matched === max) return max
    }
  }
  return matched
}

function buildPrefixTable(secret: string, length: number): Int32Array {
  const table = new Int32Array(length)
  let matched = 0
  for (let index = 1; index < length; index += 1) {
    const char = secret.charCodeAt(index)
    while (matched > 0 && secret.charCodeAt(matched) !== char) {
      matched = table[matched - 1] as number
    }
    if (secret.charCodeAt(matched) === char) {
      matched += 1
    }
    table[index] = matched
  }
  return table
}

type StartOutcome =
  | { type: "initialized" }
  | { type: "session-created"; sessionId: string; result?: acp.NewSessionResponse }
  | { type: "protocol-error"; message: string }
  | { type: "spawn-error"; code?: string }
  | { type: "exit"; code: number | null }
  | { type: "timeout" }

// Used at four error boundaries (start, prompt, exit, connection close) so
// non-Error rejections never leak into events or HTTP responses.
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// Promise.withResolvers is not in the configured TS lib; this mirrors its
// shape exactly so the call sites keep identical types and runtime semantics.
function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export class AcpSessionManager {
  private readonly permissionTimeoutMs: number
  private readonly sessions = new Map<string, SessionRuntime>()

  constructor(options?: { permissionTimeoutMs?: number }) {
    this.permissionTimeoutMs = options?.permissionTimeoutMs ?? 120_000
  }
  private readonly archivedSessions = new Map<string, RestoredSession>()
  private readonly projectRestorations = new Map<string, Promise<void>>()

  list(): AcpSessionState[] {
    const states = [...this.sessions.values()].map((session) => ({ ...session.state }))
    const liveIds = new Set(this.sessions.keys())
    for (const [id, session] of this.archivedSessions) {
      if (!liveIds.has(id)) states.push({ ...session.state })
    }
    return states
  }

  get(id: string): AcpSessionState | null {
    const session = this.sessions.get(id)
    if (session) return { ...session.state }
    const archived = this.archivedSessions.get(id)
    return archived ? { ...archived.state } : null
  }

  isInMemorySession(id: string): boolean {
    return this.sessions.has(id)
  }
  restoreProjectSessions(projectRoot: string): Promise<void> {
    const projectDataDirectory = resolveProjectDataDirectory(projectRoot)
    const existing = this.projectRestorations.get(projectDataDirectory)
    if (existing) return existing
    const restoration = this.loadProjectSessions(projectRoot, projectDataDirectory)
    const tracked = restoration.catch((error) => {
      this.projectRestorations.delete(projectDataDirectory)
      throw error
    })
    this.projectRestorations.set(projectDataDirectory, tracked)
    return tracked
  }

  // A child that died (including via process-group signals, which never set
  // `killed`) reports `signalCode`; only `exitCode === null && signalCode === null`
  // means it is still running.
  processChildren(): ChildProcess[] {
    return [...this.sessions.values()]
      .filter((session) => session.child.exitCode === null && session.child.signalCode === null)
      .map((session) => session.child)
  }

  async start(harness: HarnessRuntimeConfig, projectRoot: string): Promise<AcpSessionState> {
    assertChildLaunchAdmissionOpen()
    const cwd = await resolveHarnessWorkingDirectory(projectRoot, harness.cwd)
    const id = randomUUID()
    const projectDataDirectory = resolveProjectDataDirectory(projectRoot)
    const logsDir = path.join(projectDataDirectory, "agents", "logs")
    const sessionDirectory = path.join(projectDataDirectory, "agents", "acp-sessions", id)
    await Promise.all([
      mkdir(logsDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionDirectory, { recursive: true, mode: 0o700 }),
    ])
    const stderrLogPath = path.join(logsDir, `acp-${id}.stderr.log`)
    const secretValues = normalizeSecretValues(Object.values(harness.env))
    assertChildLaunchAdmissionOpen()
    const child = spawn(harness.command, harness.args, {
      cwd,
      env: { ...process.env, ...harness.env },
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    })

    const session: SessionRuntime = {
      state: {
        id,
        harnessId: harness.id,
        harnessLabel: harness.label,
        projectRoot,
        status: "starting",
        createdAt: new Date().toISOString(),
        endedAt: null,
        agentSessionId: null,
        lastError: null,
        stderrLogPath,
      },
      child,
      connection: null,
      events: [],
      nextSeq: 0,
      subscribers: new Set(),
      stderrTail: "",
      stderrCarry: "",
      promptInFlight: false,
      promptSettled: null,
      cancelRequested: false,
      pendingPermissions: new Map(),
      pendingConfigOption: null,
      lastSetConfigOption: null,
      statePath: path.join(sessionDirectory, "session.json"),
      eventsPath: path.join(sessionDirectory, "events.jsonl"),
      persistenceQueue: Promise.resolve(),
      persistedEventCount: 0,
      persistenceError: null,
      secretValues,
      flushStderr: () => undefined,
    }
    this.sessions.set(id, session)

    const stderrLog = createWriteStream(stderrLogPath, { flags: "a" })
    stderrLog.on("error", () => undefined)
    const flushStderr = (): void => {
      const flushed = redactSecretValues(session.stderrCarry, session.secretValues)
      session.stderrCarry = ""
      if (flushed.length === 0) return
      session.stderrTail = (session.stderrTail + flushed).slice(-STDERR_TAIL_BYTES)
      if (!stderrLog.writableEnded && !stderrLog.destroyed) stderrLog.write(flushed)
    }
    session.flushStderr = flushStderr
    if (child.stderr) {
      child.stderr.on("data", (chunk: Buffer) => {
        const text = session.stderrCarry + chunk.toString("utf8")
        const redacted = redactSecretValues(text, session.secretValues)
        const carryLength = secretCarryLength(redacted, session.secretValues)
        const safeEnd = redacted.length - carryLength
        session.stderrCarry = redacted.slice(safeEnd)
        const safe = redacted.slice(0, safeEnd)
        if (safe.length === 0) return
        session.stderrTail = (session.stderrTail + safe).slice(-STDERR_TAIL_BYTES)
        if (!stderrLog.writableEnded && !stderrLog.destroyed) stderrLog.write(safe)
      })
      child.stderr.on("end", () => {
        flushStderr()
        stderrLog.end()
      })
    } else {
      stderrLog.end()
    }

    const exited = new Promise<StartOutcome>((resolve) => {
      child.once("exit", (code) => resolve({ type: "exit", code }))
    })
    const spawnError = new Promise<StartOutcome>((resolve) => {
      child.once("error", (error: NodeJS.ErrnoException) => {
        resolve({ type: "spawn-error", code: error.code })
      })
    })
    child.once("exit", (code, signal) => this.handleChildExit(session, code, signal))

    try {
      await writeAtomicJson(session.statePath, session.state)
      if (!child.stdin || !child.stdout) {
        throw new Error("ACP process stdio is unavailable")
      }
      const stream = acp.ndJsonStream(
        // Writable.toWeb loses the Uint8Array element type; matches harness-connection.ts.
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
      )
      const app = acp.client({ name: "bmad-ui-acp-session" })
      app.onNotification(acp.methods.client.session.update, ({ params }) => {
        this.handleSessionUpdate(session, params)
      })
      app.onRequest(acp.methods.client.session.requestPermission, ({ params, signal }) => {
        return this.handlePermissionRequest(session, params, signal)
      })
      const connection = app.connect(stream)
      session.connection = connection
      void connection.closed
        .then(() => this.handleConnectionClosed(session))
        .catch(() => undefined)

      const initialized = this.withTimeout(
        connection.agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
        }),
        INITIALIZE_TIMEOUT_MS
      ).then(
        (): StartOutcome => ({ type: "initialized" }),
        (error): StartOutcome => ({
          type: "protocol-error",
          message: redactSecretValues(errorMessage(error), session.secretValues),
        })
      )
      const outcome = await Promise.race([initialized, exited, spawnError])
      if (outcome.type !== "initialized") {
        throw this.startFailure(outcome)
      }

      const created = this.withTimeout(
        connection.agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] }),
        SESSION_NEW_TIMEOUT_MS
      ).then(
        (result: acp.NewSessionResponse): StartOutcome & { result: acp.NewSessionResponse } => ({
          type: "session-created",
          sessionId: result.sessionId,
          result,
        }),
        (error): StartOutcome => ({
          type: "protocol-error",
          message: redactSecretValues(errorMessage(error), session.secretValues),
        })
      )
      const newOutcome = await Promise.race([created, exited, spawnError])
      if (newOutcome.type !== "session-created") {
        throw this.startFailure(newOutcome)
      }

      session.state.agentSessionId = newOutcome.sessionId
      const newResult = (newOutcome as { result?: acp.NewSessionResponse }).result
      if (newResult?.modes) session.state.modes = newResult.modes
      if (newResult?.configOptions) session.state.configOptions = newResult.configOptions
      // availableCommands is not part of NewSessionResponse in v1; notifications handle it.
      session.state.status = "active"
      this.appendEvent(session, { type: "session_status", status: "active" })
      await this.flushSessionPersistence(session)
      return { ...session.state }
    } catch (error) {
      if (session.state.status === "starting" || session.state.status === "active") {
        session.state.status = "failed"
        session.state.endedAt = new Date().toISOString()
        session.state.lastError = redactSecretValues(errorMessage(error), session.secretValues)
        this.appendEvent(session, {
          type: "session_error",
          message: session.state.lastError,
        })
      }
      await stopRuntimeProcessTrees([child], CHILD_STOP_TIMEOUT_MS, CHILD_FORCE_STOP_TIMEOUT_MS)
      await session.persistenceQueue
      const message = errorMessage(error)
      const redactedMessage = redactSecretValues(message, session.secretValues)
      if (redactedMessage !== message) throw new Error(redactedMessage)
      throw error
    }
  }

  bufferedEvents(id: string): SessionEvent[] | null {
    const session = this.sessions.get(id)
    if (session) return [...session.events]
    const archived = this.archivedSessions.get(id)
    return archived ? [...archived.events] : null
  }

  subscribe(id: string, subscriber: ServerResponse): () => void {
    const session = this.sessions.get(id)
    if (!session) {
      if (!this.archivedSessions.has(id)) throw new AcpSessionNotFoundError()
      subscriber.end()
      return () => undefined
    }
    session.subscribers.add(subscriber)
    return () => session.subscribers.delete(subscriber)
  }

  enqueuePrompt(id: string, message: string): void {
    const session = this.sessions.get(id)
    if (!session) {
      if (this.archivedSessions.has(id)) throw new AcpSessionInactiveError()
      throw new AcpSessionNotFoundError()
    }
    if (session.state.status !== "active" || !session.connection || !session.state.agentSessionId) {
      throw new AcpSessionInactiveError()
    }
    if (session.promptInFlight) throw new AcpSessionBusyError()
    // Record acceptance synchronously so the event precedes every asynchronous
    // assistant event and is replayed to reconnecting clients from the buffer.
    this.appendEvent(session, { type: "prompt_sent", message })
    session.promptInFlight = true
    session.cancelRequested = false
    const { promise, resolve } = deferred<void>()
    session.promptSettled = promise
    void this.runPrompt(session, message).finally(resolve)
  }

  cancel(id: string): void {
    const session = this.sessions.get(id)
    if (!session) {
      if (this.archivedSessions.has(id)) throw new AcpSessionInactiveError()
      throw new AcpSessionNotFoundError()
    }
    if (session.state.status !== "active" || !session.connection || !session.state.agentSessionId) {
      throw new AcpSessionInactiveError()
    }
    session.cancelRequested = true
    void session.connection.agent
      .notify(acp.methods.agent.session.cancel, { sessionId: session.state.agentSessionId })
      .catch(() => undefined)
  }

  async setMode(id: string, modeId: string): Promise<void> {
    const session = this.sessions.get(id)
    if (!session) {
      if (this.archivedSessions.has(id)) throw new AcpSessionInactiveError()
      throw new AcpSessionNotFoundError()
    }
    if (session.state.status !== "active" || !session.connection || !session.state.agentSessionId) {
      throw new AcpSessionInactiveError()
    }
    const modes = session.state.modes
    const availableModes = modes?.availableModes
    if (!Array.isArray(availableModes) || !availableModes.some((mode) => typeof mode === "object" && mode !== null && "id" in mode && mode.id === modeId)) {
      throw new AcpSessionOptionError("Unsupported mode")
    }
    // handleSessionUpdate replaces modes for each current_mode_update. Keep
    // the reference so a notification received during the request is detected,
    // even when the requested mode was already selected.
    await session.connection.agent.request(acp.methods.agent.session.setMode, {
      sessionId: session.state.agentSessionId,
      modeId,
    })
    const notificationUpdatedState =
      session.state.modes !== modes && session.state.modes?.currentModeId === modeId
    if (!notificationUpdatedState && session.state.modes) {
      session.state.modes = { ...session.state.modes, currentModeId: modeId }
      this.appendEvent(session, { type: "current_mode_update", currentModeId: modeId })
    }
  }

  async setConfigOption(id: string, configId: string, value: string): Promise<void> {
    const session = this.sessions.get(id)
    if (!session) {
      if (this.archivedSessions.has(id)) throw new AcpSessionInactiveError()
      throw new AcpSessionNotFoundError()
    }
    if (session.state.status !== "active" || !session.connection || !session.state.agentSessionId) {
      throw new AcpSessionInactiveError()
    }
    const options = session.state.configOptions
    if (!Array.isArray(options)) throw new AcpSessionOptionError("Unsupported config option")
    const option = options.find((item) => {
      if (!item || typeof item !== "object") return false
      const candidate = item as { configId?: unknown; id?: unknown }
      return candidate.configId === configId || candidate.id === configId
    })
    if (!option) throw new AcpSessionOptionError("Unsupported config option")
    // Client has not advertised boolean capability: only select options are supported.
    if (option.type !== "select") throw new AcpSessionOptionError("Unsupported config option")
    const selectOption = option as (acp.SessionConfigSelect & { type: "select" })
    const allowedValues = flattenSelectOptionValues(selectOption.options)
    if (!allowedValues.includes(value)) throw new AcpSessionOptionError("Unsupported config option value")
    const pending = { configId, value }
    session.lastSetConfigOption = pending
    const response = await session.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: session.state.agentSessionId,
      configId,
      value,
    }).catch((error: unknown) => {
      if (session.lastSetConfigOption === pending) {
        session.lastSetConfigOption = null
      }
      throw error
    })
    // Apply the full configOptions returned by the agent so UI state converges
    // even if no config_option_update notification is sent.
    if (Array.isArray(response.configOptions)) {
      const nextConfigOptions = response.configOptions as AcpSessionState["configOptions"]
      const changed = !configOptionsEqual(nextConfigOptions, session.state.configOptions)
      session.state.configOptions = nextConfigOptions
      if (changed) {
        this.appendEvent(session, { type: "config_option_update", configOptions: nextConfigOptions })
      }
    }
    // lastSetConfigOption is cleared by handleSessionUpdate when the matching or stale notification arrives.
  }


  async shutdown(): Promise<void> {
    const liveSessions = [...this.sessions.values()].filter(
      (session) => session.child.exitCode === null && session.child.signalCode === null
    )
    for (const session of liveSessions) {
      session.state.status = "stopping"
      this.appendEvent(session, {
        type: "session_status",
        status: "stopping",
        message: "Service is stopping; the session is being cancelled and drained",
      })
    }
    for (const session of this.sessions.values()) {
      this.cancelPendingPermissions(session)
      if (session.promptInFlight && session.connection && session.state.agentSessionId) {
        session.cancelRequested = true
        void session.connection.agent
          .notify(acp.methods.agent.session.cancel, { sessionId: session.state.agentSessionId })
          .catch(() => undefined)
      }
    }
    const inFlight = [...this.sessions.values()]
      .map((session) => session.promptSettled)
      .filter((settled): settled is Promise<void> => settled !== null)
    if (inFlight.length > 0) {
      const drain = deferred<void>()
      void Promise.allSettled(inFlight).then(() => drain.resolve())
      const timer = setTimeout(() => drain.resolve(), SHUTDOWN_DRAIN_TIMEOUT_MS)
      await drain.promise
      clearTimeout(timer)
    }
    if (liveSessions.length > 0) {
      await stopRuntimeProcessTrees(
        liveSessions.map((session) => session.child),
        CHILD_STOP_TIMEOUT_MS,
        CHILD_FORCE_STOP_TIMEOUT_MS
      )
    }
    await Promise.all([...this.sessions.values()].map((session) => session.persistenceQueue))
  }
  private async loadProjectSessions(
    projectRoot: string,
    projectDataDirectory: string
  ): Promise<void> {
    const sessionsDirectory = path.join(projectDataDirectory, "agents", "acp-sessions")
    const entries = await readdir(sessionsDirectory, { withFileTypes: true }).catch((error) => {
      if (isMissingFile(error)) return []
      throw error
    })
    for (const entry of entries) {
      if (!entry.isDirectory() || !SESSION_ID_PATTERN.test(entry.name)) continue
      if (this.sessions.has(entry.name) || this.archivedSessions.has(entry.name)) continue
      const sessionDirectory = path.join(sessionsDirectory, entry.name)
      const statePath = path.join(sessionDirectory, "session.json")
      const eventsPath = path.join(sessionDirectory, "events.jsonl")
      let stateContents: string
      try {
        stateContents = await readFile(statePath, "utf8")
      } catch (error) {
        if (isMissingFile(error)) continue
        throw error
      }
      let storedState: unknown
      try {
        storedState = JSON.parse(stateContents)
      } catch {
        continue
      }
      if (
        !isAcpSessionState(storedState) ||
        storedState.id !== entry.name ||
        storedState.projectRoot !== projectRoot
      ) {
        continue
      }
      const eventsContents = await readFile(eventsPath, "utf8").catch((error) => {
        if (isMissingFile(error)) return ""
        throw error
      })
      const persistedEvents = parsePersistedEvents(eventsContents)
      const events = persistedEvents.slice(-MAX_BUFFERED_EVENTS)
      const state: AcpSessionState = {
        ...storedState,
        stderrLogPath: path.join(
          projectDataDirectory,
          "agents",
          "logs",
          `acp-${entry.name}.stderr.log`
        ),
      }
      if (persistedEvents.length > MAX_BUFFERED_EVENTS) {
        await writeFile(
          eventsPath,
          `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
          { encoding: "utf8", mode: 0o600 }
        )
      }
      if (state.status === "starting" || state.status === "active" || state.status === "stopping") {
        state.status = "closed"
        state.endedAt ??= new Date().toISOString()
        const event: SessionEvent = {
          seq: (events[events.length - 1]?.seq ?? -1) + 1,
          type: "session_status",
          status: "closed",
          message: "ACP process is no longer available after service restart",
        }
        events.push(event)
        if (events.length > MAX_BUFFERED_EVENTS) events.shift()
        await writeFile(
          eventsPath,
          `${events.map((storedEvent) => JSON.stringify(storedEvent)).join("\n")}\n`,
          { encoding: "utf8", mode: 0o600 }
        )
        await writeAtomicJson(statePath, state)
      }
      this.archivedSessions.set(entry.name, { state, events })
    }
  }

  private async flushSessionPersistence(session: SessionRuntime): Promise<void> {
    await session.persistenceQueue
    if (session.persistenceError) {
      throw new Error(`Failed to persist ACP session: ${session.persistenceError}`)
    }
  }

  private persistEvent(session: SessionRuntime, event: SessionEvent): void {
    session.persistenceQueue = session.persistenceQueue
      .then(async () => {
        await appendFile(session.eventsPath, `${JSON.stringify(event)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        })
        session.persistedEventCount += 1
        if (session.persistedEventCount > MAX_PERSISTED_EVENTS) {
          const contents = await readFile(session.eventsPath, "utf8")
          const retained = contents.split(/\r?\n/).filter(Boolean).slice(-MAX_BUFFERED_EVENTS)
          await writeFile(session.eventsPath, `${retained.join("\n")}\n`, {
            encoding: "utf8",
            mode: 0o600,
          })
          session.persistedEventCount = retained.length
        }
        await writeAtomicJson(session.statePath, session.state)
      })
      .catch((error) => {
        session.persistenceError = errorMessage(error)
        console.error(
          `Failed to persist ACP session ${session.state.id}: ${session.persistenceError}`
        )
      })
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    const { promise: guarded, resolve, reject } = deferred<T>()
    const timer = setTimeout(() => reject(new Error("Timed out waiting for the ACP agent")), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
    return guarded
  }

  private startFailure(outcome: StartOutcome): Error {
    switch (outcome.type) {
      case "spawn-error":
        return new Error(
          outcome.code === "ENOENT"
            ? "Command not found. Check the executable path and PATH."
            : "Unable to start the configured command. Check its permissions and arguments."
        )
      case "exit":
        return new Error(
          outcome.code === 0
            ? "The command exited without completing ACP initialize over stdio."
            : `The command exited before the ACP session was created (code ${outcome.code}).`
        )
      case "timeout":
        return new Error("Timed out waiting for the ACP agent")
      case "protocol-error":
        return new Error(outcome.message || "The command did not speak the ACP protocol")
      default:
        return new Error("Unable to start the ACP session")
    }
  }

  private handlePermissionRequest(
    session: SessionRuntime,
    params: { sessionId?: string; toolCall?: unknown; options?: Array<{ optionId: string; [key: string]: unknown }> },
    signal: AbortSignal
  ): Promise<{ outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }> {
    const toolCall = (params.toolCall ?? {}) as { title?: unknown }
    const options = Array.isArray(params.options) ? params.options : []
    const requestId = randomUUID()
    this.appendEvent(session, {
      type: "permission_request",
      requestId,
      title: typeof toolCall.title === "string" ? toolCall.title : undefined,
      toolCall: params.toolCall,
      options,
    })

    const pending: PendingPermission = {
      requestId,
      resolve: () => undefined,
      timer: setTimeout(() => undefined, 0),
      signal,
      abortHandler: () => undefined,
      settled: false,
      options,
    }

    const responsePromise = new Promise<{ outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }>(
      (resolve) => {
        pending.resolve = resolve
      }
    )

    const timer = setTimeout(() => {
      if (pending.settled) return
      pending.settled = true
      session.pendingPermissions.delete(requestId)
      clearTimeout(pending.timer)
      signal.removeEventListener("abort", pending.abortHandler)
      const response = { outcome: { outcome: "cancelled" as const } }
      this.appendEvent(session, { type: "permission_resolved", requestId, outcome: response.outcome })
      pending.resolve(response)
    }, this.permissionTimeoutMs)
    pending.timer = timer

    const abortHandler = () => {
      if (pending.settled) return
      pending.settled = true
      session.pendingPermissions.delete(requestId)
      clearTimeout(pending.timer)
      signal.removeEventListener("abort", pending.abortHandler)
      const response = { outcome: { outcome: "cancelled" as const } }
      this.appendEvent(session, { type: "permission_resolved", requestId, outcome: response.outcome })
      pending.resolve(response)
    }
    pending.abortHandler = abortHandler
    signal.addEventListener("abort", abortHandler, { once: true })

    session.pendingPermissions.set(requestId, pending)
    return responsePromise
  }

  resolvePermission(
    id: string,
    requestId: string,
    decision: { optionId?: string; outcome?: "cancelled" }
  ): void {
    const session = this.sessions.get(id)
    if (!session) {
      if (this.archivedSessions.has(id)) throw new AcpSessionInactiveError()
      throw new AcpSessionNotFoundError()
    }
    if (session.state.status !== "active") throw new AcpSessionInactiveError()
    const pending = session.pendingPermissions.get(requestId)
    if (!pending) throw new AcpPermissionRequestNotFoundError()
    if (pending.settled) return
    if (decision.optionId !== undefined) {
      if (!pending.options.some((option) => option.optionId === decision.optionId)) {
        throw new AcpPermissionOptionError()
      }
    }
    pending.settled = true
    session.pendingPermissions.delete(requestId)
    clearTimeout(pending.timer)
    pending.signal.removeEventListener("abort", pending.abortHandler)
    const response =
      decision.optionId !== undefined
        ? { outcome: { outcome: "selected" as const, optionId: decision.optionId } }
        : { outcome: { outcome: "cancelled" as const } }
    this.appendEvent(session, { type: "permission_resolved", requestId, outcome: response.outcome })
    pending.resolve(response)
  }

  private cancelPendingPermissions(session: SessionRuntime): void {
    for (const pending of [...session.pendingPermissions.values()]) {
      if (pending.settled) continue
      pending.settled = true
      session.pendingPermissions.delete(pending.requestId)
      clearTimeout(pending.timer)
      pending.signal.removeEventListener("abort", pending.abortHandler)
      const response = { outcome: { outcome: "cancelled" as const } }
      this.appendEvent(session, { type: "permission_resolved", requestId: pending.requestId, outcome: response.outcome })
      pending.resolve(response)
    }
  }

  private handleSessionUpdate(session: SessionRuntime, params: SessionNotification): void {
    const update = params.update as { sessionUpdate?: unknown } & Record<string, unknown>
    const sessionUpdate = typeof update.sessionUpdate === "string" ? update.sessionUpdate : null
    if (!sessionUpdate) return
    const { sessionUpdate: _sessionUpdate, ...rest } = update
    let skipAppend = false
    if (sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
      session.state.availableCommands = update.availableCommands as AcpSessionState["availableCommands"]
    } else if (sessionUpdate === "current_mode_update" && typeof update.currentModeId === "string") {
      if (session.state.modes) {
        session.state.modes = { ...session.state.modes, currentModeId: update.currentModeId }
      }
    } else if (sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      const nextConfigOptions = update.configOptions as AcpSessionState["configOptions"]
      const pending = session.lastSetConfigOption
      let stale = false
      if (pending) {
        const pendingOption = nextConfigOptions?.find((item) => {
          if (!item || typeof item !== "object") return false
          const candidate = item as { id?: unknown; configId?: unknown }
          return candidate.id === pending.configId || candidate.configId === pending.configId
        })
        if (pendingOption && typeof pendingOption === "object" && "currentValue" in pendingOption && (pendingOption as { currentValue?: unknown }).currentValue !== pending.value) {
          stale = true
        }
      }
      if (stale) {
        // Suppress stale/delayed notifications, but keep pending tracking for
        // the in-flight request so a later matching notification can resolve it.
        skipAppend = true
      } else {
        if (pending && nextConfigOptions?.some((item) => {
          if (!item || typeof item !== "object") return false
          const candidate = item as { id?: unknown; configId?: unknown; currentValue?: unknown }
          return (candidate.id === pending.configId || candidate.configId === pending.configId) && candidate.currentValue === pending.value
        })) {
          session.lastSetConfigOption = null
        }
        const changed = !configOptionsEqual(nextConfigOptions, session.state.configOptions)
        session.state.configOptions = nextConfigOptions
        if (!changed) {
          skipAppend = true
        }
      }
    }
    if (!skipAppend) {
      this.appendEvent(session, { type: sessionUpdate, ...rest })
    }
  }

  private handleChildExit(
    session: SessionRuntime,
    code: number | null,
    signal: NodeJS.Signals | null
  ): void {
    if (
      session.state.status !== "active" &&
      session.state.status !== "starting" &&
      session.state.status !== "stopping"
    )
      return
    session.promptInFlight = false
    if (code === 0) {
      session.state.status = "closed"
      session.state.endedAt = new Date().toISOString()
      this.appendEvent(session, { type: "session_closed", code, signal })
    } else {
      session.flushStderr()
      const tail = session.stderrTail.trim()
      session.state.status = "failed"
      session.state.endedAt = new Date().toISOString()
      session.state.lastError = tail
        ? `ACP process exited (code ${code}): ${tail.slice(0, 300)}`
        : `ACP process exited (code ${code})`
      this.appendEvent(session, { type: "session_closed", code, signal })
      this.appendEvent(session, { type: "session_error", message: session.state.lastError })
    }
    this.cancelPendingPermissions(session)
    this.endSubscribers(session)
  }

  private async handleConnectionClosed(session: SessionRuntime): Promise<void> {
    if (session.state.status !== "active" && session.state.status !== "starting") return
    session.state.status = "failed"
    session.state.endedAt = new Date().toISOString()
    session.state.lastError = "ACP connection closed unexpectedly"
    this.appendEvent(session, { type: "session_error", message: session.state.lastError })
    this.cancelPendingPermissions(session)
    this.endSubscribers(session)
    if (session.child.exitCode === null && session.child.signalCode === null) {
      await stopRuntimeProcessTrees(
        [session.child],
        CHILD_STOP_TIMEOUT_MS,
        CHILD_FORCE_STOP_TIMEOUT_MS
      )
    }
  }

  private appendEvent(session: SessionRuntime, fields: Record<string, unknown>): void {
    const event: SessionEvent = { seq: session.nextSeq++, type: String(fields.type), ...fields }
    session.events.push(event)
    if (session.events.length > MAX_BUFFERED_EVENTS) {
      session.events.splice(0, session.events.length - MAX_BUFFERED_EVENTS)
    }
    this.persistEvent(session, event)
    const frame = `data: ${JSON.stringify(event)}\n\n`
    for (const subscriber of [...session.subscribers]) {
      try {
        subscriber.write(frame)
      } catch {
        session.subscribers.delete(subscriber)
      }
    }
  }

  private endSubscribers(session: SessionRuntime): void {
    for (const subscriber of session.subscribers) {
      try {
        subscriber.end()
      } catch {
        // Subscriber socket already gone.
      }
    }
    session.subscribers.clear()
  }

  private async runPrompt(session: SessionRuntime, message: string): Promise<void> {
    const connection = session.connection
    const agentSessionId = session.state.agentSessionId
    try {
      if (!connection || !agentSessionId) throw new AcpSessionInactiveError()
      const response = await connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: agentSessionId,
        prompt: [{ type: "text", text: message }],
      })
      this.appendEvent(session, {
        type: session.cancelRequested ? "prompt_cancelled" : "prompt_completed",
        stopReason: response.stopReason,
      })
    } catch (error) {
      if (session.cancelRequested) {
        this.appendEvent(session, { type: "prompt_cancelled" })
      } else {
        this.appendEvent(session, { type: "session_error", message: redactSecretValues(errorMessage(error), session.secretValues) })
      }
    } finally {
      session.promptInFlight = false
    }
  }
}

export const acpSessionManager = new AcpSessionManager()


function flattenSelectOptionValues(options: acp.SessionConfigSelectOptions): string[] {
  const values: string[] = []
  for (const item of options) {
    if ("value" in item && typeof item.value === "string") {
      values.push(item.value)
    } else if ("options" in item && Array.isArray(item.options)) {
      values.push(...flattenSelectOptionValues(item.options as acp.SessionConfigSelectOptions))
    }
  }
  return values
}


function configOptionsEqual(
  left: AcpSessionState["configOptions"] | null | undefined,
  right: AcpSessionState["configOptions"] | null | undefined
): boolean {
  return stableStringify(left) === stableStringify(right)
}

function stableStringify(value: unknown): string {
  if (value === null) return "null"
  if (value === undefined) return "undefined"
  if (typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`
  }
  const keys = Object.keys(value as Record<string, unknown>).sort()
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`)
    .join(",")}}`
}
