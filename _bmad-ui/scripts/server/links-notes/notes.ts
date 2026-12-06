import path from "node:path"
import { getProjectPaths } from "../paths.ts"
import { getActiveProjectRoot } from "../project-context.ts"

export function getNotesFile(): string {
  const paths = getProjectPaths()
  const directory = getActiveProjectRoot()
    ? paths.projectDataDirectory
    : path.join(paths.projectRoot, "_bmad-ui", "artifacts")
  return path.join(directory, "notes.json")
}

export const notesFile = getNotesFile()

export type NoteItem = {
  id: string
  text: string
  color: string
  createdAt: string
}
