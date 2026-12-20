import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { AcpSessionManager, AcpSessionBusyError, acpSessionManager } from "../acp-session-manager.ts";
import { checkHarnessConnection } from "../harness-connection.ts";
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts";
import { ProjectRegistry } from "../project-registry.ts";
import { resolveProjectDataDirectory } from "../platform-paths.ts";
import type { HarnessRuntimeConfig } from "../harness-registry.ts";
import { fakeAcpAgentScript } from "../runtime/acp-test-agent.ts";
import { handleApiRequest } from "./index.ts";
import { handleAcpSessionRoutes } from "./acp-sessions.ts";
import type { HarnessRegistryPort } from "./harnesses.ts";

const temporaryRoots: string[] = [];
const activeServers = new Set<Server>();
const sessionManagers = new Set<AcpSessionManager>();

// https://fetch.spec.whatwg.org/#forbidden-ports — undici rejects requests to
// these ports with `TypeError: fetch failed` / `Error: bad port`.
const FETCH_FORBIDDEN_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

async function listenOnFetchSafePort(server: Server, label: string): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (
      address === null ||
      typeof address === "string" ||
      !Number.isInteger(address.port) ||
      address.port <= 0
    ) {
      throw new Error(`Fixture server for ${label} has invalid address: ${JSON.stringify(address)}`);
    }
    if (!FETCH_FORBIDDEN_PORTS.has(address.port)) {
      return address.port;
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.close((error) => (error ? reject(error) : resolve()));
    await promise;
  }
  throw new Error(`Fixture server for ${label} could not bind a Fetch-allowed port after 10 attempts`);
}


async function createFixture(
  mode:
    | "stream"
    | "cancel"
    | "prompt-error"
    | "permission"
    | "session-options"
    | "session-options-no-mode-update"
    | "session-options-config-rejected"
    | "connection-close"
    | "connection-close-cancel"
    | "held-stdout-exit"
    | "trailing-partial"
    | "late-stderr"
    | "other-stream-text"
    | "partial-session-id"
    | "session-options-partial"
    | "session-new-rejected"
    | "unknown-root-control"
    | "cross-type-chunk"
    | "hostile-event-envelope"
    | "literal-redacted-marker"
    | "embedded-redacted-marker"
    | "stderr-redacted-marker"
    | "shutdown-last-error"
    | "shutdown-tail"
    | "held-prompt"
    | "queued-prompt-carry",
  initialSessionManager: AcpSessionManager = new AcpSessionManager(),
  initialLocalWorkspaceRoot?: string,
  initialEnv?: Record<string, string>,
  permissionOptionIds?: readonly string[],
  beforeRuntimeConfig?: () => Promise<void>,
  dispatchThroughApiRequest = false,
) {
  sessionManagers.add(initialSessionManager);
  const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-session-"));
  temporaryRoots.push(root);
  const projectRoot = path.join(root, "project");
  const otherProjectRoot = path.join(root, "other-project");
  const capturePath = path.join(root, "agent-request.json");
  const closeSignalPath = `${capturePath}.close`;
  await Promise.all([mkdir(projectRoot), mkdir(otherProjectRoot)]);
  const projectRegistry = new ProjectRegistry({ dataDir: path.join(root, "data") });
  await projectRegistry.open(projectRoot);

  const harness: HarnessRuntimeConfig = {
    id: "9f2ac33d-5e1b-4b24-8e99-52ae06a5d170",
    label: "Test ACP",
    command: process.execPath,
    args: ["--input-type=module", "-e", fakeAcpAgentScript(capturePath, mode, permissionOptionIds)],
    cwd: null,
    enabled: true,
    env: initialEnv ?? {},
  };
  const harnessRegistry: HarnessRegistryPort = {
    list: async () => [harness],
    create: async (input) => input,
    update: async (_id, input) => input,
    setEnabled: async (_id, enabled) => ({ ...harness, enabled }),
    remove: async () => true,
    getRuntimeConfig: async (id) => {
      if (id !== harness.id) throw new Error("Harness not found");
      await beforeRuntimeConfig?.();
      return harness;
    },
  };

  expect(await checkHarnessConnection(harness, projectRoot, 5_000)).toMatchObject({ ok: true });
  setActiveProjectRoot(projectRoot);
  let localWorkspaceRoot = initialLocalWorkspaceRoot;
  let sessionManager = initialSessionManager;
  const fixtureServer = createServer((req, res) => {
    const requestUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    void (async () => {
      if (
        !dispatchThroughApiRequest &&
        (await handleAcpSessionRoutes(
          requestUrl,
          req,
          res,
          harnessRegistry,
          sessionManager,
          localWorkspaceRoot,
        ))
      ) {
        return;
      }
      await handleApiRequest(requestUrl, req, res, { harnessRegistry, projectRegistry })
    })()
  })
  activeServers.add(fixtureServer)
  const port = await listenOnFetchSafePort(fixtureServer, mode)
  return {
    root,
    projectRoot,
    otherProjectRoot,
    capturePath,
    closeSignalPath,
    harness,
    origin: `http://127.0.0.1:${port}`,
    getSessionManager() {
      return sessionManager;
    },
    setSessionManager(manager: AcpSessionManager) {
      sessionManagers.add(manager);
      sessionManager = manager;
    },
    setLocalWorkspaceRoot(root: string | undefined) {
      localWorkspaceRoot = root;
    },
  };
}

async function startSession(origin: string, harnessId: string) {
  const response = await fetch(`${origin}/api/acp/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ harnessId }),
  });
  expect(response.status).toBe(201);
  const payload = (await response.json()) as { sessionId: string };
  expect(payload.sessionId).toEqual(expect.any(String));
  return payload.sessionId;
}

function createEventReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder();
  let buffer = "";
  return async function nextEvent() {
    while (true) {
      const separator = buffer.indexOf("\n\n");
      if (separator !== -1) {
        const frame = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice("data:".length).trimStart())
          .join("\n");
        if (data) return JSON.parse(data) as { seq: number; type: string; [key: string]: unknown };
        continue;
      }
      const { done, value } = await reader.read();
      if (done) throw new Error("ACP event stream ended before the expected event arrived");
      buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n");
    }
  };
}

type FakeAgentCapture = {
  cwd: string;
  pid: number;
  prompt?: string;
  promptReady?: boolean;
  cancelReceived?: boolean;
  permissionPending?: boolean;
  permissionRequest?: {
    sessionId: string;
    toolCall: Record<string, unknown>;
    options: Array<Record<string, unknown>>;
  };
  permissionResponse?: {
    outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
  };
  setModeRequests?: Array<{ sessionId: string; modeId: string }>;
  setConfigOptionRequests?: Array<{ sessionId: string; configId: string; value: string }>;
  trailingPartialStderrWritten?: boolean;
  lateStderrChildStarted?: boolean;
  lateStderrChildPid?: number;
  lateStdoutWritten?: boolean;
  orphanPid?: number;
};
function delay(milliseconds: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, milliseconds);
  return promise;
}

async function nextEventWithin(
  nextEvent: () => Promise<{ seq: number; type: string; [key: string]: unknown }>,
) {
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  // Bound a real SSE stream read so a missing event fails rather than hanging the test.
  const timer = setTimeout(() => reject(new Error("Timed out waiting for an ACP event")), 3_000);
  try {
    return await Promise.race([nextEvent(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitForCapture(
  capturePath: string,
  predicate: (capture: FakeAgentCapture) => boolean,
) {
  const deadline = Date.now() + 3_000;
  // The actual fake child signals prompt readiness through its capture file.
  while (Date.now() < deadline) {
    try {
      const capture = await readCapture(capturePath);
      if (predicate(capture)) return capture;
    } catch {}
    await delay(25);
  }
  throw new Error("Fake ACP child did not reach the expected prompt state");
}

function isProcessTreeAlive(pid: number): boolean {
  try {
    process.kill(process.platform === "win32" ? pid : -pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function expectProcessTreeStopped(pid: number) {
  const deadline = Date.now() + 5_000;
  // Poll the OS group so detached descendants cannot be hidden by Node's child handle.
  while (Date.now() < deadline && isProcessTreeAlive(pid)) await delay(25);
  expect(isProcessTreeAlive(pid), `fake ACP process tree ${pid} must be gone`).toBe(false);
}
async function waitForChildCleanup(pid: number, sessions: AcpSessionManager) {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const tracked = sessions.processChildren().some((child) => child.pid === pid);
    const alive = isProcessTreeAlive(pid);
    if (!tracked && !alive) return { tracked, alive };
    await delay(25);
  }
  return {
    tracked: sessions.processChildren().some((child) => child.pid === pid),
    alive: isProcessTreeAlive(pid),
  };
}

async function stopChildAndCheckExit(manager: AcpSessionManager, pid: number) {
  const child = manager.processChildren().find((candidate) => candidate.pid === pid);
  expect(child, `ACP manager must track fake child ${pid} before shutdown`).toBeDefined();
  await manager.shutdown();
  await expectProcessTreeStopped(pid);
  expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true);
}

async function readCapture(capturePath: string): Promise<FakeAgentCapture> {
  return JSON.parse(await readFile(capturePath, "utf8")) as FakeAgentCapture;
}
async function readFilesRecursively(directory: string): Promise<string[]> {
  for (let attempt = 0; ; attempt += 1) {
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });

    try {
      const contents = await Promise.all(
        entries.map(async (entry) => {
          const entryPath = path.join(directory, entry.name);
          if (entry.isDirectory()) return readFilesRecursively(entryPath);
          if (entry.isFile()) return [await readFile(entryPath, "utf8")];
          return [];
        }),
      );
      return contents.flat();
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "ENOENT" ||
        attempt >= 2
      ) {
        throw error;
      }
      // Atomic JSON writes can rename a temp file after readdir captured its entry.
    }
  }
}

it("keeps public type and seq server-controlled under hostile update fields", async () => {
  const secret = "constructor-secret-value-ABC123";
  const fixture = await createFixture("hostile-event-envelope", undefined, undefined, {
    BMAD_UI_TEST_SECRET: secret,
  });
  const sessionId = await startSession(fixture.origin, fixture.harness.id);
  const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
  const eventsResponse = await fetch(`${sessionUrl}/events`);
  const reader = eventsResponse.body?.getReader();
  try {
    if (!reader) throw new Error("ACP event stream did not have a response body");
    const nextEvent = createEventReader(reader);
    await nextEventWithin(nextEvent);
    const promptResponse = await fetch(`${sessionUrl}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Trigger hostile envelope" }),
    });
    expect(promptResponse.status).toBe(202);
    await nextEventWithin(nextEvent);
    const streamed: Array<{ seq: number; type: string }> = [];
    let promptCompleted = false;
    while (!promptCompleted) {
      const streamedEvent = await nextEventWithin(nextEvent);
      streamed.push(streamedEvent as never);
      if (streamedEvent.type === "prompt_completed") promptCompleted = true;
    }
    const chunk = streamed.find((event) => event.type === "agent_message_chunk");
    expect(chunk).toBeDefined();
    expect(chunk!.type).toBe("agent_message_chunk");
    expect(chunk!.seq).not.toBe(999999);
    expect(JSON.stringify(chunk)).not.toContain("constructor");
    for (const event of streamed) {
      expect(typeof event.seq).toBe("number");
      expect(event.seq).toBeLessThan(999999);
    }
  } finally {
    await reader?.cancel().catch(() => undefined);
  }
  const pid = (await readCapture(fixture.capturePath)).pid;
  await stopChildAndCheckExit(fixture.getSessionManager(), pid);
}, 10_000);

it("redacts embedded literal markers in chunks and ordinary event fields on live and replay routes", async () => {
  const secret = "split-secret-value-ABC123";
  const firstHalf = secret.slice(0, Math.ceil(secret.length / 2));
  const fixture = await createFixture("embedded-redacted-marker", undefined, undefined, {
    BMAD_UI_TEST_SECRET: secret,
  });
  const sessionId = await startSession(fixture.origin, fixture.harness.id);
  const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
  const eventsResponse = await fetch(`${sessionUrl}/events`);
  const reader = eventsResponse.body?.getReader();
  try {
    if (!reader) throw new Error("ACP event stream did not have a response body");
    const nextEvent = createEventReader(reader);
    await nextEventWithin(nextEvent);
    const promptResponse = await fetch(`${sessionUrl}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Trigger embedded marker" }),
    });
    expect(promptResponse.status).toBe(202);
    await nextEventWithin(nextEvent);

    const readThroughCompletion = async (
      next: () => Promise<{ seq: number; type: string; [key: string]: unknown }>,
    ) => {
      const events: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      while (true) {
        const event = await next();
        events.push(event);
        if (event.type === "prompt_completed") return events;
      }
    };
    const streamed = await readThroughCompletion(nextEvent);
    const replayResponse = await fetch(`${sessionUrl}/events`);
    expect(replayResponse.status).toBe(200);
    const replayReader = replayResponse.body?.getReader();
    try {
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      const replayed = await readThroughCompletion(createEventReader(replayReader));
      for (const events of [streamed, replayed]) {
        const chunk = events.find((event) => event.type === "agent_message_chunk");
        const plan = events.find((event) => event.type === "plan");
        expect(chunk).toBeDefined();
        expect(plan).toBeDefined();
        const chunkText = (chunk?.content as { text?: string } | undefined)?.text ?? "";
        const planText =
          (plan?.entries as Array<{ content?: string }> | undefined)?.[0]?.content ?? "";
        expect({
          chunkLeaksSecretPrefix: chunkText.includes(firstHalf),
          planLeaksSecretPrefix: planText.includes(firstHalf),
        }).toEqual({ chunkLeaksSecretPrefix: false, planLeaksSecretPrefix: false });
        const aggregate = JSON.stringify(events);
        expect(aggregate).not.toContain(secret);
      }
    } finally {
      await replayReader.cancel();
    }
  } finally {
    await reader?.cancel().catch(() => undefined);
  }
  const pid = (await readCapture(fixture.capturePath)).pid;
  await stopChildAndCheckExit(fixture.getSessionManager(), pid);
}, 10_000);

it("redacts stderr tails after a literal marker across public and persisted outputs", async () => {
  const secret = "split-secret-value-ABC123";
  const midpoint = Math.ceil(secret.length / 2);
  const firstHalf = secret.slice(0, midpoint);
  const secondHalf = secret.slice(midpoint);
  const fixture = await createFixture("stderr-redacted-marker", undefined, undefined, {
    BMAD_UI_TEST_SECRET: secret,
  });
  const sessionId = await startSession(fixture.origin, fixture.harness.id);
  const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
  const eventsResponse = await fetch(`${sessionUrl}/events`);
  const reader = eventsResponse.body?.getReader();
  try {
    if (!reader) throw new Error("ACP event stream did not have a response body");
    const nextEvent = createEventReader(reader);
    await nextEventWithin(nextEvent);
    const promptResponse = await fetch(`${sessionUrl}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Trigger stderr marker" }),
    });
    expect(promptResponse.status).toBe(202);
    await nextEventWithin(nextEvent);

    const promptCompleted = await nextEventWithin(nextEvent);
    expect(promptCompleted.type).toBe("prompt_completed");
    const liveEvents = JSON.stringify([promptCompleted]);
    for (const value of [secret, firstHalf, secondHalf]) {
      expect(liveEvents).not.toContain(value);
    }

    const snapshotResponse = await fetch(sessionUrl);
    expect(snapshotResponse.status).toBe(200);
    const snapshotPayload = (await snapshotResponse.json()) as {
      session: { status: string; lastError: string | null; stderrLogPath: string };
    };
    const listResponse = await fetch(`${fixture.origin}/api/acp/sessions`);
    expect(listResponse.status).toBe(200);
    const listPayload = (await listResponse.json()) as {
      sessions: Array<{ id: string; lastError: string | null }>;
    };
    const publicOutputs = JSON.stringify([snapshotPayload, listPayload]);
    for (const value of [secret, firstHalf, secondHalf]) expect(publicOutputs).not.toContain(value);

    const persistedStderr = await readFile(snapshotPayload.session.stderrLogPath, "utf8");
    for (const value of [secret, firstHalf, secondHalf])
      expect(persistedStderr).not.toContain(value);
    expect(persistedStderr).toContain("[REDACTED]");
    expect(persistedStderr).toContain("FAKE_STDERR_DIAGNOSTIC");

    const sessionDataDirectory = path.join(
      resolveProjectDataDirectory(fixture.projectRoot),
      "agents",
      "acp-sessions",
      sessionId,
    );
    const persisted = (await readFilesRecursively(sessionDataDirectory)).join("\\n");
    for (const value of [secret, firstHalf, secondHalf]) expect(persisted).not.toContain(value);
    expect(persistedStderr).toContain("[REDACTED]");
    expect(persistedStderr).toContain("FAKE_STDERR_DIAGNOSTIC");
    expect(persisted).toContain("[REDACTED]");
  } finally {
    await reader?.cancel().catch(() => undefined);
  }
  const pid = (await readCapture(fixture.capturePath)).pid;
  await stopChildAndCheckExit(fixture.getSessionManager(), pid);
}, 10_000);

