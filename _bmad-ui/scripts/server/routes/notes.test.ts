import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { getNotesFile } from "../links-notes/notes.ts";
import {
  getActiveProjectRoot,
  getProjectDataDirectory,
  setActiveProjectRoot,
} from "../project-context.ts";
import { handleNotesRoutes } from "./notes.ts";

const originalRoot = getActiveProjectRoot();
const originalXdgDataHome = process.env.XDG_DATA_HOME;
let tempDirectory: string | null = null;

afterEach(async () => {
  setActiveProjectRoot(originalRoot);
  if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdgDataHome;
  if (tempDirectory) await rm(tempDirectory, { recursive: true, force: true });
  tempDirectory = null;
});

describe("notes API persistence", () => {
  it("creates its parent directory when adding a note to a fresh project", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-notes-"));
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    setActiveProjectRoot(path.join(tempDirectory, "fresh-project"));
    expect(getNotesFile()).toBe(path.join(getProjectDataDirectory(), "notes.json"));

    let statusCode = 0;
    let responseBody = "";
    const response = {
      writeHead(code: number) {
        statusCode = code;
        return this;
      },
      end(body?: string) {
        responseBody = body ?? "";
        return this;
      },
    } as unknown as ServerResponse;
    const request = Object.assign(
      Readable.from([Buffer.from(JSON.stringify({ text: "fresh", color: "teal" }))]),
      { method: "POST" },
    ) as unknown as IncomingMessage;

    await handleNotesRoutes(new URL("/api/notes", "http://localhost"), request, response);

    expect(statusCode, responseBody).toBe(201);
    expect(existsSync(getNotesFile())).toBe(true);
    expect(JSON.parse(responseBody).notes[0].text).toBe("fresh");
  });
  it("reads and updates an existing project-local notes artifact", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-notes-"));
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    const projectRoot = path.join(tempDirectory, "project");
    setActiveProjectRoot(projectRoot);

    const legacyPath = path.join(projectRoot, "_bmad-ui", "artifacts", "notes.json");
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(
      legacyPath,
      JSON.stringify({
        notes: [
          {
            id: "legacy-note",
            text: "existing",
            color: "blue",
            createdAt: "2024-01-01T00:00:00.000Z",
          },
        ],
      }),
    );
    expect(getNotesFile()).toBe(legacyPath);

    let statusCode = 0;
    let responseBody = "";
    const response = {
      writeHead(code: number) {
        statusCode = code;
        return this;
      },
      end(body?: string) {
        responseBody = body ?? "";
        return this;
      },
    } as unknown as ServerResponse;
    const request = Object.assign(
      Readable.from([Buffer.from(JSON.stringify({ text: "added", color: "teal" }))]),
      { method: "POST" },
    ) as unknown as IncomingMessage;

    await handleNotesRoutes(new URL("/api/notes", "http://localhost"), request, response);

    expect(statusCode, responseBody).toBe(201);
    expect(JSON.parse(responseBody).notes.map((note: { text: string }) => note.text)).toEqual([
      "existing",
      "added",
    ]);
    expect(getNotesFile()).toBe(legacyPath);
    const savedNotes = JSON.parse(await readFile(legacyPath, "utf8"));
    expect(savedNotes.notes.map((note: { text: string }) => note.text)).toEqual([
      "existing",
      "added",
    ]);
    expect(existsSync(path.join(getProjectDataDirectory(), "notes.json"))).toBe(false);
  });
});
