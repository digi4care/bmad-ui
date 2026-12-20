import { mkdir, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import { z } from "zod"
import {
  getEpicIdFromStoryId,
  upsertAnalyticsSession,
} from "../analytics/index.ts"
import { getProjectPaths } from "../paths.ts"
import {
  createRuntimeSession,
  ensureRunningProcessStateIsFresh,
  incrementSessionIdCounter,
  runningProcess,
  setRunningProcess,
  setRunningProcessCanAcceptInput,
  setRunningProcessKind,
} from "../runtime/index.ts"
import { withProjectTransition } from "../project-registry.ts"
import { parseJsonBody } from "./utils.ts"
import * as bridge from "../acp-workflow-bridge.ts"
import {
  acpSessionManager,
  AcpSessionInactiveError,
  AcpSessionNotFoundError,
} from "../acp-session-manager.ts"
import type { HarnessRuntimeConfig } from "../harness-registry.ts"

const ORCHESTRATOR_INPUT_PATH_REGEX = /^\/api\/orchestrator\/input$/

const orchestratorInputSchema = z.object({ message: z.string().optional() })
const orchestratorRunSchema = z.object({
  skill: z.string().optional(),
  storyId: z.string().optional(),
  epicId: z.string().optional(),
  prompt: z.string().optional(),
  autoResolve: z.boolean().optional(),
  stage: z.string().optional(),
  epicNumber: z.number().optional(),
  harnessId: z.string().optional(),
})

export async function handleOrchestratorRoutes(
  requestUrl: URL,
  req: IncomingMessage,
  res: ServerResponse,
  registry?: { list(): Promise<unknown[]>; getRuntimeConfig(id: string): Promise<any> }
): Promise<boolean> {
  if (requestUrl.pathname === "/api/orchestrator/run" && req.method === "POST") {
    ensureRunningProcessStateIsFresh()

    if (runningProcess) {
      res.writeHead(409, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "orchestrator already running" }))
      return true
    }

    let body: z.infer<typeof orchestratorRunSchema>
    try {
      const rawBody = await parseJsonBody<unknown>(req)
      body = orchestratorRunSchema.parse(rawBody)
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Invalid orchestrator run request." }))
      return true
    }
    const skill = body.skill?.trim()
    const prompt = body.prompt?.trim()
    if (!skill && !prompt) {
      res.writeHead(400, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "skill or prompt is required" }))
      return true
    }

    if (!registry) {
      res.writeHead(400, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "ACP harness registry unavailable" }))
      return true
    }

    let harnessConfigError = false
    try {
      const session = await withProjectTransition(async () => {
        const { projectRoot } = getProjectPaths()
        let harness: HarnessRuntimeConfig
        try {
          if (body.harnessId) {
            harness = await registry.getRuntimeConfig(body.harnessId)
          } else {
            const list = await registry.list()
            const enabled = list.find((candidate): candidate is { id: string } => {
              if (typeof candidate !== "object" || candidate === null) return false
              if (!("id" in candidate) || !("enabled" in candidate)) return false
              return typeof candidate.id === "string" && candidate.enabled === true
            })
            if (!enabled) throw new Error("No enabled ACP harness")
            harness = await registry.getRuntimeConfig(enabled.id)
          }
        } catch (error) {
          harnessConfigError = true
          throw error
        }
        return acpSessionManager.start(harness, projectRoot)
      })
      const message = prompt || (skill ? `/${skill}` : "")
      acpSessionManager.enqueuePrompt(session.id, message)
      bridge.setRunningOrchestratorAcpSessionId(session.id)
      res.writeHead(202, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ status: "planned", sessionId: session.id }))
      return true
    } catch {
      if (harnessConfigError) {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Could not load ACP harness configuration." }))
      } else {
        res.writeHead(500, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Could not start orchestrator session." }))
      }
      return true
    }
  }

  if (ORCHESTRATOR_INPUT_PATH_REGEX.test(requestUrl.pathname) && req.method === "POST") {
    try {
      ensureRunningProcessStateIsFresh()
      const rawBody = await parseJsonBody<unknown>(req)
      const body = orchestratorInputSchema.parse(rawBody)
      const message = body.message?.trim() || ""

      if (!message) {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "message is required" }))
        return true
      }

      if (!bridge.runningOrchestratorAcpSessionId) {
        res.writeHead(409, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "orchestrator is not accepting input" }))
        return true
      }
      try {
        acpSessionManager.enqueuePrompt(bridge.runningOrchestratorAcpSessionId, message)
        res.writeHead(202, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ status: "sent" }))
      } catch {
        res.writeHead(409, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Could not send input to orchestrator." }))
      }
    } catch {
      res.writeHead(500, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Could not process orchestrator input." }))
    }
    return true
  }

  if (requestUrl.pathname === "/api/orchestrator/run-stage" && req.method === "POST") {
    try {
      const rawBody = await parseJsonBody<unknown>(req)
      const parsed = orchestratorRunSchema.parse(rawBody)
      const stage =
        parsed.stage === "planning" || parsed.stage === "retrospective" ? parsed.stage : null
      if (!stage) {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "invalid stage" }))
        return true
      }

      const skillName = stage === "planning" ? "gds-sprint-planning" : "gds-retrospective"
      const model = "Unavailable"
      const epicLabel =
        parsed.epicId ||
        (Number.isFinite(parsed.epicNumber) ? `epic-${parsed.epicNumber}` : "unknown-epic")

      await withProjectTransition(async () => {
        const { agentsDir } = getProjectPaths()
        const runtimeLogsDir = path.join(agentsDir, "logs")

        await mkdir(runtimeLogsDir, { recursive: true })

        const timestamp = Date.now()
        const sessionId = `${stage}-${timestamp}-${incrementSessionIdCounter()}`
        const promptPath = path.join(runtimeLogsDir, `${sessionId}.prompt.txt`)
        const logPath = path.join(runtimeLogsDir, `${sessionId}.log`)

        const prompt = [
          `/${skillName} ${epicLabel}`,
          "Follow GDS strictly.",
          "Start this in a brand new agent session.",
          "This run is non-interactive: never wait for user input.",
          "If a workflow asks for approval/checkpoint, assume approval and continue automatically.",
          "Do not end your output with a question for the user.",
          "Run only the requested skill in this session.",
          `Skill: ${skillName}`,
          `Model: ${model}`,
          `Epic: ${epicLabel}`,
        ].join("\n")

        await writeFile(promptPath, `${prompt}\n`, "utf8")
        await writeFile(logPath, "", "utf8")

        const command = ""
        const session = createRuntimeSession({
          id: sessionId,
          skill: skillName,
          model,
          storyId: epicLabel,
          command,
          promptPath,
          logPath,
        })

        await upsertAnalyticsSession({
          sessionId: session.id,
          storyId: session.storyId,
          epicId: getEpicIdFromStoryId(session.storyId),
          skill: session.skill,
          model: session.model,
          status: "planned",
          startedAt: session.startedAt,
          endedAt: null,
          usage: null,
          logPath: session.logPath,
          promptPath: session.promptPath,
          command: session.command,
          worktreePath: session.worktreePath,
        })

        res.writeHead(202, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ status: "queued", stage, skillName, sessionId }))
      })
    } catch {
      res.writeHead(500, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Could not queue orchestrator stage." }))
    }
    return true
  }

  if (requestUrl.pathname === "/api/orchestrator/stop" && req.method === "POST") {
    ensureRunningProcessStateIsFresh()

    let acpCancelError: unknown = null
    if (bridge.runningOrchestratorAcpSessionId) {
      const sessionId = bridge.runningOrchestratorAcpSessionId
      try {
        await acpSessionManager.cancel(sessionId)
        bridge.setRunningOrchestratorAcpSessionId(null)
      } catch (error) {
        if (
          error instanceof AcpSessionNotFoundError ||
          error instanceof AcpSessionInactiveError
        ) {
          bridge.setRunningOrchestratorAcpSessionId(null)
        } else {
          acpCancelError = error
        }
      }
    }

    if (runningProcess) {
      runningProcess.kill()
      setRunningProcess(null)
      setRunningProcessCanAcceptInput(false)
      setRunningProcessKind(null)
    }

    if (acpCancelError) {
      const message =
        acpCancelError instanceof Error && acpCancelError.message.trim().length > 0
          ? acpCancelError.message
          : "Failed to cancel ACP session."
      res.writeHead(502, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: message }))
      return true
    }

    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ status: "stopped" }))
    return true
  }

  return false
}
