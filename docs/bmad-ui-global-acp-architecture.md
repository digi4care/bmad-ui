# BMAD UI global local-app and ACP architecture

**Status:** Architecture proposal for `bmad-ui-5k4.11`; not yet approved. No implementation is included in this document.

## Decision summary

Build on the existing React/TanStack BMAD UI, but run it as one explicitly started local Node service rather than treating Vite's development server or build-time JSON as the application server. The service owns the selected project, app settings, ACP child processes, new session records, and the local HTTP/SSE API. It serves the built UI and reads BMAD project data from the selected folder.

Keep BMAD workflow orchestration in the product layer. Put agent communication behind one small app-owned runtime interface, with ACP v1 as its first and only implementation. Harnesses are configured as command/arguments/environment; the app does not contain Claude-, Codex-, Gemini-, Pi-, or other harness-specific adapters. A2UI is a later, capability-gated renderer inside the existing fixed chat shell, not a replacement chat surface and not an ACP feature.

## Constraints already approved by the user

These are scope decisions from the closed `bmad-ui-5k4.10`; this architecture does not reopen them:

- BMAD control and monitoring remain primary; general ACP chat supports those workflows.
- One local app instance, one active project at a time, a recent-project list, and multiple sessions inside the selected project. Opening a folder does not install or initialize BMAD.
- Use project artifacts in their normal locations, including `_bmad-output`. Do not create `_bmad-ui-output` in v1.
- Store new session state in OS user data, keyed by normalized canonical project path. Project moves require explicit relinking; there is no project-local session directory or identity marker.
- Keep old Copilot history/logs/analytics read-only and in their existing locations. Do not silently migrate, rewrite, or delete them.
- Manually managed service with start/stop/status; no OS-login autostart; loopback-only. Browser close or project switching does not stop active sessions.
- One ACP subprocess per session. Use `session/load` only when the agent advertises it; otherwise old chat is history, not a resumed conversation.
- Service stop warns about active sessions, requests ACP cancellation, drains output, then uses bounded process cleanup. Pending permissions are never auto-approved; a bounded timeout denies them.
- ACP commands advertised for the active session are the runnable-command source. Let the harness resolve project-local/global BMAD skill precedence; the UI does not scan or merge skill directories.
- Preserve the existing user-visible BMAD workflows, especially the current “Develop all stories” sequence: `dev-story → code-review → retrospective`, with the existing story/dependency checks and Stop control. The current UI coordinates this flow through `/api/workflow/run-skill`; it does not depend on `pnpm bmad:orchestrate`. Route agent work through ACP. Git/worktree automation remains explicit per-project opt-in and off by default.
- Report model and usage only when the active agent reports them. Store secrets in the OS credential store, or in memory for the current app/session if unavailable; never silently persist plaintext.
- The selected folder is working context, not a sandbox. The harness has the OS permissions of the user running the service. Harness `cwd`, when configured, is limited to a relative subdirectory of the selected project.
- First release targets Windows, macOS, and Linux. Remote agents, RPC, Docker/sandbox deployment, and OS-login autostart are out of scope. Preserve the existing Node engine range `^24 || >=26` (Node 25 excluded).

## Current architecture and the delta

