import type { IncomingMessage, ServerResponse } from "node:http"
import {
  AcpSessionBusyError,
  AcpPermissionOptionError,
  AcpPermissionRequestNotFoundError,
  AcpSessionInactiveError,
  AcpSessionManager,
  AcpSessionNotFoundError,
  AcpSessionOptionError,
  acpSessionManager,
} from "../acp-session-manager.ts"
import {
  HarnessNotFoundError,
  HarnessSecretUnavailableError,
  HarnessValidationError,
} from "../harness-registry.ts"
import { getActiveProjectRoot } from "../project-context.ts"
import type { HarnessRegistryPort } from "./harnesses.ts"

const MAX_REQUEST_BYTES = 1_048_576
const HARNESS_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

const SESSIONS_PATH = "/api/acp/sessions"
const SESSION_ENTRY_REGEX = /^\/api\/acp\/sessions\/([^/]+)$/
const SESSION_EVENTS_REGEX = /^\/api\/acp\/sessions\/([^/]+)\/events$/
const SESSION_PROMPT_REGEX = /^\/api\/acp\/sessions\/([^/]+)\/prompt$/
const SESSION_CANCEL_REGEX = /^\/api\/acp\/sessions\/([^/]+)\/cancel$/
const SESSION_MODE_REGEX = /^\/api\/acp\/sessions\/([^/]+)\/mode$/
const SESSION_CONFIG_OPTION_REGEX = /^\/api\/acp\/sessions\/([^/]+)\/config-option$/
const SESSION_PERMISSION_REGEX = /^\/api\/acp\/sessions\/([^/]+)\/permissions\/([^/]+)$/

