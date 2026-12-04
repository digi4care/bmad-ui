# BMAD UI (app)

UI for monitoring BMAD multi-agent workflows, sprint progress, and AI agent sessions.

## What It Shows

- Live agent runtime state from `_bmad-ui/agents/`
- Active and completed agent sessions
- Story progress summary from `_bmad-output/implementation-artifacts/sprint-status.yaml`
- Preview of key BMAD output files

## API Endpoints (dev server only)

- `GET /api/overview` returns sprint summary + runtime + file previews
- `POST /api/orchestrator/run` starts agent runner
- `POST /api/orchestrator/stop` stops agent runner process

## Development

See the root [Development Guide](../DEVELOPMENT.md) for setup, app commands, quality checks, testing, and dependency updates. In short:

```bash
cd _bmad-ui
pnpm install
pnpm dev
```
