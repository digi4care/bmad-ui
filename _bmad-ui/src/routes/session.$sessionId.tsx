import { createRoute, Link, useNavigate, useParams } from "@tanstack/react-router"
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react"
import { StatusBadge } from "../app"
import {
  type AcpAvailableCommand,
  type AcpChatItem,
  type AcpConfigOption,
  type AcpConfigSelectOption,
  type AcpSessionEvent,
  type AcpSessionState,
  buildAcpChatItems,
  consumeAcpComposerFocus,
  fetchAcpSession,
  isAcpPromptInFlight,
  readAcpError,
} from "../lib/acp"
import { apiFetch } from "../lib/api"
import { apiUrl, IS_LOCAL_MODE } from "../lib/mode"
import type { SessionDetailResponse } from "../types"
import { rootRoute, useProjectsQuery } from "./__root"

const SECONDS_PER_MINUTE = 60
const SECONDS_PER_HOUR = 3600
const SECONDS_PER_DAY = 86_400
const MILLISECONDS_PER_SECOND = 1000
const USER_MESSAGE_PREFIX = "[user] "
const ORCHESTRATOR_PREFIX = "[orchestrator]"
const TOOL_MARKER = "● "
const TOOL_CONTENT_PREFIX = "  │"
const TOOL_END_PREFIX = "  └"
const AGENT_TEXT_COLLAPSE_THRESHOLD = 20

type ToolItem = {
  label: string
  details: string | null
}

type LogEntry = {
  id: string
  kind: "tool-group" | "text" | "user" | "system"
  summary: string
  details: string | null
  tools?: ToolItem[]
}

function formatDate(value: string | null): string {
  if (!value) {
    return "-"
  }

  return new Date(value).toLocaleString()
}

