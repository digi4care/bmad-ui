import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts";
import { withProjectTransition } from "../project-registry.ts";
import { handleSessionRoutes } from "./sessions.ts";
import { upsertAnalyticsSession } from "../analytics/index.ts";
import { acpSessionManager } from "../acp-session-manager.ts";

vi.mock("../acp-session-manager.ts", () => ({
  acpSessionManager: {
    cancel: vi.fn(() => Promise.reject(new Error("cancel failed"))),
  },
}));

vi.mock("../analytics/index.ts", () => ({
  analyticsToRuntimeSession: (session: { sessionId: string; status: string; acpSessionId?: string }) => ({
    id: session.sessionId,
    skill: "test-skill",
    model: "test-model",
    storyId: null,
    status: session.status,
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: null,
    command: "test",
    promptPath: "",
    logPath: "",
    worktreePath: null,
    exitCode: null,
    error: null,
    userMessages: [],
    acpSessionId: session.acpSessionId ?? "acp-session-1",
  }),
  readAnalyticsStore: vi.fn(async () => ({
    sessions: {
      "session-1": {
        sessionId: "session-1",
        status: "running",
        acpSessionId: "acp-session-1",
      },
    },
  })),
  sessionToAnalyticsUpdate: (session: { id: string }) => ({ sessionId: session.id }),
  upsertAnalyticsSession: vi.fn(async () => undefined),
}));

afterEach(() => {
  setActiveProjectRoot(null);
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
  return { res, get statusCode() { return statusCode; }, json: () => JSON.parse(body || "{}") };
}

function postRequest(): IncomingMessage {
  const req = Readable.from(["{}"]);
  req.method = "POST";
  return req as IncomingMessage;
}

describe("ACP abort route failure handling", () => {
  it("does not report success when cancellation fails", async () => {
    setActiveProjectRoot("/tmp/project");
    const responseState = response();
    await handleSessionRoutes(
      new URL("http://localhost/api/session/session-1/abort"),
      postRequest(),
      responseState.res,
      undefined,
    );
    expect(responseState.statusCode).not.toBe(200);
    expect(responseState.json()).not.toMatchObject({ status: "aborted" });
    expect(vi.mocked(acpSessionManager.cancel)).toHaveBeenCalledWith("acp-session-1");
  });

  it("does not persist a cancelled legacy update when cancellation fails", async () => {
    setActiveProjectRoot("/tmp/project");
    const responseState = response();
    await handleSessionRoutes(
      new URL("http://localhost/api/session/session-1/abort"),
      postRequest(),
      responseState.res,
      undefined,
    );
    expect(vi.mocked(upsertAnalyticsSession)).not.toHaveBeenCalled();
  });
});
