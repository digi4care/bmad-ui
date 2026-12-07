import { existsSync } from "node:fs"
import path from "node:path"
import { getProjectPaths } from "../paths.ts"
import { getActiveProjectRoot } from "../project-context.ts"

export function getNotesFile(): string {
  const paths = getProjectPaths()
  const projectArtifactsFile = path.join(
    paths.projectRoot,
    "_bmad-ui",
    "artifacts",
    "notes.json"
  )
  if (!getActiveProjectRoot()) {
    return projectArtifactsFile
  }
  return existsSync(projectArtifactsFile)
    ? projectArtifactsFile
    : path.join(paths.projectDataDirectory, "notes.json")
}

export const notesFile = getNotesFile()

export type NoteItem = {
  id: string
  text: string
  color: string
  createdAt: string
}
