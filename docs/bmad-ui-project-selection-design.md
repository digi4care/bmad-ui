# Bead .1: global project selection decisions

## Summary

Bead `.1` adds project opening to the globally running BMAD UI. The app remains one manually started local service with a browser interface; the user selects one active project at a time and can return to recent projects. The app reads BMAD data from the selected project without installing or initializing BMAD and keeps its own session/settings data outside the project. This note records the decisions accepted in the Planorama review. It does not implement the service or close the Bead.

## Terms

- **Local service:** The cross-platform Node process that serves the UI/API and owns project selection and active sessions. It binds only to loopback.
- **Project identity:** The canonical real filesystem path of an existing project directory. Symlink paths resolving to the same directory share an identity; moving a directory requires explicit relinking.
- **Native picker bridge:** A small app-owned Node interface for opening an operating-system directory dialog. Path entry remains the fallback when the native dialog is unavailable.

## Why

The current app assumes the project is the repository that contains `_bmad-ui`. The desired use is different: start the app once, open any project folder in the browser, and use the app against that folder on Windows, macOS, or Linux. Greenfield projects must remain openable; opening a folder must not install BMAD, initialize files, or create app/session state in the project.

## Locked decisions

### Local service lifecycle — durable

| Option | UX | Correctness | Risk | Cost |
|---|---|---|---|---|
| **A. CLI starts a detached background service and provides start/stop/status; no OS-login autostart. Chosen.** | good | good | mixed | mixed |
| B. Keep the service in a foreground terminal and stop it with Ctrl+C. | mixed | good | good | good |
| C. Install a manually managed OS service on each platform. | good | good | mixed | poor |

**Why A:** One CLI-controlled service matches the one-instance workflow and remains alive when the browser closes without installing a system service. Its weakest axis is risk: process ownership and cleanup differ on Windows and require platform-specific tests.

### Browser-to-service protection — durable

| Option | UX | Correctness | Risk | Cost |
|---|---|---|---|---|
| A. Loopback bind, strict Host/Origin checks, no CORS, JSON-only mutations. | good | mixed | mixed | good |
| **B. A plus a per-instance browser session cookie and CSRF token for mutations; never put the secret in a URL. Chosen.** | mixed | good | good | mixed |
| C. Require a local password or pairing code. | poor | good | good | poor |

**Why B:** Host/Origin checks block common cross-site paths; the session cookie and CSRF token add a second check without creating user accounts. Its weakest axis is UX: the app must establish and renew the local browser session reliably, including after a service restart. This protects the browser control boundary; it does not sandbox agents or reduce their operating-system permissions.

## Routine choices

- **Folder chooser:** Use a small cross-platform Node bridge for the native directory dialog, with path entry as fallback. No third-party picker package was selected. A preliminary search found candidates but did not validate their maintenance or cross-platform behavior; validate before adding a dependency, or use OS-native dialog tools behind the same interface.
- **Service control:** The CLI stores an instance record in app data containing the PID and a random control secret. `status` checks the service; `stop` makes an authenticated graceful-shutdown request so the service can cancel/drain its child sessions before exiting. Verify process identity and protect the record; do not kill an arbitrary PID from a stale record.
- **Project identity:** Resolve an existing directory to its real filesystem path. Symlink aliases point to the same project. Moving a project requires explicit relinking. Keep Windows case/UNC and platform behavior covered by tests.
- **Config and user data paths:** Implement a small app-owned resolver using Node built-ins and environment variables rather than adopting a path library whose conventions may differ. Follow XDG conventions on Linux, per-user application data on Windows, and Application Support on macOS. Test the exact chosen locations and environment overrides on each platform.
- **Distribution:** Keep GitHub Releases as the distribution channel for the global app; do not publish it to npm. The previous GitHub-only release instruction applies to this app.
- **Project state:** Persist the active/recent project list and new app/session state in OS user data, keyed by project identity. Do not write app/session state into a project folder. Use the existing BMAD artifacts in their normal project locations, including `_bmad-output`.
- **Project behavior:** Any existing directory can be opened, including one without `_bmad-output`. Opening or detecting a project never installs or initializes BMAD.

## Verified facts

- `_bmad-ui/scripts/server/paths.ts` currently derives `projectRoot` from the app package location and derives `_bmad-output` from that fixed root. Multiple backend readers import this fixed root.
- `_bmad-ui/vite.config.ts` currently attaches API handlers to Vite's development server. The approved target is a persistent local Node service; this requires more than changing the selected root in the existing dev middleware.
- The current `env-paths` documentation provides XDG locations on Linux and Application Support for macOS data, but its macOS config path is `Library/Preferences`. It therefore does not match the selected app-owned path policy without an override.
- Initial search surfaced native-picker package candidates, but no dependency was validated or selected. Do not treat the search results as compatibility evidence.

## Risks

- Loopback-only binding is not sufficient browser request protection; implement the accepted Host/Origin, cookie, and CSRF boundary before exposing project-path or control APIs.
- A project directory is working context, not a sandbox. Agents have the OS permissions of the user running the local service.
- Real-path identity, symlink behavior, Windows case and UNC paths, and explicit relinking after moves must be tested. Never silently attach old session data to a different project.
- A missing Linux dialog utility must produce a usable path-entry fallback. Do not claim cross-platform picker support based only on Linux development.
- Stale instance records must not stop unrelated processes. Graceful shutdown and child-process cleanup need OS-specific verification.
- GitHub-only distribution still needs release artifact format and update instructions; no npm publishing is in scope.

## Deferred

- Exact native-dialog package or per-OS tool implementation; validate compatibility before choosing. Keep path entry available.
- Exact GitHub Release artifact formats and update procedure.
- Detailed stale-PID recovery and Windows process-tree cleanup; test against the chosen CLI/service control design.
- Exact tests for Windows path case/UNC behavior and project relinking after a move.
- Whether BMAD bulk-workflow scheduling continues after browser closure remains a separate architecture question; this project-selection decision does not settle it.
- Whether external clients depend on the legacy `/api/orchestrator/*` routes remains unverified; do not retire them without checking.

## Verification plan for Bead .1

- Unit-test config/data path resolution for Linux XDG overrides, macOS Application Support, and Windows per-user app-data inputs without relying on the host OS.
- Test real-path identity: symlink aliases resolve to one project identity; moved folders require relinking rather than silent reuse.
- Test folder picking through the native bridge where available and path entry when the dialog is missing or cancelled.
- Integration-test selecting two existing BMAD projects and one greenfield directory; every project-scoped read must use the active project.
- Verify restart restores active/recent projects and writes no project-local session/app state.
- Verify hostile or unexpected browser origins cannot issue project-selection or service-control mutations.
- Run platform smoke checks on Windows, macOS, and Linux before claiming all three are supported. Record OS, Node version, harness, revision, and actual outcomes.
