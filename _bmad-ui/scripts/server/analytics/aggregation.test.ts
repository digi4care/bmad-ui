import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts"
import { readAgentSessionsFile } from "./aggregation.ts"
import { getAnalyticsStorePath } from "./store.ts"

const originalRoot = getActiveProjectRoot()
const originalXdgDataHome = process.env.XDG_DATA_HOME
let tempDirectory: string | null = null

afterEach(async () => {
  setActiveProjectRoot(originalRoot)
  if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = originalXdgDataHome
  if (tempDirectory) await rm(tempDirectory, { recursive: true, force: true })
  tempDirectory = null
})

describe("agent-session analytics aggregation", () => {
  it("preserves object-form source keys when legacy records omit session IDs", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-agent-records-"))
    const projectRoot = path.join(tempDirectory, "project")
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data")
    setActiveProjectRoot(projectRoot)

    const legacyPath = path.join(projectRoot, "_bmad-ui", "agents", "agent-sessions.json")
    await mkdir(path.dirname(legacyPath), { recursive: true })
    await writeFile(
      legacyPath,
      JSON.stringify({
        sessions: {
          firstRecord: { agent: "one", tokens: { input: 1, output: 2, total: 3 } },
          secondRecord: { agent: "two", tokens: { input: 4, output: 5, total: 9 } },
        },
      })
    )

    const sessions = await readAgentSessionsFile()

    expect(sessions.map((session) => session.session_id).sort()).toEqual([
      "firstRecord",
      "secondRecord",
    ])
    expect(sessions).toHaveLength(2)
  })
  it("keeps ID-less array sessions from both stores distinct", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-array-records-"))
    const projectRoot = path.join(tempDirectory, "project")
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data")
    setActiveProjectRoot(projectRoot)

    const legacyPath = path.join(projectRoot, "_bmad-ui", "agents", "agent-sessions.json")
    const currentPath = getAnalyticsStorePath()
    const legacySession = { agent: "legacy", tokens: { input: 1, output: 2, total: 3 } }
    const currentSession = { agent: "current", tokens: { input: 4, output: 5, total: 9 } }
    await mkdir(path.dirname(legacyPath), { recursive: true })
    await mkdir(path.dirname(currentPath), { recursive: true })
    await writeFile(legacyPath, JSON.stringify({ sessions: [legacySession] }))
    await writeFile(currentPath, JSON.stringify({ sessions: [currentSession] }))

    const sessions = await readAgentSessionsFile()

    expect(sessions.map((session) => session.agent).sort()).toEqual(["current", "legacy"])
    expect(new Set(sessions.map((session) => session.session_id)).size).toBe(2)
  })
  it("keeps ID-less array sessions distinct from object-form source keys", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-mixed-records-"))
    const projectRoot = path.join(tempDirectory, "project")
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data")
    setActiveProjectRoot(projectRoot)

    const legacyPath = path.join(projectRoot, "_bmad-ui", "agents", "agent-sessions.json")
    const currentPath = getAnalyticsStorePath()
    const legacySession = { agent: "legacy", tokens: { input: 1, output: 2, total: 3 } }
    const currentSession = { agent: "current", tokens: { input: 4, output: 5, total: 9 } }
    await mkdir(path.dirname(legacyPath), { recursive: true })
    await mkdir(path.dirname(currentPath), { recursive: true })
    await writeFile(legacyPath, JSON.stringify({ sessions: { "array-1-0": legacySession } }))
    await writeFile(currentPath, JSON.stringify({ sessions: [currentSession] }))

    const sessions = await readAgentSessionsFile()

    expect(sessions.map((session) => session.agent).sort()).toEqual(["current", "legacy"])
    expect(new Set(sessions.map((session) => session.session_id)).size).toBe(2)
    expect(sessions.find((session) => session.agent === "legacy")?.session_id).toBe("array-1-0")
  })
})
