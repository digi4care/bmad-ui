import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  persistSessionAnalytics,
  sessionToAnalyticsUpdate,
  upsertAnalyticsSession,
} from "../analytics/store.ts";
import { startRuntimeSession } from "../runtime/sessions.ts";
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts";
import { handleApiRequest } from "./index.ts";

const originalProjectRoot = getActiveProjectRoot()
const temporaryRoots: string[] = [];

afterEach(async () => {
  setActiveProjectRoot(originalProjectRoot);
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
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
    json: () => JSON.parse(body) as Record<string, unknown>,
  };
}

async function apiRequest(method: "GET" | "PUT" | "POST", pathname: string, body?: object) {
  const req = body === undefined ? Readable.from([]) : Readable.from([JSON.stringify(body)]);
  req.method = method;
  const result = response();
  const handled = await handleApiRequest(
    new URL(pathname, "http://localhost"),
    req as IncomingMessage,
    result.res,
  );
  expect(handled).toBe(true);
  return result;
}

async function createProject(rootName: string) {
  const root = await mkdtemp(path.join(tmpdir(), rootName));
  temporaryRoots.push(root);
  const projectA = path.join(root, "project-a");
  const projectB = path.join(root, "project-b");
  await Promise.all([mkdir(projectA), mkdir(projectB)]);
  return { root, projectA, projectB };
}

describe("project Git automation setting", () => {
  it("defaults off for a new project and keeps opt-in scoped to that project", async () => {
    const { projectA, projectB } = await createProject("bmad-git-setting-");
    setActiveProjectRoot(projectA);

    const initial = await apiRequest("GET", "/api/project/git-automation");
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({ enabled: false });

    const enabled = await apiRequest("PUT", "/api/project/git-automation", { enabled: true });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json()).toMatchObject({ enabled: true });

    setActiveProjectRoot(projectB);
    const otherProject = await apiRequest("GET", "/api/project/git-automation");
    expect(otherProject.statusCode).toBe(200);
    expect(otherProject.json()).toEqual({ enabled: false });

    setActiveProjectRoot(projectA);
    const restored = await apiRequest("GET", "/api/project/git-automation");
    expect(restored.json()).toEqual({ enabled: true });
  });
});

describe("Git automation error responses", () => {
  it("does not return run exception details for a missing session", async () => {
    const { projectA } = await createProject("bmad-git-error-");
    setActiveProjectRoot(projectA);

    const result = await apiRequest(
      "POST",
      "/api/session/missing-git-automation-session/git-automation/run",
    );

    expect(result.statusCode).toBe(404);
    const { error } = result.json();
    expect(result.json()).toEqual({ error: expect.any(String) });
    expect(error).not.toMatch(/Error|session not found/i);
  });
});

async function installGitRecorder(root: string) {
  const binDirectory = path.join(root, "git-recorder-bin");
  const commandLog = path.join(root, "git-commands.log");
  await mkdir(binDirectory);
  const gitPath = path.join(binDirectory, "git");
  await writeFile(
    gitPath,
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$GIT_COMMAND_LOG"\nif [ "$1" = "merge" ] && [ "$2" = "--no-edit" ]; then\n  echo "CONFLICT (content): merge conflict" >&2\n  exit 1\nfi\nexit 0\n',
  );
  await chmod(gitPath, 0o755);
  const originalPath = process.env.PATH;
  const originalCommandLog = process.env.GIT_COMMAND_LOG;
  process.env.PATH = `${binDirectory}${path.delimiter}${originalPath ?? ""}`;
  process.env.GIT_COMMAND_LOG = commandLog;
  return {
    commandLog,
    restore() {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalCommandLog === undefined) delete process.env.GIT_COMMAND_LOG;
      else process.env.GIT_COMMAND_LOG = originalCommandLog;
    },
  };
}

async function completeSession(sessionId: string, worktreePath: string) {
  const summaryPersisted = Promise.withResolvers<void>();
  await startRuntimeSession(
    {
      id: sessionId,
      skill: "bmad-dev-story",
      model: "test-model",
      storyId: null,
      status: "planned",
      startedAt: "",
      endedAt: null,
      command: "exit 0",
      promptPath: "",
      logPath: "",
      worktreePath,
      exitCode: null,
      error: null,
      userMessages: [],
    },
    {
      upsertSession: async (update, projectPaths) => {
        await upsertAnalyticsSession(update, projectPaths);
        if (update.gitAutomation) summaryPersisted.resolve();
      },
      toAnalyticsUpdate: sessionToAnalyticsUpdate,
      persistSessionAnalytics,
    },
  );
  await summaryPersisted.promise;
}

