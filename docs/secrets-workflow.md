# Secrets Workflow

This page summarizes how secrets are handled in bmad-ui and points to the authoritative guides. It intentionally does not duplicate setup or rotation steps — those live in the root guides.

## Current Model

Secrets are stored as **direct GitHub Actions repository secrets** and consumed by the workflows in `.github/workflows/`. No secrets are stored in the repository, and no `.env` decryption takes place in CI.

- **Local development needs no secrets.** All app commands work immediately after `pnpm install` — see [DEVELOPMENT.md](../DEVELOPMENT.md).
- **Deployments and npm publishes require maintainer-held secrets.** The exact secret names (`VERCEL_TOKEN`, `VERCEL_ORG_ID`, `TERRAFORM_STATE_ENCRYPT_KEY`, `NPM_ACCESS_TOKEN`) and where to add them are listed in [DEPLOYMENT.md](../DEPLOYMENT.md). Secret values are not configured or verified yet — a maintainer must add them before a Vercel deployment or an npm publish can succeed.
- **Rotating a secret** is covered by the [Secret Rotation Runbook](./secret-rotation.md).

## Rules for Everyone

- Do **not** commit secret values — not in `.env`, `.env.local`, or any tracked file.
- Never print secret values to workflow logs; GitHub masks registered secrets as `***`.

## Legacy: dotenvx-encrypted `.env` (historical)

> **Historical reference only — no longer current.** The procedures below describe the previous secrets model and must not be followed today.

bmad-ui previously stored secrets encrypted at rest in a tracked `.env` file using [dotenvx](https://dotenvx.com): values were committed as ciphertext, the public key (`DOTENV_PUBLIC_KEY`) was committed alongside them, and the private key (`DOTENV_PRIVATE_KEY`) lived in a gitignored `.env.keys` file locally and as a GitHub Secret in CI. Maintainers ran commands via `dotenvx run -- <command>`, added secrets with `dotenvx set KEY "value"`, and committed the re-encrypted `.env`. CI workflows decrypted `.env` by passing `DOTENV_PRIVATE_KEY` from GitHub Secrets.

That `.env` file is no longer tracked in this repository, the workflows no longer reference `DOTENV_PRIVATE_KEY`, and the secrets it held (`TF_VAR_GH_PAT_TOKEN`, `TF_VAR_GITHUB_OWNER`, and the others) have been replaced by the direct GitHub Actions secrets listed in [DEPLOYMENT.md](../DEPLOYMENT.md). The historical file contents remain available in git history.

## References

- [DEPLOYMENT.md](../DEPLOYMENT.md) — required secrets, deployment targets, and the release flow
- [DEVELOPMENT.md](../DEVELOPMENT.md) — local development (no secrets required)
- [docs/secret-rotation.md](./secret-rotation.md) — secret rotation runbook
- [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) — deployment pipeline
- [`.github/workflows/publish.yml`](../.github/workflows/publish.yml) — release-triggered npm publish pipeline
