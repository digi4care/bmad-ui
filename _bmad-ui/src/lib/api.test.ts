import { afterEach, describe, expect, it, vi } from "vite-plus/test"

import { apiFetch } from "./api"

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("apiFetch local mutations", () => {
  it("bootstraps a browser session and sends its CSRF token with same-origin credentials", async () => {
    const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = []
    const responses = [
      new Response(JSON.stringify({ csrfToken: "csrf-token-for-test" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
      new Response("{}", { status: 201 }),
    ]
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init })
      const response = responses.shift()
      if (!response) throw new Error("Unexpected fetch call")
      return response
    })

    const response = await apiFetch("/api/notes", {
      method: "POST",
      body: JSON.stringify({ text: "csrf regression" }),
    })

    expect(response.status).toBe(201)
    expect(calls).toHaveLength(2)
    expect(calls[0]?.input).toBe("/api/browser-session")
    expect(calls[1]?.input).toBe("/api/notes")
    expect(calls[1]?.init?.credentials).toBe("same-origin")
    expect(new Headers(calls[1]?.init?.headers).get("X-CSRF-Token")).toBe("csrf-token-for-test")
  })
})
