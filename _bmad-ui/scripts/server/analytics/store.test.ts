import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getProjectPaths } from "../paths.ts";
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts";
import { resolveProjectDataDirectory } from "../platform-paths.ts";
import {
  backfillAnalyticsStore,
  getAnalyticsStorePath,
  persistAnalyticsStore,
  readAnalyticsStore,
  upsertAnalyticsSession,
} from "./store.ts";

vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual("node:fs/promises");
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const originalRoot = getActiveProjectRoot();
const originalXdgDataHome = process.env.XDG_DATA_HOME;
let tempDirectory: string | null = null;

afterEach(async () => {
  setActiveProjectRoot(originalRoot);
  if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdgDataHome;
  if (tempDirectory) await rm(tempDirectory, { recursive: true, force: true });
  tempDirectory = null;
});

function costing(source: string) {
  return {
    version: 1,
    copilotBilling: { primaryUnit: "requests", notes: "", source },
    subscription: null,
    totals: { premiumRequests: 0, tokensIn: 0, tokensOut: 0, tokensCached: 0, totalTokens: 0 },
    ratesUsd: {
      premiumRequest: null,
      inputPer1MTokens: null,
      outputPer1MTokens: null,
      cachedInputPer1MTokens: null,
    },
    estimatedCostUsd: {
      seatCostPerUserPerMonth: null,
      fromPremiumRequests: null,
      fromTokens: null,
      totalWithKnownRates: null,
    },
  };
}

