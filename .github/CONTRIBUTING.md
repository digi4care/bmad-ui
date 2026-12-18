# Contributing to bmad-ui

Thank you for your interest in contributing to bmad-ui! We welcome contributions of all kinds — bug reports, feature requests, documentation improvements, and code.

## Getting Started

- [Development Guide](../DEVELOPMENT.md) — local setup, app commands, and quality checks
- [Deployment Guide](../DEPLOYMENT.md) — deployment options, required secrets, and the release flow
- [Project Overview](../docs/project-overview.md) — codebase structure and architecture
- [Secrets Workflow](../docs/secrets-workflow.md) — secrets overview and links to maintainer guides

### Local Setup

See the [Development Guide](../DEVELOPMENT.md) for prerequisites, setup, and app commands.

## Development Workflow

### Branch Naming

Use a consistent prefix so history stays readable and CI automation works correctly:

| Prefix | Use for |
|--------|---------|
| `feature/` | New features (e.g., `feature/session-export`) |
| `fix/` | Bug fixes (e.g., `fix/undefined-session-type`) |
| `docs/` | Documentation updates (e.g., `docs/setup-guide`) |
| `chore/` | Maintenance tasks (e.g., `chore/upgrade-deps`) |

Always branch from `main`: `git checkout -b feature/your-feature`

### Making Changes

1. Create a branch from `main`
2. Make focused, well-scoped changes
3. Run all checks before committing (`pnpm run check` — see the [Development Guide](../DEVELOPMENT.md))
4. Commit with clear, descriptive messages

### Submitting a Pull Request

1. Push your branch to your fork (or, if you have write access, directly to this repository).
2. Open a PR against `main` with a clear title and description
3. Link related issues: `Closes #123`
4. Ensure all CI checks pass (TypeScript, lint/format, build, tests)
5. Address any review feedback promptly
6. Do not force-push after a review has started

## Documentation Contributions

Documentation improvements are the fastest path to improving the contributor experience. If you notice an error, gap, or unclear step in any doc, please fix it.

### What Counts as a Docs-Only Change

A docs-only PR modifies only:
- `README.md`
- `DEVELOPMENT.md`
- `DEPLOYMENT.md`
- `docs/**/*.md`
- `.github/CONTRIBUTING.md`
- `.github/*.md` (other markdown in `.github/`)

No source code, config, or workflow files should be changed in a docs-only PR.

### How to Submit a Docs Improvement

1. Create a branch from `main`: `git checkout -b docs/fix-setup-steps`
2. Edit the relevant file(s) (`README.md`, `DEVELOPMENT.md`, `DEPLOYMENT.md`, or `docs/`)
3. Open a PR against `main` with the title prefix `docs:` (e.g., `docs: fix pnpm install step`)
4. Mark **Documentation update** in the PR Type of Change checklist
5. Mark the Testing section as **N/A** — no test runs required for docs-only PRs

### Review Criteria for Docs PRs

Docs PRs are reviewed for:
- **Accuracy**: Commands, paths, and steps are correct
- **Clarity**: Instructions are unambiguous for the target audience
- **Link validity**: All internal links resolve to real sections or files
- **Spelling/grammar**: No obvious errors

No lint/format, TypeScript, or build checks are required for docs-only changes.

### Pointing Contributors to This Process

Maintainers can use this one-liner when directing contributors:

> See [Documentation Contributions](CONTRIBUTING.md#documentation-contributions) in the contributing guide for how to submit a docs improvement.

## Code Quality

Quality checks (Vite+ lint/format via Oxlint and Oxfmt, TypeScript, Vitest, build) are documented in the [Development Guide](../DEVELOPMENT.md) — run `pnpm run check` from `_bmad-ui` before every commit.

See [Project Context](../_bmad-output/project-context.md) for detailed coding rules and patterns.

## Secrets & Credentials

**Good news: frontend development requires no secrets.** All app commands (`pnpm dev`, `pnpm run check`, `pnpm build`) work immediately after `pnpm install` — no environment variables needed. See the [Development Guide](../DEVELOPMENT.md) for the full command list.

### What Requires Production Secrets

The following workflows require credentials held only by maintainers:

| Task | Command / Tool | Who Can Run |
|------|---------------|-------------|
| Deploy to Vercel | `.github/workflows/deploy.yml` | Maintainers only |
| Provision infrastructure | `infra/github/src/`, `infra/vercel/src/` | Maintainers only |
| Manage deployment secrets | GitHub Actions secrets — see [DEPLOYMENT.md](../DEPLOYMENT.md) | Maintainers only |

### For Contributors

- Do **not** add plaintext secret values to `.env`, `.env.local`, or any tracked file
- If a workflow fails with a missing-secret error, that workflow requires maintainer access
- Open a [GitHub Discussion](https://github.com/digi4care/bmad-ui/discussions) if you need help

### For Maintainers

- The deployment and publish workflows consume direct GitHub Actions secrets — see the [Deployment Guide](../DEPLOYMENT.md) for the exact secret names and the release flow
- Secret rotation procedures live in [docs/secret-rotation.md](../docs/secret-rotation.md)

## Reporting Issues

- Search [existing issues](https://github.com/digi4care/bmad-ui/issues) first
- Use descriptive titles and include steps to reproduce
- Add the `good-first-issue` label if you think it's approachable for new contributors

## Questions?

Use [GitHub Discussions](https://github.com/digi4care/bmad-ui/discussions) for questions. Report bugs and feature requests using the appropriate issue form.

Thanks for contributing! 🚀
