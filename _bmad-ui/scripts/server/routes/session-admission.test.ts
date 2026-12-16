import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createChildLaunchGate, startRuntimeSession } from "../runtime/sessions.ts";
import type { RuntimeSession } from "../runtime/state.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts";

const story = vi.hoisted(() => ({
  status: "ready-for-dev",
  updateStarted: Promise.withResolvers<void>(),
  finishUpdate: Promise.withResolvers<void>(),
}));

vi.mock("../epics/index.ts", () => ({
  updateSprintStoryStatus: async (_storyId: string, status: string) => {
    story.status = status;
    if (status === "in-progress") {
      story.updateStarted.resolve();
      await story.finishUpdate.promise;
    }
  },
}));

afterEach(() => {
  story.status = "ready-for-dev";
  story.updateStarted = Promise.withResolvers<void>();
  story.finishUpdate = Promise.withResolvers<void>();
});

function session(): RuntimeSession {
  return {
    id: "session-admission",
    skill: "bmad-dev-story",
    model: "test-model",
    storyId: "1-1-story",
    status: "planned",
    startedAt: "",
    endedAt: null,
    command: "must-not-spawn",
    promptPath: "",
    logPath: "",
    worktreePath: null,
    exitCode: null,
    error: null,
    userMessages: [],
  };
}

describe("runtime session launch admission", () => {
  it("finalizes a late-rejected start and rolls back its story status", async () => {
    const gate = createChildLaunchGate();
    const candidate = session();
    const persisted: string[] = [];
    const analytics = {
      upsertSession: async (update: { status?: string }) => {
        persisted.push(update.status ?? "");
      },
      toAnalyticsUpdate: (value: RuntimeSession) => ({ sessionId: value.id, status: value.status }),
      persistSessionAnalytics: async (value: RuntimeSession) => {
        persisted.push(value.status);
      },
    };

    const start = startRuntimeSession(candidate, analytics, gate);
    await story.updateStarted.promise;
    gate.close();
    story.finishUpdate.resolve();

    await expect(start).rejects.toThrow("Child process launch admission is closed");
    expect(candidate.status).toBe("failed");
    expect(candidate.endedAt).not.toBeNull();
    expect(story.status).toBe("ready-for-dev");
    expect(persisted).toEqual(["running", "failed", "failed"]);
  });
  it("rejects a closed gate before mutating session or story state", async () => {
    const gate = createChildLaunchGate();
    gate.close();
    const candidate = session();
    const persisted: string[] = [];
    const analytics = {
      upsertSession: async (update: { status?: string }) => {
        persisted.push(update.status ?? "");
      },
      toAnalyticsUpdate: (value: RuntimeSession) => ({ sessionId: value.id, status: value.status }),
      persistSessionAnalytics: async (value: RuntimeSession) => {
        persisted.push(value.status);
      },
    };

    await expect(startRuntimeSession(candidate, analytics, gate)).rejects.toThrow(
      "Child process launch admission is closed",
    );
    expect(candidate.status).toBe("planned");
    expect(story.status).toBe("ready-for-dev");
    expect(persisted).toEqual([]);
  });
  it("keeps delayed close analytics bound to the launch project", async () => {
    const originalProjectRoot = getActiveProjectRoot();
    const projectA = await mkdtemp(path.join(tmpdir(), "bmad-session-project-a-"));
    const projectB = await mkdtemp(path.join(tmpdir(), "bmad-session-project-b-"));
    const closePersistence = Promise.withResolvers<void>();
    const closeUpserts: Array<{ projectRoot: string } | undefined> = [];
    const closePersists: Array<{ projectRoot: string } | undefined> = [];
    const candidate = {
      ...session(),
      id: `session-project-scope-${process.pid}`,
      skill: "test",
      storyId: null,
      command: `"${process.execPath}" -e "setTimeout(() => {}, 300)"`,
    };
    const analytics = {
      upsertSession: async (
        update: { status?: string },
        projectPaths?: { projectRoot: string },
      ) => {
        if (update.status === "completed") closeUpserts.push(projectPaths);
      },
      toAnalyticsUpdate: (value: RuntimeSession) => ({
        sessionId: value.id,
        status: value.status,
      }),
      persistSessionAnalytics: async (
        value: RuntimeSession,
        projectPaths?: { projectRoot: string },
      ) => {
        if (value.status === "completed") {
          closePersists.push(projectPaths);
          closePersistence.resolve();
        }
      },
    };

    try {
      setActiveProjectRoot(projectA);
      await startRuntimeSession(candidate, analytics, createChildLaunchGate());
      setActiveProjectRoot(projectB);
      await closePersistence.promise;

      expect(closeUpserts).toHaveLength(1);
      expect(closeUpserts[0]).toMatchObject({ projectRoot: projectA });
      expect(closePersists).toHaveLength(1);
      expect(closePersists[0]).toMatchObject({ projectRoot: projectA });
    } finally {
      setActiveProjectRoot(originalProjectRoot);
      await rm(projectA, { recursive: true, force: true });
      await rm(projectB, { recursive: true, force: true });
    }
  });
});
