import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { serviceChildLaunchGate } from "./runtime/sessions.ts";
import { checkHarnessConnection, resolveHarnessWorkingDirectory } from "./harness-connection.ts";
import type { HarnessRuntimeConfig } from "./harness-registry.ts";

const temporaryRoots: string[] = [];
const fakeAgent = `
import * as acp from "@agentclientprotocol/sdk"
import { Readable, Writable } from "node:stream"
const app = acp.agent({ name: "test-acp-agent" })
app.onRequest(acp.methods.agent.initialize, () => ({
  protocolVersion: acp.PROTOCOL_VERSION,
  agentCapabilities: { loadSession: false },
}))
app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
`;

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

function harness(command: string, args: string[] = []): HarnessRuntimeConfig {
  return {
    id: "harness-1",
    label: "Test ACP",
    command,
    args,
    cwd: null,
    enabled: true,
    env: {},
  };
}

describe("ACP harness connection check", () => {
  it("completes ACP initialize against a configured stdio agent", async () => {
    const result = await checkHarnessConnection(
      harness(process.execPath, ["--input-type=module", "-e", fakeAgent]),
      process.cwd(),
      5_000,
    );

    expect(result).toMatchObject({ ok: true, protocolVersion: 1 });
  });

  // These checks exercise real child processes; fake timers cannot advance a subprocess clock.
  it.each([
    {
      name: "missing command",
      command: "bmad-ui-no-such-acp-command",
      args: [],
      timeoutMs: 1_000,
      code: "command-not-found",
    },
    {
      name: "non-ACP command",
      command: process.execPath,
      args: ["-e", "process.stdout.write('ordinary output')"],
      timeoutMs: 1_000,
      code: "not-acp",
    },
    {
      name: "early exit",
      command: process.execPath,
      args: ["-e", "process.exit(7)"],
      timeoutMs: 1_000,
      code: "early-exit",
    },
    {
      name: "initialize timeout",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 100,
      code: "timeout",
    },
  ])("reports an actionable result for $name", async ({ command, args, timeoutMs, code }) => {
    const result = await checkHarnessConnection(harness(command, args), process.cwd(), timeoutMs);

    expect(result).toMatchObject({ ok: false, code });
    if (!result.ok) expect(result.message).not.toContain("ordinary output");
  });
  it("stops descendants of a timed-out connection check", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-harness-child-"));
    temporaryRoots.push(root);
    const pidFile = path.join(root, "descendant.pid");
    const descendant = `
      process.on("SIGTERM", () => {})
      setInterval(() => {}, 1_000)
    `;
    const parent = `
      import { spawn } from "node:child_process"
      import { writeFileSync } from "node:fs"
      const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], { stdio: "ignore" })
      writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))
      setInterval(() => {}, 1_000)
    `;
    let descendantPid: number | undefined;
    try {
      const result = await checkHarnessConnection(
        harness(process.execPath, ["--input-type=module", "-e", parent]),
        process.cwd(),
        250,
      );
      descendantPid = Number(await readFile(pidFile, "utf8"));
      expect(result).toMatchObject({ ok: false, code: "timeout" });
      expect(() => process.kill(descendantPid!, 0)).toThrow();
    } finally {
      if (descendantPid) {
        try {
          process.kill(descendantPid, "SIGKILL");
        } catch {
          // The tree cleanup may already have stopped it.
        }
      }
    }
  });

  it("rejects working directories that resolve outside the project", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-harness-cwd-"));
    temporaryRoots.push(root);
    const project = path.join(root, "project");
    const outside = path.join(root, "outside");
    await Promise.all([mkdir(project), mkdir(outside)]);
    await symlink(
      outside,
      path.join(project, "linked-outside"),
      process.platform === "win32" ? "junction" : "dir",
    );

    await expect(resolveHarnessWorkingDirectory(project, "linked-outside")).rejects.toThrow();
  });
  it("does not spawn a harness after child-launch admission closes", async () => {
    serviceChildLaunchGate.close();

    await expect(
      checkHarnessConnection(harness(process.execPath, ["-e", "process.exit(0)"]), process.cwd()),
    ).rejects.toThrow("Child process launch admission is closed");
  });
});
