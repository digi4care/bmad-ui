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
  tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-acp-outcome-rate-"));
  const projectRoot = path.join(tempDirectory, "project");
  process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
  setActiveProjectRoot(projectRoot);

  const storePath = getAnalyticsStorePath();
  await mkdir(path.dirname(storePath), { recursive: true });
  await writeFile(storePath, JSON.stringify({ sessions }));
}

describe("ACP outcome-aware quality rates", () => {
  it("keeps total sessions at 2 but known-outcome denominator at 1 for one delivered plus one unknown ACP session", async () => {
    await writeAnalyticsStore({
      "delivered-session": {
        sessionId: "delivered-session",
        storyId: null,
        epicId: null,
        skill: "test-skill",
        model: "test-model",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:01:00.000Z",
        usage: null,
        outcome: "pushed",
        human_turns: 1,
        agent_turns: 2,
        duration_minutes: 1,
        aborted: false,
      },
      "acp-unknown-session": {
        sessionId: "acp-unknown-session",
        storyId: null,
        epicId: null,
        skill: "ACP Harness",
        model: "unknown",
        status: "closed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:01:00.000Z",
        usage: null,
        outcome: null,
        aborted: null,
      },
    });

    const payload = await buildAnalyticsPayload();

    expect(payload.quality.overall.sessions).toBe(2);
    expect((payload.quality.overall as { outcomeSessions?: number }).outcomeSessions).toBe(1);
    expect(payload.quality.overall.delivered).toBe(1);
  });

  it("reports zero known outcomes so rates are unavailable rather than zero", async () => {
    await writeAnalyticsStore({
      "unknown-only": {
        sessionId: "unknown-only",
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

    expect(payload.quality.overall.sessions).toBe(1);
    expect((payload.quality.overall as { outcomeSessions?: number }).outcomeSessions).toBe(0);
    expect(payload.quality.overall.delivered).toBe(0);
    expect(payload.quality.overall.aborted).toBe(0);
  });


  it("counts error and no-output as known outcomes but excludes null", async () => {
    await writeAnalyticsStore({
      "error-session": {
        sessionId: "error-session",
        storyId: null,
        epicId: null,
        skill: "test-skill",
        model: "test-model",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:01:00.000Z",
        usage: null,
        outcome: "error",
        human_turns: 1,
        agent_turns: 2,
        duration_minutes: 1,
        aborted: false,
      },
      "no-output-session": {
        sessionId: "no-output-session",
        storyId: null,
        epicId: null,
        skill: "test-skill",
        model: "test-model",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:01:00.000Z",
        usage: null,
        outcome: "no-output",
        human_turns: 1,
        agent_turns: 2,
        duration_minutes: 1,
        aborted: false,
      },
      "unknown-session": {
        sessionId: "unknown-session",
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

    expect(payload.quality.overall.sessions).toBe(3);
    expect((payload.quality.overall as { outcomeSessions?: number }).outcomeSessions).toBe(2);
    expect(payload.quality.overall.delivered).toBe(0);
    expect(payload.quality.overall.aborted).toBe(0);
  });

});
