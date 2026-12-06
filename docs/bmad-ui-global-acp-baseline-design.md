# BMAD UI global ACP baseline

## Summary

- **Status:** The user approved the scope in Bead `bmad-ui-5k4.10`, which is closed. This document records the scope handoff; the architecture proposal is in `docs/bmad-ui-global-acp-architecture.md` and Bead `.11` remains open for review. No implementation is authorized by this document.

## Terms

- **BMAD-first:** BMAD workflow control and project monitoring are the product focus; generic ACP chat supports them.
- **Global BMAD availability:** BMAD skills installed for the user's agent environment, distinct from BMAD artifacts/configuration in a selected project.
- **Project context:** The selected folder used by the app for project artifacts and the ACP session's working directory. It is not a security sandbox.
- **ACP session:** A conversation/session handled by an ACP-speaking agent process.
- **Service stop:** An explicit command to stop the local service and its managed ACP child processes; closing the browser is not a stop.

## Why

The existing app already provides BMAD-related project views, workflows, session monitoring, logs, and analytics. The goal is to make that app usable as one local service across projects and replace its Copilot-shaped agent connection with ACP, while retaining useful BMAD behavior. The user does not want to install a separate copy of the UI into each project, and does not want the first release to expand into remote agents, RPC, or a full replacement for a coding-agent IDE.

## Locked decisions

### BMAD-first product, not a generic AI IDE

| Option | UX | Correctness | Risk | Cost |
|---|---|---|---|---|
| **A. Keep BMAD workflows/monitoring primary; generic chat supports them.** | mixed | good | good | good |
| B. Make generic ACP chat co-equal/primary, with BMAD pages as features. | good | mixed | poor | poor |
| C. Limit the app to BMAD workflow actions and remove open-ended chat. | poor | mixed | mixed | good |

**Decision: A.** Preserve the current BMAD product shape, with generic chat as a supporting surface. B expands this into a broader coding-chat product; C removes a useful existing interaction.

### Let the agent harness resolve BMAD global/project skill precedence

| Option | UX | Correctness | Risk | Cost |
|---|---|---|---|---|
| **A. Trust the active harness to resolve project-local skills before global ones; use ACP's advertised commands as the runnable list.** | mixed | good | good | good |
| B. Also scan Pi's global and project skill directories to show installation provenance. | good | mixed | mixed | mixed |
| C. Merge/select skill files and enforce precedence inside the UI. | mixed | poor | poor | poor |

**Decision: A.** The expected resolution is project-local first, global fallback, but the harness owns that resolution. ACP v1 does not define skill directories or filesystem precedence; it can report commands available in the active session. The app must not claim ACP itself performs skill discovery or reproduce Pi's precedence rules. The trade-off is that ACP may not tell the UI whether a command came from the global or project directory.

## Routine choices

### Project and state

- Provide a native cross-platform folder chooser, with path entry as a fallback. The implementation mechanism is an architecture decision, not settled here.
- Keep one active project context at a time and provide a recent-project list. Multiple sessions within the active project are allowed.
- Allow opening any folder. Detect and report BMAD state; do not install or initialize BMAD just because a folder was opened. BMAD-specific project views depend on the files/configuration that are actually present.
- Read project BMAD artifacts from their normal locations, including an existing `_bmad-output`. Do not create `_bmad-ui-output` in the first version. BMAD workflows write project deliverables where BMAD expects them.
- Store new private session history, logs, and analytics in OS user data, keyed by the normalized canonical project path. Do not write an identity marker or private session files into the project. If the project moves, treat it as a new identity unless the user explicitly re-links the old state.
- Keep non-secret harness settings in the OS-specific user config area. Store secrets in the OS credential store. If no credential store is available, allow memory-only secret entry for the current running app/session; never silently persist plaintext.
- Preserve old Copilot records/logs/analytics as read-only history, read from their existing project-local location when present. Do not move, rewrite, or delete them automatically. New ACP state goes to OS user data.

### Local service, sessions, and permissions