describe("analytics persistence migration", () => {
  it("merges legacy project sessions read-only with the OS-backed store", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-analytics-"));
    const projectRoot = path.join(tempDirectory, "project");
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    setActiveProjectRoot(projectRoot);

    const legacyPath = path.join(projectRoot, "_bmad-ui", "agents", "agent-sessions.json");
    await mkdir(path.dirname(legacyPath), { recursive: true });
    const legacyRaw = JSON.stringify({
      costing: costing("legacy"),
      sessions: {
        legacy: {
          session_id: "legacy",
          agent: "old-agent",
          model: "legacy-model",
          status: "completed",
          start_date: "2024-01-01T00:00:00.000Z",
          premium_requests: 2,
          tokens: { input: 10, output: 5, total: 15 },
        },
        shared: {
          session_id: "shared",
          agent: "legacy-agent",
          model: "legacy-model",
          tokens: { input: 1, output: 1, total: 2 },
        },
        "legacy-unavailable": {
          session_id: "legacy-unavailable",
          agent: "old-agent",
          status: "completed",
          start_date: "2024-01-03T00:00:00.000Z",
        },
      },
    });
    await writeFile(legacyPath, legacyRaw);

    const legacyStore = await readAnalyticsStore();
    expect(legacyStore.costing?.copilotBilling.source).toBe("legacy");
    expect(legacyStore.sessions["legacy-unavailable"]).toMatchObject({
      sessionId: "legacy-unavailable",
      model: "Unavailable",
      usage: null,
    });

    await persistAnalyticsStore({
      costing: costing("current"),
      sessions: {
        shared: {
          sessionId: "shared",
          storyId: null,
          epicId: null,
          skill: "new-agent",
          model: "new-model",
          status: "completed",
          startedAt: "2025-01-01T00:00:00.000Z",
          endedAt: null,
          usage: { requests: 1, tokensIn: 3, tokensOut: 4, tokensCached: 0, totalTokens: 7 },
        },
        current: {
          sessionId: "current",
          storyId: null,
          epicId: null,
          skill: "new-agent",
          model: "new-model",
          status: "completed",
          startedAt: "2025-01-02T00:00:00.000Z",
          endedAt: null,
          usage: { requests: 1, tokensIn: 3, tokensOut: 4, tokensCached: 0, totalTokens: 7 },
        },
      },
    });

    const merged = await readAnalyticsStore();
    expect(Object.keys(merged.sessions).sort()).toEqual([
      "current",
      "legacy",
      "legacy-unavailable",
      "shared",
    ]);
    expect(merged.sessions.shared?.model).toBe("new-model");
    expect(merged.costing?.copilotBilling.source).toBe("current");
    expect(await readFile(legacyPath, "utf8")).toBe(legacyRaw);
    expect(getAnalyticsStorePath()).toContain(path.join("user-data", "bmad-ui"));
  });

  it("keeps legacy Copilot analytics read-only when persisting a new session", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-analytics-read-only-"));
    const projectRoot = path.join(tempDirectory, "project");
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    setActiveProjectRoot(projectRoot);

    const legacyPath = path.join(projectRoot, "_bmad-ui", "agents", "agent-sessions.json");
    await mkdir(path.dirname(legacyPath), { recursive: true });
    const legacyRaw = JSON.stringify({
      sessions: {
        legacy: {
          session_id: "legacy",
          agent: "old-agent",
          model: "legacy-model",
          status: "completed",
          start_date: "2024-01-01T00:00:00.000Z",
          premium_requests: 2,
          tokens: { input: 10, output: 5, total: 15 },
        },
      },
    });
    await writeFile(legacyPath, legacyRaw);

    await expect(readAnalyticsStore()).resolves.toMatchObject({
      sessions: { legacy: { sessionId: "legacy", model: "legacy-model" } },
    });

    await upsertAnalyticsSession({ sessionId: "new-session", status: "completed" });

    expect(await readFile(legacyPath, "utf8")).toBe(legacyRaw);
    const persisted = JSON.parse(await readFile(getAnalyticsStorePath(), "utf8"));
    expect(Object.keys(persisted.sessions).sort()).toEqual(["new-session"]);
  });
  it("writes delayed session analytics to the captured project", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-analytics-project-scope-"));
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    const projectARoot = path.join(tempDirectory, "project-a");
    const projectBRoot = path.join(tempDirectory, "project-b");
    setActiveProjectRoot(projectARoot);
    const projectAPaths = getProjectPaths();
    const projectAStorePath = getAnalyticsStorePath();

    setActiveProjectRoot(projectBRoot);
    await upsertAnalyticsSession(
      { sessionId: "origin-session", status: "completed" },
      projectAPaths,
    );

    const projectAStore = JSON.parse(await readFile(projectAStorePath, "utf8"));
    expect(projectAStore.sessions["origin-session"]).toMatchObject({
      sessionId: "origin-session",
      status: "completed",
    });
    await expect(readAnalyticsStore()).resolves.toMatchObject({ sessions: {} });
  });
  it("does not backfill legacy project analytics or logs into the OS-backed store", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-legacy-logs-"));
    const projectRoot = path.join(tempDirectory, "project");
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    setActiveProjectRoot(projectRoot);

    const legacyAnalyticsPath = path.join(projectRoot, "_bmad-ui", "agents", "agent-sessions.json");
    const legacyLogsDir = path.join(projectRoot, "_bmad-ui", "agents", "logs");
    const legacyLogPath = path.join(legacyLogsDir, "legacy-cli-session.log");
    const legacyAnalyticsBytes = Buffer.from(
      JSON.stringify({
        costing: costing("legacy"),
        sessions: {
          "legacy-analytics-session": {
            session_id: "legacy-analytics-session",
            agent: "legacy-agent",
            model: "legacy-model",
            status: "completed",
            start_date: "2024-01-01T00:00:00.000Z",
            premium_requests: 2,
            tokens: { input: 10, output: 5, total: 15 },
          },
        },
      }),
    );
    const legacyLogBytes = Buffer.from("Requests 3\nTokens ↑ 100 • ↓ 50 • 0 (cached)\n");
    await mkdir(legacyLogsDir, { recursive: true });
    await writeFile(legacyAnalyticsPath, legacyAnalyticsBytes);
    await writeFile(legacyLogPath, legacyLogBytes);
    await persistAnalyticsStore({ sessions: {} });

    await backfillAnalyticsStore();

    const osBackedStore = JSON.parse(await readFile(getAnalyticsStorePath(), "utf8")) as {
      sessions: Record<string, unknown>;
    };
    expect(osBackedStore.sessions).toEqual({});
    expect(await readFile(legacyAnalyticsPath)).toEqual(legacyAnalyticsBytes);
    expect(await readFile(legacyLogPath)).toEqual(legacyLogBytes);
  });

  it("surfaces a synthetic ACP session through project analytics without Copilot logs", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-acp-analytics-"));
    const projectARoot = path.join(tempDirectory, "project-a");
    const projectBRoot = path.join(tempDirectory, "project-b");
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    setActiveProjectRoot(projectARoot);

    const projectADataDir = resolveProjectDataDirectory(projectARoot);
    const acpSessionId = "acp-session-a";
    const acpSessionDir = path.join(projectADataDir, "agents", "acp-sessions", acpSessionId);
    await mkdir(acpSessionDir, { recursive: true });
    const initialAcpSession = {
      id: acpSessionId,
      harnessId: "harness-a",
      harnessLabel: "ACP Harness",
      projectRoot: projectARoot,
      status: "closed",
      createdAt: "2025-01-01T00:00:00.000Z",
      endedAt: "2025-01-01T00:01:00.000Z",
      agentSessionId: "agent-123",
      lastError: null,
    };
    await writeFile(path.join(acpSessionDir, "session.json"), JSON.stringify(initialAcpSession));
    await writeFile(path.join(acpSessionDir, "events.jsonl"), `${JSON.stringify({ type: "session_status", status: "closed" })}\n`);

    const projectAStore = await readAnalyticsStore();
    expect(projectAStore.sessions[acpSessionId]).toMatchObject({
      sessionId: acpSessionId,
      status: "closed",
      startedAt: "2025-01-01T00:00:00.000Z",
      endedAt: "2025-01-01T00:01:00.000Z",
      acpSessionId: "acp-session-a",
    });

    const updatedAcpSession = { ...initialAcpSession, status: "failed", lastError: "boom" };
    await writeFile(path.join(acpSessionDir, "session.json"), JSON.stringify(updatedAcpSession));
    const updatedStore = await readAnalyticsStore();
    expect(updatedStore.sessions[acpSessionId]).toMatchObject({
      sessionId: acpSessionId,
      status: "failed",
      error: "boom",
    });

    setActiveProjectRoot(projectBRoot);
    const projectBStore = await readAnalyticsStore();
    expect(projectBStore.sessions[acpSessionId]).toBeUndefined();
  });
});

