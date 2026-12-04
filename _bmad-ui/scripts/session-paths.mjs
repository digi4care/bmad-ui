import { homedir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export function resolveAppPaths(scriptDirectory, env = process.env) {
	const appRoot = resolve(scriptDirectory, "..");
	const projectRoot = dirname(appRoot);

	return {
		appRoot,
		projectRoot,
		sessionsFile: env.BMAD_UI_SESSIONS_FILE
			? resolve(env.BMAD_UI_SESSIONS_FILE)
			: join(appRoot, "agents", "agent-sessions.json"),
		skillsConfigPath: join(appRoot, "agents", "skills-config.json"),
	};
}

export function getCopilotSessionStateDir(
	env = process.env,
	homeDirectory = homedir(),
) {
	return env.COPILOT_SESSION_STATE_DIR
		? resolve(env.COPILOT_SESSION_STATE_DIR)
		: join(homeDirectory, ".copilot", "session-state");
}

export function getVSCodeWorkspaceStorageDirs({
	env = process.env,
	platform = process.platform,
	homeDirectory = homedir(),
} = {}) {
	if (env.VSCODE_WORKSPACE_STORAGE_DIR) {
		return [resolve(env.VSCODE_WORKSPACE_STORAGE_DIR)];
	}

	const paths = platform === "win32" ? win32 : { join, resolve };
	let appDataRoot;

	if (platform === "darwin") {
		appDataRoot = paths.join(homeDirectory, "Library", "Application Support");
	} else if (platform === "win32") {
		appDataRoot = env.APPDATA
			? paths.resolve(env.APPDATA)
			: paths.join(homeDirectory, "AppData", "Roaming");
	} else {
		appDataRoot = paths.resolve(
			env.XDG_CONFIG_HOME || paths.join(homeDirectory, ".config"),
		);
	}

	return ["Code", "Code - Insiders"].map((product) =>
		paths.join(appDataRoot, product, "User", "workspaceStorage"),
	);
}

export function isProjectWorkspace(folder, projectRoot) {
	if (typeof folder !== "string") return false;

	let workspacePath = folder;
	if (folder.startsWith("file:")) {
		try {
			workspacePath = fileURLToPath(folder);
		} catch {
			return false;
		}
	}

	const normalize = process.platform === "win32" ? win32.resolve : resolve;
	const candidate = normalize(workspacePath);
	const project = normalize(projectRoot);
	return process.platform === "win32"
		? candidate.toLowerCase() === project.toLowerCase()
		: candidate === project;
}
