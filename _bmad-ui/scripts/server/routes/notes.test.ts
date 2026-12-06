import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import os from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { afterEach, describe, expect, it } from "vitest"
import { getNotesFile } from "../links-notes/notes.ts"
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts"
import { handleNotesRoutes } from "./notes.ts"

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

describe("notes API persistence", () => {
  it("creates its parent directory when adding a note to a fresh project", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-notes-"))
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data")
    setActiveProjectRoot(path.join(tempDirectory, "fresh-project"))

    let statusCode = 0
    let responseBody = ""
    const response = {
      writeHead(code: number) {
        statusCode = code
        return this
      },
      end(body?: string) {
        responseBody = body ?? ""
        return this
      },
    } as unknown as ServerResponse
    const request = Object.assign(
      Readable.from([Buffer.from(JSON.stringify({ text: "fresh", color: "teal" }))]),
      { method: "POST" }
    ) as unknown as IncomingMessage

    await handleNotesRoutes(new URL("/api/notes", "http://localhost"), request, response)

    expect(statusCode, responseBody).toBe(201)
    expect(existsSync(getNotesFile())).toBe(true)
    expect(JSON.parse(responseBody).notes[0].text).toBe("fresh")
  })
})
