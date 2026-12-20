import { describe, expect, it } from "vite-plus/test"

import { isAcpPromptInFlight } from "./acp"
import type { AcpSessionEvent } from "./acp"

function ev(seq: number, type: string): AcpSessionEvent {
  return { seq, type }
}

describe("isAcpPromptInFlight", () => {
  it("stays in flight when an earlier queued prompt completes", () => {
    const events = [ev(1, "prompt_sent"), ev(2, "prompt_sent"), ev(3, "prompt_completed")]
    expect(isAcpPromptInFlight(events)).toBe(true)
  })

  it("returns false after the last queued prompt completes", () => {
    const events = [
      ev(1, "prompt_sent"),
      ev(2, "prompt_sent"),
      ev(3, "prompt_completed"),
      ev(4, "prompt_completed"),
    ]
    expect(isAcpPromptInFlight(events)).toBe(false)
  })

  it("returns false after prompt_cancelled for a single prompt", () => {
    const events = [ev(1, "prompt_sent"), ev(2, "prompt_cancelled")]
    expect(isAcpPromptInFlight(events)).toBe(false)
  })

  it("returns false after session_closed for a single prompt", () => {
    const events = [ev(1, "prompt_sent"), ev(2, "session_closed")]
    expect(isAcpPromptInFlight(events)).toBe(false)
  })
})
