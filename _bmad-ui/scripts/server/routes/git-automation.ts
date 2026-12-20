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
const GIT_AUTOMATION_MERGE_REFLOG_ACTION = "bmad-ui: git-automation merge"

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

type SessionGitAutomationState = {
  enabled: boolean
  status: "off" | "unavailable" | "awaiting" | "running" | "done" | "failed" | "skipped"
  summary: string
  canRun: boolean
  canSkip: boolean
  error: string | null
}

async function updateSessionGitAutomation(sessionId: string, gitAutomation: SessionGitAutomationState): Promise<void> {
  await upsertAnalyticsSession({ sessionId, gitAutomation }, getProjectPaths())
}

function isAcpOnlySessionRecord(entry: { sessionId: string; acpSessionId?: string | null; worktreePath?: string | null } | undefined): boolean {
  if (!entry) return false
  const acpSessionId = typeof entry.acpSessionId === "string" ? entry.acpSessionId.trim() : ""
  return acpSessionId.length > 0 && acpSessionId === entry.sessionId && !entry.worktreePath
}

type MainRollbackResult = { restored: boolean; note: string }

async function rollbackMainAfterFailedPush(
  projectRoot: string,
  preMergeSha: string,
  expectedCurrentSha: string
): Promise<MainRollbackResult> {
  try {
    const { stdout: currentShaOut } = await execFileAsync("git", ["rev-parse", "main"], { cwd: projectRoot })
    const currentSha = currentShaOut.trim()
    if (currentSha !== expectedCurrentSha) {
      return {
        restored: false,
        note: "Rollback conflict: local main moved after merge; local main was not restored.",
      }
    }

    const { stdout: statusOut } = await execFileAsync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: projectRoot })
    if (statusOut.trim() !== "") {
      return {
        restored: false,
        note: "Rollback conflict: main worktree has local changes; local main was not restored.",
      }
    }

    // Ensure the newest main reflog entry is the merge transition performed by this run.
    // A concurrent commit landed before a no-op merge can leave main@{1} equal to preMergeSha
    // while the latest reflog entry is that concurrent commit (not this run's merge). Require the
    // controlled reflog action prefix and matching transition SHAs before rollback.
    try {
      const { stdout: reflogOut } = await execFileAsync(
        "git",
        ["reflog", "-2", "--format=%H%x1f%gs", "main"],
        { cwd: projectRoot }
      )
      const [latestLine = "", previousLine = ""] = reflogOut.trimEnd().split("\n")
      const [newSha = "", subject = ""] = latestLine.split("\x1f")
      const [prevSha = ""] = previousLine.split("\x1f")
      const hasExpectedSubject =
        subject === GIT_AUTOMATION_MERGE_REFLOG_ACTION ||
        subject.startsWith(`${GIT_AUTOMATION_MERGE_REFLOG_ACTION}:`)
      if (newSha !== expectedCurrentSha || prevSha !== preMergeSha || !hasExpectedSubject) {
        return {
          restored: false,
          note: "Rollback conflict: latest main reflog entry is not this run's merge transition; local main was not restored.",
        }
      }
    } catch {
      return {
        restored: false,
        note: "Rollback conflict: could not verify main reflog merge transition; local main was not restored.",
      }
    }

    try {
      await execFileAsync(
        "git",
        [
          "update-ref",
          "-m",
          "bmad-ui: rollback local main after rejected push",
          "refs/heads/main",
          preMergeSha,
          expectedCurrentSha,
        ],
        { cwd: projectRoot }
      )
    } catch {
      return {
        restored: false,
        note: "Rollback conflict: compare-and-swap ref update failed; local main was not restored.",
      }
    }

    // Ref restored atomically. Sync index/worktree only if they still exactly match the
    // merged commit across the whole repository (projectRoot may be a subdirectory).
    // Never reset/clean/stash.
    try {
      const [unstagedDiff, stagedDiff, untrackedOut] = await Promise.all([
        execFileAsync("git", ["diff", "--name-only", "--ignore-submodules", expectedCurrentSha, "--"], {
          cwd: projectRoot,
        }),
        execFileAsync("git", ["diff", "--cached", "--name-only", "--ignore-submodules", expectedCurrentSha, "--"], {
          cwd: projectRoot,
        }),
        execFileAsync("git", ["ls-files", "--others", "--exclude-standard", "--", ":/"], { cwd: projectRoot }),
      ])
      const worktreeMatchesMergeCommit =
        unstagedDiff.stdout.trim() === "" && stagedDiff.stdout.trim() === "" && untrackedOut.stdout.trim() === ""

      if (!worktreeMatchesMergeCommit) {
        return {
          restored: true,
          note: "Local main ref restored to pre-run SHA after rejected push; worktree sync skipped because local changes appeared.",
        }
      }

      await execFileAsync("git", ["restore", "--source=HEAD", "--staged", "--worktree", "--", ":/"], { cwd: projectRoot })
    } catch {
      // Best-effort worktree sync; the local main ref has already been restored.
    }

    return { restored: true, note: "Local main restored to pre-run SHA after rejected push." }
  } catch {
    return {
      restored: false,
      note: "Rollback conflict: could not verify local main state; local main was not restored.",
    }
  }
}

