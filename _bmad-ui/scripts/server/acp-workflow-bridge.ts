import { readFile } from "node:fs/promises"
import { acpSessionManager } from "./acp-session-manager.ts"
import { updateSprintStoryStatus } from "./epics/index.ts"
import type { HarnessRuntimeConfig } from "./harness-registry.ts"
import type { HarnessRegistryPort } from "./routes/harnesses.ts"

export const runningAcpWorkflowSessions = new Set<string>()
export let runningOrchestratorAcpSessionId: string | null = null
export function setRunningOrchestratorAcpSessionId(value: string | null): void { runningOrchestratorAcpSessionId = value }

export async function resolveSelectedHarness(registry: HarnessRegistryPort | undefined): Promise<HarnessRuntimeConfig> {
  if (!registry) throw new Error("ACP harness registry unavailable")
  const list = await registry.list()
  const enabled = (list as Array<{ id?: string; enabled?: boolean }>).find((h) => h?.enabled)
  if (!enabled?.id) throw new Error("No enabled ACP harness")
  return registry.getRuntimeConfig(enabled.id)
}

type AcpWorkflowStatusLifecycle = {
  skill: string
  storyId?: string | null
  sprintStatusFile: string
}

function isBmadDevStoryLifecycle(
  lifecycle?: AcpWorkflowStatusLifecycle
): lifecycle is AcpWorkflowStatusLifecycle & { storyId: string } {
  return lifecycle?.skill === "bmad-dev-story" && typeof lifecycle.storyId === "string" && lifecycle.storyId.length > 0
}

function isBmadCodeReviewLifecycle(
  lifecycle?: AcpWorkflowStatusLifecycle
): lifecycle is AcpWorkflowStatusLifecycle & { storyId: string } {
  return lifecycle?.skill === "bmad-code-review" && typeof lifecycle.storyId === "string" && lifecycle.storyId.length > 0
}

function watchAcpPromptTerminalEvent(
  acpSessionId: string,
  onTerminal: (event: { type: string; stopReason?: unknown }) => void | Promise<void>
): void {
  let cursor = 0
  const timer = setInterval(() => {
    const events = acpSessionManager.bufferedEvents(acpSessionId)
    if (!events) {
      clearInterval(timer)
      return
    }
    for (; cursor < events.length; cursor++) {
      const event = events[cursor] as { type?: unknown; stopReason?: unknown }
      if (event.type === "prompt_completed" || event.type === "session_error" || event.type === "prompt_cancelled") {
        clearInterval(timer)
        void Promise.resolve(onTerminal({ type: String(event.type), stopReason: event.stopReason }))
        return
      }
    }
  }, 10)
}

export async function startAcpWorkflowSession(
  registry: HarnessRegistryPort | undefined,
  projectRoot: string,
  prompt: string,
  lifecycle?: AcpWorkflowStatusLifecycle
): Promise<string> {
  const harness = await resolveSelectedHarness(registry)
  const session = await acpSessionManager.start(harness, projectRoot)

  if (isBmadDevStoryLifecycle(lifecycle)) {
    await updateSprintStoryStatus(lifecycle.storyId, "in-progress", lifecycle.sprintStatusFile)
  }

  acpSessionManager.enqueuePrompt(session.id, prompt)

  if (isBmadDevStoryLifecycle(lifecycle)) {
    watchAcpPromptTerminalEvent(session.id, async (event) => {
      if (event.type === "prompt_completed" && event.stopReason === "end_turn") {
        await updateSprintStoryStatus(lifecycle.storyId, "review", lifecycle.sprintStatusFile)
      }
    })
  }

  if (isBmadCodeReviewLifecycle(lifecycle)) {
    watchAcpPromptTerminalEvent(session.id, async (event) => {
      if (event.type === "prompt_completed" && event.stopReason === "end_turn") {
        await updateSprintStoryStatus(lifecycle.storyId, "done", lifecycle.sprintStatusFile)
      }
    })
  }

  return session.id
}

export async function readPromptText(promptPath: string): Promise<string> {
  try {
    return await readFile(promptPath, "utf8")
  } catch {
    return ""
  }
}
