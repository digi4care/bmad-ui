import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { afterEach, describe, expect, it, vi } from "vitest"
import type * as RuntimeModule from "../runtime/index.ts"
import { getProjectPaths } from "../paths.ts"
import { setActiveProjectRoot } from "../project-context.ts"
import { runningSessionProcesses } from "../runtime/index.ts"

const state = vi.hoisted(() => ({
  analyticsSession: null as null | {
    sessionId: string
    status: string
    promptPath: string
    logPath: string
  },
  startedSessions: [] as Array<{ id: string; promptPath: string; logPath: string }>,
}))

vi.mock("../analytics/index.ts", () => ({
  analyticsToRuntimeSession: (entry: {
    sessionId: string
    status: string
    promptPath: string
    logPath: string
  }) => ({
    id: entry.sessionId,
    skill: "test-skill",
    model: "test-model",
    storyId: null,
    status: entry.status,
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-02T00:00:00.000Z",
    command: "test",
    promptPath: entry.promptPath,
    logPath: entry.logPath,
    worktreePath: null,
    exitCode: 0,
    error: null,
    userMessages: [],
  }),
  persistSessionAnalytics: vi.fn(async () => {}),
  readAnalyticsStore: vi.fn(async () => ({
    sessions: state.analyticsSession
      ? { [state.analyticsSession.sessionId]: state.analyticsSession }
      : {},
  })),
  sessionToAnalyticsUpdate: (session: { id: string; status: string }) => ({
    sessionId: session.id,
    status: session.status,
  }),
  upsertAnalyticsSession: vi.fn(async () => {}),
}))

vi.mock("../runtime/index.ts", async (importOriginal) => {
  const runtime = await importOriginal<typeof RuntimeModule>()
  return {
    ...runtime,
    buildAgentCommand: vi.fn(() => "test"),
    startRuntimeSession: vi.fn(async (session: { id: string; promptPath: string; logPath: string }) => {
      state.startedSessions.push({
        id: session.id,
        promptPath: session.promptPath,
        logPath: session.logPath,
      })
    }),
  }
})

import { handleSessionRoutes } from "./sessions.ts"

let temporaryRoot: string | null = null
let projectRoot: string | null = null
let originalXdgDataHome: string | undefined

afterEach(async () => {
  setActiveProjectRoot(null)
  runningSessionProcesses.clear()
  state.analyticsSession = null
  state.startedSessions.length = 0
  if (originalXdgDataHome === undefined) {
    delete process.env.XDG_DATA_HOME
  } else {
    process.env.XDG_DATA_HOME = originalXdgDataHome
  }
  originalXdgDataHome = undefined
  if (temporaryRoot) {
    await rm(temporaryRoot, { recursive: true, force: true })
    temporaryRoot = null
    projectRoot = null
  }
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

function postRequest(body: object): IncomingMessage {
  const req = Readable.from([JSON.stringify(body)])
  req.method = "POST"
  return req as IncomingMessage
}

function isWithinDirectory(directory: string, candidate: string): boolean {
  const relativePath = path.relative(directory, candidate)
  return relativePath !== "" &&
    relativePath !== ".." &&
    !relativePath.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relativePath)
}

describe("completed session follow-up restart", () => {
  it("moves legacy prompt and log paths into app data without changing originals", async () => {
    temporaryRoot = await mkdtemp(path.join(tmpdir(), "bmad-ui-followup-restart-"))
    projectRoot = path.join(temporaryRoot, "project")
    const userDataDirectory = path.join(temporaryRoot, "user-data")
    await mkdir(projectRoot, { recursive: true })
    await mkdir(userDataDirectory, { recursive: true })
    originalXdgDataHome = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = userDataDirectory
    setActiveProjectRoot(projectRoot)
    const appDataDirectory = getProjectPaths().projectDataDirectory
    expect(
      isWithinDirectory(userDataDirectory, appDataDirectory),
      `Project app-data directory escaped temporary user data: ${appDataDirectory}`
    ).toBe(true)
    const promptPath = path.join(
      projectRoot,
      "_bmad-ui",
      "agents",
      "prompts",
      "session-legacy.md"
    )
    const logPath = path.join(
      projectRoot,
      "_bmad-ui",
      "agents",
      "logs",
      "session-legacy.log"
    )
    const originalPrompt = Buffer.from("Legacy prompt context\n", "utf8")
    const originalLog = Buffer.from("Legacy session log\n", "utf8")
    await mkdir(path.dirname(promptPath), { recursive: true })
    await mkdir(path.dirname(logPath), { recursive: true })
    await writeFile(promptPath, originalPrompt)
    await writeFile(logPath, originalLog)

    state.analyticsSession = {
      sessionId: "session-legacy",
      status: "completed",
      promptPath,
      logPath,
    }
    expect(runningSessionProcesses.has("session-legacy")).toBe(false)

    const result = response()
    await handleSessionRoutes(
      new URL("http://localhost/api/session/session-legacy/input"),
      postRequest({ message: "Continue from the previous session" }),
      result.res
    )

    expect(result.statusCode).toBe(202)
    expect(state.startedSessions).toHaveLength(1)
    const restartedSession = state.startedSessions[0]
    expect(await readFile(promptPath)).toEqual(originalPrompt)
    expect(await readFile(logPath)).toEqual(originalLog)
    expect(
      isWithinDirectory(appDataDirectory, restartedSession.promptPath),
      `Restart prompt path remained outside app data: ${restartedSession.promptPath}`
    ).toBe(true)
    expect(
      isWithinDirectory(appDataDirectory, restartedSession.logPath),
      `Restart log path remained outside app data: ${restartedSession.logPath}`
    ).toBe(true)
  })
})