function formatDuration(startedAt: string | null, endedAt: string | null): string {
  if (!startedAt) {
    return "-"
  }

  const startedMs = Date.parse(startedAt)
  if (Number.isNaN(startedMs)) {
    return "-"
  }

  const endMs = endedAt ? Date.parse(endedAt) : Date.now()
  if (Number.isNaN(endMs)) {
    return "-"
  }

  const totalSeconds = Math.max(0, Math.floor((endMs - startedMs) / MILLISECONDS_PER_SECOND))
  const days = Math.floor(totalSeconds / SECONDS_PER_DAY)
  const hours = Math.floor((totalSeconds % SECONDS_PER_DAY) / SECONDS_PER_HOUR)
  const minutes = Math.floor((totalSeconds % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE)
  const seconds = totalSeconds % SECONDS_PER_MINUTE

  const parts: string[] = []
  if (days > 0) {
    parts.push(`${days}d`)
  }
  if (hours > 0 || days > 0) {
    parts.push(`${hours}h`)
  }
  if (minutes > 0 || hours > 0 || days > 0) {
    parts.push(`${minutes}m`)
  }
  parts.push(`${seconds}s`)

  return parts.join(" ")
}

type RawEntry = {
  kind: "tool" | "text" | "user" | "system"
  summary: string
  details: string | null
}

function classifyToolGroup(tools: ToolItem[]): string {
  let reads = 0
  let writes = 0
  let shells = 0
  let edits = 0
  let gits = 0
  let searches = 0

  for (const t of tools) {
    const lower = t.label.toLowerCase()
    if (lower.startsWith("read ") || lower.startsWith("list directory")) {
      reads += 1
    } else if (lower.startsWith("create ")) {
      writes += 1
    } else if (lower.startsWith("edit ")) {
      edits += 1
    } else if (lower.includes("(shell)")) {
      if (lower.includes("git ") || lower.includes("commit") || lower.includes("push")) {
        gits += 1
      } else {
        shells += 1
      }
    } else if (lower.startsWith("search") || lower.startsWith("find")) {
      searches += 1
    } else {
      reads += 1
    }
  }

  const total = tools.length
  if (gits > 0 && gits >= total / 2) {
    return "Git operations"
  }
  if (writes > 0 && writes >= total / 2) {
    return `Creating ${writes} file${writes > 1 ? "s" : ""}`
  }
  if (edits > 0 && edits >= total / 2) {
    return `Editing ${edits} file${edits > 1 ? "s" : ""}`
  }
  if (writes + edits > 0 && writes + edits >= total / 2) {
    return `Writing ${writes + edits} file${writes + edits > 1 ? "s" : ""}`
  }
  if (shells > 0 && shells >= total / 2) {
    return `Running ${shells} command${shells > 1 ? "s" : ""}`
  }
  if (reads + searches > 0 && reads + searches >= total / 2) {
    return "Reading context"
  }
  return `${total} operation${total > 1 ? "s" : ""}`
}

function groupEntries(raw: RawEntry[]): LogEntry[] {
  const entries: LogEntry[] = []
  let toolBuffer: ToolItem[] = []
  let entryIndex = 0

  const flushTools = () => {
    if (toolBuffer.length === 0) {
      return
    }
    if (toolBuffer.length === 1) {
      const t = toolBuffer[0]
      entries.push({
        id: `tool-${entryIndex}`,
        kind: "tool-group",
        summary: t.label,
        details: t.details,
        tools: undefined,
      })
    } else {
      const label = classifyToolGroup(toolBuffer)
      entries.push({
        id: `toolg-${entryIndex}`,
        kind: "tool-group",
        summary: label,
        details: null,
        tools: toolBuffer,
      })
    }
    entryIndex += 1
    toolBuffer = []
  }

  for (const r of raw) {
    if (r.kind === "tool") {
      toolBuffer.push({ label: r.summary, details: r.details })
    } else {
      flushTools()
      entries.push({
        id: `${r.kind}-${entryIndex}`,
        kind: r.kind,
        summary: r.summary,
        details: r.details,
      })
      entryIndex += 1
    }
  }

  flushTools()
  return entries
}

function parseLogIntoEntries(logContent: string | null): LogEntry[] {
  if (!logContent) {
    return []
  }

  const raw: RawEntry[] = []
  const lines = logContent.split("\n")
  let textBuffer: string[] = []
  let toolSummary: string | null = null
  let toolDetailLines: string[] = []
  let toolResult: string | null = null

  const flushText = () => {
    const text = textBuffer.join("\n").trim()
    if (text.length > 0) {
      const textLines = text.split("\n")
      if (textLines.length > AGENT_TEXT_COLLAPSE_THRESHOLD) {
        raw.push({
          kind: "text",
          summary: textLines[0],
          details: textLines.slice(1).join("\n"),
        })
      } else {
        raw.push({ kind: "text", summary: text, details: null })
      }
    }
    textBuffer = []
  }

  const flushTool = () => {
    if (toolSummary !== null) {
      const displaySummary = toolResult ? `${toolSummary} — ${toolResult}` : toolSummary
      const detailsText = toolDetailLines.join("\n").trim()
      raw.push({
        kind: "tool",
        summary: displaySummary,
        details: detailsText.length > 0 ? detailsText : null,
      })
    }
    toolSummary = null
    toolDetailLines = []
    toolResult = null
  }

  for (const line of lines) {
    if (line.startsWith(USER_MESSAGE_PREFIX)) {
      flushText()
      flushTool()
      const text = line.slice(USER_MESSAGE_PREFIX.length).trim()
      if (text.length > 0) {
        raw.push({ kind: "user", summary: text, details: null })
      }
    } else if (line.startsWith(ORCHESTRATOR_PREFIX)) {
      flushText()
      flushTool()
      const text = line.slice(ORCHESTRATOR_PREFIX.length).trim()
      if (text.length > 0) {
        raw.push({ kind: "system", summary: text, details: null })
      }
    } else if (line.startsWith(TOOL_MARKER)) {
      flushText()
      flushTool()
      toolSummary = line.slice(TOOL_MARKER.length)
    } else if (toolSummary !== null && line.startsWith(TOOL_END_PREFIX)) {
      const content = line.slice(TOOL_END_PREFIX.length).trim()
      toolResult = content
      toolDetailLines.push(content)
    } else if (toolSummary !== null && line.startsWith(TOOL_CONTENT_PREFIX)) {
      const content = line.slice(TOOL_CONTENT_PREFIX.length)
      toolDetailLines.push(content.startsWith(" ") ? content.slice(1) : content)
    } else if (toolSummary !== null && line.trim() === "") {
      flushTool()
    } else {
      flushTool()
      textBuffer.push(line)
    }
  }

  flushText()
  flushTool()
  return groupEntries(raw)
}

function ToolItemView(props: { item: ToolItem }) {
  const { item } = props

  if (!item.details) {
    return (
      <div className="log-tool-item">
        <span className="log-entry-tool-icon">●</span> {item.label}
      </div>
    )
  }

  return (
    <details className="log-tool-item log-tool-item-expandable">
      <summary>
        <span className="log-entry-tool-icon">●</span> {item.label}
      </summary>
      <pre className="log-entry-tool-body">{item.details}</pre>
    </details>
  )
}

function LogEntryView(props: { entry: LogEntry }) {
  const { entry } = props

  if (entry.kind === "system") {
    return (
      <div className="chat-bubble chat-bubble-system">
        <span className="chat-bubble-system-text">{entry.summary}</span>
      </div>
    )
  }

  if (entry.kind === "user") {
    return (
      <div className="chat-bubble chat-bubble-user">
        <div className="chat-bubble-avatar chat-bubble-avatar-user">U</div>
        <div className="chat-bubble-body">
          <p className="chat-bubble-role">You</p>
          <div className="chat-bubble-content">{entry.summary}</div>
        </div>
      </div>
    )
  }

  if (entry.kind === "tool-group") {
    if (entry.tools) {
      return (
        <details className="log-entry log-entry-group">
          <summary>
            <span className="log-group-label">{entry.summary}</span>
            <span className="log-group-count">{entry.tools.length}</span>
          </summary>
          <div className="log-group-items">
            {entry.tools.map((item, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: stable tool list
              <ToolItemView item={item} key={i} />
            ))}
          </div>
        </details>
      )
    }

    if (!entry.details) {
      return (
        <div className="log-entry log-entry-tool-inline">
          <span className="log-entry-tool-icon">●</span> {entry.summary}
        </div>
      )
    }

    return (
      <details className="log-entry log-entry-tool-single">
        <summary>
          <span className="log-entry-tool-icon">●</span> {entry.summary}
        </summary>
        <pre className="log-entry-tool-body">{entry.details}</pre>
      </details>
    )
  }

  if (entry.details) {
    return (
      <details className="log-entry log-entry-text-collapsible">
        <summary>{entry.summary}</summary>
        <pre className="log-entry-text-body">{entry.details}</pre>
      </details>
    )
  }

  return <div className="log-entry log-entry-text">{entry.summary}</div>
}

function LegacySessionDetailPage() {
  const { sessionId } = useParams({ from: "/session/$sessionId" })
  const navigate = useNavigate()
  const [data, setData] = useState<SessionDetailResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [chatInput, setChatInput] = useState("")
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [sessionActionPending, setSessionActionPending] = useState<"start" | "abort" | null>(null)
  const [showMeta, setShowMeta] = useState(false)
  const [showPrompt, setShowPrompt] = useState(false)
  const chatEndRef = useRef<HTMLDivElement | null>(null)
  const streamContent = data?.logContent || ""
  const userMessageCount = data?.session.userMessages?.length || 0
  const entries = parseLogIntoEntries(data?.logContent ?? null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll on content change
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [streamContent, userMessageCount])

  useEffect(() => {
    let mounted = true
    let eventSource: EventSource | null = null

    const applyPayload = (payload: SessionDetailResponse) => {
      if (!mounted) {
        return
      }

      setData(payload)
      setError(null)
      setLoading(false)
    }

    const load = async () => {
      try {
        const response = await apiFetch(apiUrl(`/api/session/${encodeURIComponent(sessionId)}`))
        if (!response.ok) {
          throw new Error(`session detail request failed: ${response.status}`)
        }

        applyPayload((await response.json()) as SessionDetailResponse)
      } catch (sessionError) {
        if (mounted) {
          setError(String(sessionError))
          setLoading(false)
        }
      }
    }

    load()

    if (IS_LOCAL_MODE && typeof EventSource !== "undefined") {
      eventSource = new EventSource(`/api/events/session/${encodeURIComponent(sessionId)}`)
      eventSource.onmessage = (event) => {
        try {
          applyPayload(JSON.parse(event.data) as SessionDetailResponse)
        } catch (parseError) {
          if (mounted) {
            setError(String(parseError))
          }
        }
      }
    }

    return () => {
      mounted = false
      eventSource?.close()
    }
  }, [sessionId])

  const handleBack = useCallback(() => {
    if (window.history.length > 1) {
      window.history.back()
    } else {
      navigate({ to: "/sessions" })
    }
  }, [navigate])

  const handleSend = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      if (sending) {
        return
      }

      const message = chatInput.trim()
      if (!message) {
        return
      }

      setSending(true)
      setSendError(null)

      try {
        const response = await apiFetch(`/api/session/${encodeURIComponent(sessionId)}/input`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message }),
        })

        if (!response.ok) {
          throw new Error(`session input request failed: ${response.status}`)
        }

        setChatInput("")
      } catch (sessionInputError) {
        setSendError(String(sessionInputError))
      } finally {
        setSending(false)
      }
    },
    [chatInput, sending, sessionId]
  )

  const handleStartSession = useCallback(async () => {
    setSessionActionPending("start")
    setSendError(null)
    try {
      const response = await apiFetch(`/api/session/${encodeURIComponent(sessionId)}/start`, {
        method: "POST",
      })

      if (!response.ok && response.status !== 409) {
        throw new Error(`session start failed: ${response.status}`)
      }
    } catch (sessionStartError) {
      setSendError(String(sessionStartError))
    } finally {
      setSessionActionPending(null)
    }
  }, [sessionId])

  const handleAbortSession = useCallback(async () => {
    setSessionActionPending("abort")
    setSendError(null)
    try {
      const response = await apiFetch(`/api/session/${encodeURIComponent(sessionId)}/abort`, {
        method: "POST",
      })

      if (!response.ok) {
        throw new Error(`session abort failed: ${response.status}`)
      }
    } catch (sessionAbortError) {
      setSendError(String(sessionAbortError))
    } finally {
      setSessionActionPending(null)
    }
  }, [sessionId])

  const handleGitRun = useCallback(async () => {
    setSessionActionPending("abort")
    try {
      await apiFetch(`/api/session/${encodeURIComponent(sessionId)}/git-automation/run`, {
        method: "POST",
      })
      const response = await apiFetch(`/api/session/${encodeURIComponent(sessionId)}`)
      if (response.ok) setData(await response.json())
    } catch {
      // ignore
    } finally {
      setSessionActionPending(null)
    }
  }, [sessionId])

  const handleGitSkip = useCallback(async () => {
    setSessionActionPending("abort")
    try {
      await apiFetch(`/api/session/${encodeURIComponent(sessionId)}/git-automation/skip`, {
        method: "POST",
      })
      const response = await apiFetch(`/api/session/${encodeURIComponent(sessionId)}`)
      if (response.ok) setData(await response.json())
    } catch {
      // ignore
    } finally {
      setSessionActionPending(null)
    }
  }, [sessionId])

  if (loading) {
    return <main className="screen loading">Loading session detail...</main>
  }

  if (error || !data) {
    return (
      <main className="screen loading">
        <p>{error || "Session not found"}</p>
        <Link to="/sessions">Back to sessions</Link>
      </main>
    )
  }

  const { session } = data

  return (
    <main className="chat-layout">
      {/* ── Top bar ─────────────────────────────────────── */}
      <header className="chat-topbar">
        <div className="chat-topbar-left">
          <button type="button" className="chat-back-link" onClick={handleBack}>
            ← Back
          </button>
          <span className="chat-topbar-skill">{session.skill}</span>
          {session.storyId ? <span className="chat-topbar-story">{session.storyId}</span> : null}
          <StatusBadge status={session.status} />
          <span className="chat-topbar-meta">
            {session.model} · {formatDuration(session.startedAt, session.endedAt)}
          </span>
        </div>
        <div className="chat-topbar-right">
          <button
            className="ghost chat-topbar-toggle"
            onClick={() => setShowMeta((v) => !v)}
            type="button"
          >
            {showMeta ? "Hide details" : "Details"}
          </button>
          <button
            className="ghost chat-topbar-toggle"
            onClick={() => setShowPrompt((v) => !v)}
            type="button"
          >
            {showPrompt ? "Hide prompt" : "Prompt"}
          </button>
          {IS_LOCAL_MODE ? (
            // biome-ignore lint/a11y/useSemanticElements: action group in session header
            <div className="session-actions" role="group">
              <button
                aria-label="Start session"
                className="icon-button icon-button-play"
                disabled={
                  sessionActionPending !== null || session.status !== "planned" || data.isRunning
                }
                onClick={handleStartSession}
                title="Start session"
                type="button"
              >
                <span aria-hidden="true" className="icon-glyph">
                  ▶
                </span>
              </button>
              <button
                aria-label="Abort session"
                className="icon-button icon-button-delete"
                disabled={
                  sessionActionPending !== null ||
                  !(session.status === "planned" || session.status === "running")
                }
                onClick={handleAbortSession}
                title="Abort session"
                type="button"
              >
                <span aria-hidden="true" className="icon-glyph">
                  ✕
                </span>
              </button>
            </div>
          ) : null}
        </div>
      </header>

      {/* ── Collapsible metadata panel ──────────────────── */}
      {showMeta ? (
        <section className="chat-meta-drawer">
          <div className="table-wrap">
            <table>
              <tbody>
                <tr>
                  <th>Session ID</th>
                  <td className="mono">{session.id}</td>
                </tr>
                <tr>
                  <th>Skill</th>
                  <td>{session.skill}</td>
                </tr>
                <tr>
                  <th>Model</th>
                  <td>{session.model}</td>
                </tr>
                <tr>
                  <th>Story</th>
                  <td>{session.storyId || "-"}</td>
                </tr>
                <tr>
                  <th>Started</th>
                  <td>{formatDate(session.startedAt)}</td>
                </tr>
                <tr>
                  <th>Duration</th>
                  <td>{formatDuration(session.startedAt, session.endedAt)}</td>
                </tr>
                {session.agentActiveMinutes != null ? (
                  <tr>
                    <th>Active Time</th>
                    <td className="agent-active-minutes">{session.agentActiveMinutes}m</td>
                  </tr>
                ) : null}
                {session.outcome != null ? (
                  <tr>
                    <th>Outcome</th>
                    <td className="session-outcome">{session.outcome}</td>
                  </tr>
                ) : null}
                <tr>
                  <th>Exit Code</th>
                  <td>{session.exitCode ?? "-"}</td>
                </tr>
                <tr>
                  <th>Error</th>
                  <td>{session.error || "-"}</td>
                </tr>
                <tr>
                  <th>Git automation</th>
                  <td>
                    <div>Git automation</div>
                    <div>{session.gitAutomation?.summary ?? "Git automation unavailable."}</div>
                    {session.gitAutomation?.canRun ? (
                      <button
                        type="button"
                        onClick={handleGitRun}
                        disabled={sessionActionPending !== null}
                      >
                        Run Git automation
                      </button>
                    ) : null}
                    {session.gitAutomation?.canSkip ? (
                      <button
                        type="button"
                        onClick={handleGitSkip}
                        disabled={sessionActionPending !== null}
                      >
                        Skip Git automation
                      </button>
                    ) : null}
                  </td>
                </tr>
                <tr>
                  <th>Log Path</th>
                  <td className="mono">{session.logPath}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {/* ── Collapsible prompt panel ────────────────────── */}
      {showPrompt ? (
        <section className="chat-meta-drawer">
          <h3>Prompt</h3>
          <pre className="story-markdown">
            {data.promptContent || "No prompt content available."}
          </pre>
        </section>
      ) : null}

      {/* ── Messages area ───────────────────────────────── */}
      <div className="chat-messages-area">
        {entries.length === 0 && !data.isRunning ? (
          <div className="chat-empty-state">
            <p>No log output available for this session.</p>
            {!data.logExists ? (
              <p className="muted">Log file not found at: {session.logPath}</p>
            ) : null}
          </div>
        ) : null}

        {entries.length === 0 && data.isRunning ? (
          <div className="chat-empty-state">
            <p>Waiting for agent output…</p>
            <div className="chat-typing-indicator">
              <span />
              <span />
              <span />
            </div>
          </div>
        ) : null}

        {entries.length > 0 ? (
          <details className="chat-log-collapse">
            <summary className="chat-log-collapse-summary">
              Full conversation ({entries.length} entries)
            </summary>
            <div className="chat-log-collapse-body">
              {entries.map((entry) => (
                <LogEntryView entry={entry} key={entry.id} />
              ))}
            </div>
          </details>
        ) : null}

        {data.isRunning && entries.length > 0 ? (
          <div className="chat-typing-indicator">
            <span />
            <span />
            <span />
          </div>
        ) : null}

        {data.summary && !data.isRunning ? (
          <div className="chat-session-summary">
            <p className="eyebrow">Summary</p>
            <pre className="chat-session-summary-text">{data.summary}</pre>
          </div>
        ) : null}

        <div ref={chatEndRef} />
      </div>

      {/* ── Input area ──────────────────────────────────── */}
      {IS_LOCAL_MODE ? (
        <footer className="chat-input-footer">
          {sendError ? <p className="chat-error">{sendError}</p> : null}
          {data.isRunning ? (
            <p style={{ color: "var(--muted)", margin: 0, fontSize: "0.85rem" }}>
              Agent is running — input disabled while processing.
            </p>
          ) : (
            <form className="chat-input-form" onSubmit={handleSend}>
              <textarea
                disabled={sending}
                onChange={(event) => setChatInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault()
                    event.currentTarget.form?.requestSubmit()
                  }
                }}
                placeholder="Send a follow-up message… (Enter to send, Shift+Enter for newline)"
                rows={1}
                value={chatInput}
              />
              <button
                className="chat-send-btn"
                disabled={sending || chatInput.trim().length === 0}
                title="Send message"
                type="submit"
              >
                {sending ? "…" : "↑"}
              </button>
            </form>
          )}
        </footer>
      ) : null}
    </main>
  )
}

