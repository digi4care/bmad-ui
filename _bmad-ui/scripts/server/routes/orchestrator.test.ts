import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { setRunningOrchestratorAcpSessionId } from "../acp-workflow-bridge.ts";
import * as orchestratorBridge from "../acp-workflow-bridge.ts";
import { acpSessionManager, AcpSessionNotFoundError, AcpSessionInactiveError, AcpSessionBusyError } from "../acp-session-manager.ts";
import { setActiveProjectRoot } from "../project-context.ts";
import { ProjectRegistry, withProjectTransition } from "../project-registry.ts";
import { getProjectPaths } from "../paths.ts";
import { getAnalyticsStorePath } from "../analytics/store.ts";
import type { HarnessRuntimeConfig } from "../harness-registry.ts";
import { runningProcess, setRunningProcess } from "../runtime/index.ts";
import { fakeAcpAgentScript, type FakeAgentCapture } from "../runtime/acp-test-agent.ts";
import { handleApiRequest } from "./index.ts";
import { handleOrchestratorRoutes } from "./orchestrator.ts";
import type { HarnessRegistryPort } from "./harnesses.ts";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await acpSessionManager.shutdown();
  setActiveProjectRoot(null);
  setRunningProcess(null);
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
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
    json: () =>
      JSON.parse(body) as {
        sessionId?: string;
        status?: string;
        error?: string;
        session?: Record<string, unknown>;
        promptContent?: string | null;
        logContent?: string | null;
        logExists?: boolean;
        promptExists?: boolean;
      },
  };
}

type AcpFixture = {
  projectRoot: string;
  capturePath: string;
  registry: HarnessRegistryPort;
};

