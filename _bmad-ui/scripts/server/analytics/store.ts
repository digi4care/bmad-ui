import { existsSync } from "node:fs"
import type { Dirent } from "node:fs"
import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { getProjectPaths } from "../paths.ts"
import type { ProjectPaths } from "../paths.ts"
import {
  buildMode,
  getRuntimeLogsDir,
  getRuntimeStateReadPath,
  type RuntimeSession,
  type RuntimeState,
} from "../runtime/index.ts"
import { SPRINT_STORY_STATUS_REGEX } from "../sprint/index.ts"
import type {
  AcpUsageCostData,
  AcpUsageData,
  AgentSession,
  AnalyticsCostingData,
  SessionAnalyticsData,
} from "./costing.ts"
import { parseTokenUsageFromLog } from "./costing.ts"

type PersistedAcpAnalyticsSession = {
  id?: unknown
  status?: unknown
  createdAt?: unknown
  endedAt?: unknown
  agentSessionId?: unknown
  lastError?: unknown
  harnessId?: unknown
  harnessLabel?: unknown
}

export function getAnalyticsStorePath(
  projectPaths: ProjectPaths = getProjectPaths()
): string {
  return path.join(projectPaths.agentsDir, "agent-sessions.json")
}

export const analyticsStorePath = getAnalyticsStorePath()
export const agentSessionsPath = analyticsStorePath

export function getLegacyAnalyticsStorePaths(
  projectPaths: ProjectPaths = getProjectPaths()
): string[] {
  return [path.join(projectPaths.projectRoot, "_bmad-ui", "agents", "agent-sessions.json")]
}

export function getAnalyticsStorePaths(
  projectPaths: ProjectPaths = getProjectPaths()
): string[] {
  return [getAnalyticsStorePath(projectPaths), ...getLegacyAnalyticsStorePaths(projectPaths)]
}

export type AnalyticsStore = {
  sessions: Record<string, SessionAnalyticsData>
  costing?: AnalyticsCostingData
}

export function getEpicIdFromStoryId(storyId: string | null): string | null {
  if (!storyId) {
    return null
  }
  if (storyId.startsWith("epic-")) {
    return storyId
  }
  const epicNum = Number(storyId.split("-")[0])
  if (Number.isFinite(epicNum) && epicNum > 0) {
    return `epic-${epicNum}`
  }
  return null
}

export function inferSkillFromLogFilename(filename: string): string {
  if (filename.includes("dev-story")) {
    return "bmad-dev-story"
  }
  if (filename.includes("code-review")) {
    return "bmad-code-review"
  }
  if (filename.includes("create-story")) {
    return "bmad-create-story"
  }
  if (filename.includes("sprint-status")) {
    return "bmad-sprint-status"
  }
  if (filename.includes("sprint-planning") || filename.includes("planning")) {
    return "bmad-sprint-planning"
  }
  if (filename.includes("retrospective")) {
    return "bmad-retrospective"
  }
  return filename
}

export function inferStoryIdFromLogFilename(
  filename: string,
  sprintStoryIds: string[],
  analyticsOldStyleRegex: RegExp,
  analyticsEpicSessionRegex: RegExp
): string | null {
  const epicMatch = filename.match(analyticsEpicSessionRegex)
  if (epicMatch) {
    return `epic-${epicMatch[1]}`
  }

  const oldMatch = filename.match(analyticsOldStyleRegex)
  if (oldMatch) {
    const prefix = `${oldMatch[1]}-${oldMatch[2]}`
    const full = sprintStoryIds.find((id) => id.startsWith(`${prefix}-`))
    return full || prefix
  }

  return null
}

