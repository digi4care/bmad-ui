import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  resolveProjectDataDirectory,
  resolveProjectIdentity,
  resolveUserDirectories,
} from "./platform-paths.ts";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function createTemporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "bmad-ui-paths-"));
  temporaryRoots.push(root);
  return root;
}

describe("resolveUserDirectories", () => {
  it("uses the selected platform's app config and data conventions", () => {
    expect(
      resolveUserDirectories({
        platform: "linux",
        homeDirectory: "/home/alice",
        env: {},
      }),
    ).toEqual({
      configDir: "/home/alice/.config/bmad-ui",
      dataDir: "/home/alice/.local/share/bmad-ui",
    });

    expect(
      resolveUserDirectories({
        platform: "linux",
        homeDirectory: "/home/alice",
        env: {
          XDG_CONFIG_HOME: "/mnt/config",
          XDG_DATA_HOME: "/mnt/data",
        },
      }),
    ).toEqual({
      configDir: "/mnt/config/bmad-ui",
      dataDir: "/mnt/data/bmad-ui",
    });

    expect(
      resolveUserDirectories({
        platform: "darwin",
        homeDirectory: "/Users/alice",
        env: {},
      }),
    ).toEqual({
      configDir: "/Users/alice/Library/Application Support/bmad-ui/config",
      dataDir: "/Users/alice/Library/Application Support/bmad-ui/data",
    });

    expect(
      resolveUserDirectories({
        platform: "win32",
        homeDirectory: "C:\\Users\\Alice",
        env: {
          APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
          LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
        },
      }),
    ).toEqual({
      configDir: "C:\\Users\\Alice\\AppData\\Roaming\\bmad-ui",
      dataDir: "C:\\Users\\Alice\\AppData\\Local\\bmad-ui",
    });
  });
  it("uses safe defaults for relative XDG values and Windows environment defaults", () => {
    expect(
      resolveUserDirectories({
        platform: "linux",
        homeDirectory: "/home/alice",
        env: {
          XDG_CONFIG_HOME: "relative-config",
          XDG_DATA_HOME: "relative-data",
        },
      }),
    ).toEqual({
      configDir: "/home/alice/.config/bmad-ui",
      dataDir: "/home/alice/.local/share/bmad-ui",
    });

    expect(
      resolveUserDirectories({
        platform: "win32",
        homeDirectory: "C:\\Users\\Alice",
        env: {},
      }),
    ).toEqual({
      configDir: "C:\\Users\\Alice\\AppData\\Roaming\\bmad-ui",
      dataDir: "C:\\Users\\Alice\\AppData\\Local\\bmad-ui",
    });
  });
});

describe("resolveProjectIdentity", () => {
  it("resolves symlink aliases to the same existing project directory", async () => {
    const root = await createTemporaryRoot();
    const project = join(root, "project");
    const alias = join(root, "alias");
    await mkdir(project);
    await symlink(project, alias, process.platform === "win32" ? "junction" : "dir");

    expect(await resolveProjectIdentity(alias)).toBe(await realpath(project));
  });

  it("rejects relative paths and existing non-directories", async () => {
    const root = await createTemporaryRoot();
    const file = join(root, "file.txt");
    await writeFile(file, "content");

    await expect(resolveProjectIdentity("relative/project")).rejects.toThrow(
      "must be an absolute path",
    );
    await expect(resolveProjectIdentity(file)).rejects.toThrow("not a directory");
  });
});
describe("resolveProjectDataDirectory", () => {
  it("uses opaque per-project keys and treats Windows path casing as equivalent", () => {
    const windowsOptions = { dataDir: "/user-data", platform: "win32" as const };
    const alpha = resolveProjectDataDirectory("C:\\Projects\\Alpha", windowsOptions);

    expect(alpha).toBe(resolveProjectDataDirectory("c:\\projects\\alpha", windowsOptions));
    expect(alpha).not.toContain("Alpha");
    expect(alpha).not.toBe(resolveProjectDataDirectory("C:\\Projects\\Beta", windowsOptions));
  });
});