function AcpToolCallView(props: { item: AcpChatItem }) {
  const { item } = props
  const [expanded, setExpanded] = useState(false)
  const status = item.status ?? null
  const buttonLabel = status ? `${item.text} — ${status}` : item.text
  const details = {
    rawInput: item.rawInput,
    rawOutput: item.rawOutput,
  }
  return (
    <div className="acp-tool-row">
      <span aria-hidden="true" className="acp-tool-icon">
        ⚙
      </span>
      <button
        type="button"
        className="acp-tool-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        {buttonLabel}
      </button>
      {expanded ? <pre className="acp-tool-details">{JSON.stringify(details, null, 2)}</pre> : null}
    </div>
  )
}

function AcpChatItemView(props: { item: AcpChatItem }) {
  const { item } = props
  if (item.kind === "user") {
    return <div className="acp-bubble acp-bubble-user">{item.text}</div>
  }
  if (item.kind === "assistant") {
    return (
      <div className={`acp-bubble ${item.thought ? "acp-bubble-thought" : "acp-bubble-assistant"}`}>
        {item.text}
      </div>
    )
  }
  if (item.kind === "tool") {
    return <AcpToolCallView item={item} />
  }
  return (
    <p
      className={`acp-status acp-status-${item.tone ?? "info"}`}
      role={item.tone === "error" ? "alert" : undefined}
    >
      {item.text}
    </p>
  )
}

