import path from "node:path"
import { getProjectDataDirectory, getProjectRoot } from "./project-context.ts"

export type ProjectPaths = {
  projectRoot: string
  artifactsRoot: string
  projectDataDirectory: string
  agentsDir: string
  sprintStatusFile: string
}

export function getProjectPaths(): ProjectPaths {
  const projectRoot = getProjectRoot()
  const artifactsRoot = path.join(projectRoot, "_bmad-output")
  const projectDataDirectory = getProjectDataDirectory()
  return {
    projectRoot,
    artifactsRoot,
    projectDataDirectory,
    agentsDir: path.join(projectDataDirectory, "agents"),
    sprintStatusFile: path.join(artifactsRoot, "implementation-artifacts", "sprint-status.yaml"),
  }
}

// Keep package-root exports for consumers that need static build-time paths.
const packagePaths = getProjectPaths()
export const projectRoot = packagePaths.projectRoot
export const artifactsRoot = packagePaths.artifactsRoot
export const agentsDir = packagePaths.agentsDir
export const sprintStatusFile = packagePaths.sprintStatusFile
