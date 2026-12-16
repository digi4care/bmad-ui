import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts";
import { buildAnalyticsPayload, readAgentSessionsFile } from "./aggregation.ts";
import type { SessionAnalyticsData, TokenUsageData } from "./costing.ts";
import { getAnalyticsStorePath } from "./store.ts";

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

function analyticsSession(sessionId: string, usage: TokenUsageData | null) {
  return {
    sessionId,
    storyId: null,
    epicId: null,
    skill: "test-skill",
    model: "test-model",
    status: "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:01:00.000Z",
    usage,
  };
}

async function writeAnalyticsStore(sessions: Record<string, SessionAnalyticsData>): Promise<void> {
  tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-analytics-aggregation-"));
  const projectRoot = path.join(tempDirectory, "project");
  process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
  setActiveProjectRoot(projectRoot);

  const storePath = getAnalyticsStorePath();
  await mkdir(path.dirname(storePath), { recursive: true });
  await writeFile(storePath, JSON.stringify({ sessions }));
}

describe("agent-session analytics aggregation", () => {
  it("preserves object-form source keys when legacy records omit session IDs", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-agent-records-"));
    const projectRoot = path.join(tempDirectory, "project");
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    setActiveProjectRoot(projectRoot);

    const legacyPath = path.join(projectRoot, "_bmad-ui", "agents", "agent-sessions.json");
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(
      legacyPath,
      JSON.stringify({
        sessions: {
          firstRecord: { agent: "one", tokens: { input: 1, output: 2, total: 3 } },
          secondRecord: { agent: "two", tokens: { input: 4, output: 5, total: 9 } },
        },
      }),
    );

    const sessions = await readAgentSessionsFile();

    expect(sessions.map((session) => session.session_id).sort()).toEqual([
      "firstRecord",
      "secondRecord",
    ]);
    expect(sessions).toHaveLength(2);
  });
  it("keeps ID-less array sessions from both stores distinct", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-array-records-"));
    const projectRoot = path.join(tempDirectory, "project");
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    setActiveProjectRoot(projectRoot);

    const legacyPath = path.join(projectRoot, "_bmad-ui", "agents", "agent-sessions.json");
    const currentPath = getAnalyticsStorePath();
    const legacySession = { agent: "legacy", tokens: { input: 1, output: 2, total: 3 } };
    const currentSession = { agent: "current", tokens: { input: 4, output: 5, total: 9 } };
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await mkdir(path.dirname(currentPath), { recursive: true });
    await writeFile(legacyPath, JSON.stringify({ sessions: [legacySession] }));
    await writeFile(currentPath, JSON.stringify({ sessions: [currentSession] }));

    const sessions = await readAgentSessionsFile();

    expect(sessions.map((session) => session.agent).sort()).toEqual(["current", "legacy"]);
    expect(new Set(sessions.map((session) => session.session_id)).size).toBe(2);
  });
  it("keeps ID-less array sessions distinct from object-form source keys", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-mixed-records-"));
    const projectRoot = path.join(tempDirectory, "project");
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    setActiveProjectRoot(projectRoot);

    const legacyPath = path.join(projectRoot, "_bmad-ui", "agents", "agent-sessions.json");
    const currentPath = getAnalyticsStorePath();
    const legacySession = { agent: "legacy", tokens: { input: 1, output: 2, total: 3 } };
    const currentSession = { agent: "current", tokens: { input: 4, output: 5, total: 9 } };
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await mkdir(path.dirname(currentPath), { recursive: true });
    await writeFile(legacyPath, JSON.stringify({ sessions: { "array-1-0": legacySession } }));
    await writeFile(currentPath, JSON.stringify({ sessions: [currentSession] }));

    const sessions = await readAgentSessionsFile();

    expect(sessions.map((session) => session.agent).sort()).toEqual(["current", "legacy"]);
    expect(new Set(sessions.map((session) => session.session_id)).size).toBe(2);
    expect(sessions.find((session) => session.agent === "legacy")?.session_id).toBe("array-1-0");
  });

  it("keeps the project usage unavailable when every session usage is unreported", async () => {
    await writeAnalyticsStore({
      "session-a": analyticsSession("session-a", null),
      "session-b": analyticsSession("session-b", null),
    });

    const payload = await buildAnalyticsPayload();

    expect(payload.project).toBeNull();
  });

  it("adds reported usage across sessions without losing numeric fields", async () => {
    await writeAnalyticsStore({
      "session-a": analyticsSession("session-a", {
        requests: 2,
        tokensIn: 120,
        tokensOut: 30,
        tokensCached: 20,
        totalTokens: 150,
      }),
      "session-b": analyticsSession("session-b", {
        requests: 3,
        tokensIn: 200,
        tokensOut: 70,
        tokensCached: 50,
        totalTokens: 270,
      }),
    });

    const payload = await buildAnalyticsPayload();

    expect(payload.project).toEqual({
      requests: 5,
      tokensIn: 320,
      tokensOut: 100,
      tokensCached: 70,
      totalTokens: 420,
    });
  });

  it("preserves an explicitly reported all-zero project usage", async () => {
    const zeroUsage = {
      requests: 0,
      tokensIn: 0,
      tokensOut: 0,
      tokensCached: 0,
      totalTokens: 0,
    };
    await writeAnalyticsStore({
      "session-zero": analyticsSession("session-zero", zeroUsage),
    });

    const payload = await buildAnalyticsPayload();

    expect(payload.project).toEqual(zeroUsage);
  });

  it("does not present a partial total when any session usage is unreported", async () => {
    await writeAnalyticsStore({
      "session-known": analyticsSession("session-known", {
        requests: 4,
        tokensIn: 500,
        tokensOut: 250,
        tokensCached: 100,
        totalTokens: 750,
      }),
      "session-unknown": analyticsSession("session-unknown", null),
    });

    const payload = await buildAnalyticsPayload();

    expect(payload.project).toBeNull();
  });
});
