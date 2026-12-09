import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { analyticsToRuntimeSession } from "../analytics/store.ts"
import type { SessionAnalyticsData } from "../analytics/costing.ts"
import {
  getActiveProjectRoot,
  setActiveProjectRoot,
} from "../project-context.ts"
import { resolveProjectIdentity } from "../platform-paths.ts"
import { buildSessionDetailPayload } from "./session-detail.ts"

// No trailing 13-digit timestamp: this cannot match a home Copilot event log.
const TEST_SESSION_ID = "session-detail-path-attribution-no-timestamp"
const originalActiveProjectRoot = getActiveProjectRoot()
const originalXdgDataHome = process.env.XDG_DATA_HOME
let temporaryDirectory: string | null = null

afterEach(async () => {
  setActiveProjectRoot(originalActiveProjectRoot)
  if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = originalXdgDataHome
  if (temporaryDirectory) {
    await rm(temporaryDirectory, { recursive: true, force: true })
  }
  temporaryDirectory = null
})

async function createPathRoots() {
  temporaryDirectory = await mkdtemp(
    path.join(os.tmpdir(), "bmad-session-detail-paths-"),
  )
  const selectedProjectDirectory = path.join(temporaryDirectory, "selected-project")
  const unrelatedDirectory = path.join(temporaryDirectory, "unrelated")
  await Promise.all([
    mkdir(selectedProjectDirectory),
    mkdir(unrelatedDirectory),
  ])

  process.env.XDG_DATA_HOME = path.join(temporaryDirectory, "app-user-data")
  const projectRoot = await resolveProjectIdentity(selectedProjectDirectory)
  setActiveProjectRoot(projectRoot)
  return { projectRoot, unrelatedDirectory }
}

function createAnalyticsEntry(
  logPath: string,
  promptPath: string,
): SessionAnalyticsData {
  return {
    sessionId: TEST_SESSION_ID,
    storyId: null,
    epicId: null,
    skill: "test-skill",
    model: "test-model",
    status: "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: null,
    usage: {
      requests: 0,
      tokensIn: 0,
      tokensOut: 0,
      tokensCached: 0,
      totalTokens: 0,
    },
    logPath,
    promptPath,
  }
}

async function buildDetail(logPath: string, promptPath: string) {
  const entry = createAnalyticsEntry(logPath, promptPath)
  return buildSessionDetailPayload(TEST_SESSION_ID, {
    readAnalyticsStore: async () => ({
      sessions: { [TEST_SESSION_ID]: entry },
    }),
    markZombiesFailed: async () => false,
    upsertSession: async () => {},
    analyticsToRuntimeSession,
  })
}

describe("buildSessionDetailPayload legacy path attribution", () => {
  it("reads absolute log and prompt paths under the selected canonical project root", async () => {
    const { projectRoot } = await createPathRoots()
    expect(getActiveProjectRoot()).toBe(projectRoot)

    const logPath = path.join(
      projectRoot,
      "_bmad-ui",
      "agents",
      "logs",
      `${TEST_SESSION_ID}.log`,
    )
    const promptPath = path.join(
      projectRoot,
      "_bmad-ui",
      "agents",
      "prompts",
      `${TEST_SESSION_ID}.md`,
    )
    await Promise.all([
      mkdir(path.dirname(logPath), { recursive: true }),
      mkdir(path.dirname(promptPath), { recursive: true }),
    ])
    await Promise.all([
      writeFile(logPath, "selected project log content"),
      writeFile(promptPath, "selected project prompt content"),
    ])

    const payload = await buildDetail(logPath, promptPath)

    expect(payload).toMatchObject({
      logContent: "selected project log content",
      promptContent: "selected project prompt content",
      logExists: true,
      promptExists: true,
    })
  })

  it("does not read or report absolute log and prompt paths outside both roots", async () => {
    const { unrelatedDirectory } = await createPathRoots()
    const logPath = path.join(unrelatedDirectory, "external-session.log")
    const promptPath = path.join(unrelatedDirectory, "external-session.md")
    await Promise.all([
      writeFile(logPath, "unrelated external log content"),
      writeFile(promptPath, "unrelated external prompt content"),
    ])

    const payload = await buildDetail(logPath, promptPath)

    expect(payload).toMatchObject({
      logContent: null,
      promptContent: null,
      logExists: false,
      promptExists: false,
    })
  })
})
