import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { setActiveProjectRoot } from "../project-context.ts";

const state = vi.hoisted(() => ({ updates: [] as Array<{ sessionId: string; status?: string }> }));

vi.mock("../analytics/index.ts", () => ({
  DEFAULT_WORKFLOW_MODEL: "test-model",
  SKILL_MODEL_OVERRIDES: {},
  analyticsToRuntimeSession: (entry: { sessionId: string; status: string }) => ({
    id: entry.sessionId,
    skill: "test-skill",
    model: "test-model",
    storyId: null,
    status: entry.status,
    startedAt: "",
    endedAt: null,
    command: "test",
    promptPath: "",
    logPath: "",
    worktreePath: null,
    exitCode: null,
    error: null,
    userMessages: [],
  }),
  getEpicIdFromStoryId: () => null,
  persistSessionAnalytics: vi.fn(async () => {}),
  readAnalyticsStore: vi.fn(async () => ({
    sessions: {
      "session-call": { sessionId: "session-call", status: "planned" },
    },
  })),
  sessionToAnalyticsUpdate: (session: { id: string; status: string }) => ({
    sessionId: session.id,
    status: session.status,
  }),
  upsertAnalyticsSession: vi.fn(async (update: { sessionId: string; status?: string }) => {
    state.updates.push(update);
  }),
  zeroUsage: () => ({}),
}));

vi.mock("../runtime/index.ts", () => ({
  buildAgentCommand: () => "test",
  buildAutoResolveInstructions: () => null,
  createRuntimeSession: (input: Record<string, unknown>) => ({
    ...input,
    status: "planned",
    startedAt: "",
    endedAt: null,
    exitCode: null,
    error: null,
    userMessages: [],
  }),
  ensureRunningProcessStateIsFresh: vi.fn(),
  incrementSessionIdCounter: () => 1,
  runningSessionProcesses: new Map(),
  setActiveWorkflowSkill: vi.fn(),
  startRuntimeSession: async (session: { status: string }) => {
    session.status = "running";
    throw new Error("Child process launch admission is closed");
  },
}));

import { handleSessionRoutes } from "./sessions.ts";
import { handleWorkflowRoutes } from "./workflow.ts";

afterEach(() => {
  setActiveProjectRoot(null);
  state.updates.length = 0;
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
    json: () => JSON.parse(body) as { error?: string },
  };
}

function postRequest(body: object): IncomingMessage {
  const req = Readable.from([JSON.stringify(body)]);
  req.method = "POST";
  return req as IncomingMessage;
}

describe("start route admission failure handling", () => {
  it("finalizes a rejected session start instead of leaving it running", async () => {
    setActiveProjectRoot("/tmp");
    const result = response();
    await handleSessionRoutes(
      new URL("http://localhost/api/session/session-call/start"),
      postRequest({}),
      result.res,
    );

    expect(result.statusCode).toBe(500);
    expect(state.updates.at(-1)).toMatchObject({ sessionId: "session-call", status: "failed" });
  });

  it("finalizes a rejected workflow start instead of leaving it running", async () => {
    setActiveProjectRoot("/tmp");
    const result = response();
    await handleWorkflowRoutes(
      new URL("http://localhost/api/workflow/run-skill"),
      postRequest({ skill: "test-skill" }),
      result.res,
    );

    expect(result.statusCode).toBe(500);
    expect(state.updates.at(-1)).toMatchObject({ status: "failed" });
  });
});
