import type { IncomingMessage, ServerResponse } from "node:http"
import { acpSessionManager } from "../acp-session-manager.ts"
import { resolveProjectIdentity } from "../platform-paths.ts"
import { setActiveProjectRoot } from "../project-context.ts"
import { withProjectTransition, type ProjectRecord, type ProjectRegistry } from "../project-registry.ts"
import { runningProcess, runningSessionProcesses } from "../runtime/index.ts"

const MAX_REQUEST_BYTES = 1_048_576

export async function handleProjectRoutes(
  requestUrl: URL,
  req: IncomingMessage,
  res: ServerResponse,
  registry: ProjectRegistry
): Promise<boolean> {
  if (requestUrl.pathname === "/api/projects" && req.method === "GET") {
    await withProjectTransition(async () => {
      await registry.load()
      const state = registry.getState()
      const savedActive = state.recentProjects.find(
        (project) => project.id === state.activeProjectId
      )
      let activeProject: ProjectRecord | null = null

      if (savedActive) {
        try {
          const canonicalPath = await resolveProjectIdentity(savedActive.path)
          if (canonicalPath === savedActive.id) {
            activeProject = savedActive
            setActiveProjectRoot(canonicalPath)
          }
        } catch {
          // A missing or moved project remains in recents for explicit relinking.
        }
      }

      if (!activeProject) setActiveProjectRoot(null)
      sendJson(res, 200, {
        activeProject,
        recentProjects: state.recentProjects,
      })
    })
    return true
  }

  if (requestUrl.pathname === "/api/projects/open" && req.method === "POST") {
    const payload = await readJsonPayloadOrReject(req, res)
    if (payload === undefined) return true
    if (!payload || typeof payload.path !== "string") {
      sendJson(res, 400, { error: "A project path is required" })
      return true
    }

    await withProjectTransition(async () => {
      try {
        const currentState = await registry.load()
        const targetIdentity = await resolveProjectIdentity(payload.path as string)
        if (currentState.activeProjectId !== targetIdentity && hasRunningAgentProcess()) {
          sendJson(res, 409, { error: "Stop running sessions before switching projects" })
          return
        }

        const project = await registry.open(payload.path as string)
        setActiveProjectRoot(project.path)
        sendJson(res, 200, await getProjectState(registry, project))
      } catch (error) {
        sendJson(res, 400, { error: errorMessage(error) })
      }
    })
    return true
  }

  if (requestUrl.pathname === "/api/projects/activate" && req.method === "POST") {
    const payload = await readJsonPayloadOrReject(req, res)
    if (payload === undefined) return true
    if (!payload || typeof payload.id !== "string") {
      sendJson(res, 400, { error: "A recent project ID is required" })
      return true
    }

    await withProjectTransition(async () => {
      try {
        const currentState = await registry.load()
        const target = currentState.recentProjects.find((project) => project.id === payload.id)
        if (target) {
          const targetIdentity = await resolveProjectIdentity(target.path)
          if (currentState.activeProjectId !== targetIdentity && hasRunningAgentProcess()) {
            sendJson(res, 409, { error: "Stop running sessions before switching projects" })
            return
          }
        }

        const project = await registry.activate(payload.id as string)
        setActiveProjectRoot(project.path)
        sendJson(res, 200, await getProjectState(registry, project))
      } catch (error) {
        const message = errorMessage(error)
        sendJson(res, message.startsWith("Unknown project:") ? 404 : 409, { error: message })
      }
    })
    return true
  }

  return false
}

function hasRunningAgentProcess(): boolean {
  return (
    runningProcess !== null ||
    runningSessionProcesses.size > 0 ||
    acpSessionManager.hasNonTerminalSessions()
  )
}

async function getProjectState(registry: ProjectRegistry, activeProject: ProjectRecord) {
  const state = await registry.load()
  return { activeProject, recentProjects: state.recentProjects }
}

async function readJsonPayloadOrReject(
  req: IncomingMessage,
  res: ServerResponse
): Promise<Record<string, unknown> | null | undefined> {
  try {
    return await readJsonPayload(req)
  } catch (error) {
    req.resume()
    sendJson(res, 413, { error: errorMessage(error) })
    return undefined
  }
}

async function readJsonPayload(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  let byteLength = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    byteLength += buffer.byteLength
    if (byteLength > MAX_REQUEST_BYTES) throw new Error("Request body is too large")
    chunks.push(buffer)
  }

  try {
    const payload: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(payload))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
