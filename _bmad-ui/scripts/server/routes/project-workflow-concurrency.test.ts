import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import type { IncomingMessage, ServerResponse } from "node:http"
import type * as RuntimeModule from "../runtime/index.ts"
import { afterEach, describe, expect, it, vi } from "vitest"
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts"
import { createProjectRegistry } from "../project-registry.ts"
import { runningSessionProcesses } from "../runtime/index.ts"
import { handleProjectRoutes } from "./projects.ts"
import { handleWorkflowRoutes } from "./workflow.ts"

const gates = vi.hoisted(() => ({
  plannedSessionStarted: null as (() => void) | null,
  releasePlannedSession: null as (() => void) | null,
  workflowGate: null as Promise<void> | null,
  projectAtRuntimeStart: null as string | null,
}))

vi.mock("../analytics/index.ts", () => ({
  DEFAULT_WORKFLOW_MODEL: "test-model",
  SKILL_MODEL_OVERRIDES: {},
  getEpicIdFromStoryId: () => null,
  persistSessionAnalytics: vi.fn(async () => {}),
  readAnalyticsStore: vi.fn(async () => ({ sessions: {} })),
  sessionToAnalyticsUpdate: (session: unknown) => session,
  upsertAnalyticsSession: vi.fn(async () => {
    if (!gates.plannedSessionStarted || !gates.releasePlannedSession) return
    const started = gates.plannedSessionStarted
    const gate = gates.workflowGate
    gates.plannedSessionStarted = null
    gates.releasePlannedSession = null
    gates.workflowGate = null
    started()
    if (gate) await gate
  }),
  zeroUsage: () => ({}),
}))

vi.mock("../runtime/index.ts", async (importOriginal) => {
  const runtime = await importOriginal<typeof RuntimeModule>()
  return {
    ...runtime,
    startRuntimeSession: vi.fn(async (session: { id: string }) => {
      gates.projectAtRuntimeStart = getActiveProjectRoot()
      runningSessionProcesses.set(session.id, {} as never)
    }),
  }
})

const temporaryRoots: string[] = []

afterEach(async () => {
  setActiveProjectRoot(null)
  runningSessionProcesses.clear()
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  gates.plannedSessionStarted = null
  gates.releasePlannedSession = null
  gates.workflowGate = null
  gates.projectAtRuntimeStart = null
})

function request(body: unknown): IncomingMessage {
  const req = Readable.from([JSON.stringify(body)]) as IncomingMessage
  req.method = "POST"
  return req
}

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
  return { res, get statusCode() { return statusCode }, json: () => JSON.parse(body) as unknown }
}

describe("project/workflow transition coordination", () => {
  it("keeps a workflow in its selected project until its process is registered", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-project-workflow-"))
    temporaryRoots.push(root)
    const alpha = path.join(root, "alpha")
    const beta = path.join(root, "beta")
    await Promise.all([mkdir(alpha), mkdir(beta)])
    const registry = createProjectRegistry({ dataDir: path.join(root, "user-data") })
    await registry.open(alpha)
    setActiveProjectRoot(alpha)

    const workflowStarted = Promise.withResolvers<void>()
    const releaseWorkflow = Promise.withResolvers<void>()
    gates.plannedSessionStarted = workflowStarted.resolve
    gates.releasePlannedSession = releaseWorkflow.resolve
    gates.workflowGate = releaseWorkflow.promise
    const workflowResponse = response()
    const workflow = handleWorkflowRoutes(
      new URL("http://localhost/api/workflow/run-skill"),
      request({ skill: "bmad-test-skill" }),
      workflowResponse.res
    )
    await workflowStarted.promise

    const switchResponse = response()
    const switchProject = handleProjectRoutes(
      new URL("http://localhost/api/projects/open"),
      request({ path: beta }),
      switchResponse.res,
      registry
    )
    // Let the real request-body and filesystem operations reach the transition lock.
    let switchCompleted = false
    void switchProject.then(() => {
      switchCompleted = true
    })
    const setupWindow = Promise.withResolvers<void>()
    setTimeout(setupWindow.resolve, 25)
    await setupWindow.promise
    expect(switchCompleted).toBe(false)
    releaseWorkflow.resolve()
    await Promise.all([workflow, switchProject])

    expect(workflowResponse.statusCode).toBe(202)
    expect(switchResponse.statusCode).toBe(409)
    expect(gates.projectAtRuntimeStart).toBe(alpha)
    expect(getActiveProjectRoot()).toBe(alpha)
  })
})
