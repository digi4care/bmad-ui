import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { acquireStartLock } from "../bin/start-lock.mjs";
const projectRoot = fileURLToPath(new URL("../", import.meta.url));

test("a failed PID record write stops the launched process and only removes its own record", async () => {
	let persistChildPid;
	try {
		({ persistChildPid } = await import("../bin/persist-child-pid.mjs"));
	} catch {
		assert.fail("PID record rollback behavior is not implemented");
	}

	for (const { currentSecret, shouldRemove } of [
		{ currentSecret: "this-launch", shouldRemove: true },
		{ currentSecret: "another-launch", shouldRemove: false },
	]) {
		const record = { pid: null, controlSecret: "this-launch" };
		let current = { pid: null, controlSecret: currentSecret };
		let stoppedPid;
		let removed = false;

		await assert.rejects(
			persistChildPid(record, { pid: 12345 }, {
				writeRecord: async () => { throw new Error("disk full"); },
				stopTree: async (child) => { stoppedPid = child.pid; },
				readRecord: async () => current,
				removeRecord: async () => { removed = true; current = null; },
			}),
			/disk full/,
		);

		assert.equal(stoppedPid, 12345);
		assert.equal(removed, shouldRemove);
		assert.equal(current?.controlSecret, shouldRemove ? undefined : currentSecret);
	}
});

test("npm package includes pnpm workspace policy", () => {
	const packOutput = execSync("npm pack --dry-run --json --ignore-scripts", {
		cwd: projectRoot,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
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

test("concurrent starts have exactly one start-lock owner", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "bmad-ui-start-lock-"));
	try {
		const contenders = await Promise.all(
			Array.from({ length: 12 }, () => acquireStartLock(dataDir)),
		);
		const owners = contenders.filter(Boolean);
		assert.equal(owners.length, 1);
		await Promise.all(owners.map((owner) => owner.release()));
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
});


test("a stale start lock fails closed with manual recovery guidance", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "bmad-ui-stale-start-lock-"));
	try {
		const lockPath = join(dataDir, ".start.lock");
		const staleLock = JSON.stringify({ pid: 2_147_483_647, token: "stale" });
		await writeFile(lockPath, staleLock);
		await assert.rejects(acquireStartLock(dataDir), (error) => {
			assert.ok(error.message.includes(lockPath));
			assert.match(error.message, /2147483647/);
			assert.match(error.message, /Verify no server is running.*remove this lock file manually/);
			return true;
		});
		assert.equal(await readFile(lockPath, "utf8"), staleLock);
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
});
