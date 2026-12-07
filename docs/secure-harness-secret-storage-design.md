# Secure persistence for harness secrets

## Summary

Store harness environment secrets in an OS-backed credential store through `@napi-rs/keyring`. Never persist secret values as plaintext in the app configuration, project folder, browser response, or logs. If a durable OS store is unavailable, keep the value only in memory for the current app session and tell the user that it will not survive an app restart. Non-secret harness metadata remains in the platform-specific app configuration.

## Terms

- **Harness secret:** An environment-variable value supplied by the user that may contain an API key, token, or other credential.
- **OS credential store:** The platform-managed store used to protect credentials, such as a system keychain or credential manager.
- **Memory-only secret:** A secret held only by the running app process; it is lost when that process exits.
- **Plaintext persistence:** Writing a secret value directly to a readable config, project, or log file.

## Why

The global app must let users configure ACP harness commands and environment variables without leaking credentials to the browser or logs. Harness settings should remain useful across app restarts, but silently writing secrets to a normal config file would create an unsafe and hard-to-see exposure. The remaining trade-off was durable OS-backed storage versus asking users to re-enter every secret after every restart.

## Locked decisions

None. This is a routine implementation choice, not a durable architecture lock.

## Routine choices

- Use `@napi-rs/keyring` for OS-backed secret storage across supported platforms.
- If a durable OS store cannot be used, retain the secret only in process memory and label it clearly as non-persistent. Never fall back to plaintext storage.
- Keep secret values server-side. Do not return them in settings API responses or include them in logs.
- Keep harness metadata in the app's platform-specific configuration and secret values in the credential store.
- On Linux, do not silently treat an ephemeral keyring backend as durable storage. The implementation must either select the durable Secret Service backend explicitly or identify the actual persistence state and disclose it accurately before relying on an ephemeral fallback.

## Verified facts

- The `@napi-rs/keyring` project describes a Node.js binding to the Rust `keyring` project and provides platform-specific packages for macOS, Windows, and Linux: [project repository](https://github.com/Brooooooklyn/keyring-node).
- Its README says Linux tries Secret Service first and then falls back to kernel keyutils. The README describes keyutils credentials as in-memory and not persistent across reboots. That automatic fallback must not be presented by the app as durable secret storage.
- The former `node-keytar` repository was archived by its owner on 2022-12-15: [archive notice](https://github.com/atom/node-keytar).
- No secret-storage implementation was added as part of this decision.

## Risks

- `@napi-rs/keyring` ships native binaries; packaging and installation must be verified on Windows, macOS, and Linux for the app's supported Node versions.
- Linux backend availability and lifetime differ by user session. The app must distinguish durable storage from memory-only fallback and must not silently claim persistence.
- The package's Linux dependency bundle includes third-party licenses that must be reviewed before distribution.
- Credential-store access can fail because the store is locked, unavailable, or denied. The app needs an actionable message and must not log the secret while handling that failure.

## Deferred

- Validate the selected package on the supported Windows, macOS, and Linux environments and record the versions and outcomes.
- Define the exact UI for a secret that is memory-only, including how users re-enter it after restart.
- Decide whether any secret migration is needed if an earlier implementation has persisted values; no such migration is authorized here.

## Open threads

- The user accepted OS-backed storage through `@napi-rs/keyring` with a clearly disclosed memory-only fallback. Implementation and platform validation remain for the ACP harness-settings slice.