export async function parseRuntimeStateRobust(): Promise<RuntimeState | null> {
  const runtimeStatePath = getRuntimeStateReadPath()
  if (!existsSync(runtimeStatePath)) {
    return null
  }

  try {
    const raw = await readFile(runtimeStatePath, "utf8")
    return JSON.parse(raw) as RuntimeState
  } catch {
    // Handle concatenated/malformed JSON — take first complete object
    try {
      const raw = await readFile(runtimeStatePath, "utf8")
      let depth = 0
      let inString = false
      let inEscape = false
      let end = -1

      for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i]
        if (inEscape) {
          inEscape = false
          continue
        }
        if (ch === "\\") {
          inEscape = true
          continue
        }
        if (ch === '"') {
          inString = !inString
          continue
        }
        if (inString) {
          continue
        }
        if (ch === "{") {
          depth += 1
        } else if (ch === "}") {
          depth -= 1
          if (depth === 0) {
            end = i
            break
          }
        }
      }

      if (end === -1) {
        return null
      }

      return JSON.parse(raw.slice(0, end + 1)) as RuntimeState
    } catch {
      return null
    }
  }
}

export async function readAnalyticsStore(
  projectPaths: ProjectPaths = getProjectPaths()
): Promise<AnalyticsStore> {
  const store = await readAnalyticsStoreFromPaths(getAnalyticsStorePaths(projectPaths))
  const acpSessions = await readAcpAnalyticsSessions(projectPaths)
  if (Object.keys(acpSessions).length === 0) {
    return store
  }
  return {
    ...store,
    sessions: {
      ...store.sessions,
      ...acpSessions,
    },
  }
}

async function readAnalyticsStoreFromPaths(
  candidatePaths: string[]
): Promise<AnalyticsStore> {
  const storePaths = candidatePaths.filter((candidatePath) =>
    existsSync(candidatePath)
  )
  if (storePaths.length === 0) {
    return { sessions: {} }
  }
  const parsedStores: Array<{
    sessions: Record<string, Record<string, unknown>>
    costing?: AnalyticsCostingData
  }> = []
  for (const candidatePath of storePaths.reverse()) {
    try {
      parsedStores.push(
        JSON.parse(await readFile(candidatePath, "utf8")) as {
          sessions: Record<string, Record<string, unknown>>
          costing?: AnalyticsCostingData
        }
      )
    } catch {
      // Ignore unreadable sources and retain sessions from the other store.
    }
  }
  if (parsedStores.length === 0) return { sessions: {} }
  const normalized: Record<string, SessionAnalyticsData> = {}
  let costing: AnalyticsCostingData | undefined
  for (const parsed of parsedStores) {
    if (parsed.costing) costing = parsed.costing
    for (const [key, entry] of Object.entries(parsed.sessions ?? {})) {
      // Already in SessionAnalyticsData format (workflow sessions)
      if ("sessionId" in entry && "usage" in entry) {
        normalized[key] = entry as unknown as SessionAnalyticsData
        continue
      }
      // AgentSession format (copilot-cli sessions) — normalize
      const agentEntry = entry as unknown as AgentSession
      const sessionId = agentEntry.session_id || (entry as Record<string, string>).sessionId || key
      const hasUsage =
        agentEntry.premium_requests != null || agentEntry.tokens != null
      normalized[sessionId] = {
        sessionId,
        storyId: null,
        epicId: null,
        skill: agentEntry.agent || "general",
        model: agentEntry.model || "Unavailable",
        status: agentEntry.status || "completed",
        startedAt: agentEntry.start_date || "",
        endedAt: agentEntry.end_date || null,
        usage: hasUsage
          ? {
              requests: agentEntry.premium_requests || 0,
              tokensIn: agentEntry.tokens?.input || 0,
              tokensOut: agentEntry.tokens?.output || 0,
              tokensCached: 0,
              totalTokens: agentEntry.tokens?.total || 0,
            }
          : null,
      }
    }
  }
  return {
    sessions: normalized,
    costing,
  }
}

function normalizeAcpUsageCost(value: unknown): AcpUsageCostData | null | undefined {
  if (value === undefined) {
    return undefined
  }
  if (value === null) {
    return null
  }
  if (!value || typeof value !== "object") {
    return undefined
  }
  const cost = value as { amount?: unknown; currency?: unknown; _meta?: unknown }
  if (typeof cost.amount !== "number" || !Number.isFinite(cost.amount)) {
    return undefined
  }
  if (typeof cost.currency !== "string" || cost.currency.trim().length === 0) {
    return undefined
  }
  const normalized: AcpUsageCostData = {
    amount: cost.amount,
    currency: cost.currency,
  }
  if (cost._meta === null || (cost._meta && typeof cost._meta === "object" && !Array.isArray(cost._meta))) {
    normalized._meta = cost._meta as Record<string, unknown> | null
  }
  return normalized
}