- Run an explicitly managed background local service with `start`/`stop`/`status` behavior. Do not auto-start at OS login in the first release. Closing the browser does not stop the service.
- Bind the service to loopback only; do not expose it to LAN or remote hosts. Include request/origin protections in the security design.
- Start one ACP subprocess per chat/session. Do not add process pooling until measurements justify it.
- Active sessions continue after browser close and project switching until the user cancels them or stops the service. Show which project owns each active session and warn before leaving active work.
- On explicit service stop, warn/confirm when sessions are active, send ACP cancellation, drain logs, then stop child processes with a bounded fallback. Do not orphan agent children.
- Use ACP `session/load` only if an agent advertises it. Otherwise retain the transcript as historical and require an explicit new session; do not replay history automatically or claim the agent resumed.
- Keep only core ACP lifecycle requirements for agent registration. Detect optional features and expose controls only when advertised. Optional config options, slash commands, tool details, and session load are not universal prerequisites.
- A permission request waits for the user while the UI is disconnected; never auto-approve. On a bounded timeout, deny/cancel and show the result when the UI reconnects.
- The selected project root determines session context. If harness `cwd` remains configurable, allow only a relative subdirectory inside that root and validate it. Do not permit an arbitrary absolute override.
- The selected project is not a sandbox. The agent runs with the OS permissions of the user who started the service. ACP permission prompts do not restrict filesystem access.

### BMAD workflows and reporting

- Preserve the existing BMAD screens and workflow entry points. The active “Develop all stories” sequence is coordinated by the UI and dispatches `dev-story`, `code-review`, and retrospective through `/api/workflow/run-skill`; preserve that behavior through ACP. Do not depend on the missing `pnpm bmad:orchestrate` command. Decide whether batch scheduling must continue after browser close; if yes, move that coordinator state into the local service.
- Keep automatic Git/worktree capability only as explicit per-project opt-in, off by default for newly loaded projects. Summarize merge/push/removal actions clearly before execution. ACP agent interaction must not trigger Git changes implicitly.
- Distinguish the BMAD modules/skills installed for the user's agent from the commands advertised in an ACP session. Use the session's ACP command updates for runnable slash commands; do not present a repository-wide catalog as installed or runnable.
- First BMAD-aware scope targets current BMAD v7 modules. Do not maintain a v6 or standalone-CIS compatibility/alias layer initially. Preserve legacy files; old commands may appear only if the active ACP agent advertises them.
- Keep one shared analytics view. Identify the runtime/harness, preserve legacy records, and show unavailable model/usage values as unknown/not reported rather than zero or estimates. Do not add per-harness analytics adapters.

### A2UI and scope boundaries

- A2UI cards/forms are a follow-on slice after ACP chat and existing BMAD controls work. The chat shell remains fixed; only inline cards/forms are in scope for that later slice.
- Define and test an app-owned, capability-gated A2UI binding later. Ordinary ACP agents remain text-only unless they support the binding. The official A2UI docs do not define a standard ACP binding.
- First release targets Windows, macOS, and Linux as a native local app. Docker/sandbox compatibility is a future deployment target, not a first-release acceptance requirement. Do not assume a container can open the host folder chooser or access the host credential store.
- Remote VPS agents, LAN access, RPC, OS-login autostart, and enforced sandboxing are out of scope for the first release.
- Each epic/vertical slice must have explicit acceptance criteria and mapped verification evidence in the V-model. This is a planning requirement, not permission to start implementation.

## Verified facts

### Existing app facts from this checkout

- `_bmad-ui/vite.config.ts` attaches API routes through the Vite development server; `_bmad-ui/scripts/vite-plugin-static-data.ts` emits static data at build time. The built static site is not by itself the requested persistent interactive local service.
- `_bmad-ui/scripts/server/paths.ts` derives `projectRoot` from the installed app and reads project BMAD output under `_bmad-output`; current session data is under `_bmad-ui/agents`. A multi-project app needs an explicit selected-project context across routes, artifacts, session logs, and analytics.
- `_bmad-ui/scripts/server/runtime/sessions.ts` uses a Copilot-shaped command template and shell process launch. It also contains worktree/Git completion behavior. `_bmad-ui/scripts/server/routes/orchestrator.ts` has legacy endpoints, including a shell-spawn of `pnpm bmad:orchestrate`; current UI code does not call those endpoints. The active bulk story flow is in `_bmad-ui/src/routes/epic.$epicId.tsx` and uses `/api/workflow/run-skill`. Preserve that user-visible flow through ACP; check for external API consumers before retiring the legacy routes.
- `_bmad-ui/src/routes/__root.tsx` contains a hard-coded model list and stale BMAD skill names. The current selector cannot be treated as an authoritative installed-skill inventory.

### ACP and A2UI facts

- ACP v1 uses JSON-RPC 2.0 over newline-delimited stdio for the local subprocess transport. The client starts the agent, negotiates capabilities, creates a session, sends prompts, and receives session updates. Optional capabilities such as loading a session must be checked, not assumed.
- `available_commands_update` describes commands available in the active session; it is not a canonical inventory of installed BMAD modules or their filesystem origins.
- ACP does not sandbox the agent process. The process receives the OS permissions provided by its launcher.
- A2UI v1.0 uses structured JSON messages and a trusted renderer component catalog. The A2UI docs describe transport options, including MCP, but no standard ACP binding was found.

