# OMP compatibility: issue and PR brief

**Status:** Contribution brief only. No issue or PR has been filed from this brief, and it adds no OMP code to this checkout.

## Goal

Add support for running bmad-ui workflow sessions through the user's active OMP runtime while preserving the existing runner for current users. The app should use OMP's RPC protocol for session lifecycle and streaming rather than treating OMP as a shell-command string.

Keep the OMP profile's launcher and skill installer out of this app-focused PR.

## Decisions to settle before implementation

1. **Runtime selection:** use an explicit setting and preserve the current default. Do not infer the runtime from whether `omp` is on `PATH`.
2. **Worktree and Git side effects:** OMP sessions must not automatically check out, fetch, merge, push, or remove project worktrees. Leave the existing runner's behavior unchanged.
3. **Skill aliases and availability:** decide whether the app keeps a curated legacy-to-OMP alias map or consumes a runtime-provided skill list. Unsupported skills must fail clearly.
4. **UI state paths:** specify app-level configuration for the project root and UI state; do not depend on the profile extension's private layout.
5. **Model selection:** use the active OMP profile model. Do not apply Copilot-specific `SKILL_MODEL_OVERRIDES` to OMP. Record the model identifier OMP actually reports; if it reports none, label the session `OMP profile default`.
6. **Existing upstream proposal:** locate the April issue and PR the user reported. Continue or cross-link that work rather than creating duplicate GitHub artifacts.

## Issue draft

**Title:** `[FEATURE] Support OMP RPC as a workflow runtime`

### Description

Add Oh My Pi (OMP) as a supported workflow execution runtime for the bmad-ui application. Users who run BMAD skills through OMP should be able to start and follow those workflows from the existing dashboard.

### Problem it solves

The current app builds and starts an agent CLI command through its existing command-template runtime. It does not speak OMP's request/response RPC protocol, so OMP users cannot use the dashboard workflow actions through their active OMP profile and configuration.

### Proposed solution

Add an explicit OMP runtime adapter that launches `omp --mode rpc --no-ui`, waits for readiness, sends workflow prompts through JSONL RPC, and forwards assistant and session events to the existing session and analytics model. Support follow-up input, abort requests, timeouts, and child-process cleanup. Preserve the existing runner for current users; make runtime selection explicit rather than silently replacing the default. OMP uses the active profile model; do not report a Copilot-only model override as the model used by OMP.

### Alternative solutions

- Replacing the default command string with `omp` does not model OMP's ready handshake, correlated RPC responses, streaming frames, or abort lifecycle.
- Moving the OMP profile extension into this app would couple the UI to one profile package and its installation layout. Keep the profile launcher and skill installer outside this repository.

### Additional context

Before publication, link the April issue and PR the user reported; do not file duplicates.

## PR outline

**Suggested title:** `feat: add OMP RPC workflow runtime`

**Base:** `lorenzogm/bmad-ui:main`  
**Head:** `digi4care/bmad-ui:<topic-branch>`  
Confirm the existing fork remotes, branch, issue, and PR references before publishing. This document does not authorize a push or publication.

### Scope

- Add a runtime boundary for OMP RPC; do not route OMP through a shell-interpolated command string.
- Launch OMP in the app's project root with the active OMP environment; report a clear error when OMP is unavailable or exits before readiness.
- Route workflow and stage starts, queued session starts, follow-ups, and aborts through the selected runtime adapter. Preserve all existing UI API and session contracts.
- Implement follow-up as an RPC `prompt` request for OMP; never write raw user text to the OMP protocol stream. When a turn is active, send it with `streamingBehavior: "followUp"` so OMP queues it rather than rejecting a plain prompt with `session_busy`. Persist each OMP session's identity (prefer its session file path) with the app session; after a process restart, resume it with `switch_session` or `open_session` before accepting follow-up input. Store the runtime on each session so restarting an inactive session uses its original runtime.
- Send OMP abort requests before bounded process termination. Keep the legacy runner's abort behavior unchanged.
- Parse and validate newline-delimited frames, negotiate protocol v2 when supported, and reassemble `rpc_chunk` frames in order while validating chunk count, byte length, and `maxReassembledFrameBytes`. Correlate command responses, and keep ready/response/control frames out of user-visible logs. Log readable session output; retain stderr as diagnostics.
- Serialize per-session log writes and drain them before terminal status and analytics are persisted.
- Use a shared runtime registry for session liveness, input capability, duplicate/conflict checks, zombie detection, and cleanup.
- Map OMP terminal states and available usage into the existing analytics schema. Never invent unavailable token or model values.
- Preserve the existing runner as the default unless an explicit runtime setting selects OMP.
- Keep OMP mode from automatically checking out, fetching, merging, pushing, or deleting project work. Leave profile installation and release/update compatibility gating outside this app PR.
- Update architecture, API, state, and development docs that currently describe the standalone orchestrator.

### Acceptance criteria

