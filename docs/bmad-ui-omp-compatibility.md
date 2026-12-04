# OMP compatibility: issue and PR brief

**Status:** contribution brief only. No issue or PR has been created, and no OMP code has been added to this checkout by this document. The next session opened in this repository can use the drafts below after resolving the noted open decisions.

## Goal

Add support for running bmad-ui workflow sessions through the user's active OMP runtime, while preserving the existing supported runner for current users. The app should use OMP's RPC protocol for session lifecycle and streaming rather than treating OMP as a shell-command string.

The OMP profile and the bmad-ui application are separate projects. This repository PR should add runtime support to the app; it must not import or depend on the OMP profile's `agent/extensions/bmad-ui.ts` launcher or its BMAD skill installer.

## Repository and proposal context

- This checkout is the fork `digi4care/bmad-ui`; the package metadata identifies `lorenzogm/bmad-ui` as upstream. Both currently use `main` as the default branch.
- The app workspace is `_bmad-ui/` inside this repository.
- The user reports an existing upstream OMP-related issue and PR from April. Their exact URLs/IDs were not supplied here. Do not create a duplicate: find those threads and decide whether to update, cross-link, or supersede them before publication.
- A read-only inventory on 2026-12-04 of the upstream repository declared in `package.json` did not identify an OMP-related item: it returned issue #3 and PRs #1/#2 with unrelated titles. This may not cover the April proposal the user means; verify broader terms and the user's reference before filing.
- The current `docs/integration-architecture.md` and `docs/architecture-bmad-orchestrator.md` describe a separate orchestrator process. In the inspected app workspace, `scripts/server/runtime/` contains `index.ts`, `sessions.ts`, and `state.ts`; it has no `omp-rpc.ts`. The route code currently builds an agent command and starts it through the existing process runtime. Update architecture docs as part of an accepted OMP implementation so they match the source.

## Current app behavior observed in this checkout

1. `vite.config.ts` attaches the local API through `scripts/agent-server.ts` and `scripts/server/routes/index.ts`.
2. `routes/workflow.ts` handles `POST /api/workflow/run-skill`, builds a prompt and session record, and calls the existing runtime.
3. `runtime/sessions.ts` builds a command from `BMAD_AGENT_COMMAND_TEMPLATE` (defaulting to a Copilot CLI command) and starts it with `spawn(..., { shell: true })`.
4. Session routes provide detail, events, follow-up input, start, and abort. The UI depends on the existing session and analytics records.
5. On successful sessions with a `worktreePath`, the current runtime can checkout `main`, fetch, merge using `-X theirs`, push `origin/main`, and remove the worktree/branch. This is a significant side effect and must not be changed or carried into OMP mode implicitly. Define its intended behavior explicitly before implementation.
6. `paths.ts` currently derives project and state locations from the app workspace. An OMP integration that needs profile-specific state must define explicit configuration without mixing project artifacts and UI/runtime logs.

## Issue draft

**Title:** `[FEATURE] Support OMP RPC as a workflow runtime`

### Description

Add Oh My Pi (OMP) as a supported workflow execution runtime for the bmad-ui application. Users who run BMAD skills through OMP should be able to start and follow those workflows from the existing dashboard.

### Problem It Solves

The current app builds and starts an agent CLI command through its existing command-template runtime. It does not speak OMP's request/response RPC protocol, so OMP users cannot use the dashboard workflow actions through their active OMP profile and configuration.

### Proposed Solution

Add an OMP runtime adapter that launches `omp --mode rpc --no-ui`, waits for readiness, sends workflow prompts through JSONL RPC, forwards assistant/session events to the existing session and analytics model, and supports follow-up input, abort, timeout, and child-process cleanup. Preserve the existing runner for current users; make runtime selection explicit rather than silently replacing the default.

### Alternative Solutions

- Replacing the default command string with `omp` does not model OMP's ready handshake, correlated RPC responses, streaming frames, or abort lifecycle.
- Moving the OMP profile extension into this app would couple the UI to one profile package and its installation layout. Keep profile launch/skill installation outside this repository.

### Additional Context

