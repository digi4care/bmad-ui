import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { HarnessRuntimeConfig } from "../harness-registry.ts";
import { runningAcpWorkflowSessions } from "../acp-workflow-bridge.ts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts";
import { withProjectTransition } from "../project-registry.ts";
import { upsertAnalyticsSession } from "../analytics/index.ts";
import { handleSessionRoutes } from "./sessions.ts";
import type { HarnessRegistryPort } from "./harnesses.ts";

const gates = vi.hoisted(() => ({
  analyticsReadRoots: [] as string[],
  analyticsUpdateRoots: [] as string[],
  acpStartCalls: [] as Array<{ harnessId: string; projectRoot: string }>,
  acpCancelCalls: [] as string[],
}));
vi.mock("../acp-session-manager.ts", () => ({
  acpSessionManager: {
    start: vi.fn(async (harness: { id: string }, projectRoot: string) => {
      gates.acpStartCalls.push({ harnessId: harness.id, projectRoot });
      return { id: "acp-session-1" };
    }),
    get: vi.fn(() => ({ configOptions: [] })),
    enqueuePrompt: vi.fn(),
    cancel: vi.fn((sessionId: string) => {
      gates.acpCancelCalls.push(getActiveProjectRoot() ?? "");
    }),
  },
}));

vi.mock("../analytics/index.ts", () => ({
  analyticsToRuntimeSession: (session: { sessionId: string; status: string }) => ({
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
    acpSessionId: "acp-session-1",
  }),
  readAnalyticsStore: vi.fn(async () => {
    const root = getActiveProjectRoot() ?? "";
    gates.analyticsReadRoots.push(root);
    return {
      sessions: {
        "session-1": {
          sessionId: "session-1",
          status: "planned",
        },
      },
    };
  }),
  sessionToAnalyticsUpdate: (session: { id: string }) => ({ sessionId: session.id }),
  upsertAnalyticsSession: vi.fn(async () => {
    gates.analyticsUpdateRoots.push(getActiveProjectRoot() ?? "");
  }),
}));

