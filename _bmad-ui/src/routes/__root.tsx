import { useQuery, useQueryClient } from "@tanstack/react-query"
import { createRootRoute, Link, Outlet, useLocation, useNavigate } from "@tanstack/react-router"
import { useCallback, useRef, useState } from "react"
import { type AcpSessionState, readAcpError, requestAcpComposerFocus } from "../lib/acp"
import { apiFetch, ensureBrowserSession } from "../lib/api"
import { apiUrl, IS_GLOBAL_APP, IS_LOCAL_MODE, PROD_DISABLED_TITLE } from "../lib/mode"
import type { AnalyticsResponse, SessionAnalytics } from "../types"

const TRAILING_SLASH_REGEX = /\/+$/
const STORY_TICKET_REGEX = /^(\d+)-(\d+)-/

function toSidebarStoryLabel(storyId: string | null | undefined): string | null {
  if (!storyId) return null
  const match = storyId.match(STORY_TICKET_REGEX)
  if (!match) return null
  return `${match[1]}.${match[2]}`
}
const HTTP_CONFLICT = 409
const DEFAULT_SKILL = "bmad-quick-dev"
const DEFAULT_MODEL = "claude-sonnet-4.6"

const AVAILABLE_MODELS = [
  { id: "claude-sonnet-4.6", label: "Claude Sonnet 4.6" },
  { id: "claude-opus-4.5", label: "Claude Opus 4.5" },
] as const

const AVAILABLE_SKILLS = [
  "bmad-quick-dev",
  "bmad-dev-story",
  "bmad-create-story",
  "bmad-code-review",
  "bmad-correct-course",
  "bmad-create-architecture",
  "bmad-create-epics-and-stories",
  "bmad-create-prd",
  "bmad-create-ux-design",
  "bmad-edit-prd",
  "bmad-validate-prd",
  "bmad-check-implementation-readiness",
  "bmad-generate-project-context",
  "bmad-sprint-planning",
  "bmad-sprint-status",
  "bmad-retrospective",
  "bmad-brainstorming",
  "bmad-domain-research",
  "bmad-market-research",
  "bmad-technical-research",
  "bmad-document-project",
  "bmad-product-brief",
  "bmad-prfaq",
  "bmad-qa-generate-e2e-tests",
  "bmad-checkpoint-preview",
  "bmad-advanced-elicitation",
  "bmad-distillator",
  "bmad-editorial-review-prose",
  "bmad-editorial-review-structure",
  "bmad-review-adversarial-general",
  "bmad-review-edge-case-hunter",
  "bmad-shard-doc",
  "bmad-index-docs",
  "bmad-help",
  "bmad-party-mode",
  "bmad-agent-analyst",
  "bmad-agent-architect",
  "bmad-agent-dev",
  "bmad-agent-pm",
  "bmad-agent-tech-writer",
  "bmad-agent-ux-designer",
] as const

const SESSIONS_SIDEBAR_LIMIT = 10
const SESSIONS_REFETCH_INTERVAL_MS = 3_000
const RUNNING_STATUS = "running"
const WORKFLOW_SESSION_PREFIX = "workflow-"

const ANALYTICS_SUBMENU = [
  { label: "Overview", to: "/analytics" },
  { label: "Epics", to: "/analytics/epics" },
  { label: "Stories", to: "/analytics/stories" },
  { label: "Sessions", to: "/analytics/sessions" },
  { label: "Models", to: "/analytics/models" },
  { label: "Quality", to: "/analytics/quality" },
] as const
type ProjectRecord = {
  id: string
  path: string
  name: string
  lastOpenedAt: string
}

type ProjectState = {
  activeProject: ProjectRecord | null
  recentProjects: ProjectRecord[]
}

