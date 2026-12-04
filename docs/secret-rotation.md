# Secret Rotation Runbook

This runbook describes how to rotate the secrets used by bmad-ui's workflows and how to recover when a rotation goes wrong.

## Overview — Current Model

All workflow secrets are stored as **direct GitHub Actions repository secrets** (Repository → Settings → Secrets and variables → Actions) and consumed by `.github/workflows/deploy.yml` and `.github/workflows/publish.yml`. No secrets are stored in the repository.

| Secret | Used by | Purpose |
|--------|---------|---------|
| `VERCEL_TOKEN` | `deploy.yml` | Vercel API token |
| `VERCEL_ORG_ID` | `deploy.yml` | Vercel organization ID |
| `TERRAFORM_STATE_ENCRYPT_KEY` | `deploy.yml` | AES key for encrypting Terraform state |
| `NPM_ACCESS_TOKEN` | `publish.yml` | npm token for publishing the package |

> Secret values are not configured or verified yet — see [DEPLOYMENT.md](../DEPLOYMENT.md) for the initial setup requirement.

---

## Rotating Application Secrets

Use this procedure to rotate `VERCEL_TOKEN`, `VERCEL_ORG_ID`, or `NPM_ACCESS_TOKEN`.

**When to use:** Token expired, credential compromised, periodic rotation.

### Steps

1. Obtain the new secret value from the relevant service (Vercel dashboard, npm account settings, etc.).

2. Update the corresponding GitHub Secret: **Repository → Settings → Secrets and variables → Actions** → select the secret → **Update secret**.

3. No commit or pull request is needed — only the GitHub Secret value changes.