function AcpChatView(props: { initial: AcpSessionState }) {
  const { initial } = props
  const navigate = useNavigate()
  const [session, setSession] = useState(initial)
  const [availableCommands, setAvailableCommands] = useState<AcpAvailableCommand[]>(
    initial.availableCommands ?? []
  )
  const [events, setEvents] = useState<AcpSessionEvent[]>([])
  const [chatInput, setChatInput] = useState("")
  const [sending, setSending] = useState(false)
  const [cancelPending, setCancelPending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [reconnecting, setReconnecting] = useState(false)
  const lastSeqRef = useRef(-1)
  const chatEndRef = useRef<HTMLDivElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)

  const items = buildAcpChatItems(events)
  const promptInFlight = isAcpPromptInFlight(events)

  const resolvedPermissionIds = new Set(
    events
      .filter((event) => event.type === "permission_resolved")
      .map((event) => (typeof event.requestId === "string" ? event.requestId : null))
      .filter((value): value is string => value !== null)
  )
  const pendingPermissionEvent = [...events]
    .reverse()
    .find(
      (event) =>
        event.type === "permission_request" &&
        typeof event.requestId === "string" &&
        !resolvedPermissionIds.has(event.requestId)
    )
  const pendingPermissionOptions = Array.isArray(pendingPermissionEvent?.options)
    ? (pendingPermissionEvent.options as Array<{ optionId: string; name: string }>)
    : []

  const handlePermissionDecision = useCallback(
    async (body: Record<string, unknown>) => {
      if (!pendingPermissionEvent || typeof pendingPermissionEvent.requestId !== "string") return
      try {
        const response = await apiFetch(
          `/api/acp/sessions/${encodeURIComponent(session.id)}/permissions/${encodeURIComponent(
            pendingPermissionEvent.requestId
          )}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        )
        if (!response.ok) {
          throw new Error(await readAcpError(response))
        }
      } catch (permissionError) {
        setSendError(
          permissionError instanceof Error ? permissionError.message : String(permissionError)
        )
      }
    },
    [pendingPermissionEvent, session.id]
  )
  const terminal = session.status === "closed" || session.status === "failed"

  const projectsQuery = useProjectsQuery()
  const activeProject = projectsQuery.data?.activeProject ?? null
  const ownerProject = projectsQuery.data?.recentProjects.find(
    (project) => project.path === session.projectRoot || project.id === session.projectRoot
  )
  const ownerName = ownerProject?.name ?? null
  const ownerMismatch = Boolean(
    activeProject && ownerProject && activeProject.path !== ownerProject.path
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll on new content
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [items.length, session.status])

  useEffect(() => {
    if (consumeAcpComposerFocus()) {
      composerRef.current?.focus()
    }
  }, [])

  useEffect(() => {
    if (!IS_LOCAL_MODE || typeof EventSource === "undefined") return undefined
    let disposed = false
    let lastSeq = lastSeqRef.current
    const source = new EventSource(
      apiUrl(`/api/acp/sessions/${encodeURIComponent(session.id)}/events`)
    )
    source.onopen = () => {
      if (disposed) return
      setReconnecting(false)
      // Resync the snapshot on (re)connect so owner/status survive reconnects.
      void fetchAcpSession(session.id)
        .then((fresh) => {
          if (!disposed && fresh) {
            setSession(fresh)
            setAvailableCommands(fresh.availableCommands ?? [])
          }
        })
        .catch(() => undefined)
    }
    source.onmessage = (message) => {
      let event: AcpSessionEvent
      try {
        event = JSON.parse(message.data) as AcpSessionEvent
      } catch {
        return
      }
      if (typeof event.seq !== "number" || event.seq <= lastSeq) return
      lastSeq = event.seq
      lastSeqRef.current = event.seq
      setEvents((previous) => [...previous, event])
      if (event.type === "session_status") {
        const status = event.status
        if (status === "active" || status === "stopping") {
          setSession((previous) => ({ ...previous, status: status as AcpSessionState["status"] }))
        }
      } else if (event.type === "session_error") {
        const messageText = typeof event.message === "string" ? event.message : null
        setSession((previous) => (messageText ? { ...previous, lastError: messageText } : previous))
      } else if (event.type === "session_closed") {
        setSession((previous) => ({
          ...previous,
          status: event.code === 0 ? "closed" : "failed",
          endedAt: previous.endedAt ?? new Date().toISOString(),
        }))
      } else if (event.type === "current_mode_update") {
        const currentModeId = event.currentModeId
        if (typeof currentModeId === "string") {
          setSession((previous) =>
            previous.modes ? { ...previous, modes: { ...previous.modes, currentModeId } } : previous
          )
        }
      } else if (event.type === "config_option_update") {
        setSession((previous) => ({
          ...previous,
          configOptions: Array.isArray(event.configOptions)
            ? (event.configOptions as AcpConfigOption[])
            : previous.configOptions,
        }))
      } else if (event.type === "available_commands_update") {
        setAvailableCommands(
          Array.isArray(event.availableCommands)
            ? (event.availableCommands as AcpAvailableCommand[])
            : []
        )
      }
    }
    source.onerror = () => {
      if (!disposed) setReconnecting(true)
    }
    return () => {
      disposed = true
      source.close()
    }
  }, [session.id])

  const handleBack = useCallback(() => {
    if (window.history.length > 1) {
      window.history.back()
    } else {
      navigate({ to: "/sessions" })
    }
  }, [navigate])

  const handleSend = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      if (sending || reconnecting) return
      const message = chatInput.trim()
      if (!message) return

      setSending(true)
      setSendError(null)
      try {
        const response = await apiFetch(
          `/api/acp/sessions/${encodeURIComponent(session.id)}/prompt`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message }),
          }
        )
        if (!response.ok) {
          throw new Error(await readAcpError(response))
        }
        // The draft is only cleared once the server accepted the prompt.
        setChatInput("")
      } catch (promptError) {
        setSendError(promptError instanceof Error ? promptError.message : String(promptError))
      } finally {
        setSending(false)
      }
    },
    [chatInput, sending, reconnecting, session.id]
  )

  const handleCancel = useCallback(async () => {
    if (cancelPending) return
    setCancelPending(true)
    setSendError(null)
    try {
      const response = await apiFetch(
        `/api/acp/sessions/${encodeURIComponent(session.id)}/cancel`,
        {
          method: "POST",
        }
      )
      if (!response.ok) {
        throw new Error(await readAcpError(response))
      }
    } catch (cancelError) {
      setSendError(cancelError instanceof Error ? cancelError.message : String(cancelError))
    } finally {
      setCancelPending(false)
    }
  }, [cancelPending, session.id])

  return (
    <main className="chat-layout">
      <header className="chat-topbar">
        <div className="chat-topbar-left">
          <button type="button" className="chat-back-link" onClick={handleBack}>
            ← Back
          </button>
          <span className="chat-topbar-skill">{session.harnessLabel}</span>
          <span className="chat-topbar-story" title={session.projectRoot}>
            {ownerName ?? session.projectRoot}
          </span>
          <StatusBadge status={session.status} />
          <span className="chat-topbar-meta">{formatDate(session.createdAt)}</span>
          <span className="chat-topbar-session-id" title="Session ID">
            {session.id}
          </span>
        </div>
        <div className="chat-topbar-right">
          {reconnecting && !terminal ? (
            <span className="acp-reconnecting" role="status">
              Reconnecting…
            </span>
          ) : null}
        </div>
      </header>

      <div className="chat-messages-area">
        {items.length === 0 && !promptInFlight ? (
          <div className="chat-empty-state">
            <p>No messages yet. Send a prompt to start the conversation.</p>
          </div>
        ) : null}
        {items.map((item) => (
          <AcpChatItemView item={item} key={item.id} />
        ))}
        {pendingPermissionEvent ? (
          <div className="acp-permission-actions">
            {pendingPermissionOptions.map((option) => (
              <button
                key={option.optionId}
                type="button"
                className="chat-send-btn"
                onClick={() => void handlePermissionDecision({ optionId: option.optionId })}
              >
                {option.name}
              </button>
            ))}
            <button
              type="button"
              className="chat-send-btn acp-cancel-btn"
              onClick={() => void handlePermissionDecision({ outcome: "cancelled" })}
            >
              Deny / Cancel
            </button>
          </div>
        ) : null}
        {promptInFlight ? (
          <div className="chat-typing-indicator" role="status" aria-label="Assistant is responding">
            <span />
            <span />
            <span />
          </div>
        ) : null}
        <div ref={chatEndRef} />
      </div>

      <footer className="chat-input-footer">
        {ownerMismatch && ownerName ? (
          <p className="acp-status acp-status-info acp-owner-note">
            Prompts still run in the owning project: <strong>{ownerName}</strong>
          </p>
        ) : null}
        {sendError ? (
          <p className="chat-error" role="alert">
            {sendError}
          </p>
        ) : null}
        {session.lastError && terminal ? (
          <p className="chat-error" role="alert">
            {session.lastError}
          </p>
        ) : null}
        {session.status === "stopping" ? (
          <p className="acp-status acp-status-stopping" role="status">
            Service is stopping — draining output and ending this session.
          </p>
        ) : null}
        {terminal ? (
          <p className="acp-status acp-status-info">
            This ACP session has ended. Start a new chat to continue.
          </p>
        ) : (
          <>
            {(() => {
              const modes = session.modes
              const configOptions = session.configOptions ?? []
              const modelOption = configOptions.find((option) => option.category === "model")
              const effortOption = configOptions.find(
                (option) => option.category === "thought_level"
              )
              const modeOption = !modes
                ? configOptions.find((option) => option.category === "mode")
                : undefined
              const flattenOptions = (option: typeof modelOption) =>
                (option?.options ?? []).flatMap((item): AcpConfigSelectOption[] =>
                  "options" in item && Array.isArray(item.options)
                    ? item.options
                    : [item as AcpConfigSelectOption]
                )
              return (
                <div className="acp-session-controls">
                  {modelOption ? (
                    <label>
                      Model
                      <select
                        aria-label="Model"
                        disabled={session.status !== "active" || sending}
                        onChange={(event) => {
                          void apiFetch(
                            `/api/acp/sessions/${encodeURIComponent(session.id)}/config-option`,
                            {
                              method: "POST",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({
                                configId: modelOption?.id ?? "",
                                value: event.target.value,
                              }),
                            }
                          )
                            .then(async (response) => {
                              if (!response.ok) throw new Error(await readAcpError(response))
                            })
                            .catch((error) => {
                              setSendError(error instanceof Error ? error.message : String(error))
                            })
                        }}
                        value={String(modelOption?.currentValue ?? "")}
                      >
                        {flattenOptions(modelOption).map((nested) => (
                          <option key={String(nested.value)} value={String(nested.value)}>
                            {nested.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  {modes ? (
                    <label>
                      Mode
                      <select
                        aria-label="Mode"
                        disabled={session.status !== "active" || sending}
                        onChange={(event) => {
                          void apiFetch(
                            `/api/acp/sessions/${encodeURIComponent(session.id)}/mode`,
                            {
                              method: "POST",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({ modeId: event.target.value }),
                            }
                          )
                            .then(async (response) => {
                              if (!response.ok) throw new Error(await readAcpError(response))
                            })
                            .catch((error) => {
                              setSendError(error instanceof Error ? error.message : String(error))
                            })
                        }}
                        value={modes.currentModeId}
                      >
                        {modes.availableModes.map((mode) => (
                          <option key={mode.id} value={mode.id}>
                            {mode.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : modeOption ? (
                    <label>
                      Mode
                      <select
                        aria-label="Mode"
                        disabled={session.status !== "active" || sending}
                        onChange={(event) => {
                          void apiFetch(
                            `/api/acp/sessions/${encodeURIComponent(session.id)}/config-option`,
                            {
                              method: "POST",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({
                                configId: modeOption.id,
                                value: event.target.value,
                              }),
                            }
                          )
                            .then(async (response) => {
                              if (!response.ok) throw new Error(await readAcpError(response))
                            })
                            .catch((error) => {
                              setSendError(error instanceof Error ? error.message : String(error))
                            })
                        }}
                        value={String(modeOption.currentValue ?? "")}
                      >
                        {flattenOptions(modeOption).map((nested) => (
                          <option key={String(nested.value)} value={String(nested.value)}>
                            {nested.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  {effortOption ? (
                    <label>
                      Reasoning effort
                      <select
                        aria-label="Reasoning effort"
                        disabled={session.status !== "active" || sending}
                        onChange={(event) => {
                          void apiFetch(
                            `/api/acp/sessions/${encodeURIComponent(session.id)}/config-option`,
                            {
                              method: "POST",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({
                                configId: effortOption.id,
                                value: event.target.value,
                              }),
                            }
                          )
                            .then(async (response) => {
                              if (!response.ok) throw new Error(await readAcpError(response))
                            })
                            .catch((error) => {
                              setSendError(error instanceof Error ? error.message : String(error))
                            })
                        }}
                        value={String(effortOption.currentValue ?? "")}
                      >
                        {flattenOptions(effortOption).map((nested) => (
                          <option key={String(nested.value)} value={String(nested.value)}>
                            {nested.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                </div>
              )
            })()}
            {chatInput.startsWith("/") && availableCommands.length > 0 ? (
              <div role="listbox">
                {availableCommands
                  .filter((command) =>
                    command.name.startsWith(chatInput.slice(1).split(/\s/, 1)[0] ?? "")
                  )
                  .map((command) => (
                    <div
                      key={command.name}
                      onClick={() => setChatInput(`/${command.name} `)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault()
                          setChatInput(`/${command.name} `)
                        }
                      }}
                      role="option"
                      tabIndex={0}
                    >
                      /{command.name} {command.description ?? ""}
                    </div>
                  ))}
              </div>
            ) : null}
            <form className="chat-input-form" onSubmit={(event) => void handleSend(event)}>
              <textarea
                disabled={sending || session.status !== "active" || reconnecting}
                onChange={(event) => setChatInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault()
                    event.currentTarget.form?.requestSubmit()
                  }
                }}
                placeholder="Send a prompt… (Enter to send, Shift+Enter for newline)"
                ref={composerRef}
                rows={1}
                value={chatInput}
              />
              {promptInFlight ? (
                <button
                  aria-label="Cancel prompt"
                  className="chat-send-btn acp-cancel-btn"
                  disabled={cancelPending}
                  onClick={() => void handleCancel()}
                  title="Cancel prompt"
                  type="button"
                >
                  ✕
                </button>
              ) : null}
              <button
                className="chat-send-btn"
                disabled={
                  sending ||
                  session.status !== "active" ||
                  chatInput.trim().length === 0 ||
                  reconnecting
                }
                title="Send prompt"
                type="submit"
              >
                {sending ? "…" : "↑"}
              </button>
            </form>
          </>
        )}
      </footer>
    </main>
  )
}

function SessionEntryPage() {
  const { sessionId } = useParams({ from: "/session/$sessionId" })
  const [acpSession, setAcpSession] = useState<AcpSessionState | null | undefined>(undefined)

  useEffect(() => {
    let mounted = true
    setAcpSession(undefined)
    fetchAcpSession(sessionId)
      .then((session) => {
        if (mounted) setAcpSession(session)
      })
      .catch(() => {
        if (mounted) setAcpSession(null)
      })
    return () => {
      mounted = false
    }
  }, [sessionId])

  if (acpSession === undefined) {
    return <main className="screen loading">Loading session detail...</main>
  }
  if (acpSession) {
    return <AcpChatView initial={acpSession} />
  }
  return <LegacySessionDetailPage />
}

export const sessionDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/session/$sessionId",
  component: SessionEntryPage,
})