describe.skipIf(process.platform === "win32")("Git automation consent API", () => {
  it("records no Git commands before explicit Run and stops on conflict without abort, push, or cleanup", async () => {
    const { root, projectA } = await createProject("bmad-git-consent-");
    setActiveProjectRoot(projectA);
    const skippedSessionId = "git-automation-skipped-session";
    const conflictBranch = "bmad-dev-story/7-5-conflict";
    const conflictSessionId = conflictBranch;
    const unavailableSessionId = "git-automation-no-worktree-session";
    const skippedWorktreePath = path.join(projectA, "session-worktrees", "skipped");
    const conflictWorktreePath = path.join(projectA, "session-worktrees", "conflict");
    await Promise.all([
      mkdir(skippedWorktreePath, { recursive: true }),
      mkdir(conflictWorktreePath, { recursive: true }),
    ]);
    const recorder = await installGitRecorder(root);

    try {
      const expectNoGitCommands = async () => {
        await expect(readFile(recorder.commandLog, "utf8")).rejects.toMatchObject({
          code: "ENOENT",
        });
      };

      const settings = await apiRequest("GET", "/api/project/git-automation");
      expect(settings.json()).toEqual({ enabled: false });
      await expectNoGitCommands();

      const disabledSessionId = "git-automation-disabled-session";
      await upsertAnalyticsSession({
        sessionId: disabledSessionId,
        skill: "bmad-dev-story",
        model: "Unavailable",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        usage: null,
        worktreePath: conflictWorktreePath,
      });
      const disabledRun = await apiRequest(
        "POST",
        `/api/session/${disabledSessionId}/git-automation/run`,
      );
      expect(disabledRun.json()).toMatchObject({ status: "off" });
      await expectNoGitCommands();

      const enabled = await apiRequest("PUT", "/api/project/git-automation", { enabled: true });
      expect(enabled.json()).toMatchObject({ enabled: true });
      await expectNoGitCommands();

      await completeSession(skippedSessionId, skippedWorktreePath);
      await expectNoGitCommands();
      await completeSession(conflictSessionId, conflictWorktreePath);
      await expectNoGitCommands();

      await upsertAnalyticsSession({
        sessionId: unavailableSessionId,
        skill: "bmad-dev-story",
        model: "Unavailable",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        usage: null,
        worktreePath: null,
      });
      const unavailableSummary = await apiRequest(
        "GET",
        `/api/session/${unavailableSessionId}/git-automation`,
      );
      expect(unavailableSummary.statusCode).toBe(200);
      expect(unavailableSummary.json()).toMatchObject({ enabled: true, gitAutomation: null });
      await expectNoGitCommands();

      const unavailableRun = await apiRequest(
        "POST",
        `/api/session/${unavailableSessionId}/git-automation/run`,
      );
      expect(unavailableRun.json()).toMatchObject({
        status: "unavailable",
        summary: "Git automation is unavailable for this session.",
      });
      await expectNoGitCommands();

      const skippedSummary = await apiRequest(
        "GET",
        `/api/session/${skippedSessionId}/git-automation`,
      );
      expect(skippedSummary.statusCode).toBe(200);
      expect(skippedSummary.json()).toMatchObject({
        enabled: true,
        gitAutomation: {
          enabled: true,
          status: "awaiting",
          summary: `Project: ${path.basename(projectA)}; branch: ${skippedSessionId}; target: main; remote: origin; planned operations: checkout, fetch, merge, push, cleanup.`,
          canRun: true,
          canSkip: true,
        },
      });
      await expectNoGitCommands();

      const skipped = await apiRequest(
        "POST",
        `/api/session/${skippedSessionId}/git-automation/skip`,
      );
      expect(skipped.json()).toMatchObject({ status: "skipped" });
      await expectNoGitCommands();

      const summary = await apiRequest(
        "GET",
        `/api/session/${encodeURIComponent(conflictSessionId)}/git-automation`,
      );
      expect(summary.statusCode).toBe(200);
      expect(summary.json()).toMatchObject({
        enabled: true,
        gitAutomation: {
          enabled: true,
          status: "awaiting",
          summary: `Project: ${path.basename(projectA)}; branch: ${conflictBranch}; target: main; remote: origin; planned operations: checkout, fetch, merge, push, cleanup.`,
          canRun: true,
          canSkip: true,
        },
      });
      await expectNoGitCommands();

      const run = await apiRequest(
        "POST",
        `/api/session/${encodeURIComponent(conflictSessionId)}/git-automation/run`,
      );
      expect(run.statusCode).toBe(200);
      const runBody = run.json();
      expect(runBody).toMatchObject({ status: "failed", error: expect.any(String) });

      const failedSummary = await apiRequest(
        "GET",
        `/api/session/${encodeURIComponent(conflictSessionId)}/git-automation`,
      );
      expect(failedSummary.statusCode).toBe(200);
      const gitAutomation = failedSummary.json().gitAutomation as Record<string, unknown>;
      expect(gitAutomation).toMatchObject({
        status: "failed",
        error: expect.any(String),
      });
      expect.soft(runBody.error).not.toMatch(/Command failed|CONFLICT|merge conflict/i);
      expect.soft(gitAutomation.error).not.toMatch(/Command failed|CONFLICT|merge conflict/i);

      expect(run.json().summary).toMatch(/manual recovery/i);

      const commands = (await readFile(recorder.commandLog, "utf8")).trim().split(/\r?\n/);
      expect(commands).toEqual([
        "checkout main",
        "fetch origin main",
        `merge --no-edit ${conflictBranch}`,
      ]);
      expect(commands.join("\n")).not.toMatch(
        /merge --abort|-Xours|-Xtheirs|push|worktree remove|branch -D/i,
      );
    } finally {
      recorder.restore();
    }
  });
});