The user reports an existing upstream issue and PR from April. Link those first and avoid duplicate filing. OMP-compatible UI releases must be explicitly tested; upstream tags that have not passed the OMP compatibility checks are not installable update options.

## PR outline

**Suggested title:** `feat: add OMP RPC workflow runtime`

**Base:** `lorenzogm/bmad-ui:main`  
**Head:** `digi4care/bmad-ui:<topic-branch>`  
Confirm the existing fork remotes, branch, issue, and PR references before publishing. This document does not authorize a push or publication.

### Scope

- Add a small runtime boundary for OMP RPC; do not route OMP through a shell-interpolated command string.
- Launch OMP in the app's project root with the active OMP environment; report a clear error when OMP is unavailable or exits before readiness.
- Parse and validate newline-delimited frames, correlate command responses, stream output, enforce timeouts/frame limits, and close or abort the child cleanly.
- Preserve the existing UI API/session/event contracts and analytics persistence.
- Validate selected skills against the supported/installed set and return a clear client error for an unsupported skill. Keep any legacy UI-to-OMP skill alias map explicit and tested.
- Preserve the existing runner as the default unless an explicit runtime setting selects OMP.
- Update architecture, API, state, and development docs that currently describe the standalone orchestrator. Keep the profile extension and profile skill installer out of this PR.

### Acceptance criteria

- A workflow started from the existing UI can run through OMP RPC and produce the same session status, logs, events, and analytics expected by the UI.
- OMP readiness, malformed/oversized frames, command errors/timeouts, early child exit, abort, and cleanup have deterministic behavior covered by tests using a fake OMP process.
- Existing session routes and the current runner remain covered; OMP support does not silently change existing users' runtime selection.
- OMP execution does not silently commit, merge, push, or delete user project work. Resolve the current worktree behavior explicitly before claiming this criterion.
- Only tested OMP-compatible fork releases are advertised as installable. An upstream tag that has not passed compatibility checks may be shown as informational, but not as an update choice.
- The docs describe the implemented runtime and no longer point to a nonexistent standalone orchestrator entry point.

### Tests and verification to report

Run from the repository root:

```sh
cd _bmad-ui && pnpm run check
```

Also run the focused OMP RPC and workflow-route tests added by the PR, plus an OMP-backed smoke test with a configured disposable project. Report which checks were actually run; do not claim a configured end-to-end project test based only on a fake child-process test.

The `.github/pull_request_template.md` requires the related issue, change type, testing evidence, and checklist. Leave every checkbox honest; no checks have been run for a future PR merely because this brief lists them.

## Decisions to settle before implementation

1. **Runtime selection:** explicit setting (recommended, preserving the current default) or automatic selection. Do not infer this from whether `omp` happens to be on `PATH`.
2. **Worktree/Git side effects:** the current runner can merge and push successful worktree sessions. Decide whether OMP must never do this, whether it is an explicit opt-in, and whether existing behavior remains unchanged for the current runner.
3. **Skill aliases and availability:** define whether the app keeps a curated legacy-to-OMP alias map or consumes a runtime-provided skill list. Unsupported skills must fail clearly rather than launching a misleading workflow.
4. **UI state paths:** specify the app-level configuration for project root and UI state. Do not make the app depend on the profile extension's private layout.
5. **Compatibility tags:** expose only fork tags that passed the OMP checks. Record the fork tag, exact commit, upstream base tag/commit, and compatibility evidence. Tag naming is still to be agreed.
6. **Existing upstream proposal:** identify the April issue/PR the user reports, then continue or cross-link that work rather than creating duplicate GitHub artifacts.

## Local reference implementation (not part of this checkout)

The local OMP-profile checkout is at workspace-relative path `../omp-profile-ecosystem/profiles/standalone/omp-profile-bmad/_bmad-ui/_bmad-ui/` (not inside this repository). It contains a reference implementation including `scripts/server/runtime/omp-rpc.ts`, OMP session handling, route mapping, and focused fake-process tests. Its integration snapshot is `69ed5437cf70adb4bc3606b749f2c5bc55b76d73`, based on `be7fdf8c1771e376b15e366430aee9ae3cf0d40f`. Treat it as a reference to review and port selectively, not as a verified upstream patch or a substitute for tests in this checkout.
