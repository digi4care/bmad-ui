import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts";
import { resolveProjectDataDirectory } from "../platform-paths.ts";
import { buildOverviewPayload } from "./overview.ts";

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

describe("overview API surfaces ACP analytics sessions", () => {
  it("includes a synthetic ACP session without Copilot logs", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-overview-acp-"));
    const projectRoot = path.join(tempDirectory, "project");
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    setActiveProjectRoot(projectRoot);

    const dataDir = resolveProjectDataDirectory(projectRoot);
    const acpSessionId = "acp-overview-a";
    const acpDir = path.join(dataDir, "agents", "acp-sessions", acpSessionId);
    await mkdir(acpDir, { recursive: true });
    await writeFile(
      path.join(acpDir, "session.json"),
      JSON.stringify({
        id: acpSessionId,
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

    const payload = await buildOverviewPayload();
    const sessions = payload.runtimeState.sessions as Array<Record<string, unknown>>;
    const acpSession = sessions.find((session) => session.id === acpSessionId);
    expect(acpSession).toBeDefined();
    expect(acpSession).toMatchObject({
      id: acpSessionId,
      status: "closed",
      acpSessionId: acpSessionId,
    });
  });
});
