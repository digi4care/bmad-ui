import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts";
import { resolveProjectDataDirectory } from "../platform-paths.ts";
import { readAnalyticsStore } from "./store.ts";

const originalRoot = getActiveProjectRoot();
const originalXdgDataHome = process.env.XDG_DATA_HOME;
let tempDirectory: string | null = null;

afterEach(() => {
  setActiveProjectRoot(originalRoot);
  if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdgDataHome;
  if (tempDirectory) void rm(tempDirectory, { recursive: true, force: true });
  tempDirectory = null;
});

describe("ACP usage_update preservation", () => {
  it("preserves actual ACP usage_update fields without Copilot token coercion", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-acp-usage-"));
    const projectRoot = path.join(tempDirectory, "project");
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    setActiveProjectRoot(projectRoot);

    const dataDir = resolveProjectDataDirectory(projectRoot);
    const managerId = "acp-usage-1";
    const acpSessionDir = path.join(dataDir, "agents", "acp-sessions", managerId);
    await mkdir(acpSessionDir, { recursive: true });
    await writeFile(
      path.join(acpSessionDir, "session.json"),
      JSON.stringify({
        id: managerId,
        harnessId: "harness-a",
        harnessLabel: "ACP Harness",
        projectRoot,
        status: "closed",
        createdAt: "2025-01-01T00:00:00.000Z",
        endedAt: "2025-01-01T00:01:00.000Z",
        agentSessionId: "protocol-agent-9",
        lastError: null,
      }),
    );
    await writeFile(
      path.join(acpSessionDir, "events.jsonl"),
      `${JSON.stringify({
        seq: 1,
        type: "usage_update",
        used: 123,
        size: 456,
        cost: { amount: 0.1, currency: "USD" },
      })}\n`,
    );

    const store = await readAnalyticsStore();
    expect(store.sessions[managerId]).toMatchObject({
      sessionId: managerId,
      usage: null,
      acpUsage: {
        used: 123,
        size: 456,
        cost: { amount: 0.1, currency: "USD" },
      },
    });
  });

  it("does not fabricate ACP usage when no usage_update event exists", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-acp-usage-none-"));
    const projectRoot = path.join(tempDirectory, "project");
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    setActiveProjectRoot(projectRoot);

    const dataDir = resolveProjectDataDirectory(projectRoot);
    const managerId = "acp-usage-none";
    const acpSessionDir = path.join(dataDir, "agents", "acp-sessions", managerId);
    await mkdir(acpSessionDir, { recursive: true });
    await writeFile(
      path.join(acpSessionDir, "session.json"),
      JSON.stringify({
        id: managerId,
        harnessId: "harness-a",
        harnessLabel: "ACP Harness",
        projectRoot,
        status: "closed",
        createdAt: "2025-01-01T00:00:00.000Z",
        endedAt: "2025-01-01T00:01:00.000Z",
        agentSessionId: "protocol-agent-9",
        lastError: null,
      }),
    );
    await writeFile(
      path.join(acpSessionDir, "events.jsonl"),
      `${JSON.stringify({ seq: 1, type: "session_status", status: "closed" })}\n`,
    );

    const store = await readAnalyticsStore();
    expect(store.sessions[managerId]).toMatchObject({
      sessionId: managerId,
      usage: null,
    });
    expect(store.sessions[managerId]?.acpUsage).toBeUndefined();
  });
});
