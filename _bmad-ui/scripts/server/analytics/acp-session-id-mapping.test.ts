import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { getProjectPaths } from "../paths.ts";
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

describe("ACP persisted session ID mapping", () => {
  it("uses the manager/directory ID as acpSessionId, not the protocol agentSessionId", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-acp-id-map-"));
    const projectRoot = path.join(tempDirectory, "project");
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    setActiveProjectRoot(projectRoot);

    const dataDir = resolveProjectDataDirectory(projectRoot);
    const managerId = "acp-manager-1";
    const protocolId = "protocol-agent-9";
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
        agentSessionId: protocolId,
        lastError: null,
      }),
    );
    await writeFile(path.join(acpSessionDir, "events.jsonl"), `${JSON.stringify({ type: "session_status", status: "closed" })}\n`);

    const store = await readAnalyticsStore();
    expect(store.sessions[managerId]).toMatchObject({
      sessionId: managerId,
      acpSessionId: managerId,
      usage: null,
    });
    expect(store.sessions[managerId]?.acpSessionId).not.toBe(protocolId);
  });
});