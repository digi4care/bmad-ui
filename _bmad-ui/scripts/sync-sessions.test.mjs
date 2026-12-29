/**
 * Unit tests for parseCLISessionContent in sync-sessions.mjs
 *
 * Tests cover ACs: 1, 2, 4
 * - human_turns / agent_turns counting
 * - git_commits / git_pushes detection
 * - abort → outcome "aborted"
 * - non-committing skill → outcome "delivered"
 * - error_count from session.error events
 * - subagent_count / subagent_tokens
 * - agent_active_minutes accumulation
 * - skip-completed guard (outcome + agent_active_minutes required)
 */

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { describe, expect, it } from "vite-plus/test";

const PROJECT_CWD = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const entryArg = process.argv[1];
const syncSessionsPath = fileURLToPath(new URL("./sync-sessions.mjs", import.meta.url));
if (entryArg && resolve(entryArg) === syncSessionsPath) {
  process.argv[1] = fileURLToPath(import.meta.url);
}
const { parseCLISessionContent } = await import("./sync-sessions.mjs");
process.argv[1] = entryArg;

function runSyncSessions(args, asImport = false) {
  const tempDir = mkdtempSync(resolve(tmpdir(), "sync-sessions-test-"));
  const scriptPath = fileURLToPath(new URL("./sync-sessions.mjs", import.meta.url));
  const commandArgs = asImport
    ? ["--input-type=module", "-e", `import(${JSON.stringify(scriptPath)})`]
    : [scriptPath, ...args];
  try {
    return execFileSync(process.execPath, commandArgs, {
      encoding: "utf8",
      env: {
        VITEST: "",
        BMAD_UI_SESSIONS_FILE: resolve(tempDir, "sessions.json"),
        COPILOT_SESSION_STATE_DIR: resolve(tempDir, "copilot"),
        VSCODE_WORKSPACE_STORAGE_DIR: resolve(tempDir, "vscode"),
        XDG_CONFIG_HOME: tempDir,
      },
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

describe("sync-sessions entry point", () => {
  it("runs one sync when invoked directly with --once", () => {
    const output = runSyncSessions(["--once"]);

    expect(output).toContain("[sync-sessions] Starting");
    expect(output).toContain("[sync-sessions] Done.");
  });

  it("does not start the daemon when imported", () => {
    expect(runSyncSessions([], true)).toBe("");
  });
});

function makeSession(events) {
  return events.map((e) => JSON.stringify(e)).join("\n");
}

function baseStart(ts = "2026-04-01T10:00:00.000Z") {
  return {
    type: "session.start",
    timestamp: ts,
    data: {
      selectedModel: "claude-sonnet-4.6",
      startTime: ts,
      context: { cwd: PROJECT_CWD },
    },
  };
}

const NON_COMMITTING = new Set(["bmad-code-review"]);

describe("parseCLISessionContent — human_turns filtering", () => {
  it("counts real user messages and excludes auto-injected XML", () => {
    const content = makeSession([
      baseStart(),
      {
        type: "user.message",
        timestamp: "2026-04-01T10:01:00.000Z",
        data: { content: "Please review this code." },
      },
      {
        type: "user.message",
        timestamp: "2026-04-01T10:02:00.000Z",
        data: {
          content:
            "<reminder>some injected context</reminder><current_datetime>now</current_datetime>",
        },
      },
      {
        type: "assistant.turn_end",
        timestamp: "2026-04-01T10:03:00.000Z",
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result).not.toBeNull();
    // First message has real content, second is stripped to empty → only 1 human turn
    expect(result.human_turns).toBe(1);
  });

  it("does not count messages with ≤10 chars after stripping XML", () => {
    const content = makeSession([
      baseStart(),
      {
        type: "user.message",
        timestamp: "2026-04-01T10:01:00.000Z",
        data: { content: "<reminder>big block</reminder>ok" },
      },
      {
        type: "assistant.turn_end",
        timestamp: "2026-04-01T10:02:00.000Z",
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    // "ok" is only 2 chars after stripping — not counted
    expect(result.human_turns).toBe(0);
  });
});

describe("parseCLISessionContent — git_commits and git_pushes", () => {
  it("counts bash git commit calls as git_commits", () => {
    const content = makeSession([
      baseStart(),
      {
        type: "tool.execution_start",
        data: {
          toolName: "bash",
          arguments: { command: "git commit -m 'feat: add tests'" },
        },
      },
      {
        type: "tool.execution_start",
        data: {
          toolName: "bash",
          arguments: { command: "git commit -m 'fix: oops'" },
        },
      },
      {
        type: "assistant.turn_end",
        timestamp: "2026-04-01T10:02:00.000Z",
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result.git_commits).toBe(2);
    expect(result.git_pushes).toBe(0);
    expect(result.outcome).toBe("committed");
  });

  it("counts bash git push calls and sets outcome to pushed", () => {
    const content = makeSession([
      baseStart(),
      {
        type: "tool.execution_start",
        data: {
          toolName: "bash",
          arguments: { command: "git push origin main" },
        },
      },
      {
        type: "assistant.turn_end",
        timestamp: "2026-04-01T10:02:00.000Z",
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result.git_pushes).toBe(1);
    expect(result.outcome).toBe("pushed");
  });

  it("recognizes commits and pushes after repeated quoted -c values", () => {
    const content = makeSession([
      baseStart(),
      {
        type: "tool.execution_start",
        data: {
          toolName: "bash",
          arguments: {
            command: `git -c user.name="Agent" -c "user.name=Agent Name" -c 'user.email=agent@example.com' commit -m 'feat'`,
          },
        },
      },
      {
        type: "tool.execution_start",
        data: {
          toolName: "shell",
          arguments: {
            command: `git -c "core.sshCommand=ssh -i ~/.ssh/key" -c push.default="current" push origin main`,
          },
        },
      },
      {
        type: "assistant.turn_end",
        timestamp: "2026-04-01T10:02:00.000Z",
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result.git_commits).toBe(1);
    expect(result.git_pushes).toBe(1);
    expect(result.outcome).toBe("pushed");
  });

  it("counts a commit with a quoted value embedded in an unquoted config argument", () => {
    const content = makeSession([
      baseStart(),
      {
        type: "tool.execution_start",
        data: {
          toolName: "bash",
          arguments: { command: `git -c user.name="Agent" commit -m 'feat'` },
        },
      },
      {
        type: "assistant.turn_end",
        timestamp: "2026-04-01T10:02:00.000Z",
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result.git_commits).toBe(1);
    expect(result.git_pushes).toBe(0);
    expect(result.outcome).toBe("committed");
  });

  it("counts a push with a quoted value embedded in an unquoted config argument", () => {
    const content = makeSession([
      baseStart(),
      {
        type: "tool.execution_start",
        data: {
          toolName: "shell",
          arguments: { command: `git -c push.default="current" push origin main` },
        },
      },
      {
        type: "assistant.turn_end",
        timestamp: "2026-04-01T10:02:00.000Z",
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result.git_commits).toBe(0);
    expect(result.git_pushes).toBe(1);
    expect(result.outcome).toBe("pushed");
  });

  it("counts repeated -c options mixing embedded and standalone quoted values", () => {
    const content = makeSession([
      baseStart(),
      {
        type: "tool.execution_start",
        data: {
          toolName: "bash",
          arguments: {
            command: `git -c user.name="Agent" -c "user.name=Agent Name" -c push.default="current" -c 'user.email=agent@example.com' commit -m 'feat'`,
          },
        },
      },
      {
        type: "assistant.turn_end",
        timestamp: "2026-04-01T10:02:00.000Z",
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result.git_commits).toBe(1);
    expect(result.git_pushes).toBe(0);
    expect(result.outcome).toBe("committed");
  });

  it("does not count an unterminated quoted config value as a commit", () => {
    const command = `git -c user.name="Agent commit`;
    const content = makeSession([
      baseStart(),
      {
        type: "tool.execution_start",
        data: { toolName: "bash", arguments: { command } },
      },
      { type: "assistant.turn_end", timestamp: "2026-04-01T10:02:00.000Z" },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result.git_commits).toBe(0);
    expect(result.git_pushes).toBe(0);
    expect(result.outcome).toBe("no-output");
  });

  it("does not count an escaped unterminated quoted config value as a commit", () => {
    const command = String.raw`git -c user.name="Agent \" commit`;
    const content = makeSession([
      baseStart(),
      {
        type: "tool.execution_start",
        data: { toolName: "bash", arguments: { command } },
      },
      { type: "assistant.turn_end", timestamp: "2026-04-01T10:02:00.000Z" },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result.git_commits).toBe(0);
    expect(result.git_pushes).toBe(0);
    expect(result.outcome).toBe("no-output");
  });

  it("does not treat generic git -c commands as commits", () => {
    const content = makeSession([
      baseStart(),
      {
        type: "tool.execution_start",
        data: {
          toolName: "bash",
          arguments: { command: "git -c core.pager=cat status --short" },
        },
      },
      {
        type: "assistant.turn_end",
        timestamp: "2026-04-01T10:02:00.000Z",
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result.git_commits).toBe(0);
    expect(result.outcome).toBe("no-output");
  });
});

describe("parseCLISessionContent — abort event", () => {
  it("sets aborted=true and outcome='aborted' when abort event present", () => {
    const content = makeSession([
      baseStart(),
      {
        type: "tool.execution_start",
        data: {
          toolName: "bash",
          arguments: { command: "git push origin main" },
        },
      },
      { type: "abort", timestamp: "2026-04-01T10:02:00.000Z" },
      {
        type: "assistant.turn_end",
        timestamp: "2026-04-01T10:03:00.000Z",
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result.aborted).toBe(true);
    expect(result.outcome).toBe("aborted");
  });
});

describe("parseCLISessionContent — non-committing skill outcome", () => {
  it("sets outcome='delivered' for bmad-code-review with agent turns and no abort/error", () => {
    const content = makeSession([
      baseStart(),
      {
        type: "skill.invoked",
        data: { name: "bmad-code-review" },
      },
      {
        type: "user.message",
        timestamp: "2026-04-01T10:01:00.000Z",
        data: { content: "Please review the code changes." },
      },
      {
        type: "assistant.turn_end",
        timestamp: "2026-04-01T10:05:00.000Z",
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result.outcome).toBe("delivered");
  });

  it("sets outcome='no-output' for non-committing skill with zero agent turns", () => {
    const content = makeSession([
      baseStart(),
      {
        type: "skill.invoked",
        data: { name: "bmad-code-review" },
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result.outcome).toBe("no-output");
  });
});

describe("parseCLISessionContent — session.error events", () => {
  it("counts session.error events as error_count and sets outcome='error'", () => {
    const content = makeSession([
      baseStart(),
      { type: "session.error", timestamp: "2026-04-01T10:01:00.000Z" },
      { type: "session.error", timestamp: "2026-04-01T10:02:00.000Z" },
      {
        type: "assistant.turn_end",
        timestamp: "2026-04-01T10:03:00.000Z",
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result.error_count).toBe(2);
    expect(result.outcome).toBe("error");
  });
});

describe("parseCLISessionContent — subagent events", () => {
  it("counts subagent.started events and sums totalTokens from subagent.completed", () => {
    const content = makeSession([
      baseStart(),
      { type: "subagent.started", timestamp: "2026-04-01T10:01:00.000Z" },
      { type: "subagent.started", timestamp: "2026-04-01T10:02:00.000Z" },
      { type: "subagent.completed", data: { totalTokens: 1500 } },
      { type: "subagent.completed", data: { totalTokens: 2500 } },
      {
        type: "assistant.turn_end",
        timestamp: "2026-04-01T10:03:00.000Z",
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result.subagent_count).toBe(2);
    expect(result.subagent_tokens).toBe(4000);
  });
});

describe("parseCLISessionContent — agent_active_minutes", () => {
  it("accumulates only user-message-to-turn-end durations, not idle gaps", () => {
    // Turn 1: user at T0, turn_end at T0+4min → 4 min active
    // Turn 2: user at T0+30min (idle gap), turn_end at T0+32min → 2 min active
    // Total: 6 min active, NOT 32 min wall clock
    const t0 = new Date("2026-04-01T10:00:00.000Z").getTime();

    const content = makeSession([
      baseStart("2026-04-01T10:00:00.000Z"),
      {
        type: "user.message",
        timestamp: new Date(t0 + 0).toISOString(),
        data: { content: "First real message here" },
      },
      {
        type: "assistant.turn_end",
        timestamp: new Date(t0 + 4 * 60_000).toISOString(),
      },
      {
        type: "user.message",
        timestamp: new Date(t0 + 30 * 60_000).toISOString(),
        data: { content: "Second real message here" },
      },
      {
        type: "assistant.turn_end",
        timestamp: new Date(t0 + 32 * 60_000).toISOString(),
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    // 4 + 2 = 6 min active
    expect(result.agent_active_minutes).toBe(6);
    // wall-clock duration_minutes should be 32 min
    expect(result.duration_minutes).toBe(32);
  });

  it("returns 0 for agent_active_minutes when no turn-end events", () => {
    const content = makeSession([
      baseStart(),
      {
        type: "user.message",
        timestamp: "2026-04-01T10:01:00.000Z",
        data: { content: "Hello agent please do something." },
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result.agent_active_minutes).toBe(0);
  });
});

describe("parseCLISessionContent — project filter", () => {
  it("accepts sessions whose cwd is exactly this checkout", () => {
    const result = parseCLISessionContent(
      "checkout-sid",
      makeSession([baseStart()]),
      NON_COMMITTING,
    );

    expect(result).not.toBeNull();
    expect(result.session_id).toBe("checkout-sid");
  });

  it("returns null for sessions from a different project cwd", () => {
    const content = makeSession([
      {
        type: "session.start",
        timestamp: "2026-04-01T10:00:00.000Z",
        data: {
          selectedModel: "claude-sonnet-4.6",
          startTime: "2026-04-01T10:00:00.000Z",
          context: { cwd: "/Users/someone/other-project" },
        },
      },
    ]);

    const result = parseCLISessionContent("test-sid", content, NON_COMMITTING);
    expect(result).toBeNull();
  });
});

describe("sync-sessions session-data file lifecycle", () => {
  it("creates the configured session-data file, then updates it on a later sync", () => {
    const tempDir = mkdtempSync(resolve(tmpdir(), "sync-sessions-file-"));
    const sessionsFile = resolve(tempDir, "sessions.json");
    const copilotBase = resolve(tempDir, "copilot");
    const vscodeBase = resolve(tempDir, "vscode");
    const env = {
      ...process.env,
      VITEST: "",
      BMAD_UI_SESSIONS_FILE: sessionsFile,
      COPILOT_SESSION_STATE_DIR: copilotBase,
      VSCODE_WORKSPACE_STORAGE_DIR: vscodeBase,
      XDG_CONFIG_HOME: tempDir,
    };

    try {
      const firstSessionDir = resolve(copilotBase, "session-a");
      mkdirSync(firstSessionDir, { recursive: true });
      writeFileSync(
        resolve(firstSessionDir, "events.jsonl"),
        makeSession([
          baseStart("2026-04-01T10:00:00.000Z"),
          {
            type: "user.message",
            timestamp: "2026-04-01T10:01:00.000Z",
            data: { content: "Please review this code." },
          },
          {
            type: "assistant.turn_end",
            timestamp: "2026-04-01T10:02:00.000Z",
          },
        ]),
      );

      execFileSync(process.execPath, [syncSessionsPath, "--once"], {
        encoding: "utf8",
        env,
      });

      expect(existsSync(sessionsFile)).toBe(true);
      const firstContent = readFileSync(sessionsFile, "utf8");
      expect(firstContent).toContain("session-a");

      const secondSessionDir = resolve(copilotBase, "session-b");
      mkdirSync(secondSessionDir, { recursive: true });
      writeFileSync(
        resolve(secondSessionDir, "events.jsonl"),
        makeSession([
          baseStart("2026-04-02T10:00:00.000Z"),
          {
            type: "user.message",
            timestamp: "2026-04-02T10:01:00.000Z",
            data: { content: "Please review this code." },
          },
          {
            type: "assistant.turn_end",
            timestamp: "2026-04-02T10:02:00.000Z",
          },
        ]),
      );

      execFileSync(process.execPath, [syncSessionsPath, "--once"], {
        encoding: "utf8",
        env,
      });

      const secondContent = readFileSync(sessionsFile, "utf8");
      expect(secondContent).not.toBe(firstContent);
      expect(secondContent).toContain("session-b");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