- Workflows started through the UI, including `run-skill`, `run-stage`, and queued session starts, use the explicitly selected runtime.
- OMP follow-up reaches the same session through RPC; inactive-session follow-up does not switch runtimes. Abort requests OMP cancellation and completes cleanup with a bounded fallback.
- OMP readiness, malformed or oversized frames, protocol-v2 negotiation and chunk reassembly, command errors and timeouts, early child exit, abort, and cleanup have deterministic behavior covered by fake-process tests.
- Large frames negotiated through protocol v2 are fully reassembled before parsing; tests cover chunk ordering, count and byte-length validation, and rejection above `maxReassembledFrameBytes`.
- OMP follow-up during active streaming is queued using `streamingBehavior: "followUp"` and delivered to the same session; tests cover this case and verify that a plain active-turn `prompt` is never sent.
- A successful prompt response with `data.agentInvoked: false` completes that prompt without a `prompt_result`; clear its pending request and don't wait for the prompt timeout. Handle subsequent session settlement independently when applicable.
- RPC control frames never appear in user-visible session logs. Log writes preserve order and are drained before terminal state is reported.
- Terminal finalization is idempotent: the first terminal outcome wins, and late events cannot change persisted status or duplicate analytics. Treat `prompt_result` as completion of that prompt, not necessarily settlement of the session. If `sessionSettled` is false, keep the process and event stream alive until `session_settled`; do not finalize or recycle the runtime before then.
- A `prompt_result` with `sessionSettled: false` does not finalize the session; background work and any resulting turns remain observable through `session_settled` before cleanup and terminal persistence.
- Inactive-session follow-up resumes the persisted OMP session identity after process restart and preserves the prior conversation; fake-process tests cover resume and subsequent input.
- Session liveness, input capability, duplicate/conflict checks, zombie detection, and cleanup work for both OMP and legacy sessions.
- Analytics record the correct runtime, terminal status, timestamps, error/exit information, user messages, and only usage/model values actually available from OMP.
- OMP mode does not automatically commit, merge, push, or remove user project work; the current runner's behavior remains unchanged.
- Existing session routes and the current runner remain covered; OMP support does not silently change existing users' runtime selection.
- The docs describe the implemented runtime and no longer point to a nonexistent standalone orchestrator entry point.

### Tests and verification to report

Run from the repository root:

```sh
npm test
cd _bmad-ui && pnpm run check
```

Also run focused tests for each OMP route, RPC framing and response correlation, output demultiplexing, analytics mapping, terminal races, and runtime-registry consumers. Run an OMP-backed smoke test with a configured disposable project. Report which checks were actually run; do not present a fake child-process test as an end-to-end test in a configured project.

The `.github/pull_request_template.md` requires the related issue, change type, testing evidence, and checklist. Mark each checkbox only when its condition is satisfied. Listing a check in this brief does not mean it has been run for the future PR.

## Profile release compatibility metadata

The profile release manager discovers bmad-ui versions from GitHub Releases and
offers only stable tags whose release notes contain a machine-readable line:

```text
OMP-Compatible: >=19.4.3 <20.0.0
```

The lower bound is inclusive and the upper bound exclusive. Publish this line
only for a tag whose OMP RPC implementation and compatibility checks have
passed; do not add it to older tags retroactively. This is release metadata
only: profile install/update/remove behavior remains in the separate OMP
profile repository. The current `v0.2.1` release has no such declaration and is
therefore not offered as an OMP-compatible update.

## Publication context

The user reports an existing upstream OMP-related issue and PR from April; exact URLs and IDs were not supplied here. A read-only inventory on 2026-12-04 of the upstream repository declared in `package.json` returned issue #3 and PRs #1/#2 with unrelated titles. The inventory may not include the April proposal; search broader terms and verify the user's reference before filing.

## Repository and proposal context

- This checkout is the fork `digi4care/bmad-ui`; the package metadata identifies `lorenzogm/bmad-ui` as upstream. Both currently use `main` as the default branch.
- The app workspace is `_bmad-ui/` inside this repository.
- `docs/integration-architecture.md` and `docs/architecture-bmad-orchestrator.md` describe a separate orchestrator process. In the inspected app workspace, `scripts/server/runtime/` contains `index.ts`, `sessions.ts`, and `state.ts`; it has no `omp-rpc.ts`. Update the architecture docs with an accepted OMP implementation.

## Current app behavior observed in this checkout

1. `vite.config.ts` attaches the local API through `scripts/agent-server.ts` and `scripts/server/routes/index.ts`.
2. `routes/workflow.ts` handles `POST /api/workflow/run-skill`, builds a prompt and session record, and calls the existing runtime.
3. `runtime/sessions.ts` builds a command from `BMAD_AGENT_COMMAND_TEMPLATE` (defaulting to a Copilot CLI command) and starts it with `spawn(..., { shell: true })`.
4. Session routes provide details and events, accept follow-up input, and start or abort sessions.
5. After a successful session with a `worktreePath`, the current runtime can check out `main`, fetch, merge using `-X theirs`, push `origin/main`, and remove the worktree and branch.
6. `paths.ts` derives project and state locations from the app workspace. An OMP integration that needs profile-specific state must define explicit configuration without mixing project artifacts and UI/runtime logs.
