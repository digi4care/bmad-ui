import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { HarnessRuntimeConfig } from "../harness-registry.ts";
import type { HarnessRegistryPort } from "./harnesses.ts";
import { getProjectPaths } from "../paths.ts";
import { setActiveProjectRoot } from "../project-context.ts";
import { runningSessionProcesses } from "../runtime/index.ts";

const state = vi.hoisted(() => ({
  analyticsSession: null as null | {
    sessionId: string;
    status: string;
    promptPath: string;
    logPath: string;
  },
  acpStarts: [] as Array<{ projectRoot: string; prompt: string }>,
  acpStartError: null as unknown,
  analyticsUpdates: [] as Array<{
    sessionId: string;
    status: string;
    promptPath: string;
    logPath: string;
    error: string | null;
  }>,
  runningAcpWorkflowSessions: new Set<string>(),
}));

vi.mock("../analytics/index.ts", () => ({
  analyticsToRuntimeSession: (entry: {
    sessionId: string;
    status: string;
    promptPath: string;
    logPath: string;
  }) => ({
    id: entry.sessionId,
    skill: "test-skill",
    model: "test-model",
    storyId: null,
    status: entry.status,
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-02T00:00:00.000Z",
    command: "test",
    promptPath: entry.promptPath,
    logPath: entry.logPath,
    worktreePath: null,
    exitCode: 0,
    error: null,
    userMessages: [],
  }),
  persistSessionAnalytics: vi.fn(async () => {}),
  readAnalyticsStore: vi.fn(async () => ({
    sessions: state.analyticsSession
      ? { [state.analyticsSession.sessionId]: state.analyticsSession }
      : {},
  })),
  sessionToAnalyticsUpdate: (session: {
    id: string;
    status: string;
    promptPath: string;
    logPath: string;
    error: string | null;
  }) => ({
    sessionId: session.id,
    status: session.status,
    promptPath: session.promptPath,
    logPath: session.logPath,
    error: session.error,
  }),
  upsertAnalyticsSession: vi.fn(
    async (update: {
      sessionId: string;
      status: string;
      promptPath: string;
      logPath: string;
      error: string | null;
    }) => {
      state.analyticsUpdates.push(update);
    },
  ),
}));

vi.mock("../acp-workflow-bridge.ts", () => ({
  runningAcpWorkflowSessions: state.runningAcpWorkflowSessions,
  startAcpWorkflowSession: vi.fn(
    async (_registry: HarnessRegistryPort, projectRoot: string, prompt: string) => {
      state.acpStarts.push({ projectRoot, prompt });
      if (state.acpStartError !== null) throw state.acpStartError;
      return "acp-session-follow-up";
    },
  ),
}));

import { handleSessionRoutes } from "./sessions.ts";

let temporaryRoot: string | null = null;
let projectRoot: string | null = null;
let originalXdgDataHome: string | undefined;

