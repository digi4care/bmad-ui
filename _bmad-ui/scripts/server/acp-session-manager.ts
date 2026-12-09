import { type ChildProcess, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createWriteStream } from "node:fs"
import { mkdir } from "node:fs/promises"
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
  promptInFlight: boolean
  promptSettled: Promise<void> | null
  cancelRequested: boolean
}

type StartOutcome =
  | { type: "initialized" }
  | { type: "session-created"; sessionId: string }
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
  private readonly sessions = new Map<string, SessionRuntime>()

  list(): AcpSessionState[] {
    return [...this.sessions.values()].map((session) => ({ ...session.state }))
  }

  get(id: string): AcpSessionState | null {
    const session = this.sessions.get(id)
    return session ? { ...session.state } : null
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
    const logsDir = path.join(resolveProjectDataDirectory(projectRoot), "agents", "logs")
    await mkdir(logsDir, { recursive: true })
    const stderrLogPath = path.join(logsDir, `acp-${id}.stderr.log`)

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
      promptInFlight: false,
      promptSettled: null,
      cancelRequested: false,
    }
    this.sessions.set(id, session)

    child.stderr?.on("data", (chunk: Buffer) => {
      session.stderrTail = (session.stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL_BYTES)
    })
    child.stderr?.pipe(createWriteStream(stderrLogPath, { flags: "a" }))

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
        (error): StartOutcome => ({ type: "protocol-error", message: errorMessage(error) })
      )
      const outcome = await Promise.race([initialized, exited, spawnError])
      if (outcome.type !== "initialized") {
        throw this.startFailure(outcome)
      }

      const created = this.withTimeout(
        connection.agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] }),
        SESSION_NEW_TIMEOUT_MS
      ).then(
        (result): StartOutcome => ({ type: "session-created", sessionId: result.sessionId }),
        (error): StartOutcome => ({ type: "protocol-error", message: errorMessage(error) })
      )
      const newOutcome = await Promise.race([created, exited, spawnError])
      if (newOutcome.type !== "session-created") {
        throw this.startFailure(newOutcome)
      }

      session.state.agentSessionId = newOutcome.sessionId
      session.state.status = "active"
      this.appendEvent(session, { type: "session_status", status: "active" })
      return { ...session.state }
    } catch (error) {
      if (session.state.status === "starting") {
        session.state.status = "failed"
        session.state.endedAt = new Date().toISOString()
        session.state.lastError = errorMessage(error)
        this.appendEvent(session, {
          type: "session_error",
          message: session.state.lastError,
        })
      }
      await stopRuntimeProcessTrees([child], CHILD_STOP_TIMEOUT_MS, CHILD_FORCE_STOP_TIMEOUT_MS)
      throw error
    }
  }

  bufferedEvents(id: string): SessionEvent[] | null {
    const session = this.sessions.get(id)
    return session ? [...session.events] : null
  }

  subscribe(id: string, subscriber: ServerResponse): () => void {
    const session = this.sessions.get(id)
    if (!session) throw new AcpSessionNotFoundError()
    session.subscribers.add(subscriber)
    return () => session.subscribers.delete(subscriber)
  }

  enqueuePrompt(id: string, message: string): void {
    const session = this.sessions.get(id)
    if (!session) throw new AcpSessionNotFoundError()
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
    if (!session) throw new AcpSessionNotFoundError()
    if (session.state.status !== "active" || !session.connection || !session.state.agentSessionId) {
      throw new AcpSessionInactiveError()
    }
    session.cancelRequested = true
    void session.connection.agent
      .notify(acp.methods.agent.session.cancel, { sessionId: session.state.agentSessionId })
      .catch(() => undefined)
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

  private handleSessionUpdate(session: SessionRuntime, params: SessionNotification): void {
    const update = params.update as { sessionUpdate: string } & Record<string, unknown>
    const { sessionUpdate, ...rest } = update
    if (typeof sessionUpdate !== "string") return
    this.appendEvent(session, { type: sessionUpdate, ...rest })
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
      const stderr = session.stderrTail.trim()
      session.state.status = "failed"
      session.state.endedAt = new Date().toISOString()
      session.state.lastError = stderr
        ? `ACP process exited (code ${code}): ${stderr.slice(0, 300)}`
        : `ACP process exited (code ${code})`
      this.appendEvent(session, { type: "session_closed", code, signal })
      this.appendEvent(session, { type: "session_error", message: session.state.lastError })
    }
    this.endSubscribers(session)
  }

  private async handleConnectionClosed(session: SessionRuntime): Promise<void> {
    if (session.state.status !== "active" && session.state.status !== "starting") return
    session.state.status = "failed"
    session.state.endedAt = new Date().toISOString()
    session.state.lastError = "ACP connection closed unexpectedly"
    this.appendEvent(session, { type: "session_error", message: session.state.lastError })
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
        this.appendEvent(session, { type: "session_error", message: errorMessage(error) })
      }
    } finally {
      session.promptInFlight = false
    }
  }
}

export const acpSessionManager = new AcpSessionManager()
