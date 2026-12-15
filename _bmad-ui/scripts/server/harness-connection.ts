import type { ChildProcess } from "node:child_process"
import { spawnManagedChild } from "./runtime/windows-job-runner.ts"
import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import { Readable, Writable } from "node:stream"
import * as acp from "@agentclientprotocol/sdk"
import type { HarnessRuntimeConfig } from "./harness-registry.ts"

import { assertChildLaunchAdmissionOpen, stopRuntimeProcessTrees } from "./runtime/sessions.ts"

export const runningHarnessChecks = new Set<ChildProcess>()

const DEFAULT_INITIALIZE_TIMEOUT_MS = 15_000
const CHILD_STOP_TIMEOUT_MS = 1_000
const CHILD_EXIT_CLASSIFICATION_GRACE_MS = 250
const SENSITIVE_ENVIRONMENT_KEY =
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTHORIZATION)(?:_|$)/i
const CONNECTION_ENVIRONMENT_KEY =
  /(?:^|_)(?:DATABASE|DB|REDIS|MONGO(?:DB)?|POSTGRES(?:QL)?|MYSQL|MARIADB|SMTP|AMQP|SENTRY)(?:_[A-Z0-9]+)*(?:_URL|_URI|_DSN)$/i

// Ambient credentials stay in the app process; explicitly configure them for a harness that needs them.
export function buildHarnessEnvironment(
  harnessEnv: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const environment = { ...process.env }
  for (const name of Object.keys(environment)) {
    if (
      Object.prototype.hasOwnProperty.call(harnessEnv, name) ||
      (!SENSITIVE_ENVIRONMENT_KEY.test(name) && !CONNECTION_ENVIRONMENT_KEY.test(name))
    ) {
      continue
    }
    delete environment[name]
  }
  return { ...environment, ...harnessEnv }
}

export type HarnessCheckResult =
  | { ok: true; protocolVersion: number; durationMs: number }
  | {
      ok: false
      code:
        | "command-not-found"
        | "spawn-failed"
        | "early-exit"
        | "not-acp"
        | "timeout"
        | "invalid-cwd"
      message: string
      durationMs: number
    }

type CheckOutcome =
  | { type: "initialized"; protocolVersion: number }
  | { type: "protocol-error" }
  | { type: "exit"; code: number | null }
  | { type: "spawn-error"; code?: string }
  | { type: "timeout" }

export async function resolveHarnessWorkingDirectory(
  projectRoot: string,
  configuredCwd: string | null
): Promise<string> {
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(projectRoot)
  } catch {
    throw new Error("Project directory is unavailable")
  }
  if (configuredCwd === null || configuredCwd === "") return canonicalRoot

  let candidate: string
  try {
    candidate = await realpath(path.resolve(canonicalRoot, configuredCwd))
  } catch {
    throw new Error("Configured working directory is unavailable")
  }
  const relative = path.relative(canonicalRoot, candidate)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Configured working directory is outside the project")
  }
  try {
    if (!(await stat(candidate)).isDirectory()) throw new Error("Not a directory")
  } catch {
    throw new Error("Configured working directory must be a project directory")
  }
  return candidate
}

export async function checkHarnessConnection(
  harness: HarnessRuntimeConfig,
  projectRoot: string,
  timeoutMs = DEFAULT_INITIALIZE_TIMEOUT_MS
): Promise<HarnessCheckResult> {
  const startedAt = Date.now()
  let cwd: string
  try {
    cwd = await resolveHarnessWorkingDirectory(projectRoot, harness.cwd)
  } catch {
    return failure(
      "invalid-cwd",
      "Choose an existing working directory inside the active project.",
      startedAt
    )
  }

  assertChildLaunchAdmissionOpen()
  let child: ChildProcess
  try {
    child = spawnManagedChild(harness.command, harness.args, {
      cwd,
      env: buildHarnessEnvironment(harness.env),
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      detached: process.platform !== "win32",
    })
  } catch {
    return failure(
      "spawn-failed",
      "Unable to start the configured command. Check its permissions and arguments.",
      startedAt
    )
  }
  runningHarnessChecks.add(child)

  let timeout: ReturnType<typeof setTimeout> | undefined
  const spawned = new Promise<CheckOutcome>((resolve) => {
    child.once("error", (error: NodeJS.ErrnoException) => {
      resolve({ type: "spawn-error", code: error.code })
    })
  })
  const exited = new Promise<CheckOutcome>((resolve) => {
    child.once("exit", (code) => resolve({ type: "exit", code }))
  })

  let outcome: CheckOutcome
  try {
    if (!child.stdin || !child.stdout) {
      outcome = { type: "protocol-error" }
    } else {
      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
      )
      const initialized = acp
        .client({ name: "bmad-ui-harness-check" })
        .connectWith(stream, (context) =>
          context.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
          })
        )
        .then(
          (result): CheckOutcome => ({
            type: "initialized",
            protocolVersion: result.protocolVersion,
          }),
          (): CheckOutcome => ({ type: "protocol-error" })
        )
      const timedOut = new Promise<CheckOutcome>((resolve) => {
        timeout = setTimeout(() => resolve({ type: "timeout" }), timeoutMs)
      })
      outcome = await Promise.race([initialized, exited, spawned, timedOut])
      if (outcome.type === "protocol-error" && child.exitCode === null) {
        let classificationTimer: ReturnType<typeof setTimeout> | undefined
        const exitDuringClassification = await Promise.race([
          exited,
          new Promise<null>((resolve) => {
            classificationTimer = setTimeout(
              () => resolve(null),
              CHILD_EXIT_CLASSIFICATION_GRACE_MS
            )
          }),
        ])
        if (classificationTimer) clearTimeout(classificationTimer)
        if (exitDuringClassification?.type === "exit") outcome = exitDuringClassification
      }
    }
  } finally {
    if (timeout) clearTimeout(timeout)
    try {
      await stopChild(child)
    } finally {
      runningHarnessChecks.delete(child)
    }
  }

  switch (outcome.type) {
    case "initialized":
      return outcome.protocolVersion === acp.PROTOCOL_VERSION
        ? { ok: true, protocolVersion: outcome.protocolVersion, durationMs: Date.now() - startedAt }
        : failure(
            "not-acp",
            "The command did not negotiate the supported ACP protocol version.",
            startedAt
          )
    case "spawn-error":
      return outcome.code === "ENOENT"
        ? failure(
            "command-not-found",
            "Command not found. Check the executable path and PATH.",
            startedAt
          )
        : failure(
            "spawn-failed",
            "Unable to start the configured command. Check its permissions and arguments.",
            startedAt
          )
    case "exit":
      return outcome.code === 0
        ? failure(
            "not-acp",
            "The command exited without completing ACP initialize over stdio.",
            startedAt
          )
        : failure(
            "early-exit",
            "The command exited before completing ACP initialize. Check its startup configuration.",
            startedAt
          )
    case "protocol-error":
      return failure(
        "not-acp",
        "The command did not return a valid ACP initialize response over stdio.",
        startedAt
      )
    case "timeout":
      return failure(
        "timeout",
        "ACP initialize timed out. Check that the command starts an ACP agent over stdio.",
        startedAt
      )
  }
}

function failure(
  code: Extract<HarnessCheckResult, { ok: false }>["code"],
  message: string,
  startedAt: number
): HarnessCheckResult {
  return { ok: false, code, message, durationMs: Date.now() - startedAt }
}

async function stopChild(child: ChildProcess): Promise<void> {
  await stopRuntimeProcessTrees([child], CHILD_STOP_TIMEOUT_MS, CHILD_STOP_TIMEOUT_MS)
}

