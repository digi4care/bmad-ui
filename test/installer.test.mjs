import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));

test("npm package includes pnpm workspace policy", () => {
	const packOutput = execFileSync(
		"npm",
		["pack", "--dry-run", "--json", "--ignore-scripts"],
		{ cwd: projectRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
	);
	const files = JSON.parse(packOutput)[0].files.map(({ path }) => path);

	assert.ok(files.includes("_bmad-ui/pnpm-workspace.yaml"));
});

test("installer copies pnpm workspace policy into the target project", () => {
	const target = mkdtempSync(join(tmpdir(), "bmad-ui-installer-"));
	try {
		execFileSync(process.execPath, [join(projectRoot, "bin/install.mjs"), "install"], {
			cwd: target,
			stdio: "ignore",
		});
		const workspaceFile = readFileSync(
			join(target, "_bmad-ui", "pnpm-workspace.yaml"),
			"utf8",
		);

		assert.match(workspaceFile, /esbuild:\s*true/);
		assert.match(workspaceFile, /'@biomejs\/biome':\s*true/);
	} finally {
		rmSync(target, { recursive: true, force: true });
	}
});