function normalizeAcpUsageEvent(value: unknown): AcpUsageData | null {
  if (!value || typeof value !== "object") {
    return null
  }
  const event = value as { type?: unknown; used?: unknown; size?: unknown; cost?: unknown }
  if (event.type !== "usage_update") {
    return null
  }
  if (typeof event.used !== "number" || !Number.isFinite(event.used)) {
    return null
  }
  if (typeof event.size !== "number" || !Number.isFinite(event.size)) {
    return null
  }
  const normalized: AcpUsageData = {
    used: event.used,
    size: event.size,
  }
  const cost = normalizeAcpUsageCost(event.cost)
  if (cost !== undefined) {
    normalized.cost = cost
  }
  return normalized
}

type AcpUsageCacheEntry = {
  mtimeMs: number
  size: number
  usage: AcpUsageData | null
}

const acpUsageCache = new Map<string, AcpUsageCacheEntry>()

const ACP_PROJECT_CACHE_MAX = 8
const acpProjectSessionsDirLru: string[] = []

function pruneAcpProjectCache(
  sessionsDir: string,
  activeSessionDirs?: ReadonlySet<string>
): void {
  const prefix = `${sessionsDir}${path.sep}`
  for (const key of acpSessionCache.keys()) {
    if (
      (key === sessionsDir || key.startsWith(prefix)) &&
      (!activeSessionDirs || !activeSessionDirs.has(key))
    ) {
      acpSessionCache.delete(key)
    }
  }
  for (const key of acpUsageCache.keys()) {
    if (key === sessionsDir || key.startsWith(prefix)) {
      const sessionDir = path.dirname(key)
      if (!activeSessionDirs || !activeSessionDirs.has(sessionDir)) {
        acpUsageCache.delete(key)
      }
    }
  }
}

function forgetAcpProjectSessionsDir(sessionsDir: string): void {
  const existing = acpProjectSessionsDirLru.indexOf(sessionsDir)
  if (existing !== -1) {
    acpProjectSessionsDirLru.splice(existing, 1)
  }
}

function touchAcpProjectSessionsDir(sessionsDir: string): void {
  forgetAcpProjectSessionsDir(sessionsDir)
  acpProjectSessionsDirLru.push(sessionsDir)
  while (acpProjectSessionsDirLru.length > ACP_PROJECT_CACHE_MAX) {
    const evicted = acpProjectSessionsDirLru.shift()
    if (evicted) {
      pruneAcpProjectCache(evicted)
    }
  }
}

async function readAcpUsageFromEvents(eventsPath: string): Promise<AcpUsageData | null> {
  let fileStat: { mtimeMs: number; size: number }
  try {
    const stats = await stat(eventsPath)
    fileStat = { mtimeMs: stats.mtimeMs, size: stats.size }
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      acpUsageCache.delete(eventsPath)
      return null
    }
    return null
  }

  const cached = acpUsageCache.get(eventsPath)
  if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
    return cached.usage
  }

  let raw: string
  try {
    raw = await readFile(eventsPath, "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      acpUsageCache.delete(eventsPath)
      return null
    }
    return null
  }

  let latest: AcpUsageData | null = null
  for (const line of raw.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) {
      continue
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown
      const usage = normalizeAcpUsageEvent(parsed)
      if (usage) {
        latest = usage
      }
    } catch {
      // Ignore malformed event lines; keep scanning for valid usage updates.
    }
  }
  acpUsageCache.set(eventsPath, { ...fileStat, usage: latest })
  return latest
}

type AcpSessionCacheEntry = {
  sessionMtimeMs: number
  sessionSize: number
  eventsMtimeMs: number | null
  eventsSize: number | null
  session: SessionAnalyticsData | null
}

const acpSessionCache = new Map<string, AcpSessionCacheEntry>()

