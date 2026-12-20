import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts";
import { handleGitAutomationRoutes } from "./git-automation.ts";
import { upsertAnalyticsSession } from "../analytics/index.ts";

vi.mock("../analytics/index.ts", () => ({
  readAnalyticsStore: vi.fn(async () => ({
    sessions: {
      "acp-only-session": {
        sessionId: "acp-only-session",
        status: "closed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:01:00.000Z",
        skill: "acp-session",
        model: "unknown",
        storyId: null,
        epicId: null,
        acpSessionId: "acp-only-session",
        worktreePath: null,
      },
      "workflow-unavailable-session": {
        sessionId: "workflow-unavailable-session",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        skill: "bmad-dev-story",
        model: "test-model",
        storyId: null,
        epicId: null,
        acpSessionId: null,
        worktreePath: null,
      },
    },
  })),
  upsertAnalyticsSession: vi.fn(async () => undefined),
}));

afterEach(() => {
  setActiveProjectRoot(null);
  vi.mocked(upsertAnalyticsSession).mockClear();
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

function putRequest(body = { enabled: true }): IncomingMessage {
  const req = Readable.from([JSON.stringify(body)]);
  req.method = "PUT";
  return req as unknown as IncomingMessage;
}

describe("ACP-only Git automation route guards", () => {
  it("does not mutate legacy state when running Git automation for an ACP-only session", async () => {
    setActiveProjectRoot("/tmp/project");
    const enableState = response();
    await handleGitAutomationRoutes(new URL("http://localhost/api/project/git-automation"), putRequest(), enableState.res);
    const responseState = response();
    const handled = await handleGitAutomationRoutes(
      new URL("http://localhost/api/session/acp-only-session/git-automation/run"),
      postRequest(),
      responseState.res,
    );
    expect(handled).toBe(true);
    expect(responseState.statusCode).not.toBe(200);
    expect(vi.mocked(upsertAnalyticsSession)).not.toHaveBeenCalled();
  });

  it("does not mutate legacy state when skipping Git automation for an ACP-only session", async () => {
    setActiveProjectRoot("/tmp/project");
    const enableState = response();
    await handleGitAutomationRoutes(new URL("http://localhost/api/project/git-automation"), putRequest(), enableState.res);
    const responseState = response();
    const handled = await handleGitAutomationRoutes(
      new URL("http://localhost/api/session/acp-only-session/git-automation/skip"),
      postRequest(),
      responseState.res,
    );
    expect(handled).toBe(true);
    expect(responseState.statusCode).not.toBe(200);
    expect(vi.mocked(upsertAnalyticsSession)).not.toHaveBeenCalled();
  });

  it("preserves the unavailable result for an ordinary workflow session without a worktree", async () => {
    setActiveProjectRoot("/tmp/project");
    const enableState = response();
    await handleGitAutomationRoutes(new URL("http://localhost/api/project/git-automation"), putRequest(), enableState.res);
    const responseState = response();
    const handled = await handleGitAutomationRoutes(
      new URL("http://localhost/api/session/workflow-unavailable-session/git-automation/run"),
      postRequest(),
      responseState.res,
    );
    expect(handled).toBe(true);
    expect(responseState.statusCode).toBe(200);
    expect(responseState.json()).toMatchObject({
      status: "unavailable",
      summary: "Git automation is unavailable for this session.",
    });
    expect(vi.mocked(upsertAnalyticsSession)).toHaveBeenCalled();
  });
});
