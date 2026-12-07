import { link, mkdir, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const lockName = ".start.lock";

export async function acquireStartLock(dataDir) {
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	const lockPath = join(dataDir, lockName);
	const token = randomUUID();
	for (;;) {
		const temporaryPath = `${lockPath}.${token}.tmp`;
		const handle = await open(temporaryPath, "wx", 0o600);
		try {
			await handle.writeFile(JSON.stringify({ pid: process.pid, token }));
		} finally {
			await handle.close();
		}

		try {
			await link(temporaryPath, lockPath);
			await rm(temporaryPath, { force: true });
			break;
		} catch (error) {
			await rm(temporaryPath, { force: true });
			if (error.code !== "EEXIST") throw error;
			const owner = await readLockOwner(lockPath);
			if (owner && isProcessAlive(owner.pid)) return null;
			throw new Error(
				`Start lock at ${lockPath} has stale or unreadable owner PID ${owner?.pid ?? "unknown"}. Verify no server is running, then remove this lock file manually before retrying.`,
			);
		}
	}

	return {
		async release() {
			const owner = await readLockOwner(lockPath);
			if (owner?.token === token) await rm(lockPath, { force: true });
		},
	};
}

async function readLockOwner(lockPath) {
	try {
		return JSON.parse(await readFile(lockPath, "utf8"));
	} catch {
		return null;
	}
}

function isProcessAlive(pid) {
	if (!Number.isInteger(pid) || pid < 1) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code === "EPERM";
	}
}
