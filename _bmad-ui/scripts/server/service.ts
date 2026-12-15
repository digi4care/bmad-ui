import type { ChildProcess } from "node:child_process"
import { timingSafeEqual } from "node:crypto"
import { createReadStream, existsSync, statSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { resolveProjectIdentity, resolveUserDirectories } from "./platform-paths.ts"
import { setActiveProjectRoot } from "./project-context.ts"
import { createProjectRegistry } from "./project-registry.ts"
import { handleApiRequest } from "./routes/index.ts"
import { acpSessionManager } from "./acp-session-manager.ts"
import {
  serviceChildLaunchGate,
  isChildLaunchRequest,
  runningProcess,
  runningSessionProcesses,
  stopRuntimeProcessTrees,
  snapshotWindowsJobHelpers,
  releaseAllWindowsJobHelpers,
} from "./runtime/index.ts"
import { ServiceSecurity } from "./service-security.ts"

import { runningHarnessChecks } from "./harness-connection.ts"

const HOST = "127.0.0.1"
const CONTROL_STATUS_PATH = "/__bmad/control/status"
const CONTROL_SHUTDOWN_PATH = "/__bmad/control/shutdown"
const CHILD_STOP_TIMEOUT_MS = 5_000
const CHILD_FORCE_STOP_TIMEOUT_MS = 2_000
const STATIC_CACHE_SECONDS = 31_536_000
const __serviceDirname = path.dirname(fileURLToPath(import.meta.url))
const DIST_DIRECTORY = path.resolve(__serviceDirname, "../../dist")

const MIME_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
}

type InstanceRecord = {
  version: 1
  pid: number | null
  port: number
  controlSecret: string
}

const port = readPort(process.env.BMAD_UI_PORT)
const origin = `http://${HOST}:${port}`
const instancePath =
  process.env.BMAD_UI_INSTANCE_FILE ?? path.join(resolveUserDirectories().dataDir, "instance.json")
const instanceRecord = await readInstanceRecord(instancePath)
const registry = createProjectRegistry()
const security = new ServiceSecurity({ origin })
let serverClosing = false


if (!existsSync(path.join(DIST_DIRECTORY, "index.html"))) {
  throw new Error(`Built UI not found at ${DIST_DIRECTORY}; run the global app build first`)
}

await restoreActiveProject()

const server = createServer((req, res) => {
  void handleRequest(req, res).catch((error) => {
    if (res.headersSent) return
    sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
  })
})

server.on("clientError", (_error, socket) => {
  socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
})

server.listen(port, HOST, () => {
  console.log(`BMAD UI listening at ${origin}`)
})

process.on("SIGTERM", () => void shutdown())
process.on("SIGINT", () => void shutdown())

async function handleRequest(req: IncomingMessage, res: ServerResponse) {
  const requestUrl = getRequestUrl(req)
  if (!requestUrl) {
    sendJson(res, 400, { error: "Invalid request URL" })
    return
  }

  const host = req.headers.host
  if (typeof host !== "string" || host.toLowerCase() !== `${HOST}:${port}`) {
    sendJson(res, 403, { error: "Host is not allowed" })
    return
  }

  if (requestUrl.pathname === CONTROL_STATUS_PATH && req.method === "GET") {
    if (!isControlRequest(req)) return sendJson(res, 404, { error: "not found" })
    return sendJson(res, 200, {
      pid: process.pid,
      version: 1,
      activeAcpSessions: acpSessionManager.processChildren().length,
    })
  }

  if (requestUrl.pathname === CONTROL_SHUTDOWN_PATH && req.method === "POST") {
    if (!isControlRequest(req)) return sendJson(res, 404, { error: "not found" })
    sendJson(res, 202, { stopping: true })
    setTimeout(() => void shutdown(), 0)
    return
  }

  if (requestUrl.pathname.startsWith("/api/")) {
    if (isChildLaunchRequest(requestUrl.pathname, req.method) && !serviceChildLaunchGate.admit()) {
      sendJson(res, 503, { error: "Service is shutting down" })
      return
    }
    await handleApiRequest(requestUrl, req, res, { security, projectRegistry: registry })
    return
  }

  await serveStatic(requestUrl, req, res)
}

