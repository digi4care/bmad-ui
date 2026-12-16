import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { acpSessionManager } from "../acp-session-manager.ts";
import { setActiveProjectRoot } from "../project-context.ts";
import { getProjectPaths } from "../paths.ts";
import type { HarnessRuntimeConfig } from "../harness-registry.ts";
import { fakeAcpAgentScript, type FakeAgentCapture } from "../runtime/acp-test-agent.ts";
import { handleApiRequest } from "./index.ts";
import type { HarnessRegistryPort } from "./harnesses.ts";

const temporaryRoots: string[] = [];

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
    json: () => JSON.parse(body) as { sessionId?: string; status?: string; error?: string },
  };
}

async function createAcpFixture(mode: "stream" | "permission" = "stream"): Promise<{
  capturePath: string;
  projectRoot: string;
  registry: HarnessRegistryPort;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-workflow-status-acp-"));
  temporaryRoots.push(root);
  const projectRoot = path.join(root, "project");
  const capturePath = path.join(root, "selected-agent.json");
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
  const registry: HarnessRegistryPort = {
    list: async () => [selected],
    create: async (input) => input,
    update: async (_id, input) => input,
    setEnabled: async (_id, enabled) => ({ ...selected, enabled }),
    remove: async () => true,
    getRuntimeConfig: async (id) => {
      if (id !== selected.id) throw new Error("Harness not found");
      return selected;
    },
  };

  setActiveProjectRoot(projectRoot);
  const { sprintStatusFile } = getProjectPaths();
  await mkdir(path.dirname(sprintStatusFile), { recursive: true });
  await writeFile(sprintStatusFile, "7-4-dev-story-status: ready-for-dev\n", "utf8");
  return { capturePath, projectRoot, registry };
}

async function callApi(pathname: string, body: object, harnessRegistry: HarnessRegistryPort) {
  const req = Readable.from([JSON.stringify(body)]);
  req.method = "POST";
  const result = response();
  const handled = await handleApiRequest(
    new URL(pathname, "http://localhost"),
    req as IncomingMessage,
    result.res,
    { harnessRegistry },
  );
  expect(handled).toBe(true);
  return result;
}

async function waitForCapture(capturePath: string, prompt: string): Promise<FakeAgentCapture> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      const capture = JSON.parse(await readFile(capturePath, "utf8")) as FakeAgentCapture;
      if (capture.prompt?.includes(prompt)) return capture;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("The selected ACP did not capture the expected story prompt");
}

async function waitForPermissionPending(capturePath: string): Promise<FakeAgentCapture> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      const capture = JSON.parse(await readFile(capturePath, "utf8")) as FakeAgentCapture;
      if (capture.permissionPending === true && capture.permissionRequest) return capture;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("The selected ACP did not request permission");
}

async function waitForPermissionRequestId(acpSessionId: string): Promise<string> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const events = acpSessionManager.bufferedEvents(acpSessionId) ?? [];
    const request = events.find((event) => event.type === "permission_request");
    if (request && typeof request.requestId === "string") return request.requestId;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("The selected ACP permission request id was not recorded");
}
async function waitForStoryStatus(
  sprintStatusFile: string,
  storyId: string,
  status: string,
): Promise<string> {
  const deadline = Date.now() + 5_000;
  const expectedStatus = new RegExp(`^${storyId}: ${status}$`, "m");
  while (Date.now() < deadline) {
    const sprintStatus = await readFile(sprintStatusFile, "utf8");
    if (expectedStatus.test(sprintStatus)) return sprintStatus;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Sprint story ${storyId} did not reach ${status}`);
}

async function waitForPromptCompletion(acpSessionId: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const events = acpSessionManager.bufferedEvents(acpSessionId) ?? [];
    const completed = events.find((event) => event.type === "prompt_completed");
    if (completed) return completed;
    const failed = events.find((event) => event.type === "session_error");
    if (failed) throw new Error(`Selected ACP prompt failed: ${String(failed.message)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("The selected ACP did not complete the story prompt");
}

afterEach(async () => {
  await acpSessionManager.shutdown();
  setActiveProjectRoot(null);
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("selected ACP dev-story status lifecycle", () => {
  it("moves the sprint story to in-progress at start and review after successful completion", async () => {
    const fixture = await createAcpFixture();
    const storyId = "7-4-dev-story-status";
    const started = await callApi(
      "/api/workflow/run-skill",
      { skill: "bmad-dev-story", storyId },
      fixture.registry,
    );
    expect(started.statusCode).toBe(202);
    expect(started.json()).toMatchObject({ status: "started" });

    const { sprintStatusFile } = getProjectPaths();
    const statusAtStart = await readFile(sprintStatusFile, "utf8");
    const capture = await waitForCapture(fixture.capturePath, `/bmad-dev-story ${storyId}`);
    expect(capture).toMatchObject({ cwd: fixture.projectRoot });
    const acpSessionId = acpSessionManager
      .list()
      .find((session) => session.projectRoot === fixture.projectRoot)?.id;
    expect(acpSessionId).toBeDefined();
    if (!acpSessionId) throw new Error("Expected selected ACP session ID");
    const completion = await waitForPromptCompletion(acpSessionId);
    expect(completion).toMatchObject({ type: "prompt_completed", stopReason: "end_turn" });
    const statusAtCompletion = await waitForStoryStatus(sprintStatusFile, storyId, "review");
    expect(statusAtStart).toMatch(new RegExp(`^${storyId}: in-progress$`, "m"));
    expect(statusAtCompletion).toMatch(new RegExp(`^${storyId}: review$`, "m"));
  }, 10_000);
});

describe("selected ACP code-review status lifecycle", () => {
  it("moves the sprint story to done after successful completion", async () => {
    const fixture = await createAcpFixture("permission");
    const storyId = "7-4-code-review-status";
    const { sprintStatusFile } = getProjectPaths();
    await writeFile(sprintStatusFile, `${storyId}: in-progress\n`, "utf8");

    const started = await callApi(
      "/api/workflow/run-skill",
      { skill: "bmad-code-review", storyId },
      fixture.registry,
    );
    expect(started.statusCode).toBe(202);
    expect(started.json()).toMatchObject({ status: "started" });

    const capture = await waitForCapture(fixture.capturePath, `/bmad-code-review ${storyId}`);
    expect(capture).toMatchObject({ cwd: fixture.projectRoot });
    const permissionCapture = await waitForPermissionPending(fixture.capturePath);
    expect(permissionCapture.permissionPending).toBe(true);

    const acpSessionId = acpSessionManager
      .list()
      .find((session) => session.projectRoot === fixture.projectRoot)?.id;
    expect(acpSessionId).toBeDefined();
    if (!acpSessionId) throw new Error("Expected selected ACP session ID");

    const statusBeforeCompletion = await readFile(sprintStatusFile, "utf8");
    expect(statusBeforeCompletion).toMatch(new RegExp(`^${storyId}: in-progress$`, "m"));

    const permissionRequestId = await waitForPermissionRequestId(acpSessionId);
    acpSessionManager.resolvePermission(acpSessionId, permissionRequestId, { optionId: "allow-once" });

    const completion = await waitForPromptCompletion(acpSessionId);
    expect(completion).toMatchObject({ type: "prompt_completed", stopReason: "end_turn" });
    await waitForStoryStatus(sprintStatusFile, storyId, "done");
    const statusAtCompletion = await readFile(sprintStatusFile, "utf8");

    expect(statusAtCompletion).toMatch(new RegExp(`^${storyId}: done$`, "m"));
  }, 10_000);
});