afterEach(() => {
  setActiveProjectRoot(null);
  runningAcpWorkflowSessions.clear();
  gates.analyticsReadRoots.length = 0;
  gates.analyticsUpdateRoots.length = 0;
  gates.acpStartCalls.length = 0;
  gates.acpCancelCalls.length = 0;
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

function postRequest(): IncomingMessage {
  const req = Readable.from(["{}"]);
  req.method = "POST";
  return req as IncomingMessage;
}
function createSelectedHarnessRegistry() {
  const selectedHarness: HarnessRuntimeConfig = {
    id: "9f2ac33d-5e1b-4b24-8e99-52ae06a5d170",
    label: "Selected ACP",
    command: process.execPath,
    args: [],
    cwd: null,
    enabled: true,
    env: {},
  };
  const disabledHarness: HarnessRuntimeConfig = {
    ...selectedHarness,
    id: "61d8e86f-5079-4bab-9025-45da1e7a5a68",
    label: "Disabled ACP",
    enabled: false,
  };
  const harnesses = new Map([
    [selectedHarness.id, selectedHarness],
    [disabledHarness.id, disabledHarness],
  ]);
  const registry: HarnessRegistryPort = {
    list: async () => [disabledHarness, selectedHarness],
    create: async (input) => input,
    update: async (_id, input) => input,
    setEnabled: async (id, enabled) => {
      const harness = harnesses.get(id);
      if (!harness) throw new Error("Harness not found");
      return { ...harness, enabled };
    },
    remove: async () => true,
    getRuntimeConfig: async (id) => {
      const harness = harnesses.get(id);
      if (!harness) throw new Error("Harness not found");
      return harness;
    },
  };
  return { registry, selectedHarness };
}

describe("session project transition coordination", () => {
  it("queues a planned start behind a project transition and reads the selected project", async () => {
    const projectA = "/projects/alpha";
    const projectB = "/projects/beta";
    setActiveProjectRoot(projectA);

    const transitionStarted = Promise.withResolvers<void>();
    const releaseTransition = Promise.withResolvers<void>();
    const transition = withProjectTransition(async () => {
      transitionStarted.resolve();
      await releaseTransition.promise;
      setActiveProjectRoot(projectB);
    });
    await transitionStarted.promise;

    const { registry, selectedHarness } = createSelectedHarnessRegistry();
    const startResponse = response();
    const start = handleSessionRoutes(
      new URL("http://localhost/api/session/session-1/start"),
      postRequest(),
      startResponse.res,
      registry,
    );

    const preReleaseAnalyticsReadRoots = [...gates.analyticsReadRoots];
    const preReleaseAcpStartCalls = [...gates.acpStartCalls];

    releaseTransition.resolve();
    await Promise.all([transition, start]);

    expect(preReleaseAnalyticsReadRoots).toEqual([]);
    expect(preReleaseAcpStartCalls).toEqual([]);

    expect(startResponse.statusCode).toBe(202);
    expect(gates.analyticsReadRoots).toEqual([projectB]);
    expect(gates.acpStartCalls).toEqual([{ harnessId: selectedHarness.id, projectRoot: projectB }]);
  });
  it("serializes abort reads, cancellation, and persistence across a project transition", async () => {
    const projectA = "/projects/alpha";
    const projectB = "/projects/beta";
    setActiveProjectRoot(projectA);

    const transitionStarted = Promise.withResolvers<void>();
    const releaseTransition = Promise.withResolvers<void>();
    const transition = withProjectTransition(async () => {
      transitionStarted.resolve();
      await releaseTransition.promise;
      setActiveProjectRoot(projectB);
    });
    await transitionStarted.promise;

    const abortResponse = response();
    const abort = handleSessionRoutes(
      new URL("http://localhost/api/session/session-1/abort"),
      postRequest(),
      abortResponse.res,
    );

    const preReleaseAnalyticsReadRoots = [...gates.analyticsReadRoots];

    releaseTransition.resolve();
    const [abortHandled] = await Promise.all([abort, transition]);
    expect(preReleaseAnalyticsReadRoots).toEqual([]);
    expect(abortHandled).toBe(true);

    expect(abortResponse.statusCode).toBe(200);
    expect(gates.analyticsReadRoots).toEqual([projectB]);
    expect(gates.analyticsUpdateRoots).toEqual([projectB]);
  });
  it("does not let a project transition overtake an in-flight abort", async () => {
    const projectA = "/projects/alpha";
    const projectB = "/projects/beta";
    setActiveProjectRoot(projectA);

    const abortPersistenceStarted = Promise.withResolvers<void>();
    const releaseAbortPersistence = Promise.withResolvers<void>();
    vi.mocked(upsertAnalyticsSession).mockImplementationOnce(async () => {
      abortPersistenceStarted.resolve();
      await releaseAbortPersistence.promise;
      gates.analyticsUpdateRoots.push(getActiveProjectRoot() ?? "");
    });

    const abortResponse = response();
    const abort = handleSessionRoutes(
      new URL("http://localhost/api/session/session-1/abort"),
      postRequest(),
      abortResponse.res,
    );

    await abortPersistenceStarted.promise;

    expect(gates.acpCancelCalls).toEqual([projectA]);
    expect(gates.analyticsReadRoots).toEqual([projectA]);

    const transition = withProjectTransition(async () => {
      setActiveProjectRoot(projectB);
    });
    let transitionSettled = false;
    void transition.then(() => {
      transitionSettled = true;
    });
    await Promise.resolve();

    expect(transitionSettled).toBe(false);
    expect(getActiveProjectRoot()).toBe(projectA);

    releaseAbortPersistence.resolve();
    await abort;
    await transition;

    expect(abortResponse.statusCode).toBe(200);
    expect(gates.analyticsReadRoots).toEqual([projectA]);
    expect(gates.acpCancelCalls).toEqual([projectA]);
    expect(gates.analyticsUpdateRoots).toEqual([projectA]);
    expect(getActiveProjectRoot()).toBe(projectB);
  });
});
