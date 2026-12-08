#!/usr/bin/env node
import { spawn } from "node:child_process";

const invocations = [
	{
		mode: "default",
		args: ["--grep-invert", "@global-app"],
		globalApp: false,
	},
	{
		mode: "global-app",
		args: ["--grep", "@global-app"],
		globalApp: true,
	},
];

let failed = false;

for (const invocation of invocations) {
	const env = { ...process.env };
	if (invocation.globalApp) {
		env.PLAYWRIGHT_GLOBAL_APP = "1";
	} else {
		delete env.PLAYWRIGHT_GLOBAL_APP;
	}

	console.log(`\nRunning ${invocation.mode} E2E tests...`);
	const child = spawn(
		"pnpm",
		["exec", "playwright", "test", ...invocation.args],
		{
			env,
			stdio: "inherit",
			shell: process.platform === "win32",
		},
	);

	const result = await new Promise((resolve) => {
		child.once("error", (error) => resolve({ error }));
		child.once("close", (code, signal) => resolve({ code, signal }));
	});

	if (result.error) {
		console.error(`Could not start ${invocation.mode} E2E tests:`, result.error);
		failed = true;
	} else if (result.code !== 0 || result.signal !== null) {
		console.error(
			`${invocation.mode} E2E tests failed${result.signal ? ` (${result.signal})` : ` (exit ${result.code})`}.`,
		);
		failed = true;
	}
}

if (failed) {
	process.exitCode = 1;
}
