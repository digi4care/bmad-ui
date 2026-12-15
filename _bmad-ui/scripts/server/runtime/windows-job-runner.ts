/**
 * Windows x64 Job Object process runner.
 *
 * Spawns a small native helper that owns a Win32 Job Object
 * (KILL_ON_JOB_CLOSE, no breakaway). The helper creates the target process
 * suspended, assigns it to the job, then resumes it. This closes the
 * CreateProcess -> Job assignment race.
 *
 * The helper stays alive while the job has active processes (or while the JS
 * side keeps the control pipe connected). This allows bmad-ui to terminate
 * lingering descendants after the root target has already exited by releasing
 * the helper/job handle.
 *
 * Non-Windows platforms use plain Node child_process.spawn.
 */

import { EventEmitter } from "node:events"
import { randomUUID } from "node:crypto"
import { spawn, type ChildProcess } from "node:child_process"
import { createConnection, type Socket } from "node:net"
import { PassThrough, type Readable, type Writable } from "node:stream"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export type WindowsJobRunnerSpawnSpec = {
  command: string
  args: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv | null
  windowsHide?: boolean
  stdin?: "pipe" | "ignore"
  stdout?: "pipe" | "ignore"
  stderr?: "pipe" | "ignore"
}

type RunnerConfig = WindowsJobRunnerSpawnSpec & {
  controlPipe: string
}

function encodeConfig(config: RunnerConfig): Buffer {
  const payload = Buffer.from(JSON.stringify(config), "utf8")
  const framed = Buffer.allocUnsafe(4 + payload.length)
  framed.writeUInt32LE(payload.length, 0)
  payload.copy(framed, 4)
  return framed
}

function resolveWindowsJobRunnerExePath(): string {
  const envPath = process.env.BMAD_UI_WINDOWS_JOB_RUNNER_EXE
  if (envPath && existsSync(envPath)) return envPath

  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    // Source layout: _bmad-ui/scripts/server/runtime/ -> _bmad-ui/native/...
    path.resolve(here, "../../../native/windows-job-runner/bin/bmad-ui-job-runner-x64.exe"),
    // Compiled/dist layout fallback.
    path.resolve(here, "../../native/windows-job-runner/bin/bmad-ui-job-runner-x64.exe"),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(
    `Windows job runner helper not found. Set BMAD_UI_WINDOWS_JOB_RUNNER_EXE or build _bmad-ui/native/windows-job-runner (x64). Tried: ${candidates.join(", ")}`,
  )
}

function quoteWindowsArg(arg: string): string {
  if (arg.length === 0) return '""'
  if (!/[\s\t\n\v"]/.test(arg)) return arg
  let result = '"'
  for (let i = 0; i < arg.length; i++) {
    let backslashes = 0
    while (i < arg.length && arg[i] === "\\") {
      backslashes++
      i++
    }
    if (i === arg.length) {
      result += "\\".repeat(backslashes * 2)
      break
    }
    if (arg[i] === '"') {
      result += "\\".repeat(backslashes * 2 + 1) + '"'
    } else {
      result += "\\".repeat(backslashes) + arg[i]
    }
  }
  result += '"'
  return result
}

function windowsCommandLine(command: string, args: string[]): string {
  return [command, ...args].map(quoteWindowsArg).join(" ")
}

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv | null | undefined, name: string): string | undefined {
  if (!env) return undefined
  const direct = env[name]
  if (typeof direct === "string") return direct
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === "string") return value
  }
  return undefined
}

