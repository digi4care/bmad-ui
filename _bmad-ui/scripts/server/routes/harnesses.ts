import type { IncomingMessage, ServerResponse } from "node:http"
import { checkHarnessConnection, type HarnessCheckResult } from "../harness-connection.ts"
import {
  HarnessNotFoundError,
  type HarnessRuntimeConfig,
  HarnessSecretUnavailableError,
  HarnessValidationError,
} from "../harness-registry.ts"
import { getActiveProjectRoot } from "../project-context.ts"

const MAX_REQUEST_BYTES = 1_048_576
const HARNESS_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export interface HarnessRegistryPort {
  list(): Promise<unknown[]>
  create(input: Record<string, unknown>): Promise<unknown>
  update(id: string, input: Record<string, unknown>): Promise<unknown>
  setEnabled(id: string, enabled: boolean): Promise<unknown>
  remove(id: string): Promise<boolean>
  getRuntimeConfig(id: string): Promise<HarnessRuntimeConfig>
}

export type HarnessConnectionCheck = (
  harness: HarnessRuntimeConfig,
  projectRoot: string
) => Promise<HarnessCheckResult>

export async function handleHarnessRoutes(
  requestUrl: URL,
  req: IncomingMessage,
  res: ServerResponse,
  registry: HarnessRegistryPort | undefined,
  connectionCheck: HarnessConnectionCheck = checkHarnessConnection
): Promise<boolean> {
  if (!registry) {
    if (
      requestUrl.pathname === "/api/harnesses" ||
      requestUrl.pathname.startsWith("/api/harnesses/")
    ) {
      sendJson(res, 503, { error: "Harness settings are unavailable" })
      return true
    }
    return false
  }

  if (requestUrl.pathname === "/api/harnesses" && req.method === "GET") {
    try {
      sendJson(res, 200, { harnesses: await registry.list() })
    } catch {
      sendJson(res, 500, { error: "Unable to load harness settings" })
    }
    return true
  }

  if (requestUrl.pathname === "/api/harnesses" && req.method === "POST") {
    const input = await readJsonPayload(req, res)
    if (!input) return true
    try {
      sendJson(res, 201, { harness: await registry.create(input) })
    } catch (error) {
      sendRegistryError(res, error)
    }
    return true
  }

  const checkMatch = /^\/api\/harnesses\/([^/]+)\/check$/.exec(requestUrl.pathname)
  if (checkMatch && req.method === "POST") {
    const id = readHarnessId(checkMatch[1], res)
    if (!id) return true
    const projectRoot = getActiveProjectRoot()
    if (!projectRoot) {
      sendJson(res, 409, { error: "Open a project before checking an ACP harness" })
      return true
    }
    try {
      const harness = await registry.getRuntimeConfig(id)
      sendJson(res, 200, { check: await connectionCheck(harness, projectRoot) })
    } catch (error) {
      sendRegistryError(res, error)
    }
    return true
  }

  const entryMatch = /^\/api\/harnesses\/([^/]+)$/.exec(requestUrl.pathname)
  if (!entryMatch) return false
  const id = readHarnessId(entryMatch[1], res)
  if (!id) return true

  if (req.method === "PUT") {
    const input = await readJsonPayload(req, res)
    if (!input) return true
    try {
      sendJson(res, 200, { harness: await registry.update(id, input) })
    } catch (error) {
      sendRegistryError(res, error)
    }
    return true
  }
  if (req.method === "PATCH") {
    const input = await readJsonPayload(req, res)
    if (!input) return true
    if (Object.keys(input).length !== 1 || typeof input.enabled !== "boolean") {
      sendJson(res, 400, { error: "Invalid harness enabled state" })
      return true
    }
    try {
      sendJson(res, 200, { harness: await registry.setEnabled(id, input.enabled) })
    } catch (error) {
      sendRegistryError(res, error)
    }
    return true
  }

  if (req.method === "DELETE") {
    try {
      if (!(await registry.remove(id))) {
        sendJson(res, 404, { error: "Harness not found" })
      } else {
        sendJson(res, 200, { deleted: true })
      }
    } catch (error) {
      sendRegistryError(res, error)
    }
    return true
  }

  return false
}

function readHarnessId(value: string, res: ServerResponse): string | null {
  if (!HARNESS_ID_PATTERN.test(value)) {
    sendJson(res, 404, { error: "Harness not found" })
    return null
  }
  return value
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
  sendJson(res, 400, { error: "Invalid harness configuration" })
  return null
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
