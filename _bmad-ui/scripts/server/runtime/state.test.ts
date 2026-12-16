import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { parseRuntimeStateRobust } from "../analytics/store.ts";
import {
  getActiveProjectRoot,
  getProjectDataDirectory,
  setActiveProjectRoot,
} from "../project-context.ts";
import { getRuntimeStatePath, loadOrCreateRuntimeState, persistRuntimeState } from "./state.ts";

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

describe("runtime state compatibility", () => {
  it("reads project-local agent state when the new user-data file is absent and writes only to user data", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-runtime-state-"));
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    const projectRoot = path.join(tempDirectory, "project");
    setActiveProjectRoot(projectRoot);

    const legacyPath = path.join(projectRoot, "_bmad-ui", "agents", "runtime-state.json");
    const legacyRaw = JSON.stringify({
      status: "completed",
      startedAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-02T00:00:00.000Z",
      currentStage: "finish",
      dryRun: false,
      execute: true,
      nonInteractive: true,
      targetStory: null,
      parallelCandidate: null,
      sessions: [],
      notes: ["preserved project-local state"],
    });
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(legacyPath, legacyRaw);

    const loaded = await loadOrCreateRuntimeState();

    expect(loaded.status).toBe("completed");
    expect(loaded.notes).toEqual(["preserved project-local state"]);
    expect(existsSync(getRuntimeStatePath())).toBe(false);

    await persistRuntimeState(loaded);

    expect(existsSync(getRuntimeStatePath())).toBe(true);
    expect(await readFile(legacyPath, "utf8")).toBe(legacyRaw);
    expect(existsSync(path.join(getProjectDataDirectory(), "runtime-state.json"))).toBe(false);
    expect(JSON.parse(await readFile(getRuntimeStatePath(), "utf8")).status).toBe("completed");
  });

  it("retains the user-data-root runtime-state fallback and writes updates under agents", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-runtime-state-"));
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    setActiveProjectRoot(path.join(tempDirectory, "project"));

    const legacyPath = path.join(getProjectDataDirectory(), "runtime-state.json");
    await mkdir(path.dirname(legacyPath), { recursive: true });
    const legacyRaw = JSON.stringify({
      status: "completed",
      startedAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-02T00:00:00.000Z",
      currentStage: "finish",
      dryRun: false,
      execute: true,
      nonInteractive: true,
      targetStory: null,
      parallelCandidate: null,
      sessions: [],
      notes: ["preserved user-data state"],
    });
    await writeFile(legacyPath, legacyRaw);

    const loaded = await loadOrCreateRuntimeState();

    expect(loaded.status).toBe("completed");
    expect(loaded.notes).toEqual(["preserved user-data state"]);
    expect(existsSync(getRuntimeStatePath())).toBe(false);

    await persistRuntimeState(loaded);

    expect(existsSync(getRuntimeStatePath())).toBe(true);
    expect(await readFile(legacyPath, "utf8")).toBe(legacyRaw);
    expect(JSON.parse(await readFile(getRuntimeStatePath(), "utf8")).status).toBe("completed");
  });

  it("prefers new user-data agent state over both legacy locations", async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bmad-runtime-state-"));
    process.env.XDG_DATA_HOME = path.join(tempDirectory, "user-data");
    const projectRoot = path.join(tempDirectory, "project");
    setActiveProjectRoot(projectRoot);

    const userDataRootLegacyPath = path.join(getProjectDataDirectory(), "runtime-state.json");
    const projectLocalLegacyPath = path.join(
      projectRoot,
      "_bmad-ui",
      "agents",
      "runtime-state.json",
    );
    const newPath = getRuntimeStatePath();
    await Promise.all([
      mkdir(path.dirname(userDataRootLegacyPath), { recursive: true }),
      mkdir(path.dirname(projectLocalLegacyPath), { recursive: true }),
      mkdir(path.dirname(newPath), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(
        userDataRootLegacyPath,
        JSON.stringify({ status: "completed", notes: ["user-data-root state"] }),
      ),
      writeFile(
        projectLocalLegacyPath,
        JSON.stringify({ status: "completed", notes: ["project-local state"] }),
      ),
      writeFile(newPath, JSON.stringify({ status: "running", notes: ["new user-data state"] })),
    ]);

    const loaded = await loadOrCreateRuntimeState();

    expect(loaded.status).toBe("running");
    expect(loaded.notes).toEqual(["new user-data state"]);
  });
});
