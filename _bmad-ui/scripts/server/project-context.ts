import path from "node:path"
import { resolveProjectDataDirectory } from "./platform-paths.ts"

let activeProjectRoot: string | null = null

export function setActiveProjectRoot(root: string | null): void {
  activeProjectRoot = root
}

export function getActiveProjectRoot(): string | null {
  return activeProjectRoot
}

export function getProjectRoot(): string {
  return activeProjectRoot ?? path.resolve(import.meta.dirname, "..", "..", "..")
}

export function getProjectDataDirectory(): string {
  if (!activeProjectRoot) {
    return path.join(getProjectRoot(), "_bmad-ui")
  }
  return resolveProjectDataDirectory(activeProjectRoot)
}
