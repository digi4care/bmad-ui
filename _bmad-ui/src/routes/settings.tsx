import { useQuery, useQueryClient } from "@tanstack/react-query"
import { createRoute, Link } from "@tanstack/react-router"
import { useEffect, useState } from "react"

import { apiFetch, ensureBrowserSession } from "../lib/api"
import { apiUrl, IS_GLOBAL_APP, IS_LOCAL_MODE } from "../lib/mode"
import { rootRoute } from "./__root"

type SecretStorage = "system" | "session"
type HarnessEnvironment = {
  name: string
  configured: boolean
  storage: SecretStorage
}
type HarnessSummary = {
  id: string
  label: string
  command: string
  args: string[]
  cwd: string | null
  enabled: boolean
  env: HarnessEnvironment[]
}
type HarnessCheck =
  | { ok: true; protocolVersion: number; durationMs: number }
  | { ok: false; code: string; message: string; durationMs: number }
type HarnessForm = {
  label: string
  command: string
  argsText: string
  cwd: string
  enabled: boolean
  envRows: EnvironmentRow[]
}
type EnvironmentRow = {
  id: string
  name: string
  value: string
  existing: boolean
  configured: boolean
  storage: SecretStorage | null
  remove: boolean
}
type ProjectState = {
  activeProject: { id: string; name: string; path: string } | null
}

let nextEnvironmentRowId = 0

function emptyEnvironmentRow(): EnvironmentRow {
  return {
    id: `new-${nextEnvironmentRowId++}`,
    name: "",
    value: "",
    existing: false,
    configured: false,
    storage: null,
    remove: false,
  }
}

function emptyForm(): HarnessForm {
  return {
    label: "",
    command: "",
    argsText: "",
    cwd: "",
    enabled: true,
    envRows: [],
  }
}

function formFromHarness(harness: HarnessSummary): HarnessForm {
  return {
    label: harness.label,
    command: harness.command,
    argsText: harness.args.join("\n"),
    cwd: harness.cwd ?? "",
    enabled: harness.enabled,
    envRows: harness.env.map((entry) => ({
      id: `${harness.id}:${entry.name}`,
      name: entry.name,
      value: "",
      existing: true,
      configured: entry.configured,
      storage: entry.storage,
      remove: false,
    })),
  }
}

async function responseError(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: unknown }
    if (typeof payload.error === "string" && payload.error.length > 0) return payload.error
  } catch {
    // Fall through to a stable status-based message.
  }
  return `Request failed (${response.status})`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "The request could not be completed."
}

