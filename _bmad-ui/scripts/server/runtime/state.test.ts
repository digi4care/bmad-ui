import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { parseRuntimeStateRobust } from "../analytics/store.ts"
import {
  getActiveProjectRoot,
  getProjectDataDirectory,
  setActiveProjectRoot,
} from "../project-context.ts"
import { getRuntimeStatePath, loadOrCreateRuntimeState, persistRuntimeState } from "./state.ts"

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

describe("runtime state migration", () => {
  it("loads old project state without replacing its source and writes updates under agents", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-runtime-state-"))
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data")
    setActiveProjectRoot(path.join(tempDirectory, "project"))

    const legacyPath = path.join(getProjectDataDirectory(), "runtime-state.json")
    await mkdir(path.dirname(legacyPath), { recursive: true })
    const legacyRaw = JSON.stringify({
      status: "completed",
      startedAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-02T00:00:00.000Z",
      currentStage: "finish",
      dryRun: false,
      execute: true,
      nonInteractive: true,
      targetStory: null,
      parallelCandidate: null,
      sessions: [],
      notes: ["preserved legacy state"],
    })
    await writeFile(legacyPath, legacyRaw)
    expect((await parseRuntimeStateRobust())?.status).toBe("completed")

    const loaded = await loadOrCreateRuntimeState()

    expect(loaded.status).toBe("completed")
    expect(loaded.notes).toEqual(["preserved legacy state"])
    expect(existsSync(getRuntimeStatePath())).toBe(false)

    await persistRuntimeState(loaded)

    expect(existsSync(getRuntimeStatePath())).toBe(true)
    expect(await readFile(legacyPath, "utf8")).toBe(legacyRaw)
    expect(JSON.parse(await readFile(getRuntimeStatePath(), "utf8")).status).toBe("completed")
  })
})
