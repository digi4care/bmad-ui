# Agent Instructions

## Project
- The root package is the published installer; the application and pnpm lockfile live in `_bmad-ui/`.
- Read `README.md`, `DEVELOPMENT.md`, and `.github/CONTRIBUTING.md` before repository-wide changes.
- Follow `.github/copilot-instructions.md` for UI conventions. Manifests and CI are authoritative for current versions and commands.

## Verification
- Root installer tests: `npm test`.
- Application checks: from `_bmad-ui/`, run `pnpm run check` (lint, types, tests, build).
- For changed browser journeys, use `pnpm run check:e2e` as documented in `DEVELOPMENT.md`.
- Fallow's pre-commit audit is advisory; it does not replace CI.

## Issues and local data
- Beads (`br`) is the issue tracker. Search existing issues before creating another entry; do not introduce a second task ledger.
- Treat `.beads/issues.jsonl` as tracker data. Use Beads sync only when explicitly authorized.
- `_bmad-ui/agents/agent-sessions.json` is generated local analytics. Preserve it; do not stage or commit it.

## Branch and PR safety
- Before Git mutations, inspect `git status --short --branch`, `git worktree list --porcelain`, and the branch's upstream.
- Use one task/PR per branch and worktree. Start from `main` unless intentionally stacking; name the parent PR and retarget plan for stacked work.
- Do not switch, reset, clean, stash, force-push, or delete another worktree or branch without explicit per-action authorization.
- Keep commits scoped; do not use broad staging such as `git add -A`.
- Merge only after review findings are resolved and required checks pass. Do not commit, push, or merge without explicit authorization.