afterEach(async () => {
  setActiveProjectRoot(null);
  runningSessionProcesses.clear();
  state.acpStartError = null;
  state.analyticsUpdates.length = 0;
  state.analyticsSession = null;
  state.acpStarts.length = 0;
  state.runningAcpWorkflowSessions.clear();
  if (originalXdgDataHome === undefined) {
    delete process.env.XDG_DATA_HOME;
  } else {
    process.env.XDG_DATA_HOME = originalXdgDataHome;
  }
  originalXdgDataHome = undefined;
  if (temporaryRoot) {
    await rm(temporaryRoot, { recursive: true, force: true });
    temporaryRoot = null;
    projectRoot = null;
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

function postRequest(body: object): IncomingMessage {
  const req = Readable.from([JSON.stringify(body)]);
  req.method = "POST";
  return req as IncomingMessage;
}

function isWithinDirectory(directory: string, candidate: string): boolean {
  const relativePath = path.relative(directory, candidate);
  return (
    relativePath !== "" &&
    relativePath !== ".." &&
    !relativePath.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relativePath)
  );
}
function createEnabledHarnessRegistry(): HarnessRegistryPort {
  const harness: HarnessRuntimeConfig = {
    id: "test-acp-harness",
    label: "Test ACP",
    command: process.execPath,
    args: [],
    cwd: null,
    enabled: true,
    env: {},
  };
  return {
    list: async () => [harness],
    create: async (input) => input,
    update: async (_id, input) => input,
    setEnabled: async (_id, enabled) => ({ ...harness, enabled }),
    remove: async () => true,
    getRuntimeConfig: async () => harness,
  };
}

describe("completed session follow-up restart", () => {
  it("moves legacy prompt and log paths into app data without changing originals", async () => {
    temporaryRoot = await mkdtemp(path.join(tmpdir(), "bmad-ui-followup-restart-"));
    projectRoot = path.join(temporaryRoot, "project");
    const userDataDirectory = path.join(temporaryRoot, "user-data");
    await mkdir(projectRoot, { recursive: true });
    await mkdir(userDataDirectory, { recursive: true });
    originalXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = userDataDirectory;
    setActiveProjectRoot(projectRoot);
    const appDataDirectory = getProjectPaths().projectDataDirectory;
    expect(
      isWithinDirectory(userDataDirectory, appDataDirectory),
      `Project app-data directory escaped temporary user data: ${appDataDirectory}`,
    ).toBe(true);
    const promptPath = path.join(projectRoot, "_bmad-ui", "agents", "prompts", "session-legacy.md");
    const logPath = path.join(projectRoot, "_bmad-ui", "agents", "logs", "session-legacy.log");
    const originalPrompt = Buffer.from("Legacy prompt context\n", "utf8");
    const originalLog = Buffer.from("Legacy session log\n", "utf8");
    await mkdir(path.dirname(promptPath), { recursive: true });
    await mkdir(path.dirname(logPath), { recursive: true });
    await writeFile(promptPath, originalPrompt);
    await writeFile(logPath, originalLog);

    state.analyticsSession = {
      sessionId: "session-legacy",
      status: "completed",
      promptPath,
      logPath,
    };
    expect(runningSessionProcesses.has("session-legacy")).toBe(false);

    const result = response();
    await handleSessionRoutes(
      new URL("http://localhost/api/session/session-legacy/input"),
      postRequest({ message: "Continue from the previous session" }),
      result.res,
      createEnabledHarnessRegistry(),
    );

    expect(result.statusCode).toBe(202);
    expect(state.acpStarts).toHaveLength(1);
    expect(state.acpStarts[0].projectRoot).toBe(projectRoot);
    expect(state.analyticsUpdates).toHaveLength(2);
    const restartedSession = state.analyticsUpdates.at(-1);
    expect(await readFile(promptPath)).toEqual(originalPrompt);
    expect(await readFile(logPath)).toEqual(originalLog);
    expect(
      isWithinDirectory(appDataDirectory, restartedSession?.promptPath ?? ""),
      `Restart prompt path remained outside app data: ${restartedSession?.promptPath}`,
    ).toBe(true);
    expect(
      isWithinDirectory(appDataDirectory, restartedSession?.logPath ?? ""),
      `Restart log path remained outside app data: ${restartedSession?.logPath}`,
    ).toBe(true);
  });
  it("does not return or persist ACP startup exception details", async () => {
    temporaryRoot = await mkdtemp(path.join(tmpdir(), "bmad-ui-followup-restart-error-"));
    projectRoot = path.join(temporaryRoot, "project");
    const userDataDirectory = path.join(temporaryRoot, "user-data");
    await mkdir(projectRoot, { recursive: true });
    await mkdir(userDataDirectory, { recursive: true });
    originalXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = userDataDirectory;
    setActiveProjectRoot(projectRoot);
    state.analyticsSession = {
      sessionId: "session-legacy",
      status: "completed",
      promptPath: path.join(projectRoot, "_bmad-ui", "agents", "prompts", "session-legacy.md"),
      logPath: path.join(projectRoot, "_bmad-ui", "agents", "logs", "session-legacy.log"),
    };
    const sensitiveDetails = "private ACP provider exception details";
    state.acpStartError = new Error(sensitiveDetails);

    const result = response();
    await handleSessionRoutes(
      new URL("http://localhost/api/session/session-legacy/input"),
      postRequest({ message: "Continue from the previous session" }),
      result.res,
      createEnabledHarnessRegistry(),
    );

    expect(result.statusCode).toBe(500);
    const body = result.json();
    expect(body).toEqual({ error: expect.any(String) });
    if (!body || typeof body !== "object" || !("error" in body) || typeof body.error !== "string") {
      throw new Error("Expected a JSON error response");
    }

    expect(body.error).toBe("Failed to restart session.");
    expect(body.error).not.toContain(sensitiveDetails);
    const persistedUpdate = state.analyticsUpdates.at(-1);
    expect(persistedUpdate).toMatchObject({
      status: "failed",
      error: "Failed to restart session.",
    });
    expect(persistedUpdate?.error).not.toContain(sensitiveDetails);
  });
});
