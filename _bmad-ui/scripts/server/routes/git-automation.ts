import { mkdir, readFile, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { getProjectPaths } from "../paths.ts"
import { parseJsonBody } from "./utils.ts"
import { readAnalyticsStore, upsertAnalyticsSession } from "../analytics/index.ts"

const execFileAsync = promisify(execFile)
const SETTINGS_FILENAME = "git-automation.json"

export async function readGitAutomationEnabled(): Promise<boolean> {
  try {
    const raw = await readFile(settingsPath(), "utf8")
    const parsed = JSON.parse(raw) as { enabled?: unknown }
    return parsed?.enabled === true
  } catch {
    return false
  }
}

function settingsPath(): string {
  return path.join(getProjectPaths().agentsDir, SETTINGS_FILENAME)
}

async function updateSessionGitAutomation(sessionId: string, gitAutomation: any): Promise<void> {
  await upsertAnalyticsSession({ sessionId, gitAutomation }, getProjectPaths())
}

export async function runGitAutomationForSession(sessionId: string): Promise<{ status: string; summary: string; error?: string | null }> {
  const store = await readAnalyticsStore()
  const entry = store.sessions[sessionId]
  if (!entry) throw new Error("session not found")
  const enabled = await readGitAutomationEnabled()
  if (!enabled) {
    const ga = { enabled: false, status: "off", summary: "Git automation is off for this project.", canRun: false, canSkip: true, error: null }
    await updateSessionGitAutomation(sessionId, ga)
    return { status: "off", summary: ga.summary }
  }
  if (!entry.worktreePath) {
    const ga = { enabled: true, status: "unavailable", summary: "Git automation is unavailable for this session.", canRun: false, canSkip: true, error: null }
    await updateSessionGitAutomation(sessionId, ga)
    return { status: "unavailable", summary: ga.summary }
  }
  const projectRoot = getProjectPaths().projectRoot
  const worktreePath = entry.worktreePath
  // The worktree branch is the session id by construction; no Git probing.
  const branch = sessionId
  await updateSessionGitAutomation(sessionId, { enabled: true, status: "running", summary: `Running Git automation for ${branch}.`, canRun: false, canSkip: false, error: null })

  try {
    // checkout main in project root
    await execFileAsync("git", ["checkout", "main"], { cwd: projectRoot })
    await execFileAsync("git", ["fetch", "origin", "main"], { cwd: projectRoot }).catch(() => {})
    await execFileAsync("git", ["merge", "--no-edit", branch], { cwd: projectRoot })
    await execFileAsync("git", ["push", "origin", "main"], { cwd: projectRoot })
    await execFileAsync("git", ["worktree", "remove", "--force", worktreePath], { cwd: projectRoot }).catch(() => {})
    await execFileAsync("git", ["branch", "-D", branch], { cwd: projectRoot }).catch(() => {})
    const summary = `Merged branch ${branch} into main and pushed.`
    const ga = { enabled: true, status: "done", summary, canRun: false, canSkip: false, error: null }
    await updateSessionGitAutomation(sessionId, ga)
    return { status: "done", summary }
  } catch {
    // Conflict or failure: do not abort merge or run any further Git commands.
    // Leave worktree and branch intact for manual recovery.
    const summary = `Git automation failed for ${branch}; worktree and branch preserved for manual recovery.`
    const ga = { enabled: true, status: "failed", summary, canRun: false, canSkip: false, error: "Git automation failed." }
    await updateSessionGitAutomation(sessionId, ga)
    return { status: "failed", summary, error: ga.error }
  }
}

export async function handleGitAutomationRoutes(
  requestUrl: URL,
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> {
  // project setting
  if (requestUrl.pathname === "/api/project/git-automation" && req.method === "GET") {
    const enabled = await readGitAutomationEnabled()
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ enabled }))
    return true
  }
  if (requestUrl.pathname === "/api/project/git-automation" && req.method === "PUT") {
    try {
      const body = await parseJsonBody<{ enabled?: unknown }>(req)
      const enabled = body?.enabled === true
      await mkdir(getProjectPaths().agentsDir, { recursive: true })
      await writeFile(settingsPath(), `${JSON.stringify({ enabled }, null, 2)}\n`, "utf8")
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ enabled, message: enabled ? "Git automation enabled for this project." : "Git automation turned off for this project." }))
    } catch {
      res.writeHead(500, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Could not save project Git automation setting." }))
    }
    return true
  }

  // session-level
  const sessionMatch = /^\/api\/session\/([^/]+)\/git-automation$/.exec(requestUrl.pathname)
  if (sessionMatch && req.method === "GET") {
    const sessionId = decodeURIComponent(sessionMatch[1])
    const store = await readAnalyticsStore()
    const entry = store.sessions[sessionId]
    if (!entry) { res.writeHead(404); res.end(JSON.stringify({ error: "session not found" })); return true }
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ gitAutomation: entry.gitAutomation ?? null, enabled: await readGitAutomationEnabled() }))
    return true
  }

  const runMatch = /^\/api\/session\/([^/]+)\/git-automation\/run$/.exec(requestUrl.pathname)
  if (runMatch && req.method === "POST") {
    const sessionId = decodeURIComponent(runMatch[1])
    try {
      const result = await runGitAutomationForSession(sessionId)
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify(result))
    } catch {
      res.writeHead(404, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Could not run Git automation for this session." }))
    }
    return true
  }

  const skipMatch = /^\/api\/session\/([^/]+)\/git-automation\/skip$/.exec(requestUrl.pathname)
  if (skipMatch && req.method === "POST") {
    const sessionId = decodeURIComponent(skipMatch[1])
    const store = await readAnalyticsStore()
    const entry = store.sessions[sessionId]
    if (!entry) { res.writeHead(404); res.end(JSON.stringify({ error: "session not found" })); return true }
    const ga = { enabled: await readGitAutomationEnabled(), status: "skipped", summary: "Git automation skipped.", canRun: false, canSkip: false, error: null }
    await updateSessionGitAutomation(sessionId, ga)
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ status: "skipped", summary: ga.summary }))
    return true
  }

  // generic action body
  if (sessionMatch && req.method === "POST") {
    try {
      const body = await parseJsonBody<{ action?: string }>(req)
      const sessionId = decodeURIComponent(sessionMatch[1])
      if (body?.action === "run") {
        const result = await runGitAutomationForSession(sessionId)
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify(result))
        return true
      }
      if (body?.action === "skip") {
        const store = await readAnalyticsStore()
        const entry = store.sessions[sessionId]
        if (!entry) { res.writeHead(404); res.end(JSON.stringify({ error: "session not found" })); return true }
        const ga = { enabled: await readGitAutomationEnabled(), status: "skipped", summary: "Git automation skipped.", canRun: false, canSkip: false, error: null }
        await updateSessionGitAutomation(sessionId, ga)
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ status: "skipped", summary: ga.summary }))
        return true
      }
    } catch {}
  }

  return false
}