function ProjectSelectionPane(props: {
  projects: ProjectState | undefined
  loading: boolean
  error: string | null
  onRetry: () => void
  onActivate: (id: string) => Promise<void>
  onOpen: (path: string) => Promise<void>
  onCancel?: () => void
}) {
  const { projects, loading, error, onRetry, onActivate, onOpen, onCancel } = props
  const [path, setPath] = useState("")
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  const submitPath = async (event: React.FormEvent) => {
    event.preventDefault()
    const selectedPath = path.trim()
    if (!selectedPath || busy) return
    setBusy(true)
    setActionError(null)
    try {
      await onOpen(selectedPath)
      setPath("")
    } catch (openError) {
      setActionError(openError instanceof Error ? openError.message : String(openError))
    } finally {
      setBusy(false)
    }
  }

  const activateRecent = (id: string) => {
    setBusy(true)
    setActionError(null)
    void onActivate(id)
      .catch((activateError: unknown) =>
        setActionError(
          activateError instanceof Error ? activateError.message : String(activateError)
        )
      )
      .finally(() => setBusy(false))
  }

  return (
    <section aria-labelledby="project-selection-title" className="project-selection">
      <div className="project-selection-copy">
        <h1 id="project-selection-title">Choose a project</h1>
        <p>
          Open a project folder to view its BMAD workspace. BMAD will not be installed or
          initialized.
        </p>
      </div>
      {projects?.activeProject && onCancel ? (
        <p className="project-current">
          Current project: <strong>{projects.activeProject.name}</strong>
          <button className="project-secondary-button" onClick={onCancel} type="button">
            Back to this project
          </button>
        </p>
      ) : null}
      {loading ? (
        <p aria-live="polite" className="project-feedback">
          Loading projects…
        </p>
      ) : null}
      {error ? (
        <div aria-live="assertive" className="project-feedback project-feedback-error" role="alert">
          <p>{error}</p>
          <button className="project-secondary-button" onClick={onRetry} type="button">
            Try again
          </button>
        </div>
      ) : null}
      {!loading && !error && projects?.recentProjects.length ? (
        <section aria-labelledby="recent-projects-title" className="project-recent">
          Recently opened
          <ul>
            {projects.recentProjects.map((project) => (
              <li key={project.id}>
                <button
                  className="project-recent-button"
                  disabled={busy}
                  onClick={() => activateRecent(project.id)}
                  type="button"
                >
                  <span className="project-recent-name">{project.name}</span>
                  <span className="project-recent-path">{project.path}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {!loading && !error && !projects?.recentProjects.length ? (
        <p className="project-empty">
          No projects have been opened yet. You can start with an empty folder.
        </p>
      ) : null}
      <form className="project-path-form" onSubmit={(event) => void submitPath(event)}>
        <label htmlFor="project-path">Project folder path</label>
        <div className="project-path-controls">
          <input
            autoComplete="off"
            disabled={busy || loading}
            id="project-path"
            onChange={(event) => setPath(event.target.value)}
            placeholder="C:/path/to/project or /path/to/project"
            required
            spellCheck={false}
            value={path}
          />
          <button
            className="project-primary-button"
            disabled={busy || loading || !path.trim()}
            type="submit"
          >
            {busy ? "Opening…" : "Open project"}
          </button>
        </div>
        <p>
          The folder is used only as the workspace context; session data stays outside the project.
        </p>
      </form>
      {IS_GLOBAL_APP ? (
        <p className="project-settings-link">
          <Link className="project-secondary-button" to="/settings">
            Configure ACP harnesses
          </Link>
        </p>
      ) : null}
      {actionError ? (
        <p aria-live="assertive" className="project-feedback project-feedback-error" role="alert">
          {actionError}
        </p>
      ) : null}
    </section>
  )
}

async function readApiError(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: string }
    if (payload.error) return payload.error
  } catch {
    // Keep a useful status message for non-JSON responses.
  }
  return `Request failed (${response.status}).`
}

function NewChatFlyout(props: {
  open: boolean
  onClose: () => void
  activeProject: ProjectRecord | null
}) {
  const { open, onClose, activeProject } = props
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [skill, setSkill] = useState(DEFAULT_SKILL)
  const [model, setModel] = useState(DEFAULT_MODEL)
  const [prompt, setPrompt] = useState("")
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [harnessId, setHarnessId] = useState("")
  const [startingAcp, setStartingAcp] = useState(false)
  const startingAcpRef = useRef(false)
  const [startError, setStartError] = useState<string | null>(null)

  const handleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault()
      const trimmedSkill = skill.trim()
      if (!trimmedSkill) return

      setSending(true)
      setError(null)

      try {
        const body: { skill: string; model: string; prompt?: string } = {
          skill: trimmedSkill,
          model,
        }
        const trimmedPrompt = prompt.trim()
        if (trimmedPrompt) {
          body.prompt = trimmedPrompt
        }

        const response = await apiFetch("/api/workflow/run-skill", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })

        if (response.status === HTTP_CONFLICT) {
          throw new Error("Another workflow is already running.")
        }

        if (!response.ok) {
          let errorMessage = `Request failed: ${response.status}`
          try {
            const data = (await response.json()) as { error?: string }
            if (data.error) errorMessage = data.error
          } catch (_parseError) {
            // non-JSON response — use status code message
          }
          throw new Error(errorMessage)
        }

        const result = (await response.json()) as { sessionId: string }
        if (!result.sessionId) {
          throw new Error("Server did not return a session ID")
        }

        setSkill(DEFAULT_SKILL)
        setModel(DEFAULT_MODEL)
        setPrompt("")
        onClose()

        void navigate({
          to: "/session/$sessionId",
          params: { sessionId: result.sessionId },
        })
      } catch (submitError) {
        setError(submitError instanceof Error ? submitError.message : String(submitError))
      } finally {
        setSending(false)
      }
    },
    [skill, model, prompt, navigate, onClose]
  )

  const harnessesQuery = useQuery<HarnessOption[]>({
    queryKey: ["harnesses"],
    enabled: open && IS_LOCAL_MODE,
    queryFn: async () => {
      if (IS_GLOBAL_APP) await ensureBrowserSession()
      const response = await apiFetch(apiUrl("/api/harnesses"))
      if (!response.ok) throw new Error(await readApiError(response))
      const payload = (await response.json()) as { harnesses?: HarnessOption[] }
      if (!Array.isArray(payload.harnesses)) {
        throw new Error("Harness settings response is invalid")
      }
      return payload.harnesses
    },
  })

  const enabledHarnesses = (harnessesQuery.data ?? []).filter((harness) => harness.enabled)
  const selectedHarnessId =
    harnessId && enabledHarnesses.some((harness) => harness.id === harnessId)
      ? harnessId
      : (enabledHarnesses[0]?.id ?? "")

  const startAcpSession = useCallback(async () => {
    // The ref guard is synchronous: rapid re-clicks within the same task must
    // not see a stale `startingAcp` state and issue a duplicate POST.
    if (!selectedHarnessId || startingAcpRef.current) return
    startingAcpRef.current = true
    setStartingAcp(true)
    setStartError(null)
    try {
      const response = await apiFetch("/api/acp/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ harnessId: selectedHarnessId }),
      })
      if (!response.ok) {
        throw new Error(await readAcpError(response))
      }
      const result = (await response.json()) as { sessionId?: string }
      if (!result.sessionId) {
        throw new Error("Server did not return a session ID")
      }
      requestAcpComposerFocus()
      void queryClient.invalidateQueries({ queryKey: ["acp-sessions"] })
      onClose()
      void navigate({
        to: "/session/$sessionId",
        params: { sessionId: result.sessionId },
      })
    } catch (acpError) {
      setStartError(acpError instanceof Error ? acpError.message : String(acpError))
    } finally {
      startingAcpRef.current = false
      setStartingAcp(false)
    }
  }, [selectedHarnessId, queryClient, onClose, navigate])

  if (!open) return null

  return (
    <div aria-label="New Chat" className="new-chat-flyout" id="new-chat-flyout" role="dialog">
      <div className="new-chat-header">
        <span className="new-chat-title">New Chat</span>
        <button
          aria-label="Close new chat panel"
          className="new-chat-close"
          onClick={onClose}
          title="Close"
          type="button"
        >
          ✕
        </button>
      </div>
      {IS_LOCAL_MODE ? (
        <section aria-labelledby="new-chat-acp-title" className="new-chat-acp">
          <h2 className="new-chat-label new-chat-section-title" id="new-chat-acp-title">
            ACP session
          </h2>
          {harnessesQuery.isLoading ? (
            <p aria-live="polite" className="new-chat-acp-status">
              Loading harnesses…
            </p>
          ) : null}
          {harnessesQuery.isError ? (
            <div className="new-chat-acp-error" role="alert">
              <p>{harnessesQuery.error.message}</p>
              <button
                className="project-secondary-button"
                onClick={() => void harnessesQuery.refetch()}
                type="button"
              >
                Retry
              </button>
            </div>
          ) : null}
          {!harnessesQuery.isLoading && !harnessesQuery.isError ? (
            enabledHarnesses.length > 0 ? (
              <>
                <label className="new-chat-label" htmlFor="new-chat-acp-harness">
                  Harness
                </label>
                <select
                  className="new-chat-input"
                  disabled={startingAcp}
                  id="new-chat-acp-harness"
                  onChange={(event) => setHarnessId(event.target.value)}
                  value={selectedHarnessId}
                >
                  {enabledHarnesses.map((harness) => (
                    <option key={harness.id} value={harness.id}>
                      {harness.label}
                    </option>
                  ))}
                </select>
                <p className="new-chat-acp-project" title={activeProject?.path}>
                  {IS_GLOBAL_APP
                    ? `Project: ${activeProject?.name ?? "No project selected"}`
                    : "Current workspace"}
                </p>
                <button
                  className="cta new-chat-submit"
                  disabled={startingAcp || (IS_GLOBAL_APP && !activeProject) || !selectedHarnessId}
                  onClick={() => void startAcpSession()}
                  type="button"
                >
                  {startingAcp ? "Starting…" : "Start session"}
                </button>
              </>
            ) : (
              <p className="new-chat-acp-status">
                No enabled harnesses.{" "}
                {IS_GLOBAL_APP ? <Link to="/settings">Configure ACP harnesses</Link> : null}
              </p>
            )
          ) : null}
          {startError ? (
            <p className="new-chat-acp-error" role="alert">
              {startError}
            </p>
          ) : null}
        </section>
      ) : null}
      <form className="new-chat-form" onSubmit={(e) => void handleSubmit(e)}>
        <p className="new-chat-label new-chat-section-title">BMAD workflow</p>
        <label className="new-chat-label" htmlFor="new-chat-skill">
          Skill
        </label>
        <select
          className="new-chat-input"
          disabled={sending}
          id="new-chat-skill"
          onChange={(e) => setSkill(e.target.value)}
          value={skill}
        >
          {AVAILABLE_SKILLS.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <label className="new-chat-label" htmlFor="new-chat-model">
          Model
        </label>
        <select
          className="new-chat-input"
          disabled={sending}
          id="new-chat-model"
          onChange={(e) => setModel(e.target.value)}
          value={model}
        >
          {AVAILABLE_MODELS.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
        <label className="new-chat-label" htmlFor="new-chat-prompt">
          Prompt <span className="new-chat-optional">(optional)</span>
        </label>
        <textarea
          className="new-chat-textarea"
          disabled={sending}
          id="new-chat-prompt"
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Custom prompt text..."
          rows={5}
          value={prompt}
        />
        {error ? <p className="new-chat-error">{error}</p> : null}
        <button className="cta new-chat-submit" disabled={sending} type="submit">
          {sending ? "Starting..." : "Run"}
        </button>
      </form>
    </div>
  )
}

type HarnessOption = {
  id: string
  label: string
  enabled: boolean
}

const ACP_SESSIONS_REFETCH_INTERVAL_MS = 3_000

function useAcpSessionsQuery() {
  return useQuery<AcpSessionState[]>({
    queryKey: ["acp-sessions"],
    enabled: IS_LOCAL_MODE,
    refetchInterval: ACP_SESSIONS_REFETCH_INTERVAL_MS,
    queryFn: async () => {
      const response = await apiFetch(apiUrl("/api/acp/sessions"))
      if (!response.ok) return []
      const payload = (await response.json()) as { sessions?: unknown }
      if (!Array.isArray(payload.sessions)) return []
      return [...(payload.sessions as AcpSessionState[])].sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      )
    },
  })
}

