import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { afterEach, describe, expect, it, vi } from "vite-plus/test"

const mockAnalyticsState = vi.hoisted(() => ({ failDone: false }))

vi.mock("../analytics/index.ts", async () => {
  const actual = await vi.importActual("../analytics/index.ts")
  return {
    ...actual,
    upsertAnalyticsSession: async (update: unknown, projectPaths: unknown) => {
      if (mockAnalyticsState.failDone && (update as { gitAutomation?: { status?: string } } | null)?.gitAutomation?.status === "done") {
        throw new Error("simulated post-push finalization write failure")
      }
      return (actual as { upsertAnalyticsSession: (u: unknown, p: unknown) => Promise<void> }).upsertAnalyticsSession(update, projectPaths)
    },
  }
})
import {
  persistSessionAnalytics,
  sessionToAnalyticsUpdate,
  upsertAnalyticsSession,
} from "../analytics/store.ts"
import { startRuntimeSession } from "../runtime/sessions.ts"
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts"
import { handleApiRequest } from "./index.ts"

const originalProjectRoot = getActiveProjectRoot()
const execFileAsync = promisify(execFile)
const temporaryRoots: string[] = []

afterEach(async () => {
  mockAnalyticsState.failDone = false
  setActiveProjectRoot(originalProjectRoot)
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function response() {
  let statusCode = 0
  let body = ""
  const res = {
    writeHead(status: number) {
      statusCode = status
      return res
    },
    end(value = "") {
      body = value
    },
  } as unknown as ServerResponse
  return {
    res,
    get statusCode() {
      return statusCode
    },
    json: () => JSON.parse(body) as Record<string, unknown>,
  }
}

async function apiRequest(
  method: "GET" | "PUT" | "POST",
  pathname: string,
  body?: object
) {
  const req = body === undefined ? Readable.from([]) : Readable.from([JSON.stringify(body)])
  req.method = method
  const result = response()
  const handled = await handleApiRequest(
    new URL(pathname, "http://localhost"),
    req as IncomingMessage,
    result.res
  )
  expect(handled).toBe(true)
  return result
}

async function createProject(rootName: string) {
  const root = await mkdtemp(path.join(tmpdir(), rootName))
  temporaryRoots.push(root)
  const projectA = path.join(root, "project-a")
  const projectB = path.join(root, "project-b")
  await Promise.all([mkdir(projectA), mkdir(projectB)])
  return { root, projectA, projectB }
}

describe("project Git automation setting", () => {
  it("defaults off for a new project and keeps opt-in scoped to that project", async () => {
    const { projectA, projectB } = await createProject("bmad-git-setting-")
    setActiveProjectRoot(projectA)

    const initial = await apiRequest("GET", "/api/project/git-automation")
    expect(initial.statusCode).toBe(200)
    expect(initial.json()).toEqual({ enabled: false })

    const enabled = await apiRequest("PUT", "/api/project/git-automation", { enabled: true })
    expect(enabled.statusCode).toBe(200)
    expect(enabled.json()).toMatchObject({ enabled: true })

    setActiveProjectRoot(projectB)
    const otherProject = await apiRequest("GET", "/api/project/git-automation")
    expect(otherProject.statusCode).toBe(200)
    expect(otherProject.json()).toEqual({ enabled: false })

    setActiveProjectRoot(projectA)
    const restored = await apiRequest("GET", "/api/project/git-automation")
    expect(restored.json()).toEqual({ enabled: true })
  })
})

describe("Git automation error responses", () => {
  it("does not return run exception details for a missing session", async () => {
    const { projectA } = await createProject("bmad-git-error-")
    setActiveProjectRoot(projectA)

    const result = await apiRequest(
      "POST",
      "/api/session/missing-git-automation-session/git-automation/run"
    )

    expect(result.statusCode).toBe(404)
    const { error } = result.json()
    expect(result.json()).toEqual({ error: expect.any(String) })
    expect(error).not.toMatch(/Error|session not found/i)
  })
})

async function installGitRecorder(root: string) {
  const binDirectory = path.join(root, "git-recorder-bin")
  const commandLog = path.join(root, "git-commands.log")
  await mkdir(binDirectory)
  const gitPath = path.join(binDirectory, "git")
  await writeFile(
    gitPath,
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$GIT_COMMAND_LOG"\nif [ "$1" = "merge" ] && [ "$2" = "--no-edit" ]; then\n  echo "CONFLICT (content): merge conflict" >&2\n  exit 1\nfi\nexit 0\n'
  )
  await chmod(gitPath, 0o755)
  const originalPath = process.env.PATH
  const originalCommandLog = process.env.GIT_COMMAND_LOG
  process.env.PATH = `${binDirectory}${path.delimiter}${originalPath ?? ""}`
  process.env.GIT_COMMAND_LOG = commandLog
  return {
    commandLog,
    restore() {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
      if (originalCommandLog === undefined) delete process.env.GIT_COMMAND_LOG
      else process.env.GIT_COMMAND_LOG = originalCommandLog
    },
  }
}

async function completeSession(sessionId: string, worktreePath: string) {
  const summaryPersisted = Promise.withResolvers<void>()
  await startRuntimeSession(
    {
      id: sessionId,
      skill: "bmad-dev-story",
      model: "test-model",
      storyId: null,
      status: "planned",
      startedAt: "",
      endedAt: null,
      command: "exit 0",
      promptPath: "",
      logPath: "",
      worktreePath,
      exitCode: null,
      error: null,
      userMessages: [],
    },
    {
      upsertSession: async (update, projectPaths) => {
        await upsertAnalyticsSession(update, projectPaths)
        if (update.gitAutomation) summaryPersisted.resolve()
      },
      toAnalyticsUpdate: sessionToAnalyticsUpdate,
      persistSessionAnalytics,
    },
  )
  await summaryPersisted.promise
}

describe.skipIf(process.platform === "win32")("Git automation consent API", () => {
  it("records no Git commands before explicit Run and stops on conflict without abort, push, or cleanup", async () => {
    const { root, projectA } = await createProject("bmad-git-consent-")
    setActiveProjectRoot(projectA)
    const skippedSessionId = "git-automation-skipped-session"
    const conflictBranch = "bmad-dev-story/7-5-conflict"
    const conflictSessionId = conflictBranch
    const unavailableSessionId = "git-automation-no-worktree-session"
    const skippedWorktreePath = path.join(projectA, "session-worktrees", "skipped")
    const conflictWorktreePath = path.join(projectA, "session-worktrees", "conflict")
    await Promise.all([
      mkdir(skippedWorktreePath, { recursive: true }),
      mkdir(conflictWorktreePath, { recursive: true }),
    ])
    const recorder = await installGitRecorder(root)

    try {
      const expectNoGitCommands = async () => {
        await expect(readFile(recorder.commandLog, "utf8")).rejects.toMatchObject({ code: "ENOENT" })
      }

      const settings = await apiRequest("GET", "/api/project/git-automation")
      expect(settings.json()).toEqual({ enabled: false })
      await expectNoGitCommands()

      const disabledSessionId = "git-automation-disabled-session"
      await upsertAnalyticsSession({
        sessionId: disabledSessionId,
        skill: "bmad-dev-story",
        model: "Unavailable",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        usage: null,
        worktreePath: conflictWorktreePath,
      })
      const disabledRun = await apiRequest(
        "POST",
        `/api/session/${disabledSessionId}/git-automation/run`
      )
      expect(disabledRun.json()).toMatchObject({ status: "off" })
      await expectNoGitCommands()

      const enabled = await apiRequest("PUT", "/api/project/git-automation", { enabled: true })
      expect(enabled.json()).toMatchObject({ enabled: true })
      await expectNoGitCommands()

      await completeSession(skippedSessionId, skippedWorktreePath)
      await expectNoGitCommands()
      await completeSession(conflictSessionId, conflictWorktreePath)
      await expectNoGitCommands()

      await upsertAnalyticsSession({
        sessionId: unavailableSessionId,
        skill: "bmad-dev-story",
        model: "Unavailable",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        usage: null,
        worktreePath: null,
      })
      const unavailableSummary = await apiRequest(
        "GET",
        `/api/session/${unavailableSessionId}/git-automation`
      )
      expect(unavailableSummary.statusCode).toBe(200)
      expect(unavailableSummary.json()).toMatchObject({ enabled: true, gitAutomation: null })
      await expectNoGitCommands()

      const unavailableRun = await apiRequest(
        "POST",
        `/api/session/${unavailableSessionId}/git-automation/run`
      )
      expect(unavailableRun.json()).toMatchObject({
        status: "unavailable",
        summary: "Git automation is unavailable for this session.",
      })
      await expectNoGitCommands()

      const skippedSummary = await apiRequest(
        "GET",
        `/api/session/${skippedSessionId}/git-automation`
      )
      expect(skippedSummary.statusCode).toBe(200)
      expect(skippedSummary.json()).toMatchObject({
        enabled: true,
        gitAutomation: {
          enabled: true,
          status: "awaiting",
          summary: `Project: ${path.basename(projectA)}; branch: ${skippedSessionId}; target: main; remote: origin; planned operations: checkout, fetch, merge, push, cleanup.`,
          canRun: true,
          canSkip: true,
        },
      })
      await expectNoGitCommands()

      const skipped = await apiRequest(
        "POST",
        `/api/session/${skippedSessionId}/git-automation/skip`
      )
      expect(skipped.json()).toMatchObject({ status: "skipped" })
      await expectNoGitCommands()

      const summary = await apiRequest(
        "GET",
        `/api/session/${encodeURIComponent(conflictSessionId)}/git-automation`
      )
      expect(summary.statusCode).toBe(200)
      expect(summary.json()).toMatchObject({
        enabled: true,
        gitAutomation: {
          enabled: true,
          status: "awaiting",
          summary: `Project: ${path.basename(projectA)}; branch: ${conflictBranch}; target: main; remote: origin; planned operations: checkout, fetch, merge, push, cleanup.`,
          canRun: true,
          canSkip: true,
        },
      })
      await expectNoGitCommands()

      const run = await apiRequest(
        "POST",
        `/api/session/${encodeURIComponent(conflictSessionId)}/git-automation/run`
      )
      expect(run.statusCode).toBe(200)
      const runBody = run.json()
      expect(runBody).toMatchObject({ status: "failed", error: expect.any(String) })

      const failedSummary = await apiRequest(
        "GET",
        `/api/session/${encodeURIComponent(conflictSessionId)}/git-automation`
      )
      expect(failedSummary.statusCode).toBe(200)
      const gitAutomation = failedSummary.json().gitAutomation as Record<string, unknown>
      expect(gitAutomation).toMatchObject({
        status: "failed",
        error: expect.any(String),
      })
      expect.soft(runBody.error).not.toMatch(/Command failed|CONFLICT|merge conflict/i)
      expect.soft(gitAutomation.error).not.toMatch(/Command failed|CONFLICT|merge conflict/i)

      expect(run.json().summary).toMatch(/manual recovery/i)

      const commands = (await readFile(recorder.commandLog, "utf8")).trim().split(/\r?\n/)
      expect(commands).toEqual([
        "rev-parse main",
        "checkout main",
        "fetch origin main",
        "rev-parse main",
        `merge --no-edit ${conflictBranch}`,
      ])
      expect(commands.join("\n")).not.toMatch(/merge --abort|-Xours|-Xtheirs|push|worktree remove|branch -D/i)
    } finally {
      recorder.restore()
    }
  })
})


describe.skipIf(process.platform === "win32")("Git automation rejected push rollback", () => {
  it("restores local main after rejected push while preserving feature worktree and branch", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-git-push-rollback-"))
    temporaryRoots.push(root)

    const home = path.join(root, "home")
    await mkdir(home, { recursive: true })
    const gitConfigPath = path.join(home, ".gitconfig")
    await writeFile(
      gitConfigPath,
      "[user]\n\tname = QA Push Rollback\n\temail = qa@example.com\n[protocol \"file\"]\n\tallow = always\n"
    )

    const previous = {
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    }
    process.env.HOME = home
    process.env.XDG_CONFIG_HOME = path.join(home, ".config")
    process.env.XDG_DATA_HOME = path.join(home, ".local", "share")
    process.env.GIT_CONFIG_GLOBAL = gitConfigPath

    const git = async (args: string[], cwd?: string) => {
      const options: Record<string, unknown> = {}
      if (cwd) options.cwd = cwd
      const { stdout, stderr } = await execFileAsync("git", args, options)
      return { stdout, stderr }
    }

    const projectRoot = path.join(root, "project")
    const remotePath = path.join(root, "remote.git")
    const worktreePath = path.join(root, "worktree-feature")
    const sessionId = "feature-push-rejected"

    try {
      await mkdir(projectRoot)
      await git(["init", "-b", "main"], projectRoot)
      await writeFile(path.join(projectRoot, "README.md"), "initial\n")
      await git(["add", "."], projectRoot)
      await git(["commit", "-m", "initial"], projectRoot)

      await git(["init", "--bare", remotePath])

      await git(["remote", "add", "origin", remotePath], projectRoot)
      await git(["push", "-u", "origin", "main"], projectRoot)

      const hookPath = path.join(remotePath, "hooks", "pre-receive")
      await writeFile(hookPath, "#!/bin/sh\necho \"rejected by test pre-receive hook\" >&2\nexit 1\n")
      await chmod(hookPath, 0o755)

      await git(["checkout", "-b", sessionId], projectRoot)
      await writeFile(path.join(projectRoot, "feature.txt"), "feature\n")
      await git(["add", "."], projectRoot)
      await git(["commit", "-m", "feature"], projectRoot)
      await git(["checkout", "main"], projectRoot)
      await git(["worktree", "add", worktreePath, sessionId], projectRoot)

      const { stdout: preRunShaStdout } = await git(["rev-parse", "main"], projectRoot)
      const preRunSha = preRunShaStdout.trim()
      const { stdout: remotePreShaStdout } = await git(["--git-dir", remotePath, "rev-parse", "refs/heads/main"])
      const remotePreSha = remotePreShaStdout.trim()

      setActiveProjectRoot(projectRoot)
      await upsertAnalyticsSession({
        sessionId,
        skill: "bmad-dev-story",
        model: "test-model",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        usage: null,
        worktreePath,
      })
      await completeSession(sessionId, worktreePath)

      const enabled = await apiRequest("PUT", "/api/project/git-automation", { enabled: true })
      expect(enabled.json()).toMatchObject({ enabled: true })

      const run = await apiRequest(
        "POST",
        `/api/session/${encodeURIComponent(sessionId)}/git-automation/run`
      )
      expect(run.statusCode).toBe(200)
      const runBody = run.json()
      expect(runBody).toMatchObject({ status: "failed" })
      expect(String(runBody.summary ?? "")).toContain("Local main restored to pre-run SHA after rejected push.")

      const { stdout: postMainShaStdout } = await git(["rev-parse", "main"], projectRoot)
      expect(postMainShaStdout.trim()).toBe(preRunSha)

      const { stdout: statusOut } = await git(["status", "--porcelain", "--untracked-files=all"], projectRoot)
      expect(statusOut).toBe("")
      await expect(readFile(path.join(projectRoot, "feature.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
      expect(await readFile(path.join(projectRoot, "README.md"), "utf8")).toBe("initial\n")

      const { stdout: postRemoteShaStdout } = await git(["--git-dir", remotePath, "rev-parse", "refs/heads/main"])
      expect(postRemoteShaStdout.trim()).toBe(remotePreSha)

      const { stdout: worktrees } = await git(["worktree", "list", "--porcelain"], projectRoot)
      expect(worktrees).toContain(worktreePath)

      const { stdout: branches } = await git(["branch", "--list", sessionId], projectRoot)
      expect(branches.trim()).not.toBe("")
    } finally {
      try {
        await git(["worktree", "remove", "--force", worktreePath], projectRoot)
      } catch {
        // ignore cleanup errors for temp fixture
      }
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete (process.env as Record<string, string | undefined>)[key]
        else (process.env as Record<string, string | undefined>)[key] = value
      }
    }
  })

  it("restores main ref but skips worktree sync when local changes appear during rollback", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-git-rollback-dirty-"))
    temporaryRoots.push(root)

    const home = path.join(root, "home")
    await mkdir(home, { recursive: true })
    const gitConfigPath = path.join(home, ".gitconfig")
    await writeFile(
      gitConfigPath,
      "[user]\n\tname = QA Dirty Rollback\n\temail = qa@example.com\n[protocol \"file\"]\n\tallow = always\n"
    )

    const previous = {
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      PATH: process.env.PATH,
    }
    process.env.HOME = home
    process.env.XDG_CONFIG_HOME = path.join(home, ".config")
    process.env.XDG_DATA_HOME = path.join(home, ".local", "share")
    process.env.GIT_CONFIG_GLOBAL = gitConfigPath

    const git = async (args: string[], cwd?: string) => {
      const options: Record<string, unknown> = {}
      if (cwd) options.cwd = cwd
      const { stdout, stderr } = await execFileAsync("git", args, options)
      return { stdout, stderr }
    }

    const projectRoot = path.join(root, "project")
    const remotePath = path.join(root, "remote.git")
    const worktreePath = path.join(root, "worktree-feature")
    const sessionId = "feature-rollback-dirty"

    try {
      await mkdir(projectRoot)
      await git(["init", "-b", "main"], projectRoot)
      await writeFile(path.join(projectRoot, "README.md"), "initial\n")
      await git(["add", "."], projectRoot)
      await git(["commit", "-m", "initial"], projectRoot)

      await git(["init", "--bare", remotePath])
      await git(["remote", "add", "origin", remotePath], projectRoot)
      await git(["push", "-u", "origin", "main"], projectRoot)

      const hookPath = path.join(remotePath, "hooks", "pre-receive")
      await writeFile(hookPath, "#!/bin/sh\necho \"rejected by test pre-receive hook\" >&2\nexit 1\n")
      await chmod(hookPath, 0o755)

      await git(["checkout", "-b", sessionId], projectRoot)
      await writeFile(path.join(projectRoot, "feature.txt"), "feature\n")
      await git(["add", "."], projectRoot)
      await git(["commit", "-m", "feature"], projectRoot)
      await git(["checkout", "main"], projectRoot)
      await git(["worktree", "add", worktreePath, sessionId], projectRoot)

      const { stdout: preRunShaStdout } = await git(["rev-parse", "main"], projectRoot)
      const preRunSha = preRunShaStdout.trim()
      const { stdout: remotePreShaStdout } = await git(["--git-dir", remotePath, "rev-parse", "refs/heads/main"])
      const remotePreSha = remotePreShaStdout.trim()

      // Simulate a concurrent local edit landing right after the rollback CAS update-ref.
      const realGit = (await execFileAsync("which", ["git"])).stdout.trim()
      const binDirectory = path.join(root, "git-shim-bin")
      const markerFile = path.join(root, "rollback-shim-done")
      await mkdir(binDirectory)
      const shimPath = path.join(binDirectory, "git")
      await writeFile(
        shimPath,
        `#!/bin/sh\nif [ "$1" = "update-ref" ] && [ "$4" = "refs/heads/main" ]; then\n  if [ ! -f "${markerFile}" ]; then\n    touch "${markerFile}"\n    "${realGit}" "$@" || exit $?\n    printf 'concurrent local edit\\n' > "${projectRoot}/README.md"\n    exit 0\n  fi\nfi\nexec "${realGit}" "$@"\n`
      )
      await chmod(shimPath, 0o755)

      process.env.PATH = `${binDirectory}${path.delimiter}${previous.PATH ?? ""}`

      setActiveProjectRoot(projectRoot)
      await upsertAnalyticsSession({
        sessionId,
        skill: "bmad-dev-story",
        model: "test-model",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        usage: null,
        worktreePath,
      })
      await completeSession(sessionId, worktreePath)

      const enabled = await apiRequest("PUT", "/api/project/git-automation", { enabled: true })
      expect(enabled.json()).toMatchObject({ enabled: true })

      const run = await apiRequest(
        "POST",
        `/api/session/${encodeURIComponent(sessionId)}/git-automation/run`
      )
      expect(run.statusCode).toBe(200)
      const runBody = run.json()
      expect(runBody).toMatchObject({ status: "failed", error: "Git automation failed." })
      expect(String(runBody.summary ?? "")).toContain(
        "Local main ref restored to pre-run SHA after rejected push; worktree sync skipped because local changes appeared."
      )
      await expect(readFile(markerFile, "utf8")).resolves.toBe("")

      const { stdout: postMainShaStdout } = await git(["rev-parse", "main"], projectRoot)
      expect(postMainShaStdout.trim()).toBe(preRunSha)

      const { stdout: statusOut } = await git(["status", "--porcelain", "--untracked-files=all"], projectRoot)
      expect(statusOut).not.toBe("")
      expect(statusOut).toContain("README.md")
      expect(await readFile(path.join(projectRoot, "README.md"), "utf8")).toBe("concurrent local edit\n")
      expect(await readFile(path.join(projectRoot, "feature.txt"), "utf8")).toBe("feature\n")

      const { stdout: postRemoteShaStdout } = await git(["--git-dir", remotePath, "rev-parse", "refs/heads/main"])
      expect(postRemoteShaStdout.trim()).toBe(remotePreSha)

      const { stdout: worktrees } = await git(["worktree", "list", "--porcelain"], projectRoot)
      expect(worktrees).toContain(worktreePath)

      const { stdout: branches } = await git(["branch", "--list", sessionId], projectRoot)
      expect(branches.trim()).not.toBe("")
    } finally {
      try {
        await git(["worktree", "remove", "--force", worktreePath], projectRoot)
      } catch {
        // ignore cleanup errors for temp fixture
      }
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete (process.env as Record<string, string | undefined>)[key]
        else (process.env as Record<string, string | undefined>)[key] = value
      }
    }
  })

  it("restores and syncs the whole repository when the project root is a subdirectory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-git-subdir-rollback-"))
    temporaryRoots.push(root)

    const home = path.join(root, "home")
    await mkdir(home, { recursive: true })
    const gitConfigPath = path.join(home, ".gitconfig")
    await writeFile(
      gitConfigPath,
      "[user]\n\tname = QA Subdir Rollback\n\temail = qa@example.com\n[protocol \"file\"]\n\tallow = always\n"
    )

    const previous = {
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    }
    process.env.HOME = home
    process.env.XDG_CONFIG_HOME = path.join(home, ".config")
    process.env.XDG_DATA_HOME = path.join(home, ".local", "share")
    process.env.GIT_CONFIG_GLOBAL = gitConfigPath

    const git = async (args: string[], cwd?: string) => {
      const options: Record<string, unknown> = {}
      if (cwd) options.cwd = cwd
      const { stdout, stderr } = await execFileAsync("git", args, options)
      return { stdout, stderr }
    }

    const repoRoot = path.join(root, "repo")
    const projectRoot = path.join(repoRoot, "packages", "app")
    const remotePath = path.join(root, "remote.git")
    const worktreePath = path.join(root, "worktree-feature")
    const sessionId = "feature-subdir-rollback"

    try {
      await mkdir(projectRoot, { recursive: true })
      await git(["init", "-b", "main"], repoRoot)
      await writeFile(path.join(repoRoot, "README.md"), "root initial\n")
      await writeFile(path.join(projectRoot, "README.md"), "app initial\n")
      await git(["add", "."], repoRoot)
      await git(["commit", "-m", "initial"], repoRoot)

      await git(["init", "--bare", remotePath])
      await git(["remote", "add", "origin", remotePath], repoRoot)
      await git(["push", "-u", "origin", "main"], repoRoot)

      const hookPath = path.join(remotePath, "hooks", "pre-receive")
      await writeFile(hookPath, "#!/bin/sh\necho \"rejected by test pre-receive hook\" >&2\nexit 1\n")
      await chmod(hookPath, 0o755)

      await git(["checkout", "-b", sessionId], repoRoot)
      await writeFile(path.join(repoRoot, "outside-feature.txt"), "outside feature\n")
      await writeFile(path.join(projectRoot, "feature.txt"), "app feature\n")
      await git(["add", "."], repoRoot)
      await git(["commit", "-m", "feature"], repoRoot)
      await git(["checkout", "main"], repoRoot)
      await git(["worktree", "add", worktreePath, sessionId], repoRoot)

      const { stdout: preRunShaStdout } = await git(["rev-parse", "main"], repoRoot)
      const preRunSha = preRunShaStdout.trim()
      const { stdout: remotePreShaStdout } = await git(["--git-dir", remotePath, "rev-parse", "refs/heads/main"])
      const remotePreSha = remotePreShaStdout.trim()

      setActiveProjectRoot(projectRoot)
      await upsertAnalyticsSession({
        sessionId,
        skill: "bmad-dev-story",
        model: "test-model",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        usage: null,
        worktreePath,
      })
      await completeSession(sessionId, worktreePath)

      const enabled = await apiRequest("PUT", "/api/project/git-automation", { enabled: true })
      expect(enabled.json()).toMatchObject({ enabled: true })

      const run = await apiRequest(
        "POST",
        `/api/session/${encodeURIComponent(sessionId)}/git-automation/run`
      )
      expect(run.statusCode).toBe(200)
      const runBody = run.json()
      expect(runBody).toMatchObject({ status: "failed" })
      expect(String(runBody.summary ?? "")).toContain("Local main restored to pre-run SHA after rejected push.")

      const { stdout: postMainShaStdout } = await git(["rev-parse", "main"], repoRoot)
      expect(postMainShaStdout.trim()).toBe(preRunSha)

      const { stdout: repoStatus } = await git(["status", "--porcelain", "--untracked-files=all"], repoRoot)
      expect(repoStatus).toBe("")
      await expect(readFile(path.join(projectRoot, "feature.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
      await expect(readFile(path.join(repoRoot, "outside-feature.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
      expect(await readFile(path.join(repoRoot, "README.md"), "utf8")).toBe("root initial\n")
      expect(await readFile(path.join(projectRoot, "README.md"), "utf8")).toBe("app initial\n")

      const { stdout: postRemoteShaStdout } = await git(["--git-dir", remotePath, "rev-parse", "refs/heads/main"])
      expect(postRemoteShaStdout.trim()).toBe(remotePreSha)

      const { stdout: worktrees } = await git(["worktree", "list", "--porcelain"], repoRoot)
      expect(worktrees).toContain(worktreePath)

      const { stdout: branches } = await git(["branch", "--list", sessionId], repoRoot)
      expect(branches.trim()).not.toBe("")
    } finally {
      try {
        await git(["worktree", "remove", "--force", worktreePath], repoRoot)
      } catch {
        // ignore cleanup errors for temp fixture
      }
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete (process.env as Record<string, string | undefined>)[key]
        else (process.env as Record<string, string | undefined>)[key] = value
      }
    }
  })
})

describe.skipIf(process.platform === "win32")("Git automation absorbed concurrent main protection", () => {
  it("refuses rollback when the rejected-push merge absorbs a concurrent main commit", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-git-absorbed-"))
    temporaryRoots.push(root)

    const home = path.join(root, "home")
    await mkdir(home, { recursive: true })
    const gitConfigPath = path.join(home, ".gitconfig")
    await writeFile(
      gitConfigPath,
      "[user]\n\tname = QA Absorbed\n\temail = qa@example.com\n[protocol \"file\"]\n\tallow = always\n"
    )

    const previous = {
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      PATH: process.env.PATH,
    }
    process.env.HOME = home
    process.env.XDG_CONFIG_HOME = path.join(home, ".config")
    process.env.XDG_DATA_HOME = path.join(home, ".local", "share")
    process.env.GIT_CONFIG_GLOBAL = gitConfigPath

    const git = async (args: string[], cwd?: string) => {
      const options: Record<string, unknown> = {}
      if (cwd) options.cwd = cwd
      const { stdout, stderr } = await execFileAsync("git", args, options)
      return { stdout, stderr }
    }

    const projectRoot = path.join(root, "project")
    const remotePath = path.join(root, "remote.git")
    const worktreePath = path.join(root, "worktree-feature")
    const sessionId = "feature-absorbed"

    try {
      await mkdir(projectRoot)
      await git(["init", "-b", "main"], projectRoot)
      await writeFile(path.join(projectRoot, "README.md"), "initial\n")
      await git(["add", "."], projectRoot)
      await git(["commit", "-m", "initial"], projectRoot)

      await git(["init", "--bare", remotePath])
      await git(["remote", "add", "origin", remotePath], projectRoot)
      await git(["push", "-u", "origin", "main"], projectRoot)

      const hookPath = path.join(remotePath, "hooks", "pre-receive")
      await writeFile(hookPath, "#!/bin/sh\necho \"rejected by test pre-receive hook\" >&2\nexit 1\n")
      await chmod(hookPath, 0o755)

      // feature branch
      await git(["checkout", "-b", sessionId], projectRoot)
      await writeFile(path.join(projectRoot, "feature.txt"), "feature\n")
      await git(["add", "."], projectRoot)
      await git(["commit", "-m", "feature"], projectRoot)
      await git(["checkout", "main"], projectRoot)
      await git(["worktree", "add", worktreePath, sessionId], projectRoot)

      const { stdout: preRunShaStdout } = await git(["rev-parse", "main"], projectRoot)
      const preRunSha = preRunShaStdout.trim()
      const { stdout: remotePreShaStdout } = await git(["--git-dir", remotePath, "rev-parse", "refs/heads/main"])
      const remotePreSha = remotePreShaStdout.trim()

      const realGit = (await execFileAsync("which", ["git"])).stdout.trim()

      // Shim `git merge` so a concurrent commit lands on main right before this run's merge,
      // making the merge absorb a commit that `preMergeSha` did not observe.
      const binDirectory = path.join(root, "git-shim-bin")
      const markerFile = path.join(root, "merge-shim-done")
      await mkdir(binDirectory)
      const shimPath = path.join(binDirectory, "git")
      await writeFile(
        shimPath,
        `#!/bin/sh\nif [ "$1" = "merge" ]; then\n  if [ ! -f "${markerFile}" ]; then\n    touch "${markerFile}"\n    printf 'concurrent\\n' > "${projectRoot}/concurrent.txt"\n    "${realGit}" -C "${projectRoot}" add concurrent.txt\n    env -u GIT_REFLOG_ACTION "${realGit}" -C "${projectRoot}" commit -m "concurrent" >/dev/null 2>&1\n  fi\nfi\nexec "${realGit}" "$@"\n`
      )
      await chmod(shimPath, 0o755)

      process.env.PATH = `${binDirectory}${path.delimiter}${previous.PATH ?? ""}`

      setActiveProjectRoot(projectRoot)
      await upsertAnalyticsSession({
        sessionId,
        skill: "bmad-dev-story",
        model: "test-model",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        usage: null,
        worktreePath,
      })
      await completeSession(sessionId, worktreePath)

      const enabled = await apiRequest("PUT", "/api/project/git-automation", { enabled: true })
      expect(enabled.json()).toMatchObject({ enabled: true })

      const run = await apiRequest(
        "POST",
        `/api/session/${encodeURIComponent(sessionId)}/git-automation/run`
      )
      expect(run.statusCode).toBe(200)
      const runBody = run.json()
      expect(runBody).toMatchObject({ status: "failed" })
      const combined = String(runBody.error ?? "") + " " + String(runBody.summary ?? "")
      expect(combined).toMatch(/rollback conflict/i)
      expect(combined).toMatch(/latest main reflog entry is not this run's merge transition/i)

      const { stdout: postMainShaStdout } = await git(["rev-parse", "main"], projectRoot)
      const postMainSha = postMainShaStdout.trim()
      // Rollback refused: local main stays at the merge commit that absorbed the concurrent commit.
      expect(postMainSha).not.toBe(preRunSha)
      expect((await git(["show", "HEAD:concurrent.txt"], projectRoot)).stdout.trim()).toBe("concurrent")
      expect((await git(["show", "HEAD:feature.txt"], projectRoot)).stdout.trim()).toBe("feature")

      const { stdout: statusOut } = await git(["status", "--porcelain", "--untracked-files=all"], projectRoot)
      expect(statusOut).toBe("")

      const { stdout: postRemoteShaStdout } = await git(["--git-dir", remotePath, "rev-parse", "refs/heads/main"])
      expect(postRemoteShaStdout.trim()).toBe(remotePreSha)

      const { stdout: worktrees } = await git(["worktree", "list", "--porcelain"], projectRoot)
      expect(worktrees).toContain(worktreePath)

      const { stdout: branches } = await git(["branch", "--list", sessionId], projectRoot)
      expect(branches.trim()).not.toBe("")
    } finally {
      try {
        await git(["worktree", "remove", "--force", worktreePath], projectRoot)
      } catch {
        // ignore
      }
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete (process.env as Record<string, string | undefined>)[key]
        else (process.env as Record<string, string | undefined>)[key] = value
      }
    }
  })
})

describe.skipIf(process.platform === "win32")("Git automation post-push finalization failure", () => {
  it("keeps pushed merge tip and does not claim rollback or preserved worktree", async () => {
    mockAnalyticsState.failDone = true
    const root = await mkdtemp(path.join(tmpdir(), "bmad-git-finalize-"))
    temporaryRoots.push(root)

    const home = path.join(root, "home")
    await mkdir(home, { recursive: true })
    const gitConfigPath = path.join(home, ".gitconfig")
    await writeFile(
      gitConfigPath,
      "[user]\n\tname = QA Finalize\n\temail = qa@example.com\n[protocol \"file\"]\n\tallow = always\n"
    )

    const previous = {
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    }
    process.env.HOME = home
    process.env.XDG_CONFIG_HOME = path.join(home, ".config")
    process.env.XDG_DATA_HOME = path.join(home, ".local", "share")
    process.env.GIT_CONFIG_GLOBAL = gitConfigPath

    const git = async (args: string[], cwd?: string) => {
      const options: Record<string, unknown> = {}
      if (cwd) options.cwd = cwd
      const { stdout, stderr } = await execFileAsync("git", args, options)
      return { stdout, stderr }
    }

    const projectRoot = path.join(root, "project")
    const remotePath = path.join(root, "remote.git")
    const worktreePath = path.join(root, "worktree-feature")
    const sessionId = "feature-finalize"

    try {
      await mkdir(projectRoot)
      await git(["init", "-b", "main"], projectRoot)
      await writeFile(path.join(projectRoot, "README.md"), "initial\n")
      await git(["add", "."], projectRoot)
      await git(["commit", "-m", "initial"], projectRoot)

      await git(["init", "--bare", remotePath])
      await git(["remote", "add", "origin", remotePath], projectRoot)
      await git(["push", "-u", "origin", "main"], projectRoot)

      await git(["checkout", "-b", sessionId], projectRoot)
      await writeFile(path.join(projectRoot, "feature.txt"), "feature\n")
      await git(["add", "."], projectRoot)
      await git(["commit", "-m", "feature"], projectRoot)
      await git(["checkout", "main"], projectRoot)
      await git(["worktree", "add", worktreePath, sessionId], projectRoot)

      const { stdout: preRunShaStdout } = await git(["rev-parse", "main"], projectRoot)
      const preRunSha = preRunShaStdout.trim()

      setActiveProjectRoot(projectRoot)
      await upsertAnalyticsSession({
        sessionId,
        skill: "bmad-dev-story",
        model: "test-model",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        usage: null,
        worktreePath,
      })
      await completeSession(sessionId, worktreePath)

      const enabled = await apiRequest("PUT", "/api/project/git-automation", { enabled: true })
      expect(enabled.json()).toMatchObject({ enabled: true })

      const run = await apiRequest(
        "POST",
        `/api/session/${encodeURIComponent(sessionId)}/git-automation/run`
      )
      expect(run.statusCode).toBe(200)
      const runBody = run.json()
      expect(runBody).toMatchObject({ status: "failed" })
      expect(String(runBody.error ?? "")).toMatch(/post-push finalization/i)
      expect(String(runBody.summary ?? "")).toMatch(/post-push finalization/i)
      expect(String(runBody.summary ?? "")).not.toMatch(/manual recovery|rollback|preserved/i)

      const { stdout: postMainShaStdout } = await git(["rev-parse", "main"], projectRoot)
      const postMainSha = postMainShaStdout.trim()
      expect(postMainSha).not.toBe(preRunSha)

      const { stdout: postRemoteShaStdout } = await git(["--git-dir", remotePath, "rev-parse", "refs/heads/main"])
      expect(postRemoteShaStdout.trim()).toBe(postMainSha)

      const { stdout: worktrees } = await git(["worktree", "list", "--porcelain"], projectRoot)
      expect(worktrees).not.toContain(worktreePath)

      const { stdout: branches } = await git(["branch", "--list", sessionId], projectRoot)
      expect(branches.trim()).toBe("")

    } finally {
      try {
        await git(["worktree", "remove", "--force", worktreePath], projectRoot)
      } catch {
        // ignore
      }
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete (process.env as Record<string, string | undefined>)[key]
        else (process.env as Record<string, string | undefined>)[key] = value
      }
    }
  })
})


describe.skipIf(process.platform === "win32")("Git automation pre-merge concurrent main", () => {
  it("aborts before merge and push when local main advances after fetch", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-git-premerge-"))
    temporaryRoots.push(root)

    const home = path.join(root, "home")
    await mkdir(home, { recursive: true })
    const gitConfigPath = path.join(home, ".gitconfig")
    await writeFile(
      gitConfigPath,
      "[user]\n\tname = QA PreMerge\n\temail = qa@example.com\n[protocol \"file\"]\n\tallow = always\n"
    )

    const previous = {
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      PATH: process.env.PATH,
    }
    process.env.HOME = home
    process.env.XDG_CONFIG_HOME = path.join(home, ".config")
    process.env.XDG_DATA_HOME = path.join(home, ".local", "share")
    process.env.GIT_CONFIG_GLOBAL = gitConfigPath

    const git = async (args: string[], cwd?: string) => {
      const options: Record<string, unknown> = {}
      if (cwd) options.cwd = cwd
      const { stdout, stderr } = await execFileAsync("git", args, options)
      return { stdout, stderr }
    }

    const projectRoot = path.join(root, "project")
    const remotePath = path.join(root, "remote.git")
    const worktreePath = path.join(root, "worktree-feature")
    const sessionId = "feature-premerge"

    try {
      await mkdir(projectRoot)
      await git(["init", "-b", "main"], projectRoot)
      await writeFile(path.join(projectRoot, "README.md"), "initial\n")
      await git(["add", "."], projectRoot)
      await git(["commit", "-m", "initial"], projectRoot)
      const { stdout: initialShaOut } = await git(["rev-parse", "main"], projectRoot)
      const initialSha = initialShaOut.trim()

      await git(["init", "--bare", remotePath])
      await git(["remote", "add", "origin", remotePath], projectRoot)
      await git(["push", "-u", "origin", "main"], projectRoot)

      // feature branch
      await git(["checkout", "-b", sessionId], projectRoot)
      await writeFile(path.join(projectRoot, "feature.txt"), "feature\n")
      await git(["add", "."], projectRoot)
      await git(["commit", "-m", "feature"], projectRoot)
      await git(["checkout", "main"], projectRoot)

      // concurrent commit on main
      await writeFile(path.join(projectRoot, "concurrent.txt"), "concurrent\n")
      await git(["add", "."], projectRoot)
      await git(["commit", "-m", "concurrent"], projectRoot)
      const { stdout: concurrentShaOut } = await git(["rev-parse", "main"], projectRoot)
      const concurrentSha = concurrentShaOut.trim()

      await git(["worktree", "add", worktreePath, sessionId], projectRoot)

      const realGit = (await execFileAsync("which", ["git"])).stdout.trim()

      const binDirectory = path.join(root, "git-shim-bin")
      const counterFile = path.join(root, "revparse-counter")
      await mkdir(binDirectory)
      const shimPath = path.join(binDirectory, "git")
      await writeFile(
        shimPath,
        `#!/bin/sh\nif [ "$1" = "rev-parse" ] && [ "$2" = "main" ] && [ -z "$3" ]; then\n  if [ ! -f "${counterFile}" ]; then echo 0 > "${counterFile}"; fi\n  n=$(cat "${counterFile}")\n  if [ "$n" = "0" ]; then echo 1 > "${counterFile}"; echo "${initialSha}"; exit 0; fi\nfi\nexec "${realGit}" "$@"\n`
      )
      await chmod(shimPath, 0o755)

      const originalPath = process.env.PATH
      process.env.PATH = `${binDirectory}${path.delimiter}${originalPath ?? ""}`

      setActiveProjectRoot(projectRoot)
      await upsertAnalyticsSession({
        sessionId,
        skill: "bmad-dev-story",
        model: "test-model",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        usage: null,
        worktreePath,
      })
      await completeSession(sessionId, worktreePath)

      const enabled = await apiRequest("PUT", "/api/project/git-automation", { enabled: true })
      expect(enabled.json()).toMatchObject({ enabled: true })

      const run = await apiRequest(
        "POST",
        `/api/session/${encodeURIComponent(sessionId)}/git-automation/run`
      )
      expect(run.statusCode).toBe(200)
      const runBody = run.json()
      expect(runBody).toMatchObject({ status: "failed" })
      expect(String(runBody.error ?? "") + " " + String(runBody.summary ?? "")).toMatch(/local main moved before merge/i)


      const { stdout: postMainShaStdout } = await git(["rev-parse", "main"], projectRoot)
      expect(postMainShaStdout.trim()).toBe(concurrentSha)

      const { stdout: postRemoteShaStdout } = await git(["--git-dir", remotePath, "rev-parse", "refs/heads/main"])
      expect(postRemoteShaStdout.trim()).toBe(initialSha)

      const { stdout: worktrees } = await git(["worktree", "list", "--porcelain"], projectRoot)
      expect(worktrees).toContain(worktreePath)

      const { stdout: branches } = await git(["branch", "--list", sessionId], projectRoot)
      expect(branches.trim()).not.toBe("")
    } finally {
      try {
        await git(["worktree", "remove", "--force", worktreePath], projectRoot)
      } catch {
        // ignore
      }
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete (process.env as Record<string, string | undefined>)[key]
        else (process.env as Record<string, string | undefined>)[key] = value
      }
    }
  })
})

