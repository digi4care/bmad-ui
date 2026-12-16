import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type * as RuntimeModule from "../runtime/index.ts";
import type { HarnessRuntimeConfig } from "../harness-registry.ts";
import type { HarnessRegistryPort } from "./harnesses.ts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts";
import { createProjectRegistry } from "../project-registry.ts";
import { runningSessionProcesses } from "../runtime/index.ts";
import { handleProjectRoutes } from "./projects.ts";
import { handleWorkflowRoutes } from "./workflow.ts";

const gates = vi.hoisted(() => ({
  acpStartEntered: null as (() => void) | null,
  acpStartGate: null as Promise<void> | null,
  acpStartError: null as unknown,
  acpStarts: [] as Array<{ projectRoot: string; prompt: string }>,
  persistedWorkflowErrors: [] as string[],
  runningAcpWorkflowSessions: new Set<string>(),
  runningSessionProcesses: new Map<string, never>() as typeof RuntimeModule.runningSessionProcesses,
  workflowSessionId: null as string | null,
}));
vi.mock("../analytics/index.ts", () => ({
  DEFAULT_WORKFLOW_MODEL: "test-model",
  SKILL_MODEL_OVERRIDES: {},
  getEpicIdFromStoryId: () => null,
  persistSessionAnalytics: vi.fn(async () => {}),
  readAnalyticsStore: vi.fn(async () => ({ sessions: {} })),
  sessionToAnalyticsUpdate: (session: unknown) => session,
  upsertAnalyticsSession: vi.fn(
    async (session: {
      sessionId?: string;
      id?: string;
      status?: string;
      error?: string | null;
    }) => {
      if (session.sessionId) gates.workflowSessionId = session.sessionId;
      if (typeof session.error === "string") gates.persistedWorkflowErrors.push(session.error);
    },
  ),
  zeroUsage: () => ({}),
}));

vi.mock("../runtime/index.ts", async (importOriginal) => {
  const runtime = await importOriginal<typeof RuntimeModule>();
  return { ...runtime, runningSessionProcesses: gates.runningSessionProcesses };
});

vi.mock("../acp-workflow-bridge.ts", () => ({
  runningAcpWorkflowSessions: gates.runningAcpWorkflowSessions,
  startAcpWorkflowSession: vi.fn(
    async (_registry: HarnessRegistryPort, projectRoot: string, prompt: string) => {
      gates.acpStarts.push({ projectRoot, prompt });
      if (gates.acpStartError !== null) throw gates.acpStartError;
      gates.acpStartEntered?.();
      await gates.acpStartGate;
      if (!gates.workflowSessionId)
        throw new Error("Workflow session was not recorded before ACP startup");
      gates.runningSessionProcesses.set(gates.workflowSessionId, {} as never);
      return "acp-session-workflow";
    },
  ),
}));

const temporaryRoots: string[] = [];

afterEach(async () => {
  setActiveProjectRoot(null);
  runningSessionProcesses.clear();
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
  gates.acpStartEntered = null;
  gates.acpStartGate = null;
  gates.acpStartError = null;
  gates.acpStarts.length = 0;
  gates.persistedWorkflowErrors.length = 0;
  gates.runningAcpWorkflowSessions.clear();
  gates.workflowSessionId = null;
});

function request(body: unknown): IncomingMessage {
  const req = Readable.from([JSON.stringify(body)]) as IncomingMessage;
  req.method = "POST";
  return req;
}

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

describe("project/workflow transition coordination", () => {
  it("keeps a workflow in its selected project until its process is registered", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-project-workflow-"));
    temporaryRoots.push(root);
    const alpha = path.join(root, "alpha");
    const beta = path.join(root, "beta");
    await Promise.all([mkdir(alpha), mkdir(beta)]);
    const registry = createProjectRegistry({ dataDir: path.join(root, "user-data") });
    await registry.open(alpha);
    setActiveProjectRoot(alpha);

    const acpStartEntered = Promise.withResolvers<void>();
    const releaseAcpStart = Promise.withResolvers<void>();
    gates.acpStartEntered = acpStartEntered.resolve;
    gates.acpStartGate = releaseAcpStart.promise;
    const harnessRegistry = createEnabledHarnessRegistry();
    const workflowResponse = response();
    const workflow = handleWorkflowRoutes(
      new URL("http://localhost/api/workflow/run-skill"),
      request({ skill: "bmad-test-skill" }),
      workflowResponse.res,
      harnessRegistry,
    );
    await acpStartEntered.promise;

    const switchResponse = response();
    const switchProject = handleProjectRoutes(
      new URL("http://localhost/api/projects/open"),
      request({ path: beta }),
      switchResponse.res,
      registry,
    );
    // Let the real request-body and filesystem operations reach the transition lock.
    let switchCompleted = false;
    void switchProject.then(() => {
      switchCompleted = true;
    });
    const setupWindow = Promise.withResolvers<void>();
    setTimeout(setupWindow.resolve, 25);
    await setupWindow.promise;
    expect(switchCompleted).toBe(false);
    releaseAcpStart.resolve();
    await Promise.all([workflow, switchProject]);

    expect(workflowResponse.statusCode).toBe(202);
    expect(switchResponse.statusCode).toBe(409);
    expect(gates.acpStarts).toHaveLength(1);
    expect(gates.acpStarts[0].projectRoot).toBe(alpha);
    expect(getActiveProjectRoot()).toBe(alpha);
  });

  it("does not return or persist ACP startup exception details", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-workflow-start-error-"));
    temporaryRoots.push(root);
    const alpha = path.join(root, "alpha");
    await mkdir(alpha);
    setActiveProjectRoot(alpha);
    const sensitiveDetails = "private ACP provider exception details";
    gates.acpStartError = new Error(sensitiveDetails);

    const workflowResponse = response();
    await handleWorkflowRoutes(
      new URL("http://localhost/api/workflow/run-skill"),
      request({ skill: "bmad-test-skill" }),
      workflowResponse.res,
      createEnabledHarnessRegistry(),
    );

    expect(workflowResponse.statusCode).toBe(500);
    const body = workflowResponse.json();
    expect(body).toEqual({ error: expect.any(String) });
    if (!body || typeof body !== "object" || !("error" in body) || typeof body.error !== "string") {
      throw new Error("Expected a JSON error response");
    }
    expect(body.error).toBe("Failed to start session.");
    expect(body.error).not.toContain(sensitiveDetails);
    expect(gates.persistedWorkflowErrors).toHaveLength(1);
    expect(gates.persistedWorkflowErrors[0]).toBe("Failed to start session.");
    expect(gates.persistedWorkflowErrors[0]).not.toContain(sensitiveDetails);
  });
});
