import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts";
import { handleSessionRoutes } from "./sessions.ts";
import { startAcpWorkflowSession } from "../acp-workflow-bridge.ts";
import { acpSessionManager, AcpSessionBusyError, AcpSessionNotFoundError } from "../acp-session-manager.ts";
import { readAnalyticsStore, upsertAnalyticsSession } from "../analytics/index.ts";

vi.mock("../acp-session-manager.ts", async () => {
  const actual = await vi.importActual("../acp-session-manager.ts");
  return {
    acpSessionManager: {
      get: vi.fn(() => ({ configOptions: [] })),
      cancel: vi.fn(),
      enqueuePrompt: vi.fn(),
    },
    AcpSessionBusyError: (actual as { AcpSessionBusyError: unknown }).AcpSessionBusyError,
    AcpSessionNotFoundError: (actual as { AcpSessionNotFoundError: unknown }).AcpSessionNotFoundError,
    AcpSessionInactiveError: (actual as { AcpSessionInactiveError: unknown }).AcpSessionInactiveError,
    AcpSessionManager: (actual as { AcpSessionManager: unknown }).AcpSessionManager,
  };
});

vi.mock("../acp-workflow-bridge.ts", () => ({
  runningAcpWorkflowSessions: new Map(),
  startAcpWorkflowSession: vi.fn(async () => {
    throw new Error("should not spawn a new ACP manager session");
  }),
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

function postRequest(message = "hello"): IncomingMessage {
  const req = Readable.from([JSON.stringify({ message })]);
  req.method = "POST";
  return req as IncomingMessage;
}

describe("ACP /input route does not spawn duplicate manager sessions", () => {
  it("targets the existing active manager session instead of spawning a duplicate", async () => {
    setActiveProjectRoot("/tmp/project");
    const responseState = response();
    await handleSessionRoutes(
      new URL("http://localhost/api/session/session-1/input"),
      postRequest(),
      responseState.res,
      undefined,
    );
    expect(vi.mocked(startAcpWorkflowSession)).not.toHaveBeenCalled();
    expect(vi.mocked(acpSessionManager.enqueuePrompt)).toHaveBeenCalledWith("acp-session-1", "hello");
    expect(responseState.json().status).toBe("sent");
    expect(vi.mocked(upsertAnalyticsSession)).not.toHaveBeenCalled();
    expect(vi.mocked(upsertAnalyticsSession)).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: "planned" }),
    );
    expect(vi.mocked(upsertAnalyticsSession)).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: "restarted" }),
    );
  });

  it("does not spawn a duplicate for an unavailable or terminal session", async () => {
    vi.mocked(readAnalyticsStore).mockResolvedValueOnce({
      sessions: {
        "session-1": {
          sessionId: "session-1",
          status: "closed",
          acpSessionId: "acp-session-1",
        },
      },
    } as never);
    vi.mocked(acpSessionManager.get).mockReturnValueOnce(null as never);

    setActiveProjectRoot("/tmp/project");
    const responseState = response();
    await handleSessionRoutes(
      new URL("http://localhost/api/session/session-1/input"),
      postRequest(),
      responseState.res,
      undefined,
    );
    expect(vi.mocked(startAcpWorkflowSession)).not.toHaveBeenCalled();
    expect(vi.mocked(acpSessionManager.enqueuePrompt)).not.toHaveBeenCalled();
    expect(responseState.statusCode).toBe(409);
    expect(vi.mocked(upsertAnalyticsSession)).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: "planned" }),
    );
    expect(vi.mocked(upsertAnalyticsSession)).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: "restarted" }),
    );
  });
});
describe("ACP /input route maps typed enqueuePrompt errors", () => {
  it("returns 409 and no legacy upsert when enqueuePrompt throws AcpSessionBusyError", async () => {
    vi.mocked(acpSessionManager.enqueuePrompt).mockImplementationOnce(() => {
      throw new AcpSessionBusyError();
    });

    setActiveProjectRoot("/tmp/project");
    const responseState = response();
    await handleSessionRoutes(
      new URL("http://localhost/api/session/session-1/input"),
      postRequest(),
      responseState.res,
      undefined,
    );
    expect(responseState.statusCode).toBe(409);
    expect(vi.mocked(upsertAnalyticsSession)).not.toHaveBeenCalled();
    expect(vi.mocked(upsertAnalyticsSession)).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: "planned" }),
    );
    expect(vi.mocked(upsertAnalyticsSession)).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: "restarted" }),
    );
  });

  it("returns 404 and no legacy upsert when enqueuePrompt throws AcpSessionNotFoundError", async () => {
    vi.mocked(acpSessionManager.enqueuePrompt).mockImplementationOnce(() => {
      throw new AcpSessionNotFoundError();
    });

    setActiveProjectRoot("/tmp/project");
    const responseState = response();
    await handleSessionRoutes(
      new URL("http://localhost/api/session/session-1/input"),
      postRequest(),
      responseState.res,
      undefined,
    );
    expect(responseState.statusCode).toBe(404);
    expect(vi.mocked(upsertAnalyticsSession)).not.toHaveBeenCalled();
    expect(vi.mocked(upsertAnalyticsSession)).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: "planned" }),
    );
    expect(vi.mocked(upsertAnalyticsSession)).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: "restarted" }),
    );
  });
});