describe.skipIf(process.platform === "win32")("Git automation no-op merge push rejection", () => {
  it("does not roll back main when merge is a no-op and push is rejected", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-git-noop-"))
    temporaryRoots.push(root)

    const home = path.join(root, "home")
    await mkdir(home, { recursive: true })
    const gitConfigPath = path.join(home, ".gitconfig")
    await writeFile(
      gitConfigPath,
      "[user]\n\tname = QA Noop\n\temail = qa@example.com\n[protocol \"file\"]\n\tallow = always\n"
    )

    const previous = {
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    }
    process.env.HOME = home
    process.env.XDG_CONFIG_HOME = path.join(home, ".config")
    process.env.XDG_DATA_HOME = path.join(home, ".local", "share")
    process.env.GIT_CONFIG_GLOBAL = gitConfigPath

    const git = async (args: string[], cwd?: string) => {
      const options: Record<string, unknown> = {}
      if (cwd) options.cwd = cwd
      const { stdout, stderr } = await execFileAsync("git", args, options)
      return { stdout, stderr }
    }

    const projectRoot = path.join(root, "project")
    const remotePath = path.join(root, "remote.git")
    const worktreePath = path.join(root, "worktree-feature")
    const sessionId = "feature-noop"

    try {
      await mkdir(projectRoot)
      await git(["init", "-b", "main"], projectRoot)
      await writeFile(path.join(projectRoot, "README.md"), "initial\n")
      await git(["add", "."], projectRoot)
      await git(["commit", "-m", "initial"], projectRoot)

      await git(["init", "--bare", remotePath])
      await git(["remote", "add", "origin", remotePath], projectRoot)
      await git(["push", "-u", "origin", "main"], projectRoot)

      const hookPath = path.join(remotePath, "hooks", "pre-receive")
      await writeFile(hookPath, "#!/bin/sh\necho \"rejected by test pre-receive hook\" >&2\nexit 1\n")
      await chmod(hookPath, 0o755)

      // feature branch that is already contained in main
      await git(["checkout", "-b", sessionId], projectRoot)
      await writeFile(path.join(projectRoot, "feature.txt"), "feature\n")
      await git(["add", "."], projectRoot)
      await git(["commit", "-m", "feature"], projectRoot)
      await git(["checkout", "main"], projectRoot)
      await git(["merge", "--ff-only", sessionId], projectRoot)

      await git(["worktree", "add", worktreePath, sessionId], projectRoot)

      const { stdout: preRunShaStdout } = await git(["rev-parse", "main"], projectRoot)
      const preRunSha = preRunShaStdout.trim()
      const { stdout: remotePreShaStdout } = await git(["--git-dir", remotePath, "rev-parse", "refs/heads/main"])
      const remotePreSha = remotePreShaStdout.trim()

      setActiveProjectRoot(projectRoot)
      await upsertAnalyticsSession({
        sessionId,
        skill: "bmad-dev-story",
        model: "test-model",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        usage: null,
        worktreePath,
      })
      await completeSession(sessionId, worktreePath)

      const enabled = await apiRequest("PUT", "/api/project/git-automation", { enabled: true })
      expect(enabled.json()).toMatchObject({ enabled: true })

      const run = await apiRequest(
        "POST",
        `/api/session/${encodeURIComponent(sessionId)}/git-automation/run`
      )
      expect(run.statusCode).toBe(200)
      const runBody = run.json()
      expect(runBody).toMatchObject({ status: "failed" })
      expect(String(runBody.error ?? "") + " " + String(runBody.summary ?? "")).not.toMatch(/rollback/i)

      const { stdout: postMainShaStdout } = await git(["rev-parse", "main"], projectRoot)
      expect(postMainShaStdout.trim()).toBe(preRunSha)

      const { stdout: postRemoteShaStdout } = await git(["--git-dir", remotePath, "rev-parse", "refs/heads/main"])
      expect(postRemoteShaStdout.trim()).toBe(remotePreSha)

      const { stdout: worktrees } = await git(["worktree", "list", "--porcelain"], projectRoot)
      expect(worktrees).toContain(worktreePath)

      const { stdout: branches } = await git(["branch", "--list", sessionId], projectRoot)
      expect(branches.trim()).not.toBe("")
    } finally {
      try {
        await git(["worktree", "remove", "--force", worktreePath], projectRoot)
      } catch {
        // ignore
      }
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete (process.env as Record<string, string | undefined>)[key]
        else (process.env as Record<string, string | undefined>)[key] = value
      }
    }
  })
})