async function serveStatic(requestUrl: URL, req: IncomingMessage, res: ServerResponse) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { error: "Method not allowed" })
    return
  }

  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(requestUrl.pathname)
  } catch {
    sendJson(res, 400, { error: "Invalid URL path" })
    return
  }

  const relativePath = decodedPath === "/" ? "index.html" : decodedPath.slice(1)
  let filePath = path.resolve(DIST_DIRECTORY, relativePath)
  if (isOutsideDirectory(DIST_DIRECTORY, filePath)) {
    sendJson(res, 403, { error: "Path is not allowed" })
    return
  }

  if (existsSync(filePath) && statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, "index.html")
  }

  if (!existsSync(filePath)) {
    if (path.extname(relativePath)) {
      sendJson(res, 404, { error: "not found" })
      return
    }
    filePath = path.join(DIST_DIRECTORY, "index.html")
  }

  const details = statSync(filePath)
  if (!details.isFile()) {
    sendJson(res, 404, { error: "not found" })
    return
  }

  const extension = path.extname(filePath).toLowerCase()
  const cacheControl =
    path.basename(filePath) === "index.html"
      ? "no-cache"
      : `public, max-age=${STATIC_CACHE_SECONDS}, immutable`
  res.writeHead(200, {
    "Cache-Control": cacheControl,
    "Content-Length": details.size,
    "Content-Type": MIME_TYPES[extension] ?? "application/octet-stream",
  })
  if (req.method === "HEAD") {
    res.end()
    return
  }
  createReadStream(filePath).pipe(res)
}

function isControlRequest(req: IncomingMessage): boolean {
  const supplied = req.headers["x-bmad-ui-control"]
  if (typeof supplied !== "string" || supplied.length !== instanceRecord.controlSecret.length)
    return false
  return timingSafeEqual(Buffer.from(supplied), Buffer.from(instanceRecord.controlSecret))
}

async function restoreActiveProject() {
  const state = await registry.load()
  const active = state.recentProjects.find((project) => project.id === state.activeProjectId)
  if (!active) {
    setActiveProjectRoot(null)
    return
  }

  try {
    const canonicalPath = await resolveProjectIdentity(active.path)
    setActiveProjectRoot(canonicalPath === active.id ? canonicalPath : null)
  } catch {
    setActiveProjectRoot(null)
  }
}

async function shutdown() {
  if (serverClosing) return
  serverClosing = true
  serviceChildLaunchGate.close()
  // Cancel in-flight ACP prompts, emit stopping events, drain output, and
  // stop ACP child processes with bounded graceful/force phases (no orphans).
  await acpSessionManager.shutdown()
  const liveChildren = snapshotShutdownChildren(
    runningSessionProcesses.values(),
    runningProcess,
    runningHarnessChecks,
    snapshotWindowsJobHelpers()
  )

  await stopRuntimeProcessTrees(liveChildren, CHILD_STOP_TIMEOUT_MS, CHILD_FORCE_STOP_TIMEOUT_MS)
  releaseAllWindowsJobHelpers()

  server.close(() => process.exit(0))
  server.closeIdleConnections()
  setTimeout(() => server.closeAllConnections(), CHILD_FORCE_STOP_TIMEOUT_MS).unref()
}

export function snapshotShutdownChildren(
  sessionChildren: Iterable<ChildProcess>,
  processChild: ChildProcess | null,
  harnessChildren: Iterable<ChildProcess>,
  windowsJobHelpers: Iterable<ChildProcess> = []
): ChildProcess[] {
  const children = new Set(sessionChildren)
  if (processChild) children.add(processChild)
  for (const child of harnessChildren) children.add(child)
  for (const child of windowsJobHelpers) children.add(child)
  return [...children]
}



function getRequestUrl(req: IncomingMessage): URL | null {
  if (!req.url) return null
  try {
    return new URL(req.url, origin)
  } catch {
    return null
  }
}

function isOutsideDirectory(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown) {
  res.writeHead(statusCode, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  })
  res.end(JSON.stringify(payload))
}

function readPort(value: string | undefined): number {
  const parsed = Number(value ?? "5173")
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new Error("BMAD_UI_PORT must be a valid TCP port")
  }
  return parsed
}

async function readInstanceRecord(filePath: string): Promise<InstanceRecord> {
  const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"))
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("version" in parsed) ||
    parsed.version !== 1 ||
    !("pid" in parsed) ||
    !(parsed.pid === null || typeof parsed.pid === "number") ||
    !("port" in parsed) ||
    parsed.port !== port ||
    !("controlSecret" in parsed) ||
    typeof parsed.controlSecret !== "string" ||
    parsed.controlSecret.length < 32
  ) {
    throw new Error("BMAD UI instance record is invalid")
  }
  return parsed as InstanceRecord
}