export async function handleAcpSessionRoutes(
  requestUrl: URL,
  req: IncomingMessage,
  res: ServerResponse,
  registry: HarnessRegistryPort | undefined,
  sessions: AcpSessionManager = acpSessionManager
): Promise<boolean> {
  const pathname = requestUrl.pathname
  if (pathname !== SESSIONS_PATH && !pathname.startsWith(`${SESSIONS_PATH}/`)) {
    return false
  }

  if (!registry) {
    sendJson(res, 503, { error: "Harness settings are unavailable" })
    return true
  }

  if (pathname === SESSIONS_PATH && req.method === "GET") {
    const projectRoot = getActiveProjectRoot()
    if (projectRoot) await sessions.restoreProjectSessions(projectRoot)
    sendJson(res, 200, {
      sessions: sessions
        .list()
        .filter(
          (session) =>
            sessions.isInMemorySession(session.id) || session.projectRoot === projectRoot
        ),
    })
    return true
  }

  if (pathname === SESSIONS_PATH && req.method === "POST") {
    const input = await readJsonPayload(req, res)
    if (!input) return true
    const harnessId = input.harnessId
    if (typeof harnessId !== "string" || !HARNESS_ID_PATTERN.test(harnessId)) {
      sendJson(res, 400, { error: "Invalid harness selection" })
      return true
    }
    const projectRoot = getActiveProjectRoot()
    if (!projectRoot) {
      sendJson(res, 409, { error: "Open a project before starting an ACP session" })
      return true
    }
    let harness
    try {
      harness = await registry.getRuntimeConfig(harnessId)
    } catch (error) {
      sendRegistryError(res, error)
      return true
    }
    if (!harness.enabled) {
      sendJson(res, 409, { error: "Harness is disabled" })
      return true
    }
    try {
      const state = await sessions.start(harness, projectRoot)
      sendJson(res, 201, { sessionId: state.id, session: state })
    } catch (error) {
      sendJson(res, 502, { error: error instanceof Error ? error.message : String(error) })
    }
    return true
  }

  const eventsMatch = SESSION_EVENTS_REGEX.exec(pathname)
  if (eventsMatch && req.method === "GET") {
    const id = decodeURIComponent(eventsMatch[1])
    const projectRoot = getActiveProjectRoot()
    if (projectRoot) await sessions.restoreProjectSessions(projectRoot)
    const state = sessions.get(id)
    const buffered = sessions.bufferedEvents(id)
    if (
      !state ||
      (!sessions.isInMemorySession(id) && state.projectRoot !== projectRoot) ||
      !buffered
    ) {
      sendJson(res, 404, { error: "ACP session not found" })
      return true
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    })
    for (const event of buffered) {
      res.write(`data: ${JSON.stringify(event)}\n\n`)
    }
    const unsubscribe = sessions.subscribe(id, res)
    req.on("close", () => {
      unsubscribe()
      if (!res.writableEnded) res.end()
    })
    return true
  }

  const promptMatch = SESSION_PROMPT_REGEX.exec(pathname)
  if (promptMatch && req.method === "POST") {
    const id = decodeURIComponent(promptMatch[1])
    const input = await readJsonPayload(req, res)
    if (!input) return true
    if (typeof input.message !== "string" || input.message.trim().length === 0) {
      sendJson(res, 400, { error: "Message is required" })
      return true
    }
    const projectRoot = getActiveProjectRoot()
    if (projectRoot) await sessions.restoreProjectSessions(projectRoot)
    const state = sessions.get(id)
    if (!state || (!sessions.isInMemorySession(id) && state.projectRoot !== projectRoot)) {
      sendJson(res, 404, { error: "ACP session not found" })
      return true
    }
    try {
      sessions.enqueuePrompt(id, input.message)
      sendJson(res, 202, { accepted: true })
    } catch (error) {
      sendSessionError(res, error)
    }
    return true
  }

  const cancelMatch = SESSION_CANCEL_REGEX.exec(pathname)
  if (cancelMatch && req.method === "POST") {
    const id = decodeURIComponent(cancelMatch[1])
    const projectRoot = getActiveProjectRoot()
    if (projectRoot) await sessions.restoreProjectSessions(projectRoot)
    const state = sessions.get(id)
    if (!state || (!sessions.isInMemorySession(id) && state.projectRoot !== projectRoot)) {
      sendJson(res, 404, { error: "ACP session not found" })
      return true
    }
    try {
      sessions.cancel(id)
      sendJson(res, 202, { accepted: true })
    } catch (error) {
      sendSessionError(res, error)
    }
    return true
  }


  const permissionMatch = SESSION_PERMISSION_REGEX.exec(pathname)
  if (permissionMatch && req.method === "POST") {
    const id = decodeURIComponent(permissionMatch[1])
    const requestId = decodeURIComponent(permissionMatch[2])
    const input = await readJsonPayload(req, res)
    if (!input) return true
    const projectRoot = getActiveProjectRoot()
    if (projectRoot) await sessions.restoreProjectSessions(projectRoot)
    const state = sessions.get(id)
    if (!state || (!sessions.isInMemorySession(id) && state.projectRoot !== projectRoot)) {
      sendJson(res, 404, { error: "ACP session not found" })
      return true
    }
    const hasOption = typeof input.optionId === "string"
    const hasCancelled = input.outcome === "cancelled"
    if ((hasOption && hasCancelled) || (!hasOption && !hasCancelled)) {
      sendJson(res, 400, { error: "Invalid permission decision" })
      return true
    }
    try {
      sessions.resolvePermission(
        id,
        requestId,
        hasOption ? { optionId: input.optionId as string } : { outcome: "cancelled" }
      )
      sendJson(res, 202, { accepted: true })
    } catch (error) {
      if (error instanceof AcpPermissionRequestNotFoundError) {
        sendJson(res, 404, { error: error.message })
      } else if (error instanceof AcpPermissionOptionError) {
        sendJson(res, 400, { error: error.message })
      } else if (error instanceof AcpSessionInactiveError) {
        sendJson(res, 409, { error: error.message })
      } else {
        sendJson(res, 500, { error: "ACP session operation failed" })
      }
    }
    return true
  }

  const modeMatch = SESSION_MODE_REGEX.exec(pathname)
  if (modeMatch && req.method === "POST") {
    const id = decodeURIComponent(modeMatch[1])
    const input = await readJsonPayload(req, res)
    if (!input) return true
    if (typeof input.modeId !== "string" || input.modeId.trim().length === 0) {
      sendJson(res, 400, { error: "Invalid mode" })
      return true
    }
    const projectRoot = getActiveProjectRoot()
    if (projectRoot) await sessions.restoreProjectSessions(projectRoot)
    const state = sessions.get(id)
    if (!state || (!sessions.isInMemorySession(id) && state.projectRoot !== projectRoot)) {
      sendJson(res, 404, { error: "ACP session not found" })
      return true
    }
    try {
      await sessions.setMode(id, input.modeId)
      sendJson(res, 202, { accepted: true })
    } catch (error) {
      if (error instanceof AcpSessionOptionError) {
        sendJson(res, 400, { error: error.message })
      } else if (error instanceof AcpSessionNotFoundError) {
        sendJson(res, 404, { error: error.message })
      } else if (error instanceof AcpSessionBusyError || error instanceof AcpSessionInactiveError) {
        sendJson(res, 409, { error: error.message })
      } else {
        sendJson(res, 500, { error: "ACP session operation failed" })
      }
    }
    return true
  }

  const configOptionMatch = SESSION_CONFIG_OPTION_REGEX.exec(pathname)
  if (configOptionMatch && req.method === "POST") {
    const id = decodeURIComponent(configOptionMatch[1])
    const input = await readJsonPayload(req, res)
    if (!input) return true
    if (typeof input.configId !== "string" || input.configId.trim().length === 0) {
      sendJson(res, 400, { error: "Invalid config option" })
      return true
    }
    const value = input.value
    if (typeof value !== "string") {
      sendJson(res, 400, { error: "Invalid config value" })
      return true
    }
    const projectRoot = getActiveProjectRoot()
    if (projectRoot) await sessions.restoreProjectSessions(projectRoot)
    const state = sessions.get(id)
    if (!state || (!sessions.isInMemorySession(id) && state.projectRoot !== projectRoot)) {
      sendJson(res, 404, { error: "ACP session not found" })
      return true
    }
    try {
      await sessions.setConfigOption(id, input.configId, value as string)
      sendJson(res, 202, { accepted: true })
    } catch (error) {
      if (error instanceof AcpSessionOptionError) {
        sendJson(res, 400, { error: error.message })
      } else if (error instanceof AcpSessionNotFoundError) {
        sendJson(res, 404, { error: error.message })
      } else if (error instanceof AcpSessionBusyError || error instanceof AcpSessionInactiveError) {
        sendJson(res, 409, { error: error.message })
      } else {
        sendJson(res, 500, { error: "ACP session operation failed" })
      }
    }
    return true
  }

  const entryMatch = SESSION_ENTRY_REGEX.exec(pathname)
  if (entryMatch && req.method === "GET") {
    const id = decodeURIComponent(entryMatch[1])
    const projectRoot = getActiveProjectRoot()
    if (projectRoot) await sessions.restoreProjectSessions(projectRoot)
    const state = sessions.get(id)
    if (!state || (!sessions.isInMemorySession(id) && state.projectRoot !== projectRoot)) {
      sendJson(res, 404, { error: "ACP session not found" })
      return true
    }
    sendJson(res, 200, { session: state })
    return true
  }

  return false
}

