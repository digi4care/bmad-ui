# BMAD UI

UI for monitoring BMAD multi-agent workflows, sprint progress, and AI agent sessions.

## What It Shows

- Live agent runtime state from `_bmad-ui/agents/`
- Active and completed agent sessions
- Story progress summary from `_bmad-output/implementation-artifacts/sprint-status.yaml`
- Preview of key BMAD output files


## Session synchronization

The session sync script matches workspaces against the current checkout path, not a particular user or repository name. It discovers VS Code stable and Insiders workspace storage using the platform's standard application-data directory: macOS `~/Library/Application Support`, Windows `%APPDATA%`, or Linux `$XDG_CONFIG_HOME` (falling back to `~/.config`).

Set these environment variables when your session files use non-default locations:

| Variable | Default |
| --- | --- |
| `COPILOT_SESSION_STATE_DIR` | `~/.copilot/session-state` |
| `VSCODE_WORKSPACE_STORAGE_DIR` | VS Code stable and Insiders `User/workspaceStorage` directories for the current OS |
| `BMAD_UI_SESSIONS_FILE` | `agents/agent-sessions.json` in `_bmad-ui` |

`VSCODE_WORKSPACE_STORAGE_DIR` selects one workspace-storage directory; otherwise both stable and Insiders locations are scanned.

## API Endpoints (dev server only)

- `GET /api/overview` returns sprint summary + runtime + file previews
- `POST /api/orchestrator/run` starts agent runner
- `POST /api/orchestrator/stop` stops agent runner process

## Run

```bash
cd _bmad-ui && npm run dev
```

Open the printed local URL in your browser.

## Development

```bash
# Install dependencies
cd _bmad-ui
pnpm install

# Run all quality checks (lint + types + tests + build)
pnpm check

# Individual checks
pnpm check:lint    # Biome linter + formatter
pnpm check:types   # TypeScript type-check only
pnpm check:tests   # Vitest (passes with no tests)
pnpm build         # Production build
```

Run `pnpm check` before every commit. CI enforces the same set of checks.