async function readAcpSessionAnalytics(
  sessionDir: string,
  sessionPath: string,
  eventsPath: string
): Promise<SessionAnalyticsData | null> {
  let sessionStat: { mtimeMs: number; size: number }
  try {
    const stats = await stat(sessionPath)
    sessionStat = { mtimeMs: stats.mtimeMs, size: stats.size }
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      acpSessionCache.delete(sessionDir)
      acpUsageCache.delete(eventsPath)
    }
    return null
  }

  let eventsStat: { mtimeMs: number; size: number } | null = null
  try {
    const stats = await stat(eventsPath)
    eventsStat = { mtimeMs: stats.mtimeMs, size: stats.size }
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      acpUsageCache.delete(eventsPath)
    } else {
      return null
    }
  }

  const cached = acpSessionCache.get(sessionDir)
  if (
    cached &&
    cached.sessionMtimeMs === sessionStat.mtimeMs &&
    cached.sessionSize === sessionStat.size &&
    cached.eventsMtimeMs === (eventsStat?.mtimeMs ?? null) &&
    cached.eventsSize === (eventsStat?.size ?? null)
  ) {
    return cached.session
  }

  try {
    const raw = JSON.parse(await readFile(sessionPath, "utf8")) as unknown
    const acpUsage = eventsStat ? await readAcpUsageFromEvents(eventsPath) : null
    const normalized = normalizeAcpAnalyticsSession(raw, acpUsage)
    acpSessionCache.set(sessionDir, {
      sessionMtimeMs: sessionStat.mtimeMs,
      sessionSize: sessionStat.size,
      eventsMtimeMs: eventsStat?.mtimeMs ?? null,
      eventsSize: eventsStat?.size ?? null,
      session: normalized,
    })
    return normalized
  } catch {
    // Ignore unreadable or malformed ACP session files; analytics is best-effort.
    return null
  }
}

function normalizeAcpAnalyticsSession(
  value: unknown,
  acpUsage: AcpUsageData | null = null
): SessionAnalyticsData | null {
  if (!value || typeof value !== "object") {
    return null
  }
  const session = value as PersistedAcpAnalyticsSession
  const sessionId = typeof session.id === "string" && session.id.trim().length > 0 ? session.id : null
  if (!sessionId) {
    return null
  }
  const status = typeof session.status === "string" && session.status.trim().length > 0 ? session.status : "unknown"
  const startedAt = typeof session.createdAt === "string" ? session.createdAt : ""
  const endedAt = typeof session.endedAt === "string" && session.endedAt.trim().length > 0 ? session.endedAt : null
  const error =
    typeof session.lastError === "string" && session.lastError.trim().length > 0 ? session.lastError : null
  const harnessLabel =
    typeof session.harnessLabel === "string" && session.harnessLabel.trim().length > 0
      ? session.harnessLabel
      : null
  const harnessId =
    typeof session.harnessId === "string" && session.harnessId.trim().length > 0 ? session.harnessId : null

  return {
    sessionId,
    storyId: null,
    epicId: null,
    skill: harnessLabel ?? harnessId ?? "acp-session",
    model: "unknown",
    status,
    startedAt,
    endedAt,
    acpSessionId: sessionId,
    error,
    usage: null,
    ...(acpUsage ? { acpUsage } : {}),
  }
}

async function readAcpAnalyticsSessions(
  projectPaths: ProjectPaths = getProjectPaths()
): Promise<Record<string, SessionAnalyticsData>> {
  const sessionsDir = path.join(projectPaths.projectDataDirectory, "agents", "acp-sessions")
  let entries: Dirent[]
  try {
    entries = await readdir(sessionsDir, { withFileTypes: true })
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      pruneAcpProjectCache(sessionsDir)
      forgetAcpProjectSessionsDir(sessionsDir)
      return {}
    }
    return {}
  }

  const activeSessionDirs = new Set<string>()
  const sessions: Record<string, SessionAnalyticsData> = {}
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue
    }
    const sessionDir = path.join(sessionsDir, entry.name)
    activeSessionDirs.add(sessionDir)
    const sessionPath = path.join(sessionDir, "session.json")
    const normalized = await readAcpSessionAnalytics(
      sessionDir,
      sessionPath,
      path.join(sessionDir, "events.jsonl")
    )
    if (normalized) {
      sessions[normalized.sessionId] = normalized
    }
  }
  pruneAcpProjectCache(sessionsDir, activeSessionDirs)
  touchAcpProjectSessionsDir(sessionsDir)
  return sessions
}

