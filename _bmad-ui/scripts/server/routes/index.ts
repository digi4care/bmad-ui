// biome-ignore-all lint/performance/noBarrelFile: This API coordinator retains exports required by existing callers.
import type { IncomingMessage, ServerResponse } from "node:http"
import type { ViteDevServer } from "vite"
import { HarnessRegistry } from "../harness-registry.ts"
import { getActiveProjectRoot, getProjectRoot } from "../project-context.ts"
import { withProjectTransition, type ProjectRegistry } from "../project-registry.ts"
import { BrowserSessionCapacityError, type ServiceSecurity } from "../service-security.ts"
import { handleAnalyticsRoutes } from "./analytics.ts"
import { handleAcpSessionRoutes } from "./acp-sessions.ts"
import { handleGitAutomationRoutes } from "./git-automation.ts"
import { handleDocsRoutes } from "./docs.ts"
import { handleEpicsRoutes } from "./epics.ts"
import {
  type HarnessConnectionCheck,
  type HarnessRegistryPort,
  handleHarnessRoutes,
} from "./harnesses.ts"
import { handleLinksRoutes } from "./links.ts"
import { handleNotesRoutes } from "./notes.ts"
import { handleOrchestratorRoutes } from "./orchestrator.ts"
import { handleOverviewRoutes } from "./overview.ts"
import { handleProjectRoutes } from "./projects.ts"
import { handleSessionRoutes } from "./sessions.ts"
import { handleStoriesRoutes } from "./stories.ts"
import { handleWorkflowRoutes } from "./workflow.ts"

const defaultHarnessRegistry = new HarnessRegistry()
export interface ApiRequestOptions {
  security?: ServiceSecurity
  projectRegistry?: ProjectRegistry
  harnessRegistry?: HarnessRegistryPort
  harnessConnectionCheck?: HarnessConnectionCheck
}

export async function handleApiRequest(
  requestUrl: URL,
  req: IncomingMessage,
  res: ServerResponse,
  { security, projectRegistry, harnessRegistry, harnessConnectionCheck }: ApiRequestOptions = {}
): Promise<boolean> {
  if (!requestUrl.pathname.startsWith("/api/")) return false

  if (security) {
    const authorization = security.authorize(req)
    if (!authorization.authorized) {
      res.writeHead(authorization.status, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: authorization.error }))
      return true
    }

    if (requestUrl.pathname === "/api/browser-session" && req.method === "GET") {
      try {
        const session = security.createBrowserSession(req.headers.cookie)
        res.writeHead(200, {
          "Cache-Control": "no-store",
          "Content-Type": "application/json",
          "Set-Cookie": session.cookieHeader,
        })
        res.end(JSON.stringify(session.payload))
      } catch (error) {
        if (!(error instanceof BrowserSessionCapacityError)) throw error
        res.writeHead(503, { "Cache-Control": "no-store", "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Browser session capacity reached" }))
      }
      return true
    }
  }

  if (
    await handleHarnessRoutes(
      requestUrl,
      req,
      res,
      harnessRegistry ?? defaultHarnessRegistry,
      harnessConnectionCheck
    )
  )
    return true
  if (projectRegistry && (await handleProjectRoutes(requestUrl, req, res, projectRegistry)))
    return true
  if (requestUrl.pathname === "/api/acp/sessions" && req.method === "POST") {
    if (
      await withProjectTransition(() =>
        handleAcpSessionRoutes(
          requestUrl,
          req,
          res,
          harnessRegistry ?? defaultHarnessRegistry,
          undefined,
          projectRegistry ? undefined : getProjectRoot()
        )
      )
    ) {
      return true
    }
  } else if (
    await handleAcpSessionRoutes(
      requestUrl,
      req,
      res,
      harnessRegistry ?? defaultHarnessRegistry,
      undefined,
      projectRegistry ? undefined : getProjectRoot()
    )
  ) {
    return true
  }

  if (projectRegistry && !getActiveProjectRoot()) {
    res.writeHead(409, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ error: "Open a project before using the workspace API" }))
    return true
  }
  if (await handleOverviewRoutes(requestUrl, req, res)) return true
  if (await handleSessionRoutes(requestUrl, req, res, harnessRegistry ?? defaultHarnessRegistry)) return true
  if (await handleOrchestratorRoutes(requestUrl, req, res, harnessRegistry ?? defaultHarnessRegistry)) return true
  if (await handleStoriesRoutes(requestUrl, req, res)) return true
  if (await handleEpicsRoutes(requestUrl, req, res)) return true
  if (await handleAnalyticsRoutes(requestUrl, req, res)) return true
  if (await handleWorkflowRoutes(requestUrl, req, res, harnessRegistry ?? defaultHarnessRegistry)) return true
  if (await handleGitAutomationRoutes(requestUrl, req, res)) return true
  if (await handleDocsRoutes(requestUrl, req, res)) return true
  if (await handleLinksRoutes(requestUrl, req, res)) return true
  if (await handleNotesRoutes(requestUrl, req, res)) return true

  res.writeHead(404, { "Content-Type": "application/json" })
  res.end(JSON.stringify({ error: "not found" }))
  return true
}

export interface AttachApiOptions {
  resolveSecurity?: (req: IncomingMessage) => ServiceSecurity | undefined
}

export function attachApi(server: ViteDevServer, options: AttachApiOptions = {}): void {
  server.middlewares.use((req, res, next) => {
    if (!req.url?.startsWith("/api/")) {
      next()
      return
    }

    const security = options.resolveSecurity?.(req)
    if (options.resolveSecurity && !security) {
      res.writeHead(503, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Service security is not ready" }))
      return
    }

    const requestUrl = new URL(req.url, "http://localhost")
    void handleApiRequest(requestUrl, req, res, { security }).catch(() => {
      if (res.headersSent) return
      res.writeHead(500, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Internal server error." }))
    })
  })
}

export { buildDocDetailPayload, buildDocsListPayload } from "./docs.ts"
export { buildOverviewPayload } from "./overview.ts"
export { buildWorkflowStepDetailPayload } from "./workflow.ts"
