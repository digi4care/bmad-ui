import type { ChildProcess } from "node:child_process"
import { spawnManagedChild } from "./runtime/windows-job-runner.ts"
import { randomUUID } from "node:crypto"
import { createWriteStream } from "node:fs"
import { appendFile, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import type { ServerResponse } from "node:http"
import path from "node:path"
import { Readable, Writable } from "node:stream"
import * as acp from "@agentclientprotocol/sdk"
import type { SessionNotification } from "@agentclientprotocol/sdk"
import { buildHarnessEnvironment, resolveHarnessWorkingDirectory } from "./harness-connection.ts"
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
  restoreOnRestart?: boolean
}

type SessionEvent = Record<string, unknown> & { seq: number; type: string }

type SessionRuntime = {
  state: AcpSessionState
  protocolAgentSessionId: string | null
  child: ChildProcess
  connection: acp.ClientConnection | null
  connectionClosed: boolean
  terminalDrainComplete: boolean
  terminalDrainTimer: NodeJS.Timeout | null
  events: SessionEvent[]
  nextSeq: number
  subscribers: Set<ServerResponse>
  stderrTail: string
  stderrCarry: string
  stderrEnded: boolean
  pendingChunkSuffixByType: Partial<Record<AgentTextChunkType, string>>
  promptInFlight: boolean
  promptSettled: Promise<void> | null
  cancelRequested: boolean
  cancelNotificationPending: boolean
  queuedPrompts: string[]
  pendingPermissions: Map<string, PendingPermission>
  pendingConfigOption: { configId: string; value: string } | null
  lastSetConfigOption: { configId: string; value: string } | null
  statePath: string
  eventsPath: string
  persistenceQueue: Promise<void>
  persistedEventCount: number
  persistenceError: string | null
  secretValues: readonly string[]
  handleToRaw: Map<string, string>
  rawToHandle: Map<string, string>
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
  return [
    ...new Set([...values].filter((value): value is string => typeof value === "string" && value.length > 0)),
  ].sort((a, b) => b.length - a.length)
}

export interface HarnessSecretResolver {
  getRuntimeConfig(id: string): Promise<Pick<HarnessRuntimeConfig, "env">>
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

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      configurable: true,
      enumerable: true,
      writable: true,
    })
    return
  }
  target[key] = value
}

const REDACTION_SCHEMA_KEYS: Record<string, true> = {
  _meta: true,
  additionalDirectories: true,
  agentSessionId: true,
  amount: true,
  annotations: true,
  audience: true,
  availableCommands: true,
  availableModes: true,
  background: true,
  blob: true,
  cancel: true,
  capabilities: true,
  category: true,
  code: true,
  command: true,
  compactionId: true,
  configId: true,
  configOptions: true,
  content: true,
  cost: true,
  createdAt: true,
  currency: true,
  currentModeId: true,
  currentValue: true,
  cwd: true,
  data: true,
  description: true,
  endedAt: true,
  entries: true,
  error: true,
  exitCode: true,
  exitStatus: true,
  group: true,
  groupId: true,
  harnessId: true,
  harnessLabel: true,
  hint: true,
  icons: true,
  id: true,
  input: true,
  kind: true,
  lastError: true,
  lastModified: true,
  line: true,
  locations: true,
  message: true,
  messageId: true,
  mimeType: true,
  modeId: true,
  modes: true,
  name: true,
  newText: true,
  oldText: true,
  optionId: true,
  options: true,
  outcome: true,
  output: true,
  path: true,
  plan: true,
  planId: true,
  priority: true,
  projectRoot: true,
  rawInput: true,
  rawOutput: true,
  recipientMessageId: true,
  recipientSessionId: true,
  requestId: true,
  resource: true,
  restoreOnRestart: true,
  role: true,
  senderMessageId: true,
  senderSessionId: true,
  seq: true,
  sessionId: true,
  sessionUpdate: true,
  severity: true,
  signal: true,
  size: true,
  state: true,
  status: true,
  stderrLogPath: true,
  stopReason: true,
  summary: true,
  terminalId: true,
  text: true,
  title: true,
  toolCall: true,
  toolCallId: true,
  type: true,
  updatedAt: true,
  uri: true,
  used: true,
  value: true,
}
const SCHEMA_CONTROL_VALUES: Readonly<Record<string, Readonly<Record<string, true>>>> = {
  type: {
    text: true,
    image: true,
    audio: true,
    resource: true,
    resource_link: true,
    tool_use: true,
    tool_result: true,
    json: true,
    binary: true,
  },
}

const MIN_EMBEDDED_SECRET_PREFIX_LENGTH = 8

function redactEmbeddedSecretPrefixFragments(
  text: string,
  secretValues: readonly string[],
): string {
  let redacted = text
  for (const secret of secretValues) {
    const minimumPrefixLength = Math.max(
      MIN_EMBEDDED_SECRET_PREFIX_LENGTH,
      Math.ceil(secret.length / 2),
    )
    if (minimumPrefixLength >= secret.length) continue
    const prefix = secret.slice(0, minimumPrefixLength)
    let searchIndex = 0
    while (searchIndex < redacted.length) {
      const index = redacted.indexOf(prefix, searchIndex)
      if (index === -1) break
      let matchLength = minimumPrefixLength
      while (
        matchLength < secret.length &&
        index + matchLength < redacted.length &&
        redacted.charCodeAt(index + matchLength) === secret.charCodeAt(matchLength)
      ) {
        matchLength += 1
      }
      redacted =
        redacted.slice(0, index) +
        REDACTED_SECRET_MARKER +
        redacted.slice(index + matchLength)
      searchIndex = index + REDACTED_SECRET_MARKER.length
    }
  }
  return redacted
}

// Root-only dispatch/control string values. Protection is limited to exact known
// values on direct properties of an event/state root object: nested/user-controlled
// payloads may also use names like `type`, `status`, or `role` and must still be
// fully redacted/suffix-masked. Full secret-value replacement always runs first;
// suffix masking is skipped only for an exact known value when full-secret
// replacement did not change it (a full/contained configured secret still
// redacts). Partial secret-prefix/suffix carry collisions must not mutate these
// canonical protocol control literals.
const ROOT_EVENT_SAFE_SUFFIX_VALUES: Readonly<Record<string, Readonly<Record<string, true>>>> = {
  status: {
    starting: true,
    active: true,
    stopping: true,
    closed: true,
    failed: true,
  },
  stopReason: {
    end_turn: true,
    max_tokens: true,
    max_turn_requests: true,
    refusal: true,
    cancelled: true,
    error: true,
  },
  type: {
    session_status: true,
    session_error: true,
    session_closed: true,
    prompt_sent: true,
    prompt_completed: true,
    prompt_cancelled: true,
    permission_request: true,
    permission_resolved: true,
    current_mode_update: true,
    config_option_update: true,
    user_message_chunk: true,
    user_message: true,
    agent_message_chunk: true,
    agent_message: true,
    agent_thought_chunk: true,
    agent_thought: true,
    state_update: true,
    tool_call: true,
    tool_call_content_chunk: true,
    tool_call_update: true,
    terminal_update: true,
    terminal_output_chunk: true,
    plan: true,
    plan_update: true,
    plan_removed: true,
    available_commands_update: true,
    session_info_update: true,
    usage_update: true,
    notice: true,
    compaction_update: true,
    compaction_summary_chunk: true,
    replay_complete: true,
    subagent_update: true,
    session_message: true,
    session_message_chunk: true,
  },
}