export async function persistAnalyticsStore(
  store: AnalyticsStore,
  projectPaths: ProjectPaths = getProjectPaths()
): Promise<void> {
  const storePath = getAnalyticsStorePath(projectPaths)
  await mkdir(path.dirname(storePath), { recursive: true })
  await writeFile(storePath, `${JSON.stringify(store, null, 2)}\n`)
}

export async function upsertAnalyticsSession(
  update: Partial<SessionAnalyticsData> & { sessionId: string },
  projectPaths: ProjectPaths = getProjectPaths()
): Promise<void> {
  const store = await readAnalyticsStoreFromPaths([getAnalyticsStorePath(projectPaths)])
  const existing = store.sessions[update.sessionId] ?? {
    sessionId: update.sessionId,
    storyId: null,
    epicId: null,
    skill: "unknown",
    model: "unknown",
    status: "planned",
    startedAt: new Date().toISOString(),
    endedAt: null,
    usage: null,
  }
  store.sessions[update.sessionId] = { ...existing, ...update }
  await persistAnalyticsStore(store, projectPaths)
}

export function analyticsToRuntimeSession(s: SessionAnalyticsData): RuntimeSession {
  return {
    id: s.sessionId,
    skill: s.skill,
    model: s.model,
    storyId: s.storyId,
    status: s.status,
    startedAt: s.startedAt,
    endedAt: s.endedAt ?? null,
    command: s.command ?? "",
    promptPath: s.promptPath ?? "",
    logPath: s.logPath ?? "",
    worktreePath: s.worktreePath ?? null,
    acpSessionId: s.acpSessionId ?? null,
    gitAutomation: s.gitAutomation ?? null,
    exitCode: s.exitCode ?? null,
    error: s.error ?? null,
    userMessages: s.userMessages ?? [],
  }
}

export function sessionToAnalyticsUpdate(
  session: RuntimeSession
): Partial<SessionAnalyticsData> & { sessionId: string } {
  return {
    sessionId: session.id,
    skill: session.skill,
    model: session.model,
    storyId: session.storyId,
    epicId: getEpicIdFromStoryId(session.storyId),
    status: session.status,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    logPath: session.logPath,
    promptPath: session.promptPath,
    command: session.command,
    worktreePath: session.worktreePath,
    acpSessionId: session.acpSessionId ?? null,
    gitAutomation: session.gitAutomation ?? null,
    exitCode: session.exitCode,
    error: session.error,
    userMessages: session.userMessages,
  }
}

export async function persistSessionAnalytics(
  session: RuntimeSession,
  projectPaths: ReturnType<typeof getProjectPaths> = getProjectPaths()
): Promise<void> {
  const { logPath } = session
  if (!logPath) {
    return
  }
  if (!existsSync(logPath)) {
    return
  }
  try {
    const logContent = await readFile(logPath, "utf8")
    const usage = parseTokenUsageFromLog(logContent)
    await upsertAnalyticsSession(
      {
        ...sessionToAnalyticsUpdate(session),
        usage,
      },
      projectPaths
    )
  } catch {
    // ignore — analytics persistence is best-effort
  }
}

async function isPathWithinDirectory(directory: string, candidate: string): Promise<boolean> {
  try {
    const [canonicalDirectory, canonicalCandidate] = await Promise.all([
      realpath(directory),
      realpath(candidate),
    ])
    const relative = path.relative(canonicalDirectory, canonicalCandidate)
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    )
  } catch {
    return false
  }
}

