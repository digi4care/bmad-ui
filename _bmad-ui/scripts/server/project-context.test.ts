import path from "node:path"
import { describe, expect, it } from "vitest"
import { getStoryDependenciesFile } from "./epics/dependencies.ts"
import { getEpicsFile } from "./epics/parser.ts"
import { getLinksFile } from "./links-notes/links.ts"
import { getNotesFile } from "./links-notes/notes.ts"
import { getRuntimeLogsDir, getRuntimeStatePath } from "./runtime/state.ts"
import { getProjectPaths } from "./paths.ts"
import { resolveProjectDataDirectory } from "./platform-paths.ts"
import { getActiveProjectRoot, setActiveProjectRoot } from "./project-context.ts"

describe("active project paths", () => {
  it("switches BMAD paths and isolates app data for each selected project", () => {
    const originalRoot = getActiveProjectRoot()
    try {
      const alphaRoot = path.resolve(path.sep, "projects", "alpha")
      const betaRoot = path.resolve(path.sep, "projects", "beta")

      setActiveProjectRoot(alphaRoot)
      let current = getProjectPaths()
      expect(current.projectRoot).toBe(alphaRoot)
      expect(current.artifactsRoot).toBe(path.join(alphaRoot, "_bmad-output"))
      expect(current.sprintStatusFile).toBe(
        path.join(alphaRoot, "_bmad-output", "implementation-artifacts", "sprint-status.yaml")
      )
      expect(current.agentsDir).toBe(path.join(resolveProjectDataDirectory(alphaRoot), "agents"))
      expect(current.projectDataDirectory).toBe(resolveProjectDataDirectory(alphaRoot))
      expect(getRuntimeStatePath()).toBe(
        path.join(current.projectDataDirectory, "agents", "runtime-state.json")
      )
      expect(getRuntimeLogsDir()).toBe(path.join(current.projectDataDirectory, "agents", "logs"))
      expect(current.projectDataDirectory).not.toContain(alphaRoot)
      expect(getEpicsFile()).toBe(
        path.join(alphaRoot, "_bmad-output", "planning-artifacts", "epics.md")
      )
      expect(getStoryDependenciesFile()).toBe(
        path.join(current.projectDataDirectory, "story-dependencies.yaml")
      )
      expect(getLinksFile()).toBe(path.join(current.projectDataDirectory, "links.yaml"))
      expect(getNotesFile()).toBe(path.join(current.projectDataDirectory, "notes.json"))

      setActiveProjectRoot(betaRoot)
      current = getProjectPaths()
      expect(current.projectRoot).toBe(betaRoot)
      expect(current.artifactsRoot).toBe(path.join(betaRoot, "_bmad-output"))
      expect(current.agentsDir).toBe(path.join(resolveProjectDataDirectory(betaRoot), "agents"))
      expect(current.projectDataDirectory).toBe(resolveProjectDataDirectory(betaRoot))
      expect(getEpicsFile()).toBe(
        path.join(betaRoot, "_bmad-output", "planning-artifacts", "epics.md")
      )
      expect(getStoryDependenciesFile()).toBe(
        path.join(current.projectDataDirectory, "story-dependencies.yaml")
      )
      expect(getLinksFile()).toBe(path.join(current.projectDataDirectory, "links.yaml"))
      expect(getNotesFile()).toBe(path.join(current.projectDataDirectory, "notes.json"))
      expect(current.agentsDir).not.toContain(betaRoot)
    } finally {
      setActiveProjectRoot(originalRoot)
    }
  })

  it("supports a greenfield directory without creating project-local app data", () => {
    const originalRoot = getActiveProjectRoot()
    try {
      const greenfieldRoot = path.resolve(path.sep, "new-project")
      setActiveProjectRoot(greenfieldRoot)
      const current = getProjectPaths()
      expect(current.projectRoot).toBe(greenfieldRoot)
      expect(current.artifactsRoot).toBe(path.join(greenfieldRoot, "_bmad-output"))
      expect(current.agentsDir).toBe(
        path.join(resolveProjectDataDirectory(greenfieldRoot), "agents")
      )
      expect(current.agentsDir.startsWith(greenfieldRoot + path.sep)).toBe(false)
      expect(current.projectDataDirectory).toBe(resolveProjectDataDirectory(greenfieldRoot))
      expect(getLinksFile().startsWith(greenfieldRoot + path.sep)).toBe(false)
      expect(getNotesFile().startsWith(greenfieldRoot + path.sep)).toBe(false)
      expect(getStoryDependenciesFile().startsWith(greenfieldRoot + path.sep)).toBe(false)
    } finally {
      setActiveProjectRoot(originalRoot)
    }
  })
})