### User-reported facts and validation still required

- The user reports that ACP-compatible harnesses they configured work well in Zed. This supports the basic ACP client direction; it does not by itself verify BMAD command updates, session working-directory behavior, or this app's existing workflow integration.
- The user describes Pi BMAD skill locations as `~/.pi/skills/bmad` globally and `<project>/.pi/skills/bmad` per project, with project-local skills taking precedence over global skills of the same name. The app will rely on the harness's resolution and ACP session updates rather than reimplementing it. Verify this with a real Pi ACP session before claiming the commands work through this app.

## Risks

- A configured harness must actually speak ACP. A command string alone does not turn an ordinary CLI into an ACP agent.
- ACP does not standardize BMAD installation paths, skill provenance, or global/project precedence. If an agent does not advertise an installed skill through ACP, a generic client cannot reliably expose it as runnable without a separate integration.
- The background local service launches processes with user permissions. Loopback-only access protects the control API from remote clients but does not restrict what an agent process can read or change on the machine.
- The existing orchestrator may contain Copilot-specific assumptions; preserving its UI contract may require a meaningful internal migration.
- Native project selection, OS-specific config/data paths, keychain integration, process shutdown, and browser request protections need verification on all supported operating systems.
- A2UI over ACP is an app-level convention, not plug-and-play interoperability. This is why A2UI is deferred.
- Path-keyed session state will not follow a moved project without explicit re-linking.

## Deferred

- Exact Windows/macOS/Linux config and user-data paths; use platform conventions rather than hard-coding Linux `~/.config` everywhere.
- The cross-platform native folder-picker mechanism and its interaction with the browser/local service.
- Canonical-path normalization details, explicit project re-linking UX, local request/origin protection, and credential-store implementation.
- Exact timeout values for pending permissions and bounded service shutdown.
- A2UI transport/action mapping and the capability negotiation for agents that support it.
- Docker/sandbox deployment and any filesystem/process isolation; revisit only with a concrete requirement and testable boundary.
- BMAD v6/standalone-CIS compatibility and harness-specific skill-origin labels.

## Open threads

- Bead `bmad-ui-5k4.10` is closed after the user's explicit scope approval.
- Bead `bmad-ui-5k4.11` has an architecture proposal in `docs/bmad-ui-global-acp-architecture.md`; it remains open until the user approves the architecture baseline.
- The first real Pi ACP smoke test must verify that the harness advertises the resolved BMAD command set and uses project-local-over-global skill precedence for the selected project.

## Source references

- Current app source: `_bmad-ui/vite.config.ts`; `_bmad-ui/scripts/server/routes/index.ts`; `_bmad-ui/scripts/vite-plugin-static-data.ts`; `_bmad-ui/scripts/server/paths.ts`; `_bmad-ui/scripts/server/runtime/sessions.ts`; `_bmad-ui/scripts/server/routes/{workflow,sessions,orchestrator}.ts`; `_bmad-ui/src/routes/__root.tsx`; `_bmad-ui/src/app.tsx`.
- ACP v1: [overview](https://agentclientprotocol.com/protocol/v1/overview), [transports](https://agentclientprotocol.com/protocol/v1/transports), [sessions](https://agentclientprotocol.com/protocol/v1/session-setup), [prompt lifecycle and updates](https://agentclientprotocol.com/protocol/v1/prompt-turn), [slash commands](https://agentclientprotocol.com/protocol/v1/slash-commands), [security](https://agentclientprotocol.com/protocol/v1/security). TypeScript SDK: [source](https://github.com/agentclientprotocol/typescript-sdk/tree/89a878b2319725fba8542b10e37d42c08d86a824).
- A2UI: [v1.0 specification](https://a2ui.org/specification/v1.0-a2ui/), [client integration](https://a2ui.org/guides/client-integration/), [MCP integration](https://a2ui.org/guides/mcp-overview/).
- BMAD v7.2.0: [README](https://github.com/bmad-code-org/bmad-method/blob/c978bf8542c3f13f734dc70356266d40514c3a94/README.md), [`modules.toml`](https://github.com/bmad-code-org/bmad-method/blob/c978bf8542c3f13f734dc70356266d40514c3a94/skills/core-tools/bmad/assets/modules.toml). The separate CIS module and generated plugin distribution are documented in the Bead `bmad-ui-5k4.9` research comment.
