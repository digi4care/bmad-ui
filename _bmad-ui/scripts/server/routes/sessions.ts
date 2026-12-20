import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import { z } from "zod"
import {
  analyticsToRuntimeSession,
  readAnalyticsStore,
  sessionToAnalyticsUpdate,
  upsertAnalyticsSession,
} from "../analytics/index.ts"
import { loadStoryDependencies } from "../epics/index.ts"
import { buildSessionDetailPayload, readOptionalTextFile } from "../logs/index.ts"
import { getProjectPaths } from "../paths.ts"
import {
  ensureRunningProcessStateIsFresh,
  markZombieAnalyticsSessionsFailed,
  resetRunningProcessState,
  runningProcess,
  runningSessionProcesses,
} from "../runtime/index.ts"
import { withProjectTransition } from "../project-registry.ts"
import { parseJsonBody } from "./utils.ts"
import {
  acpSessionManager,
  AcpSessionBusyError,
  AcpSessionInactiveError,
  AcpSessionNotFoundError,
} from "../acp-session-manager.ts"
import { runningAcpWorkflowSessions, startAcpWorkflowSession } from "../acp-workflow-bridge.ts"
import type { HarnessRegistryPort } from "./harnesses.ts"

const SESSION_DETAIL_PATH_REGEX = /^\/api\/session\/([^/]+)$/
const SESSION_EVENTS_PATH_REGEX = /^\/api\/events\/session\/([^/]+)$/
const SESSION_INPUT_PATH_REGEX = /^\/api\/session\/([^/]+)\/input$/
const SESSION_START_PATH_REGEX = /^\/api\/session\/([^/]+)\/start$/
const SESSION_ABORT_PATH_REGEX = /^\/api\/session\/([^/]+)\/abort$/

const sessionInputSchema = z.object({ message: z.string().optional() })