describe("ACP analytics store cache", () => {
  it("does not re-parse unchanged ACP events on subsequent reads", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-acp-cache-hit-"));
    const projectRoot = path.join(tempDirectory, "project");
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    setActiveProjectRoot(projectRoot);

    const dataDir = resolveProjectDataDirectory(projectRoot);
    const sessionId = "acp-cache-hit";
    const sessionDir = path.join(dataDir, "agents", "acp-sessions", sessionId);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      path.join(sessionDir, "session.json"),
      JSON.stringify({
        id: sessionId,
        harnessId: "harness-a",
        harnessLabel: "ACP Harness",
        projectRoot,
        status: "closed",
        createdAt: "2025-01-01T00:00:00.000Z",
        endedAt: "2025-01-01T00:01:00.000Z",
        agentSessionId: "agent-123",
        lastError: null,
      }),
    );
    const eventsPath = path.join(sessionDir, "events.jsonl");
    await writeFile(eventsPath, `${JSON.stringify({ type: "usage_update", used: 1, size: 2 })}\n`);

    const readFileMock = vi.mocked(readFile);
    const eventsReadsBefore = readFileMock.mock.calls.filter((call) =>
      String(call[0]).endsWith("events.jsonl"),
    ).length;

    const first = await readAnalyticsStore();
    expect(first.sessions[sessionId]?.acpUsage).toMatchObject({ used: 1, size: 2 });
    const eventsReadsAfterFirst = readFileMock.mock.calls.filter((call) =>
      String(call[0]).endsWith("events.jsonl"),
    ).length;
    expect(eventsReadsAfterFirst).toBe(eventsReadsBefore + 1);

    const second = await readAnalyticsStore();
    expect(second.sessions[sessionId]?.acpUsage).toMatchObject({ used: 1, size: 2 });
    const eventsReadsAfterSecond = readFileMock.mock.calls.filter((call) =>
      String(call[0]).endsWith("events.jsonl"),
    ).length;
    expect(eventsReadsAfterSecond).toBe(eventsReadsAfterFirst);
  });

  it("invalidates cached ACP events when content is modified or appended", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-acp-cache-invalidate-"));
    const projectRoot = path.join(tempDirectory, "project");
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    setActiveProjectRoot(projectRoot);

    const dataDir = resolveProjectDataDirectory(projectRoot);
    const sessionId = "acp-cache-invalidate";
    const sessionDir = path.join(dataDir, "agents", "acp-sessions", sessionId);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      path.join(sessionDir, "session.json"),
      JSON.stringify({
        id: sessionId,
        harnessId: "harness-a",
        harnessLabel: "ACP Harness",
        projectRoot,
        status: "closed",
        createdAt: "2025-01-01T00:00:00.000Z",
        endedAt: "2025-01-01T00:01:00.000Z",
        agentSessionId: "agent-123",
        lastError: null,
      }),
    );
    const eventsPath = path.join(sessionDir, "events.jsonl");
    await writeFile(eventsPath, `${JSON.stringify({ type: "usage_update", used: 1, size: 2 })}\n`);

    const first = await readAnalyticsStore();
    expect(first.sessions[sessionId]?.acpUsage).toMatchObject({ used: 1, size: 2 });

    await writeFile(
      eventsPath,
      `${JSON.stringify({ type: "usage_update", used: 1, size: 2 })}\n${JSON.stringify({
        type: "usage_update",
        used: 3,
        size: 4,
      })}\n`,
    );
    const future = new Date(Date.now() + 1000);
    await utimes(eventsPath, future, future);

    const second = await readAnalyticsStore();
    expect(second.sessions[sessionId]?.acpUsage).toMatchObject({ used: 3, size: 4 });
  });
});