describe.skipIf(process.platform === "win32")("Git automation no-op merge reflog race", () => {
  it("does not roll back when a concurrent commit lands during a no-op merge", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-git-noopreflog-"))
    temporaryRoots.push(root)

    const home = path.join(root, "home")
    await mkdir(home, { recursive: true })
    const gitConfigPath = path.join(home, ".gitconfig")
    await writeFile(
      gitConfigPath,
      "[user]\n\tname = QA NoopReflog\n\temail = qa@example.com\n[protocol \"file\"]\n\tallow = always\n"
    )

    const previous = {
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      PATH: process.env.PATH,
    }
    process.env.HOME = home
    process.env.XDG_CONFIG_HOME = path.join(home, ".config")
    process.env.XDG_DATA_HOME = path.join(home, ".local", "share")
    process.env.GIT_CONFIG_GLOBAL = gitConfigPath

    const git = async (args: string[], cwd?: string) => {
      const options: Record<string, unknown> = {}
      if (cwd) options.cwd = cwd
      const { stdout, stderr } = await execFileAsync("git", args, options)
      return { stdout, stderr }
    }

    const projectRoot = path.join(root, "project")
    const remotePath = path.join(root, "remote.git")
    const worktreePath = path.join(root, "worktree-feature")
    const sessionId = "feature-noopreflog"

    try {
      await mkdir(projectRoot)
      await git(["init", "-b", "main"], projectRoot)
      await writeFile(path.join(projectRoot, "README.md"), "initial\n")
      await git(["add", "."], projectRoot)
      await git(["commit", "-m", "initial"], projectRoot)

      await git(["init", "--bare", remotePath])
      await git(["remote", "add", "origin", remotePath], projectRoot)
      await git(["push", "-u", "origin", "main"], projectRoot)

      const hookPath = path.join(remotePath, "hooks", "pre-receive")
      await writeFile(hookPath, "#!/bin/sh\necho \"rejected by test pre-receive hook\" >&2\nexit 1\n")
      await chmod(hookPath, 0o755)

      // feature branch that is already contained in main (no-op merge)
      await git(["checkout", "-b", sessionId], projectRoot)
      await writeFile(path.join(projectRoot, "feature.txt"), "feature\n")
      await git(["add", "."], projectRoot)
      await git(["commit", "-m", "feature"], projectRoot)
      await git(["checkout", "main"], projectRoot)
      await git(["merge", "--ff-only", sessionId], projectRoot)

      await git(["worktree", "add", worktreePath, sessionId], projectRoot)

      const { stdout: preRunShaStdout } = await git(["rev-parse", "main"], projectRoot)
      const preRunSha = preRunShaStdout.trim()
      const { stdout: remotePreShaStdout } = await git(["--git-dir", remotePath, "rev-parse", "refs/heads/main"])
      const remotePreSha = remotePreShaStdout.trim()

      const realGit = (await execFileAsync("which", ["git"])).stdout.trim()

      const binDirectory = path.join(root, "git-shim-bin")
      const markerFile = path.join(root, "merge-shim-done")
      await mkdir(binDirectory)
      const shimPath = path.join(binDirectory, "git")
      await writeFile(
        shimPath,
        `#!/bin/sh\nif [ "$1" = "merge" ]; then\n  if [ ! -f "${markerFile}" ]; then\n    touch "${markerFile}"\n    printf 'concurrent-b\\n' > "${projectRoot}/b-file.txt"\n    "${realGit}" -C "${projectRoot}" add b-file.txt\n    env -u GIT_REFLOG_ACTION "${realGit}" -C "${projectRoot}" commit -m "concurrent B" >/dev/null 2>&1\n  fi\nfi\nexec "${realGit}" "$@"\n`
      )
      await chmod(shimPath, 0o755)

      process.env.PATH = `${binDirectory}${path.delimiter}${process.env.PATH ?? ""}`

      setActiveProjectRoot(projectRoot)
      await upsertAnalyticsSession({
        sessionId,
        skill: "bmad-dev-story",
        model: "test-model",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        usage: null,
        worktreePath,
      })
      await completeSession(sessionId, worktreePath)

      const enabled = await apiRequest("PUT", "/api/project/git-automation", { enabled: true })
      expect(enabled.json()).toMatchObject({ enabled: true })

      const run = await apiRequest(
        "POST",
        `/api/session/${encodeURIComponent(sessionId)}/git-automation/run`
      )
      expect(run.statusCode).toBe(200)
      const runBody = run.json()
      expect(runBody).toMatchObject({ status: "failed" })
      const combined = String(runBody.error ?? "") + " " + String(runBody.summary ?? "")
      expect(combined).toMatch(/rollback conflict/i)
      expect(combined).toMatch(/latest main reflog entry is not this run's merge transition/i)

      const { stdout: postMainShaStdout } = await git(["rev-parse", "main"], projectRoot)
      const postMainSha = postMainShaStdout.trim()
      expect(postMainSha).not.toBe(preRunSha)

      const { stdout: bFile } = await git(["show", "HEAD:b-file.txt"], projectRoot)
      expect(bFile.trim()).toBe("concurrent-b")

      const { stdout: postRemoteShaStdout } = await git(["--git-dir", remotePath, "rev-parse", "refs/heads/main"])
      expect(postRemoteShaStdout.trim()).toBe(remotePreSha)

      const { stdout: worktrees } = await git(["worktree", "list", "--porcelain"], projectRoot)
      expect(worktrees).toContain(worktreePath)

      const { stdout: branches } = await git(["branch", "--list", sessionId], projectRoot)
      expect(branches.trim()).not.toBe("")
    } finally {
      try {
        await git(["worktree", "remove", "--force", worktreePath], projectRoot)
      } catch {
        // ignore
      }
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete (process.env as Record<string, string | undefined>)[key]
        else (process.env as Record<string, string | undefined>)[key] = value
      }
    }
  })
})