it("masks a secret fragment immediately before a literal [REDACTED] marker", async () => {
  const secret = "split-secret-value-ABC123";
  const midpoint = Math.ceil(secret.length / 2);
  const firstHalf = secret.slice(0, midpoint);
  const secondHalf = secret.slice(midpoint);
  const fixture = await createFixture("literal-redacted-marker", undefined, undefined, {
    BMAD_UI_TEST_SECRET: secret,
  });
  const sessionId = await startSession(fixture.origin, fixture.harness.id);
  const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
  const eventsResponse = await fetch(`${sessionUrl}/events`);
  const reader = eventsResponse.body?.getReader();
  try {
    if (!reader) throw new Error("ACP event stream did not have a response body");
    const nextEvent = createEventReader(reader);
    await nextEventWithin(nextEvent);
    const promptResponse = await fetch(`${sessionUrl}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Trigger literal marker" }),
    });
    expect(promptResponse.status).toBe(202);
    await nextEventWithin(nextEvent);
    const streamed: Array<{ type: string; content?: { text?: string } }> = [];
    let promptCompleted = false;
    while (!promptCompleted) {
      const streamedEvent = await nextEventWithin(nextEvent);
      streamed.push(streamedEvent as never);
      if (streamedEvent.type === "prompt_completed") promptCompleted = true;
    }
    const replayResponse = await fetch(`${sessionUrl}/events`);
    expect(replayResponse.status).toBe(200);
    const replayReader = replayResponse.body?.getReader();
    try {
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      const nextReplay = createEventReader(replayReader);
      const replayed: Array<{ type: string; content?: { text?: string } }> = [];
      let replayCompleted = false;
      while (!replayCompleted) {
        const replayedEvent = await nextEventWithin(nextReplay);
        replayed.push(replayedEvent as never);
        if (replayedEvent.type === "prompt_completed") replayCompleted = true;
      }
      for (const events of [streamed, replayed]) {
        const aggregate = JSON.stringify(events);
        for (const value of [secret, firstHalf, secondHalf]) {
          expect(aggregate).not.toContain(value);
        }
        expect(aggregate).toContain("[REDACTED]");
      }
    } finally {
      await replayReader?.cancel();
    }
  } finally {
    await reader?.cancel().catch(() => undefined);
  }
  const pid = (await readCapture(fixture.capturePath)).pid;
  await stopChildAndCheckExit(fixture.getSessionManager(), pid);
}, 10_000);

afterEach(async () => {
  await Promise.all([...sessionManagers].map((manager) => manager.shutdown()));
  sessionManagers.clear();
  await Promise.all(
    [...activeServers].map(async (fixtureServer) => {
      fixtureServer.closeAllConnections();
      const { promise, resolve } = Promise.withResolvers<void>();
      fixtureServer.close(resolve);
      await promise;
    }),
  );
  activeServers.clear();
  setActiveProjectRoot(null);
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("ACP session API", () => {
  it("does not allow a project switch to strand an ACP start captured for the previous project", async () => {
    const lookupEntered = Promise.withResolvers<void>();
    const releaseLookup = Promise.withResolvers<void>();
    const fixture = await createFixture(
      "stream",
      acpSessionManager,
      undefined,
      undefined,
      undefined,
      async () => {
        lookupEntered.resolve();
        await releaseLookup.promise;
      },
      true,
    );

    const starting = fetch(`${fixture.origin}/api/acp/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ harnessId: fixture.harness.id }),
    });
    await lookupEntered.promise;

    let startResponse: Response | undefined;
    try {
      const switching = fetch(`${fixture.origin}/api/projects/open`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: fixture.otherProjectRoot }),
      });

      releaseLookup.resolve();
      const [switchResponse, completedStartResponse] = await Promise.all([switching, starting]);
      startResponse = completedStartResponse;
      const switchPayload = (await switchResponse.json()) as {
        activeProject?: { path?: string };
      };

      if (switchResponse.status === 409) {
        expect(getActiveProjectRoot()).toBe(fixture.projectRoot);
        expect(startResponse.status).toBe(201);
        await expect(startResponse.json()).resolves.toMatchObject({
          session: { projectRoot: fixture.projectRoot },
        });
      } else {
        expect(switchResponse.status).toBe(200);
        expect(switchPayload.activeProject?.path).toBe(fixture.otherProjectRoot);
        expect(startResponse.status).toBeGreaterThanOrEqual(400);
        const sessionsResponse = await fetch(`${fixture.origin}/api/acp/sessions`);
        expect(sessionsResponse.status).toBe(200);
        await expect(sessionsResponse.json()).resolves.toMatchObject({ sessions: [] });
      }
    } finally {
      releaseLookup.resolve();
      if (!startResponse) await starting.catch(() => undefined);
    }
  });

  it("exposes advertised session options and forwards only supported choices", async () => {
    const fixture = await createFixture("session-options");
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;

    const snapshotResponse = await fetch(sessionUrl);
    expect(snapshotResponse.status).toBe(200);
    const snapshot = (await snapshotResponse.json()) as {
      session: Record<string, unknown>;
    };
    expect(snapshot.session.modes).toEqual({
      availableModes: [
        { id: "balanced", name: "Balanced" },
        { id: "fast", name: "Fast" },
      ],
      currentModeId: "balanced",
    });
    expect(snapshot.session.configOptions).toEqual([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "model-a",
        options: [
          { name: "Model A", value: "model-a" },
          { name: "Model B", value: "model-b" },
        ],
      },
      {
        id: "reasoning-effort",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { name: "Low", value: "low" },
          { name: "Medium", value: "medium" },
          { name: "High", value: "high" },
        ],
      },
    ]);

    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      expect(eventsResponse.status).toBe(200);
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      const events = [await nextEventWithin(nextEvent), await nextEventWithin(nextEvent)];
      expect(events).toEqual([
        { seq: 0, type: "session_status", status: "active" },
        {
          seq: 1,
          type: "available_commands_update",
          availableCommands: [{ name: "review", description: "Review the current changes" }],
        },
      ]);

      const unsupportedModeResponse = await fetch(`${sessionUrl}/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modeId: "unadvertised-mode" }),
      });
      expect(unsupportedModeResponse.status).toBe(400);
      const unsupportedOptionResponse = await fetch(`${sessionUrl}/config-option`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configId: "unadvertised-option", value: "private" }),
      });
      expect(unsupportedOptionResponse.status).toBe(400);
      const unsupportedValueResponse = await fetch(`${sessionUrl}/config-option`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configId: "model", value: "model-c" }),
      });
      expect(unsupportedValueResponse.status).toBe(400);
      const rejectedCapture = await readCapture(fixture.capturePath);
      expect(rejectedCapture.setModeRequests ?? []).toEqual([]);
      expect(rejectedCapture.setConfigOptionRequests ?? []).toEqual([]);

      const modeResponse = await fetch(`${sessionUrl}/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modeId: "fast" }),
      });
      expect(modeResponse.status).toBe(202);
      const modelResponse = await fetch(`${sessionUrl}/config-option`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configId: "model", value: "model-b" }),
      });
      expect(modelResponse.status).toBe(202);
      const effortResponse = await fetch(`${sessionUrl}/config-option`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configId: "reasoning-effort", value: "high" }),
      });
      expect(effortResponse.status).toBe(202);

      const optionEvents = [
        await nextEventWithin(nextEvent),
        await nextEventWithin(nextEvent),
        await nextEventWithin(nextEvent),
      ];
      expect(optionEvents).toEqual([
        { seq: 2, type: "current_mode_update", currentModeId: "fast" },
        {
          seq: 3,
          type: "config_option_update",
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "model-b",
              options: [
                { name: "Model A", value: "model-a" },
                { name: "Model B", value: "model-b" },
              ],
            },
            {
              id: "reasoning-effort",
              name: "Reasoning effort",
              category: "thought_level",
              type: "select",
              currentValue: "medium",
              options: [
                { name: "Low", value: "low" },
                { name: "Medium", value: "medium" },
                { name: "High", value: "high" },
              ],
            },
          ],
        },
        {
          seq: 4,
          type: "config_option_update",
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "model-b",
              options: [
                { name: "Model A", value: "model-a" },
                { name: "Model B", value: "model-b" },
              ],
            },
            {
              id: "reasoning-effort",
              name: "Reasoning effort",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [
                { name: "Low", value: "low" },
                { name: "Medium", value: "medium" },
                { name: "High", value: "high" },
              ],
            },
          ],
        },
      ]);

      const capture = await waitForCapture(
        fixture.capturePath,
        (value) =>
          value.setModeRequests?.length === 1 && value.setConfigOptionRequests?.length === 2,
      );
      expect(capture.setModeRequests).toEqual([{ sessionId: "test-acp-session", modeId: "fast" }]);
      expect(capture.setConfigOptionRequests).toEqual([
        {
          sessionId: "test-acp-session",
          configId: "model",
          value: "model-b",
        },
        {
          sessionId: "test-acp-session",
          configId: "reasoning-effort",
          value: "high",
        },
      ]);
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("updates the session snapshot and SSE mode state when setMode omits its notification", async () => {
    const fixture = await createFixture("session-options-no-mode-update");
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      expect(eventsResponse.status).toBe(200);
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      await nextEventWithin(nextEvent);

      const modeResponse = await fetch(`${sessionUrl}/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modeId: "fast" }),
      });
      expect(modeResponse.status).toBe(202);
      const capture = await waitForCapture(
        fixture.capturePath,
        (value) => value.setModeRequests?.length === 1,
      );
      expect(capture.setModeRequests).toEqual([{ sessionId: "test-acp-session", modeId: "fast" }]);

      const modeEvent = await nextEventWithin(nextEvent).then(
        (event) => event,
        () => null,
      );
      const snapshotResponse = await fetch(sessionUrl);
      expect(snapshotResponse.status).toBe(200);
      const snapshot = (await snapshotResponse.json()) as {
        session: { modes: { currentModeId: string } };
      };
      expect(snapshot.session.modes.currentModeId).toBe("fast");
      expect(modeEvent).toEqual({
        seq: 2,
        type: "current_mode_update",
        currentModeId: "fast",
      });
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("applies later config updates after setConfigOption rejects", async () => {
    const fixture = await createFixture("session-options-config-rejected");
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      expect(eventsResponse.status).toBe(200);
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      await nextEventWithin(nextEvent);

      const optionResponse = await fetch(`${sessionUrl}/config-option`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configId: "model", value: "model-b" }),
      });
      expect(optionResponse.status).toBe(500);
      const capture = await waitForCapture(
        fixture.capturePath,
        (value) => value.setConfigOptionRequests?.length === 1,
      );
      expect(capture.setConfigOptionRequests).toEqual([
        {
          sessionId: "test-acp-session",
          configId: "model",
          value: "model-b",
        },
      ]);

      const optionEvent = await nextEventWithin(nextEvent).then(
        (event) => event,
        () => null,
      );
      const snapshotResponse = await fetch(sessionUrl);
      expect(snapshotResponse.status).toBe(200);
      const snapshot = (await snapshotResponse.json()) as {
        session: { configOptions: Array<{ id: string; currentValue: string }> };
      };
      expect(snapshot.session.configOptions).toMatchObject([
        { id: "model", currentValue: "model-a" },
        { id: "reasoning-effort", currentValue: "high" },
      ]);
      expect(optionEvent).toMatchObject({
        seq: 2,
        type: "config_option_update",
        configOptions: [
          { id: "model", currentValue: "model-a" },
          { id: "reasoning-effort", currentValue: "high" },
        ],
      });
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("uses the local workspace root for ACP session ownership without an active project", async () => {
    const sessions = new AcpSessionManager();
    const fixture = await createFixture("stream", sessions);
    setActiveProjectRoot(null);
    const fallbackRoot = fixture.otherProjectRoot;
    fixture.setLocalWorkspaceRoot(fallbackRoot);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const sessionId = await startSession(fixture.origin, fixture.harness.id);
      const capture = await waitForCapture(fixture.capturePath, (value) =>
        Number.isInteger(value.pid),
      );
      expect(capture.cwd).toBe(fallbackRoot);

      const listResponse = await fetch(`${fixture.origin}/api/acp/sessions`);
      expect(listResponse.status).toBe(200);
      await expect(listResponse.json()).resolves.toMatchObject({
        sessions: [expect.objectContaining({ id: sessionId, projectRoot: fallbackRoot })],
      });

      const sessionResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`,
      );
      expect(sessionResponse.status).toBe(200);
      await expect(sessionResponse.json()).resolves.toMatchObject({
        session: {
          id: sessionId,
          projectRoot: fallbackRoot,
          status: "active",
        },
      });

      const eventsResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      expect(eventsResponse.status).toBe(200);
      reader = eventsResponse.body?.getReader();
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      expect(await nextEventWithin(nextEvent)).toMatchObject({
        type: "session_status",
        status: "active",
      });
    } finally {
      await reader?.cancel().catch(() => undefined);
      await sessions.shutdown();
    }
  }, 10_000);

  it("requires an active project or local workspace before starting an ACP session", async () => {
    const start = vi.fn();
    const sessions = { start, shutdown: vi.fn() } as unknown as AcpSessionManager;
    const fixture = await createFixture("stream", sessions);
    setActiveProjectRoot(null);
    fixture.setLocalWorkspaceRoot(undefined);

    const response = await fetch(`${fixture.origin}/api/acp/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ harnessId: fixture.harness.id }),
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "Open a project before starting an ACP session",
    });
    expect(start).not.toHaveBeenCalled();
  });

  it("fails and stops an ACP child when its protocol connection closes", async () => {
    const sessions = new AcpSessionManager();
    const fixture = await createFixture("connection-close", sessions);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let pid: number | undefined;
    try {
      const sessionId = await startSession(fixture.origin, fixture.harness.id);
      const eventsResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      reader = eventsResponse.body?.getReader();
      expect(eventsResponse.status).toBe(200);
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      expect(await nextEventWithin(nextEvent)).toMatchObject({
        type: "session_status",
        status: "active",
      });

      const capture = await waitForCapture(fixture.capturePath, (value) =>
        Number.isInteger(value.pid),
      );
      pid = capture.pid;
      expect(isProcessTreeAlive(pid)).toBe(true);
      expect(sessions.processChildren().some((child) => child.pid === pid)).toBe(true);
      await writeFile(fixture.closeSignalPath, "close");

      expect(await nextEventWithin(nextEvent)).toMatchObject({
        type: "session_error",
        message: "ACP connection closed unexpectedly",
      });
      const snapshotResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`,
      );
      await expect(snapshotResponse.json()).resolves.toMatchObject({
        session: {
          id: sessionId,
          status: "failed",
          lastError: "ACP connection closed unexpectedly",
        },
      });
      expect(await waitForChildCleanup(pid, sessions)).toEqual({ tracked: false, alive: false });
    } finally {
      await reader?.cancel().catch(() => undefined);
      await sessions.shutdown();
      if (pid !== undefined) await expectProcessTreeStopped(pid);
    }
  }, 10_000);

  it("ends a late subscriber after terminal state and ACP connection EOF", async () => {
    const sessions = new AcpSessionManager();
    const fixture = await createFixture("connection-close", sessions);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const sessionId = await startSession(fixture.origin, fixture.harness.id);
      const eventsResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      reader = eventsResponse.body?.getReader();
      expect(eventsResponse.status).toBe(200);
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      expect(await nextEventWithin(nextEvent)).toMatchObject({
        type: "session_status",
        status: "active",
      });

      await waitForCapture(fixture.capturePath, (value) => Number.isInteger(value.pid));
      await writeFile(fixture.closeSignalPath, "close");
      expect(await nextEventWithin(nextEvent)).toMatchObject({
        type: "session_error",
        message: "ACP connection closed unexpectedly",
      });
      expect(sessions.get(sessionId)?.status).toBe("failed");
      // Reading after the terminal event establishes that ACP connection EOF has propagated.
      expect((await reader.read()).done).toBe(true);

      const subscriber = { end: vi.fn() } as never;
      sessions.subscribe(sessionId, subscriber);
      expect(subscriber.end).toHaveBeenCalledOnce();
    } finally {
      await reader?.cancel().catch(() => undefined);
      await sessions.shutdown();
    }
  }, 10_000);

  it("does not reset a later terminal session while shutdown awaits an earlier persistence queue", async () => {
    const sessions = new AcpSessionManager();
    const fixture = await createFixture("cancel", sessions);
    let readerA: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let readerB: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let releasePersistence: (() => void) | undefined;
    try {
      const sessionA = await startSession(fixture.origin, fixture.harness.id);
      const sessionB = await startSession(fixture.origin, fixture.harness.id);
      const eventsA = await fetch(`${fixture.origin}/api/acp/sessions/${sessionA}/events`);
      readerA = eventsA.body?.getReader();
      const eventsB = await fetch(`${fixture.origin}/api/acp/sessions/${sessionB}/events`);
      readerB = eventsB.body?.getReader();
      if (!readerA || !readerB) throw new Error("ACP event stream did not have a response body");
      const nextA = createEventReader(readerA);
      const nextB = createEventReader(readerB);
      expect(await nextEventWithin(nextA)).toMatchObject({
        type: "session_status",
        status: "active",
      });
      expect(await nextEventWithin(nextB)).toMatchObject({
        type: "session_status",
        status: "active",
      });

      const promptResponse = await fetch(`${fixture.origin}/api/acp/sessions/${sessionA}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Hold until shutdown" }),
      });
      expect(promptResponse.status).toBe(202);
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true);

      type RuntimeForTest = {
        child: { pid: number; once(event: "exit", listener: () => void): void };
        persistenceQueue: Promise<void>;
      };
      const runtimeMap = (sessions as unknown as { sessions: Map<string, RuntimeForTest> })
        .sessions;
      const runtimeA = runtimeMap.get(sessionA);
      const runtimeB = runtimeMap.get(sessionB);
      if (!runtimeA || !runtimeB) throw new Error("ACP session runtime was not retained");
      await Promise.all([runtimeA.persistenceQueue, runtimeB.persistenceQueue]);
      const { promise: persistenceGate, resolve: release } = Promise.withResolvers<void>();
      releasePersistence = release;
      runtimeA.persistenceQueue = persistenceGate;

      const shutdown = sessions.shutdown();
      expect(sessions.get(sessionA)?.status).toBe("stopping");
      expect(sessions.get(sessionB)?.status).toBe("active");

      const { promise: bExited, resolve: resolveBExited } = Promise.withResolvers<void>();
      runtimeB.child.once("exit", resolveBExited);
      process.kill(runtimeB.child.pid, "SIGKILL");
      await bExited;

      const terminalDeadline = Date.now() + 3_000;
      let terminalEvents: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      while (Date.now() < terminalDeadline) {
        terminalEvents = sessions.bufferedEvents(sessionB) ?? [];
        if (
          terminalEvents.some(
            (event) => event.type === "session_closed" || event.type === "session_error",
          )
        ) {
          break;
        }
        await delay(5);
      }
      const terminalIndex = terminalEvents.findIndex(
        (event) => event.type === "session_closed" || event.type === "session_error",
      );
      expect(terminalIndex).toBeGreaterThanOrEqual(0);
      expect(terminalEvents.slice(terminalIndex + 1)).not.toContainEqual(
        expect.objectContaining({ type: "session_status", status: "stopping" }),
      );

      release();
      releasePersistence = undefined;
      await shutdown;

      expect(sessions.get(sessionB)?.status).toBe("failed");
      const finalEvents = sessions.bufferedEvents(sessionB) ?? [];
      const finalTerminalIndex = finalEvents.findIndex(
        (event) => event.type === "session_closed" || event.type === "session_error",
      );
      expect(finalEvents.slice(finalTerminalIndex + 1)).not.toContainEqual(
        expect.objectContaining({ type: "session_status", status: "stopping" }),
      );
    } finally {
      releasePersistence?.();
      await readerA?.cancel().catch(() => undefined);
      await readerB?.cancel().catch(() => undefined);
      await sessions.shutdown();
    }
  }, 10_000);

  it("does not expose internal ACP start errors", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-session-error-"));
    temporaryRoots.push(root);
    setActiveProjectRoot(root);

    const harness: HarnessRuntimeConfig = {
      id: "9f2ac33d-5e1b-4b24-8e99-52ae06a5d170",
      label: "Test ACP",
      command: process.execPath,
      args: [],
      cwd: null,
      enabled: true,
      env: {},
    };
    const harnessRegistry: HarnessRegistryPort = {
      list: async () => [harness],
      create: async (input) => input,
      update: async (_id, input) => input,
      setEnabled: async (_id, enabled) => ({ ...harness, enabled }),
      remove: async () => true,
      getRuntimeConfig: async () => harness,
    };
    const sessions = {
      start: async () => {
        throw new Error("Internal ACP failure at /private/path: INTERNAL_ACP_START_SENTINEL");
      },
    } as unknown as AcpSessionManager;

    const fixtureServer = createServer((req, res) => {
      void handleAcpSessionRoutes(
        new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`),
        req,
        res,
        harnessRegistry,
        sessions,
      )
    })
    activeServers.add(fixtureServer)
    const port = await listenOnFetchSafePort(fixtureServer, "internal ACP start error test")
    const response = await fetch(`http://127.0.0.1:${port}/api/acp/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ harnessId: harness.id }),
    });

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      error: "ACP agent could not start safely",
    });
  });

  it("streams typed output and preserves the owner and process across disconnect and project switch", async () => {
    const fixture = await createFixture("stream");
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
    );
    const reader = eventsResponse.body?.getReader();
    try {
      expect(eventsResponse.status).toBe(200);
      expect(eventsResponse.headers.get("content-type")).toContain("text/event-stream");
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      expect(await nextEventWithin(nextEvent)).toMatchObject({
        seq: 0,
        type: "session_status",
        status: "active",
      });

      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Say hello" }),
        },
      );
      expect(promptResponse.status).toBe(202);
      const streamed = [
        await nextEventWithin(nextEvent),
        await nextEventWithin(nextEvent),
        await nextEventWithin(nextEvent),
        await nextEventWithin(nextEvent),
      ];
      expect(streamed.map((event) => event.type)).toEqual([
        "prompt_sent",
        "agent_message_chunk",
        "agent_message_chunk",
        "prompt_completed",
      ]);
      expect(streamed[0]).toMatchObject({ type: "prompt_sent", message: "Say hello" });
      expect(streamed[1]).toMatchObject({
        content: { type: "text", text: "Reply: " },
      });
      expect(streamed[2]).toMatchObject({
        content: { type: "text", text: "Say hello" },
      });
      expect(streamed.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
      expect(JSON.stringify(streamed)).not.toContain("FAKE_STDERR_DIAGNOSTIC");

      const capture = await readCapture(fixture.capturePath);
      expect(capture).toMatchObject({ cwd: fixture.projectRoot, prompt: "Say hello" });
      expect(Number.isInteger(capture.pid)).toBe(true);
      const pid = capture.pid;

      await reader.cancel();
      expect(isProcessTreeAlive(pid)).toBe(true);
      const projectSwitchResponse = await fetch(`${fixture.origin}/api/projects/open`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: fixture.otherProjectRoot }),
      });
      expect(projectSwitchResponse.status).toBe(200);
      await expect(projectSwitchResponse.json()).resolves.toMatchObject({
        activeProject: { path: fixture.otherProjectRoot },
      });
      const snapshotResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`,
      );
      expect(snapshotResponse.status).toBe(200);
      await expect(snapshotResponse.json()).resolves.toMatchObject({
        session: {
          id: sessionId,
          projectRoot: fixture.projectRoot,
          harnessLabel: "Test ACP",
          status: "active",
        },
      });
      expect(isProcessTreeAlive(pid)).toBe(true);
      const sessionsResponse = await fetch(`${fixture.origin}/api/acp/sessions`);
      await expect(sessionsResponse.json()).resolves.toMatchObject({
        sessions: [expect.objectContaining({ id: sessionId, projectRoot: fixture.projectRoot })],
      });

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      const replayReader = replayResponse.body?.getReader();
      try {
        if (!replayReader) throw new Error("ACP replay stream did not have a response body");
        const nextReplay = createEventReader(replayReader);
        const replayed = [
          await nextEventWithin(nextReplay),
          await nextEventWithin(nextReplay),
          await nextEventWithin(nextReplay),
          await nextEventWithin(nextReplay),
          await nextEventWithin(nextReplay),
        ];
        expect(replayed.map((event) => event.seq)).toEqual([0, 1, 2, 3, 4]);
        expect(replayed.map((event) => event.type)).toEqual([
          "session_status",
          "prompt_sent",
          "agent_message_chunk",
          "agent_message_chunk",
          "prompt_completed",
        ]);
      } finally {
        await replayReader?.cancel();
      }

      await stopChildAndCheckExit(fixture.getSessionManager(), pid);
      // The manager's active-child snapshot must not retain an exited process.
      expect(
        fixture
          .getSessionManager()
          .processChildren()
          .some((child) => child.pid === pid),
      ).toBe(false);
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);
  it("records the accepted user prompt before streamed assistant output", async () => {
    const fixture = await createFixture("stream");
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
    );
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Show my prompt" }),
        },
      );
      expect(promptResponse.status).toBe(202);
      const events = [
        await nextEventWithin(nextEvent),
        await nextEventWithin(nextEvent),
        await nextEventWithin(nextEvent),
      ];
      const pid = (await readCapture(fixture.capturePath)).pid;
      await stopChildAndCheckExit(fixture.getSessionManager(), pid);
      expect(events[0]).toMatchObject({ type: "prompt_sent", message: "Show my prompt" });
      expect(events[1].type).toBe("agent_message_chunk");
      expect(events[2].type).toBe("agent_message_chunk");
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("delivers cancellation output before the prompt-cancelled event", async () => {
    const fixture = await createFixture("cancel");
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
    );
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Hold until cancelled" }),
        },
      );
      expect(promptResponse.status).toBe(202);
      const promptSent = await nextEventWithin(nextEvent);
      expect(promptSent).toMatchObject({ type: "prompt_sent", message: "Hold until cancelled" });
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true);
      const cancelResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/cancel`,
        { method: "POST" },
      );
      expect(cancelResponse.status).toBe(202);
      const output = await nextEventWithin(nextEvent);
      const cancelled = await nextEventWithin(nextEvent);
      expect(output).toMatchObject({
        type: "agent_message_chunk",
        content: { type: "text", text: "Drained output" },
      });
      expect(cancelled).toMatchObject({ type: "prompt_cancelled" });
      expect(cancelled.seq).toBe(output.seq + 1);
      await expect(readCapture(fixture.capturePath)).resolves.toMatchObject({
        cwd: fixture.projectRoot,
        prompt: "Hold until cancelled",
        cancelReceived: true,
      });
      const snapshotResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`,
      );
      await expect(snapshotResponse.json()).resolves.toMatchObject({
        session: { status: "active", projectRoot: fixture.projectRoot },
      });
      const pid = (await readCapture(fixture.capturePath)).pid;
      expect(isProcessTreeAlive(pid)).toBe(true);
      await stopChildAndCheckExit(fixture.getSessionManager(), pid);
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("separates prompt rejection from partial assistant output and stderr diagnostics", async () => {
    const fixture = await createFixture("prompt-error");
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
    );
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Fail after partial output" }),
        },
      );
      expect(promptResponse.status).toBe(202);
      const promptSent = await nextEventWithin(nextEvent);
      const partial = await nextEventWithin(nextEvent);
      const error = await nextEventWithin(nextEvent);
      expect(promptSent).toMatchObject({
        type: "prompt_sent",
        message: "Fail after partial output",
      });
      expect(partial).toMatchObject({
        type: "agent_message_chunk",
        content: { type: "text", text: "Partial before failure" },
      });
      expect(error).toMatchObject({ type: "session_error", message: "Internal error" });
      expect(JSON.stringify([partial, error])).not.toContain("FAKE_STDERR_DIAGNOSTIC");
      const snapshotResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`,
      );
      await expect(snapshotResponse.json()).resolves.toMatchObject({
        session: { status: "active", projectRoot: fixture.projectRoot },
      });
      const pid = (await readCapture(fixture.capturePath)).pid;
      expect(isProcessTreeAlive(pid)).toBe(true);
      await stopChildAndCheckExit(fixture.getSessionManager(), pid);
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);
  it("keeps a permission request pending across SSE disconnect and forwards the selected option", async () => {
    const fixture = await createFixture("permission");
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
    );
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      expect(await nextEventWithin(nextEvent)).toMatchObject({
        type: "session_status",
        status: "active",
      });

      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Request permission to read a file" }),
        },
      );
      expect(promptResponse.status).toBe(202);
      expect(await nextEventWithin(nextEvent)).toMatchObject({
        type: "prompt_sent",
        message: "Request permission to read a file",
      });
      const permissionRequest = await nextEventWithin(nextEvent);
      expect(permissionRequest).toMatchObject({
        type: "permission_request",
        requestId: expect.any(String),
        title: "Read a protected file",
        toolCall: {
          toolCallId: "permission-tool-call",
          title: "Read a protected file",
          kind: "read",
          status: "pending",
          rawInput: { path: "secrets.txt" },
        },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
        ],
      });
      const requestId = permissionRequest.requestId as string;
      await waitForCapture(fixture.capturePath, (capture) => capture.permissionPending === true);

      await reader.cancel();
      await delay(100);
      const afterDisconnect = await readCapture(fixture.capturePath);
      expect(afterDisconnect.permissionPending).toBe(true);
      expect(afterDisconnect).not.toHaveProperty("permissionResponse");

      const decisionResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ optionId: "allow-once" }),
        },
      );
      expect(decisionResponse.status).toBe(202);

      const resolvedCapture = await waitForCapture(
        fixture.capturePath,
        (capture) => capture.permissionResponse !== undefined,
      );
      expect(resolvedCapture).toMatchObject({
        permissionPending: false,
        permissionResponse: {
          outcome: { outcome: "selected", optionId: "allow-once" },
        },
      });

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      try {
        if (!replayReader) throw new Error("ACP replay stream did not have a response body");
        const nextReplay = createEventReader(replayReader);
        const replayed = [];
        for (let index = 0; index < 6; index += 1) {
          replayed.push(await nextEventWithin(nextReplay));
        }
        expect(replayed.map((event) => event.type)).toEqual([
          "session_status",
          "prompt_sent",
          "permission_request",
          "permission_resolved",
          "tool_call_update",
          "prompt_completed",
        ]);
        expect(replayed[3]).toMatchObject({
          type: "permission_resolved",
          requestId,
        });
        expect(replayed[4]).toMatchObject({
          type: "tool_call_update",
          toolCallId: "permission-tool-call",
          status: "completed",
        });
        expect(replayed[5]).toMatchObject({
          type: "prompt_completed",
          stopReason: "end_turn",
        });
      } finally {
        await replayReader?.cancel();
      }
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("cancels an unanswered permission request after its bounded timeout", async () => {
    const permissionManager = new AcpSessionManager({ permissionTimeoutMs: 250 });
    const fixture = await createFixture("permission", permissionManager);
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
    );
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Wait for a permission decision" }),
        },
      );
      expect(promptResponse.status).toBe(202);
      expect(await nextEventWithin(nextEvent)).toMatchObject({ type: "prompt_sent" });
      const permissionRequest = await nextEventWithin(nextEvent);
      expect(permissionRequest).toMatchObject({ type: "permission_request" });
      await waitForCapture(fixture.capturePath, (capture) => capture.permissionPending === true);

      await reader.cancel();
      const resolvedCapture = await waitForCapture(
        fixture.capturePath,
        (capture) => capture.permissionResponse !== undefined,
      );
      expect(resolvedCapture).toMatchObject({
        permissionPending: false,
        permissionResponse: { outcome: { outcome: "cancelled" } },
      });

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      try {
        if (!replayReader) throw new Error("ACP replay stream did not have a response body");
        const nextReplay = createEventReader(replayReader);
        const replayed = [];
        for (let index = 0; index < 6; index += 1) {
          replayed.push(await nextEventWithin(nextReplay));
        }
        expect(replayed.map((event) => event.type)).toEqual([
          "session_status",
          "prompt_sent",
          "permission_request",
          "permission_resolved",
          "tool_call_update",
          "prompt_completed",
        ]);
        expect(replayed[4]).toMatchObject({
          type: "tool_call_update",
          toolCallId: "permission-tool-call",
          status: "failed",
        });
        expect(replayed[5]).toMatchObject({
          type: "prompt_completed",
          stopReason: "end_turn",
        });
      } finally {
        await replayReader?.cancel();
      }
    } finally {
      await reader?.cancel().catch(() => undefined);
      await permissionManager.shutdown();
    }
  }, 10_000);

  it("restores session metadata and prior events from project user data after restart", async () => {
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-user-data-"));
    temporaryRoots.push(userDataHome);
    process.env.XDG_DATA_HOME = userDataHome;

    const firstManager = new AcpSessionManager();
    const restartedManager = new AcpSessionManager();
    try {
      const fixture = await createFixture("stream", firstManager);
      const sessionId = await startSession(fixture.origin, fixture.harness.id);
      const eventsResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      const reader = eventsResponse.body?.getReader();
      try {
        expect(eventsResponse.status).toBe(200);
        if (!reader) throw new Error("ACP event stream did not have a response body");
        const nextEvent = createEventReader(reader);
        expect(await nextEventWithin(nextEvent)).toMatchObject({
          seq: 0,
          type: "session_status",
          status: "active",
        });

        const promptResponse = await fetch(
          `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message: "Say hello" }),
          },
        );
        expect(promptResponse.status).toBe(202);
        const promptedEvents = [
          await nextEventWithin(nextEvent),
          await nextEventWithin(nextEvent),
          await nextEventWithin(nextEvent),
          await nextEventWithin(nextEvent),
        ];
        expect(promptedEvents.map((event) => event.type)).toEqual([
          "prompt_sent",
          "agent_message_chunk",
          "agent_message_chunk",
          "prompt_completed",
        ]);
      } finally {
        await reader?.cancel();
      }

      await firstManager.shutdown();
      fixture.setSessionManager(restartedManager);
      setActiveProjectRoot(fixture.projectRoot);

      const sessionsResponse = await fetch(`${fixture.origin}/api/acp/sessions`);
      const sessionsPayload = (await sessionsResponse.json()) as {
        sessions: Array<Record<string, unknown>>;
      };
      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      let replayedEvents: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      let replayError: Record<string, unknown> | null = null;
      if (replayResponse.status === 200) {
        const replayReader = replayResponse.body?.getReader();
        try {
          if (!replayReader) throw new Error("ACP replay stream did not have a response body");
          const nextReplay = createEventReader(replayReader);
          replayedEvents = [await nextEventWithin(nextReplay), await nextEventWithin(nextReplay)];
        } finally {
          await replayReader?.cancel();
        }
      } else {
        replayError = (await replayResponse.json()) as Record<string, unknown>;
      }

      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const persistedContents = (await readFilesRecursively(projectDataDirectory)).join("\n");
      expect(sessionsResponse.status).toBe(200);
      expect({
        sessions: sessionsPayload.sessions,
        replayStatus: replayResponse.status,
        replayedEvents,
      }).toEqual({
        sessions: expect.arrayContaining([
          expect.objectContaining({
            id: sessionId,
            harnessId: fixture.harness.id,
            harnessLabel: "Test ACP",
            projectRoot: fixture.projectRoot,
          }),
        ]),
        replayStatus: 200,
        replayedEvents: expect.arrayContaining([
          expect.objectContaining({ seq: 0, type: "session_status", status: "active" }),
          expect.objectContaining({ seq: 1, type: "prompt_sent", message: "Say hello" }),
        ]),
      });
      expect(path.dirname(path.dirname(projectDataDirectory))).toBe(
        path.join(userDataHome, "bmad-ui"),
      );
      expect(persistedContents).toContain(sessionId);
      expect(persistedContents).toContain("prompt_sent");
      expect(persistedContents).toContain("Say hello");
      expect(await readdir(fixture.projectRoot)).toEqual([]);
    } finally {
      await Promise.all([firstManager.shutdown(), restartedManager.shutdown()]);
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 10_000);

  it("does not leak configured env secrets from child stderr into logs, state, or browser responses", async () => {
    const secret = "split-secret-value-ABC123";
    const fixture = await createFixture("stream", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
    );
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Trigger stderr diagnostics" }),
        },
      );
      expect(promptResponse.status).toBe(202);
      const promptSent = await nextEventWithin(nextEvent);
      expect(promptSent).toMatchObject({ type: "prompt_sent" });
      let promptCompleted: { seq: number; type: string; [key: string]: unknown } | undefined;
      while (true) {
        const streamedEvent = await nextEventWithin(nextEvent);
        if (streamedEvent.type === "prompt_completed") {
          promptCompleted = streamedEvent;
          break;
        }
        expect(["agent_message_chunk", "agent_thought_chunk"]).toContain(streamedEvent.type);
      }
      expect(promptCompleted).toMatchObject({ type: "prompt_completed" });
      await delay(100);

      const pid = (await readCapture(fixture.capturePath)).pid;
      process.kill(pid, "SIGKILL");
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const snapshotResponse = await fetch(
          `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`,
        );
        if (snapshotResponse.status === 200) {
          const payload = (await snapshotResponse.json()) as { session: { status: string } };
          if (payload.session.status === "failed") break;
        }
        await delay(25);
      }

      const snapshotResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`,
      );
      expect(snapshotResponse.status).toBe(200);
      const snapshot = (await snapshotResponse.json()) as {
        session: { status: string; lastError: string | null; stderrLogPath: string };
      };
      expect(snapshot.session.status).toBe("failed");
      expect(JSON.stringify(snapshot)).not.toContain(secret);
      if (snapshot.session.lastError !== null) {
        expect(snapshot.session.lastError).not.toContain(secret);
        if (snapshot.session.lastError.includes("FAKE_STDERR_DIAGNOSTIC")) {
          expect(snapshot.session.lastError).toContain("[REDACTED]");
        }
      }

      const persistedStderr = await readFile(snapshot.session.stderrLogPath, "utf8");
      expect(persistedStderr).not.toContain(secret);
      expect(persistedStderr).toContain("FAKE_STDERR_DIAGNOSTIC");
      expect(persistedStderr).toContain("[REDACTED]");

      const sessionDataDirectory = path.join(
        resolveProjectDataDirectory(fixture.projectRoot),
        "agents",
        "acp-sessions",
        sessionId,
      );
      const persistedEventDeadline = Date.now() + 3_000;
      let persistedEvents = "";
      while (Date.now() < persistedEventDeadline) {
        persistedEvents = (await readFilesRecursively(sessionDataDirectory)).join("\n");
        if (persistedEvents.includes("session_error")) break;
        await delay(25);
      }
      expect(persistedEvents).not.toContain(secret);
      expect(persistedEvents).toContain("session_error");
      if (persistedEvents.includes("FAKE_STDERR_DIAGNOSTIC")) {
        expect(persistedEvents).toContain("[REDACTED]");
      }

      const streamedAfterKill: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      while (true) {
        try {
          const streamedEvent = await nextEventWithin(nextEvent);
          streamedAfterKill.push(streamedEvent);
          if (streamedEvent.type === "session_closed") break;
        } catch (error) {
          if (!(
            error instanceof Error &&
            error.message === "ACP event stream ended before the expected event arrived"
          )) {
            throw error;
          }
          break;
        }
      }
      expect(JSON.stringify(streamedAfterKill)).not.toContain(secret);

      const allPersisted = await readFilesRecursively(path.dirname(snapshot.session.stderrLogPath));
      for (const content of allPersisted) {
        expect(content).not.toContain(secret);
      }
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("redacts configured env secrets from streamed ACP messages and persisted events", async () => {
    const secret = "split-secret-value-ABC123";
    const fixture = await createFixture("stream", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const createResponse = await fetch(`${fixture.origin}/api/acp/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ harnessId: fixture.harness.id }),
    });
    expect(createResponse.status).toBe(201);
    const created = (await createResponse.json()) as {
      sessionId: string;
      session: { agentSessionId: string | null };
    };
    expect(JSON.stringify(created)).not.toContain(secret);
    expect(created.session.agentSessionId).toBe("[REDACTED]");
    const sessionId = created.sessionId;
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;

    const snapshotResponse = await fetch(sessionUrl);
    expect(snapshotResponse.status).toBe(200);
    const snapshot = (await snapshotResponse.json()) as {
      session: { agentSessionId: string | null; status: string };
    };
    expect(JSON.stringify(snapshot)).not.toContain(secret);
    expect(snapshot.session.agentSessionId).toBe("[REDACTED]");

    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Trigger secret chunks" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      const chunks: Array<{ seq: number; type: string; content?: { type: string; text: string } }> =
        [];
      let promptCompletedSeq = -1;
      while (true) {
        const streamedEvent = await nextEventWithin(nextEvent);
        if (streamedEvent.type === "prompt_completed") {
          promptCompletedSeq = streamedEvent.seq;
          break;
        }
        if (streamedEvent.type === "agent_message_chunk") chunks.push(streamedEvent as never);
      }
      const midpoint = Math.ceil(secret.length / 2);
      const aggregate = chunks.map((chunk) => chunk.content?.text ?? "").join("");
      expect(aggregate).not.toContain(secret);
      expect(aggregate).not.toContain(secret.slice(0, midpoint));
      expect(aggregate).not.toContain(secret.slice(midpoint));
      expect(aggregate).toContain("[REDACTED]");

      const replayResponse = await fetch(`${sessionUrl}/events`);
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      try {
        if (!replayReader) throw new Error("ACP replay stream did not have a response body");
        const nextReplay = createEventReader(replayReader);
        const replayed: Array<{
          seq: number;
          type: string;
          content?: { type: string; text: string };
        }> = [];
        while (true) {
          const replayedEvent = await nextEventWithin(nextReplay);
          replayed.push(replayedEvent as never);
          if (replayedEvent.seq === promptCompletedSeq) break;
        }
        const replayedText = JSON.stringify(replayed);
        expect(replayedText).not.toContain(secret);
        const replayedAggregate = replayed
          .filter((event) => event.type === "agent_message_chunk")
          .map((chunk) => chunk.content?.text ?? "")
          .join("");
        const replayedMidpoint = Math.ceil(secret.length / 2);
        expect(replayedAggregate).toContain("[REDACTED]");
        expect(replayedAggregate).not.toContain(secret);
        expect(replayedAggregate).not.toContain(secret.slice(0, replayedMidpoint));
        expect(replayedAggregate).not.toContain(secret.slice(replayedMidpoint));
      } finally {
        await replayReader?.cancel().catch(() => undefined);
      }

      const pid = (await readCapture(fixture.capturePath)).pid;
      await stopChildAndCheckExit(fixture.getSessionManager(), pid);

      const sessionDataDirectory = path.join(
        resolveProjectDataDirectory(fixture.projectRoot),
        "agents",
        "acp-sessions",
        sessionId,
      );
      const persistedEvents = (await readFilesRecursively(sessionDataDirectory)).join("\n");
      const persistedMidpoint = Math.ceil(secret.length / 2);
      expect(persistedEvents).not.toContain(secret);
      expect(persistedEvents).not.toContain(secret.slice(0, persistedMidpoint));
      expect(persistedEvents).not.toContain(secret.slice(persistedMidpoint));
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("redacts configured env secrets from session option metadata and config updates", async () => {
    const secret = "split-secret-value-ABC123";
    const fixture = await createFixture("session-options", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;

    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const availableCommandsEvent = await nextEventWithin(nextEvent);
      expect(JSON.stringify(availableCommandsEvent)).not.toContain(secret);
      expect(
        (availableCommandsEvent as { availableCommands: Array<{ description: string }> })
          .availableCommands[0].description,
      ).toBe("[REDACTED]:review");

      const snapshotResponse = await fetch(sessionUrl);
      expect(snapshotResponse.status).toBe(200);
      const snapshot = (await snapshotResponse.json()) as {
        session: {
          agentSessionId: string | null;
          configOptions: Array<{ id: string; currentValue: string }>;
        };
      };
      expect(JSON.stringify(snapshot)).not.toContain(secret);
      expect(snapshot.session.agentSessionId).toContain("[REDACTED]");
      expect(
        snapshot.session.configOptions.find((option) => option.id === "model")?.currentValue,
      ).toMatch(/^acph_[0-9a-f]{32}$/);

      const configResponse = await fetch(`${sessionUrl}/config-option`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configId: "model", value: "model-b" }),
      });
      expect(configResponse.status).toBe(202);
      const configEvent = await nextEventWithin(nextEvent);
      const configEventSeq = configEvent.seq;
      expect(JSON.stringify(configEvent)).not.toContain(secret);
      expect(
        (
          configEvent as { configOptions: Array<{ id: string; currentValue: string }> }
        ).configOptions.find((option) => option.id === "model")?.currentValue,
      ).toMatch(/^acph_[0-9a-f]{32}$/);

      const updatedSnapshot = (await (await fetch(sessionUrl)).json()) as {
        session: { configOptions: Array<{ id: string; currentValue: string }> };
      };
      expect(
        updatedSnapshot.session.configOptions.find((option) => option.id === "model")?.currentValue,
      ).toMatch(/^acph_[0-9a-f]{32}$/);
      const configReplayResponse = await fetch(`${sessionUrl}/events`);
      expect(configReplayResponse.status).toBe(200);
      const configReplayReader = configReplayResponse.body?.getReader();
      try {
        if (!configReplayReader) throw new Error("ACP replay stream did not have a response body");
        const nextConfigReplay = createEventReader(configReplayReader);
        const configReplayed: Array<{ seq: number; type: string }> = [];
        while (true) {
          const replayedEvent = await nextEventWithin(nextConfigReplay);
          configReplayed.push(replayedEvent as never);
          if (replayedEvent.seq === configEventSeq) break;
        }
        expect(JSON.stringify(configReplayed)).not.toContain(secret);
        expect(JSON.stringify(configReplayed)).toMatch(/acph_[0-9a-f]{32}/);
      } finally {
        await configReplayReader?.cancel().catch(() => undefined);
      }

      const pid = (await readCapture(fixture.capturePath)).pid;
      await stopChildAndCheckExit(fixture.getSessionManager(), pid);
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("redacts configured env secrets from permission payloads and persisted events", async () => {
    const secret = "split-secret-value-ABC123";
    const firstHalf = secret.slice(0, Math.ceil(secret.length / 2));
    const fixture = await createFixture("permission", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;

    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Request permission" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      const permissionRequest = await nextEventWithin(nextEvent);
      const permissionRequestSeq = permissionRequest.seq;
      expect(JSON.stringify(permissionRequest)).not.toContain(secret);
      expect((permissionRequest as { title: string }).title).toBe("[REDACTED]");
      expect(
        (permissionRequest as { toolCall: { title: string; rawInput: { path: string } } }).toolCall
          .title,
      ).toBe("[REDACTED]");
      const permissionRawInput = (
        permissionRequest as { toolCall: { rawInput: Record<string, unknown> } }
      ).toolCall.rawInput;
      expect(JSON.stringify(permissionRawInput)).not.toContain(secret);
      expect(Object.keys(permissionRawInput)).toContain("[REDACTED]");
      expect(permissionRawInput["[REDACTED]"]).toBe("[REDACTED]");
      expect(Object.keys(permissionRawInput)).toContain("prefix-[REDACTED]");
      expect(permissionRawInput["prefix-[REDACTED]"]).toBe("harmless");
      expect(JSON.stringify(permissionRawInput)).not.toContain(firstHalf);
      const permissionReplayResponse = await fetch(`${sessionUrl}/events`);
      expect(permissionReplayResponse.status).toBe(200);
      const permissionReplayReader = permissionReplayResponse.body?.getReader();
      try {
        if (!permissionReplayReader)
          throw new Error("ACP replay stream did not have a response body");
        const nextPermissionReplay = createEventReader(permissionReplayReader);
        const permissionReplayed: Array<{ seq: number; type: string }> = [];
        while (true) {
          const replayedEvent = await nextEventWithin(nextPermissionReplay);
          permissionReplayed.push(replayedEvent as never);
          if (replayedEvent.seq === permissionRequestSeq) break;
        }
        expect(JSON.stringify(permissionReplayed)).not.toContain(secret);
        expect(JSON.stringify(permissionReplayed)).toContain("[REDACTED]");
      } finally {
        await permissionReplayReader?.cancel().catch(() => undefined);
      }

      const requestId = (permissionRequest as { requestId: string }).requestId;
      const permissionPendingCapture = await waitForCapture(
        fixture.capturePath,
        (capture) => capture.permissionPending === true,
      );
      const decisionResponse = await fetch(
        `${sessionUrl}/permissions/${encodeURIComponent(requestId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ optionId: "allow-once" }),
        },
      );
      expect(decisionResponse.status).toBe(202);

      const pid = permissionPendingCapture.pid;
      await stopChildAndCheckExit(fixture.getSessionManager(), pid);

      const sessionDataDirectory = path.join(
        resolveProjectDataDirectory(fixture.projectRoot),
        "agents",
        "acp-sessions",
        sessionId,
      );
      const persistedEvents = (await readFilesRecursively(sessionDataDirectory)).join("\n");
      expect(persistedEvents).not.toContain(secret);
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);
  it("preserves v1 plan update type when a secret overlaps its suffix", async () => {
    const secret = "an-secret-ABC123";
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-user-data-"));
    temporaryRoots.push(userDataHome);
    process.env.XDG_DATA_HOME = userDataHome;

    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    try {
      const fixture = await createFixture("stream", manager, undefined, {
        BMAD_UI_TEST_SECRET: secret,
      });
      const legacySessionId = "33333333-4444-5555-6666-777777777777";
      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const sessionDirectory = path.join(
        projectDataDirectory,
        "agents",
        "acp-sessions",
        legacySessionId,
      );
      await mkdir(sessionDirectory, { recursive: true });
      const legacyState = {
        id: legacySessionId,
        harnessId: fixture.harness.id,
        harnessLabel: "Test ACP",
        projectRoot: fixture.projectRoot,
        status: "closed",
        createdAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        agentSessionId: secret,
        lastError: secret,
        stderrLogPath: path.join(
          projectDataDirectory,
          "agents",
          "logs",
          `acp-${legacySessionId}.stderr.log`,
        ),
      };
      await writeFile(
        path.join(sessionDirectory, "session.json"),
        `${JSON.stringify(legacyState)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      const planEvent = {
        seq: 0,
        type: "plan",
        entries: [{ content: "Inspect the project", priority: "high", status: "in_progress" }],
      };
      const eventsPath = path.join(sessionDirectory, "events.jsonl");
      const originalEvents = `${JSON.stringify(planEvent)}\n`;
      await writeFile(eventsPath, originalEvents, { encoding: "utf8", mode: 0o600 });

      const sessionResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(legacySessionId)}`,
      );
      expect(sessionResponse.status).toBe(200);

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(legacySessionId)}/events`,
      );
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      try {
        const replayedEvent = await nextEventWithin(createEventReader(replayReader));
        expect(replayedEvent.type).toBe("plan");
        expect(replayedEvent.entries).toEqual(planEvent.entries);
        expect(JSON.stringify(replayedEvent)).not.toContain(secret);
      } finally {
        await replayReader.cancel().catch(() => undefined);
      }
      expect(await readFile(eventsPath, "utf8")).toBe(originalEvents);
    } finally {
      process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 10_000);

  it("redacts configured env secrets from legacy persisted session state and replayed events", async () => {
    const secret = "split-secret-value-ABC123";
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-user-data-"));
    temporaryRoots.push(userDataHome);
    process.env.XDG_DATA_HOME = userDataHome;

    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    try {
      const fixture = await createFixture("stream", manager, undefined, {
        BMAD_UI_TEST_SECRET: secret,
      });
      setActiveProjectRoot(fixture.projectRoot);

      const legacySessionId = "11111111-2222-3333-4444-555555555555";
      const unknownHarnessSessionId = "22222222-3333-4444-5555-666666666666";
      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const validSessionDirectory = path.join(
        projectDataDirectory,
        "agents",
        "acp-sessions",
        legacySessionId,
      );
      const unknownSessionDirectory = path.join(
        projectDataDirectory,
        "agents",
        "acp-sessions",
        unknownHarnessSessionId,
      );
      await mkdir(validSessionDirectory, { recursive: true });
      await mkdir(unknownSessionDirectory, { recursive: true });

      const legacyState = {
        id: legacySessionId,
        harnessId: fixture.harness.id,
        harnessLabel: "Test ACP",
        projectRoot: fixture.projectRoot,
        status: "closed",
        createdAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        agentSessionId: secret,
        lastError: secret,
        stderrLogPath: path.join(
          projectDataDirectory,
          "agents",
          "logs",
          `acp-${legacySessionId}.stderr.log`,
        ),
      };
      await writeFile(
        path.join(validSessionDirectory, "session.json"),
        `${JSON.stringify(legacyState)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      const legacyEvents = [
        { seq: 0, type: "session_status", status: "active", message: secret },
        { seq: 1, type: "prompt_sent", message: secret },
        {
          seq: 2,
          type: "agent_message_chunk",
          content: { type: "text", text: "before split-sec" },
        },
        { seq: 3, type: "session_status", status: "stopping" },
        { seq: 4, type: "prompt_cancelled" },
        { seq: 5, type: "session_closed" },
        {
          seq: 6,
          type: "agent_thought_chunk",
          content: { type: "text", text: "thinking" },
        },
        {
          seq: 7,
          type: "agent_message_chunk",
          content: { type: "text", text: "ret-value-ABC123 after" },
        },
      ];
      await writeFile(
        path.join(validSessionDirectory, "events.jsonl"),
        `${legacyEvents.map((event) => JSON.stringify(event)).join("\n")}\n`,
        { encoding: "utf8", mode: 0o600 },
      );

      const unknownHarnessState = {
        id: unknownHarnessSessionId,
        harnessId: "00000000-0000-0000-0000-000000000000",
        harnessLabel: "Missing ACP",
        projectRoot: fixture.projectRoot,
        status: "closed",
        createdAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        agentSessionId: secret,
        lastError: secret,
        stderrLogPath: path.join(
          projectDataDirectory,
          "agents",
          "logs",
          `acp-${unknownHarnessSessionId}.stderr.log`,
        ),
      };
      await writeFile(
        path.join(unknownSessionDirectory, "session.json"),
        `${JSON.stringify(unknownHarnessState)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      const unknownHarnessEvents = [
        { seq: 0, type: "session_status", status: "active", message: secret },
      ];
      await writeFile(
        path.join(unknownSessionDirectory, "events.jsonl"),
        `${unknownHarnessEvents.map((event) => JSON.stringify(event)).join("\n")}\n`,
        { encoding: "utf8", mode: 0o600 },
      );

      const validSessionPath = path.join(validSessionDirectory, "session.json");
      const validEventsPath = path.join(validSessionDirectory, "events.jsonl");
      const unknownSessionPath = path.join(unknownSessionDirectory, "session.json");
      const unknownEventsPath = path.join(unknownSessionDirectory, "events.jsonl");
      const originalValidSession = await readFile(validSessionPath, "utf8");
      const originalValidEvents = await readFile(validEventsPath, "utf8");
      const originalUnknownSession = await readFile(unknownSessionPath, "utf8");
      const originalUnknownEvents = await readFile(unknownEventsPath, "utf8");

      const sessionResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(legacySessionId)}`,
      );
      const sessionPayload = (await sessionResponse.json()) as { session: Record<string, unknown> };
      expect(sessionResponse.status).toBe(200);
      expect(JSON.stringify(sessionPayload.session)).not.toContain(secret);
      expect(JSON.stringify(sessionPayload.session)).toContain("[REDACTED]");

      const unknownSessionResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(unknownHarnessSessionId)}`,
      );
      const unknownSessionBody = await unknownSessionResponse.text();
      expect(unknownSessionResponse.status).toBe(404);
      expect(unknownSessionBody).not.toContain(secret);

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(legacySessionId)}/events`,
      );
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      const nextReplay = createEventReader(replayReader);
      const replayedEvents: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      try {
        while (true) {
          replayedEvents.push(await nextEventWithin(nextReplay));
        }
      } catch (error) {
        if (!(
          error instanceof Error &&
          error.message === "ACP event stream ended before the expected event arrived"
        )) {
          throw error;
        }
      } finally {
        await replayReader.cancel().catch(() => undefined);
      }
      const replayedMessageText = replayedEvents
        .filter((event) => event.type === "agent_message_chunk")
        .map((event) => {
          const content = event.content;
          if (content && typeof content === "object" && !Array.isArray(content)) {
            const text = (content as Record<string, unknown>).text;
            if (typeof text === "string") return text;
          }
          return "";
        })
        .join("");
      const replayedThoughtText = replayedEvents
        .filter((event) => event.type === "agent_thought_chunk")
        .map((event) => {
          const content = event.content;
          if (content && typeof content === "object" && !Array.isArray(content)) {
            const text = (content as Record<string, unknown>).text;
            if (typeof text === "string") return text;
          }
          return "";
        })
        .join("");
      expect(replayedMessageText).not.toContain(secret);
      expect(replayedMessageText).not.toContain("split-sec");
      expect(replayedMessageText).not.toContain("ret-value-ABC123");
      expect(replayedMessageText).toContain("[REDACTED]");
      const serializedReplayedEvents = JSON.stringify(replayedEvents);
      expect(serializedReplayedEvents).not.toContain(secret);
      expect(serializedReplayedEvents).not.toContain("split-sec");
      expect(serializedReplayedEvents).not.toContain("ret-value-ABC123");
      expect(serializedReplayedEvents).toContain("[REDACTED]");
      expect(replayedThoughtText).not.toContain(secret);
      expect(await readFile(validSessionPath, "utf8")).toBe(originalValidSession);
      expect(await readFile(validEventsPath, "utf8")).toBe(originalValidEvents);
      expect(await readFile(unknownSessionPath, "utf8")).toBe(originalUnknownSession);
      expect(await readFile(unknownEventsPath, "utf8")).toBe(originalUnknownEvents);

      await manager.shutdown();
    } finally {
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 10_000);

  it("does not skip secret-prefix redaction for handle-shaped text", async () => {
    const secret = "acph_0123456789abcdef0123456789abcdef-private-token";
    const handleShapedPrefix = "acph_0123456789abcdef0123456789abcdef";
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-user-data-"));
    temporaryRoots.push(userDataHome);
    process.env.XDG_DATA_HOME = userDataHome;

    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    try {
      const fixture = await createFixture("stream", manager, undefined, {
        BMAD_UI_TEST_SECRET: secret,
      });
      setActiveProjectRoot(fixture.projectRoot);
      const sessionId = "66666666-7777-8888-9999-000000000000";
      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const sessionDirectory = path.join(projectDataDirectory, "agents", "acp-sessions", sessionId);
      await mkdir(sessionDirectory, { recursive: true });
      const legacyState = {
        id: sessionId,
        harnessId: fixture.harness.id,
        harnessLabel: "Test ACP",
        projectRoot: fixture.projectRoot,
        status: "closed",
        createdAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        agentSessionId: null,
        lastError: null,
        stderrLogPath: path.join(
          projectDataDirectory,
          "agents",
          "logs",
          `acp-${sessionId}.stderr.log`,
        ),
      };
      await writeFile(
        path.join(sessionDirectory, "session.json"),
        `${JSON.stringify(legacyState)}\n`,
      );
      const eventsPath = path.join(sessionDirectory, "events.jsonl");
      const originalEvents =
        [
          {
            seq: 0,
            type: "agent_message_chunk",
            content: { type: "text", text: handleShapedPrefix },
          },
          {
            seq: 1,
            type: "plan",
            entries: [{ content: handleShapedPrefix }],
          },
        ]
          .map((event) => JSON.stringify(event))
          .join("\n") + "\n";
      await writeFile(eventsPath, originalEvents);

      const sessionResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`,
      );
      expect(sessionResponse.status).toBe(200);
      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      const readReplayEvent = createEventReader(replayReader);
      try {
        const replayed = await nextEventWithin(readReplayEvent);
        const replayedText = (replayed.content as { text?: string } | undefined)?.text ?? "";
        expect(replayed.type).toBe("agent_message_chunk");
        expect(replayedText).not.toContain(handleShapedPrefix);
        expect(replayedText).not.toContain(secret);
        expect(replayedText).toContain("[REDACTED]");

        const replayedPlan = await nextEventWithin(readReplayEvent);
        expect(replayedPlan.type).toBe("plan");
        const planContent =
          (replayedPlan.entries as { content?: string }[] | undefined)?.[0]?.content ?? "";
        expect(planContent).not.toContain(handleShapedPrefix);
        expect(planContent).not.toContain(secret);
        expect(planContent).toContain("[REDACTED]");
        expect(await readFile(eventsPath, "utf8")).toBe(originalEvents);
      } finally {
        await replayReader.cancel().catch(() => undefined);
      }
    } finally {
      await manager.shutdown();
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 10_000);

  it("preserves structural fields while redacting a legacy replay event", async () => {
    const secret = "deployment-secret-ABC123";
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-user-data-"));
    temporaryRoots.push(userDataHome);
    process.env.XDG_DATA_HOME = userDataHome;

    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    try {
      const fixture = await createFixture("stream", manager, undefined, {
        BMAD_UI_TEST_SECRET: secret,
      });
      const sessionId = "55555555-6666-7777-8888-999999999999";
      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const sessionDirectory = path.join(projectDataDirectory, "agents", "acp-sessions", sessionId);
      await mkdir(sessionDirectory, { recursive: true });
      const legacyState = {
        id: sessionId,
        harnessId: fixture.harness.id,
        harnessLabel: "Test ACP",
        projectRoot: fixture.projectRoot,
        status: "closed",
        createdAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        agentSessionId: null,
        lastError: null,
        stderrLogPath: path.join(
          projectDataDirectory,
          "agents",
          "logs",
          `acp-${sessionId}.stderr.log`,
        ),
      };
      await writeFile(
        path.join(sessionDirectory, "session.json"),
        `${JSON.stringify(legacyState)}\n`,
      );
      await writeFile(
        path.join(sessionDirectory, "events.jsonl"),
        `${JSON.stringify({
          seq: 0,
          type: "session_status",
          status: "active",
          code: 0,
          signal: null,
          message: secret,
        })}\n`,
      );

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      const nextReplay = createEventReader(replayReader);
      const replayed = await nextEventWithin(nextReplay);
      expect(replayed).toMatchObject({
        type: "session_status",
        status: "active",
        code: 0,
        signal: null,
      });
      expect(JSON.stringify(replayed)).not.toContain(secret);
      expect(JSON.stringify(replayed)).not.toContain("deployment");
      await replayReader.cancel().catch(() => undefined);
      await manager.shutdown();
    } finally {
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 10_000);

  it("preserves v1 tool_call update type when a secret overlaps its suffix", async () => {
    const secret = "call-secret-ABC123";
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-user-data-"));
    temporaryRoots.push(userDataHome);
    process.env.XDG_DATA_HOME = userDataHome;

    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    try {
      const fixture = await createFixture("stream", manager, undefined, {
        BMAD_UI_TEST_SECRET: secret,
      });
      const sessionId = "88888888-9999-aaaa-bbbb-cccccccccccc";
      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const sessionDirectory = path.join(projectDataDirectory, "agents", "acp-sessions", sessionId);
      await mkdir(sessionDirectory, { recursive: true });
      const legacyState = {
        id: sessionId,
        harnessId: fixture.harness.id,
        harnessLabel: "Test ACP",
        projectRoot: fixture.projectRoot,
        status: "closed",
        createdAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        agentSessionId: null,
        lastError: null,
        stderrLogPath: path.join(
          projectDataDirectory,
          "agents",
          "logs",
          `acp-${sessionId}.stderr.log`,
        ),
      };
      const legacyEvent = {
        seq: 0,
        type: "tool_call",
        toolCallId: "tool-123",
        title: "Read a file",
        status: "in_progress",
      };
      const sessionPath = path.join(sessionDirectory, "session.json");
      const eventsPath = path.join(sessionDirectory, "events.jsonl");
      const originalSession = `${JSON.stringify(legacyState)}\n`;
      const originalEvents = `${JSON.stringify(legacyEvent)}\n`;
      await writeFile(sessionPath, originalSession, { encoding: "utf8", mode: 0o600 });
      await writeFile(eventsPath, originalEvents, { encoding: "utf8", mode: 0o600 });

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      let replayed: Record<string, unknown>;
      try {
        replayed = await nextEventWithin(createEventReader(replayReader));
      } finally {
        await replayReader.cancel().catch(() => undefined);
      }

      expect(replayed.type).toBe("tool_call");
      expect(JSON.stringify(replayed)).not.toContain(secret);
      expect(await readFile(sessionPath, "utf8")).toBe(originalSession);
      expect(await readFile(eventsPath, "utf8")).toBe(originalEvents);
      await manager.shutdown();
    } finally {
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 10_000);

  it("preserves subagent cancel capability keys when the secret equals cancel", async () => {
    const secret = "cancel";
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-user-data-"));
    temporaryRoots.push(userDataHome);
    process.env.XDG_DATA_HOME = userDataHome;

    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    try {
      const fixture = await createFixture("stream", manager, undefined, {
        BMAD_UI_TEST_SECRET: secret,
      });
      const sessionId = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const sessionDirectory = path.join(projectDataDirectory, "agents", "acp-sessions", sessionId);
      await mkdir(sessionDirectory, { recursive: true });
      const legacyState = {
        id: sessionId,
        harnessId: fixture.harness.id,
        harnessLabel: "Test ACP",
        projectRoot: fixture.projectRoot,
        status: "closed",
        createdAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        agentSessionId: null,
        lastError: null,
        stderrLogPath: path.join(
          projectDataDirectory,
          "agents",
          "logs",
          `acp-${sessionId}.stderr.log`,
        ),
      };
      const legacyEvent = {
        seq: 0,
        type: "subagent_update",
        capabilities: { cancel: {} },
        message: secret,
      };
      const sessionPath = path.join(sessionDirectory, "session.json");
      const eventsPath = path.join(sessionDirectory, "events.jsonl");
      const originalSession = `${JSON.stringify(legacyState)}\n`;
      const originalEvents = `${JSON.stringify(legacyEvent)}\n`;
      await writeFile(sessionPath, originalSession, { encoding: "utf8", mode: 0o600 });
      await writeFile(eventsPath, originalEvents, { encoding: "utf8", mode: 0o600 });

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      let replayed: Record<string, unknown>;
      try {
        replayed = await nextEventWithin(createEventReader(replayReader));
        expect(replayed.message).toBe("[REDACTED]");
      } finally {
        await replayReader.cancel().catch(() => undefined);
      }

      expect(await readFile(sessionPath, "utf8")).toBe(originalSession);
      expect(await readFile(eventsPath, "utf8")).toBe(originalEvents);
      expect(replayed).toMatchObject({
        type: "subagent_update",
        capabilities: { cancel: {} },
      });
      expect((replayed.capabilities as Record<string, unknown>).cancel).toEqual({});
      await manager.shutdown();
    } finally {
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 10_000);

  it("preserves available command hint keys when the secret equals hint", async () => {
    const secret = "hint";
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-user-data-"));
    temporaryRoots.push(userDataHome);
    process.env.XDG_DATA_HOME = userDataHome;

    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    try {
      const fixture = await createFixture("stream", manager, undefined, {
        BMAD_UI_TEST_SECRET: secret,
      });
      const sessionId = "66666666-7777-8888-9999-aaaaaaaaaaaa";
      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const sessionDirectory = path.join(projectDataDirectory, "agents", "acp-sessions", sessionId);
      await mkdir(sessionDirectory, { recursive: true });
      const legacyState = {
        id: sessionId,
        harnessId: fixture.harness.id,
        harnessLabel: "Test ACP",
        projectRoot: fixture.projectRoot,
        status: "closed",
        createdAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        agentSessionId: null,
        lastError: null,
        stderrLogPath: path.join(
          projectDataDirectory,
          "agents",
          "logs",
          `acp-${sessionId}.stderr.log`,
        ),
      };
      const legacyEvents = [
        {
          seq: 0,
          type: "available_commands_update",
          availableCommands: [
            {
              name: "open_workspace",
              description: "Open the current workspace",
              input: { hint: "Enter the workspace" },
            },
          ],
        },
      ];
      const sessionPath = path.join(sessionDirectory, "session.json");
      const eventsPath = path.join(sessionDirectory, "events.jsonl");
      await writeFile(sessionPath, `${JSON.stringify(legacyState)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await writeFile(
        eventsPath,
        `${legacyEvents.map((event) => JSON.stringify(event)).join("\n")}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      const originalSession = await readFile(sessionPath, "utf8");
      const originalEvents = await readFile(eventsPath, "utf8");

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      try {
        const replayed = await nextEventWithin(createEventReader(replayReader));
        expect(replayed).toMatchObject({
          type: "available_commands_update",
          availableCommands: [
            {
              name: "open_workspace",
              description: "Open the current workspace",
              input: { hint: "Enter the workspace" },
            },
          ],
        });
        expect(
          (replayed.availableCommands as Array<{ input: Record<string, unknown> }>)[0]?.input,
        ).toEqual({ hint: "Enter the workspace" });
        const valueStrings = (value: unknown): string[] => {
          if (typeof value === "string") return [value];
          if (Array.isArray(value)) return value.flatMap(valueStrings);
          if (value !== null && typeof value === "object") {
            return Object.values(value).flatMap(valueStrings);
          }
          return [];
        };
        expect(valueStrings(replayed)).not.toContain(secret);
      } finally {
        await replayReader.cancel().catch(() => undefined);
      }

      expect(await readFile(sessionPath, "utf8")).toBe(originalSession);
      expect(await readFile(eventsPath, "utf8")).toBe(originalEvents);
      await manager.shutdown();
    } finally {
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 10_000);

  it("does not restore legacy sessions when a secret collides with restoreOnRestart", async () => {
    const secret = "artificial-secret-ABC123";
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-user-data-"));
    temporaryRoots.push(userDataHome);
    process.env.XDG_DATA_HOME = userDataHome;

    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    try {
      const fixture = await createFixture("stream", manager, undefined, {
        BMAD_UI_TEST_SECRET: secret,
      });
      const sessionId = "66666666-7777-8888-9999-aaaaaaaaaaaa";
      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const sessionDirectory = path.join(projectDataDirectory, "agents", "acp-sessions", sessionId);
      await mkdir(sessionDirectory, { recursive: true });
      const legacyState = {
        id: sessionId,
        harnessId: fixture.harness.id,
        harnessLabel: "Test ACP",
        projectRoot: fixture.projectRoot,
        status: "closed",
        restoreOnRestart: false,
        createdAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        agentSessionId: null,
        lastError: null,
        stderrLogPath: path.join(
          projectDataDirectory,
          "agents",
          "logs",
          `acp-${sessionId}.stderr.log`,
        ),
      };
      const sessionPath = path.join(sessionDirectory, "session.json");
      const originalSession = `${JSON.stringify(legacyState)}\n`;
      await writeFile(sessionPath, originalSession);
      expect(await readFile(sessionPath, "utf8")).toBe(originalSession);
      expect(JSON.parse(await readFile(sessionPath, "utf8"))).toMatchObject({
        id: sessionId,
        restoreOnRestart: false,
      });
      await writeFile(path.join(sessionDirectory, "events.jsonl"), "");

      const listResponse = await fetch(`${fixture.origin}/api/acp/sessions`);
      const listPayload = (await listResponse.json()) as { sessions: Array<{ id: string }> };
      expect(listResponse.status).toBe(200);
      expect(listPayload.sessions.map((session) => session.id)).not.toContain(sessionId);

      const getResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`,
      );
      expect(getResponse.status).toBe(404);
      await manager.shutdown();
    } finally {
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 10_000);

  it("keeps shutdown carry redacted when a secret prefix collides with stopping", async () => {
    const secret = "ingress-secret-ABC123";
    const firstHalf = secret.slice(0, 3);
    const secondHalf = secret.slice(3);
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-user-data-"));
    temporaryRoots.push(userDataHome);
    process.env.XDG_DATA_HOME = userDataHome;

    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    try {
      const fixture = await createFixture("stream", manager, undefined, {
        BMAD_UI_TEST_SECRET: secret,
      });
      const sessionId = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const sessionDirectory = path.join(projectDataDirectory, "agents", "acp-sessions", sessionId);
      await mkdir(sessionDirectory, { recursive: true });
      const legacyState = {
        id: sessionId,
        harnessId: fixture.harness.id,
        harnessLabel: "Test ACP",
        projectRoot: fixture.projectRoot,
        status: "closed",
        createdAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        agentSessionId: null,
        lastError: null,
        stderrLogPath: path.join(
          projectDataDirectory,
          "agents",
          "logs",
          `acp-${sessionId}.stderr.log`,
        ),
      };
      const eventsPath = path.join(sessionDirectory, "events.jsonl");
      const legacyEvents = [
        {
          seq: 0,
          type: "agent_message_chunk",
          content: { type: "text", text: `before ${firstHalf}` },
        },
        { seq: 1, type: "session_status", status: "stopping" },
        { seq: 2, type: "prompt_cancelled" },
        {
          seq: 3,
          type: "agent_message_chunk",
          content: { type: "text", text: `${secondHalf} after` },
        },
      ];
      await writeFile(
        path.join(sessionDirectory, "session.json"),
        `${JSON.stringify(legacyState)}\n`,
      );
      await writeFile(
        eventsPath,
        `${legacyEvents.map((event) => JSON.stringify(event)).join("\n")}\n`,
      );
      const originalEvents = await readFile(eventsPath, "utf8");

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      const nextReplay = createEventReader(replayReader);
      const replayedEvents: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      try {
        while (true) replayedEvents.push(await nextEventWithin(nextReplay));
      } catch (error) {
        if (!(
          error instanceof Error &&
          error.message === "ACP event stream ended before the expected event arrived"
        )) {
          throw error;
        }
      } finally {
        await replayReader.cancel().catch(() => undefined);
      }

      const replayedMessageText = replayedEvents.flatMap((event) => {
        if (event.type !== "agent_message_chunk") return [];
        const content = event.content as { text?: unknown } | undefined;
        return typeof content?.text === "string" ? [content.text] : [];
      });
      const messageContent = replayedMessageText.join("\n");
      for (const value of [secret, firstHalf, secondHalf]) {
        expect(messageContent).not.toContain(value);
      }
      expect(messageContent).toContain("[REDACTED]");
      expect(replayedEvents).toContainEqual(
        expect.objectContaining({ type: "session_status", status: "stopping" }),
      );
      expect(await readFile(eventsPath, "utf8")).toBe(originalEvents);
      await manager.shutdown();
    } finally {
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 10_000);

  it("does not leak a trailing partial secret prefix flushed from stderr on child exit", async () => {
    const secret = "split-secret-value-ABC123";
    const partial = secret.slice(0, Math.ceil(secret.length / 2));
    const fixture = await createFixture("trailing-partial", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;

    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Trigger stderr diagnostics" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      let promptCompleted: { seq: number; type: string; [key: string]: unknown } | undefined;
      while (true) {
        const streamedEvent = await nextEventWithin(nextEvent);
        if (streamedEvent.type === "prompt_completed") {
          promptCompleted = streamedEvent;
          break;
        }
      }
      expect(promptCompleted).toMatchObject({ type: "prompt_completed" });
      await waitForCapture(
        fixture.capturePath,
        (capture) => capture.trailingPartialStderrWritten === true,
      );

      const pid = (await readCapture(fixture.capturePath)).pid;
      process.kill(pid, "SIGKILL");
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const snapshotResponse = await fetch(sessionUrl);
        if (snapshotResponse.status === 200) {
          const payload = (await snapshotResponse.json()) as { session: { status: string } };
          if (payload.session.status === "failed" || payload.session.status === "closed") break;
        }
        await delay(25);
      }

      const snapshotResponse = await fetch(sessionUrl);
      expect(snapshotResponse.status).toBe(200);
      const snapshot = (await snapshotResponse.json()) as {
        session: { status: string; lastError: string | null; stderrLogPath: string };
      };
      expect(JSON.stringify(snapshot)).not.toContain(partial);
      if (snapshot.session.lastError !== null) {
        expect(snapshot.session.lastError).not.toContain(partial);
      }

      const redactionDeadline = Date.now() + 3_000;
      while (Date.now() < redactionDeadline) {
        try {
          const currentStderr = await readFile(snapshot.session.stderrLogPath, "utf8");
          if (currentStderr.includes("[REDACTED]")) break;
        } catch {}
        await delay(25);
      }
      const persistedStderr = await readFile(snapshot.session.stderrLogPath, "utf8");
      expect(persistedStderr).not.toContain(partial);
      expect(persistedStderr).toContain("[REDACTED]");
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("does not leak a secret suffix flushed from inherited stderr after the ACP child exits", async () => {
    const secret = "split-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const secondHalf = secret.slice(midpoint);
    const fixture = await createFixture("late-stderr", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;

    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Trigger late stderr diagnostics" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      let promptCompleted: { seq: number; type: string; [key: string]: unknown } | undefined;
      while (true) {
        const streamedEvent = await nextEventWithin(nextEvent);
        if (streamedEvent.type === "prompt_completed") {
          promptCompleted = streamedEvent;
          break;
        }
      }
      expect(promptCompleted).toMatchObject({ type: "prompt_completed" });
      await waitForCapture(
        fixture.capturePath,
        (capture) => capture.lateStderrChildStarted === true,
      );

      const pid = (await readCapture(fixture.capturePath)).pid;
      process.kill(pid, "SIGKILL");
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const snapshotResponse = await fetch(sessionUrl);
        if (snapshotResponse.status === 200) {
          const payload = (await snapshotResponse.json()) as { session: { status: string } };
          if (payload.session.status === "failed" || payload.session.status === "closed") break;
        }
        await delay(25);
      }

      const snapshotResponse = await fetch(sessionUrl);
      expect(snapshotResponse.status).toBe(200);
      const snapshot = (await snapshotResponse.json()) as {
        session: { status: string; lastError: string | null; stderrLogPath: string };
      };
      expect(JSON.stringify(snapshot)).not.toContain(secret);
      expect(JSON.stringify(snapshot)).not.toContain(firstHalf);
      expect(JSON.stringify(snapshot)).not.toContain(secondHalf);
      if (snapshot.session.lastError !== null) {
        expect(snapshot.session.lastError).not.toContain(secret);
        expect(snapshot.session.lastError).not.toContain(firstHalf);
        expect(snapshot.session.lastError).not.toContain(secondHalf);
      }

      const redactionDeadline = Date.now() + 5_000;
      while (Date.now() < redactionDeadline) {
        try {
          const currentStderr = await readFile(snapshot.session.stderrLogPath, "utf8");
          if (currentStderr.includes("[REDACTED]")) break;
        } catch {}
        await delay(25);
      }
      const persistedStderr = await readFile(snapshot.session.stderrLogPath, "utf8");
      expect(persistedStderr).not.toContain(secret);
      expect(persistedStderr).not.toContain(firstHalf);
      expect(persistedStderr).not.toContain(secondHalf);
      expect(persistedStderr).toContain("[REDACTED]");
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("redacts configured env secrets from other streamed ACP update fields and persisted events", async () => {
    const secret = "split-secret-value-ABC123";
    const fixture = await createFixture("other-stream-text", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;

    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Trigger other stream secret chunks" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      const streamed: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      let promptCompletedSeq = -1;
      while (true) {
        const streamedEvent = await nextEventWithin(nextEvent);
        streamed.push(streamedEvent as never);
        if (streamedEvent.type === "prompt_completed") {
          promptCompletedSeq = streamedEvent.seq;
          break;
        }
      }
      const midpoint = Math.ceil(secret.length / 2);
      const firstHalf = secret.slice(0, midpoint);
      const secondHalf = secret.slice(midpoint);
      const rawOutputPayloads = streamed
        .filter((event) => event.type === "tool_call" || event.type === "tool_call_update")
        .map((event) => event.rawOutput)
        .filter((value): value is string => typeof value === "string");
      for (const payload of rawOutputPayloads) {
        expect(payload).not.toContain(secret);
        expect(payload).not.toContain(firstHalf);
        expect(payload).not.toContain(secondHalf);
      }
      const cumulativeSnapshot = streamed
        .filter((event) => event.type === "tool_call_update")
        .map((event) => event.rawOutput)
        .filter((value): value is string => typeof value === "string")
        .at(-1);
      expect(typeof cumulativeSnapshot).toBe("string");
      expect(cumulativeSnapshot as string).not.toContain(secret);
      expect(cumulativeSnapshot as string).not.toContain(firstHalf);
      expect(cumulativeSnapshot as string).not.toContain(secondHalf);
      expect(cumulativeSnapshot as string).toContain("[REDACTED]");
      const snapshotEvents = streamed.filter(
        (event) =>
          event.type === "tool_call" ||
          event.type === "tool_call_update" ||
          event.type === "agent_message_chunk" ||
          event.type === "plan" ||
          event.type === "plan_update",
      );
      for (const event of snapshotEvents) {
        const serialized = JSON.stringify(event);
        expect(serialized).not.toContain(secret);
        expect(serialized).not.toContain(firstHalf);
        expect(serialized).not.toContain(secondHalf);
      }
      expect(JSON.stringify(streamed)).toContain("[REDACTED]");
      const userMessageAggregate = streamed
        .filter((event) => event.type === "user_message_chunk")
        .map((event) => {
          const content = event.content;
          if (content && typeof content === "object" && !Array.isArray(content)) {
            const text = (content as Record<string, unknown>).text;
            if (typeof text === "string") return text;
          }
          return "";
        })
        .join("");
      expect(userMessageAggregate).not.toContain(secret);
      expect(userMessageAggregate).not.toContain(firstHalf);
      expect(userMessageAggregate).not.toContain(secondHalf);
      expect(userMessageAggregate).toContain("[REDACTED]");

      const replayResponse = await fetch(`${sessionUrl}/events`);
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      try {
        if (!replayReader) throw new Error("ACP replay stream did not have a response body");
        const nextReplay = createEventReader(replayReader);
        const replayed: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
        while (true) {
          const replayedEvent = await nextEventWithin(nextReplay);
          replayed.push(replayedEvent as never);
          if (replayedEvent.seq === promptCompletedSeq) break;
        }
        const replayedRawOutputPayloads = replayed
          .filter((event) => event.type === "tool_call" || event.type === "tool_call_update")
          .map((event) => event.rawOutput)
          .filter((value): value is string => typeof value === "string");
        for (const payload of replayedRawOutputPayloads) {
          expect(payload).not.toContain(secret);
          expect(payload).not.toContain(firstHalf);
          expect(payload).not.toContain(secondHalf);
        }
        const replayedCumulativeSnapshot = replayed
          .filter((event) => event.type === "tool_call_update")
          .map((event) => event.rawOutput)
          .filter((value): value is string => typeof value === "string")
          .at(-1);
        expect(typeof replayedCumulativeSnapshot).toBe("string");
        expect(replayedCumulativeSnapshot as string).not.toContain(secret);
        expect(replayedCumulativeSnapshot as string).not.toContain(firstHalf);
        expect(replayedCumulativeSnapshot as string).not.toContain(secondHalf);
        expect(replayedCumulativeSnapshot as string).toContain("[REDACTED]");
        const replayedSnapshotEvents = replayed.filter(
          (event) =>
            event.type === "tool_call" ||
            event.type === "tool_call_update" ||
            event.type === "agent_message_chunk" ||
            event.type === "plan" ||
            event.type === "plan_update",
        );
        for (const event of replayedSnapshotEvents) {
          const serialized = JSON.stringify(event);
          expect(serialized).not.toContain(secret);
          expect(serialized).not.toContain(firstHalf);
          expect(serialized).not.toContain(secondHalf);
        }
        expect(JSON.stringify(replayed)).toContain("[REDACTED]");
        const replayedUserMessageAggregate = replayed
          .filter((event) => event.type === "user_message_chunk")
          .map((event) => {
            const content = event.content;
            if (content && typeof content === "object" && !Array.isArray(content)) {
              const text = (content as Record<string, unknown>).text;
              if (typeof text === "string") return text;
            }
            return "";
          })
          .join("");
        expect(replayedUserMessageAggregate).not.toContain(secret);
        expect(replayedUserMessageAggregate).not.toContain(firstHalf);
        expect(replayedUserMessageAggregate).not.toContain(secondHalf);
        expect(replayedUserMessageAggregate).toContain("[REDACTED]");
      } finally {
        await replayReader?.cancel().catch(() => undefined);
      }

      const pid = (await readCapture(fixture.capturePath)).pid;
      await stopChildAndCheckExit(fixture.getSessionManager(), pid);

      const sessionDataDirectory = path.join(
        resolveProjectDataDirectory(fixture.projectRoot),
        "agents",
        "acp-sessions",
        sessionId,
      );
      const persistedEvents = (await readFilesRecursively(sessionDataDirectory)).join("\n");
      expect(persistedEvents).not.toContain(secret);
      expect(persistedEvents).not.toContain(secret.slice(0, midpoint));
      expect(persistedEvents).not.toContain(secret.slice(midpoint));
      expect(persistedEvents).toContain("[REDACTED]");
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("redacts partial secret fragments from public session snapshots", async () => {
    const secret = "split-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const secondHalf = secret.slice(midpoint);
    const fixture = await createFixture("partial-session-id", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const createResponse = await fetch(`${fixture.origin}/api/acp/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ harnessId: fixture.harness.id }),
    });
    expect(createResponse.status).toBe(201);
    const created = (await createResponse.json()) as {
      sessionId: string;
      session: { agentSessionId: string | null };
    };
    const sessionId = created.sessionId;
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const snapshot = (await (await fetch(sessionUrl)).json()) as {
      session: { agentSessionId: string | null };
    };
    for (const value of [secret, firstHalf, secondHalf]) {
      expect(JSON.stringify(created)).not.toContain(value);
      expect(JSON.stringify(snapshot)).not.toContain(value);
    }
    expect(created.session.agentSessionId).toBe("[REDACTED]");
    expect(snapshot.session.agentSessionId).toBe("[REDACTED]");

    const pid = (await readCapture(fixture.capturePath)).pid;
    await stopChildAndCheckExit(fixture.getSessionManager(), pid);
  }, 10_000);

  it("redacts partial secret fragments from current mode public state", async () => {
    const secret = "split-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const secondHalf = secret.slice(midpoint);
    const fixture = await createFixture("session-options-partial", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    await delay(50);
    const snapshot = (await (await fetch(sessionUrl)).json()) as {
      session: { modes: { currentModeId: string } | null };
    };
    for (const value of [secret, firstHalf, secondHalf]) {
      expect(JSON.stringify(snapshot)).not.toContain(value);
    }
    expect(snapshot.session.modes?.currentModeId).not.toContain(secret);
    expect(snapshot.session.modes?.currentModeId).toMatch(/^acph_[0-9a-f]{32}$/);

    const pid = (await readCapture(fixture.capturePath)).pid;
    await stopChildAndCheckExit(fixture.getSessionManager(), pid);
  }, 10_000);

  it("masks dynamic object keys while preserving structural ACP event fields", async () => {
    const secret = "split-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const secondHalf = secret.slice(midpoint);
    const fixture = await createFixture("permission", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;

    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Request permission" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      const permissionRequest = (await nextEventWithin(nextEvent)) as {
        type: string;
        requestId: string;
        toolCall: { status: string; rawInput: Record<string, unknown> };
        options: unknown[];
      };
      expect(permissionRequest.type).toBe("permission_request");
      expect(typeof permissionRequest.requestId).toBe("string");
      expect(Array.isArray(permissionRequest.options)).toBe(true);
      expect(permissionRequest.toolCall.status).toBe("pending");
      const rawInput = permissionRequest.toolCall.rawInput;
      expect(Object.keys(rawInput)).toContain("[REDACTED]");
      expect(rawInput["[REDACTED]"]).toBe("[REDACTED]");
      expect(Object.keys(rawInput)).toContain("prefix-[REDACTED]");
      expect(rawInput["prefix-[REDACTED]"]).toBe("harmless");
      for (const value of [secret, firstHalf, secondHalf]) {
        expect(JSON.stringify(permissionRequest)).not.toContain(value);
      }

      const requestId = permissionRequest.requestId;
      const capture = await waitForCapture(
        fixture.capturePath,
        (capture) => capture.permissionPending === true,
      );
      const decisionResponse = await fetch(
        `${sessionUrl}/permissions/${encodeURIComponent(requestId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ optionId: "allow-once" }),
        },
      );
      expect(decisionResponse.status).toBe(202);

      const pid = capture.pid;
      await stopChildAndCheckExit(fixture.getSessionManager(), pid);
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("preserves nested plan priority enums when a secret starts with h", async () => {
    const secret = "h-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const fixture = await createFixture("other-stream-text", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;

    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Trigger plan redaction" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      const streamed: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      while (true) {
        const streamedEvent = await nextEventWithin(nextEvent);
        streamed.push(streamedEvent as never);
        if (streamedEvent.type === "prompt_completed") break;
      }
      const planEvents = streamed.filter(
        (event) => event.type === "plan" || event.type === "plan_update",
      );
      expect(planEvents.length).toBeGreaterThan(0);
      for (const event of planEvents) {
        const entries =
          event.type === "plan"
            ? (event.entries as Array<{ priority?: unknown; status?: unknown }>)
            : (event.plan as { entries?: Array<{ priority?: unknown; status?: unknown }> })
                ?.entries;
        expect(Array.isArray(entries)).toBe(true);
        expect((entries ?? []).length).toBeGreaterThan(0);
        for (const entry of entries ?? []) {
          expect(entry.priority).toBe("high");
          if (typeof entry.status === "string") {
            expect(["pending", "in_progress", "completed"]).toContain(entry.status);
          }
        }
      }
      for (const value of [secret, firstHalf]) {
        expect(JSON.stringify(streamed)).not.toContain(value);
      }
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("redacts secrets split across different chunk types", async () => {
    const secret = "split-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const secondHalf = secret.slice(midpoint);
    const fixture = await createFixture("cross-type-chunk", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;

    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Trigger secret chunks" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      const streamed: Array<{
        seq: number;
        type: string;
        content?: { type: string; text: string };
      }> = [];
      let promptCompletedSeq = -1;
      while (true) {
        const streamedEvent = await nextEventWithin(nextEvent);
        if (streamedEvent.type === "prompt_completed") {
          promptCompletedSeq = streamedEvent.seq;
          break;
        }
        streamed.push(streamedEvent as never);
      }
      const liveText = JSON.stringify(streamed);
      for (const value of [secret, firstHalf, secondHalf]) {
        expect(liveText).not.toContain(value);
      }
      expect(liveText).toContain("agent_message_chunk");
      expect(liveText).toContain("agent_thought_chunk");

      const replayResponse = await fetch(`${sessionUrl}/events`);
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      try {
        if (!replayReader) throw new Error("ACP replay stream did not have a response body");
        const nextReplay = createEventReader(replayReader);
        const replayed: Array<{
          seq: number;
          type: string;
          content?: { type: string; text: string };
        }> = [];
        while (true) {
          const replayedEvent = await nextEventWithin(nextReplay);
          replayed.push(replayedEvent as never);
          if (replayedEvent.seq === promptCompletedSeq) break;
        }
        const replayText = JSON.stringify(replayed);
        for (const value of [secret, firstHalf, secondHalf]) {
          expect(replayText).not.toContain(value);
        }
        expect(replayText).toContain("agent_message_chunk");
        expect(replayText).toContain("agent_thought_chunk");
      } finally {
        await replayReader?.cancel().catch(() => undefined);
      }

      const pid = (await readCapture(fixture.capturePath)).pid;
      await stopChildAndCheckExit(fixture.getSessionManager(), pid);

      const sessionDataDirectory = path.join(
        resolveProjectDataDirectory(fixture.projectRoot),
        "agents",
        "acp-sessions",
        sessionId,
      );
      const persistedEvents = (await readFilesRecursively(sessionDataDirectory)).join("\n");
      for (const value of [secret, firstHalf, secondHalf]) {
        expect(persistedEvents).not.toContain(value);
      }
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("redacts plan enum suffixes that overlap a secret prefix", async () => {
    const secret = "gh-secret-value-ABC123";
    const fixture = await createFixture("other-stream-text", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;

    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Trigger plan redaction" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      const streamed: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      while (true) {
        const streamedEvent = await nextEventWithin(nextEvent);
        streamed.push(streamedEvent as never);
        if (streamedEvent.type === "prompt_completed") break;
      }
      const planEvents = streamed.filter(
        (event) => event.type === "plan" || event.type === "plan_update",
      );
      expect(planEvents.length).toBeGreaterThan(0);
      for (const event of planEvents) {
        const entries =
          event.type === "plan"
            ? (event.entries as Array<{ priority?: unknown }>)
            : (event.plan as { entries?: Array<{ priority?: unknown }> })?.entries;
        expect(Array.isArray(entries)).toBe(true);
        expect((entries ?? []).length).toBeGreaterThan(0);
        for (const entry of entries ?? []) {
          expect(entry.priority).not.toBe("high");
        }
      }
      expect(JSON.stringify(streamed)).toContain("plan");
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("preserves nested plan status enums when a secret starts with g", async () => {
    const secret = "g-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const fixture = await createFixture("other-stream-text", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;

    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Trigger plan redaction" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      const streamed: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      while (true) {
        const streamedEvent = await nextEventWithin(nextEvent);
        streamed.push(streamedEvent as never);
        if (streamedEvent.type === "prompt_completed") break;
      }
      const planEvents = streamed.filter(
        (event) => event.type === "plan" || event.type === "plan_update",
      );
      expect(planEvents.length).toBeGreaterThan(0);
      for (const event of planEvents) {
        const entries =
          event.type === "plan"
            ? (event.entries as Array<{ priority?: unknown; status?: unknown }>)
            : (event.plan as { entries?: Array<{ priority?: unknown; status?: unknown }> })
                ?.entries;
        expect(Array.isArray(entries)).toBe(true);
        expect((entries ?? []).length).toBeGreaterThan(0);
        for (const entry of entries ?? []) {
          expect(entry.priority).toBe("high");
          if (typeof entry.status === "string") {
            expect(["pending", "in_progress", "completed"]).toContain(entry.status);
          }
        }
      }
      for (const value of [secret, firstHalf]) {
        expect(JSON.stringify(streamed)).not.toContain(value);
      }
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("preserves schema type literals when a configured secret equals the literal", async () => {
    const fixture = await createFixture("stream", undefined, undefined, {
      BMAD_UI_TEST_SECRET: "text",
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Say hello" }),
      });
      expect(promptResponse.status).toBe(202);
      let messageChunk: { content?: { type?: string } } | undefined;
      while (messageChunk === undefined) {
        const event = await nextEventWithin(nextEvent);
        if (event.type === "agent_message_chunk") messageChunk = event;
      }
      expect(messageChunk.content?.type).toBe("text");
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("does not pass inherited credential variables to ACP agents", async () => {
    const variable = "BMAD_UI_TEST_SECRET";
    const previousValue = process.env[variable];
    const secret = "inherited-secret-value-XYZ789";
    process.env[variable] = secret;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const fixture = await createFixture("stream");
      const sessionId = await startSession(fixture.origin, fixture.harness.id);
      const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
      const snapshotResponse = await fetch(sessionUrl);
      expect(snapshotResponse.status).toBe(200);
      const snapshot = (await snapshotResponse.json()) as {
        session: { agentSessionId: string | null };
      };
      expect(snapshot.session.agentSessionId).toBe("test-acp-session");
      const eventsResponse = await fetch(`${sessionUrl}/events`);
      reader = eventsResponse.body?.getReader();
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Say hello" }),
      });
      expect(promptResponse.status).toBe(202);
      const streamed: Array<{ type: string; [key: string]: unknown }> = [];
      let promptCompleted = false;
      while (!promptCompleted) {
        const event = await nextEventWithin(nextEvent);
        streamed.push(event);
        if (event.type === "prompt_completed") promptCompleted = true;
      }
      expect(JSON.stringify(streamed)).not.toContain(secret);
      const files = await readFilesRecursively(resolveProjectDataDirectory(fixture.projectRoot));
      expect(files.join("\\n")).not.toContain(secret);
    } finally {
      await reader?.cancel().catch(() => undefined);
      if (previousValue === undefined) {
        delete process.env[variable];
      } else {
        process.env[variable] = previousValue;
      }
    }
  }, 10_000);

  it("preserves a schema enum token when it is a prefix of a configured secret", async () => {
    const secret = "text-secret-value-ABC123";
    const benignText = "text is an ordinary word";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const promptText = `${benignText} safe-prefix-${firstHalf}-safe-suffix`;
    const fixture = await createFixture("stream", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    if (!reader) throw new Error("ACP event stream did not have a response body");
    const nextEvent = createEventReader(reader);
    await nextEventWithin(nextEvent);
    const promptResponse = await fetch(`${sessionUrl}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: promptText }),
    });
    expect(promptResponse.status).toBe(202);
    const streamed: Array<{ type?: string; content?: { type?: string; text?: string } }> = [];
    let promptCompleted = false;
    while (!promptCompleted) {
      const streamedEvent = await nextEventWithin(nextEvent);
      streamed.push(streamedEvent);
      if (streamedEvent.type === "prompt_completed") promptCompleted = true;
    }
    const contentEvents = streamed.filter((event) => event.content?.type !== undefined);
    expect(contentEvents.length).toBeGreaterThan(0);
    for (const event of contentEvents) {
      expect(event.content?.type).toBe("text");
    }
    expect(
      streamed.some(
        (event) =>
          event.type === "agent_message_chunk" &&
          event.content?.text === "text is an ordinary word safe-prefix-[REDACTED]-safe-suffix",
      ),
    ).toBe(true);
    for (const value of [secret, firstHalf]) {
      expect(JSON.stringify(streamed)).not.toContain(value);
    }
  }, 10_000);

  it("redacts unknown root control strings ending in a secret prefix while preserving known enums", async () => {
    const secret = "split-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const fixture = await createFixture("unknown-root-control", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    if (!reader) throw new Error("ACP event stream did not have a response body");
    const nextEvent = createEventReader(reader);
    await nextEventWithin(nextEvent);
    const promptResponse = await fetch(`${sessionUrl}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Trigger unknown root control" }),
    });
    expect(promptResponse.status).toBe(202);
    const streamed: Array<{ type?: string }> = [];
    let promptCompleted = false;
    while (!promptCompleted) {
      const streamedEvent = await nextEventWithin(nextEvent);
      streamed.push(streamedEvent);
      if (streamedEvent.type === "prompt_completed") promptCompleted = true;
    }
    expect(streamed.some((event) => event.type === "agent_message_chunk")).toBe(true);
    expect(streamed.some((event) => String(event.type ?? "").startsWith("unknown-"))).toBe(false);
  }, 10_000);

  it("round-trips opaque handles for secret-bearing mode and config values", async () => {
    const secret = "split-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const fixture = await createFixture("session-options-partial", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const snapshotResponse = await fetch(sessionUrl);
    expect(snapshotResponse.status).toBe(200);
    const snapshot = (await snapshotResponse.json()) as {
      session: {
        modes: { availableModes: Array<{ id: string; name: string }> };
        configOptions?: Array<{ id: string; currentValue: string }>;
      };
    };
    const secretMode = snapshot.session.modes.availableModes.find(
      (mode) => mode.name === "Partial secret mode",
    );
    expect(secretMode).toBeDefined();
    const modeHandle = secretMode!.id;
    for (const value of [secret, firstHalf]) {
      expect(modeHandle).not.toContain(value);
    }
    const modeResponse = await fetch(`${sessionUrl}/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ modeId: modeHandle }),
    });
    expect(modeResponse.status).toBe(202);
    const modeCapture = await waitForCapture(
      fixture.capturePath,
      (value) => value.setModeRequests?.length === 1,
    );
    expect(modeCapture.setModeRequests?.[0]?.modeId).toBe(`mode-${firstHalf}-id`);

    const configFixture = await createFixture("session-options", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const configSessionId = await startSession(configFixture.origin, configFixture.harness.id);
    const configSessionUrl = `${configFixture.origin}/api/acp/sessions/${encodeURIComponent(configSessionId)}`;
    const configSnapshotResponse = await fetch(configSessionUrl);
    expect(configSnapshotResponse.status).toBe(200);
    const configSnapshot = (await configSnapshotResponse.json()) as {
      session: {
        configOptions: Array<{
          id: string;
          currentValue: string;
          options: Array<{ name: string; value: string }>;
        }>;
      };
    };
    const secretOption = configSnapshot.session.configOptions.find(
      (option) => option.name === "Secret config option",
    );
    expect(secretOption).toBeDefined();
    const configIdHandle = secretOption!.id;
    const secretValueOption = secretOption!.options.find(
      (option) => option.name === "Secret model",
    );
    expect(secretValueOption).toBeDefined();
    const configValueHandle = secretValueOption!.value;
    for (const value of [secret, firstHalf]) {
      expect(configIdHandle).not.toContain(value);
      expect(configValueHandle).not.toContain(value);
    }
    const configResponse = await fetch(`${configSessionUrl}/config-option`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ configId: configIdHandle, value: configValueHandle }),
    });
    expect(configResponse.status).toBe(202);
    const configCapture = await waitForCapture(
      configFixture.capturePath,
      (value) => value.setConfigOptionRequests?.length === 1,
    );
    expect(configCapture.setConfigOptionRequests?.[0]?.configId).toBe(`cfg-${firstHalf}-id`);
    expect(configCapture.setConfigOptionRequests?.[0]?.value).toBe(`value-${firstHalf}-b`);
  }, 10_000);

  it("round-trips an opaque handle for a secret-bearing permission option", async () => {
    const secret = "split-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const fixture = await createFixture(
      "permission",
      undefined,
      undefined,
      { BMAD_UI_TEST_SECRET: secret },
      [`perm-${firstHalf}-id`],
    );
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    if (!reader) throw new Error("ACP event stream did not have a response body");
    const nextEvent = createEventReader(reader);
    await nextEventWithin(nextEvent);
    const promptResponse = await fetch(`${sessionUrl}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Request permission to read a file" }),
    });
    expect(promptResponse.status).toBe(202);
    await nextEventWithin(nextEvent);
    const permissionRequest = await nextEventWithin(nextEvent);
    const options = permissionRequest.options as Array<{ optionId: string }>;
    expect(options.length).toBeGreaterThan(0);
    const permissionHandle = options[0].optionId;
    for (const value of [secret, firstHalf]) {
      expect(permissionHandle).not.toContain(value);
    }
    const requestId = permissionRequest.requestId as string;
    await waitForCapture(fixture.capturePath, (capture) => capture.permissionPending === true);
    const decisionResponse = await fetch(
      `${sessionUrl}/permissions/${encodeURIComponent(requestId)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ optionId: permissionHandle }),
      },
    );
    expect(decisionResponse.status).toBe(202);
    const capture = await waitForCapture(
      fixture.capturePath,
      (value) => value.permissionResponse !== undefined,
    );
    expect(capture.permissionResponse).toMatchObject({
      outcome: { outcome: "selected", optionId: `perm-${firstHalf}-id` },
    });
  }, 10_000);

  it("redacts a secret prefix from startup rejection route responses", async () => {
    const secret = "split-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const fixture = await createFixture("session-new-rejected", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const response = await fetch(`${fixture.origin}/api/acp/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ harnessId: fixture.harness.id }),
    });
    expect(response.status).toBe(502);
    const payload = (await response.json()) as { error: string };
    for (const value of [secret, firstHalf]) {
      expect(JSON.stringify(payload)).not.toContain(value);
    }
    expect(payload.error).not.toBe("");
  }, 10_000);

  it("preserves config option category when it overlaps a secret suffix", async () => {
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-user-data-"));
    temporaryRoots.push(userDataHome);
    process.env.XDG_DATA_HOME = userDataHome;

    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    try {
      const fixture = await createFixture("stream", manager, undefined, {
        BMAD_UI_TEST_SECRET: "ry-secret-ABC123",
      });
      const sessionId = "88888888-9999-aaaa-bbbb-cccccccccccc";
      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const sessionDirectory = path.join(projectDataDirectory, "agents", "acp-sessions", sessionId);
      await mkdir(sessionDirectory, { recursive: true });
      const sessionPath = path.join(sessionDirectory, "session.json");
      const eventsPath = path.join(sessionDirectory, "events.jsonl");
      const legacyState = {
        id: sessionId,
        harnessId: fixture.harness.id,
        harnessLabel: "Test ACP",
        projectRoot: fixture.projectRoot,
        status: "closed",
        createdAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        agentSessionId: null,
        lastError: null,
        stderrLogPath: path.join(
          projectDataDirectory,
          "agents",
          "logs",
          `acp-${sessionId}.stderr.log`,
        ),
        configOptions: [
          {
            id: "model",
            name: "Model",
            type: "select",
            category: "model",
            currentValue: "test-model",
            options: [{ value: "test-model", name: "Test model" }],
          },
        ],
      };
      const originalSession = `${JSON.stringify(legacyState)}\n`;
      const originalEvents = "";
      await writeFile(sessionPath, originalSession, { encoding: "utf8", mode: 0o600 });
      await writeFile(eventsPath, originalEvents, { encoding: "utf8", mode: 0o600 });

      const response = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`,
      );
      const payload = (await response.json()) as {
        session: { configOptions: Array<{ id: string; category?: string }> };
      };

      expect(response.status).toBe(200);
      expect(payload.session.configOptions).toContainEqual(
        expect.objectContaining({ id: "model", category: "model" }),
      );
      expect(await readFile(sessionPath, "utf8")).toBe(originalSession);
      expect(await readFile(eventsPath, "utf8")).toBe(originalEvents);
      await manager.shutdown();
    } finally {
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 10_000);

  it("uses raw persisted status when closing a restored session", async () => {
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-user-data-"));
    temporaryRoots.push(userDataHome);
    process.env.XDG_DATA_HOME = userDataHome;

    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    try {
      const fixture = await createFixture("stream", manager, undefined, {
        BMAD_UI_TEST_SECRET: "ing-secret-ABC123",
      });
      setActiveProjectRoot(fixture.projectRoot);
      const sessionId = "99999999-aaaa-bbbb-cccc-dddddddddddd";
      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const sessionDirectory = path.join(projectDataDirectory, "agents", "acp-sessions", sessionId);
      await mkdir(sessionDirectory, { recursive: true });
      const sessionPath = path.join(sessionDirectory, "session.json");
      const eventsPath = path.join(sessionDirectory, "events.jsonl");
      const legacyState = {
        id: sessionId,
        harnessId: fixture.harness.id,
        harnessLabel: "Test ACP",
        projectRoot: fixture.projectRoot,
        status: "stopping",
        createdAt: new Date().toISOString(),
        endedAt: null,
        agentSessionId: null,
        lastError: null,
        stderrLogPath: path.join(
          projectDataDirectory,
          "agents",
          "logs",
          `acp-${sessionId}.stderr.log`,
        ),
      };
      const legacyEvents = [{ seq: 0, type: "session_status", status: "stopping" }];
      const originalSession = `${JSON.stringify(legacyState)}\n`;
      const originalEvents = `${legacyEvents.map((event) => JSON.stringify(event)).join("\n")}\n`;
      await writeFile(sessionPath, originalSession, { encoding: "utf8", mode: 0o600 });
      await writeFile(eventsPath, originalEvents, { encoding: "utf8", mode: 0o600 });

      const sessionResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`,
      );
      const sessionPayload = (await sessionResponse.json()) as {
        session: { status: string; endedAt?: string | null };
      };
      expect(sessionResponse.status).toBe(200);
      expect(sessionPayload.session.status).toBe("closed");
      expect(sessionPayload.session.endedAt).toEqual(expect.any(String));
      expect(Number.isNaN(Date.parse(sessionPayload.session.endedAt ?? ""))).toBe(false);

      const listResponse = await fetch(`${fixture.origin}/api/acp/sessions`);
      const listPayload = (await listResponse.json()) as {
        sessions: Array<{ id: string; status: string; endedAt?: string | null }>;
      };
      expect(listResponse.status).toBe(200);
      expect(listPayload.sessions).toContainEqual(
        expect.objectContaining({
          id: sessionId,
          status: "closed",
          endedAt: expect.any(String),
        }),
      );

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      const nextReplay = createEventReader(replayReader);
      const replayedEvents: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      try {
        while (true) replayedEvents.push(await nextEventWithin(nextReplay));
      } catch (error) {
        if (!(
          error instanceof Error &&
          error.message === "ACP event stream ended before the expected event arrived"
        )) {
          throw error;
        }
      } finally {
        await replayReader.cancel().catch(() => undefined);
      }
      expect(replayedEvents).toContainEqual(
        expect.objectContaining({ type: "session_status", status: "closed" }),
      );
      expect(await readFile(sessionPath, "utf8")).toBe(originalSession);
      expect(await readFile(eventsPath, "utf8")).toBe(originalEvents);
      await manager.shutdown();
    } finally {
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 10_000);

  it("redacts restored legacy selectable identifiers and values containing secret fragments", async () => {
    const secret = "split-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-user-data-"));
    temporaryRoots.push(userDataHome);
    process.env.XDG_DATA_HOME = userDataHome;

    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    try {
      const fixture = await createFixture("stream", manager, undefined, {
        BMAD_UI_TEST_SECRET: secret,
      });
      setActiveProjectRoot(fixture.projectRoot);

      const legacySessionId = "33333333-4444-5555-6666-777777777777";
      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const validSessionDirectory = path.join(
        projectDataDirectory,
        "agents",
        "acp-sessions",
        legacySessionId,
      );
      await mkdir(validSessionDirectory, { recursive: true });

      const legacyState = {
        id: legacySessionId,
        harnessId: fixture.harness.id,
        harnessLabel: "Test ACP",
        projectRoot: fixture.projectRoot,
        status: "closed",
        createdAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        agentSessionId: null,
        lastError: null,
        stderrLogPath: path.join(
          projectDataDirectory,
          "agents",
          "logs",
          `acp-${legacySessionId}.stderr.log`,
        ),
        modes: {
          currentModeId: `mode-${firstHalf}-id`,
          availableModes: [{ id: `mode-${firstHalf}-id`, name: "Secret mode" }],
        },
        configOptions: [
          {
            id: `cfg-${firstHalf}-id`,
            name: "Secret config option",
            type: "select",
            currentValue: `value-${firstHalf}-b`,
            options: [{ value: `value-${firstHalf}-b`, name: "Secret model" }],
          },
        ],
      };
      const sessionPath = path.join(validSessionDirectory, "session.json");
      const eventsPath = path.join(validSessionDirectory, "events.jsonl");
      await writeFile(sessionPath, `${JSON.stringify(legacyState)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      const legacyPermissionOptionId = `perm-${firstHalf}-id`;
      const legacyEvents = [
        {
          seq: 1,
          type: "permission_request",
          requestId: "perm-request-1",
          options: [{ optionId: legacyPermissionOptionId, name: "Secret permission" }],
        },
      ];
      await writeFile(
        eventsPath,
        `${legacyEvents.map((event) => JSON.stringify(event)).join("\n")}\n`,
        {
          encoding: "utf8",
          mode: 0o600,
        },
      );
      const originalSession = await readFile(sessionPath, "utf8");
      const originalEvents = await readFile(eventsPath, "utf8");

      const sessionResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(legacySessionId)}`,
      );
      const sessionPayload = (await sessionResponse.json()) as { session: Record<string, unknown> };
      expect(sessionResponse.status).toBe(200);
      const serializedSession = JSON.stringify(sessionPayload.session);
      for (const value of [secret, firstHalf]) {
        expect(serializedSession).not.toContain(value);
      }

      const restoredSession = sessionPayload.session as {
        status: string;
        modes: { currentModeId: string; availableModes: Array<{ id: string }> } | null;
        configOptions: Array<{
          id: string;
          currentValue: string;
          options: Array<{ value: string }>;
        }> | null;
      };
      expect(restoredSession.status).toBe("closed");
      expect(restoredSession.modes?.currentModeId).toMatch(/^acph_[0-9a-f]{32}$/);
      expect(restoredSession.modes?.availableModes?.[0]?.id).toBe(
        restoredSession.modes?.currentModeId,
      );
      const restoredConfigOption = restoredSession.configOptions?.[0];
      expect(restoredConfigOption?.id).toMatch(/^acph_[0-9a-f]{32}$/);
      expect(restoredConfigOption?.currentValue).toMatch(/^acph_[0-9a-f]{32}$/);
      expect(restoredConfigOption?.options?.[0]?.value).toBe(restoredConfigOption?.currentValue);

      const listResponse = await fetch(`${fixture.origin}/api/acp/sessions`);
      const listPayload = (await listResponse.json()) as {
        sessions: Array<Record<string, unknown>>;
      };
      expect(listResponse.status).toBe(200);
      const serializedList = JSON.stringify(listPayload.sessions);
      for (const value of [secret, firstHalf]) {
        expect(serializedList).not.toContain(value);
      }

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(legacySessionId)}/events`,
      );
      const replayedEvents: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      if (replayResponse.status === 200 && replayResponse.body?.getReader) {
        const replayReader = replayResponse.body.getReader();
        try {
          const nextReplay = createEventReader(replayReader);
          while (true) {
            try {
              replayedEvents.push(await nextEventWithin(nextReplay));
            } catch {
              break;
            }
          }
        } finally {
          await replayReader.cancel().catch(() => undefined);
        }
      }
      const serializedReplay = JSON.stringify(replayedEvents);
      for (const value of [secret, firstHalf]) {
        expect(serializedReplay).not.toContain(value);
      }
      const replayedPermissionEvent = replayedEvents.find(
        (event) => event.type === "permission_request",
      ) as { options?: Array<{ optionId?: string }> } | undefined;
      expect(replayedPermissionEvent?.options?.[0]?.optionId).toMatch(/^acph_[0-9a-f]{32}$/);

      expect(await readFile(sessionPath, "utf8")).toBe(originalSession);
      expect(await readFile(eventsPath, "utf8")).toBe(originalEvents);

      await manager.shutdown();
    } finally {
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 10_000);

  it("redacts stderr in the terminal lastError when shutdown exits during an in-flight prompt", async () => {
    const secret = "split-secret-value-ABC123";
    const firstHalf = secret.slice(0, Math.ceil(secret.length / 2));
    const tail = secret.slice(Math.ceil(secret.length / 2));
    const fixture = await createFixture("shutdown-last-error", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      expect(await nextEventWithin(nextEvent)).toMatchObject({
        type: "session_status",
        status: "active",
      });
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Hold until shutdown" }),
      });
      expect(promptResponse.status).toBe(202);
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true);

      const manager = fixture.getSessionManager();
      await manager.shutdown();
      expect((await readCapture(fixture.capturePath)).cancelReceived).toBe(true);
      const terminalEvents: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      while (true) {
        try {
          const event = await nextEventWithin(nextEvent);
          terminalEvents.push(event);
          if (event.type === "session_error") break;
        } catch {
          break;
        }
      }

      const snapshotResponse = await fetch(sessionUrl);
      expect(snapshotResponse.status).toBe(200);
      const snapshot = (await snapshotResponse.json()) as {
        session: { status: string; lastError: string | null; stderrLogPath: string };
      };
      expect(snapshot.session.status).toBe("failed");
      expect(snapshot.session.lastError).toContain("FAKE_STDERR_DIAGNOSTIC");
      expect(snapshot.session.lastError).toContain("[REDACTED]");
      expect(terminalEvents).toContainEqual(
        expect.objectContaining({
          type: "session_error",
          message: expect.stringContaining("[REDACTED]"),
        }),
      );
      const replayResponse = await fetch(`${sessionUrl}/events`);
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      const replayedEvents: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      try {
        const nextReplay = createEventReader(replayReader);
        while (true) {
          try {
            replayedEvents.push(await nextEventWithin(nextReplay));
          } catch {
            break;
          }
        }
      } finally {
        await replayReader.cancel().catch(() => undefined);
      }
      expect(replayedEvents).toContainEqual(
        expect.objectContaining({
          type: "session_error",
          message: expect.stringContaining("[REDACTED]"),
        }),
      );
      const persistedStderr = await readFile(snapshot.session.stderrLogPath, "utf8");
      const persistedSession = await readFile(
        path.join(
          resolveProjectDataDirectory(fixture.projectRoot),
          "agents",
          "acp-sessions",
          sessionId,
          "session.json",
        ),
        "utf8",
      );
      const observable = JSON.stringify({
        snapshot,
        persistedStderr,
        persistedSession,
        terminalEvents,
        replayedEvents,
      });
      for (const value of [secret, firstHalf, tail]) expect(observable).not.toContain(value);
      expect(persistedStderr).toContain("FAKE_STDERR_DIAGNOSTIC");
      expect(persistedStderr).toContain("[REDACTED]");
      expect(persistedSession).toContain("FAKE_STDERR_DIAGNOSTIC");
      expect(persistedSession).toContain("[REDACTED]");
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("does not leak a secret tail emitted after shutdown stopping", async () => {
    const secret = "split-secret-value-ABC123";
    const tail = secret.slice(Math.ceil(secret.length / 2));
    const fixture = await createFixture("shutdown-tail", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
    );
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      expect(await nextEventWithin(nextEvent)).toMatchObject({
        type: "session_status",
        status: "active",
      });
      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Hold until cancelled" }),
        },
      );
      expect(promptResponse.status).toBe(202);
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true);

      const streamed: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      const postShutdown: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      let shutdownStarted = false;
      let terminalEventObserved = false;
      let collectError: unknown;
      const collect = (async () => {
        while (true) {
          let event: { seq: number; type: string; [key: string]: unknown };
          try {
            event = await nextEventWithin(nextEvent);
          } catch {
            break;
          }

          streamed.push(event);
          if (shutdownStarted) postShutdown.push(event);
          if (event.type === "session_status" && event.status === "stopping") {
            const sessionPath = path.join(
              resolveProjectDataDirectory(fixture.projectRoot),
              "agents",
              "acp-sessions",
              sessionId,
              "session.json",
            );
            const persistedSession = JSON.parse(await readFile(sessionPath, "utf8")) as {
              restoreOnRestart?: boolean;
            };
            expect(persistedSession.restoreOnRestart).toBe(false);
          }
          if (event.type === "session_closed") {
            terminalEventObserved = true;
            break;
          }
        }
      })().catch((error) => {
        collectError = error;
      });

      const manager = fixture.getSessionManager();
      shutdownStarted = true;
      await manager.shutdown();
      await collect;
      if (collectError !== undefined) throw collectError;
      await waitForCapture(fixture.capturePath, (capture) => capture.tailSent === true);

      expect(terminalEventObserved).toBe(true);
      expect(postShutdown.length).toBeGreaterThan(0);
      expect(postShutdown.some((event) => event.type === "agent_message_chunk")).toBe(true);

      const streamedAggregate = JSON.stringify(streamed);
      expect(streamedAggregate).not.toContain(secret);
      expect(streamedAggregate).not.toContain(tail);

      const replayResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      expect(replayResponse.status).toBe(200);
      let replayedAggregate = "";
      const replayReader = replayResponse.body?.getReader();
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      const replayedEvents: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      try {
        const nextReplay = createEventReader(replayReader);
        while (true) {
          try {
            replayedEvents.push(await nextEventWithin(nextReplay));
          } catch {
            break;
          }
        }
        replayedAggregate = JSON.stringify(replayedEvents);
        expect(replayedEvents).toContainEqual(
          expect.objectContaining({
            type: "agent_message_chunk",
            content: { type: "text", text: "[REDACTED]" },
          }),
        );
      } finally {
        await replayReader.cancel().catch(() => undefined);
      }
      expect(replayedAggregate).not.toContain(secret);
      expect(replayedAggregate).not.toContain(tail);

      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const persistedAggregate = (await readFilesRecursively(projectDataDirectory)).join("\n");
      expect(persistedAggregate).not.toContain(secret);
      expect(persistedAggregate).not.toContain(tail);
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }, 10_000);

  it("flushes pending redacted chunk carry before ending terminal SSE when a descendant holds stdout open", async () => {
    const secret = "split-secret-value-ABC123";
    const firstHalf = secret.slice(0, Math.ceil(secret.length / 2));
    const fixture = await createFixture("held-stdout-exit", undefined, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    let orphanPid: number | undefined;
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      expect(await nextEventWithin(nextEvent)).toMatchObject({
        type: "session_status",
        status: "active",
      });
      orphanPid = (
        await waitForCapture(
          fixture.capturePath,
          (capture) => typeof capture.orphanPid === "number",
        )
      ).orphanPid;
      if (orphanPid === undefined) throw new Error("Fake ACP descendant PID was not captured");

      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Exit while descendant holds stdout" }),
      });
      expect(promptResponse.status).toBe(202);
      let terminalEvent: { seq: number; type: string; [key: string]: unknown } | undefined;
      while (terminalEvent?.type !== "session_closed") {
        terminalEvent = await nextEventWithin(nextEvent);
      }
      expect(terminalEvent).toMatchObject({
        type: "session_closed",
        code: 0,
      });
      const liveTail = await nextEventWithin(nextEvent);
      expect(liveTail).toMatchObject({
        type: "agent_message_chunk",
        content: { type: "text", text: "[REDACTED]" },
      });
      expect(JSON.stringify([terminalEvent, liveTail])).not.toContain(firstHalf);
      expect(JSON.stringify([terminalEvent, liveTail])).not.toContain(
        secret.slice(firstHalf.length),
      );
      await expect(nextEventWithin(nextEvent)).rejects.toThrow(
        "ACP event stream ended before the expected event arrived",
      );

      await waitForCapture(
        `${fixture.capturePath}.late`,
        (capture) => capture.lateStdoutWritten === true,
      );
      const replayResponse = await fetch(`${sessionUrl}/events`);
      expect(replayResponse.status).toBe(200);
      const replayReader = replayResponse.body?.getReader();
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      const replayed: Array<{ seq: number; type: string; [key: string]: unknown }> = [];
      try {
        const nextReplay = createEventReader(replayReader);
        while (true) {
          try {
            replayed.push(await nextEventWithin(nextReplay));
          } catch {
            break;
          }
        }
      } finally {
        await replayReader.cancel().catch(() => undefined);
      }
      expect(replayed).toContainEqual(
        expect.objectContaining({
          type: "agent_message_chunk",
          content: { type: "text", text: "[REDACTED]" },
        }),
      );
      expect(JSON.stringify(replayed)).not.toContain(firstHalf);
      expect(JSON.stringify(replayed)).not.toContain(secret.slice(firstHalf.length));
    } finally {
      await reader?.cancel().catch(() => undefined);
      if (orphanPid !== undefined) {
        try {
          process.kill(orphanPid, "SIGTERM");
        } catch {
          // The fixture descendant may already have exited.
        }
      }
    }
  }, 10_000);

  it("suppresses a canceled in-flight session on connection close and keeps legacy closed sessions", async () => {
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-user-data-"));
    temporaryRoots.push(userDataHome);
    process.env.XDG_DATA_HOME = userDataHome;

    const firstManager = new AcpSessionManager();
    const restartedManager = new AcpSessionManager();
    sessionManagers.add(firstManager);
    sessionManagers.add(restartedManager);
    try {
      const fixture = await createFixture("connection-close-cancel", firstManager);
      const sessionId = await startSession(fixture.origin, fixture.harness.id);
      const eventsResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      const reader = eventsResponse.body?.getReader();
      try {
        if (!reader) throw new Error("ACP event stream did not have a response body");
        const nextEvent = createEventReader(reader);
        expect(await nextEventWithin(nextEvent)).toMatchObject({
          type: "session_status",
          status: "active",
        });
        const promptResponse = await fetch(
          `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message: "Hold until closed" }),
          },
        );
        expect(promptResponse.status).toBe(202);
        await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true);

        const cancelResponse = await fetch(
          `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/cancel`,
          { method: "POST" },
        );
        expect(cancelResponse.status).toBe(202);
        await waitForCapture(fixture.capturePath, (capture) => capture.cancelReceived === true);

        await writeFile(fixture.closeSignalPath, "close");

        let sawTerminalEvent = false;
        try {
          while (!sawTerminalEvent) {
            const event = await nextEventWithin(nextEvent);
            if (
              event.type === "session_closed" ||
              event.type === "session_error" ||
              (event.type === "session_status" &&
                (event.status === "failed" || event.status === "closed"))
            ) {
              sawTerminalEvent = true;
            }
          }
        } catch {
          // Fall through to the explicit assertion below.
        }
        expect(sawTerminalEvent).toBe(true);
        const snapshotResponse = await fetch(
          `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`,
        );
        const snapshotPayload = (await snapshotResponse.json()) as { session: { status: string } };
        expect(snapshotPayload.session.status).toBe("failed");

        await reader?.cancel().catch(() => undefined);
      } catch (error) {
        await reader?.cancel().catch(() => undefined);
        throw error;
      }

      const legacySessionId = "44444444-5555-6666-7777-888888888888";
      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const legacyDirectory = path.join(
        projectDataDirectory,
        "agents",
        "acp-sessions",
        legacySessionId,
      );
      await mkdir(legacyDirectory, { recursive: true });
      const legacyState = {
        id: legacySessionId,
        harnessId: fixture.harness.id,
        harnessLabel: "Test ACP",
        projectRoot: fixture.projectRoot,
        status: "closed",
        createdAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        agentSessionId: null,
        lastError: null,
        stderrLogPath: path.join(
          projectDataDirectory,
          "agents",
          "logs",
          `acp-${legacySessionId}.stderr.log`,
        ),
      };
      await writeFile(
        path.join(legacyDirectory, "session.json"),
        `${JSON.stringify(legacyState)}\n`,
      );
      await writeFile(path.join(legacyDirectory, "events.jsonl"), "");

      await firstManager.shutdown().catch(() => undefined);
      fixture.setSessionManager(restartedManager);
      setActiveProjectRoot(fixture.projectRoot);

      const sessionsResponse = await fetch(`${fixture.origin}/api/acp/sessions`);
      const sessionsPayload = (await sessionsResponse.json()) as {
        sessions: Array<{ id: string }>;
      };
      expect(sessionsResponse.status).toBe(200);
      const restoredIds = sessionsPayload.sessions.map((session) => session.id);
      expect(restoredIds).not.toContain(sessionId);
      expect(restoredIds).toContain(legacySessionId);
    } finally {
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 15_000);

  it("persists and updates an ACP session data file", async () => {
    const previousXdgDataHome = process.env.XDG_DATA_HOME;
    const userDataHome = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-persist-"));
    temporaryRoots.push(userDataHome);
    process.env.XDG_DATA_HOME = userDataHome;
    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    try {
      const fixture = await createFixture("stream", manager);
      setActiveProjectRoot(fixture.projectRoot);
      const state = await manager.start(fixture.harness, fixture.projectRoot);
      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const sessionPath = path.join(projectDataDirectory, "agents", "acp-sessions", state.id, "session.json");
      const persisted = JSON.parse(await readFile(sessionPath, "utf8")) as { id: string; status: string };
      expect(persisted.id).toBe(state.id);
      expect(["starting", "active"]).toContain(persisted.status);
      await manager.shutdown();
      const afterShutdown = JSON.parse(await readFile(sessionPath, "utf8")) as { status: string };
      expect(["closed", "failed", "stopping"]).toContain(afterShutdown.status);
    } finally {
      await manager.shutdown().catch(() => undefined);
      if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdgDataHome;
    }
  }, 15_000);

  it("does not let a stale cancel flag leak into the next prompt", async () => {
    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    const fixture = await createFixture("cancel-race", manager);
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const eventsResponse = await fetch(
      `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/events`,
    );
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(
        `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Hold until cancelled" }),
        },
      );
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent); // prompt_sent
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true);

      const runtime = (manager as any).sessions.get(sessionId);
      const connection = runtime.connection;
      const originalNotify = connection.agent.notify.bind(connection.agent);
      let releaseNotify!: () => void;
      const notifyGate = new Promise<void>((resolve) => {
        releaseNotify = resolve;
      });
      connection.agent.notify = (method: string, params: unknown) => {
        const result = originalNotify(method, params);
        if (String(method).includes("session/cancel")) {
          return (result as Promise<unknown>).then(() => notifyGate);
        }
        return result;
      };

      const promptASettled = runtime.promptSettled as Promise<void>;

      const cancelPromise = manager.cancel(sessionId);

      await promptASettled;

      const originalRequest = connection.agent.request.bind(connection.agent);
      let releasePrompt!: () => void;
      const promptGate = new Promise<void>((resolve) => {
        releasePrompt = resolve;
      });
      connection.agent.request = (method: string, params: unknown) => {
        const result = originalRequest(method, params);
        if (String(method).includes("session/prompt")) {
          return (result as Promise<unknown>).then((value) =>
            promptGate.then(() => value),
          );
        }
        return result;
      };

      expect(() => manager.enqueuePrompt(sessionId, "Follow-up prompt")).toThrow(
        AcpSessionBusyError,
      );

      releaseNotify();
      await cancelPromise;

      manager.enqueuePrompt(sessionId, "Follow-up prompt");

      releasePrompt();
      await (runtime.promptSettled as Promise<void>);

      const events = runtime.events as Array<{ type: string }>;
      expect(events.some((event) => event.type === "prompt_cancelled")).toBe(false);
      expect(events.filter((event) => event.type === "prompt_completed").length).toBeGreaterThanOrEqual(2);
    } finally {
      await reader.cancel().catch(() => undefined);
      await manager.shutdown().catch(() => undefined);
    }
  }, 15_000);

  it("queues a follow-up prompt while the first prompt is active", async () => {
    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    const fixture = await createFixture("held-prompt", manager);
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Prompt A" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true);

      expect(() => manager.enqueuePrompt(sessionId, "Follow-up prompt")).not.toThrow();

      await writeFile(`${fixture.capturePath}.release`, "release", "utf8");
      await waitForCapture(fixture.capturePath, (capture) => capture.prompt?.includes("Follow-up prompt") === true);

      const runtime = (manager as any).sessions.get(sessionId);
      await (runtime.promptSettled as Promise<void>);
    } finally {
      await reader?.cancel().catch(() => undefined);
      await manager.shutdown().catch(() => undefined);
    }
  }, 15_000);

  it("does not flush a queued prompt_sent secret carry while the active stream is running", async () => {
    const secret = "split-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const secondHalf = secret.slice(midpoint);
    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    const fixture = await createFixture("queued-prompt-carry", manager, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      const liveEvents: Array<{ type: string; [key: string]: unknown }> = [];
      await nextEventWithin(nextEvent).then((e) => liveEvents.push(e));
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Prompt A" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent).then((e) => liveEvents.push(e));
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true);

      expect(() => manager.enqueuePrompt(sessionId, "Follow-up prompt B")).not.toThrow();

      await writeFile(`${fixture.capturePath}.release`, "release", "utf8");
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReleased === true);

      const runtime = (manager as any).sessions.get(sessionId);
      await (runtime.promptSettled as Promise<void>);

      let completedCount = liveEvents.filter((e) => e.type === "prompt_completed").length;
      while (completedCount < 2) {
        try {
          const event = await nextEventWithin(nextEvent);
          liveEvents.push(event);
          if (event.type === "prompt_completed") completedCount += 1;
        } catch {
          break;
        }
      }

      const collectText = (events: Array<{ type: string; [key: string]: unknown }>) =>
        events
          .filter((event) => event.type === "agent_message_chunk")
          .flatMap((event) => {
            const content = event.content as { text?: unknown } | undefined;
            return typeof content?.text === "string" ? [content.text] : [];
          })
          .join("\n");

      const liveText = collectText(liveEvents);
      for (const value of [secret, firstHalf, secondHalf]) {
        expect(liveText).not.toContain(value);
      }
      expect(liveText).toContain("[REDACTED]");

      await manager.shutdown();

      const replayResponse = await fetch(`${sessionUrl}/events`);
      const replayReader = replayResponse.body?.getReader();
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      const nextReplay = createEventReader(replayReader);
      const replayedEvents: Array<{ type: string; [key: string]: unknown }> = [];
      try {
        while (true) replayedEvents.push(await nextEventWithin(nextReplay));
      } catch (error) {
        if (!(
          error instanceof Error &&
          error.message === "ACP event stream ended before the expected event arrived"
        )) {
          throw error;
        }
      } finally {
        await replayReader.cancel().catch(() => undefined);
      }
      const replayedText = collectText(replayedEvents);
      for (const value of [secret, firstHalf, secondHalf]) {
        expect(replayedText).not.toContain(value);
      }
      expect(replayedText).toContain("[REDACTED]");
    } finally {
      await reader?.cancel().catch(() => undefined);
      await manager.shutdown().catch(() => undefined);
    }
  }, 15_000);

  it("drops queued follow-up prompts when cancelling the active prompt", async () => {
    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    const fixture = await createFixture("cancel", manager);
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Prompt A" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true);

      expect(() => manager.enqueuePrompt(sessionId, "Follow-up prompt B")).not.toThrow();

      await manager.cancel(sessionId);

      const runtime = (manager as any).sessions.get(sessionId);
      await (runtime.promptSettled as Promise<void>);

      expect(runtime.promptInFlight).toBe(false);
      expect(runtime.queuedPrompts).toEqual([]);
      const capture = await readCapture(fixture.capturePath);
      expect(capture.prompt).not.toContain("Follow-up prompt B");
    } finally {
      await reader?.cancel().catch(() => undefined);
      await manager.shutdown().catch(() => undefined);
    }
  }, 15_000);

  it("terminalizes queued follow-up prompts when cancel notify rejects after session failure", async () => {
    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    const fixture = await createFixture("cancel", manager);
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Prompt A" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true);

      expect(() => manager.enqueuePrompt(sessionId, "Follow-up prompt B")).not.toThrow();
      expect(() => manager.enqueuePrompt(sessionId, "Follow-up prompt C")).not.toThrow();

      const runtime = (manager as any).sessions.get(sessionId);
      runtime.connection.agent.notify = async () => {
        runtime.state.status = "failed";
        runtime.connectionClosed = true;
        throw new Error("simulated write failure");
      };

      await expect(manager.cancel(sessionId)).rejects.toThrow("simulated write failure");

      if (runtime?.persistenceQueue) {
        await (runtime.persistenceQueue as Promise<void>).catch(() => undefined);
      }

      const events = runtime.events as Array<{ type: string }>;
      const cancelledEvents = events.filter((event) => event.type === "prompt_cancelled");
      expect(cancelledEvents.length).toBeGreaterThanOrEqual(2);

      const isAcpPromptInFlight = (evs: Array<{ type: string }>) => {
        let inFlight = false;
        for (const event of evs) {
          if (event.type === "prompt_sent") inFlight = true;
          else if (
            inFlight &&
            ["prompt_completed", "prompt_cancelled", "session_error", "session_closed"].includes(event.type)
          ) {
            inFlight = false;
          }
        }
        return inFlight;
      };
      expect(isAcpPromptInFlight(events)).toBe(false);
      expect(runtime.queuedPrompts).toEqual([]);
    } finally {
      await reader?.cancel().catch(() => undefined);
      await manager.shutdown().catch(() => undefined);
    }
  }, 15_000);

  it("drops queued follow-up prompts on manager shutdown", async () => {
    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    const fixture = await createFixture("cancel", manager);
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Prompt A" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true);

      expect(() => manager.enqueuePrompt(sessionId, "Follow-up prompt B")).not.toThrow();

      const runtime = (manager as any).sessions.get(sessionId);
      const exitPromise = new Promise<void>((resolve) => runtime.child.once("exit", () => resolve()));
      process.kill(runtime.child.pid, "SIGKILL");
      await exitPromise;

      if (runtime?.persistenceQueue) await (runtime.persistenceQueue as Promise<void>).catch(() => undefined);
      if (runtime?.promptSettled) {
        await (runtime.promptSettled as Promise<void>).catch(() => undefined);
      }
      if (runtime?.persistenceQueue) {
        await (runtime.persistenceQueue as Promise<void>).catch(() => undefined);
      }

      const cancelledEvents = (runtime.events as Array<{ type: string }>).filter(
        (event) => event.type === "prompt_cancelled",
      );
      expect(cancelledEvents.length).toBe(1);

      const errorEvents = (runtime.events as Array<{ type: string }>).filter(
        (event) => event.type === "session_error",
      );
      expect(errorEvents.length).toBeGreaterThanOrEqual(1);

      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const persistedContents = (await readFilesRecursively(projectDataDirectory)).join("\n");
      expect((persistedContents.match(/"prompt_cancelled"/g) ?? []).length).toBe(1);

      expect(runtime.queuedPrompts).toEqual([]);
      const capture = await readCapture(fixture.capturePath);
      expect(capture.prompt).not.toContain("Follow-up prompt B");
    } finally {
      await reader?.cancel().catch(() => undefined);
      await manager.shutdown().catch(() => undefined);
    }
  }, 15_000);

  it("does not flush a queued prompt_cancelled secret carry while the active stream is running", async () => {
    const secret = "split-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const secondHalf = secret.slice(midpoint);
    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    const fixture = await createFixture("shutdown-tail", manager, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      const liveEvents: Array<{ type: string; [key: string]: unknown }> = [];
      await nextEventWithin(nextEvent).then((e) => liveEvents.push(e));
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Prompt A" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent).then((e) => liveEvents.push(e));
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true);

      expect(() => manager.enqueuePrompt(sessionId, "Follow-up prompt B")).not.toThrow();

      await manager.cancel(sessionId);

      const runtime = (manager as any).sessions.get(sessionId);
      await (runtime.promptSettled as Promise<void>).catch(() => undefined);
      await waitForCapture(fixture.capturePath, (capture) => capture.tailSent === true);

      let completedCount = liveEvents.filter((e) => e.type === "prompt_cancelled").length;
      while (completedCount < 2) {
        try {
          const event = await nextEventWithin(nextEvent);
          liveEvents.push(event);
          if (event.type === "prompt_cancelled") completedCount += 1;
        } catch {
          break;
        }
      }

      const collectText = (events: Array<{ type: string; [key: string]: unknown }>) =>
        events
          .filter((event) => event.type === "agent_message_chunk")
          .flatMap((event) => {
            const content = event.content as { text?: unknown } | undefined;
            return typeof content?.text === "string" ? [content.text] : [];
          })
          .join("\n");

      const liveText = collectText(liveEvents);
      for (const value of [secret, firstHalf, secondHalf]) {
        expect(liveText).not.toContain(value);
      }
      expect(liveText).toContain("[REDACTED]");

      await manager.shutdown();

      const replayResponse = await fetch(`${sessionUrl}/events`);
      const replayReader = replayResponse.body?.getReader();
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      const nextReplay = createEventReader(replayReader);
      const replayedEvents: Array<{ type: string; [key: string]: unknown }> = [];
      try {
        while (true) replayedEvents.push(await nextEventWithin(nextReplay));
      } catch (error) {
        if (!(
          error instanceof Error &&
          error.message === "ACP event stream ended before the expected event arrived"
        )) {
          throw error;
        }
      } finally {
        await replayReader.cancel().catch(() => undefined);
      }
      const replayedText = collectText(replayedEvents);
      for (const value of [secret, firstHalf, secondHalf]) {
        expect(replayedText).not.toContain(value);
      }
      expect(replayedText).toContain("[REDACTED]");
    } finally {
      await reader?.cancel().catch(() => undefined);
      await manager.shutdown().catch(() => undefined);
    }
  }, 15_000);




  it("does not leak a queued prompt_cancelled secret carry at child exit before tail drains", async () => {
    const secret = "split-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const secondHalf = secret.slice(midpoint);
    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    const fixture = await createFixture("shutdown-tail", manager, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      const liveEvents: Array<{ type: string; [key: string]: unknown }> = [];
      await nextEventWithin(nextEvent).then((e) => liveEvents.push(e));
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Prompt A" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent).then((e) => liveEvents.push(e));
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true);

      expect(() => manager.enqueuePrompt(sessionId, "Follow-up prompt B")).not.toThrow();

      const runtime = (manager as any).sessions.get(sessionId);
      const exitPromise = new Promise<void>((resolve) => runtime.child.once("exit", () => resolve()));
      process.kill(runtime.child.pid, "SIGKILL");
      await exitPromise;

      if (runtime?.persistenceQueue) await (runtime.persistenceQueue as Promise<void>).catch(() => undefined);
      if (runtime?.promptSettled) await (runtime.promptSettled as Promise<void>).catch(() => undefined);

      await waitForCapture(fixture.capturePath, (capture) => capture.tailSent === true).catch(() => undefined);

      let completedCount = liveEvents.filter((e) => e.type === "prompt_cancelled").length;
      const terminalDeadline = Date.now() + 5_000;
      while (completedCount < 2 && Date.now() < terminalDeadline) {
        try {
          const event = await nextEventWithin(nextEvent);
          liveEvents.push(event);
          if (event.type === "prompt_cancelled") completedCount += 1;
        } catch {
          break;
        }
      }

      const collectText = (events: Array<{ type: string; [key: string]: unknown }>) =>
        events
          .filter((event) => event.type === "agent_message_chunk")
          .flatMap((event) => {
            const content = event.content as { text?: unknown } | undefined;
            return typeof content?.text === "string" ? [content.text] : [];
          })
          .join("\n");

      const liveText = collectText(liveEvents);
      for (const value of [secret, firstHalf, secondHalf]) {
        expect(liveText).not.toContain(value);
      }
      expect(liveText).toContain("[REDACTED]");

      const replayResponse = await fetch(`${sessionUrl}/events`);
      const replayReader = replayResponse.body?.getReader();
      if (!replayReader) throw new Error("ACP replay stream did not have a response body");
      const nextReplay = createEventReader(replayReader);
      const replayedEvents: Array<{ type: string; [key: string]: unknown }> = [];
      try {
        while (true) replayedEvents.push(await nextEventWithin(nextReplay));
      } catch (error) {
        if (!(error instanceof Error && error.message === "ACP event stream ended before the expected event arrived")) throw error;
      } finally {
        await replayReader.cancel().catch(() => undefined);
      }
      const replayedText = collectText(replayedEvents);
      for (const value of [secret, firstHalf, secondHalf]) {
        expect(replayedText).not.toContain(value);
      }
      expect(replayedText).toContain("[REDACTED]");
    } finally {
      await reader?.cancel().catch(() => undefined);
      await manager.shutdown().catch(() => undefined);
    }
  }, 20_000);


  it("does not flush pending secret carry when a queued prompt is terminalized after cancel failure", async () => {
    const secret = "split-secret-value-ABC123";
    const midpoint = Math.ceil(secret.length / 2);
    const firstHalf = secret.slice(0, midpoint);
    const secondHalf = secret.slice(midpoint);
    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    const fixture = await createFixture("cancel", manager, undefined, {
      BMAD_UI_TEST_SECRET: secret,
    });
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Prompt A" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true);

      expect(() => manager.enqueuePrompt(sessionId, "Follow-up prompt B")).not.toThrow();

      const runtimeStore = (manager as unknown as { sessions: Map<string, any> });
      const runtime = runtimeStore.sessions.get(sessionId);
      runtime.pendingChunkSuffixByType = { agent_message_chunk: firstHalf };

      runtime.connection.agent.notify = async () => {
        runtime.state.status = "failed";
        runtime.connectionClosed = true;
        runtime.promptInFlight = false;
        throw new Error("simulated write failure");
      };

      await expect(manager.cancel(sessionId)).rejects.toThrow("simulated write failure");

      if (runtime?.persistenceQueue) {
        await (runtime.persistenceQueue as Promise<void>).catch(() => undefined);
      }

      const managerAny = manager as unknown as { appendEvent: (s: any, f: any) => void };
      managerAny.appendEvent(runtime, {
        type: "agent_message_chunk",
        content: { type: "text", text: secondHalf },
      });

      if (runtime?.persistenceQueue) {
        await (runtime.persistenceQueue as Promise<void>).catch(() => undefined);
      }

      const events = runtime.events as Array<{ type: string; content?: { text?: string } }>;
      const liveText = events
        .map((event) => (typeof event.content?.text === "string" ? event.content.text : ""))
        .join("\n");
      const joined = `${liveText}\n${JSON.stringify(events)}`;
      expect(joined).not.toContain(secret);
      expect(joined).not.toContain(firstHalf);
      expect(joined).not.toContain(secondHalf);
      expect(joined).toContain("[REDACTED]");

      const projectDataDirectory = resolveProjectDataDirectory(fixture.projectRoot);
      const persistedContents = (await readFilesRecursively(projectDataDirectory)).join("\n");
      expect(persistedContents).not.toContain(secret);
      expect(persistedContents).not.toContain(firstHalf);
      expect(persistedContents).not.toContain(secondHalf);
      expect(persistedContents).toContain("[REDACTED]");
    } finally {
      await reader?.cancel().catch(() => undefined);
      await manager.shutdown().catch(() => undefined);
    }
  }, 30_000);


  it("terminalizes queued follow-up prompts when cancel notify rejects while shutdown enters stopping", async () => {
    const manager = new AcpSessionManager();
    sessionManagers.add(manager);
    const fixture = await createFixture("cancel", manager);
    const sessionId = await startSession(fixture.origin, fixture.harness.id);
    const sessionUrl = `${fixture.origin}/api/acp/sessions/${encodeURIComponent(sessionId)}`;
    const eventsResponse = await fetch(`${sessionUrl}/events`);
    const reader = eventsResponse.body?.getReader();
    try {
      if (!reader) throw new Error("ACP event stream did not have a response body");
      const nextEvent = createEventReader(reader);
      await nextEventWithin(nextEvent);
      const promptResponse = await fetch(`${sessionUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Prompt A" }),
      });
      expect(promptResponse.status).toBe(202);
      await nextEventWithin(nextEvent);
      await waitForCapture(fixture.capturePath, (capture) => capture.promptReady === true);

      expect(() => manager.enqueuePrompt(sessionId, "Follow-up prompt B")).not.toThrow();
      expect(() => manager.enqueuePrompt(sessionId, "Follow-up prompt C")).not.toThrow();

      const runtime = (manager as any).sessions.get(sessionId);
      runtime.connection.agent.notify = async () => {
        runtime.state.status = "stopping";
        throw new Error("simulated write failure");
      };

      await expect(manager.cancel(sessionId)).rejects.toThrow("simulated write failure");

      if (runtime?.persistenceQueue) {
        await (runtime.persistenceQueue as Promise<void>).catch(() => undefined);
      }

      const events = runtime.events as Array<{ type: string }>;
      const cancelledEvents = events.filter((event) => event.type === "prompt_cancelled");
      expect(cancelledEvents.length).toBeGreaterThanOrEqual(2);

      const isAcpPromptInFlight = (evs: Array<{ type: string }>) => {
        let inFlight = false;
        for (const event of evs) {
          if (event.type === "prompt_sent") inFlight = true;
          else if (
            inFlight &&
            ["prompt_completed", "prompt_cancelled", "session_error", "session_closed"].includes(event.type)
          ) {
            inFlight = false;
          }
        }
        return inFlight;
      };
      expect(isAcpPromptInFlight(events)).toBe(false);
      expect(runtime.queuedPrompts).toEqual([]);
      expect(runtime.state.status).toBe("stopping");
    } finally {
      await reader?.cancel().catch(() => undefined);
      await manager.shutdown().catch(() => undefined);
    }
  }, 15_000);


});