describe("ACP analytics store cache eviction", () => {
  it("prunes removed-session ACP cache entries for the scanned project without thrashing other projects' caches", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-acp-cache-evict-"));
    const projectARoot = path.join(tempDirectory, "project-a");
    const projectBRoot = path.join(tempDirectory, "project-b");
    await mkdir(projectARoot, { recursive: true });
    await mkdir(projectBRoot, { recursive: true });
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");

    const makeSession = async (projectRoot: string, sessionId: string) => {
      setActiveProjectRoot(projectRoot);
      const dataDir = resolveProjectDataDirectory(projectRoot);
      const sessionDir = path.join(dataDir, "agents", "acp-sessions", sessionId);
      await mkdir(sessionDir, { recursive: true });
      await writeFile(
        path.join(sessionDir, "session.json"),
        JSON.stringify({
          id: sessionId,
          harnessId: "harness-a",
          harnessLabel: "ACP Harness",
          projectRoot,
          status: "closed",
          createdAt: "2025-01-01T00:00:00.000Z",
          endedAt: "2025-01-01T00:01:00.000Z",
          agentSessionId: "agent-123",
          lastError: null,
        }),
      );
      const eventsPath = path.join(sessionDir, "events.jsonl");
      await writeFile(eventsPath, `${JSON.stringify({ type: "usage_update", used: 1, size: 2 })}\n`);
      return { sessionDir, eventsPath };
    };

    const sessionA = "acp-cache-evict-a";
    const sessionB = "acp-cache-evict-b";
    const aFiles = await makeSession(projectARoot, sessionA);
    const bFiles = await makeSession(projectBRoot, sessionB);

    // Warm project A cache.
    setActiveProjectRoot(projectARoot);
    const firstA = await readAnalyticsStore();
    expect(firstA.sessions[sessionA]?.acpUsage).toMatchObject({ used: 1, size: 2 });

    // Warm project B cache.
    setActiveProjectRoot(projectBRoot);
    const firstB = await readAnalyticsStore();
    expect(firstB.sessions[sessionB]?.acpUsage).toMatchObject({ used: 1, size: 2 });

    // Record original mtimes for A files.
    const { stat } = await import("node:fs/promises");
    const sessionStatBefore = await stat(path.join(aFiles.sessionDir, "session.json"));
    const eventsStatBefore = await stat(aFiles.eventsPath);

    // Remove A's session directory.
    await rm(aFiles.sessionDir, { recursive: true, force: true });

    // Switch to A and read: should prune A's removed entry.
    setActiveProjectRoot(projectARoot);
    const afterRemoveA = await readAnalyticsStore();
    expect(afterRemoveA.sessions[sessionA]).toBeUndefined();

    // Recreate A session with identical content and restore original mtimes/sizes.
    await mkdir(aFiles.sessionDir, { recursive: true });
    await writeFile(
      path.join(aFiles.sessionDir, "session.json"),
      JSON.stringify({
        id: sessionA,
        harnessId: "harness-a",
        harnessLabel: "ACP Harness",
        projectRoot: projectARoot,
        status: "closed",
        createdAt: "2025-01-01T00:00:00.000Z",
        endedAt: "2025-01-01T00:01:00.000Z",
        agentSessionId: "agent-123",
        lastError: null,
      }),
    );
    await writeFile(aFiles.eventsPath, `${JSON.stringify({ type: "usage_update", used: 1, size: 2 })}\n`);
    await utimes(path.join(aFiles.sessionDir, "session.json"), sessionStatBefore.mtime, sessionStatBefore.mtime);
    await utimes(aFiles.eventsPath, eventsStatBefore.mtime, eventsStatBefore.mtime);

    const readFileMock = vi.mocked(readFile);
    const sessionReadsBefore = readFileMock.mock.calls.filter((call) =>
      String(call[0]) === path.join(aFiles.sessionDir, "session.json"),
    ).length;
    const eventsReadsBefore = readFileMock.mock.calls.filter((call) =>
      String(call[0]) === aFiles.eventsPath,
    ).length;

    setActiveProjectRoot(projectARoot);
    const recreatedA = await readAnalyticsStore();
    expect(recreatedA.sessions[sessionA]?.acpUsage).toMatchObject({ used: 1, size: 2 });

    const sessionReadsAfter = readFileMock.mock.calls.filter((call) =>
      String(call[0]) === path.join(aFiles.sessionDir, "session.json"),
    ).length;
    const eventsReadsAfter = readFileMock.mock.calls.filter((call) =>
      String(call[0]) === aFiles.eventsPath,
    ).length;
    // Pruned stale entry must be re-read (not a false cache hit).
    expect(sessionReadsAfter).toBeGreaterThan(sessionReadsBefore);
    expect(eventsReadsAfter).toBeGreaterThan(eventsReadsBefore);

    // Project B warm cache must remain intact (no re-reads, still present).
    const bSessionReadsBefore = readFileMock.mock.calls.filter((call) =>
      String(call[0]) === path.join(bFiles.sessionDir, "session.json"),
    ).length;
    const bEventsReadsBefore = readFileMock.mock.calls.filter((call) =>
      String(call[0]) === bFiles.eventsPath,
    ).length;

    setActiveProjectRoot(projectBRoot);
    const finalB = await readAnalyticsStore();
    expect(finalB.sessions[sessionB]?.acpUsage).toMatchObject({ used: 1, size: 2 });

    const bSessionReadsAfter = readFileMock.mock.calls.filter((call) =>
      String(call[0]) === path.join(bFiles.sessionDir, "session.json"),
    ).length;
    const bEventsReadsAfter = readFileMock.mock.calls.filter((call) =>
      String(call[0]) === bFiles.eventsPath,
    ).length;
    expect(bSessionReadsAfter).toBe(bSessionReadsBefore);
    expect(bEventsReadsAfter).toBe(bEventsReadsBefore);
  });
});