export async function runGitAutomationForSession(sessionId: string): Promise<{ status: string; summary: string; error?: string | null }> {
  const store = await readAnalyticsStore()
  const entry = store.sessions[sessionId]
  if (!entry) throw new Error("session not found")
  const enabled = await readGitAutomationEnabled()
  if (!enabled) {
    const ga: SessionGitAutomationState = { enabled: false, status: "off", summary: "Git automation is off for this project.", canRun: false, canSkip: true, error: null }
    await updateSessionGitAutomation(sessionId, ga)
    return { status: "off", summary: ga.summary }
  }
  if (!entry.worktreePath) {
    const ga: SessionGitAutomationState = { enabled: true, status: "unavailable", summary: "Git automation is unavailable for this session.", canRun: false, canSkip: true, error: null }
    await updateSessionGitAutomation(sessionId, ga)
    return { status: "unavailable", summary: ga.summary }
  }
  const projectRoot = getProjectPaths().projectRoot
  const worktreePath = entry.worktreePath
  // The worktree branch is the session id by construction; no Git probing.
  const branch = sessionId
  const running: SessionGitAutomationState = { enabled: true, status: "running", summary: `Running Git automation for ${branch}.`, canRun: false, canSkip: false, error: null }
  await updateSessionGitAutomation(sessionId, running)

  let preMainSha: string | null = null
  let preMergeSha: string | null = null
  let postMergeSha: string | null = null
  let mergeCompleted = false
  let pushCompleted = false
  let preMergeConflict = false
  try {
    preMainSha = (await execFileAsync("git", ["rev-parse", "main"], { cwd: projectRoot })).stdout.trim()
    // checkout main in project root
    await execFileAsync("git", ["checkout", "main"], { cwd: projectRoot })
    await execFileAsync("git", ["fetch", "origin", "main"], { cwd: projectRoot }).catch(() => {})
    preMergeSha = (await execFileAsync("git", ["rev-parse", "main"], { cwd: projectRoot })).stdout.trim()
    if (preMergeSha !== preMainSha) {
      preMergeConflict = true
      throw new Error("local main moved before merge")
    }
    await execFileAsync("git", ["merge", "--no-edit", branch], {
      cwd: projectRoot,
      env: { ...process.env, GIT_REFLOG_ACTION: GIT_AUTOMATION_MERGE_REFLOG_ACTION },
    })
    postMergeSha = (await execFileAsync("git", ["rev-parse", "main"], { cwd: projectRoot })).stdout.trim()
    mergeCompleted = true
    await execFileAsync("git", ["push", "origin", "main"], { cwd: projectRoot })
    pushCompleted = true
    await execFileAsync("git", ["worktree", "remove", "--force", worktreePath], { cwd: projectRoot }).catch(() => {})
    await execFileAsync("git", ["branch", "-D", branch], { cwd: projectRoot }).catch(() => {})
    const summary = `Merged branch ${branch} into main and pushed.`
    const ga: SessionGitAutomationState = { enabled: true, status: "done", summary, canRun: false, canSkip: false, error: null }
    await updateSessionGitAutomation(sessionId, ga)
    return { status: "done", summary }
  } catch {
    // Conflict or failure: do not abort merge or run any further Git commands.
    // Leave worktree and branch intact for manual recovery.
    if (preMergeConflict) {
      const summary = `Git automation aborted for ${branch}: local main moved before merge; worktree and branch preserved.`
      const error = "Git automation aborted: local main moved before merge."
      const ga: SessionGitAutomationState = { enabled: true, status: "failed", summary, canRun: false, canSkip: false, error }
      await updateSessionGitAutomation(sessionId, ga)
      return { status: "failed", summary, error }
    }

    let rollback: MainRollbackResult | null = null
    // No-op merge produced no new main tip to undo; never roll back main in that case.
    if (
      !pushCompleted &&
      mergeCompleted &&
      preMainSha !== null &&
      preMergeSha !== null &&
      postMergeSha !== null &&
      postMergeSha !== preMergeSha &&
      postMergeSha !== preMainSha
    ) {
      rollback = await rollbackMainAfterFailedPush(projectRoot, preMergeSha, postMergeSha)
    }

    if (pushCompleted) {
      // Push succeeded; failure was post-push (e.g. analytics persistence). Do not roll back
      // local main and do not claim worktree/branch were preserved (cleanup may have run).
      const summary = `Git automation pushed ${branch} to main, but post-push finalization failed.`
      const error = "Git automation post-push finalization failed."
      const ga: SessionGitAutomationState = { enabled: true, status: "failed", summary, canRun: false, canSkip: false, error }
      await updateSessionGitAutomation(sessionId, ga).catch(() => {})
      return { status: "failed", summary, error }
    }

    const rollbackNote = rollback ? ` ${rollback.note}` : ""
    const summary = `Git automation failed for ${branch}; worktree and branch preserved for manual recovery.${rollbackNote}`
    const error = rollback && !rollback.restored
      ? `Git automation failed. ${rollback.note}`
      : "Git automation failed."
    const ga: SessionGitAutomationState = { enabled: true, status: "failed", summary, canRun: false, canSkip: false, error }
    await updateSessionGitAutomation(sessionId, ga)
    return { status: "failed", summary, error }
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
      const store = await readAnalyticsStore()
      const entry = store.sessions[sessionId]
      if (isAcpOnlySessionRecord(entry)) {
        res.writeHead(409, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Git automation is unavailable for ACP-only sessions.", sessionId }))
        return true
      }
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
    if (isAcpOnlySessionRecord(entry)) {
      res.writeHead(409, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Git automation is unavailable for ACP-only sessions.", sessionId }))
      return true
    }
    const ga: SessionGitAutomationState = { enabled: await readGitAutomationEnabled(), status: "skipped", summary: "Git automation skipped.", canRun: false, canSkip: false, error: null }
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
        const store = await readAnalyticsStore()
        const entry = store.sessions[sessionId]
        if (isAcpOnlySessionRecord(entry)) {
          res.writeHead(409, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: "Git automation is unavailable for ACP-only sessions.", sessionId }))
          return true
        }
        const result = await runGitAutomationForSession(sessionId)
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify(result))
        return true
      }
      if (body?.action === "skip") {
        const store = await readAnalyticsStore()
        const entry = store.sessions[sessionId]
        if (!entry) { res.writeHead(404); res.end(JSON.stringify({ error: "session not found" })); return true }
        if (isAcpOnlySessionRecord(entry)) {
          res.writeHead(409, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: "Git automation is unavailable for ACP-only sessions.", sessionId }))
          return true
        }
        const ga: SessionGitAutomationState = { enabled: await readGitAutomationEnabled(), status: "skipped", summary: "Git automation skipped.", canRun: false, canSkip: false, error: null }
        await updateSessionGitAutomation(sessionId, ga)
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ status: "skipped", summary: ga.summary }))
        return true
      }
    } catch {}
  }

  return false
}
