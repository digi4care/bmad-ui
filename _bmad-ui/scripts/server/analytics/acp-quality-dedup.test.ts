import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts";
import { buildAnalyticsPayload } from "./aggregation.ts";
import type { SessionAnalyticsData } from "./costing.ts";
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

async function writeAnalyticsStore(sessions: Record<string, SessionAnalyticsData>): Promise<void> {
  tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-acp-dedup-"));
  const projectRoot = path.join(tempDirectory, "project");
  process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
  setActiveProjectRoot(projectRoot);

  const storePath = getAnalyticsStorePath();
  await mkdir(path.dirname(storePath), { recursive: true });
  await writeFile(storePath, JSON.stringify({ sessions }));
}

describe("ACP workflow and analytics deduplication", () => {
  it("counts a linked workflow and ACP record as one logical run", async () => {
    await writeAnalyticsStore({
      "workflow-run-1": {
        sessionId: "workflow-run-1",
        storyId: "1-1",
        epicId: "epic-1",
        skill: "bmad-dev-story",
        model: "test-model",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:01:00.000Z",
        usage: {
          requests: 2,
          tokensIn: 100,
          tokensOut: 50,
          tokensCached: 10,
          totalTokens: 150,
        },
        acpSessionId: "acp-run-1",
        outcome: "pushed",
        human_turns: 1,
        agent_turns: 3,
        duration_minutes: 1,
        aborted: false,
      },
      "acp-run-1": {
        sessionId: "acp-run-1",
        storyId: null,
        epicId: null,
        skill: "ACP Harness",
        model: "unknown",
        status: "closed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:01:00.000Z",
        usage: null,
        acpSessionId: "acp-run-1",
        outcome: null,
        aborted: null,
      },
    });

    const payload = await buildAnalyticsPayload();

    expect(payload.sessions).toHaveLength(1);
    expect(payload.quality.overall.sessions).toBe(1);
  });

  it("keeps an unknown outcome unknown in quality aggregation", async () => {
    await writeAnalyticsStore({
      "unknown-outcome": {
        sessionId: "unknown-outcome",
        storyId: null,
        epicId: null,
        skill: "test-skill",
        model: "test-model",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:01:00.000Z",
        usage: null,
        outcome: null,
        aborted: null,
      },
    });

    const payload = await buildAnalyticsPayload();

    expect(payload.quality.overall.aborted).toBe(0);
    expect(payload.quality.overall.delivered).toBe(0);
    expect(payload.sessions[0]?.outcome).toBeNull();
  });
});
