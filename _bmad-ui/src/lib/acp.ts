import { apiFetch } from "./api"
import { apiUrl } from "./mode"

export type AcpSessionStatus = "starting" | "active" | "stopping" | "closed" | "failed"

export type AcpSessionModes = {
  availableModes: Array<{ id: string; name: string }>
  currentModeId: string
}

export type AcpConfigSelectOption = { name: string; value: string | number | boolean }
export type AcpConfigSelectGroup = { name: string; options: AcpConfigSelectOption[] }
export type AcpConfigOption = {
  id: string
  name: string
  category?: string | null
  type: string
  currentValue: unknown
  options?: Array<AcpConfigSelectOption | AcpConfigSelectGroup>
}

export type AcpAvailableCommand = { name: string; description?: string }

export type AcpSessionState = {
  id: string
  harnessId: string
  harnessLabel: string
  projectRoot: string
  status: AcpSessionStatus
  createdAt: string
  endedAt: string | null
  agentSessionId: string | null
  lastError: string | null
  stderrLogPath: string
  modes?: AcpSessionModes | null
  configOptions?: AcpConfigOption[] | null
  availableCommands?: AcpAvailableCommand[] | null
}

export type AcpSessionEvent = { seq: number; type: string } & Record<string, unknown>

export type AcpChatItem = {
  id: string
  kind: "user" | "assistant" | "tool" | "status"
  text: string
  tone: "info" | "error" | "stopping" | null
  toolCallId: string | null
  thought?: boolean
  status?: string | null
  rawInput?: unknown
  rawOutput?: unknown
}

type TextChunk = { type?: unknown; text?: unknown }

function chunkText(value: unknown): string | null {
  if (!value || typeof value !== "object") return null
  const chunk = value as TextChunk
  if (chunk.type !== "text" || typeof chunk.text !== "string") return null
  return chunk.text
}

// Folds a sequenced event history into chat items. Raw ACP control frames
// (available_commands_update and unknown updates) never become chat text.
export function buildAcpChatItems(events: AcpSessionEvent[]): AcpChatItem[] {
  const items: AcpChatItem[] = []
  let openAssistantId: string | null = null
  let openThoughtId: string | null = null

  const closeAssistant = () => {
    openAssistantId = null
    openThoughtId = null
  }

  const pushStatus = (seq: number, text: string, tone: AcpChatItem["tone"] = "info") => {
    closeAssistant()
    items.push({ id: `status-${seq}`, kind: "status", text, tone, toolCallId: null })
  }

  for (const event of events) {
    const seq = event.seq
    switch (event.type) {
      case "prompt_sent": {
        closeAssistant()
        const message = typeof event.message === "string" ? event.message : ""
        items.push({
          id: `user-${seq}`,
          kind: "user",
          text: message,
          tone: null,
          toolCallId: null,
        })
        break
      }
      case "agent_message_chunk": {
        const text = chunkText(event.content)
        if (text === null) break
        const existing = openAssistantId
          ? items.find((item) => item.id === openAssistantId)
          : undefined
        if (existing) {
          existing.text += text
        } else {
          const id = `assistant-${seq}`
          items.push({ id, kind: "assistant", text, tone: null, toolCallId: null })
          openAssistantId = id
          openThoughtId = null
        }
        break
      }
      case "agent_thought_chunk": {
        const text = chunkText(event.content)
        if (text === null) break
        const existing = openThoughtId ? items.find((item) => item.id === openThoughtId) : undefined
        if (existing) {
          existing.text += text
        } else {
          const id = `thought-${seq}`
          items.push({ id, kind: "assistant", text, tone: null, toolCallId: null, thought: true })
          openThoughtId = id
          openAssistantId = null
        }
        break
      }
      case "tool_call": {
        closeAssistant()
        const name =
          typeof event.title === "string"
            ? event.title
            : typeof event.name === "string"
              ? event.name
              : "tool"
        const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : null
        const status = typeof event.status === "string" ? event.status : null
        items.push({
          id: `tool-${seq}`,
          kind: "tool",
          text: name,
          tone: null,
          toolCallId,
          status,
          rawInput: event.rawInput,
          rawOutput: event.rawOutput,
        })
        break
      }
      case "tool_call_update": {
        const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : null
        const existing = toolCallId
          ? items.find((item) => item.toolCallId === toolCallId)
          : undefined
        if (existing) {
          const status = typeof event.status === "string" ? event.status : (existing.status ?? null)
          const title = typeof event.title === "string" ? event.title : null
          if (title) existing.text = title
          else if (typeof event.name === "string" && !existing.text) existing.text = event.name
          existing.status = status
          if (event.rawInput !== undefined) existing.rawInput = event.rawInput
          if (event.rawOutput !== undefined) existing.rawOutput = event.rawOutput
          const suffix = status ? ` — ${status}` : ""
          existing.text = `${existing.text.replace(/ — (?:pending|in_progress|completed|failed)$/, "")}${suffix}`
        }
        break
      }
      case "plan": {
        pushStatus(seq, "Plan updated")
        break
      }
      case "session_status": {
        if (event.status === "stopping") {
          pushStatus(
            seq,
            typeof event.message === "string" ? event.message : "Service is stopping…",
            "stopping"
          )
        }
        break
      }
      case "prompt_completed": {
        pushStatus(seq, "Prompt completed")
        break
      }
      case "prompt_cancelled": {
        pushStatus(seq, "Prompt cancelled")
        break
      }
      case "session_closed": {
        pushStatus(seq, "Session closed")
        break
      }
      case "session_error": {
        const message = typeof event.message === "string" ? event.message : "ACP session error"
        pushStatus(seq, message, "error")
        break
      }
      default:
        // available_commands_update and unknown control frames stay out of chat.
        break
    }
  }
  return items
}

// A prompt is in flight while there is at least one outstanding prompt_sent.
// prompt_sent increments; prompt_completed/cancelled/session_error decrement one
// (without going below zero); session_closed clears all outstanding prompts.
export function isAcpPromptInFlight(events: AcpSessionEvent[]): boolean {
  let outstanding = 0
  for (const event of events) {
    if (event.type === "prompt_sent") {
      outstanding += 1
    } else if (event.type === "session_closed") {
      outstanding = 0
    } else if (["prompt_completed", "prompt_cancelled", "session_error"].includes(event.type)) {
      if (outstanding > 0) outstanding -= 1
    }
  }
  return outstanding > 0
}

export async function fetchAcpSession(sessionId: string): Promise<AcpSessionState | null> {
  const response = await apiFetch(apiUrl(`/api/acp/sessions/${encodeURIComponent(sessionId)}`))
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`ACP session request failed: ${response.status}`)
  const payload = (await response.json()) as { session?: AcpSessionState }
  return payload.session ?? null
}

export async function readAcpError(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: string }
    if (payload.error) return payload.error
  } catch {
    // Keep a useful status message for non-JSON responses.
  }
  return `Request failed (${response.status}).`
}

let composerFocusPending = false

/** Request that the chat composer be focused when the next ACP chat view mounts. */
export function requestAcpComposerFocus(): void {
  composerFocusPending = true
}

/** Consume a pending composer-focus request. Returns true at most once per request. */
export function consumeAcpComposerFocus(): boolean {
  const pending = composerFocusPending
  composerFocusPending = false
  return pending
}