function resolveWindowsCommand(command: string, cwd: string | undefined, env: NodeJS.ProcessEnv | null): string {
  const hasSep = command.includes("\\") || command.includes("/")
  const isAbs = path.win32.isAbsolute(command) || /^[a-zA-Z]:[\\/]/.test(command) || command.startsWith("\\\\")
  if (isAbs) return command
  if (hasSep) {
    // Relative path: resolve against spawn cwd so helper does not resolve
    // relative to the parent process cwd.
    return cwd ? path.resolve(cwd, command) : path.resolve(command)
  }
  // Bare command name: search cwd then PATH using PATHEXT (case-insensitive env).
  const envObj = env ?? process.env
  const pathValue = getEnvCaseInsensitive(envObj, "Path") ?? getEnvCaseInsensitive(envObj, "PATH") ?? ""
  const pathextValue =
    getEnvCaseInsensitive(envObj, "PATHEXT") ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD"
  const dirs = [cwd ?? process.cwd(), ...pathValue.split(";").filter(Boolean)]
  const exts = pathextValue
    .split(";")
    .filter(Boolean)
    .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`))
  const hasExt = path.extname(command) !== ""
  const names = hasExt ? [command] : [command, ...exts.map((ext) => command + ext)]
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.win32.isAbsolute(dir) || /^[a-zA-Z]:[\\/]/.test(dir) || dir.startsWith("\\\\")
        ? path.win32.resolve(dir, name)
        : path.resolve(dir, name)
      try {
        if (existsSync(candidate)) return candidate
      } catch {
        // continue
      }
    }
  }
  return command
}

function isWindowsBatchCommand(command: string): boolean {
  const lower = command.toLowerCase()
  return lower.endsWith(".cmd") || lower.endsWith(".bat")
}

/**
 * Minimal ChildProcess-like wrapper around the helper process.
 *
 * The wrapper exposes the helper's stdio to callers (so ACP stdout/stdin keep
 * working), but emits exit/close based on the *target* process exit reported by
 * the helper over a control pipe. This preserves existing call-site behavior.
 *
 * After the target exits, the helper may stay alive as a "holder" so the Job
 * Object remains open until bmad-ui explicitly releases it. Releasing closes the
 * control pipe (and kills the helper if needed), which closes the Job handle and
 * triggers KILL_ON_JOB_CLOSE for any lingering descendants.
 */
class WindowsJobRunnerChild extends EventEmitter {
  pid?: number
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  stdin: Writable | null
  stdout: Readable | null
  stderr: Readable | null
  readonly spawnargs: string[] = []
  readonly spawnfile: string = ""
  killed = false
  connected = false
  readonly channel = null
  readonly stdio: [Writable | null, Readable | null, Readable | null, null, null]

  readonly helperPid: number | undefined
  private readonly helper: ChildProcess
  private controlSocket: Socket | null = null
  private controlEverAttached = false
  private controlUnavailable = false
  private releasedFlag = false
  private exitEmitted = false
  private closeEmitted = false
  private spawnErrorEmitted = false
  private targetExitCode: number | null = null
  private terminateRequested = false
  private forceReleaseRequested = false

  constructor(helper: ChildProcess, stdinProxy: Writable | null) {
    super()
    this.helper = helper
    this.helperPid = helper.pid
    this.pid = helper.pid
    this.stdin = stdinProxy
    this.stdout = helper.stdout
    this.stderr = helper.stderr
    this.stdio = [this.stdin, this.stdout, this.stderr, null, null]

    helper.once("error", (error) => {
      // Spawn/transport failure before target exit: surface error and emit a
      // terminal exit/close path so callers do not hang.
      if (!this.exitEmitted) {
        this.cleanupAfterTerminalHelperFailure()
        this.emit("error", error)
        // Must not emit (null,null): liveness filters treat that as running.
        this.emitTargetExit(1, null)
        return
      }
      // After target exit the holder/helper may still fail; ignore.
    })

    helper.once("exit", (code, signal) => {
      this.handleHelperExit(code, signal)
    })
    // Some spawn failures emit error/close without exit; handle close as fallback.
    helper.once("close", (code, signal) => {
      this.handleHelperExit(code, signal)
    })
  }

  get released(): boolean {
    return this.releasedFlag
  }

  attachControlSocket(socket: Socket): void {
    if (this.releasedFlag || this.forceReleaseRequested) {
      try {
        socket.destroy()
      } catch {
        // ignore
      }
      return
    }
    this.controlSocket = socket
    this.controlEverAttached = true
    let buffer = ""
    socket.setEncoding("utf8")
    socket.on("data", (chunk: string) => {
      buffer += chunk
      let idx = buffer.indexOf("\n")
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        this.handleControlLine(line)
        idx = buffer.indexOf("\n")
      }
    })
    socket.on("error", () => {
      // If helper is already gone we'll observe helper exit; otherwise keep holder.
    })
    socket.on("close", () => {
      if (this.controlSocket === socket) this.controlSocket = null
    })

    if (this.terminateRequested) this.trySendControl("terminate")
    if (this.forceReleaseRequested) this.destroyControlSocket()
  }

  private handleControlLine(line: string): void {
    if (line.startsWith("exit:")) {
      const raw = line.slice("exit:".length)
      const code = Number.parseInt(raw, 10)
      this.targetExitCode = Number.isFinite(code) ? code : null
      this.emitTargetExit(this.targetExitCode, null)
      return
    }
    if (line.startsWith("spawn_error:")) {
      const raw = line.slice("spawn_error:".length)
      const winerr = Number.parseInt(raw, 10)
      this.emitSpawnError(Number.isFinite(winerr) ? winerr : 0)
    }
  }

  private emitSpawnError(winerr: number): void {
    if (this.spawnErrorEmitted || this.exitEmitted) return
    this.spawnErrorEmitted = true
    const err = new Error(`Failed to spawn target process (winerr=${winerr})`) as NodeJS.ErrnoException
    if (winerr === 2 || winerr === 3) err.code = "ENOENT" // ERROR_FILE_NOT_FOUND / ERROR_PATH_NOT_FOUND
    else if (winerr === 5) err.code = "EACCES"
    err.syscall = "CreateProcessW"
    ;(err as NodeJS.ErrnoException & { errno?: number }).errno = -Math.abs(winerr)
    this.cleanupAfterTerminalHelperFailure()
    this.emit("error", err)
    // Emit a terminal exit/close so callers do not hang. Must not be (null,null).
    this.emitTargetExit(1, null)
  }

  private destroyStdin(): void {
    const stdin = this.stdin
    this.stdin = null
    if (!stdin) return
    try {
      stdin.destroy()
    } catch {
      // ignore
    }
  }

  private destroyControlSocket(): void {
    const socket = this.controlSocket
    this.controlSocket = null
    if (!socket) return
    try {
      socket.destroy()
    } catch {
      // ignore
    }
  }

  private scheduleTerminateFallbackAfterWriteError(): void {
    if (this.releasedFlag || this.forceReleaseRequested) return
    if (this.helper.exitCode !== null || this.helper.signalCode !== null) return
    // Bounded fallback: async control-pipe failure can drop a terminate message
    // after write() accepted/queued it. Reuse the existing release path (Job
    // Object / helper-handle close) so the target cannot be left running.
    void this.forceReleaseJob(5000).catch(() => {})
  }

  handleControlUnavailable(): void {
    // Control can never attach (connect timeout/failure). If terminate was
    // requested before attachment, there is no replay path left; escalate.
    this.controlUnavailable = true
    if (!this.terminateRequested) return
    this.scheduleTerminateFallbackAfterWriteError()
  }

  private trySendControl(message: "terminate" | "release"): boolean {
    const socket = this.controlSocket
    if (!socket || socket.destroyed || !socket.writable) {
      if (message === "terminate") this.scheduleTerminateFallbackAfterWriteError()
      return false
    }
    try {
      socket.write(`${message}\n`, (err) => {
        if (!err) return
        if (message !== "terminate") return
        this.scheduleTerminateFallbackAfterWriteError()
      })
      // false means backpressure (bytes queued), not delivery failure.
      return true
    } catch {
      if (message === "terminate") this.scheduleTerminateFallbackAfterWriteError()
      return false
    }
  }

  private emitTargetExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitEmitted) return
    this.exitEmitted = true
    this.exitCode = code
    this.signalCode = signal
    // Destroy caller-facing stdin on terminal target outcome.
    this.destroyStdin()
    this.emit("exit", code, signal)
    // Defer close until stdio streams close when present; otherwise emit now.
    this.maybeEmitClose()
  }

  private maybeEmitClose(): void {
    if (!this.exitEmitted || this.closeEmitted) return
    const stdoutDone =
      !this.stdout ||
      (this.stdout as Readable & { destroyed?: boolean }).destroyed ||
      (this.stdout as Readable & { readableEnded?: boolean }).readableEnded
    const stderrDone =
      !this.stderr ||
      (this.stderr as Readable & { destroyed?: boolean }).destroyed ||
      (this.stderr as Readable & { readableEnded?: boolean }).readableEnded
    if (stdoutDone && stderrDone) {
      this.closeEmitted = true
      this.emit("close", this.exitCode, this.signalCode)
      return
    }
    let pending = 0
    const done = () => {
      pending -= 1
      if (pending <= 0 && !this.closeEmitted && this.exitEmitted) {
        this.closeEmitted = true
        this.emit("close", this.exitCode, this.signalCode)
      }
    }
    const watch = (stream: Readable | null) => {
      if (!stream) return
      const s = stream as Readable & { destroyed?: boolean; readableEnded?: boolean }
      if (s.destroyed || s.readableEnded) return
      pending += 1
      stream.once("close", done)
      stream.once("end", () => {
        // Some streams emit end without close in edge cases; rely on close too.
      })
    }
    watch(this.stdout)
    watch(this.stderr)
    if (pending === 0 && !this.closeEmitted) {
      this.closeEmitted = true
      this.emit("close", this.exitCode, this.signalCode)
    }
  }

  private cleanupAfterTerminalHelperFailure(): void {
    this.releasedFlag = true
    activeHolders.delete(this)
    this.destroyStdin()
    this.destroyControlSocket()
  }

  private handleHelperExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.closeEmitted && this.releasedFlag) return
    // Helper exited: holder is gone either way.
    this.releasedFlag = true
    activeHolders.delete(this)
    this.destroyControlSocket()
    this.destroyStdin()

    if (!this.exitEmitted) {
      // Target exit was not reported; report helper exit as terminal failure.
      // Never emit (null,null) — liveness filters treat that as still running.
      const safeCode = code === null && signal === null ? 1 : code
      this.emitTargetExit(safeCode, signal)
      return
    }
    // Target exit was already reported; helper exit means holder released.
    this.maybeEmitClose()
  }

  release(): void {
    if (this.releasedFlag) return
    this.releasedFlag = true
    this.forceReleaseRequested = true
    // Keep holder registered until helper exit/close so service shutdown can
    // still observe and force-release a helper that outlives logical exit/release.
    const hadControl = this.controlEverAttached
    // Disconnect control pipe; helper treats disconnect/EOF as release and
    // exits, closing the Job handle (KILL_ON_JOB_CLOSE). Do not queue a
    // "release" control message and then destroy the socket before it flushes.
    this.destroyControlSocket()
    this.destroyStdin()
    try {
      // Closing helper stdin is harmless; helper does not read it after config.
      this.helper.stdin?.destroy()
    } catch {
      // ignore
    }
    if (!hadControl && this.helper.exitCode === null && this.helper.signalCode === null) {
      // No control channel ever attached: helper may be waiting in no-client
      // "wait for job empty" mode. Force-close via owned helper handle (never PID).
      try {
        this.helper.kill()
      } catch {
        // ignore
      }
    }
  }

  async forceReleaseJob(timeoutMs: number): Promise<void> {
    this.release()
    this.destroyStdin()
    if (this.helper.exitCode !== null || this.helper.signalCode !== null) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          if (this.helper.exitCode === null && this.helper.signalCode === null) this.helper.kill()
        } catch {
          // ignore
        }
        resolve()
      }, Math.max(0, timeoutMs))
      this.helper.once("exit", () => {
        clearTimeout(timer)
        resolve()
      })
      this.helper.once("close", () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  kill(_signal?: NodeJS.Signals | number): boolean {
    this.killed = true
    // Graceful/normal kill: terminate the target process but keep the job/holder
    // alive so descendants are not killed immediately. Service/runtime shutdown
    // performs the grace wait and then calls forceReleaseJob() to close the job.
    this.terminateRequested = true
    this.destroyStdin()
    if (this.helper.exitCode !== null || this.helper.signalCode !== null) return true

    const socket = this.controlSocket
    const socketUsable = !!socket && !socket.destroyed && socket.writable
    if (!socketUsable) {
      // Control not attached yet: keep terminate pending so attachControlSocket()
      // can replay it. Do not force-release during normal startup before attach.
      // If connect already failed, or the channel was lost after a prior attach,
      // there is no replay path left; escalate now.
      if (!this.controlEverAttached && !this.controlUnavailable) return true
      this.scheduleTerminateFallbackAfterWriteError()
      return false
    }

    if (this.trySendControl("terminate")) return true
    // Synchronous write failure on an attached socket: schedule bounded fallback
    // so callers that ignore the boolean (or cannot escalate) do not leave the
    // target/job running. Async write errors are handled by trySendControl().
    this.scheduleTerminateFallbackAfterWriteError()
    return false
  }

  send(): boolean {
    return false
  }
  disconnect(): void {}
  unref(): this {
    this.helper.unref()
    return this
  }
  ref(): this {
    this.helper.ref()
    return this
  }
}

/** Holder registry for helpers that have outlived their logical target exit. */
const activeHolders = new Set<WindowsJobRunnerChild>()

export function snapshotWindowsJobHelpers(): ChildProcess[] {
  return Array.from(activeHolders) as unknown as ChildProcess[]
}

export function releaseAllWindowsJobHelpers(): void {
  for (const holder of Array.from(activeHolders)) {
    holder.release()
  }
}

function connectControlPipe(pipeName: string, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const attempt = () => {
      const socket = createConnection(pipeName)
      const onError = (error: Error) => {
        socket.destroy()
        if (Date.now() - started >= timeoutMs) {
          reject(error)
          return
        }
        setTimeout(attempt, 50)
      }
      socket.once("error", onError)
      socket.once("connect", () => {
        socket.removeListener("error", onError)
        resolve(socket)
      })
    }
    attempt()
  })
}

export function shouldUseWindowsJobRunner(): boolean {
  return process.platform === "win32"
}

/**
 * Spawn a process via the Windows Job Object helper (x64-only).
 *
 * The helper owns a Job Object (KILL_ON_JOB_CLOSE, no breakaway), creates the
 * target suspended, assigns it before resume, then proxies stdio and waits.
 *
 * The returned ChildProcess is a wrapper whose exit/close reflect the target's
 * exit/close. After logical target exit the helper is kept alive as a holder so
 * lingering descendants in the job can still be terminated by service/runtime
 * shutdown (force release closes helper => closes job).
 */
export function spawnWindowsJobRunner(spec: WindowsJobRunnerSpawnSpec): ChildProcess {
  if (process.platform !== "win32") {
    throw new Error("spawnWindowsJobRunner is only supported on Windows")
  }

  const helperExe = resolveWindowsJobRunnerExePath()
  const controlPipe = `\\\\.\\pipe\\bmad-ui-job-runner-${process.pid}-${randomUUID()}`
  const helper = spawn(helperExe, [], {
    stdio: ["pipe", spec.stdout === "pipe" ? "pipe" : "ignore", spec.stderr === "pipe" ? "pipe" : "ignore"],
    windowsHide: true,
    detached: false,
    env: process.env,
  })

  const stdinProxy = new PassThrough()
  const helperStdin = helper.stdin
  if (!helperStdin) {
    stdinProxy.destroy(new Error("Windows job runner helper stdin unavailable"))
  } else {
    helperStdin.once("error", () => {
      // Ignore EPIPE when helper exits early.
    })
    stdinProxy.once("error", () => {
      try {
        helperStdin.destroy()
      } catch {
        // ignore
      }
    })
    const configFrame = encodeConfig({ ...spec, controlPipe })
    helperStdin.write(configFrame)
    stdinProxy.pipe(helperStdin)
    if (spec.stdin === "ignore") {
      stdinProxy.end()
    }
  }

  const wrapper = new WindowsJobRunnerChild(helper, stdinProxy)
  activeHolders.add(wrapper)

  void connectControlPipe(controlPipe, 5000).then(
    (socket) => {
      if (wrapper.released) {
        socket.destroy()
        return
      }
      wrapper.attachControlSocket(socket)
    },
    () => {
      // No control pipe: graceful terminate cannot be delivered/replayed.
      // If terminate was already requested, escalate via bounded force-release.
      wrapper.handleControlUnavailable()
    },
  )

  return wrapper as unknown as ChildProcess
}

export function spawnManagedChild(
  command: string,
  args: string[],
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv | null
    stdio?: unknown
    windowsHide?: boolean
    shell?: boolean
    detached?: boolean
  },
): ChildProcess {
  if (!shouldUseWindowsJobRunner()) {
    return spawn(command, args, options as Parameters<typeof spawn>[2])
  }

  const stdio = options.stdio
  const stdin = Array.isArray(stdio) ? stdio[0] : stdio
  const stdout = Array.isArray(stdio) ? stdio[1] : stdio
  const stderr = Array.isArray(stdio) ? stdio[2] : stdio
  const toMode = (v: unknown): "pipe" | "ignore" => (v === "ignore" ? "ignore" : "pipe")
  const cwd = typeof options.cwd === "string" ? options.cwd : undefined
  const env = (options.env as NodeJS.ProcessEnv | undefined) ?? null
  const windowsHide = options.windowsHide ?? true

  const wantsShell = options.shell === true
  if (wantsShell) {
    const comspec = resolveWindowsCommand(getEnvCaseInsensitive(env ?? process.env, "ComSpec") ?? process.env.ComSpec ?? "cmd.exe", cwd, env)
    return spawnWindowsJobRunner({
      command: comspec,
      args: ["/d", "/s", "/c", command],
      cwd,
      env,
      windowsHide,
      stdin: toMode(stdin),
      stdout: toMode(stdout),
      stderr: toMode(stderr),
    })
  }

  const resolvedCommand = resolveWindowsCommand(command, cwd, env)
  if (isWindowsBatchCommand(resolvedCommand) || isWindowsBatchCommand(command)) {
    const comspec = resolveWindowsCommand(getEnvCaseInsensitive(env ?? process.env, "ComSpec") ?? process.env.ComSpec ?? "cmd.exe", cwd, env)
    return spawnWindowsJobRunner({
      command: comspec,
      args: ["/d", "/s", "/c", windowsCommandLine(resolvedCommand, args)],
      cwd,
      env,
      windowsHide,
      stdin: toMode(stdin),
      stdout: toMode(stdout),
      stderr: toMode(stderr),
    })
  }

  return spawnWindowsJobRunner({
    command: resolvedCommand,
    args,
    cwd,
    env,
    windowsHide,
    stdin: toMode(stdin),
    stdout: toMode(stdout),
    stderr: toMode(stderr),
  })
}