function SettingsPage() {
  const queryClient = useQueryClient()
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<HarnessForm | null>(null)
  const [saving, setSaving] = useState(false)
  const [checkingId, setCheckingId] = useState<string | null>(null)
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null)
  const [operationError, setOperationError] = useState<string | null>(null)
  const [gitSaving, setGitSaving] = useState(false)
  const [gitEnabled, setGitEnabled] = useState(false)
  const [gitNotice, setGitNotice] = useState<string | null>(null)
  const [gitError, setGitError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [checks, setChecks] = useState<Record<string, { ok: boolean; message: string }>>({})
  const [confirmEnable, setConfirmEnable] = useState(false)
  async function saveGitAutomation(enabled: boolean) {
    setGitSaving(true)
    setGitError(null)
    setGitNotice(null)
    try {
      const response = await fetch("/api/project/git-automation", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      })
      if (!response.ok) throw new Error(await responseError(response))
      const payload = (await response.json()) as { enabled: boolean; message?: string }
      setGitEnabled(payload.enabled)
      if (activeProject) {
        queryClient.setQueryData(["git-automation", activeProject.id], { enabled: payload.enabled })
      }
      setGitNotice(
        payload.message ??
          (payload.enabled
            ? "Git automation enabled for this project."
            : "Git automation turned off for this project.")
      )
      setConfirmEnable(false)
    } catch {
      setGitError("Could not save project Git automation setting.")
    } finally {
      setGitSaving(false)
    }
  }

  const harnessesQuery = useQuery<HarnessSummary[]>({
    queryKey: ["harnesses"],
    queryFn: async () => {
      if (IS_GLOBAL_APP) await ensureBrowserSession()
      const response = await apiFetch(apiUrl("/api/harnesses"))
      if (!response.ok) throw new Error(await responseError(response))
      const payload = (await response.json()) as { harnesses?: unknown }
      if (!Array.isArray(payload.harnesses)) throw new Error("Harness settings response is invalid")
      return payload.harnesses as HarnessSummary[]
    },
    enabled: IS_LOCAL_MODE,
  })

  const projectQuery = useQuery<ProjectState>({
    queryKey: ["projects"],
    queryFn: async () => {
      await ensureBrowserSession()
      const response = await fetch("/api/projects", { credentials: "same-origin" })
      if (!response.ok) throw new Error(await responseError(response))
      return (await response.json()) as ProjectState
    },
  })
  const activeProject = projectQuery.data?.activeProject ?? null
  const gitAutomationQuery = useQuery({
    queryKey: ["git-automation", activeProject?.id],
    queryFn: async () => {
      const response = await fetch("/api/project/git-automation", { credentials: "same-origin" })
      if (!response.ok) throw new Error(await responseError(response))
      return (await response.json()) as { enabled: boolean }
    },
    enabled: Boolean(activeProject),
  })
  useEffect(() => {
    if (gitAutomationQuery.data && !gitSaving) setGitEnabled(gitAutomationQuery.data.enabled)
  }, [gitAutomationQuery.data, gitSaving])

  const harnesses = harnessesQuery.data ?? []
  const canCheck = !IS_GLOBAL_APP || Boolean(activeProject)

  const updateForm = (update: Partial<HarnessForm>) => {
    setForm((current) => (current ? { ...current, ...update } : current))
  }

  const updateEnvironmentRow = (index: number, update: Partial<EnvironmentRow>) => {
    setForm((current) =>
      current
        ? {
            ...current,
            envRows: current.envRows.map((row, rowIndex) =>
              rowIndex === index ? { ...row, ...update } : row
            ),
          }
        : current
    )
  }

  const beginCreate = () => {
    setEditingId(null)
    setPendingDeleteId(null)
    setForm(emptyForm())
    setOperationError(null)
    setNotice(null)
  }

  const beginEdit = (harness: HarnessSummary) => {
    setEditingId(harness.id)
    setPendingDeleteId(null)
    setForm(formFromHarness(harness))
    setOperationError(null)
    setNotice(null)
  }

  const saveHarness = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!form || saving) return

    const environment: Record<string, string | null> = {}
    const names = new Set<string>()
    for (const row of form.envRows) {
      const name = row.name.trim()
      if (!name || row.remove) continue
      const normalizedName = name.toUpperCase()
      if (names.has(normalizedName)) {
        setOperationError(`Environment variable ${name} is listed more than once.`)
        return
      }
      names.add(normalizedName)
      if (row.value.length > 0) environment[name] = row.value
      else if (row.existing) environment[name] = null
    }

    const payload = {
      label: form.label.trim(),
      command: form.command.trim(),
      args: form.argsText.split(/\r?\n/).filter((argument) => argument.length > 0),
      cwd: form.cwd.trim() || null,
      enabled: form.enabled,
      env: environment,
    }
    setSaving(true)
    setOperationError(null)
    setNotice(null)
    try {
      const editing = editingId !== null
      const endpoint = editing
        ? apiUrl(`/api/harnesses/${encodeURIComponent(editingId)}`)
        : apiUrl("/api/harnesses")
      const response = await apiFetch(endpoint, {
        method: editing ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
      if (!response.ok) throw new Error(await responseError(response))
      await queryClient.invalidateQueries({ queryKey: ["harnesses"] })
      setForm(null)
      setEditingId(null)
      setNotice(editing ? "Harness settings saved." : "Harness added.")
    } catch (saveError) {
      setOperationError(errorMessage(saveError))
    } finally {
      setSaving(false)
    }
  }

  const checkHarness = async (harness: HarnessSummary) => {
    if (checkingId) return
    setCheckingId(harness.id)
    setChecks((current) => {
      const next = { ...current }
      delete next[harness.id]
      return next
    })
    try {
      const response = await apiFetch(
        apiUrl(`/api/harnesses/${encodeURIComponent(harness.id)}/check`),
        { method: "POST" }
      )
      if (!response.ok) throw new Error(await responseError(response))
      const payload = (await response.json()) as { check?: HarnessCheck }
      const check = payload.check
      if (!check) throw new Error("The ACP connection check did not return a result.")
      setChecks((current) => ({
        ...current,
        [harness.id]: {
          ok: check.ok,
          message: check.ok
            ? `ACP initialize succeeded (protocol ${check.protocolVersion}, ${check.durationMs} ms).`
            : check.message,
        },
      }))
    } catch (checkError) {
      setChecks((current) => ({
        ...current,
        [harness.id]: { ok: false, message: errorMessage(checkError) },
      }))
    } finally {
      setCheckingId(null)
    }
  }
  const setHarnessEnabled = async (harness: HarnessSummary, enabled: boolean) => {
    if (saving || harness.enabled === enabled) return
    setSaving(true)
    setOperationError(null)
    setNotice(null)
    try {
      const response = await apiFetch(apiUrl(`/api/harnesses/${encodeURIComponent(harness.id)}`), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      })
      if (!response.ok) throw new Error(await responseError(response))
      await queryClient.invalidateQueries({ queryKey: ["harnesses"] })
      setNotice(`${harness.label} ${enabled ? "enabled" : "disabled"}.`)
    } catch (toggleError) {
      setOperationError(errorMessage(toggleError))
    } finally {
      setSaving(false)
    }
  }

  const deleteHarness = async (harness: HarnessSummary) => {
    setSaving(true)
    setOperationError(null)
    setNotice(null)
    try {
      const response = await apiFetch(apiUrl(`/api/harnesses/${encodeURIComponent(harness.id)}`), {
        method: "DELETE",
      })
      if (!response.ok) throw new Error(await responseError(response))
      await queryClient.invalidateQueries({ queryKey: ["harnesses"] })
      setPendingDeleteId(null)
      if (editingId === harness.id) {
        setEditingId(null)
        setForm(null)
      }
      setNotice(`${harness.label} removed.`)
    } catch (deleteError) {
      setOperationError(errorMessage(deleteError))
    } finally {
      setSaving(false)
    }
  }

  if (!IS_LOCAL_MODE) {
    return (
      <main className="screen">
        <section className="panel">
          <h1>ACP harnesses</h1>
          <p>Harness settings are available in the local or global app runtime.</p>
        </section>
      </main>
    )
  }

  return (
    <main className="screen harness-settings">
      <section className="panel reveal">
        <header className="harness-settings-heading">
          <div>
            <h1>ACP harnesses</h1>
            <p className="subtitle">
              Configure ACP agents for this app. Commands run directly without a shell; each
              argument is passed as its own value.
            </p>
            <p className="harness-project-note" role="note">
              Disabled harnesses stay saved; connection checks still work.
            </p>
          </div>
          <button className="cta" onClick={beginCreate} type="button">
            Add harness
          </button>
        </header>

        {operationError ? (
          <p className="harness-message harness-message-error" role="alert">
            {operationError}
          </p>
        ) : null}
        {notice ? (
          <p className="harness-message harness-message-success" role="status">
            {notice}
          </p>
        ) : null}
        {IS_GLOBAL_APP && !canCheck ? (
          <p className="harness-project-note" role="status">
            {projectQuery.isError
              ? "Project status is unavailable. Retry from the project picker before checking a harness."
              : "Choose a project before testing a harness connection."}
          </p>
        ) : null}

        {harnessesQuery.isLoading ? (
          <p className="harness-empty" aria-live="polite">
            Loading harness settings…
          </p>
        ) : harnessesQuery.isError ? (
          <div className="harness-empty" role="alert">
            <p>{errorMessage(harnessesQuery.error)}</p>
            <button className="ghost" onClick={() => void harnessesQuery.refetch()} type="button">
              Retry
            </button>
          </div>
        ) : harnesses.length === 0 ? (
          <p className="harness-empty">
            No ACP harnesses configured. Add a command and its arguments to get started.
          </p>
        ) : (
          <div className="table-wrap harness-table-wrap">
            <table className="harness-table">
              <thead>
                <tr>
                  <th scope="col">Harness</th>
                  <th scope="col">Command and argv</th>
                  <th scope="col">Environment</th>
                  <th scope="col">State</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {harnesses.map((harness) => (
                  <tr key={harness.id}>
                    <td>
                      <strong>{harness.label}</strong>
                      <span className="harness-cell-note">
                        Working directory: {harness.cwd ?? "active project"}
                      </span>
                    </td>
                    <td>
                      <span className="harness-command-value">{harness.command}</span>
                      <span className="harness-cell-note">
                        argv: {JSON.stringify(harness.args)}
                      </span>
                    </td>
                    <td>
                      {harness.env.length === 0 ? (
                        <span className="harness-cell-note">None</span>
                      ) : (
                        harness.env.map((variable) => (
                          <span className="harness-secret-summary" key={variable.name}>
                            <code>{variable.name}</code>
                            <span>
                              {variable.configured
                                ? variable.storage === "system"
                                  ? "OS keyring"
                                  : "session only"
                                : "re-enter required"}
                            </span>
                          </span>
                        ))
                      )}
                    </td>
                    <td>
                      <label className="harness-list-toggle">
                        <input
                          aria-label={harness.label}
                          aria-checked={harness.enabled}
                          checked={harness.enabled}
                          disabled={saving}
                          onChange={(event) =>
                            void setHarnessEnabled(harness, event.target.checked)
                          }
                          role="switch"
                          type="checkbox"
                        />
                        <span
                          aria-hidden="true"
                          className={`harness-state ${harness.enabled ? "is-enabled" : "is-disabled"}`}
                        >
                          {harness.enabled ? "Enabled" : "Disabled"}
                        </span>
                      </label>
                    </td>
                    <td>
                      <div className="harness-actions">
                        <button
                          className="ghost"
                          disabled={!canCheck || checkingId !== null || saving}
                          onClick={() => void checkHarness(harness)}
                          title={!canCheck ? "Choose a project before testing" : undefined}
                          type="button"
                        >
                          {checkingId === harness.id ? "Checking…" : "Test connection"}
                        </button>
                        <button
                          className="ghost"
                          disabled={saving}
                          onClick={() => beginEdit(harness)}
                          type="button"
                        >
                          Edit
                        </button>
                        {pendingDeleteId === harness.id ? (
                          <span className="harness-delete-confirm">
                            <span>Remove?</span>
                            <button
                              className="ghost"
                              disabled={saving}
                              onClick={() => void deleteHarness(harness)}
                              type="button"
                            >
                              Confirm
                            </button>
                            <button
                              className="ghost"
                              onClick={() => setPendingDeleteId(null)}
                              type="button"
                            >
                              Cancel
                            </button>
                          </span>
                        ) : (
                          <button
                            className="ghost"
                            disabled={saving}
                            onClick={() => setPendingDeleteId(harness.id)}
                            type="button"
                          >
                            Remove
                          </button>
                        )}
                      </div>
                      {checks[harness.id] ? (
                        <p
                          aria-live="polite"
                          className={`harness-check-result ${checks[harness.id].ok ? "is-success" : "is-error"}`}
                          role="status"
                        >
                          {checks[harness.id].message}
                        </p>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {form ? (
          <form className="harness-editor" onSubmit={(event) => void saveHarness(event)}>
            <div className="harness-editor-heading">
              <h2>{editingId ? "Edit harness" : "Add harness"}</h2>
              <button
                className="ghost"
                disabled={saving}
                onClick={() => {
                  setForm(null)
                  setEditingId(null)
                  setOperationError(null)
                }}
                type="button"
              >
                Cancel
              </button>
            </div>

            <div className="harness-form-grid">
              <label className="harness-field">
                <span>Display name</span>
                <input
                  autoComplete="off"
                  disabled={saving}
                  onChange={(event) => updateForm({ label: event.target.value })}
                  required
                  value={form.label}
                />
              </label>
              <label className="harness-field">
                <span>Command</span>
                <input
                  autoComplete="off"
                  disabled={saving}
                  onChange={(event) => updateForm({ command: event.target.value })}
                  placeholder="agent executable"
                  required
                  spellCheck={false}
                  value={form.command}
                />
              </label>
              <label className="harness-field harness-field-wide">
                <span>Arguments — one per line</span>
                <textarea
                  autoComplete="off"
                  disabled={saving}
                  onChange={(event) => updateForm({ argsText: event.target.value })}
                  placeholder={"--stdio\n--model\nexample-model"}
                  rows={4}
                  spellCheck={false}
                  value={form.argsText}
                />
                <span className="harness-help">
                  Command and arguments are saved and visible in Settings; do not put credentials
                  here. Put credentials in Environment variables. Harnesses requiring a literal
                  secret argument are unsupported.
                </span>
              </label>
              <label className="harness-field">
                <span>Working directory (optional)</span>
                <input
                  autoComplete="off"
                  disabled={saving}
                  onChange={(event) => updateForm({ cwd: event.target.value })}
                  placeholder="relative/path"
                  spellCheck={false}
                  value={form.cwd}
                />
                <span className="harness-help">Must resolve inside the active project.</span>
              </label>
              <div className="harness-enabled-control">
                <label className="harness-enabled-field">
                  <input
                    checked={form.enabled}
                    disabled={saving}
                    onChange={(event) => updateForm({ enabled: event.target.checked })}
                    type="checkbox"
                  />
                  <span>Enabled</span>
                </label>
                <span className="harness-help">
                  When enabled, this harness is marked for ACP use. Disabled entries stay saved and
                  can still be tested. Chat and workflow launching are not wired up yet.
                </span>
              </div>
            </div>

            <section aria-labelledby="harness-env-title" className="harness-environment-section">
              <div className="harness-environment-heading">
                <div>
                  <h3 id="harness-env-title">Environment variables</h3>
                  <p>Values are sent only to the harness process and never shown after saving.</p>
                </div>
                <button
                  className="ghost"
                  disabled={saving}
                  onClick={() => updateForm({ envRows: [...form.envRows, emptyEnvironmentRow()] })}
                  type="button"
                >
                  Add variable
                </button>
              </div>
              {form.envRows.length === 0 ? (
                <p className="harness-empty">No environment variables configured.</p>
              ) : (
                <div className="harness-environment-list">
                  {form.envRows.map((row, index) => (
                    <div className="harness-environment-row" key={row.id}>
                      <label className="harness-field">
                        <span>Variable name</span>
                        <input
                          autoComplete="off"
                          disabled={saving || row.existing}
                          onChange={(event) =>
                            updateEnvironmentRow(index, { name: event.target.value })
                          }
                          placeholder="API_TOKEN"
                          spellCheck={false}
                          value={row.name}
                        />
                      </label>
                      <label className="harness-field">
                        <span>{row.existing ? "Replace secret value" : "Secret value"}</span>
                        <input
                          autoComplete="new-password"
                          disabled={saving || row.remove}
                          onChange={(event) =>
                            updateEnvironmentRow(index, { value: event.target.value })
                          }
                          placeholder={
                            row.existing ? "Leave blank to keep saved value" : "Enter value"
                          }
                          type="password"
                          value={row.value}
                        />
                      </label>
                      <div className="harness-environment-meta">
                        {row.existing ? (
                          <>
                            <span className="harness-help">
                              {row.configured
                                ? row.storage === "session"
                                  ? "Available in process memory; lost when the app restarts."
                                  : "Saved in the operating system keyring."
                                : row.storage === "session"
                                  ? "Session-only value is unavailable; enter it again."
                                  : "Keyring value is unavailable; enter it again."}
                            </span>
                            <label className="harness-remove-secret">
                              <input
                                checked={row.remove}
                                disabled={saving}
                                onChange={(event) =>
                                  updateEnvironmentRow(index, { remove: event.target.checked })
                                }
                                type="checkbox"
                              />
                              Remove saved value
                            </label>
                          </>
                        ) : (
                          <button
                            className="ghost"
                            disabled={saving}
                            onClick={() =>
                              updateForm({
                                envRows: form.envRows.filter((_, rowIndex) => rowIndex !== index),
                              })
                            }
                            type="button"
                          >
                            Remove row
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <div className="harness-form-actions">
              <button className="cta" disabled={saving} type="submit">
                {saving ? "Saving…" : editingId ? "Save changes" : "Create harness"}
              </button>
              <span className="harness-help">
                Secrets use the OS keyring; on Linux this means Secret Service. If unavailable,
                values stay in process memory until restart.
              </span>
            </div>
          </form>
        ) : null}
      </section>
      <section className="panel reveal">
        <header>
          <h2>Project Git automation</h2>
          {activeProject ? (
            <p className="subtitle">
              Applies only to this project: {activeProject.name} ({activeProject.path})
            </p>
          ) : null}
        </header>
        {activeProject ? (
          <>
            <label>
              <input
                checked={gitEnabled}
                disabled={gitSaving}
                onChange={(event) => {
                  const next = event.target.checked
                  if (next) setConfirmEnable(true)
                  else void saveGitAutomation(false)
                }}
                type="checkbox"
              />
              Enable Git/worktree automation after successful runs
            </label>
            <p className="harness-help">
              Off by default for every project. When off, BMAD does not check out branches, fetch,
              pull, merge, push, or remove worktrees.
            </p>
            <p className="harness-help">
              BMAD artifact generation and workflow/story status updates are not controlled by this
              setting.
            </p>
            {confirmEnable ? (
              <div className="harness-delete-confirm">
                <span>
                  Enabling Git automation allows merging session branches into the main branch and
                  pushing. Continue?
                </span>
                <button
                  className="cta"
                  disabled={gitSaving}
                  onClick={() => void saveGitAutomation(true)}
                  type="button"
                >
                  {gitSaving ? "Saving…" : "Confirm enable"}
                </button>
                <button
                  className="ghost"
                  disabled={gitSaving}
                  onClick={() => setConfirmEnable(false)}
                  type="button"
                >
                  Cancel
                </button>
              </div>
            ) : null}
            {gitNotice ? <p role="status">{gitNotice}</p> : null}
            {gitError ? <p role="alert">{gitError}</p> : null}
          </>
        ) : (
          <>
            <p className="harness-help">Open a project to configure Git automation.</p>
            <Link className="ghost" to="/">
              Choose a project
            </Link>
          </>
        )}
      </section>
    </main>
  )
}

export const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  component: SettingsPage,
})
