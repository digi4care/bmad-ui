import { type ChildProcess, execFile, spawn } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import process from "node:process"
import { promisify } from "node:util"
import type { SessionAnalyticsData } from "../analytics/index.ts"
import { updateSprintStoryStatus } from "../epics/index.ts"
import { getProjectPaths } from "../paths.ts"
import { persistRuntimeState, type RuntimeSession, type RuntimeState } from "./state.ts"

const execFilePromisified = promisify(execFile)
const execFileAsync = (file: string, args: readonly string[], options: { cwd: string }) => {
  assertChildLaunchAdmissionOpen()
  return execFilePromisified(file, args, options)
}

export function createChildLaunchGate(): ChildLaunchGate {
  let admissionOpen = true
  return {
    admit(): boolean {
      return admissionOpen
    },
    close(): void {
      admissionOpen = false
    },
    assertOpen(): void {
      if (!admissionOpen) {
        throw new Error("Child process launch admission is closed")
      }
    },
  }
}

export const serviceChildLaunchGate = createChildLaunchGate()

export function assertChildLaunchAdmissionOpen(): void {
  serviceChildLaunchGate.assertOpen()
}
export function isChildLaunchRequest(pathname: string, method: string | undefined): boolean {
  return (
    method === "POST" &&
    (/^\/api\/orchestrator\/run$/.test(pathname) ||
      /^\/api\/session\/[^/]+\/start$/.test(pathname) ||
      /^\/api\/session\/[^/]+\/input$/.test(pathname) ||
      /^\/api\/harnesses\/[^/]+\/check$/.test(pathname) ||
      /^\/api\/acp\/sessions$/.test(pathname) ||
      /^\/api\/workflow\/run-skill$/.test(pathname))
  )
}


export let buildMode = false

export function setBuildMode(value: boolean): void {
  buildMode = value
}

export let runningProcess: ReturnType<typeof spawn> | null = null
export const runningSessionProcesses = new Map<string, ChildProcess>()
export let runningProcessCanAcceptInput = false
export let runningProcessKind: "orchestrator" | "stage" | null = null
export let activeWorkflowSkill: string | null = null
export let sessionIdCounter = 0

export function setActiveWorkflowSkill(skill: string | null): void {
  activeWorkflowSkill = skill
}

export function incrementSessionIdCounter(): number {
  sessionIdCounter += 1
  return sessionIdCounter
}

export function setRunningProcess(p: ReturnType<typeof spawn> | null): void {
  runningProcess = p
}

export function setRunningProcessCanAcceptInput(v: boolean): void {
  runningProcessCanAcceptInput = v
}

export function setRunningProcessKind(k: "orchestrator" | "stage" | null): void {
  runningProcessKind = k
}

export function isChildProcessAlive(processRef: ChildProcess): boolean {
  if (processRef.exitCode !== null || processRef.signalCode !== null) {
    return false
  }

  if (!processRef.pid) {
    return false
  }

  try {
    process.kill(processRef.pid, 0)
    return true
  } catch {
    return false
  }
}

export async function stopRuntimeProcessTrees(
  children: ChildProcess[],
  gracefulTimeoutMs: number,
  forceTimeoutMs: number
): Promise<void> {
  if (children.length === 0) return

  if (process.platform === "win32") {
    await Promise.all(
      children.map((child) => stopWindowsProcessTree(child, gracefulTimeoutMs, forceTimeoutMs))
    )
    return
  }

  for (const child of children) signalProcessTree(child, "SIGTERM")
  const stopped = await waitForProcessTrees(children, gracefulTimeoutMs)
  if (stopped) return

  for (const child of children) signalProcessTree(child, "SIGKILL")
  await waitForProcessTrees(children, forceTimeoutMs)
}

export async function stopWindowsProcessTree(
  child: ChildProcess,
  gracefulTimeoutMs: number,
  forceTimeoutMs: number,
  waitForGracePeriod: (milliseconds: number) => Promise<void> = delay,
  terminateTree: (pid: number, timeoutMs: number) => Promise<void> = runTaskkillTree
): Promise<void> {
  await waitForGracePeriod(gracefulTimeoutMs)
  if (child.pid) await terminateTree(child.pid, forceTimeoutMs)
}