| Current checkout | Target architecture |
|---|---|
| `scripts/server/paths.ts` derives `projectRoot` from the UI package location; `_bmad-output` and `_bmad-ui/agents` are consequently tied to this checkout. | Resolve an explicit, validated `ProjectContext` from the user's selected folder on every project-scoped request. App settings and new session data use OS-specific user config/data roots. |
| `vite.config.ts` attaches API routes to Vite's development server. `vite-plugin-static-data.ts` emits a snapshot of project data at build time. | Run a persistent local Node service in development and production. Serve built UI assets and live APIs from that service. Keep Vite as the UI development/build tool, not the production service lifecycle. |
| `runtime/sessions.ts` has process-wide singleton state, a shell command template defaulting to Copilot, raw stdin follow-up, and Git/worktree completion actions. | Use a session registry keyed by project and session. A session controller launches the configured ACP command without a shell, speaks ACP through the SDK-backed runtime port, normalizes events, persists state, and applies the approved explicit Git policy. |
| `routes/orchestrator.ts` contains a separate `/api/orchestrator/run` endpoint that shell-spawns `pnpm bmad:orchestrate`; `run-stage` separately builds a Copilot command. | Preserve the active UI-driven bulk workflow through ACP-backed workflow actions. Do not make the missing `pnpm bmad:orchestrate` command a dependency. The legacy endpoints have no caller in the current UI source; check for external consumers before retiring them. Decide whether a batch must keep scheduling work after the browser closes; if so, the local service, not React/localStorage, must own that coordinator state. |
| Session detail SSE polls serialized snapshots once per second. Runtime logs mix readable output, user input, and orchestration markers. Analytics currently initialize usage to zero. | Emit typed, ordered session events over SSE; keep ACP protocol frames off the UI log; persist output before terminal analytics; represent unavailable model/usage as “not reported,” not zero. |
| `src/routes/__root.tsx` contains a hard-coded model list and an outdated BMAD skill list. | Populate optional controls and slash commands from the active ACP session's advertised capabilities/notifications. Do not present an app catalog as proof that a command is installed or runnable. |
| `sync-sessions.mjs` and log readers inspect Copilot CLI and VS Code session stores. | Preserve the supported legacy records as read-only history sources; never use them as a live ACP runtime or rewrite them during project selection. Keep source attribution in shared analytics. |

Current implementation evidence: `_bmad-ui/scripts/server/paths.ts`, `_bmad-ui/vite.config.ts`, `_bmad-ui/scripts/vite-plugin-static-data.ts`, `_bmad-ui/scripts/server/runtime/{sessions,state}.ts`, `_bmad-ui/scripts/server/routes/{index,sessions,workflow,orchestrator}.ts`, `_bmad-ui/scripts/server/analytics/store.ts`, `_bmad-ui/scripts/sync-sessions.mjs`, and `_bmad-ui/src/routes/__root.tsx`.

## Target components and responsibilities

```mermaid
flowchart LR
  Browser[Existing React UI]
  LocalAPI[Local Node service\nHTTP + SSE]
  Project[Project context\nselected canonical folder]
  BMAD[BMAD read models\n_workflows / artifacts / board]
  Workflow[BMAD workflow coordinator]
  Registry[Harness registry\nconfig + secret references]
  Sessions[Session controller\nregistry + event persistence]
  Store[OS user-data store\nproject-keyed sessions + analytics]
  Legacy[Read-only legacy history\nCopilot records and logs]
  ACP[ACP runtime port\none app-owned interface]
  SDK[Official ACP TypeScript SDK]
  Agent[Configured ACP process\nstdio JSON-RPC]
  A2UI[A2UI card renderer\noptional, later, capability-gated]

  Browser <-->|JSON requests / SSE events| LocalAPI
  LocalAPI --> Project
  Project --> BMAD
  Workflow --> Project
  Workflow --> Sessions
  LocalAPI --> Registry
  LocalAPI --> Sessions
  Sessions <--> Store
  Legacy --> Store
  Sessions --> ACP
  ACP --> SDK
  SDK <-->|ACP v1 over stdio| Agent
  Sessions -->|typed chat/tool/permission events| LocalAPI
  Agent -. advertised structured UI capability only .-> A2UI
  A2UI --> Browser
```

### Boundaries

- **React UI:** retains the current BMAD board, docs, analytics, session/log views, and workflow entry points. Adds project selection, recent projects, Settings, harness selection, and ACP chat controls. It never receives harness secrets or talks directly to agent subprocesses.
- **Local service and API:** owns process lifecycle, request validation, project context, settings, and session operations. It serves the production UI bundle and live API. API handlers should depend on application services, not `ViteDevServer`, so Vite development and the local service can use the same domain behavior.
- **Project context:** resolves the selected folder once and passes it explicitly to all project-scoped reads/writes. It reads current BMAD artifacts in place. Opening a folder must not initialize BMAD or make project-local UI state.
- **Harness registry:** stores labels, executable command, argv, enabled state, allowed project-relative `cwd`, and secret references. Launches use argv with shell disabled. Secret values remain server-side.
- **BMAD workflow coordinator:** retains workflow meaning, prompt/artifact preparation, story/epic association, queue/conflict rules, and status updates. It requests agent work via the session controller; it does not own a competing CLI process or a harness adapter.
- **ACP runtime port:** one small internal contract for start/initialize, create session, prompt/follow-up, cancel, configuration, commands, permissions, updates, and bounded close. The official SDK-backed ACP client is the sole first implementation. No registry of protocol adapters and no per-harness code.
- **Session controller/store:** owns session state transitions, a process handle per live session, typed events, reconnectable event history, log serialization/draining, usage/model availability, analytics finalization, and cleanup. The browser may disconnect without ending an active session.
- **Legacy history reader:** exposes existing Copilot artifacts as read-only sessions. It cannot start, resume, or receive new input. New ACP state is stored separately in user data.
- **A2UI renderer:** later, inside the existing chat message stream. It consumes validated app-supported card/form messages and returns constrained actions; it cannot replace the chat shell or directly invoke arbitrary UI capabilities. A2UI is not part of ACP v1.

