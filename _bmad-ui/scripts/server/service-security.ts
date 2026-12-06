import { randomBytes } from "node:crypto"
import type { IncomingHttpHeaders } from "node:http"

export interface BrowserGuardRequest {
  method?: string
  headers: IncomingHttpHeaders
}

export interface BrowserSessionBootstrap {
  cookieHeader: string
  payload: { csrfToken: string }
}

export type BrowserAuthorization =
  | { authorized: true }
  | { authorized: false; status: 403; error: string }

export interface ServiceSecurityOptions {
  /** Exact origin served by this service, including scheme and port. */
  origin: string
  cookieName?: string
}

/**
 * In-memory browser-session and request guard for a single local service instance.
 * Call createBrowserSession() for a same-origin bootstrap, return its cookieHeader
 * as Set-Cookie, and serialize only its payload to JSON. Call authorize() before
 * handling each request; it enforces Host/Origin checks and CSRF/JSON rules for
 * mutations. It intentionally does not write response headers or enable CORS.
 */
export class ServiceSecurity {
  private readonly origin: string
  private readonly authority: string
  private readonly cookieName: string
  private readonly sessions = new Map<string, string>()

  constructor({ origin, cookieName = "bmad_ui_session" }: ServiceSecurityOptions) {
    const parsed = new URL(origin)
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.origin !== origin ||
      parsed.username ||
      parsed.password
    ) {
      throw new Error("Service origin must be an HTTP(S) origin without credentials or a path")
    }

    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(cookieName)) {
      throw new Error("Cookie name must be a valid token")
    }

    this.origin = parsed.origin
    this.authority = parsed.host.toLowerCase()
    this.cookieName = cookieName
  }

  createBrowserSession(): BrowserSessionBootstrap {
    const sessionId = randomBytes(32).toString("base64url")
    const csrfToken = randomBytes(32).toString("base64url")
    this.sessions.set(sessionId, csrfToken)

    return {
      cookieHeader: `${this.cookieName}=${sessionId}; Path=/; HttpOnly; SameSite=Strict${this.origin.startsWith("https:") ? "; Secure" : ""}`,
      payload: { csrfToken },
    }
  }

  authorize(request: BrowserGuardRequest): BrowserAuthorization {
    const host = singleHeader(request.headers.host)
    const origin = singleHeader(request.headers.origin)
    const mutation = isMutation(request.method)
    if (
      !host ||
      host.toLowerCase() !== this.authority ||
      (origin !== undefined && origin !== this.origin) ||
      (mutation && origin !== this.origin)
    ) {
      return denied("Host or Origin is not allowed")
    }

    if (!mutation) return { authorized: true }

    const contentType = singleHeader(request.headers["content-type"])
    if (contentType?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
      return denied("Mutation requests must use application/json")
    }

    const cookie = singleHeader(request.headers.cookie)
    const sessionId = cookie && readCookie(cookie, this.cookieName)
    const expectedToken = sessionId ? this.sessions.get(sessionId) : undefined
    const csrfToken = singleHeader(request.headers["x-csrf-token"])
    if (!expectedToken || !csrfToken || !safeEqual(expectedToken, csrfToken)) {
      return denied("A valid browser session and CSRF token are required")
    }

    return { authorized: true }
  }
}

function denied(error: string): BrowserAuthorization {
  return { authorized: false, status: 403, error }
}

function isMutation(method: string | undefined): boolean {
  return !["GET", "HEAD", "OPTIONS"].includes((method ?? "").toUpperCase())
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined
}

function readCookie(header: string, name: string): string | undefined {
  for (const part of header.split(";")) {
    const separator = part.indexOf("=")
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue
    const value = part.slice(separator + 1).trim()
    return /^[A-Za-z0-9_-]+$/.test(value) ? value : undefined
  }
  return undefined
}

function safeEqual(expected: string, actual: string): boolean {
  if (expected.length !== actual.length) return false
  let difference = 0
  for (let index = 0; index < expected.length; index += 1) {
    difference |= expected.charCodeAt(index) ^ actual.charCodeAt(index)
  }
  return difference === 0
}