async function readJsonPayload(
  req: IncomingMessage,
  res: ServerResponse
): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  let byteLength = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    byteLength += buffer.byteLength
    if (byteLength > MAX_REQUEST_BYTES) {
      req.resume()
      sendJson(res, 413, { error: "Request body is too large" })
      return null
    }
    chunks.push(buffer)
  }

  try {
    const payload: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      return payload as Record<string, unknown>
    }
  } catch {
    // The client receives a stable message; raw request data may contain secrets.
  }
  sendJson(res, 400, { error: "Invalid request body" })
  return null
}

function sendSessionError(res: ServerResponse, error: unknown) {
  if (error instanceof AcpSessionNotFoundError) {
    sendJson(res, 404, { error: error.message })
  } else if (error instanceof AcpSessionBusyError || error instanceof AcpSessionInactiveError) {
    sendJson(res, 409, { error: error.message })
  } else {
    sendJson(res, 500, { error: "ACP session operation failed" })
  }
}

function sendRegistryError(res: ServerResponse, error: unknown) {
  if (error instanceof HarnessValidationError) {
    sendJson(res, 400, { error: "Invalid harness configuration" })
  } else if (error instanceof HarnessNotFoundError) {
    sendJson(res, 404, { error: "Harness not found" })
  } else if (error instanceof HarnessSecretUnavailableError) {
    sendJson(res, 409, { error: error.message })
  } else {
    sendJson(res, 500, { error: "Harness operation failed" })
  }
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown) {
  res.writeHead(statusCode, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  })
  res.end(JSON.stringify(payload))
}