export async function backfillAnalyticsStore(): Promise<void> {
  if (buildMode) {
    return
  }
  const runtimeLogsDir = getRuntimeLogsDir()
  const runtimeState = await parseRuntimeStateRobust()
  const allSessions = runtimeState?.sessions || []
  const store = await readAnalyticsStoreFromPaths([getAnalyticsStorePath()])
  let dirty = false

  // Backfill sessions from runtime-state that have logs but no store entry
  for (const session of allSessions) {
    const existing = store.sessions[session.id]
    if (existing && (existing.usage?.requests ?? 0) > 0) {
      continue
    }
    const logPath = session.logPath
    if (!logPath || !(await isPathWithinDirectory(runtimeLogsDir, logPath))) {
      continue
    }
    try {
      const logContent = await readFile(logPath, "utf8")
      const usage = parseTokenUsageFromLog(logContent)
      const hasChanged =
        !existing ||
        existing.usage?.requests !== usage.requests ||
        existing.usage?.totalTokens !== usage.totalTokens ||
        existing.usage?.tokensIn !== usage.tokensIn ||
        existing.usage?.tokensOut !== usage.tokensOut ||
        existing.usage?.tokensCached !== usage.tokensCached
      if (!hasChanged) {
        continue
      }
      store.sessions[session.id] = {
        sessionId: session.id,
        storyId: session.storyId,
        epicId: getEpicIdFromStoryId(session.storyId),
        skill: session.skill,
        model: session.model,
        status: session.status,
        startedAt: session.startedAt,
        endedAt: session.endedAt,
        usage,
        logPath: session.logPath,
        promptPath: session.promptPath,
        command: session.command,
        worktreePath: session.worktreePath,
        exitCode: session.exitCode,
        error: session.error,
        userMessages: session.userMessages,
      }
      dirty = true
    } catch {
      // ignore
    }
  }

  // Backfill orphaned log files not in runtime-state or store
  let sprintStoryIds: string[] = []
  try {
    const sprintContent = await readFile(getProjectPaths().sprintStatusFile, "utf8")
    sprintStoryIds = sprintContent
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.match(SPRINT_STORY_STATUS_REGEX))
      .map((line) => line.split(":")[0].trim())
  } catch {
    // ignore
  }

  const logFiles: Array<{ filename: string; logPath: string }> = []
  try {
    for (const filename of await readdir(runtimeLogsDir)) {
      logFiles.push({ filename, logPath: path.join(runtimeLogsDir, filename) })
    }
  } catch {
    // ignore
  }

  const knownLogPaths = new Set(allSessions.map((s) => s.logPath).filter(Boolean))

  const ANALYTICS_OLD_STYLE_SESSION_REGEX = /^(\d+)-(\d+)-(.+)$/
  const ANALYTICS_EPIC_SESSION_REGEX = /^epic-(\d+)-(.+)$/

  for (const { filename, logPath } of logFiles) {
    if (!filename.endsWith(".log")) {
      continue
    }
    if (!(await isPathWithinDirectory(runtimeLogsDir, logPath))) {
      continue
    }
    const sessionId = filename.slice(0, filename.length - 4)
    const existing = store.sessions[sessionId]
    if (existing && (existing.usage?.requests ?? 0) > 0) {
      continue
    }
    if (knownLogPaths.has(logPath) && existing?.usage?.requests && existing.usage.requests > 0) {
      continue
    }
    try {
      const logContent = await readFile(logPath, "utf8")
      const usage = parseTokenUsageFromLog(logContent)
      if (usage.requests === 0 && usage.totalTokens === 0) {
        continue
      }
      const hasChanged =
        !existing ||
        existing.usage?.requests !== usage.requests ||
        existing.usage?.totalTokens !== usage.totalTokens ||
        existing.usage?.tokensIn !== usage.tokensIn ||
        existing.usage?.tokensOut !== usage.tokensOut ||
        existing.usage?.tokensCached !== usage.tokensCached
      if (!hasChanged) {
        continue
      }
      const storyId = inferStoryIdFromLogFilename(
        sessionId,
        sprintStoryIds,
        ANALYTICS_OLD_STYLE_SESSION_REGEX,
        ANALYTICS_EPIC_SESSION_REGEX
      )
      store.sessions[sessionId] = {
        sessionId,
        storyId,
        epicId: getEpicIdFromStoryId(storyId),
        skill: inferSkillFromLogFilename(sessionId),
        model: "unknown",
        status: "completed",
        startedAt: "",
        endedAt: null,
        usage,
      }
      dirty = true
    } catch {
      // ignore
    }
  }

  if (dirty) {
    await persistAnalyticsStore(store)
  }
}
