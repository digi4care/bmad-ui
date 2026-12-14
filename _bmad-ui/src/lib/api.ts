import { IS_LOCAL_MODE } from "./mode"

let csrfToken: string | null = null
let bootstrapPromise: Promise<string> | null = null

async function getCsrfToken(): Promise<string> {
  if (csrfToken) return csrfToken
  if (!bootstrapPromise) {
    bootstrapPromise = fetch("/api/browser-session", { credentials: "same-origin" })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`Browser session setup failed: ${response.status}`)
        }
        const payload = (await response.json()) as { csrfToken?: unknown }
        if (typeof payload.csrfToken !== "string" || payload.csrfToken.length === 0) {
          throw new Error("Browser session response did not include a CSRF token")
        }
        csrfToken = payload.csrfToken
        return csrfToken
      })
      .finally(() => {
        bootstrapPromise = null
      })
  }
  return bootstrapPromise
}

export async function ensureBrowserSession(): Promise<void> {
  await getCsrfToken()
}

async function refreshCsrfToken(rejectedToken: string): Promise<string> {
  if (csrfToken && csrfToken !== rejectedToken) return csrfToken
  csrfToken = null
  return getCsrfToken()
}

export async function apiFetch(
  input: RequestInfo | URL,
  init: RequestInit = {}
): Promise<Response> {
  const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
  if (!IS_LOCAL_MODE || !["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    return fetch(input, init)
  }

  const token = await getCsrfToken()
  const headers = new Headers(input instanceof Request ? input.headers : undefined)
  new Headers(init.headers).forEach((value, key) => {
    headers.set(key, value)
  })
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json")
  headers.set("X-CSRF-Token", token)
  const requestInput = input instanceof Request ? input.clone() : input
  const requestInit = { ...init, credentials: init.credentials ?? "same-origin", headers }
  const response = await fetch(requestInput, requestInit)
  if (response.status !== 403) return response

  headers.set("X-CSRF-Token", await refreshCsrfToken(token))
  const retryInput = input instanceof Request ? input.clone() : input
  return fetch(retryInput, requestInit)
}