export async function handleSessionRoutes(
  requestUrl: URL,
  req: IncomingMessage,
  res: ServerResponse,
  registry?: HarnessRegistryPort
): Promise<boolean> {
  const runtimeLogsDir = path.join(getProjectPaths().agentsDir, "logs")
  const sessionDetailMatch = SESSION_DETAIL_PATH_REGEX.exec(requestUrl.pathname)
  if (sessionDetailMatch && req.method === "GET") {
    try {
      const sessionId = decodeURIComponent(sessionDetailMatch[1])
      const payload = await buildSessionDetailPayload(sessionId, {
        readAnalyticsStore,
        markZombiesFailed: markZombieAnalyticsSessionsFailed,
        upsertSession: upsertAnalyticsSession,
        analyticsToRuntimeSession,
      })
      if (!payload) {
        res.writeHead(404, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: `session not found: ${sessionId}` }))
        return true
      }
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify(payload))
    } catch {
      res.writeHead(500, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Failed to load session details." }))
    }
    return true
  }

  const sessionEventsMatch = SESSION_EVENTS_PATH_REGEX.exec(requestUrl.pathname)
  if (sessionEventsMatch && req.method === "GET") {
    const sessionId = decodeURIComponent(sessionEventsMatch[1])

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    })

    let lastPayload = ""

    const push = async () => {
      try {
        const payload = await buildSessionDetailPayload(sessionId, {
          readAnalyticsStore,
          markZombiesFailed: markZombieAnalyticsSessionsFailed,
          upsertSession: upsertAnalyticsSession,
          analyticsToRuntimeSession,
        })
        if (!payload) {
          res.write(
            `event: missing\ndata: ${JSON.stringify({ error: `session not found: ${sessionId}` })}\n\n`
          )
          return
        }
        const nextPayload = JSON.stringify(payload)
        if (nextPayload !== lastPayload) {
          lastPayload = nextPayload
          res.write(`data: ${nextPayload}\n\n`)
        }
      } catch {
        res.write(`event: error\ndata: ${JSON.stringify({ error: "Failed to load session events." })}\n\n`)
      }
    }

    await push()
    const interval = setInterval(push, 1000)
    req.on("close", () => clearInterval(interval))

    return true
  }

  const sessionInputMatch = SESSION_INPUT_PATH_REGEX.exec(requestUrl.pathname)

  if (sessionInputMatch && req.method === "POST") {
    try {
      await withProjectTransition(async () => {
        const sessionId = decodeURIComponent(sessionInputMatch[1])
        const rawBody = await parseJsonBody<unknown>(req)
        const body = sessionInputSchema.parse(rawBody)
        const message = body.message?.trim() || ""

        if (!message) {
          res.writeHead(400, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: "message is required" }))
          return true
        }

        const inputStore = await readAnalyticsStore()
        const inputAnalyticsSession = inputStore.sessions[sessionId]

        if (!inputAnalyticsSession) {
          res.writeHead(404, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: `session not found: ${sessionId}` }))
          return true
        }

        const session = analyticsToRuntimeSession(inputAnalyticsSession)

        const processForSession = runningSessionProcesses.get(sessionId)
        if (!processForSession?.stdin || processForSession.stdin.destroyed) {
          const acpManagerSessionId = session.acpSessionId?.trim() || null
          if (acpManagerSessionId) {
            const terminalStatuses = new Set([
              "completed",
              "complete",
              "done",
              "failed",
              "error",
              "cancelled",
              "canceled",
              "aborted",
              "closed",
              "stopped",
            ])
            const normalizedStatus = (session.status || "").trim().toLowerCase()
            const manager = acpSessionManager.get(acpManagerSessionId)
            const managerStatus = manager?.status
            const managerUnavailable =
              !manager ||
              (managerStatus !== undefined &&
                managerStatus !== "active" &&
                managerStatus !== "starting")

            if (terminalStatuses.has(normalizedStatus) || managerUnavailable) {
              res.writeHead(409, { "Content-Type": "application/json" })
              res.end(
                JSON.stringify({
                  error: `Session is unavailable for input: ${session.status || "unknown"}`,
                  sessionId,
                })
              )
              return true
            }

            try {
              acpSessionManager.enqueuePrompt(acpManagerSessionId, message)
            } catch (error) {
              const errorMessage =
                error instanceof Error && error.message.trim().length > 0
                  ? error.message
                  : "Failed to send follow-up."
              let statusCode = 500
              if (error instanceof AcpSessionNotFoundError) {
                statusCode = 404
              } else if (
                error instanceof AcpSessionBusyError ||
                error instanceof AcpSessionInactiveError
              ) {
                statusCode = 409
              }
              res.writeHead(statusCode, { "Content-Type": "application/json" })
              res.end(JSON.stringify({ error: errorMessage, sessionId }))
              return true
            }

            const userMessage = {
              id: `msg-${Date.now()}`,
              text: message,
              sentAt: new Date().toISOString(),
            }

            if (session.logPath) {
              try {
                await writeFile(session.logPath, `\n[user] ${message}\n`, {
                  encoding: "utf8",
                  flag: "a",
                })
              } catch {
                // Best-effort log append; ACP prompt was already accepted.
              }
            }

            res.writeHead(202, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ status: "sent", message: userMessage }))
            return true
          }

          const followUpId = randomUUID()
          const followUpPromptPath = path.join(
            runtimeLogsDir,
            `${followUpId}.prompt.md`
          )
          const followUpLogPath = path.join(runtimeLogsDir, `${followUpId}.log`)
          const originalPrompt = await readOptionalTextFile(session.promptPath)
          const followUpContent = [
            originalPrompt ? `Previous prompt context:\n${originalPrompt}\n\n---\n` : "",
            `Follow-up instruction:\n${message}`,
          ].join("")
          await mkdir(runtimeLogsDir, { recursive: true })
          await writeFile(followUpPromptPath, followUpContent, "utf8")

          const userMessage = {
            id: `msg-${Date.now()}`,
            text: message,
            sentAt: new Date().toISOString(),
          }
          session.userMessages = session.userMessages || []
          session.userMessages.push(userMessage)

          session.promptPath = followUpPromptPath
          session.logPath = followUpLogPath
          session.status = "planned"
          session.exitCode = null
          session.error = null
          session.endedAt = null
          await upsertAnalyticsSession(sessionToAnalyticsUpdate(session))
          try {
            const promptText = followUpContent
            const acpSessionId = await startAcpWorkflowSession(registry, getProjectPaths().projectRoot, promptText)
            session.acpSessionId = acpSessionId
            session.status = "running"
            session.startedAt = new Date().toISOString()
            const acpState = acpSessionManager.get(acpSessionId)
            const configOptions = acpState?.configOptions
            const modelOption = Array.isArray(configOptions)
              ? configOptions.find((option) => {
                  if (!option || typeof option !== "object") return false
                  if (!("category" in option)) return false
                  return option.category === "model"
                })
              : undefined
            const currentValue = modelOption && typeof modelOption === "object" && "currentValue" in modelOption ? modelOption.currentValue : undefined
            const reportedModel = typeof currentValue === "string" ? currentValue.trim() : ""
            if (reportedModel) session.model = reportedModel
            await upsertAnalyticsSession(sessionToAnalyticsUpdate(session))
          } catch {
            session.status = "failed"
            session.error = "Failed to restart session."
            session.endedAt = new Date().toISOString()
            await upsertAnalyticsSession(sessionToAnalyticsUpdate(session))
            res.writeHead(500, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ error: session.error }))
            return true
          }

          res.writeHead(202, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ status: "restarted", message: userMessage }))
          return true
        }

        const userMessage = {
          id: `msg-${Date.now()}`,
          text: message,
          sentAt: new Date().toISOString(),
        }

        session.userMessages = session.userMessages || []
        session.userMessages.push(userMessage)
        await upsertAnalyticsSession(sessionToAnalyticsUpdate(session))

        await writeFile(session.logPath, `\n[user] ${message}\n`, {
          encoding: "utf8",
          flag: "a",
        })

        if (session.acpSessionId) {
          try {
            acpSessionManager.enqueuePrompt(session.acpSessionId, message)
          } catch {
            session.status = "failed"
            session.error = "Failed to send follow-up."
            await upsertAnalyticsSession(sessionToAnalyticsUpdate(session))
            res.writeHead(500, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ error: session.error }))
            return true
          }
        } else if (processForSession?.stdin && !processForSession.stdin.destroyed) {
          processForSession.stdin.write(`${message}\n`)
        } else {
          // fallback to new ACP session
        }

        res.writeHead(202, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ status: "sent", message: userMessage }))
      })
    } catch {
      res.writeHead(500, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Failed to process session input." }))
    }
    return true
  }


  const sessionStartMatch = SESSION_START_PATH_REGEX.exec(requestUrl.pathname)
  if (sessionStartMatch && req.method === "POST") {
    try {
      await withProjectTransition(async () => {
        ensureRunningProcessStateIsFresh()

        const sessionId = decodeURIComponent(sessionStartMatch[1])
        const startStore = await readAnalyticsStore()
        const startAnalyticsSession = startStore.sessions[sessionId]

        if (!startAnalyticsSession) {
          res.writeHead(404, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: `session not found: ${sessionId}` }))
          return true
        }

        const session = analyticsToRuntimeSession(startAnalyticsSession)

        if (runningSessionProcesses.size > 0) {
          const deps = loadStoryDependencies()
          const newStoryId = session.storyId ?? null

          const runningStoryIds = new Set<string>()
          for (const [runId, runSess] of Object.entries(startStore.sessions)) {
            if (runningSessionProcesses.has(runId) && runSess.storyId) {
              runningStoryIds.add(runSess.storyId)
            }
          }

          const hasConflict =
            newStoryId !== null &&
            [...runningStoryIds].some((runningId) => {
              const newDeps = deps[newStoryId] ?? []
              const runningDeps = deps[runningId] ?? []
              return newDeps.includes(runningId) || runningDeps.includes(newStoryId)
            })

          if (hasConflict) {
            res.writeHead(409, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ error: "another orchestrator task is running" }))
            return true
          }
        }

        if (session.status !== "planned") {
          res.writeHead(409, { "Content-Type": "application/json" })
          res.end(
            JSON.stringify({
              error: `session cannot be started from status ${session.status}`,
            })
          )
          return true
        }

        try {
          const promptText = await (await import("node:fs/promises")).readFile(session.promptPath, "utf8").catch(() => "")
          const acpSessionId = await startAcpWorkflowSession(registry, getProjectPaths().projectRoot, promptText || `/${session.skill}`)
          session.acpSessionId = acpSessionId
          session.status = "running"
          session.startedAt = new Date().toISOString()
          const acpState = acpSessionManager.get(acpSessionId)
          const modelOption = acpState?.configOptions?.find((option) => option?.category === "model")
          const reportedModel = typeof modelOption?.currentValue === "string" ? modelOption.currentValue.trim() : ""
          session.model = reportedModel || "Unavailable"
          runningAcpWorkflowSessions.add(session.id)
          await upsertAnalyticsSession(sessionToAnalyticsUpdate(session))
        } catch {
          session.status = "failed"
          session.error = "Failed to start session."
          session.endedAt = new Date().toISOString()
          await upsertAnalyticsSession(sessionToAnalyticsUpdate(session))
          res.writeHead(500, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: session.error }))
          return true
        }

        res.writeHead(202, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ status: "started", sessionId }))
      })
    } catch {
      res.writeHead(500, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Failed to start session." }))
    }
    return true
  }

  const sessionAbortMatch = SESSION_ABORT_PATH_REGEX.exec(requestUrl.pathname)
  if (sessionAbortMatch && req.method === "POST") {
    try {
      await withProjectTransition(async () => {
        const sessionId = decodeURIComponent(sessionAbortMatch[1])
        const abortStore = await readAnalyticsStore()
        const abortAnalyticsSession = abortStore.sessions[sessionId]

        if (!abortAnalyticsSession) {
          res.writeHead(404, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: `session not found: ${sessionId}` }))
          return
        }

        const session = analyticsToRuntimeSession(abortAnalyticsSession)

        const processForSession = runningSessionProcesses.get(sessionId)
        if (processForSession) {
          runningSessionProcesses.delete(sessionId)
          if (runningProcess === processForSession) {
            resetRunningProcessState()
          }
          processForSession.kill()
        }
        if (session.acpSessionId) {
          const acpManagerSessionId = session.acpSessionId
          try {
            await acpSessionManager.cancel(acpManagerSessionId)
          } catch (error) {
            const message =
              error instanceof Error && error.message.trim().length > 0
                ? error.message
                : "Failed to cancel ACP session."
            const statusCode =
              error instanceof AcpSessionNotFoundError || error instanceof AcpSessionInactiveError
                ? 409
                : 502
            res.writeHead(statusCode, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ error: message, sessionId }))
            return
          }
        }

        session.status = "cancelled"
        session.error = "Cancelled by user"
        session.endedAt = new Date().toISOString()
        session.exitCode = session.exitCode ?? -1
        await upsertAnalyticsSession(sessionToAnalyticsUpdate(session))

        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ status: "aborted", sessionId }))
      })
    } catch {
      res.writeHead(500, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Failed to abort session." }))
    }
    return true
  }

  return false
}
