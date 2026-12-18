import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts";
import { getProjectPaths } from "../paths.ts";

const state = vi.hoisted(() => ({
  session: null as null | {
    sessionId: string;
    logPath: string;
    userMessages: Array<{ sentAt: string }>;
  },
  eventPath: "",
}));

vi.mock("../analytics/index.ts", () => ({
  buildAnalyticsPayload: vi.fn(),
  generateQualityConfigYaml: vi.fn(),
  readAnalyticsStore: vi.fn(async () => ({
    sessions: state.session ? { [state.session.sessionId]: state.session } : {},
  })),
}));

vi.mock("../logs/index.ts", () => ({
  buildLogFromEvents: vi.fn(() => "reconstructed Copilot log"),
  findAllCliEventsJsonl: vi.fn(async () => [state.eventPath]),
}));

import { handleAnalyticsRoutes } from "./analytics.ts";

const originalProjectRoot = getActiveProjectRoot();
const originalXdgDataHome = process.env.XDG_DATA_HOME;
let temporaryRoot: string | null = null;

afterEach(async () => {
  setActiveProjectRoot(originalProjectRoot);
  state.session = null;
  state.eventPath = "";
  if (originalXdgDataHome === undefined) {
    delete process.env.XDG_DATA_HOME;
  } else {
    process.env.XDG_DATA_HOME = originalXdgDataHome;
  }
  if (temporaryRoot) {
    await rm(temporaryRoot, { recursive: true, force: true });
    temporaryRoot = null;
  }
});

function response() {
  let statusCode = 0;
  let body = "";
  const res = {
    writeHead(status: number) {
      statusCode = status;
      return res;
    },
    end(value = "") {
      body = value;
    },
  } as unknown as ServerResponse;
  return {
    res,
    get statusCode() {
      return statusCode;
    },
    json: () => JSON.parse(body) as unknown,
  };
}

describe("POST /api/sessions/regenerate-logs", () => {
  it("skips legacy project logs without changing or copying them", async () => {
    temporaryRoot = await mkdtemp(path.join(tmpdir(), "bmad-ui-regenerate-logs-"));
    process.env.XDG_DATA_HOME = path.join(temporaryRoot, "xdg-data");
    const projectRoot = path.join(temporaryRoot, "project");
    await mkdir(projectRoot, { recursive: true });
    setActiveProjectRoot(projectRoot);

    const logPath = path.join(projectRoot, "_bmad-ui", "agents", "logs", "legacy-session.log");
    const originalLog = Buffer.from([0x6c, 0x65, 0x67, 0x61, 0x63, 0x79, 0x00, 0xff]);
    const eventPath = path.join(temporaryRoot, "copilot-events.jsonl");
    const originalEventBytes = Buffer.from([0x43, 0x6f, 0x70, 0x69, 0x6c, 0x6f, 0x74, 0x00, 0xff]);
    await mkdir(path.dirname(logPath), { recursive: true });
    await writeFile(logPath, originalLog);
    await writeFile(eventPath, originalEventBytes);
    state.session = { sessionId: "legacy-session-123", logPath, userMessages: [] };
    state.eventPath = eventPath;

    const result = response();
    const request = Object.assign(Readable.from([]), { method: "POST" }) as IncomingMessage;
    const handled = await handleAnalyticsRoutes(
      new URL("/api/sessions/regenerate-logs", "http://localhost"),
      request,
      result.res,
    );

    expect(handled).toBe(true);
    expect(result.statusCode).toBe(200);
    expect.soft(result.json()).toEqual({ regenerated: 0, skipped: 1, total: 1 });
    expect.soft(await readFile(logPath)).toEqual(originalLog);
    expect.soft(await readFile(eventPath)).toEqual(originalEventBytes);
    const appDataLogs = path.join(getProjectPaths().agentsDir, "logs");
    expect.soft(existsSync(appDataLogs) ? await readdir(appDataLogs) : []).toEqual([]);
  });
});