async function createAcpFixture(
  mode: "stream" | "cancel" | "session-options" = "stream",
): Promise<AcpFixture> {
  const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-orchestrator-acp-"));
  temporaryRoots.push(root);
  const projectRoot = path.join(root, "project");
  const capturePath = path.join(root, "selected-agent.json");
  const disabledCapturePath = path.join(root, "disabled-agent.json");
  await mkdir(projectRoot);

  const selected: HarnessRuntimeConfig = {
    id: "9f2ac33d-5e1b-4b24-8e99-52ae06a5d170",
    label: "Selected ACP",
    command: process.execPath,
    args: ["--input-type=module", "-e", fakeAcpAgentScript(capturePath, mode)],
    cwd: null,
    enabled: true,
    env: {},
  };
  const disabled: HarnessRuntimeConfig = {
    id: "61d8e86f-5079-4bab-9025-45da1e7a5a68",
    label: "Disabled ACP",
    command: process.execPath,
    args: ["--input-type=module", "-e", fakeAcpAgentScript(disabledCapturePath, mode)],
    cwd: null,
    enabled: false,
    env: {},
  };
  const harnesses = new Map([
    [selected.id, selected],
    [disabled.id, disabled],
  ]);
  const registry: HarnessRegistryPort = {
    list: async () => [disabled, selected],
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
  setActiveProjectRoot(projectRoot);
  return { projectRoot, capturePath, registry };
}

async function callApi(
  method: "GET" | "POST",
  pathname: string,
  body: object | undefined,
  harnessRegistry: HarnessRegistryPort,
  projectRegistry?: ProjectRegistry,
) {
  const req = body === undefined ? Readable.from([]) : Readable.from([JSON.stringify(body)]);
  req.method = method;
  const result = response();
  const handled = await handleApiRequest(
    new URL(pathname, "http://localhost"),
    req as IncomingMessage,
    result.res,
    { harnessRegistry, projectRegistry },
  );
  expect(handled).toBe(true);
  return result;
}

async function waitForCapture(
  capturePath: string,
  predicate: (capture: FakeAgentCapture) => boolean,
): Promise<FakeAgentCapture> {
  const deadline = Date.now() + 5_000;
  // The fake ACP is a separate process and signals progress only through this capture file.
  while (Date.now() < deadline) {
    try {
      const capture = JSON.parse(await readFile(capturePath, "utf8")) as FakeAgentCapture;
      if (predicate(capture)) return capture;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("The selected ACP did not capture the expected prompt");
}

async function installPnpmTripwire(root: string) {
  if (process.platform === "win32") {
    return { markerPath: null, restore() {} };
  }
  const binDirectory = path.join(root, "tripwire-bin");
  const markerPath = path.join(root, "pnpm-invoked");
  await mkdir(binDirectory);
  const pnpmPath = path.join(binDirectory, "pnpm");
  await writeFile(pnpmPath, '#!/bin/sh\nprintf "%s\\n" "$*" > "$PNPM_TRIPWIRE_MARKER"\n');
  await chmod(pnpmPath, 0o755);
  const originalPath = process.env.PATH;
  const originalMarkerPath = process.env.PNPM_TRIPWIRE_MARKER;
  process.env.PATH = `${binDirectory}${path.delimiter}${originalPath ?? ""}`;
  process.env.PNPM_TRIPWIRE_MARKER = markerPath;
  return {
    markerPath,
    restore() {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalMarkerPath === undefined) delete process.env.PNPM_TRIPWIRE_MARKER;
      else process.env.PNPM_TRIPWIRE_MARKER = originalMarkerPath;
    },
  };
}

async function assertNoPnpmLaunch(markerPath: string | null) {
  if (!markerPath) return;
  await expect(readFile(markerPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
}

describe("orchestrator project transitions", () => {
  it("uses the project active after request-body parsing for stage queue creation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-orchestrator-transition-"));
    temporaryRoots.push(root);
    const projectA = path.join(root, "project-a");
    const projectB = path.join(root, "project-b");
    await Promise.all([mkdir(projectA), mkdir(projectB)]);
    setActiveProjectRoot(projectA);
    const projectALogs = path.join(getProjectPaths().agentsDir, "logs");
    const projectAAnalytics = getAnalyticsStorePath();

    const bodyStarted = deferred();
    const releaseBody = deferred();
    const req = {
      method: "POST",
      async *[Symbol.asyncIterator]() {
        bodyStarted.resolve();
        await releaseBody.promise;
        yield JSON.stringify({ stage: "planning", epicId: "epic-1" });
      },
    } as IncomingMessage;
    const routeResponse = response();
    const stage = handleOrchestratorRoutes(
      new URL("http://localhost/api/orchestrator/run-stage"),
      req,
      routeResponse.res,
    );
    await bodyStarted.promise;

    await withProjectTransition(async () => {
      setActiveProjectRoot(projectB);
    });

    releaseBody.resolve();
    await stage;
    expect(getProjectPaths().projectRoot).toBe(projectB);
    expect(routeResponse.statusCode).toBe(202);
    const { sessionId } = routeResponse.json() as { sessionId: string };
    const projectBLogs = path.join(getProjectPaths().agentsDir, "logs");
    const projectBAnalytics = getAnalyticsStorePath();
    expect(await readFile(path.join(projectBLogs, `${sessionId}.prompt.txt`), "utf8")).toContain(
      "epic-1",
    );
    expect(await readFile(path.join(projectBLogs, `${sessionId}.log`), "utf8")).toBe("");
    const analyticsStore = JSON.parse(await readFile(projectBAnalytics, "utf8")) as {
      sessions: Record<string, unknown>;
    };
    expect(analyticsStore.sessions[sessionId]).toBeDefined();
    await expect(
      readFile(path.join(projectALogs, `${sessionId}.prompt.txt`), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(projectAAnalytics, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("orchestrator run endpoint", () => {
  it("does not start a captured-project ACP run after another project becomes active", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-orchestrator-run-transition-"));
    temporaryRoots.push(root);
    const projectA = path.join(root, "project-a");
    const projectB = path.join(root, "project-b");
    await Promise.all([mkdir(projectA), mkdir(projectB)]);
    setActiveProjectRoot(projectA);
    const projectRegistry = new ProjectRegistry({ dataDir: path.join(root, "data") });
    await projectRegistry.open(projectA);

    const fixture = await createAcpFixture();
    setActiveProjectRoot(projectA);
    const harnessLookupStarted = deferred();
    const releaseHarnessLookup = deferred();
    const delayedRegistry: HarnessRegistryPort = {
      ...fixture.registry,
      getRuntimeConfig: async (id) => {
        harnessLookupStarted.resolve();
        await releaseHarnessLookup.promise;
        return fixture.registry.getRuntimeConfig(id);
      },
    };

    const run = callApi(
      "POST",
      "/api/orchestrator/run",
      { prompt: "run in the captured project" },
      delayedRegistry,
      projectRegistry,
    );
    await harnessLookupStarted.promise;

    const switchProjectPromise = callApi(
      "POST",
      "/api/projects/open",
      { path: projectB },
      fixture.registry,
      projectRegistry,
    );
    releaseHarnessLookup.resolve();
    const [switchProject, runResult] = await Promise.all([switchProjectPromise, run]);

    if (switchProject.statusCode === 409) {
      expect(getProjectPaths().projectRoot).toBe(projectA);
      expect(runResult.statusCode).toBe(202);
    } else {
      expect(switchProject.statusCode).toBe(200);
      expect(getProjectPaths().projectRoot).toBe(projectB);
      expect(runResult.statusCode).not.toBe(202);
      const sessions = await callApi(
        "GET",
        "/api/acp/sessions",
        undefined,
        fixture.registry,
        projectRegistry,
      );
      expect(sessions.json().sessions).toEqual([]);
    }
  });
  it("returns a clear 400 without starting an ACP session when skill and prompt are absent", async () => {
    const fixture = await createAcpFixture();
    const result = await callApi("POST", "/api/orchestrator/run", {}, fixture.registry);

    expect(result.statusCode).toBe(400);
    expect(result.json().error).toMatch(/skill or prompt is required/i);
    await expect(readFile(fixture.capturePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    { input: { skill: "bmad-create-story" }, prompt: "/bmad-create-story" },
    { input: { prompt: "Keep this explicit prompt" }, prompt: "Keep this explicit prompt" },
  ])(
    "dispatches explicit input through the selected ACP and never launches pnpm",
    async ({ input, prompt }) => {
      const fixture = await createAcpFixture();
      const tripwire = await installPnpmTripwire(path.dirname(fixture.projectRoot));
      try {
        const result = await callApi("POST", "/api/orchestrator/run", input, fixture.registry);

        expect(result.statusCode).toBe(202);
        expect(result.json()).toMatchObject({ status: "planned" });
        const sessionId = result.json().sessionId;
        expect(sessionId).toEqual(expect.any(String));
        const capture = await waitForCapture(
          fixture.capturePath,
          (candidate) => candidate.prompt === prompt,
        );
        expect(capture).toMatchObject({ cwd: fixture.projectRoot, prompt });
        expect(runningProcess).toBeNull();

        const snapshot = await callApi(
          "GET",
          `/api/acp/sessions/${encodeURIComponent(sessionId as string)}`,
          undefined,
          fixture.registry,
        );
        expect(snapshot.statusCode).toBe(200);
        expect(snapshot.json().session).toMatchObject({
          id: sessionId,
          harnessLabel: "Selected ACP",
          projectRoot: fixture.projectRoot,
          status: "active",
        });
        await assertNoPnpmLaunch(tripwire.markerPath);
      } finally {
        tripwire.restore();
      }
    },
    10_000,
  );
});
describe("orchestrator error responses", () => {
  it("does not return Zod validation details for invalid run input", async () => {
    const fixture = await createAcpFixture();
    const result = await callApi(
      "POST",
      "/api/orchestrator/run",
      { skill: { privateSchemaInput: "schema-private-marker" } },
      fixture.registry,
    );

    expect(result.statusCode).toBe(400);
    const { error } = result.json();
    expect(result.json()).toEqual({ error: expect.any(String) });
    expect(error).not.toMatch(/ZodError|expected string|received object|schema-private-marker/i);
  });

  it("does not return harness registry exception details", async () => {
    const fixture = await createAcpFixture();
    const privateMessage = "private harness exception marker";
    const privateStackFrame = "private-harness-stack-marker";
    const failure = new Error(privateMessage);
    failure.stack = `${failure.name}: ${privateMessage}\n    at ${privateStackFrame}`;
    const failingRegistry: HarnessRegistryPort = {
      ...fixture.registry,
      getRuntimeConfig: async () => {
        throw failure;
      },
    };

    const result = await callApi(
      "POST",
      "/api/orchestrator/run",
      { harnessId: "private-harness", prompt: "start" },
      failingRegistry,
    );

    expect(result.statusCode).toBe(400);
    const { error } = result.json();
    expect(result.json()).toEqual({ error: expect.any(String) });
    expect(error).not.toContain(privateMessage);
    expect(error).not.toContain(privateStackFrame);
  });

  it("does not return ACP dispatch exception details", async () => {
    const fixture = await createAcpFixture();
    const privateMessage = "private dispatch exception marker";
    const privateStackFrame = "private-dispatch-stack-marker";
    const failure = new Error(privateMessage);
    failure.stack = `${failure.name}: ${privateMessage}\n    at ${privateStackFrame}`;
    const start = vi.spyOn(acpSessionManager, "start").mockRejectedValue(failure);

    try {
      const result = await callApi(
        "POST",
        "/api/orchestrator/run",
        { prompt: "start" },
        fixture.registry,
      );

      expect(result.statusCode).toBe(500);
      const { error } = result.json();
      expect(result.json()).toEqual({ error: expect.any(String) });
      expect(error).not.toContain(privateMessage);
      expect(error).not.toContain(privateStackFrame);
    } finally {
      start.mockRestore();
    }
  });

  it("does not return ACP enqueue exception details", async () => {
    const fixture = await createAcpFixture();
    setRunningOrchestratorAcpSessionId("missing-orchestrator-session");

    try {
      const result = await callApi(
        "POST",
        "/api/orchestrator/input",
        { message: "follow up" },
        fixture.registry,
      );

      expect(result.statusCode).toBe(409);
      const { error } = result.json();
      expect(result.json()).toEqual({ error: expect.any(String) });
      expect(error).not.toMatch(/AcpSessionNotFoundError|ACP session not found/i);
    } finally {
      setRunningOrchestratorAcpSessionId(null);
    }
  });
});
describe("orchestrator input error responses", () => {
  it("does not return Zod validation details for invalid input messages", async () => {
    const fixture = await createAcpFixture();
    const result = await callApi(
      "POST",
      "/api/orchestrator/input",
      { message: { privateSchemaInput: "input-schema-private-marker" } },
      fixture.registry,
    );

    expect(result.statusCode).toBe(500);
    const { error } = result.json();
    expect(result.json()).toEqual({ error: expect.any(String) });
    expect(error).not.toMatch(
      /ZodError|expected string|received object|input-schema-private-marker/i,
    );
  });
});

describe("orchestrator run-stage error responses", () => {
  it("does not return validation details for invalid stage-run input", async () => {
    const fixture = await createAcpFixture();
    const result = await callApi(
      "POST",
      "/api/orchestrator/run-stage",
      { epicNumber: "run-stage-private-schema-marker" },
      fixture.registry,
    );

    expect(result.statusCode).toBe(500);
    const { error } = result.json();
    expect(result.json()).toEqual({ error: expect.any(String) });
    expect(error).not.toMatch(
      /ZodError|expected number|received string|run-stage-private-schema-marker/i,
    );
  });
});

describe("workflow skill ACP dispatch", () => {
  it("sends the BMAD story prompt through the selected ACP", async () => {
    const fixture = await createAcpFixture();
    const result = await callApi(
      "POST",
      "/api/workflow/run-skill",
      { skill: "bmad-create-story", storyId: "7-4-selected-acp" },
      fixture.registry,
    );

    expect(result.statusCode).toBe(202);
    expect(result.json()).toMatchObject({ status: "started" });
    const capture = await waitForCapture(
      fixture.capturePath,
      (candidate) => candidate.prompt?.includes("/bmad-create-story 7-4-selected-acp") === true,
    );
    expect(capture).toMatchObject({ cwd: fixture.projectRoot });
    expect(capture.prompt).toContain("Story: 7-4-selected-acp");
    expect(runningProcess).toBeNull();
  }, 10_000);
});
async function queuePlanningStage(fixture: AcpFixture): Promise<string> {
  const queued = await callApi(
    "POST",
    "/api/orchestrator/run-stage",
    { stage: "planning", epicNumber: 7 },
    fixture.registry,
  );
  expect(queued.statusCode).toBe(202);
  expect(queued.json()).toMatchObject({
    status: "queued",
    stage: "planning",
    skillName: "gds-sprint-planning",
  });
  return queued.json().sessionId as string;
}

describe("planned stage ACP lifecycle", () => {
  it("starts a queued stage through ACP and accepts a follow-up while legacy/Copilot userMessages remains empty", async () => {
    const fixture = await createAcpFixture();
    const sessionId = await queuePlanningStage(fixture);
    const planned = await callApi(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}`,
      undefined,
      fixture.registry,
    );
    expect(planned.statusCode).toBe(200);
    expect(planned.json().session).toMatchObject({
      id: sessionId,
      status: "planned",
      model: "Unavailable",
    });
    expect(planned.json().promptContent).toContain("/gds-sprint-planning epic-7");

    const start = await callApi(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/start`,
      undefined,
      fixture.registry,
    );
    expect(start.statusCode).toBe(202);
    expect(start.json()).toMatchObject({ status: "started", sessionId });
    const firstCapture = await waitForCapture(
      fixture.capturePath,
      (candidate) => candidate.prompt?.includes("/gds-sprint-planning epic-7") === true,
    );
    expect(firstCapture).toMatchObject({ cwd: fixture.projectRoot });
    expect(runningProcess).toBeNull();

    const followUpMessage = "Please retain this follow-up in the session.";
    const followUp = await callApi(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/input`,
      { message: followUpMessage },
      fixture.registry,
    );
    expect(followUp.statusCode).toBe(202);
    const followUpCapture = await waitForCapture(
      fixture.capturePath,
      (candidate) => candidate.prompt?.includes(followUpMessage) === true,
    );
    expect(followUpCapture).toMatchObject({ cwd: fixture.projectRoot });

    const detail = await callApi(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}`,
      undefined,
      fixture.registry,
    );
    expect(detail.json().session).toMatchObject({
      id: sessionId,
      userMessages: [],
    });
  }, 10_000);

  it("aborts a running ACP stage and retains its cancelled status", async () => {
    const fixture = await createAcpFixture("cancel");
    const sessionId = await queuePlanningStage(fixture);
    const start = await callApi(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/start`,
      undefined,
      fixture.registry,
    );
    expect(start.statusCode).toBe(202);
    await waitForCapture(fixture.capturePath, (candidate) => candidate.promptReady === true);

    const abort = await callApi(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/abort`,
      undefined,
      fixture.registry,
    );
    expect(abort.statusCode).toBe(200);
    expect(abort.json()).toMatchObject({ status: "aborted", sessionId });
    await waitForCapture(fixture.capturePath, (candidate) => candidate.cancelReceived === true);

    const detail = await callApi(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}`,
      undefined,
      fixture.registry,
    );
    expect(detail.json().session).toMatchObject({
      id: sessionId,
      status: "cancelled",
      error: "Cancelled by user",
    });
    expect(runningProcess).toBeNull();
  }, 10_000);

  it("uses only a model reported by the selected ACP", async () => {
    const fixture = await createAcpFixture("session-options");
    const result = await callApi(
      "POST",
      "/api/workflow/run-skill",
      { skill: "bmad-create-story", storyId: "7-4-reported-model" },
      fixture.registry,
    );
    expect(result.statusCode).toBe(202);
    const sessionId = result.json().sessionId as string;
    await waitForCapture(
      fixture.capturePath,
      (candidate) => candidate.prompt?.includes("/bmad-create-story 7-4-reported-model") === true,
    );
    const detail = await callApi(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}`,
      undefined,
      fixture.registry,
    );
    expect(detail.json().session).toMatchObject({ model: "model-a" });
  }, 10_000);
});
describe("orchestrator stop cancellation", () => {
  it("does not report success when ACP cancellation fails", async () => {
    const sessionId = "running-orchestrator-session";
    const fixture = await createAcpFixture();
    orchestratorBridge.setRunningOrchestratorAcpSessionId(sessionId);
    const cancel = vi.spyOn(acpSessionManager, "cancel").mockRejectedValue(new Error("cancel failed"));

    try {
      const result = await callApi("POST", "/api/orchestrator/stop", {}, fixture.registry);
      expect(result.statusCode).toBeGreaterThanOrEqual(400);
      expect(orchestratorBridge.runningOrchestratorAcpSessionId).toBe(sessionId);
    } finally {
      cancel.mockRestore();
      orchestratorBridge.setRunningOrchestratorAcpSessionId(null);
    }
  });
});

describe("orchestrator stop cancellation stale handling", () => {
  it("clears stale bridge id and stops legacy process on AcpSessionNotFoundError", async () => {
    const sessionId = "stale-not-found-orchestrator-session";
    const fixture = await createAcpFixture();
    orchestratorBridge.setRunningOrchestratorAcpSessionId(sessionId);
    const legacyProcess = { pid: process.pid, exitCode: null, signalCode: null, kill: vi.fn() };
    setRunningProcess(legacyProcess as any);

    const cancel = vi.spyOn(acpSessionManager, "cancel").mockRejectedValue(new AcpSessionNotFoundError());
    try {
      const result = await callApi("POST", "/api/orchestrator/stop", {}, fixture.registry);
      expect(result.statusCode).toBe(200);
      expect(result.json().status).toBe("stopped");
      expect(orchestratorBridge.runningOrchestratorAcpSessionId).toBeNull();
      expect(legacyProcess.kill).toHaveBeenCalled();
      expect(runningProcess).toBeNull();
    } finally {
      cancel.mockRestore();
      orchestratorBridge.setRunningOrchestratorAcpSessionId(null);
      setRunningProcess(null);
    }
  });

  it("clears stale bridge id and stops legacy process on AcpSessionInactiveError", async () => {
    const sessionId = "stale-inactive-orchestrator-session";
    const fixture = await createAcpFixture();
    orchestratorBridge.setRunningOrchestratorAcpSessionId(sessionId);
    const legacyProcess = { pid: process.pid, exitCode: null, signalCode: null, kill: vi.fn() };
    setRunningProcess(legacyProcess as any);

    const cancel = vi.spyOn(acpSessionManager, "cancel").mockRejectedValue(new AcpSessionInactiveError());
    try {
      const result = await callApi("POST", "/api/orchestrator/stop", {}, fixture.registry);
      expect(result.statusCode).toBe(200);
      expect(result.json().status).toBe("stopped");
      expect(orchestratorBridge.runningOrchestratorAcpSessionId).toBeNull();
      expect(legacyProcess.kill).toHaveBeenCalled();
      expect(runningProcess).toBeNull();
    } finally {
      cancel.mockRestore();
      orchestratorBridge.setRunningOrchestratorAcpSessionId(null);
      setRunningProcess(null);
    }
  });

  it("returns failure, retains bridge id, and still stops legacy process on AcpSessionBusyError", async () => {
    const sessionId = "busy-orchestrator-session";
    const fixture = await createAcpFixture();
    orchestratorBridge.setRunningOrchestratorAcpSessionId(sessionId);
    const legacyProcess = { pid: process.pid, exitCode: null, signalCode: null, kill: vi.fn() };
    setRunningProcess(legacyProcess as any);

    const cancel = vi.spyOn(acpSessionManager, "cancel").mockRejectedValue(new AcpSessionBusyError());
    try {
      const result = await callApi("POST", "/api/orchestrator/stop", {}, fixture.registry);
      expect(result.statusCode).toBeGreaterThanOrEqual(400);
      expect(orchestratorBridge.runningOrchestratorAcpSessionId).toBe(sessionId);
      expect(legacyProcess.kill).toHaveBeenCalled();
      expect(runningProcess).toBeNull();
    } finally {
      cancel.mockRestore();
      orchestratorBridge.setRunningOrchestratorAcpSessionId(null);
      setRunningProcess(null);
    }
  });

  it("returns failure, retains bridge id, and still stops legacy process on a non-stale write error", async () => {
    const sessionId = "write-error-orchestrator-session";
    const fixture = await createAcpFixture();
    orchestratorBridge.setRunningOrchestratorAcpSessionId(sessionId);
    const legacyProcess = { pid: process.pid, exitCode: null, signalCode: null, kill: vi.fn() };
    setRunningProcess(legacyProcess as any);

    const cancel = vi.spyOn(acpSessionManager, "cancel").mockRejectedValue(new Error("write failed"));
    try {
      const result = await callApi("POST", "/api/orchestrator/stop", {}, fixture.registry);
      expect(result.statusCode).toBeGreaterThanOrEqual(400);
      expect(orchestratorBridge.runningOrchestratorAcpSessionId).toBe(sessionId);
      expect(legacyProcess.kill).toHaveBeenCalled();
      expect(runningProcess).toBeNull();
    } finally {
      cancel.mockRestore();
      orchestratorBridge.setRunningOrchestratorAcpSessionId(null);
      setRunningProcess(null);
    }
  });
});