export function useProjectsQuery() {
  return useQuery<ProjectState>({
    queryKey: ["projects"],
    enabled: IS_GLOBAL_APP,
    queryFn: async () => {
      await ensureBrowserSession()
      const response = await fetch("/api/projects", { credentials: "same-origin" })
      if (!response.ok) throw new Error(await readApiError(response))
      return (await response.json()) as ProjectState
    },
  })
}

function RootLayout() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [showProjectSelection, setShowProjectSelection] = useState(false)
  const projectsQuery = useProjectsQuery()
  const submitProjectAction = useCallback(
    async (endpoint: string, payload: { path: string } | { id: string }) => {
      const response = await apiFetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
      if (!response.ok) throw new Error(await readApiError(response))
      const state = (await response.json()) as ProjectState
      queryClient.setQueryData(["projects"], state)
      setShowProjectSelection(false)
      await queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[0] !== "projects",
      })
    },
    [queryClient]
  )

  const location = useLocation()
  const currentPath = location.pathname.replace(TRAILING_SLASH_REGEX, "") || "/"
  const isHomeActive = currentPath === "/"
  const isSetupActive =
    currentPath.startsWith("/setup") ||
    currentPath.startsWith("/workflow/analysis") ||
    currentPath.startsWith("/workflow/planning") ||
    currentPath.startsWith("/workflow/solutioning") ||
    currentPath.startsWith("/workflow/implementation") ||
    currentPath.startsWith("/epic.") ||
    currentPath.startsWith("/story.")
  const isBoardActive = currentPath.startsWith("/board")
  const isDocsActive = currentPath.startsWith("/docs")
  const isAgentsActive =
    currentPath.startsWith("/agents") ||
    currentPath.startsWith("/sessions") ||
    currentPath.startsWith("/session/") ||
    currentPath.startsWith("/analytics")
  const [chatOpen, setChatOpen] = useState(false)

  const { data: sessionsData, isLoading: isSessionsLoading } = useQuery<SessionAnalytics[]>({
    queryKey: ["sidebar-sessions"],
    enabled: !IS_GLOBAL_APP || Boolean(projectsQuery.data?.activeProject),
    queryFn: async () => {
      const response = await fetch(apiUrl("/api/analytics"))
      if (!response.ok) return []
      const payload = (await response.json()) as AnalyticsResponse
      if (!Array.isArray(payload.sessions)) return []
      return [...payload.sessions].sort(
        (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
      )
    },
    refetchInterval: SESSIONS_REFETCH_INTERVAL_MS,
  })

  const recentSessions = (sessionsData ?? [])
    .filter((s) => s.status === RUNNING_STATUS && s.sessionId.startsWith(WORKFLOW_SESSION_PREFIX))
    .slice(0, SESSIONS_SIDEBAR_LIMIT)

  const acpSessions = useAcpSessionsQuery().data ?? []

  const activeProject = projectsQuery.data?.activeProject ?? null
  const showPicker =
    IS_GLOBAL_APP &&
    (showProjectSelection || projectsQuery.isLoading || projectsQuery.isError || !activeProject)
  const showSettingsWithoutProject = IS_GLOBAL_APP && currentPath === "/settings"

  if (showPicker && !showSettingsWithoutProject) {
    return (
      <div className="project-selection-shell">
        <ProjectSelectionPane
          error={projectsQuery.isError ? projectsQuery.error.message : null}
          loading={projectsQuery.isLoading}
          onActivate={(id) => submitProjectAction("/api/projects/activate", { id })}
          onOpen={(path) => submitProjectAction("/api/projects/open", { path })}
          onRetry={() => void projectsQuery.refetch()}
          onCancel={() => setShowProjectSelection(false)}
          projects={projectsQuery.data}
        />
      </div>
    )
  }

  return (
    <div className={`app-layout${currentPath === "/settings" ? " app-layout-settings" : ""}`}>
      <aside className="app-sidebar">
        <div className="sidebar-brand">
          <Link to="/" className="sidebar-title-link">
            <h1 className="sidebar-title">BMAD UI</h1>
          </Link>
        </div>
        {IS_GLOBAL_APP && activeProject ? (
          <div className="sidebar-project">
            <span className="sidebar-project-label">Project</span>
            <span className="sidebar-project-name" title={activeProject.path}>
              {activeProject.name}
            </span>
            <button
              className="sidebar-project-change"
              onClick={() => {
                setShowProjectSelection(true)
                void navigate({ to: "/" })
              }}
              type="button"
            >
              Choose another project
            </button>
          </div>
        ) : null}
        <nav aria-label="Main navigation" className="sidebar-nav">
          {/* Home */}
          <Link className={`sidebar-link ${isHomeActive ? "is-section-active" : ""}`} to="/">
            Home
          </Link>

          {/* Setup */}
          <Link
            className={`sidebar-link sidebar-link-section ${
              isSetupActive ? "is-section-active" : ""
            }`}
            to="/setup"
          >
            Setup
          </Link>

          {/* Board */}
          <Link
            className={`sidebar-link sidebar-link-section ${
              isBoardActive ? "is-section-active" : ""
            }`}
            to="/board"
          >
            Board
          </Link>

          {/* Documentation */}
          <Link
            className={`sidebar-link sidebar-link-section ${
              isDocsActive ? "is-section-active" : ""
            }`}
            to="/docs"
          >
            Documentation
          </Link>

          {/* Agents */}
          <Link
            className={`sidebar-link sidebar-link-section ${
              isAgentsActive ? "is-section-active" : ""
            }`}
            to="/agents"
          >
            Agents
          </Link>
          <div className="sidebar-submenu">
            <Link
              activeOptions={{ exact: true }}
              activeProps={{ "aria-current": "page" as const }}
              className="sidebar-sublink"
              to="/sessions"
            >
              Sessions
            </Link>
            {isSessionsLoading ? (
              <span className="sidebar-sessions-empty">Loading sessions…</span>
            ) : recentSessions.length > 0 ? (
              recentSessions.map((session) => {
                const linkPath = `/session/${session.sessionId}`
                const isRunning = session.status === RUNNING_STATUS
                return (
                  <Link
                    aria-current={currentPath === linkPath ? "page" : undefined}
                    className={`sidebar-sublink${isRunning ? " session-link-running" : ""}`}
                    key={session.sessionId}
                    params={{ sessionId: session.sessionId }}
                    to="/session/$sessionId"
                  >
                    <span className="sidebar-session-status" data-status={session.status} />
                    {toSidebarStoryLabel(session.storyId) != null && (
                      <span className="sidebar-session-story">
                        {toSidebarStoryLabel(session.storyId)}
                      </span>
                    )}
                    {session.skill}
                  </Link>
                )
              })
            ) : null}
            {IS_LOCAL_MODE && acpSessions.length > 0
              ? acpSessions.slice(0, SESSIONS_SIDEBAR_LIMIT).map((acpSession) => {
                  const linkPath = `/session/${acpSession.id}`
                  return (
                    <Link
                      aria-current={currentPath === linkPath ? "page" : undefined}
                      className="sidebar-sublink"
                      key={acpSession.id}
                      params={{ sessionId: acpSession.id }}
                      title={acpSession.projectRoot}
                      to="/session/$sessionId"
                    >
                      <span className="sidebar-session-status" data-status={acpSession.status} />
                      {acpSession.harnessLabel}
                    </Link>
                  )
                })
              : null}
            <Link
              activeOptions={{ exact: true }}
              activeProps={{ "aria-current": "page" as const }}
              className="sidebar-sublink"
              to="/analytics"
            >
              Analytics
            </Link>
            {ANALYTICS_SUBMENU.filter((link) => link.to !== "/analytics").map((link) => (
              <Link
                activeProps={{ "aria-current": "page" as const }}
                className="sidebar-sublink"
                key={link.to}
                to={link.to}
              >
                {link.label}
              </Link>
            ))}
          </div>

          {IS_GLOBAL_APP ? (
            <Link
              aria-current={currentPath === "/settings" ? "page" : undefined}
              className="sidebar-link"
              to="/settings"
            >
              Settings
            </Link>
          ) : null}
          <div className="sidebar-spacer" />

          {!IS_LOCAL_MODE ? (
            <div className="sidebar-disclaimer">
              <span className="sidebar-disclaimer-icon" aria-hidden="true">
                ℹ
              </span>
              <span>{PROD_DISABLED_TITLE}</span>
            </div>
          ) : null}

          {IS_LOCAL_MODE ? (
            <button
              aria-controls="new-chat-flyout"
              aria-expanded={chatOpen}
              className="sidebar-link new-chat-trigger"
              onClick={() => setChatOpen((prev) => !prev)}
              type="button"
            >
              + New Chat
            </button>
          ) : null}
        </nav>

        {IS_LOCAL_MODE ? (
          <NewChatFlyout
            activeProject={activeProject}
            onClose={() => setChatOpen(false)}
            open={chatOpen}
          />
        ) : null}
      </aside>

      <div className="app-content">
        <Outlet />
      </div>
    </div>
  )
}

export const rootRoute = createRootRoute({
  component: RootLayout,
})