async function runTaskkillTree(pid: number, timeoutMs: number): Promise<void> {
  const taskkill = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true,
  })
  return new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, timeoutMs)
    const finish = () => {
      clearTimeout(timeout)
      resolve()
    }
    taskkill.once("close", finish)
    taskkill.once("error", finish)
  })
}

function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
    }
  }
  child.kill(signal)
}

function processTreeIsAlive(child: ChildProcess): boolean {
  if (child.exitCode === null && child.signalCode === null) return true
  if (process.platform === "win32" || !child.pid) return false
  try {
    process.kill(-child.pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForProcessTrees(children: ChildProcess[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (children.some(processTreeIsAlive)) {
    if (Date.now() >= deadline) return false
    await delay(Math.min(50, deadline - Date.now()))
  }
  return true
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

export function resetRunningProcessState(): void {
  runningProcess = null
  runningProcessCanAcceptInput = false
  runningProcessKind = null
}

export function ensureRunningProcessStateIsFresh(): void {
  if (!runningProcess) {
    return
  }

  if (!isChildProcessAlive(runningProcess)) {
    resetRunningProcessState()
  }
}

export async function markZombieSessionsAsFailed(
  runtimeState: RuntimeState | null
): Promise<boolean> {
  if (buildMode) {
    return false
  }
  if (!runtimeState?.sessions) {
    return false
  }

  let mutated = false

  for (const session of runtimeState.sessions) {
    if (session.status !== "running") {
      continue
    }

    if (runningSessionProcesses.has(session.id)) {
      continue
    }

    const logEmpty =
      !session.logPath || !existsSync(session.logPath) || statSync(session.logPath).size === 0

    if (logEmpty) {
      session.status = "failed"
      session.error = "Agent process produced no output (0-byte log)"
      session.endedAt = session.endedAt || new Date().toISOString()
      session.exitCode = session.exitCode ?? -1
      mutated = true
    } else {
      session.status = "completed"
      session.endedAt = session.endedAt || new Date().toISOString()
      session.exitCode = session.exitCode ?? 0
      mutated = true
    }
  }

  if (mutated) {
    await persistRuntimeState(runtimeState)
  }

  return mutated
}

type UpsertSessionFn = (update: {
  sessionId: string
  status?: string
  error?: string
  endedAt?: string | null
  exitCode?: number | null
}) => Promise<void>

export async function markZombieAnalyticsSessionsFailed(
  sessions: SessionAnalyticsData[],
  upsertSession: UpsertSessionFn
): Promise<boolean> {
  if (buildMode) {
    return false
  }

  let mutated = false

  for (const session of sessions) {
    if (session.status !== "running") {
      continue
    }

    if (runningSessionProcesses.has(session.sessionId)) {
      continue
    }

    const logEmpty =
      !session.logPath || !existsSync(session.logPath) || statSync(session.logPath).size === 0

    const update: {
      sessionId: string
      status?: string
      error?: string
      endedAt?: string | null
      exitCode?: number | null
    } = {
      sessionId: session.sessionId,
    }

    if (logEmpty) {
      update.status = "failed"
      update.error = "Agent process produced no output (0-byte log)"
      update.endedAt = session.endedAt || new Date().toISOString()
      update.exitCode = session.exitCode ?? -1
    } else {
      update.status = "completed"
      update.endedAt = session.endedAt || new Date().toISOString()
      update.exitCode = session.exitCode ?? 0
    }

    await upsertSession(update)
    mutated = true
  }

  return mutated
}

export function buildAutoResolveInstructions(skill: string): string | null {
  if (skill === "bmad-code-review") {
    return [
      "AUTOMATED ORCHESTRATION MODE — do NOT halt or wait for user input at any checkpoint.",
      "- For decision-needed findings: use your best technical judgment to resolve each one as a patch (apply the fix) or defer (if pre-existing). Never leave them unresolved.",
      "- For patch findings: batch-apply ALL fixes automatically (equivalent to option 0). Do not ask the user to choose.",
      "- After applying fixes, run the build (`npm run build` or `tsc --noEmit`) and fix any new errors before finishing.",
      "- Mark all resolved findings as checked off in the story file.",
      "- Update the story status to done only if every finding was resolved. Otherwise keep it in-progress.",
      "- Complete the entire review-and-fix cycle within this single session.",
    ].join("\n")
  }

  if (skill === "bmad-retrospective") {
    return [
      "AUTOMATED ORCHESTRATION MODE — do NOT halt or wait for user input at any checkpoint.",
      "- Set {{non_interactive}} = true for the entire workflow.",
      "- Auto-detect the epic number from sprint-status.yaml (highest epic with all stories done). Do not ask for confirmation.",
      "- If the epic is incomplete, proceed with a partial retrospective automatically.",
      "- Generate the full retrospective report and write it to the implementation artifacts folder.",
      "- Do not ask the user any questions — make all decisions autonomously.",
      "- Complete every step of the retrospective workflow without stopping.",
    ].join("\n")
  }

  return null
}

export function buildAgentCommand(model: string, promptFilePath: string): string {
  const template =
    process.env.BMAD_AGENT_COMMAND_TEMPLATE ||
    'copilot --model "{model}" --allow-all-tools --no-ask-user --no-color --plain-diff -p "$(cat "{promptFile}")"'

  return template.replaceAll("{model}", model).replaceAll("{promptFile}", `${promptFilePath}`)
}

// TODO Story 11.5: replace local type alias with import from ../analytics
type SessionAnalyticsHandlers = {
  upsertSession: (
    update: { sessionId: string; [key: string]: unknown },
    projectPaths?: ReturnType<typeof getProjectPaths>
  ) => Promise<void>
  toAnalyticsUpdate: (session: RuntimeSession) => { sessionId: string; [key: string]: unknown }
  persistSessionAnalytics: (
    session: RuntimeSession,
    projectPaths?: ReturnType<typeof getProjectPaths>
  ) => Promise<void>
}

export interface ChildLaunchGate {
  admit(): boolean
  close(): void
  assertOpen(): void
}

async function finalizeRejectedLaunch(
  session: RuntimeSession,
  analytics: SessionAnalyticsHandlers,
  projectPaths: ReturnType<typeof getProjectPaths>,
  admissionError: unknown
): Promise<void> {
  session.status = "failed"
  session.error = String(admissionError)
  session.endedAt = new Date().toISOString()
  session.exitCode = -1
  await analytics.upsertSession(analytics.toAnalyticsUpdate(session), projectPaths)
  await analytics.persistSessionAnalytics(session, projectPaths)
}

export async function startRuntimeSession(
  session: RuntimeSession,
  analytics: SessionAnalyticsHandlers,
  launchGate: Pick<ChildLaunchGate, "assertOpen"> = serviceChildLaunchGate
): Promise<void> {
  launchGate.assertOpen()
  const projectPaths = getProjectPaths()
  const { projectRoot } = projectPaths
  session.status = "running"
  session.startedAt = new Date().toISOString()
  session.endedAt = null
  session.exitCode = null
  session.error = null
  await analytics.upsertSession(analytics.toAnalyticsUpdate(session), projectPaths)

  try {
    launchGate.assertOpen()
  } catch (admissionError) {
    await finalizeRejectedLaunch(session, analytics, projectPaths, admissionError)
    throw admissionError
  }

  // Auto-update sprint-status.yaml when a dev-story session starts
  if (session.skill === "bmad-dev-story" && session.storyId) {
    await updateSprintStoryStatus(session.storyId, "in-progress", projectPaths.sprintStatusFile)
    try {
      launchGate.assertOpen()
    } catch (admissionError) {
      await updateSprintStoryStatus(session.storyId, "ready-for-dev", projectPaths.sprintStatusFile)
      await finalizeRejectedLaunch(session, analytics, projectPaths, admissionError)
      throw admissionError
    }
  }

  launchGate.assertOpen()
  const stageProcess = spawn(session.command, {
    cwd: projectRoot,
    detached: process.platform !== "win32",
    shell: true,
    env: process.env,
  })

  if (!runningProcess) {
    runningProcess = stageProcess
    runningProcessKind = "stage"
  }
  runningProcessCanAcceptInput = false
  runningSessionProcesses.set(session.id, stageProcess)

  stageProcess.stdout?.on("data", async (chunk: Buffer | string) => {
    await writeFile(session.logPath, chunk.toString(), {
      encoding: "utf8",
      flag: "a",
    })
  })

  stageProcess.stderr?.on("data", async (chunk: Buffer | string) => {
    await writeFile(session.logPath, chunk.toString(), {
      encoding: "utf8",
      flag: "a",
    })
  })

  stageProcess.on("close", async (code: number | null) => {
    const isCancelled = session.status === "cancelled"
    session.exitCode = session.exitCode ?? code ?? null
    if (!isCancelled) {
      session.status = code === 0 ? "completed" : "failed"
    }
    if (session.endedAt === null) {
      session.endedAt = new Date().toISOString()
    }
    if (!isCancelled && code !== 0 && !session.error) {
      session.error = `Agent command exited with code ${code}`
    }
    await analytics.upsertSession(analytics.toAnalyticsUpdate(session), projectPaths)
    await analytics.persistSessionAnalytics(session, projectPaths)
    // Only reset the single-process handle if this session owns it
    if (runningProcess === stageProcess) {
      resetRunningProcessState()
    }
    runningSessionProcesses.delete(session.id)

    // Auto-update sprint-status.yaml when a dev-story or code-review session ends
    if (!isCancelled && session.storyId) {
      if (session.skill === "bmad-dev-story" && code === 0) {
        await updateSprintStoryStatus(
          session.storyId,
          "review",
          projectPaths.sprintStatusFile
        )
      } else if (session.skill === "bmad-code-review" && code === 0) {
        await updateSprintStoryStatus(
          session.storyId,
          "done",
          projectPaths.sprintStatusFile
        )
      }
    }

    // Merge worktree branch into main and clean up
    if (code === 0 && !isCancelled && session.worktreePath) {
      let mergeSucceeded = false

      // Step 1: Ensure we're on main branch
      try {
        await execFileAsync("git", ["checkout", "main"], { cwd: projectRoot })
        await writeFile(session.logPath, `\n[orchestrator] switched to main branch\n`, {
          encoding: "utf8",
          flag: "a",
        })
      } catch (checkoutError) {
        await writeFile(
          session.logPath,
          `\n[orchestrator] failed to checkout main: ${String(checkoutError)}\n`,
          {
            encoding: "utf8",
            flag: "a",
          }
        )
      }

      // Step 2: Fetch latest changes
      try {
        await execFileAsync("git", ["fetch", "origin", "main"], {
          cwd: projectRoot,
        })
        await writeFile(session.logPath, `\n[orchestrator] fetched latest changes from origin\n`, {
          encoding: "utf8",
          flag: "a",
        })
      } catch (fetchError) {
        await writeFile(
          session.logPath,
          `\n[orchestrator] fetch warning: ${String(fetchError)}\n`,
          {
            encoding: "utf8",
            flag: "a",
          }
        )
      }

      // Step 3: Try merge with conflict resolution strategy (prefer worktree changes)
      try {
        await execFileAsync("git", ["merge", "--no-edit", "-X", "theirs", session.id], {
          cwd: projectRoot,
        })
        mergeSucceeded = true
        await writeFile(
          session.logPath,
          `\n[orchestrator] ✓ successfully merged branch ${session.id} into main\n`,
          {
            encoding: "utf8",
            flag: "a",
          }
        )
      } catch (_mergeError) {
        // Try to resolve conflicts automatically by taking their version (worktree)
        try {
          await execFileAsync("git", ["diff", "--name-only", "--diff-filter=U"], {
            cwd: projectRoot,
          })
          // If there are conflicts, try to resolve them
          await execFileAsync("git", ["checkout", "--theirs", "."], {
            cwd: projectRoot,
          })
          await execFileAsync("git", ["add", "-A"], { cwd: projectRoot })
          await execFileAsync(
            "git",
            ["commit", "--no-edit", "-m", `Merge branch '${session.id}' with conflict resolution`],
            { cwd: projectRoot }
          )
          mergeSucceeded = true
          await writeFile(
            session.logPath,
            `\n[orchestrator] ✓ merged with automatic conflict resolution (accepted worktree changes)\n`,
            {
              encoding: "utf8",
              flag: "a",
            }
          )
        } catch (conflictError) {
          // Last resort: abort merge and continue cleanup
          await writeFile(
            session.logPath,
            `\n[orchestrator] merge conflict resolution failed: ${String(conflictError)}\n`,
            {
              encoding: "utf8",
              flag: "a",
            }
          )
          try {
            await execFileAsync("git", ["merge", "--abort"], {
              cwd: projectRoot,
            })
            await writeFile(session.logPath, `\n[orchestrator] aborted merge attempt\n`, {
              encoding: "utf8",
              flag: "a",
            })
          } catch (abortError) {
            await writeFile(
              session.logPath,
              `\n[orchestrator] merge abort failed: ${String(abortError)}\n`,
              {
                encoding: "utf8",
                flag: "a",
              }
            )
          }
        }
      }

      // Step 4: Push changes to remote if merge succeeded
      if (mergeSucceeded) {
        try {
          await execFileAsync("git", ["push", "origin", "main"], {
            cwd: projectRoot,
          })
          await writeFile(session.logPath, `\n[orchestrator] ✓ pushed changes to origin/main\n`, {
            encoding: "utf8",
            flag: "a",
          })
        } catch (pushError) {
          await writeFile(
            session.logPath,
            `\n[orchestrator] push to remote failed: ${String(pushError)}\n`,
            {
              encoding: "utf8",
              flag: "a",
            }
          )
        }
      }

      // Step 5: Clean up worktree and branch (always attempt, even if merge failed)
      try {
        await execFileAsync("git", ["worktree", "remove", "--force", session.worktreePath], {
          cwd: projectRoot,
        })
        await writeFile(session.logPath, `\n[orchestrator] removed worktree directory\n`, {
          encoding: "utf8",
          flag: "a",
        })
      } catch (cleanupError) {
        await writeFile(
          session.logPath,
          `\n[orchestrator] worktree removal failed: ${String(cleanupError)}\n`,
          {
            encoding: "utf8",
            flag: "a",
          }
        )
      }

      try {
        await execFileAsync("git", ["branch", "-D", session.id], {
          cwd: projectRoot,
        })
        await writeFile(session.logPath, `\n[orchestrator] deleted branch ${session.id}\n`, {
          encoding: "utf8",
          flag: "a",
        })
      } catch (branchError) {
        await writeFile(
          session.logPath,
          `\n[orchestrator] branch deletion failed: ${String(branchError)}\n`,
          {
            encoding: "utf8",
            flag: "a",
          }
        )
      }
    }
  })

  stageProcess.on("error", async (err: Error) => {
    const isCancelled = session.status === "cancelled"
    if (!isCancelled) {
      session.status = "failed"
      session.error = String(err)
    }
    session.endedAt = new Date().toISOString()
    if (!isCancelled) {
      await writeFile(session.logPath, `\n${String(err)}\n`, {
        encoding: "utf8",
        flag: "a",
      })
    }
    await analytics.upsertSession(analytics.toAnalyticsUpdate(session), projectPaths)
    await analytics.persistSessionAnalytics(session, projectPaths)
    if (runningProcess === stageProcess) {
      resetRunningProcessState()
    }
    runningSessionProcesses.delete(session.id)
  })
}
