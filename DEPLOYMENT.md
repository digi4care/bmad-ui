# Deployment Guide

This guide is for **maintainers**. Contributors running the app locally need nothing here — see [DEVELOPMENT.md](DEVELOPMENT.md) instead.

## Deployment Options

| Target | Status |
|---|---|
| **Vercel** | Configured — the only deployment target set up today |
| **Cloudflare** | Possible future option — **not configured** |
| **VPS / self-hosted** | Possible future option — **not configured** |
| **Local** | Covered by [DEVELOPMENT.md](DEVELOPMENT.md) (`pnpm dev` / `pnpm preview`) |

Only Vercel has infrastructure (`infra/vercel/`), a deployment workflow (`.github/workflows/deploy.yml`), and project configuration (`_bmad-ui/vercel.json`). No Cloudflare or VPS support exists yet — adopting either would require new infrastructure and workflow work.

## Current Setup: Vercel via GitHub Actions

The workflow (`.github/workflows/deploy.yml`, name: `bmad-ui-deploy`) runs four jobs:

| Job | Condition | Purpose |
|---|---|---|
| `check-changes` | Always | Runs quality checks (lint, types, tests, build); detects changes under `infra/vercel/` or in `_bmad-ui/`, root `package.json`, and root `pnpm-lock.yaml`; resolves the target environment |
| `infra-deploy` | Only if `infra/vercel/` changed (or `workflow_dispatch`) | Runs `terraform apply` to provision/update the Vercel project and GitHub repo via Terraform |
| `deploy` | Only if app or infra changed (and `infra-deploy` did not fail) | Builds the app and creates a Vercel deployment |
| `deploy-production` | Only if `environment == production` AND `deploy` succeeded | Promotes the deployment to the production alias behind the `production` GitHub Environment gate |

### Deployment Paths

- **Preview** — on a push to `main` only when files under `infra/vercel/` or `_bmad-ui/` change, or the root `package.json` or `pnpm-lock.yaml` changes. CI checks must pass before deployment; a unique Vercel preview URL is posted in the GitHub Actions run summary. Other changes on `main` still run the workflow's quality checks but do not deploy.
- **Manual run** — **Actions → bmad-ui-deploy → Run workflow** accepts either `development` or `production` as the target environment and forces infrastructure and app deployment, regardless of changed paths.
- **Production** — a manual run selecting `production` promotes the deployment to the production alias, subject to the GitHub Environment gate on `production`.

## Secrets

Both workflows consume **direct GitHub Actions repository secrets** — the previous dotenvx-encrypted `.env` model has been removed, and no `.env` decryption takes place in CI.

> **Secret values are not configured or verified yet.** Before a Vercel deployment or an npm publish can succeed, a maintainer must add the values below under **Repository → Settings → Secrets and variables → Actions**.

| Secret | Used by | Purpose |
|---|---|---|
| `VERCEL_TOKEN` | `deploy.yml` | Vercel API token |
| `VERCEL_ORG_ID` | `deploy.yml` | Vercel organization ID |
| `TERRAFORM_STATE_ENCRYPT_KEY` | `deploy.yml` | AES key for encrypting Terraform state |
| `NPM_ACCESS_TOKEN` | `publish.yml` | npm token for publishing the package |

The legacy secrets `DOTENV_PRIVATE_KEY`, `TF_VAR_GH_PAT_TOKEN`, and `TF_VAR_GITHUB_OWNER` are **no longer required** — nothing in the current workflows or source references them.

## Release Flow (npm publish)

The package is published to npm via `.github/workflows/publish.yml`, which runs **only when a GitHub Release is published**:

1. Bump the version in the root `package.json` through a pull request to `main`.
2. After the PR merges, create a GitHub Release with tag `v<X.Y.Z>` targeting `main`.
3. The publish workflow validates that the release tag version matches the root `package.json` version, then runs `npm publish` using the `NPM_ACCESS_TOKEN` secret.

There is no version mutation on `main` and no force-push from CI — the release tag is the single trigger.

## Prerequisites (Maintainers)

| Tool | Notes |
|---|---|
| Node.js 24+ | See `_bmad-ui/.nvmrc` |
| pnpm 10+ | `npm install -g pnpm` |
| Vercel CLI | `npm install -g vercel` |
| Terraform 1.14+ | Only for infrastructure changes in `infra/vercel/` |

## Diagnostics

- The `check-changes` job always writes a **Deploy Trigger Summary** to the step summary — use it to confirm the triggering event, resolved environment, and change detection.
- Failed jobs emit `::error::` annotations shown as red markers in the GitHub Actions run summary.
- **`Unable to resolve Vercel project ID`** — the Vercel project does not exist yet (first-time setup) or Terraform did not output a project ID. Run the workflow via `workflow_dispatch` so `infra-deploy` provisions the Vercel project.
- For the full failure matrix, see [docs/troubleshooting.md](docs/troubleshooting.md) (Section 4: Deployment Failures).

## References

- [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) — authoritative deployment pipeline
- [`infra/vercel/`](infra/vercel/) — Terraform configuration for Vercel infrastructure
- [`_bmad-ui/vercel.json`](_bmad-ui/vercel.json) — Vercel project configuration
- [`.github/workflows/publish.yml`](.github/workflows/publish.yml) — release-triggered npm publish pipeline
- [docs/secrets-workflow.md](docs/secrets-workflow.md) — secrets overview and links to maintainer guides
- [docs/secret-rotation.md](docs/secret-rotation.md) — secret rotation runbook