4. Verify by triggering a workflow run (see [Verification Steps](#verification-steps)).

---

## Rotating `TERRAFORM_STATE_ENCRYPT_KEY`

Use this procedure to rotate the AES-256 key used to encrypt the Terraform state file.

**When to use:** Key compromised, security audit requirement.

### Prerequisites

- Access to both the old and new key values
- `openssl` installed locally
- Write access to the `terraform-state` branch

### Steps

1. Generate a new AES-256 key:

   ```bash
   openssl rand -hex 32
   # Save the output — this is your new TERRAFORM_STATE_ENCRYPT_KEY
   ```

2. Create an isolated temporary workspace and fetch the current encrypted state:

   ```bash
   STATE_TMP_DIR="$(mktemp -d)"
   git fetch origin terraform-state
   git show origin/terraform-state:infra/vercel/src/terraform-development.tfstate.enc > "$STATE_TMP_DIR/terraform-development.tfstate.enc"
   git show origin/terraform-state:infra/vercel/src/terraform-production.tfstate.enc > "$STATE_TMP_DIR/terraform-production.tfstate.enc"
   ```

3. Decrypt both state files with the old key:

   ```bash
   OLD_KEY="<old-key-value>"
   echo "$OLD_KEY" | openssl enc -aes-256-cbc -d -in "$STATE_TMP_DIR/terraform-development.tfstate.enc" -out "$STATE_TMP_DIR/terraform-development.tfstate" -pass stdin
   echo "$OLD_KEY" | openssl enc -aes-256-cbc -d -in "$STATE_TMP_DIR/terraform-production.tfstate.enc" -out "$STATE_TMP_DIR/terraform-production.tfstate" -pass stdin
   ```

4. Re-encrypt both state files with the new key:

   ```bash
   NEW_KEY="<new-key-value>"
   echo "$NEW_KEY" | openssl enc -aes-256-cbc -in "$STATE_TMP_DIR/terraform-development.tfstate" -out "$STATE_TMP_DIR/terraform-development.tfstate.enc" -pass stdin
   echo "$NEW_KEY" | openssl enc -aes-256-cbc -in "$STATE_TMP_DIR/terraform-production.tfstate" -out "$STATE_TMP_DIR/terraform-production.tfstate.enc" -pass stdin
   ```

5. Push the re-encrypted development and production state files to the `terraform-state` branch:

   ```bash
   git checkout terraform-state
   cp "$STATE_TMP_DIR/terraform-development.tfstate.enc" infra/vercel/src/terraform-development.tfstate.enc
   cp "$STATE_TMP_DIR/terraform-production.tfstate.enc" infra/vercel/src/terraform-production.tfstate.enc
   git add infra/vercel/src/terraform-development.tfstate.enc infra/vercel/src/terraform-production.tfstate.enc
   git commit -m "chore: re-encrypt terraform state with new key"
   git push origin terraform-state
   git checkout main
   ```

6. Update the `TERRAFORM_STATE_ENCRYPT_KEY` GitHub Secret with the new value:

   Navigate to **Repository → Settings → Secrets and variables → Actions** and update `TERRAFORM_STATE_ENCRYPT_KEY`.

7. Securely delete local plaintext state files and temporary artifacts:

   ```bash
   rm -rf "$STATE_TMP_DIR"
   ```

8. Verify by triggering a workflow run (see [Verification Steps](#verification-steps)).

---

## Verification Steps

After any rotation, confirm the pipeline continues to operate:

1. Trigger a `workflow_dispatch` run on `deploy.yml`:

   ```bash
   gh workflow run deploy.yml --field environment=development
   ```

   Or navigate to **Actions → bmad-ui-deploy → Run workflow**.

2. Watch the run and confirm all jobs succeed: `check-changes`, `infra-deploy` (if infra changed), `deploy`, `deploy-production` (if production).

3. Confirm the deployed preview URL loads the application correctly.

4. Check workflow logs — secret values must appear as `***` (masked), not plaintext.

---

## Rollback Procedure

### Rollback a rotated application secret

If a newly rotated secret (e.g., `VERCEL_TOKEN`) breaks the pipeline:

1. Restore the previous value in **Repository → Settings → Secrets and variables → Actions** (retrieve it from your password manager, or re-activate the old credential in the external service if it has not expired yet).
2. Trigger a workflow run to confirm recovery.

### Rollback a rotated `TERRAFORM_STATE_ENCRYPT_KEY`

If the new Terraform state encryption key breaks deployment:

1. Restore the previous `TERRAFORM_STATE_ENCRYPT_KEY` GitHub Secret value.
2. Restore the old encrypted state commit on the `terraform-state` branch:

   ```bash
   git checkout terraform-state
   git --no-pager log --oneline -n 10
   git revert <commit-sha-that-rotated-terraform-state>
   git push origin terraform-state
   git checkout main
   ```

3. Trigger a workflow run to confirm recovery.

---

## Historical Audit Results (legacy dotenvx model)

> Recorded on 2026-04-16 under the previous dotenvx-encrypted-`.env` model. Kept for historical reference; the checks below refer to files and workflow steps that no longer exist.

| Check | Result |
|-------|--------|
| `.env.keys` in `.gitignore` | ✅ Confirmed |
| `.env.keys` never committed (`git ls-files --cached .env.keys`) | ✅ Empty — never tracked |
| `.env` has no plaintext values (only `encrypted:` or `DOTENV_PUBLIC_KEY`) | ✅ Confirmed |
| `git log --all --full-history -- '.env.keys'` | ✅ Empty — no history |
| No `set -x` or `run: env` debug commands in `deploy.yml` | ✅ Confirmed |
| `::add-mask::` added for all dotenvx-decrypted secrets in `deploy.yml` | ✅ Added to all 3 job locations |

## Legacy Procedures (historical)

> **Historical reference only — no longer current.** The previous model rotated secrets by re-encrypting a tracked `.env` file with `dotenvx set`, rotating the dotenvx key pair with `dotenvx genkeys`, and updating the `DOTENV_PRIVATE_KEY` GitHub Secret. Those procedures depended on the tracked encrypted `.env`, which no longer exists; do not follow them. The details remain available in git history.

---

## References

- [DEPLOYMENT.md](../DEPLOYMENT.md) — required secrets, deployment targets, and the release flow
- [docs/secrets-workflow.md](./secrets-workflow.md) — secrets overview
- [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) — deployment pipeline
- [`.github/workflows/publish.yml`](../.github/workflows/publish.yml) — release-triggered npm publish pipeline