function redactSecretPrefixFragmentsBeforeEmbeddedRedactionMarkers(
  text: string,
  secretValues: readonly string[],
): string {
  if (secretValues.length === 0 || !text.includes(REDACTED_SECRET_MARKER)) return text
  const marker = REDACTED_SECRET_MARKER
  let out = ""
  let cursor = 0
  let changed = false
  while (cursor < text.length) {
    const markerIndex = text.indexOf(marker, cursor)
    if (markerIndex === -1) {
      out += text.slice(cursor)
      break
    }
    let afterMarkerEnd = markerIndex + marker.length
    while (text.startsWith(marker, afterMarkerEnd)) afterMarkerEnd += marker.length
    if (afterMarkerEnd === text.length) {
      // Trailing marker run: preserve for carry-aware trailing handling.
      out += text.slice(cursor)
      break
    }
    let segment = out + text.slice(cursor, markerIndex)
    let removePrefix = 0
    let removeSuffix = 0

    // Preserve existing behavior: a secret-prefix fragment immediately before a
    // literal/embedded marker is unsafe even when text after the marker is
    // unrelated. Strip >=2-char prefix carries (1-char coincidences stay).
    let carryLength = secretCarryLength(segment, secretValues)
    while (carryLength >= 2) {
      segment = segment.slice(0, segment.length - carryLength)
      removePrefix += carryLength
      changed = true
      carryLength = secretCarryLength(segment, secretValues)
    }

    // If the marker was inserted between two chunks that split a configured
    // secret, bytes after the marker may continue that same secret. Find the
    // best exact/partial continuation against the original prefix boundary.
    {
      const originalSegment = (out + text.slice(cursor, markerIndex))
      for (const secret of secretValues) {
        const maxPrefix = Math.min(secret.length - 1, originalSegment.length)
        for (let prefixLength = maxPrefix; prefixLength >= 1; prefixLength -= 1) {
          if (prefixLength < 2 && removeSuffix > 0) continue
          if (!originalSegment.endsWith(secret.slice(0, prefixLength))) continue
          const remainder = secret.slice(prefixLength)
          let matched = 0
          const available = text.length - afterMarkerEnd
          while (
            matched < remainder.length &&
            matched < available &&
            text.charCodeAt(afterMarkerEnd + matched) === remainder.charCodeAt(matched)
          ) {
            matched += 1
          }
          const exactFullSplit = matched === remainder.length
          const partialContinuationAtEndOfText =
            prefixLength >= 2 &&
            matched >= 2 &&
            matched === available &&
            matched < remainder.length
          if (!exactFullSplit && !partialContinuationAtEndOfText) continue
          if (
            prefixLength > removePrefix ||
            (prefixLength === removePrefix && matched > removeSuffix)
          ) {
            // Ensure the prefix is removed from the emitted segment even when it
            // was below the >=2 carry threshold (exact full split, 1-char side).
            if (prefixLength > removePrefix) {
              segment = originalSegment.slice(0, originalSegment.length - prefixLength)
              removePrefix = prefixLength
              changed = true
            } else if (prefixLength > 0 && originalSegment.length - prefixLength < segment.length) {
              segment = originalSegment.slice(0, originalSegment.length - prefixLength)
              changed = true
            }
            removeSuffix = matched
          }
          if (exactFullSplit && prefixLength === removePrefix) break
        }
      }
      // Keep already-removed >=2 carry prefixes when no suffix continuation was
      // found; `segment` already reflects those removals.
      if (removePrefix > 0 && segment.length > originalSegment.length - removePrefix) {
        segment = originalSegment.slice(0, originalSegment.length - removePrefix)
      }
    }

    out = segment + text.slice(markerIndex, afterMarkerEnd)
    cursor = afterMarkerEnd + removeSuffix
  }
  return changed ? out : text
}

 function redactSnapshotTextSuffix(
   text: string,
   secretValues: readonly string[],
   trustedHandles?: ReadonlyMap<string, string>,
 ): string {
   if (trustedHandles?.has(text)) return text
   const normalized = redactSecretPrefixFragmentsBeforeEmbeddedRedactionMarkers(text, secretValues)
   let value = normalized
   while (value.endsWith(REDACTED_SECRET_MARKER)) {
     value = value.slice(0, value.length - REDACTED_SECRET_MARKER.length)
   }
   // Strip any existing trailing redaction marker(s) before carry detection: a
   // literal marker does not prove the preceding text is safe (a secret-prefix
   // fragment can remain before it). Re-run suffix carry detection on the
   // preceding text; preserve the already-redacted/normalized text when no 2+-char
   // secret-prefix carry remains.
   const carryLength = secretCarryLength(value, secretValues)
   // Ignore 1-char coincidences (e.g. "harmless" ending with "s" when a secret
   // starts with "s"); real secret-prefix fragments are longer and still masked.
   // Streaming chunk carry still uses secretCarryLength() directly for split secrets.
   if (carryLength < 2) return normalized
   const safePrefix = value.slice(0, value.length - carryLength)
   return `${safePrefix}${REDACTED_SECRET_MARKER}`
 }

function containsSecretPrefixFragment(text: string, secretValues: readonly string[]): boolean {
  for (const secret of secretValues) {
    const maxPrefixLength = Math.min(secret.length - 1, text.length)
    if (maxPrefixLength < 2) continue
    // Same 1-char false-positive policy as suffix masking: a 2+ char prefix of a
    // configured secret appearing anywhere in a selectable ID/value is a proper
    // fragment and must not be returned raw.
    if (text.includes(secret.slice(0, 2))) return true
  }
  return false
}

type AcpHandleKind = "mode_id" | "config_id" | "config_value" | "permission_option_id"

type AcpProjectionContext = Pick<SessionRuntime, "secretValues" | "handleToRaw" | "rawToHandle">

 function projectAcpString(session: AcpProjectionContext, kind: AcpHandleKind, raw: string): string {
   const fullyRedacted = redactSecretValues(raw, session.secretValues)
   const masked = redactSnapshotTextSuffix(fullyRedacted, session.secretValues, session.handleToRaw)
   const hasEmbeddedSecretFragment =
     masked === raw &&
     !session.handleToRaw.has(raw) &&
     containsSecretPrefixFragment(raw, session.secretValues)
   if (masked === raw && !hasEmbeddedSecretFragment) return raw
   const key = `${kind}\0${raw}`
   const existing = session.rawToHandle.get(key)
   if (existing) return existing
   const handle = `acph_${randomUUID().replaceAll("-", "")}`
   session.rawToHandle.set(key, handle)
   session.handleToRaw.set(handle, raw)
   return handle
 }

function resolveAcpHandle(session: SessionRuntime, value: string): string {
  return session.handleToRaw.get(value) ?? value
}

function projectConfigOptionValue(value: unknown, session: AcpProjectionContext): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return redactJsonValue(value, session.secretValues)
  }
  const record = value as Record<string, unknown>
  const projected: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(record)) {
    if (key === "value" && typeof child === "string") {
      projected[key] = projectAcpString(session, "config_value", child)
      continue
    }
    if (key === "options" && Array.isArray(child)) {
      projected[key] = child.map((item) => projectConfigOptionValue(item, session))
      continue
    }
    projected[key] = redactJsonValue(child, session.secretValues)
  }
  return projected
}

function projectConfigOptions(
  configOptions: AcpSessionState["configOptions"] | null | undefined,
  session: AcpProjectionContext,
): AcpSessionState["configOptions"] | null | undefined {
  if (!Array.isArray(configOptions)) return configOptions
  return configOptions.map((option) => {
    if (!option || typeof option !== "object" || Array.isArray(option)) {
      return redactJsonValue(option, session.secretValues) as acp.SessionConfigOption
    }
    const record = option as Record<string, unknown>
    const projected: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(record)) {
      if ((key === "id" || key === "configId") && typeof child === "string") {
        projected[key] = projectAcpString(session, "config_id", child)
        continue
      }
      if (key === "currentValue" && typeof child === "string") {
        projected[key] = projectAcpString(session, "config_value", child)
        continue
      }
      if (key === "options" && Array.isArray(child)) {
        projected[key] = child.map((item) => projectConfigOptionValue(item, session))
        continue
      }
      projected[key] = redactJsonValue(child, session.secretValues)
    }
    return projected as unknown as acp.SessionConfigOption
  })
}

