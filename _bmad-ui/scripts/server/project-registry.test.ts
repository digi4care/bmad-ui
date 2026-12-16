import { mkdir, mkdtemp, readFile, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createProjectRegistry } from "./project-registry.ts";
import { resolveProjectDataDirectory } from "./platform-paths.ts";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function createTemporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "bmad-ui-registry-"));
  temporaryRoots.push(root);
  return root;
}

function createClock() {
  let tick = 0;
  return () => new Date(Date.UTC(2025, 0, 1, 0, 0, tick++));
}

describe("project registry", () => {
  it("opens BMAD and greenfield directories and persists state outside both", async () => {
    const root = await createTemporaryRoot();
    const dataDir = join(root, "user-data");
    const greenfield = join(root, "greenfield");
    const bmadProject = join(root, "bmad-project");
    await mkdir(greenfield);
    await mkdir(join(bmadProject, "_bmad"), { recursive: true });

    const registry = createProjectRegistry({ dataDir, now: createClock() });
    const openedGreenfield = await registry.open(greenfield);
    const openedBmadProject = await registry.open(bmadProject);

    expect(registry.getState()).toEqual({
      activeProjectId: bmadProject,
      recentProjects: [openedBmadProject, openedGreenfield],
    });
    expect(await readFile(join(dataDir, "project-registry.json"), "utf8")).toContain(bmadProject);
    expect(await readFile(join(greenfield, "project-registry.json")).catch(() => null)).toBeNull();
    expect(await readFile(join(bmadProject, "project-registry.json")).catch(() => null)).toBeNull();

    const restored = createProjectRegistry({ dataDir });
    expect(await restored.load()).toEqual(registry.getState());
  });

  it("deduplicates symlink aliases and restores the most recently opened active project", async () => {
    const root = await createTemporaryRoot();
    const dataDir = join(root, "user-data");
    const first = join(root, "first-project");
    const second = join(root, "second-project");
    const alias = join(root, "first-alias");
    await Promise.all([mkdir(first), mkdir(second)]);
    await symlink(first, alias, "dir");

    const registry = createProjectRegistry({ dataDir, now: createClock() });
    await registry.open(first);
    await registry.open(second);
    await registry.open(alias);
    const state = registry.getState();

    expect(state.activeProjectId).toBe(first);
    expect(state.recentProjects.map((project) => project.id)).toEqual([first, second]);
    expect(state.recentProjects[0].lastOpenedAt > state.recentProjects[1].lastOpenedAt).toBe(true);

    const restored = createProjectRegistry({ dataDir });
    expect(await restored.load()).toEqual(state);
    expect(await restored.activate(second)).toMatchObject({ id: second, path: second });
    expect(restored.getState().activeProjectId).toBe(second);
  });

  it("does not reattach a missing or moved project during activation", async () => {
    const root = await createTemporaryRoot();
    const dataDir = join(root, "user-data");
    const missing = join(root, "missing-project");
    const moved = join(root, "project-to-move");
    await mkdir(missing);
    await mkdir(moved);

    const registry = createProjectRegistry({ dataDir, now: createClock() });
    await registry.open(missing);
    const originalMovedProject = await registry.open(moved);
    await rm(missing, { recursive: true });
    await rename(moved, join(root, "moved-project"));

    await expect(registry.activate(missing)).rejects.toThrow("no longer available");
    await expect(registry.activate(moved)).rejects.toThrow("no longer available");
    const movedProjectPath = join(root, "moved-project");
    const reopenedMovedProject = await registry.open(movedProjectPath);

    expect(reopenedMovedProject).toMatchObject({
      id: movedProjectPath,
      path: movedProjectPath,
    });
    expect(reopenedMovedProject.id).not.toBe(originalMovedProject.id);
    expect(resolveProjectDataDirectory(originalMovedProject.id, { dataDir })).not.toBe(
      resolveProjectDataDirectory(reopenedMovedProject.id, { dataDir }),
    );
    expect(registry.getState().activeProjectId).toBe(movedProjectPath);
  });

  it("caps the recent list while retaining the active project", async () => {
    const root = await createTemporaryRoot();
    const dataDir = join(root, "user-data");
    const projects = ["one", "two", "three"].map((name) => join(root, name));
    await Promise.all(projects.map((project) => mkdir(project)));

    const registry = createProjectRegistry({ dataDir, maxRecentProjects: 2, now: createClock() });
    for (const project of projects) await registry.open(project);

    expect(registry.getState().recentProjects.map((project) => project.id)).toEqual(
      projects.slice(1).reverse(),
    );
    expect(registry.getState().activeProjectId).toBe(projects[2]);
  });
  it("keeps the active project and recents unchanged when persistence fails", async () => {
    const root = await createTemporaryRoot();
    const dataDir = join(root, "user-data");
    const alpha = join(root, "alpha");
    const beta = join(root, "beta");
    await Promise.all([mkdir(alpha), mkdir(beta)]);

    const registry = createProjectRegistry({ dataDir, now: createClock() });
    await registry.open(alpha);
    const previousState = registry.getState();
    await rm(join(dataDir, "project-registry.json"));
    await mkdir(join(dataDir, "project-registry.json"));

    await expect(registry.open(beta)).rejects.toMatchObject({ code: "EISDIR" });
    expect(registry.getState()).toEqual(previousState);
  });
});
