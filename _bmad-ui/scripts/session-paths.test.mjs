import { dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import {
  getCopilotSessionStateDir,
  getVSCodeWorkspaceStorageDirs,
  isProjectWorkspace,
  resolveAppPaths,
} from "./session-paths.mjs";

const SCRIPT_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(SCRIPT_DIRECTORY, "..");
const PROJECT_ROOT = dirname(APP_ROOT);

function expectedWorkspaceStorageDirs(pathApi, appDataRoot) {
  return ["Code", "Code - Insiders"].map((product) =>
    pathApi.join(appDataRoot, product, "User", "workspaceStorage"),
  );
}

describe("getCopilotSessionStateDir", () => {
  it("uses the home-directory default", () => {
    expect(getCopilotSessionStateDir({}, "/home/tester")).toBe(
      join("/home/tester", ".copilot", "session-state"),
    );
  });

  it("uses COPILOT_SESSION_STATE_DIR when set", () => {
    expect(
      getCopilotSessionStateDir(
        { COPILOT_SESSION_STATE_DIR: "/custom/copilot/state" },
        "/home/tester",
      ),
    ).toBe(resolve("/custom/copilot/state"));
  });
});

describe("getVSCodeWorkspaceStorageDirs", () => {
  it("uses VSCODE_WORKSPACE_STORAGE_DIR when set", () => {
    expect(
      getVSCodeWorkspaceStorageDirs({
        env: { VSCODE_WORKSPACE_STORAGE_DIR: "/custom/vscode/storage" },
        platform: "linux",
        homeDirectory: "/home/tester",
      }),
    ).toEqual([resolve("/custom/vscode/storage")]);
  });

  it("uses the macOS Application Support default for both products", () => {
    const appDataRoot = join("/Users/tester", "Library", "Application Support");

    expect(
      getVSCodeWorkspaceStorageDirs({
        env: {},
        platform: "darwin",
        homeDirectory: "/Users/tester",
      }),
    ).toEqual(expectedWorkspaceStorageDirs({ join }, appDataRoot));
  });

  it("uses APPDATA for the Windows default for both products", () => {
    const appDataRoot = "C:\\Users\\tester\\AppData\\Roaming";

    expect(
      getVSCodeWorkspaceStorageDirs({
        env: { APPDATA: appDataRoot },
        platform: "win32",
        homeDirectory: "C:\\Users\\tester",
      }),
    ).toEqual(expectedWorkspaceStorageDirs(win32, appDataRoot));
  });

  it("uses XDG_CONFIG_HOME for the Linux default for both products", () => {
    const appDataRoot = "/custom/config";

    expect(
      getVSCodeWorkspaceStorageDirs({
        env: { XDG_CONFIG_HOME: appDataRoot },
        platform: "linux",
        homeDirectory: "/home/tester",
      }),
    ).toEqual(expectedWorkspaceStorageDirs({ join }, appDataRoot));
  });

  it("uses the home .config fallback for Linux when XDG_CONFIG_HOME is unset", () => {
    const appDataRoot = join("/home/tester", ".config");

    expect(
      getVSCodeWorkspaceStorageDirs({
        env: {},
        platform: "linux",
        homeDirectory: "/home/tester",
      }),
    ).toEqual(expectedWorkspaceStorageDirs({ join }, appDataRoot));
  });
});

describe("resolveAppPaths", () => {
  it("returns app-relative defaults", () => {
    expect(resolveAppPaths(SCRIPT_DIRECTORY, {})).toEqual({
      appRoot: APP_ROOT,
      projectRoot: PROJECT_ROOT,
      sessionsFile: join(APP_ROOT, "agents", "agent-sessions.json"),
      skillsConfigPath: join(APP_ROOT, "agents", "skills-config.json"),
    });
  });

  it("uses BMAD_UI_SESSIONS_FILE when set", () => {
    const sessionsFile = resolve(PROJECT_ROOT, "custom-sessions.json");

    expect(
      resolveAppPaths(SCRIPT_DIRECTORY, {
        BMAD_UI_SESSIONS_FILE: sessionsFile,
      }),
    ).toEqual({
      appRoot: APP_ROOT,
      projectRoot: PROJECT_ROOT,
      sessionsFile,
      skillsConfigPath: join(APP_ROOT, "agents", "skills-config.json"),
    });
  });
});

describe("isProjectWorkspace", () => {
  it("matches the exact checkout path and its file URI", () => {
    expect(isProjectWorkspace(PROJECT_ROOT, PROJECT_ROOT)).toBe(true);
    expect(isProjectWorkspace(pathToFileURL(PROJECT_ROOT).href, PROJECT_ROOT)).toBe(true);
  });

  it("rejects a different project root", () => {
    const anotherRoot = resolve(PROJECT_ROOT, "..", "another-project");

    expect(isProjectWorkspace(anotherRoot, PROJECT_ROOT)).toBe(false);
  });
});