## State ownership and project switching

| Data | Owner and location | Rules |
|---|---|---|
| Recent projects and non-secret harness configuration | OS-specific user config | One cross-platform path resolver. Linux follows XDG conventions; macOS and Windows use their user config areas. Exact resolver/library remains open. |
| Secret values | OS credential store; memory-only fallback for the current running app/session | Never send values to the browser, include them in errors, or write them to logs. Exact keychain provider remains open. |
| New sessions, prompts, event history, logs, analytics | OS user-data root, partitioned by a stable key derived from the normalized canonical project path | No private session files or identity marker in the project. Store only app-owned paths in metadata. Moving a project changes its identity unless the user explicitly relinks. |
| BMAD artifacts, sprint state, documents, workflow deliverables | Selected project, in their current BMAD locations (including `_bmad-output`) | Read/write only where the existing BMAD action requires it. Project selection itself is read-only. Validate all derived paths against the selected root. |
| Legacy Copilot sessions/logs/analytics | Their existing locations | Read-only view and source attribution. Do not copy/migrate/delete as a side effect of opening a project. |
| Live ACP process and pending permission | Local service session registry | Kept alive across browser close/project switch. On service stop, cancellation, log drain, and bounded cleanup. On service crash/restart, do not claim a live process resumed unless it can be verified; exact recovery policy is an open detail. |

The state path key must account for OS-specific path semantics (case/drive/UNC/symlinks). Use canonicalization before lookup and path-containment checks at every filesystem boundary. The exact stable hash format and explicit re-link flow should be agreed during detailed design, not guessed in this document.

## Session and event flow

1. User selects a project folder. The service validates and canonicalizes it, stores it in recent-project settings, and builds project-scoped BMAD views from that folder. No agent process starts and no files are created by selection.
2. User selects an enabled harness and starts a BMAD action or chat. The service resolves the harness record and project-relative `cwd`, loads/creates that project's session store, and records the session as planned.
3. The session controller starts one configured command with argv (no shell), project `cwd`, server-only environment, and separate protocol stdout/stderr. The ACP client negotiates `initialize`; it creates an ACP session rooted at the selected project; it sends the initial prompt.
4. ACP notifications and responses are validated and mapped to app-owned typed events. Assistant text, tool activity, available commands/configuration, permission requests, errors, and terminal state are persisted in arrival order. Protocol control frames are never rendered as user text.
5. The local API streams events to the browser over SSE. A reconnect obtains stored events/session state. User follow-up, configuration changes, permission decisions, and cancel use separate HTTP requests that the session controller translates to ACP SDK calls.
6. A prompt result is not automatically equivalent to process/session settlement. The session controller follows ACP lifecycle signals, drains queued writes before final status/analytics, and makes terminal finalization idempotent. Exact message type names and payloads come from the approved ACP v1 SDK/spec version, not local inventions.
7. On service stop, the UI/CLI warns if sessions are active. The service sends cancellation, waits for a bounded grace period, drains logs, and terminates remaining child process trees using the selected OS mechanism. It reports failures; it does not silently abandon children.

## Workflow and compatibility migration

Preserve the existing user-visible BMAD journeys and their purpose: `run-skill`, planned session start, follow-up, abort, story/workflow status updates, logs/session detail, analytics, and the epic’s “Develop all stories” action. Route every agent task through ACP. Use active-session config for model selection when advertised; do not send Copilot-only model overrides as ACP instructions. Treat missing model/usage as unavailable.