function projectModes(
  modes: AcpSessionState["modes"] | null | undefined,
  session: AcpProjectionContext,
): AcpSessionState["modes"] | null | undefined {
  if (!modes || typeof modes !== "object" || Array.isArray(modes)) return modes
  const record = modes as Record<string, unknown>
  const projected: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(record)) {
    if (key === "currentModeId" && typeof child === "string") {
      projected[key] = projectAcpString(session, "mode_id", child)
      continue
    }
    if (key === "availableModes" && Array.isArray(child)) {
      projected[key] = child.map((mode) => {
        if (!mode || typeof mode !== "object" || Array.isArray(mode)) {
          return redactJsonValue(mode, session.secretValues)
        }
        const modeRecord = mode as Record<string, unknown>
        const projectedMode: Record<string, unknown> = {}
        for (const [modeKey, modeChild] of Object.entries(modeRecord)) {
          if (modeKey === "id" && typeof modeChild === "string") {
            projectedMode[modeKey] = projectAcpString(session, "mode_id", modeChild)
            continue
          }
          projectedMode[modeKey] = redactJsonValue(modeChild, session.secretValues)
        }
        return projectedMode
      })
      continue
    }
    projected[key] = redactJsonValue(child, session.secretValues)
  }
  return projected as AcpSessionState["modes"]
}

function projectPermissionOptions(
  options: Array<{ optionId: string; [key: string]: unknown }>,
  session: AcpProjectionContext,
): Array<{ optionId: string; [key: string]: unknown }> {
  return options.map((option) => {
    const projected: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(option)) {
      if (key === "optionId" && typeof child === "string") {
        projected[key] = projectAcpString(session, "permission_option_id", child)
        continue
      }
      projected[key] = redactJsonValue(child, session.secretValues)
    }
    return projected as { optionId: string; [key: string]: unknown }
  })
}

function projectRestoredSessionState(state: AcpSessionState, session: AcpProjectionContext): AcpSessionState {
  return {
    ...state,
    modes: projectModes(state.modes, session),
    configOptions: projectConfigOptions(state.configOptions, session),
  }
}

function projectRestoredSessionEvent(event: SessionEvent, session: AcpProjectionContext): SessionEvent {
  const type = String(event.type)
  if (type === "current_mode_update" && typeof event.currentModeId === "string") {
    return { ...event, currentModeId: projectAcpString(session, "mode_id", event.currentModeId) }
  }
  if (type === "config_option_update" && Array.isArray(event.configOptions)) {
    return {
      ...event,
      configOptions: projectConfigOptions(event.configOptions as AcpSessionState["configOptions"], session),
    }
  }
  if (type === "permission_request" && Array.isArray(event.options)) {
    return {
      ...event,
      options: projectPermissionOptions(event.options as Array<{ optionId: string; [key: string]: unknown }>, session),
    }
  }
  if (type === "permission_resolved") {
    const outcome = event.outcome
    if (outcome && typeof outcome === "object" && !Array.isArray(outcome)) {
      const outcomeRecord = outcome as Record<string, unknown>
      if (outcomeRecord.outcome === "selected" && typeof outcomeRecord.optionId === "string") {
        return {
          ...event,
          outcome: {
            ...outcomeRecord,
            optionId: projectAcpString(session, "permission_option_id", outcomeRecord.optionId),
          },
        }
      }
    }
  }
  return event
}

function projectRestoredSessionEvents(
  events: readonly SessionEvent[],
  session: AcpProjectionContext,
): SessionEvent[] {
  let projected: SessionEvent[] | null = null
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index] as SessionEvent
    const next = projectRestoredSessionEvent(event, session)
    if (next !== event) {
      if (projected === null) projected = events.slice(0, index)
      projected.push(next)
    } else if (projected !== null) {
      projected.push(event)
    }
  }
  return projected ?? [...events]
}

 function redactJsonValue<T>(
   value: T,
   secretValues: readonly string[],
   maskPartialSuffix = true,
   fieldKey?: string,
   rootProtectedControlValues?: Readonly<Record<string, Readonly<Record<string, true>>>>,
   rootControlValueAllowed = false,
   trustedHandles?: ReadonlyMap<string, string>,
   schemaContentObject = false,
 ): T {
   if (secretValues.length === 0) return value
   if (typeof value === "string") {
     const isKnownRootControlValue = rootControlValueAllowed
     const isKnownSchemaValue =
       schemaContentObject &&
       fieldKey === "type" &&
       Object.prototype.hasOwnProperty.call(SCHEMA_CONTROL_VALUES.type, value)
     const isKnownControlValue = isKnownRootControlValue || isKnownSchemaValue
     // Exact canonical control values are protocol structure, not payload text.
     // Preserve them even when a configured secret happens to equal the literal;
     // unknown values still receive full and partial redaction.
     const fullRedacted = isKnownControlValue
       ? value
       : redactSecretValues(value, secretValues)
     const snapshotSafe =
       maskPartialSuffix && !isKnownControlValue
         ? redactSnapshotTextSuffix(fullRedacted, secretValues, trustedHandles)
         : fullRedacted
     const safeValue =
       maskPartialSuffix && !isKnownControlValue
         ? redactEmbeddedSecretPrefixFragments(snapshotSafe, secretValues)
         : snapshotSafe
     return (safeValue === value ? value : (safeValue as T))
   }
   if (Array.isArray(value)) {
     let redactedItems: unknown[] | null = null
     for (let index = 0; index < value.length; index += 1) {
       const item = value[index] as unknown
       const redacted = redactJsonValue(
         item,
         secretValues,
         maskPartialSuffix,
         fieldKey,
         undefined,
         false,
         trustedHandles,
         schemaContentObject,
       )
       if (redacted !== item) {
         if (redactedItems === null) {
           redactedItems = value.slice(0, index)
         }
         redactedItems.push(redacted)
       } else if (redactedItems !== null) {
         redactedItems.push(item)
       }
     }
     return (redactedItems !== null ? (redactedItems as T) : value)
   }
   if (value && typeof value === "object") {
     const source = value as Record<string, unknown>
     let redactedRecord: Record<string, unknown> | null = null
     for (const key in source) {
       if (!Object.prototype.hasOwnProperty.call(source, key)) continue
       const child = source[key]
       const allowedRootValues =
         rootProtectedControlValues !== undefined &&
         Object.prototype.hasOwnProperty.call(rootProtectedControlValues, key)
           ? rootProtectedControlValues[key]
           : undefined
       const childIsRootControlValue =
         allowedRootValues !== undefined &&
         typeof child === "string" &&
         Object.prototype.hasOwnProperty.call(allowedRootValues, child)
       const redactedChild = redactJsonValue(
         child,
         secretValues,
         maskPartialSuffix,
         key,
         undefined,
         childIsRootControlValue,
         trustedHandles,
         (rootProtectedControlValues !== undefined &&
           fieldKey === undefined &&
           key === "content") ||
           (schemaContentObject && (key === "content" || key === "type")),
       )
       const isSchemaKey = Object.prototype.hasOwnProperty.call(REDACTION_SCHEMA_KEYS, key)
       const fullRedactedKey = isSchemaKey ? key : redactSecretValues(key, secretValues)
       const redactedKey =
         maskPartialSuffix && !isSchemaKey
           ? redactEmbeddedSecretPrefixFragments(
               redactSnapshotTextSuffix(fullRedactedKey, secretValues, trustedHandles),
               secretValues,
             )
           : fullRedactedKey
       if (redactedChild !== child || redactedKey !== key) {
         if (redactedRecord === null) {
           redactedRecord = { ...source }
         }
         if (redactedKey !== key) {
           delete redactedRecord[key]
         }
         setOwnProperty(redactedRecord, redactedKey, redactedChild)
       }
     }
     return (redactedRecord !== null ? (redactedRecord as T) : value)
   }
   return value
 }

