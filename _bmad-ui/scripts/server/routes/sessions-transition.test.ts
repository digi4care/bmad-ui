import type { IncomingMessage, ServerResponse } from "node:http"
import { Readable } from "node:stream"
import type * as RuntimeModule from "../runtime/index.ts"
import { afterEach, describe, expect, it, vi } from "vitest"
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts"
import { withProjectTransition } from "../project-registry.ts"
import { runningSessionProcesses } from "../runtime/index.ts"
import { handleSessionRoutes } from "./sessions.ts"

const gates = vi.hoisted(() => ({
  analyticsReadRoots: [] as string[],
  runtimeStartRoots: [] as string[],
  analyticsPersistRoots: [] as string[],
  analyticsUpdateRoots: [] as string[],
}))

vi.mock("../analytics/index.ts", () => ({
  analyticsToRuntimeSession: (session: { sessionId: string; status: string }) => ({
    id: session.sessionId,
    skill: "test-skill",
    model: "test-model",
    storyId: null,
    status: session.status,
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: null,
    command: "test",
    promptPath: "",
    logPath: "",
    worktreePath: null,
    exitCode: null,
    error: null,
    userMessages: [],
  }),
  persistSessionAnalytics: vi.fn(async () => {
    gates.analyticsPersistRoots.push(getActiveProjectRoot() ?? "")
  }),
  readAnalyticsStore: vi.fn(async () => {
    const root = getActiveProjectRoot() ?? ""
    gates.analyticsReadRoots.push(root)
    return {
      sessions: {
        "session-1": {
          sessionId: "session-1",
          status: "planned",
        },
      },
    }
  }),
  sessionToAnalyticsUpdate: (session: { id: string }) => ({ sessionId: session.id }),
  upsertAnalyticsSession: vi.fn(async () => {
    gates.analyticsUpdateRoots.push(getActiveProjectRoot() ?? "")
  }),
}))

vi.mock("../runtime/index.ts", async (importOriginal) => {
  const runtime = await importOriginal<typeof RuntimeModule>()
  return {
    ...runtime,
    ensureRunningProcessStateIsFresh: vi.fn(),
    startRuntimeSession: vi.fn(async (session: { id: string }) => {
      gates.runtimeStartRoots.push(getActiveProjectRoot() ?? "")
      runningSessionProcesses.set(session.id, {} as never)
    }),
  }
})

afterEach(() => {
  setActiveProjectRoot(null)
  runningSessionProcesses.clear()
  gates.analyticsReadRoots.length = 0
  gates.runtimeStartRoots.length = 0
  gates.analyticsPersistRoots.length = 0
  gates.analyticsUpdateRoots.length = 0
})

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

function postRequest(): IncomingMessage {
  const req = Readable.from(["{}"])
  req.method = "POST"
  return req as IncomingMessage
}

describe("session project transition coordination", () => {
  it("queues a planned start behind a project transition and reads the selected project", async () => {
    const projectA = "/projects/alpha"
    const projectB = "/projects/beta"
    setActiveProjectRoot(projectA)

    const transitionStarted = Promise.withResolvers<void>()
    const releaseTransition = Promise.withResolvers<void>()
    const transition = withProjectTransition(async () => {
      transitionStarted.resolve()
      await releaseTransition.promise
      setActiveProjectRoot(projectB)
    })
    await transitionStarted.promise

    const startResponse = response()
    const start = handleSessionRoutes(
      new URL("http://localhost/api/session/session-1/start"),
      postRequest(),
      startResponse.res
    )

    expect(gates.analyticsReadRoots).toEqual([])
    expect(gates.runtimeStartRoots).toEqual([])

    releaseTransition.resolve()
    await Promise.all([transition, start])

    expect(startResponse.statusCode).toBe(202)
    expect(gates.analyticsReadRoots).toEqual([projectB])
    expect(gates.runtimeStartRoots).toEqual([projectB])
  })
  it("serializes abort reads, cancellation, and persistence across a project transition", async () => {
    const projectA = "/projects/alpha"
    const projectB = "/projects/beta"
    setActiveProjectRoot(projectA)

    const transitionStarted = Promise.withResolvers<void>()
    const releaseTransition = Promise.withResolvers<void>()
    const transition = withProjectTransition(async () => {
      transitionStarted.resolve()
      await releaseTransition.promise
      setActiveProjectRoot(projectB)
    })
    await transitionStarted.promise

    const abortResponse = response()
    const abort = handleSessionRoutes(
      new URL("http://localhost/api/session/session-1/abort"),
      postRequest(),
      abortResponse.res
    )

    expect(gates.analyticsReadRoots).toEqual([])
    releaseTransition.resolve()
    const [abortHandled] = await Promise.all([abort, transition])
    expect(abortHandled).toBe(true)

    expect(abortResponse.statusCode).toBe(200)
    expect(gates.analyticsReadRoots).toEqual([projectB])
    expect(gates.analyticsUpdateRoots).toEqual([projectB])
    expect(gates.analyticsPersistRoots).toEqual([projectB])
  })
})
