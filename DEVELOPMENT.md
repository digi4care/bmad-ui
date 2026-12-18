# Development Guide

This guide covers local development for BMAD UI. No secrets or environment variables are required — the full app runs immediately after install. For deployment, see [DEPLOYMENT.md](DEPLOYMENT.md).

## Prerequisites

- **Node.js 24.x or 26+** — see `_bmad-ui/.nvmrc` and the `engines` field in `_bmad-ui/package.json`
- **pnpm 12.29.0** — pinned by `_bmad-ui/package.json`; enable Corepack with `corepack enable`

The repository root has a `package.json` for the published installer package. The app's own `package.json` and `pnpm-lock.yaml` are in `_bmad-ui/`; app commands and dependency management run there.

## Setup

```bash
cd _bmad-ui
pnpm install
```

## Run the App

```bash
pnpm dev
```

Open `http://localhost:5173` — you should see the BMAD UI dashboard. If the port is busy, Vite automatically tries the next free port; check the terminal output for the actual URL.

## App Commands

All commands run from `_bmad-ui`:

| Command | Purpose |
|---|---|
| `pnpm dev` | Start the Vite dev server |
| `pnpm build` | Type-check and production build |
| `pnpm preview` | Preview the production build locally |
| `pnpm run check` | Full quality gate: lint/format + types + tests + build |
| `pnpm run check:lint` | Lint and formatting checks via Vite+ (Oxlint and Oxfmt) |
| `pnpm run check:types` | TypeScript type check |
| `pnpm run check:tests` | Vitest + Node session-lifecycle tests |
| `pnpm run check:e2e` | Playwright end-to-end tests, run in a pinned Playwright container through Node.js Testcontainers |

End-to-end tests require Docker. When `pnpm run check:e2e` runs, Node.js Testcontainers builds and runs the runner image from `_bmad-ui/scripts/playwright-image/Dockerfile`; the runner installs app dependencies inside the container with pnpm and the frozen lockfile. No separate image build is needed, and no host browser binaries or system dependencies need to be installed.

The runner installs `@playwright/test` 1.66.0 from the lockfile and builds the image tagged `bmad-ui-playwright:v1.66.0-noble` from `_bmad-ui/scripts/playwright-image/Dockerfile`, which derives from the pinned `mcr.microsoft.com/playwright:v1.66.0-noble` base image. The image includes `build-essential` and Python. It bundles Node.js v24.24.0 from the official tarball with architecture-specific SHA-256 verification so native dependencies can compile inside the container.

## Testing

- `pnpm run check:tests` runs Vitest (`--passWithNoTests`) and the Node session-lifecycle test.
- End-to-end tests run with Playwright in the Node.js Testcontainers container; Docker is required. With no arguments, `pnpm run check:e2e` runs default mode (excluding `@global-app`) followed by global mode (including `@global-app`). Supplying filtered arguments runs only one default-mode invocation. For example, `pnpm run check:e2e -- --grep 'Workflow actions — Plan all stories'` runs a focused group without the global-app suite. These tests use fixture-backed intercepted APIs, so they check the UI and requests against controlled responses rather than testing integration with a live server.

### Oracle checks

Run `pnpm run check:oracles` from `_bmad-ui` to check both the story-selection Oracle and the ACP permission lifecycle Oracle. The story-selection Oracle compares the selector with an independent model. The permission Oracle generates one-request histories with disconnect/reconnect interruptions and one terminal selection, cancellation, timeout, or session shutdown. Its constructed scenarios also cover reconnect-then-select, an invalid option followed by a valid one, and duplicate resolution attempts.

The command uses seed 1776 and samples up to 50 mutants per source file. All 22 current selector mutants fit within that sample, but ACP sources are sampled rather than exhaustively scanned, so this does not establish complete coverage.

The permission Oracle compares the independent lifecycle model with public observations: HTTP responses, SSE and replayed events, and the outcome captured by a fake ACP agent. It checks that selected options were offered, and that cancellation and other terminal actions settle the request as expected. These checks do not prove integration with a live ACP agent or a browser, and do not replace end-to-end testing.

## Quality Checks

Run the full gate before every commit:

```bash
pnpm run check
```

CI enforces the same checks, and `pnpm run check` is the project verification gate. Vite+ (`vp`) provides the dev server (`vp dev`), build (`vp build`), preview (`vp preview`), and Vitest runner (`vp test`), and enforces linting and formatting with Oxlint and Oxfmt through `pnpm run check:lint`. Lint and format rules live in the `lint` and `fmt` blocks of `_bmad-ui/vite.config.ts`. From `_bmad-ui`, run `pnpm exec vp lint` and `pnpm exec vp fmt --check` to run Oxlint and Oxfmt directly (`pnpm exec vp lint --fix` and `pnpm exec vp fmt` apply fixes). `vp check` runs the Vite+ format, lint, and type-check steps configured in `_bmad-ui/vite.config.ts` (`check` block and `lint.options.typeAware`/`typeCheck`); use `pnpm run check` for full project validation. Formatting uses 2-space indentation, a 100-character line width, double quotes, semicolons as needed, and ES5 trailing commas. Code style conventions:

- Use `@/*` path aliases for imports
- Use `Number.isNaN()`, `Number.parseInt()`, `Number.parseFloat()`
- Centralize shared types in `src/types.ts`
- Use named exports only
- Use TanStack Query for data fetching (no `useEffect` for async operations)


## Updating Dependencies

Use [`npm-check-updates`](https://github.com/raineorshine/npm-check-updates) (NCU) for manual npm/pnpm dependency updates in this repository. Dependabot is separately configured to open automated weekly update PRs; review those through normal CI. Do not hand-edit `package.json` versions or use other manual update tools. The commands below use `pnpm dlx`, so no global NCU installation is needed.

From `_bmad-ui`:

```bash
# Preview available updates (3-day cooldown on freshly published versions)
pnpm dlx npm-check-updates --cooldown 3d

# Apply the updates to package.json
pnpm dlx npm-check-updates -u --cooldown 3d

# Reinstall to update the lockfile
pnpm install

# Verify everything still passes
pnpm run check
```

> **Configured:** pnpm enforces a minimum release age of 4320 minutes (3 days) via `minimumReleaseAge: 4320` in `_bmad-ui/pnpm-workspace.yaml`, so dependency versions younger than 3 days are not installed. The `--cooldown 3d` flag on NCU applies the same freshness floor when previewing and applying updates.

## Local Pre-commit Hook

The repository includes a versioned Git hook at `.githooks/pre-commit`. Enable it once per clone:

```bash
git config core.hooksPath .githooks
```

Then install the app dependencies so the pinned Fallow CLI is available locally:

```bash
cd _bmad-ui
pnpm install
```

On each commit, the hook runs `pnpm exec fallow audit --staged` from `_bmad-ui`, so it reviews only staged changes. The audit is advisory: it reports findings but always exits successfully, so it never blocks a commit.

Fallow reads the baseline file paths from `_bmad-ui/.fallowrc.jsonc`; the current-code baselines are committed in `_bmad-ui/fallow-baselines/`. To inspect existing findings against those baselines, run from `_bmad-ui`:

```bash
pnpm exec fallow dead-code --baseline fallow-baselines/dead-code.json
pnpm exec fallow health --baseline fallow-baselines/health.json
pnpm exec fallow dupes --baseline fallow-baselines/dupes.json
```

After intentionally changing the accepted baseline state, rebuild the committed baselines from `_bmad-ui` with:

```bash
pnpm exec fallow dead-code --save-baseline fallow-baselines/dead-code.json
pnpm exec fallow health --save-baseline fallow-baselines/health.json
pnpm exec fallow dupes --save-baseline fallow-baselines/dupes.json
```

Review the regenerated JSON files before committing them.

## VS Code Setup (Recommended)

1. Open the repository root in VS Code
2. When prompted, click **Install All** to install recommended extensions (`.vscode/extensions.json`)
3. Ensure the Oxc extension (`oxc.oxc-vscode`, included in the Vite Plus Extension Pack `VoidZero.vite-plus-extension-pack`) is active — it provides inline lint errors and format-on-save

If not prompted, run **Extensions: Show Recommended Extensions** from the Command Palette (`Cmd+Shift+P`).

## Troubleshooting

### `pnpm` command not found

Install pnpm: `npm install -g pnpm` or `corepack enable && corepack prepare pnpm@latest --activate`.

### Which package directory should I use?

Run app development and quality-check commands from `_bmad-ui`, where the app `package.json` defines scripts such as `dev`, `build`, and `check:e2e`, and where the app's `pnpm-lock.yaml` lives. The repository-root `package.json` describes the separately published installer package; it does not define the app scripts.

### Dev server port conflict

The default port is 5173. If occupied, Vite tries 5174, 5175, etc. — check the terminal output for the actual URL.

### Oxc not formatting on save

Confirm the `oxc.oxc-vscode` extension (part of the Vite Plus Extension Pack) is installed and active, and check the status bar for the active formatter. Run `pnpm run check:lint` in the terminal to see all lint and formatting issues.

### TypeScript path aliases not resolving in editor

Ensure `.vscode/settings.json` contains `"typescript.tsdk": "_bmad-ui/node_modules/typescript/lib"`, then run **TypeScript: Restart TS Server** from the Command Palette.

### CI, secrets, and deployment issues

See [docs/troubleshooting.md](docs/troubleshooting.md) for the full matrix of CI validation, secrets, and deployment failures with symptoms, causes, and resolution steps.