type AgentTextChunkType =
  | "agent_message_chunk"
  | "agent_thought_chunk"
  | "user_message_chunk"
  | "session_message_chunk"
  | "compaction_summary_chunk"

const AGENT_TEXT_CHUNK_TYPES: readonly AgentTextChunkType[] = [
  "agent_message_chunk",
  "agent_thought_chunk",
  "user_message_chunk",
  "session_message_chunk",
  "compaction_summary_chunk",
]

function isAgentTextChunkType(value: string): value is AgentTextChunkType {
  return (AGENT_TEXT_CHUNK_TYPES as readonly string[]).includes(value)
}

function chunkTextFromRest(rest: Record<string, unknown>): string | null {
  const content = rest.content
  if (!content || typeof content !== "object" || Array.isArray(content)) return null
  const record = content as Record<string, unknown>
  if (record.type !== "text" || typeof record.text !== "string") return null
  return record.text
}

function withChunkText(rest: Record<string, unknown>, text: string): Record<string, unknown> {
  const content = rest.content
  if (!content || typeof content !== "object" || Array.isArray(content)) {
    return { ...rest, content: { type: "text", text } }
  }
  return { ...rest, content: { ...(content as Record<string, unknown>), text } }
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
  // (secret.length - 1) so a fully redacted secret never remains as a matched suffix.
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

function redactChunkTextWithCarry(
  text: string,
  secretValues: readonly string[],
  pendingSuffix: string,
): { safeText: string; pendingSuffix: string } {
  let redacted = redactSecretValues(`${pendingSuffix}${text}`, secretValues)
  if (redacted.includes(REDACTED_SECRET_MARKER)) {
    redacted = redactSecretPrefixFragmentsBeforeEmbeddedRedactionMarkers(redacted, secretValues)
  }
  let carryTextEnd = redacted.length
  while (carryTextEnd >= REDACTED_SECRET_MARKER.length) {
    const markerStart = carryTextEnd - REDACTED_SECRET_MARKER.length
    if (!redacted.startsWith(REDACTED_SECRET_MARKER, markerStart)) break
    carryTextEnd = markerStart
  }
  const embeddedCarryLength = secretCarryLength(
    redacted.slice(0, carryTextEnd),
    secretValues,
  )
  const embeddedSafeEnd = carryTextEnd - embeddedCarryLength
  const safePrefix = redactEmbeddedSecretPrefixFragments(
    redacted.slice(0, embeddedSafeEnd),
    secretValues,
  )
  redacted = safePrefix + redacted.slice(embeddedSafeEnd)
  if (redacted.endsWith(REDACTED_SECRET_MARKER)) {
    // A literal/trailing redaction marker does not prove the preceding text is
    // safe: a secret-prefix fragment may sit immediately before it. Preserve
    // that fragment as carry so the next chunk can recombine into the full
    // secret and be redacted; a divergent next chunk stays safe because
    // stale-carry handling flushes it as a redaction marker.
    let value = redacted
    while (value.endsWith(REDACTED_SECRET_MARKER)) {
      value = value.slice(0, value.length - REDACTED_SECRET_MARKER.length)
    }
    const carryLength = secretCarryLength(value, secretValues)
    // Ignore 1-char coincidences (same policy as redactSnapshotTextSuffix).
    if (carryLength >= 2) {
      const safeEnd = value.length - carryLength
      return {
        safeText: `${value.slice(0, safeEnd)}${REDACTED_SECRET_MARKER}`,
        pendingSuffix: value.slice(safeEnd),
      }
    }
    // No secret-prefix carry: keep the original redacted text unchanged.
    redacted = redactSnapshotTextSuffix(redacted, secretValues)
  }
  const carryLength = secretCarryLength(redacted, secretValues)
  const safeEnd = redacted.length - carryLength
  return {
    safeText: redacted.slice(0, safeEnd),
    pendingSuffix: redacted.slice(safeEnd),
  }
}

function carryContinuesSecretPrefix(
  carry: string,
  text: string,
  secretValues: readonly string[],
): boolean {
  if (carry.length === 0 || text.length === 0 || secretValues.length === 0) return false
  // A carry is the withheld tail of a previous chunk that is a prefix of some
  // configured secret. It must be prepended only when the next text continues
  // that same secret prefix at the boundary: either the text completes the
  // secret remainder, or the whole text is a prefix-continuation (multi-chunk
  // split). A stale/divergent carry must not be prepended, or it leaks the
  // secret-prefix fragment into the emitted output.
  for (const secret of secretValues) {
    if (carry.length >= secret.length) continue
    if (secret.slice(0, carry.length) !== carry) continue
    const remainder = secret.slice(carry.length)
    const limit = Math.min(text.length, remainder.length)
    let common = 0
    while (common < limit && text.charCodeAt(common) === remainder.charCodeAt(common)) {
      common += 1
    }
    if (common > 0 && (common === remainder.length || common === text.length)) return true
  }
  return false
}

 function redactPersistedEvents(
   events: readonly SessionEvent[],
   secretValues: readonly string[],
   trustedHandles?: ReadonlyMap<string, string>,
 ): readonly SessionEvent[] {
  if (secretValues.length === 0) return events
  let redactedEvents: SessionEvent[] | null = null
  const pendingSuffixByType: Partial<Record<AgentTextChunkType, string>> = {}
  const pendingIndexByType: Partial<Record<AgentTextChunkType, number>> = {}
  const flushPendingType = (type: AgentTextChunkType): void => {
    const pendingSuffix = pendingSuffixByType[type]
    if (!pendingSuffix) return
    const pIndex = pendingIndexByType[type]
    delete pendingSuffixByType[type]
    delete pendingIndexByType[type]
    if (pIndex === undefined || pIndex < 0) return
    if (redactedEvents === null) {
      // pendingIndexByType is only set when the event was modified, which
      // materializes redactedEvents; defensive fallback.
      redactedEvents = events.slice()
    }
    if (pIndex >= redactedEvents.length) return
    const event = redactedEvents[pIndex] as SessionEvent
    const text = chunkTextFromRest(event) ?? ""
    const withMarker = withChunkText(event, `${text}${REDACTED_SECRET_MARKER}`)
    redactedEvents[pIndex] = { ...withMarker, seq: event.seq, type: event.type } as SessionEvent
  }
  const flushPending = (): void => {
    for (const type of AGENT_TEXT_CHUNK_TYPES) {
      flushPendingType(type)
    }
  }

  let sawStopping = false
  for (let index = 0; index < events.length; index += 1) {
    const rawEvent = events[index] as SessionEvent
    const rawType = String(rawEvent.type)
     const rawStatus = (rawEvent as Record<string, unknown>).status
     const redacted = redactJsonValue(
       rawEvent,
       secretValues,
       true,
       undefined,
       ROOT_EVENT_SAFE_SUFFIX_VALUES,
       false,
       trustedHandles,
     ) as SessionEvent
    // Control decision uses the trusted persisted input: public redaction may
    // suffix-mask a structural status like "stopping" when it collides with a
    // configured secret prefix, but shutdown carry must still be preserved.
    const isStoppingStatus = rawType === "session_status" && rawStatus === "stopping"
    if (isStoppingStatus) sawStopping = true

    // Terminal lifecycle events are not safe carry-flush boundaries: a live
    // shutdown/exit can persist a terminal event before buffered stdout chunks
    // that complete (or diverge from) a pending secret prefix. Preserve carry
    // across them and let later chunks or end-of-log perform the safe flush.
    const shouldFlushPending =
      rawType === "prompt_sent" ||
      ((rawType === "prompt_completed" || rawType === "prompt_cancelled") && !sawStopping)
    if (shouldFlushPending) {
      flushPending()
    }

    let nextEvent = redacted
    if (isAgentTextChunkType(rawType)) {
      const text = chunkTextFromRest(rawEvent)
      if (text !== null) {
        const chunkType = rawType as AgentTextChunkType
        let carry = pendingSuffixByType[chunkType] ?? ""
        // Preserve per-logical-type carry so an unrelated chunk type cannot consume
        // another type's pending secret prefix. Only consume a carry when the next
        // text actually continues that secret prefix; a stale carry is flushed as a
        // redaction marker so its fragment never leaks.
        if (carry.length > 0) {
          if (!carryContinuesSecretPrefix(carry, text, secretValues)) {
            flushPendingType(chunkType)
            carry = ""
          }
        }
        if (carry.length === 0) {
          for (const otherType of AGENT_TEXT_CHUNK_TYPES) {
            if (otherType === chunkType) continue
            const otherCarry = pendingSuffixByType[otherType]
            if (!otherCarry) continue
            if (carryContinuesSecretPrefix(otherCarry, text, secretValues)) {
              carry = otherCarry
              delete pendingSuffixByType[otherType]
              delete pendingIndexByType[otherType]
              break
            }
          }
        }
        const { safeText, pendingSuffix } = redactChunkTextWithCarry(
          text,
          secretValues,
          carry,
        )
        if (pendingSuffix.length > 0) {
          pendingSuffixByType[chunkType] = pendingSuffix
          // mark this event index as the one holding pending for this type (will be flushed later)
          pendingIndexByType[chunkType] = index
        } else {
          delete pendingSuffixByType[chunkType]
          delete pendingIndexByType[chunkType]
        }
        if (safeText !== text || redacted !== rawEvent) {
          const redactedRest = withChunkText(redacted, safeText)
          nextEvent = { ...redactedRest, seq: redacted.seq, type: redacted.type }
        }
      }
    }

    if (nextEvent !== rawEvent) {
      if (redactedEvents === null) redactedEvents = events.slice(0, index)
      redactedEvents.push(nextEvent)
    } else if (redactedEvents !== null) {
      redactedEvents.push(rawEvent)
    }
  }

  flushPending()
  return redactedEvents ?? events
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
    const session = this.sessions.get(id)
    return (
      session?.state.status === "starting" ||
      session?.state.status === "active" ||
      session?.state.status === "stopping"
    )
  }

  hasNonTerminalSessions(): boolean {
    for (const session of this.sessions.values()) {
      if (
        session.state.status === "starting" ||
        session.state.status === "active" ||
        session.state.status === "stopping"
      ) {
        return true
      }
    }
    return false
  }
  restoreProjectSessions(
    projectRoot: string,
    resolver: HarnessSecretResolver
  ): Promise<void> {
    const projectDataDirectory = resolveProjectDataDirectory(projectRoot)
    const existing = this.projectRestorations.get(projectDataDirectory)
    if (existing) return existing
    const restoration = this.loadProjectSessions(projectRoot, projectDataDirectory, resolver)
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
    const childEnvironment = buildHarnessEnvironment(harness.env)
    const secretValues = normalizeSecretValues(Object.values(harness.env))
    assertChildLaunchAdmissionOpen()
    const child = spawnManagedChild(harness.command, harness.args, {
      cwd,
      env: childEnvironment,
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
      protocolAgentSessionId: null,
      child,
      connection: null,
      connectionClosed: false,
      terminalDrainComplete: false,
      terminalDrainTimer: null,
      events: [],
      nextSeq: 0,
      subscribers: new Set(),
      stderrTail: "",
      stderrCarry: "",
      stderrEnded: false,
      promptInFlight: false,
      promptSettled: null,
      cancelRequested: false,
      cancelNotificationPending: false,
      queuedPrompts: [],
      pendingPermissions: new Map(),
      pendingConfigOption: null,
      lastSetConfigOption: null,
      statePath: path.join(sessionDirectory, "session.json"),
      eventsPath: path.join(sessionDirectory, "events.jsonl"),
      persistenceQueue: Promise.resolve(),
      persistedEventCount: 0,
      persistenceError: null,
      secretValues,
      handleToRaw: new Map<string, string>(),
      rawToHandle: new Map<string, string>(),
      pendingChunkSuffixByType: {},
      flushStderr: () => undefined,
    }
    this.sessions.set(id, session)

    const stderrLog = createWriteStream(stderrLogPath, { flags: "a" })
    stderrLog.on("error", () => undefined)
    const writeStderrText = (text: string): void => {
      if (text.length === 0) return
      session.stderrTail = (session.stderrTail + text).slice(-STDERR_TAIL_BYTES)
      if (!stderrLog.writableEnded && !stderrLog.destroyed) stderrLog.write(text)
    }
    const flushStderr = (): void => {
      if (!session.stderrEnded) return
      const flushed = session.stderrCarry.length > 0 ? REDACTED_SECRET_MARKER : ""
      session.stderrCarry = ""
      if (flushed.length === 0) return
      writeStderrText(flushed)
    }
    const finishStderr = (): void => {
      if (session.stderrEnded) return
      session.stderrEnded = true
      flushStderr()
      stderrLog.end()
    }
    session.flushStderr = flushStderr
    if (child.stderr) {
      child.stderr.on("data", (chunk: Buffer) => {
        const incoming = chunk.toString("utf8")
        let carry = session.stderrCarry
        if (carry.length > 0 && !carryContinuesSecretPrefix(carry, incoming, session.secretValues)) {
          session.stderrCarry = ""
          carry = ""
          writeStderrText(REDACTED_SECRET_MARKER)
        }
        const { safeText, pendingSuffix } = redactChunkTextWithCarry(
          incoming,
          session.secretValues,
          carry,
        )
        session.stderrCarry = pendingSuffix
        writeStderrText(safeText)
      })
      child.stderr.once("end", finishStderr)
      child.stderr.once("close", finishStderr)
    } else {
      session.stderrEnded = true
      flushStderr()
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
        .catch(() => {
          // Closed-with-error is still a drain boundary: no more ACP chunks arrive.
          void this.handleConnectionClosed(session)
        })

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

      session.protocolAgentSessionId = newOutcome.sessionId
      session.state.agentSessionId = redactSnapshotTextSuffix(
        redactSecretValues(newOutcome.sessionId, session.secretValues),
        session.secretValues,
      )
      const newResult = (newOutcome as { result?: acp.NewSessionResponse }).result
      if (newResult?.modes) {
        session.state.modes = projectModes(newResult.modes as AcpSessionState["modes"], session)
      }
      if (newResult?.configOptions) {
        session.state.configOptions = projectConfigOptions(
          newResult.configOptions as AcpSessionState["configOptions"],
          session,
        )
      }
      // availableCommands is not part of NewSessionResponse in v1; notifications handle it.
      session.state.status = "active"
      this.appendEvent(session, { type: "session_status", status: "active" })
      await this.flushSessionPersistence(session)
      return { ...session.state }
    } catch (error) {
      if (session.state.status === "starting" || session.state.status === "active") {
        session.state.status = "failed"
        session.state.endedAt = new Date().toISOString()
        session.state.lastError = redactSnapshotTextSuffix(
          redactSecretValues(errorMessage(error), session.secretValues),
          session.secretValues,
        )
        this.appendEvent(session, {
          type: "session_error",
          message: session.state.lastError,
        })
      }
      await stopRuntimeProcessTrees([child], CHILD_STOP_TIMEOUT_MS, CHILD_FORCE_STOP_TIMEOUT_MS)
      await session.persistenceQueue
      const message = errorMessage(error)
      const redactedMessage = redactSnapshotTextSuffix(redactSecretValues(message, session.secretValues), session.secretValues)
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
    if (
      (session.state.status === "closed" || session.state.status === "failed") &&
      (session.connectionClosed || session.terminalDrainComplete)
    ) {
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
    const agentSessionId = session.protocolAgentSessionId
    if (session.state.status !== "active" || !session.connection || !agentSessionId) {
      throw new AcpSessionInactiveError()
    }
    if (session.cancelNotificationPending || (session.promptInFlight && session.cancelRequested)) {
      throw new AcpSessionBusyError()
    }
    // Record acceptance synchronously so the event precedes every asynchronous
    // assistant event and is replayed to reconnecting clients from the buffer.
    this.appendEvent(session, { type: "prompt_sent", message })
    if (session.promptInFlight) {
      session.queuedPrompts.push(message)
      return
    }
    this.startPrompt(session, message)
  }

  private startPrompt(session: SessionRuntime, message: string): void {
    session.promptInFlight = true
    session.cancelRequested = false
    const { promise, resolve } = deferred<void>()
    session.promptSettled = promise
    void this.runPrompt(session, message).finally(() => {
      resolve()
      this.drainQueuedPrompts(session)
    })
  }

  private cancelQueuedPrompts(session: SessionRuntime): void {
    if (session.queuedPrompts.length === 0) return
    const queued = session.queuedPrompts.splice(0)
    for (let index = 0; index < queued.length; index += 1) {
      this.appendEvent(session, { type: "prompt_cancelled" }, { preserveCarry: true })
    }
  }

  private drainQueuedPrompts(session: SessionRuntime): void {
    if (session.cancelNotificationPending) return
    if (session.queuedPrompts.length === 0) return
    const agentSessionId = session.protocolAgentSessionId
    if (session.state.status !== "active" || !session.connection || !agentSessionId) {
      this.cancelQueuedPrompts(session)
      return
    }
    // A shutdown-canceled in-flight prompt keeps promptInFlight true so child-exit
    // close can persist the restore marker; never start a queued prompt in that state.
    if (session.promptInFlight) {
      this.cancelQueuedPrompts(session)
      return
    }
    const next = session.queuedPrompts.shift()
    if (next === undefined) return
    this.startPrompt(session, next)
  }

  async cancel(id: string): Promise<void> {
    const session = this.sessions.get(id)
    if (!session) {
      if (this.archivedSessions.has(id)) throw new AcpSessionInactiveError()
      throw new AcpSessionNotFoundError()
    }
    const agentSessionId = session.protocolAgentSessionId
    if (session.state.status !== "active" || !session.connection || !agentSessionId) {
      throw new AcpSessionInactiveError()
    }
    if (session.cancelNotificationPending) {
      throw new AcpSessionBusyError()
    }
    const promptSettled = session.promptSettled
    const promptWasInFlight = session.promptInFlight
    const queuedPrompts = promptWasInFlight ? session.queuedPrompts.splice(0) : []
    if (promptWasInFlight) {
      session.cancelNotificationPending = true
    }
    try {
      await session.connection.agent.notify(acp.methods.agent.session.cancel, {
        sessionId: agentSessionId,
      })
      if (promptWasInFlight && session.promptInFlight && session.promptSettled === promptSettled) {
        session.cancelRequested = true
      }
      for (let index = 0; index < queuedPrompts.length; index += 1) {
        this.appendEvent(session, { type: "prompt_cancelled" }, { preserveCarry: true })
      }
    } catch (error) {
      if (promptWasInFlight) {
        session.cancelNotificationPending = false
        if (session.state.status === "active") {
          session.queuedPrompts.unshift(...queuedPrompts)
          if (!session.promptInFlight) {
            this.drainQueuedPrompts(session)
          }
        } else if (
          session.state.status === "failed" ||
          session.state.status === "closed" ||
          session.state.status === "stopping"
        ) {
          session.queuedPrompts.unshift(...queuedPrompts)
          this.cancelQueuedPrompts(session)
        }
      }
      throw error
    }
    if (promptWasInFlight) {
      session.cancelNotificationPending = false
    }
  }

  async setMode(id: string, modeId: string): Promise<void> {
    const session = this.sessions.get(id)
    if (!session) {
      if (this.archivedSessions.has(id)) throw new AcpSessionInactiveError()
      throw new AcpSessionNotFoundError()
    }
    const agentSessionId = session.protocolAgentSessionId
    if (session.state.status !== "active" || !session.connection || !agentSessionId) {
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
    const rawModeId = resolveAcpHandle(session, modeId)
    await session.connection.agent.request(acp.methods.agent.session.setMode, {
      sessionId: agentSessionId,
      modeId: rawModeId,
    })
    const publicModeId = modeId
    const notificationUpdatedState =
      session.state.modes !== modes && session.state.modes?.currentModeId === publicModeId
    if (!notificationUpdatedState && session.state.modes) {
      session.state.modes = { ...session.state.modes, currentModeId: publicModeId }
      this.appendEvent(session, { type: "current_mode_update", currentModeId: publicModeId })
    }
  }

  async setConfigOption(id: string, configId: string, value: string): Promise<void> {
    const session = this.sessions.get(id)
    if (!session) {
      if (this.archivedSessions.has(id)) throw new AcpSessionInactiveError()
      throw new AcpSessionNotFoundError()
    }
    const agentSessionId = session.protocolAgentSessionId
    if (session.state.status !== "active" || !session.connection || !agentSessionId) {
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
    const rawConfigId = resolveAcpHandle(session, configId)
    const rawValue = resolveAcpHandle(session, value)
    const pending = { configId, value }
    session.lastSetConfigOption = pending
    const response = await session.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: agentSessionId,
      configId: rawConfigId,
      value: rawValue,
    }).catch((error: unknown) => {
      if (session.lastSetConfigOption === pending) {
        session.lastSetConfigOption = null
      }
      throw error
    })
    // Apply the full configOptions returned by the agent so UI state converges
    // even if no config_option_update notification is sent.
    if (Array.isArray(response.configOptions)) {
      const nextConfigOptions = projectConfigOptions(
        response.configOptions as AcpSessionState["configOptions"],
        session,
      ) as AcpSessionState["configOptions"]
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
      if (session.state.status === "closed" || session.state.status === "failed") continue
      session.state.status = "stopping"
      if (session.promptInFlight && (session.cancelRequested || (session.connection && session.protocolAgentSessionId))) {
        // Persisted before the stopping event write: a crash after shutdown begins
        // must not restore a canceled in-flight prompt as visible closed history.
        session.state.restoreOnRestart = false
        await this.persistSessionState(session)
      }
      if (session.state.status === "stopping") {
        this.appendEvent(session, {
          type: "session_status",
          status: "stopping",
          message: "Service is stopping; the session is being cancelled and drained",
        })
      }
    }
    for (const session of this.sessions.values()) {
      this.cancelPendingPermissions(session)
      this.cancelQueuedPrompts(session)
      const agentSessionId = session.protocolAgentSessionId
      if (session.promptInFlight && session.connection && agentSessionId) {
        session.cancelRequested = true
        void session.connection.agent
          .notify(acp.methods.agent.session.cancel, { sessionId: agentSessionId })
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
    await Promise.all([...this.sessions.values()].map((session) => session.persistenceQueue))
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
    projectDataDirectory: string,
    resolver: HarnessSecretResolver
  ): Promise<void> {
    const secretValuesByHarnessId = new Map<string, readonly string[] | null>()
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
      let secretValues: readonly string[] = []
      const cached = secretValuesByHarnessId.get(storedState.harnessId)
      if (cached !== undefined) {
        if (cached === null) continue
        secretValues = cached
      } else {
        try {
          const runtimeConfig = await resolver.getRuntimeConfig(storedState.harnessId)
          secretValues = normalizeSecretValues(Object.values(runtimeConfig.env))
          secretValuesByHarnessId.set(storedState.harnessId, secretValues)
        } catch {
          // Fail closed for this session when configured secrets cannot be resolved.
          secretValuesByHarnessId.set(storedState.harnessId, null)
          continue
        }
      }
      const eventsContents = await readFile(eventsPath, "utf8").catch((error) => {
        if (isMissingFile(error)) return ""
        throw error
      })
      const persistedEvents = parsePersistedEvents(eventsContents)
      const projectionContext: AcpProjectionContext = {
        secretValues,
        handleToRaw: new Map<string, string>(),
        rawToHandle: new Map<string, string>(),
      }
      // Restore visibility is decided from the raw trusted persisted marker before
      // any key/value redaction or projection can mutate it (a configured secret
      // can collide with the `restoreOnRestart` field name/value path).
      const rawRestoreOnRestart = (storedState as Record<string, unknown>).restoreOnRestart
      const projectedPersistedEvents =
        secretValues.length > 0
          ? projectRestoredSessionEvents(persistedEvents, projectionContext)
          : persistedEvents
       const redactedPersistedEvents =
         secretValues.length > 0
           ? redactPersistedEvents(projectedPersistedEvents, secretValues, projectionContext.handleToRaw)
           : projectedPersistedEvents
      const events = redactedPersistedEvents.slice(-MAX_BUFFERED_EVENTS)
      const restoredState: AcpSessionState = {
        ...storedState,
        stderrLogPath: path.join(projectDataDirectory, "agents", "logs", `acp-${entry.name}.stderr.log`),
      }
      const projectedState =
        secretValues.length > 0 ? projectRestoredSessionState(restoredState, projectionContext) : restoredState
       const state =
         secretValues.length > 0
           ? redactJsonValue(
               projectedState,
               secretValues,
               true,
               undefined,
               ROOT_EVENT_SAFE_SUFFIX_VALUES,
               false,
               projectionContext.handleToRaw,
             )
           : projectedState
      // Projection/redaction is in-memory only; preserve raw legacy file bytes.
      // Recovery uses the trusted raw persisted status before redaction/projection:
      // a configured secret can suffix-mask status values (e.g. "stopping") and the
      // synthetic closed transition must still be applied to the returned in-memory state.
      const rawStatus = (storedState as Record<string, unknown>).status
      if (rawStatus === "starting" || rawStatus === "active" || rawStatus === "stopping") {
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
      }
      // Explicit marker only for canceled in-flight prompt shutdowns; absent marker keeps legacy/ordinary closed history visible.
      if (rawRestoreOnRestart === false) continue
      this.archivedSessions.set(entry.name, { state, events })
    }
  }

  private async flushSessionPersistence(session: SessionRuntime): Promise<void> {
    await session.persistenceQueue
    if (session.persistenceError) {
      throw new Error(`Failed to persist ACP session: ${session.persistenceError}`)
    }
  }

  private persistSessionState(session: SessionRuntime): Promise<void> {
    session.persistenceQueue = session.persistenceQueue
      .then(async () => {
        await writeAtomicJson(session.statePath, session.state)
      })
      .catch((error) => {
        session.persistenceError = errorMessage(error)
        console.error(
          `Failed to persist ACP session ${session.state.id}: ${session.persistenceError}`
        )
      })
    return session.persistenceQueue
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
    if (session.terminalDrainComplete || session.connectionClosed) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } })
    }
    const toolCall = (params.toolCall ?? {}) as { title?: unknown }
    const options = Array.isArray(params.options) ? params.options : []
     const redactedToolCall = redactJsonValue(
       params.toolCall ?? {},
       session.secretValues,
       true,
       undefined,
       undefined,
       false,
       session.handleToRaw,
     )
    const publicOptions = projectPermissionOptions(options, session)
    const requestId = randomUUID()
    this.appendEvent(session, {
      type: "permission_request",
      requestId,
      title: typeof toolCall.title === "string" ? redactSecretValues(toolCall.title, session.secretValues) : undefined,
      toolCall: redactedToolCall,
      options: publicOptions,
    })

    const pending: PendingPermission = {
      requestId,
      resolve: () => undefined,
      timer: setTimeout(() => undefined, 0),
      signal,
      abortHandler: () => undefined,
      settled: false,
      options: publicOptions,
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
    const rawOptionId =
      decision.optionId !== undefined ? resolveAcpHandle(session, decision.optionId) : undefined
    if (decision.optionId !== undefined) {
      const allowed = pending.options.some((option) => {
        if (option.optionId === decision.optionId) return true
        return rawOptionId !== undefined && resolveAcpHandle(session, option.optionId) === rawOptionId
      })
      if (!allowed) {
        throw new AcpPermissionOptionError()
      }
    }
    pending.settled = true
    session.pendingPermissions.delete(requestId)
    clearTimeout(pending.timer)
    pending.signal.removeEventListener("abort", pending.abortHandler)
    const publicOptionId =
      rawOptionId !== undefined
        ? pending.options.find((option) => {
            if (option.optionId === decision.optionId) return true
            return resolveAcpHandle(session, option.optionId) === rawOptionId
          })?.optionId ?? decision.optionId
        : undefined
    const response =
      rawOptionId !== undefined
        ? { outcome: { outcome: "selected" as const, optionId: rawOptionId } }
        : { outcome: { outcome: "cancelled" as const } }
    const publicOutcome =
      publicOptionId !== undefined
        ? { outcome: "selected" as const, optionId: publicOptionId }
        : { outcome: "cancelled" as const }
    this.appendEvent(session, { type: "permission_resolved", requestId, outcome: publicOutcome })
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
    if (session.terminalDrainComplete || session.connectionClosed) return
    const update = params.update as { sessionUpdate?: unknown } & Record<string, unknown>
    const sessionUpdate = typeof update.sessionUpdate === "string" ? update.sessionUpdate : null
    if (!sessionUpdate) return
    const { sessionUpdate: _sessionUpdate, ...rest } = update
    let eventRest: Record<string, unknown> = rest
    let skipAppend = false
     if (sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
       const availableCommands = redactJsonValue(
         update.availableCommands,
         session.secretValues,
         true,
         undefined,
         undefined,
         false,
         session.handleToRaw,
       ) as AcpSessionState["availableCommands"]
      session.state.availableCommands = availableCommands
      eventRest = { ...rest, availableCommands }
    } else if (sessionUpdate === "current_mode_update" && typeof update.currentModeId === "string") {
      const currentModeId = projectAcpString(
        session,
        "mode_id",
        update.currentModeId,
      )
      if (session.state.modes) {
        session.state.modes = { ...session.state.modes, currentModeId }
      }
      eventRest = { ...rest, currentModeId }
    } else if (sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      const nextConfigOptions = update.configOptions as AcpSessionState["configOptions"]
      const projectedConfigOptions = projectConfigOptions(nextConfigOptions, session) as AcpSessionState["configOptions"]
      const pending = session.lastSetConfigOption
      let stale = false
      if (pending) {
        const pendingOption = projectedConfigOptions?.find((item) => {
          if (!item || typeof item !== "object") return false
          const candidate = item as { id?: unknown; configId?: unknown }
          return candidate.id === pending.configId || candidate.configId === pending.configId
        })
        if (pendingOption && typeof pendingOption === "object" && "currentValue" in pendingOption) {
          const optionRecord = pendingOption as Record<string, unknown>
          if (optionRecord.currentValue !== pending.value) {
            stale = true
          }
        }
      }
      if (!stale && pending && projectedConfigOptions?.some((item) => {
        if (!item || typeof item !== "object") return false
        const candidate = item as { id?: unknown; configId?: unknown }
        if (candidate.id !== pending.configId && candidate.configId !== pending.configId) return false
        if (!("currentValue" in item)) return false
        const candidateRecord = item as Record<string, unknown>
        return candidateRecord.currentValue === pending.value
      })) {
        session.lastSetConfigOption = null
      }
      // When stale, keep pending tracking but still apply the full snapshot so
      // unrelated config changes (e.g. reasoning-effort) are not dropped.
      const changed = !configOptionsEqual(projectedConfigOptions, session.state.configOptions)
      session.state.configOptions = projectedConfigOptions
      eventRest = { ...rest, configOptions: projectedConfigOptions }
      if (!changed) {
        skipAppend = true
      }
    }
    if (!skipAppend) {
      // sessionUpdate is authoritative; never let caller-controlled fields override the event envelope type.
      this.appendEvent(session, { ...eventRest, type: sessionUpdate })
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
    if (session.cancelRequested && session.promptInFlight) {
      // Persisted marker only when a canceled in-flight prompt is closed at child exit: do not restore after restart.
      session.state.restoreOnRestart = false
    }
    this.cancelQueuedPrompts(session)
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
      const rawLastError = tail
        ? `ACP process exited (code ${code}): ${tail.slice(0, 300)}`
        : `ACP process exited (code ${code})`
      session.state.lastError = redactSnapshotTextSuffix(
        redactSecretValues(rawLastError, session.secretValues),
        session.secretValues,
      )
      this.appendEvent(session, { type: "session_closed", code, signal })
      this.appendEvent(session, { type: "session_error", message: session.state.lastError })
    }
    this.cancelPendingPermissions(session)
    // Do not flush pending secret carry here. Process exit can happen before
    // stdout/ACP ndJsonStream EOF, and buffered session.update chunks (including a
    // chunk that completes a split secret) may still arrive. The connection.closed
    // handler runs at stream EOF and is the live drain boundary. End subscribers
    // only after EOF has been observed; when EOF arrived first (e.g. shutdown set
    // stopping), connection.closed defers subscriber close until this terminal event.
    if (session.connectionClosed) {
      this.endSubscribers(session)
    } else {
      session.terminalDrainTimer = setTimeout(() => {
        session.terminalDrainTimer = null
        session.terminalDrainComplete = true
        this.flushPendingChunkSuffix(session)
        this.endSubscribers(session)
      }, SHUTDOWN_DRAIN_TIMEOUT_MS)
    }
  }

  private async handleConnectionClosed(session: SessionRuntime): Promise<void> {
    session.connectionClosed = true
    session.terminalDrainComplete = true
    if (session.terminalDrainTimer !== null) {
      clearTimeout(session.terminalDrainTimer)
      session.terminalDrainTimer = null
    }
    // EOF/stream close is the live drain boundary: no more ACP stdout chunks can
    // arrive after this point. Flush any still-pending secret-prefix carry as a
    // redaction marker now; doing it earlier (terminal events / child exit) can
    // leak the withheld prefix when a completing tail chunk is still buffered.
    this.flushPendingChunkSuffix(session)

    if (session.state.status === "stopping") {
      // Shutdown requested cancellation; child exit will emit the terminal
      // session_closed/session_error event. Defer subscriber close so that event
      // can still be delivered to live SSE clients.
      return
    }
    if (session.state.status !== "active" && session.state.status !== "starting") {
      // Child exit (or a prior unexpected-close handler) already recorded terminal
      // state/events. Carry was flushed above for replay/persistence; subscribers may
      // already be gone, but ending is idempotent.
      this.endSubscribers(session)
      return
    }
    if (session.cancelRequested && session.promptInFlight) {
      // Persisted before any state/event persistence: a canceled in-flight prompt
      // interrupted by connection close must not be restored after restart.
      session.state.restoreOnRestart = false
    }
    session.state.status = "failed"
    session.state.endedAt = new Date().toISOString()
    session.state.lastError = "ACP connection closed unexpectedly"
    this.cancelQueuedPrompts(session)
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

  private flushPendingChunkSuffix(session: SessionRuntime): void {
    for (const type of AGENT_TEXT_CHUNK_TYPES) {
      const pendingSuffix = session.pendingChunkSuffixByType[type]
      if (!pendingSuffix) continue
      delete session.pendingChunkSuffixByType[type]
      this.emitEvent(session, {
        type,
        content: { type: "text", text: REDACTED_SECRET_MARKER },
      })
    }
  }

  private appendEvent(
    session: SessionRuntime,
    fields: Record<string, unknown>,
    options?: { preserveCarry?: boolean },
  ): void {
    const rawType = String(fields.type)
    const redacted = redactJsonValue(
      fields,
      session.secretValues,
      true,
      undefined,
      ROOT_EVENT_SAFE_SUFFIX_VALUES,
      false,
      session.handleToRaw,
    ) as Record<string, unknown>
    const type = String(redacted.type)
    if (isAgentTextChunkType(rawType)) {
      const text = chunkTextFromRest(fields)
      if (text !== null) {
        const chunkType = rawType as AgentTextChunkType
        let carry = session.pendingChunkSuffixByType[chunkType] ?? ""
        // Preserve per-logical-type carry so an unrelated chunk type cannot consume
        // another type's pending secret prefix. Only consume a carry when the next
        // text actually continues that secret prefix; a stale carry is flushed as a
        // redaction marker so its fragment never leaks.
        if (carry.length > 0) {
          if (!carryContinuesSecretPrefix(carry, text, session.secretValues)) {
            delete session.pendingChunkSuffixByType[chunkType]
            this.emitEvent(session, {
              type: chunkType,
              content: { type: "text", text: REDACTED_SECRET_MARKER },
            })
            carry = ""
          }
        }
        if (carry.length === 0) {
          for (const otherType of AGENT_TEXT_CHUNK_TYPES) {
            if (otherType === chunkType) continue
            const otherCarry = session.pendingChunkSuffixByType[otherType]
            if (!otherCarry) continue
            if (carryContinuesSecretPrefix(otherCarry, text, session.secretValues)) {
              carry = otherCarry
              delete session.pendingChunkSuffixByType[otherType]
              break
            }
          }
        }

        const { safeText, pendingSuffix } = redactChunkTextWithCarry(
          text,
          session.secretValues,
          carry,
        )
        if (pendingSuffix.length > 0) {
          session.pendingChunkSuffixByType[chunkType] = pendingSuffix
        } else {
          delete session.pendingChunkSuffixByType[chunkType]
        }
        if (safeText.length > 0) {
          this.emitEvent(session, { ...withChunkText(redacted, safeText), type })
        }
        return
      }
    }
    const isPromptBoundary =
      (rawType === "prompt_sent" && !session.promptInFlight) ||
      ((rawType === "prompt_completed" || rawType === "prompt_cancelled") &&
        session.state.status !== "stopping") ||
      // Prompt-level errors happen while the session is still active; the stream
      // is open but the prompt turn is over, so flushing is a safe boundary.
      (rawType === "session_error" && session.state.status === "active")
    // Terminal lifecycle events (session_closed, terminal session_error, and
    // closed/failed status) must NOT flush carry: child exit can emit them before
    // buffered stdout/ACP session.update chunks finish draining. Flushing here can
    // emit a pending secret prefix before the completing tail chunk arrives. The
    // live drain boundary is handleConnectionClosed() (ACP/stdout EOF); persisted
    // replay uses end-of-log flushing.
    // Queued-prompt terminalization can happen while an active prompt is still
    // streaming; preserve that prompt's pending secret carry so only its own
    // terminal event (or EOF drain) becomes the flush boundary. A failed/closed
    // session may also emit preserveCarry terminalization after promptInFlight is
    // already false; keep carry until EOF/final flush in those terminal states.
    const preserveCarry =
      options?.preserveCarry === true &&
      (session.promptInFlight ||
        session.state.status === "stopping" ||
        session.state.status === "failed" ||
        session.state.status === "closed")
    if (isPromptBoundary && !preserveCarry) {
      this.flushPendingChunkSuffix(session)
    }
    this.emitEvent(session, redacted)
  }
  private emitEvent(session: SessionRuntime, fields: Record<string, unknown>): void {
    const seq = session.nextSeq++
    const type = String(fields.type)
    const event: SessionEvent = { ...fields, seq, type }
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
    const agentSessionId = session.protocolAgentSessionId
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
      if (!(session.cancelRequested && session.state.status === "stopping")) {
        // Keep promptInFlight true for a shutdown-canceled in-flight prompt so the child-exit close path can persist the restore marker.
        session.promptInFlight = false
      }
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