There are two different things currently called orchestration:

- The active “Develop all stories” UI flow is coordinated in `src/routes/epic.$epicId.tsx`. Its browser-side driver launches `dev-story`, `code-review`, and the retrospective through `/api/workflow/run-skill`, using current story state and dependency data. Its Stop control stops the browser-side driver from scheduling more work; it does not call `/api/orchestrator/stop` or cancel an already-running session.
- Separately, `/api/orchestrator/run` shell-spawns `pnpm bmad:orchestrate`. No caller for this route or `/api/orchestrator/run-stage` was found in the current UI source. The command has no definition in this checkout, and the repository marks its old implementation as historical. It is not a required dependency for the current UI workflow.

The target preserves the visible bulk workflow and dispatches its agent tasks through the ACP session controller. Whether its scheduling state moves from React/localStorage into the local service—so a batch continues after browser close—remains open. Before retiring the unused orchestrator endpoints, check whether any external clients depend on them. Do not restore the missing command merely to match stale documentation.

Existing Git/worktree behavior is a separate capability, not a side effect of ACP. New projects default to no automatic checkout/fetch/merge/push/removal. If a user enables the existing behavior for a project, show the planned actions and summarize them before execution. Preserve the current behavior for legacy existing projects only through a deliberate compatibility setting/migration, not by inheriting implicit global defaults.

## Alternatives considered

| Concern | Option | Decision and reason |
|---|---|---|
| App hosting | Keep Vite dev middleware as the service | Reject for production: the current API is attached to Vite development hosting; build-time output is a static snapshot and cannot own persistent ACP processes. |
| App hosting | Independent local Node service serves UI and live API; Vite remains for development/build | **Recommend.** Matches one manually managed instance, persistent sessions, and a production build without requiring a per-project UI install. Reuse API/domain services rather than duplicating business behavior. |
| App hosting | Wrap UI in Electron/Tauri | Defer. Could simplify a native folder dialog, but adds a desktop packaging/runtime surface not required for the approved browser-based local service. Revisit only if a native dialog cannot be delivered cleanly. |
| Private state | Store sessions inside each project | Rejected by scope: creates project artifacts, complicates moves, and mixes app state with BMAD deliverables. Use user data keyed by canonical project path. |
| Harness support | Add one app adapter per popular harness | Reject: duplicates harness protocol behavior and creates ongoing compatibility code. Use configured ACP commands and one ACP client. |
| ACP boundary | Let routes call the SDK directly | Reject: couples BMAD workflows and route code to protocol lifecycle. Use one narrow app-owned session interface, not a generic plugin framework. |
| Process reuse | Share/pool one harness process across sessions | Rejected for v1: increases correlation, project-context, and cleanup complexity. One process per session is the approved simple rule. |
| BMAD commands | Scan/merge global and project skill directories in the UI | Reject: the harness owns resolution and precedence. Use commands advertised by the active ACP session, without claiming they are a complete BMAD inventory. |
| UI extensions | Make A2UI the chat shell or require it for agents | Reject: chat remains fixed and ordinary ACP agents remain usable without A2UI. Add only a constrained optional renderer later. |

## Decisions still open at this architecture gate

These are implementation-level choices that are not established by the approved scope and should not be smuggled in as settled:

1. **Native folder chooser:** which supported cross-platform bridge/helper provides the native picker when the app is a browser UI; how it behaves when unavailable. Path entry remains the fallback. Do not assume a browser file input exposes a usable absolute path to the service.
2. **Service launcher/lifecycle:** exact global installation/CLI packaging, background-process ownership, PID/IPC approach, and Windows process-tree cleanup versus macOS/Linux. It must provide explicit start/stop/status and avoid autostart.
3. **Platform storage resolver:** exact config/data directory library and canonical path normalization, including symlinks, Windows case/UNC paths, and explicit project-state relinking.
4. **Browser-to-service request protection:** exact origin/token/CSRF mechanism for a loopback service. Loopback-only is necessary but does not alone protect against hostile local web pages.
5. **Credential store:** exact per-OS credential-store integration and how memory-only secrets are entered/re-entered after restart.
6. **Session recovery after service crash:** how to detect stale records and child processes without falsely declaring an ACP session resumed; graceful-stop behavior is already approved.
7. **Legacy history boundary:** preserve current Copilot readers as read-only, but confirm which legacy project/global cache records should be shown for a selected project and how duplicate records are labeled.
8. **Bulk workflow ownership and legacy endpoints:** preserve the existing “Develop all stories” sequence through ACP. Decide whether its scheduling must continue after browser close (which requires service-owned coordinator state), and check for external consumers of `/api/orchestrator/run`, `/run-stage`, `/input`, and `/stop` before retiring those routes.
9. **Git opt-in UX and compatibility:** how to represent the per-project opt-in and summarize merge/push/removal. New project default is off; do not infer a safe migration for existing project preferences.
10. **A2UI binding:** exact message source, capability signal, component catalog, validation, and action allowlist. It remains optional and does not become a custom ACP claim.
11. **Timeouts and resource limits:** numeric bounds for initialize, pending permissions, cancellation, process shutdown, and protocol/event size limits. Use bounded behavior, but choose values with tests and user-visible error handling.

## V-model verification map

| RUP/V-model level | Beads / evidence | Verification expected before the matching gate passes |
|---|---|---|
| User need and system acceptance | `.10` scope approval; `.13` local-app acceptance | Demonstrate one service, folder selection, retained BMAD views/actions, cross-platform behavior, and accurate limitations. The user accepts the result. |
| System architecture | `.11` architecture approval | Review this architecture and its open decisions; confirm the local-service, state, ACP, workflow, legacy-history, A2UI, and security boundaries. No construction starts before approval. |
| Component design | `.1` project selection; `.2` session storage; `.3` harness settings | Unit tests for OS path resolution, project canonicalization/containment, no writes on open, storage partitioning/relinking, settings persistence, and secret redaction. |
| ACP/session component design | `.4` chat stream; `.5` tools/permissions; `.6` options/commands | Deterministic fake-ACP tests for handshake, streaming, error/exit, cancel, reconnect, event ordering, supported/unsupported capabilities, permission wait/deny, and option/command updates. |
| BMAD integration design | `.7` workflow migration | Focused tests cover `run-skill`, planned starts, follow-up, abort, story status, analytics, and the actual “Develop all stories” sequence, including dependency/conflict handling and Stop behavior. Verify no agent task bypasses ACP; if scheduling must survive browser close, test service-owned continuation. Check for external consumers before retiring legacy orchestrator routes. |
| Integration/transition | `.8` docs and verification; `.12` independent assurance; `.13` acceptance | Browser journey against the local service; OS path/process checks on Windows/macOS/Linux as claimed; real ACP harness smoke only when actually run; independent local-boundary review; user acceptance. |

Fake subprocess tests establish protocol and state behavior; they do not prove compatibility with a real ACP harness. Report the exact OS, Node version, harness, and revision for live smoke tests. Keep Node 25 excluded.

## Source references

- Existing app and route facts: `_bmad-ui/scripts/server/paths.ts`, `_bmad-ui/vite.config.ts`, `_bmad-ui/scripts/vite-plugin-static-data.ts`, `_bmad-ui/scripts/server/runtime/{sessions,state}.ts`, `_bmad-ui/scripts/server/routes/{sessions,workflow,orchestrator}.ts`, `_bmad-ui/scripts/server/analytics/store.ts`, `_bmad-ui/scripts/sync-sessions.mjs`, `_bmad-ui/src/routes/__root.tsx`.
- Existing architecture descriptions: `docs/integration-architecture.md`, `docs/architecture-bmad-orchestrator.md`, `docs/development-guide-bmad-orchestrator.md` (the last currently describes a missing in-repo orchestrator path).
- ACP v1 source of truth: [overview](https://agentclientprotocol.com/protocol/v1/overview), [transports](https://agentclientprotocol.com/protocol/v1/transports), [sessions](https://agentclientprotocol.com/protocol/v1/session-setup), [prompt lifecycle](https://agentclientprotocol.com/protocol/v1/prompt-turn), [security](https://agentclientprotocol.com/protocol/v1/security).
- A2UI v1.0: [specification](https://a2ui.org/specification/v1.0-a2ui/), [client integration](https://a2ui.org/guides/client-integration/). No standard ACP binding is established by this architecture.
