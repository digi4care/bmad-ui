import { describe, expect, it } from "vite-plus/test";
import { ServiceSecurity } from "./service-security.ts";

const origin = "http://127.0.0.1:4317";
const baseRequest = {
  headers: { host: "127.0.0.1:4317", origin },
};

function mutation(cookie: string, csrfToken: string, headers: Record<string, string> = {}) {
  return {
    method: "POST",
    headers: {
      ...baseRequest.headers,
      cookie,
      "content-type": "application/json",
      "x-csrf-token": csrfToken,
      ...headers,
    },
  };
}

describe("ServiceSecurity", () => {
  it("authorizes same-origin JSON mutations with the issued session and CSRF token", () => {
    const security = new ServiceSecurity({ origin });
    const bootstrap = security.createBrowserSession();
    const sessionId = bootstrap.cookieHeader.match(/bmad_ui_session=([^;]+)/)?.[1];

    expect(sessionId).toBeTruthy();
    expect(bootstrap.cookieHeader).toContain("HttpOnly");
    expect(bootstrap.cookieHeader).toContain("SameSite=Strict");
    expect(bootstrap.payload).toEqual({ csrfToken: expect.any(String) });
    expect(JSON.stringify(bootstrap.payload)).not.toContain(sessionId);
    expect(
      security.authorize(
        mutation(bootstrap.cookieHeader.split(";")[0] ?? "", bootstrap.payload.csrfToken),
      ),
    ).toEqual({ authorized: true });
  });

  it("rejects missing and mismatched CSRF tokens and missing mutation Origin", () => {
    const security = new ServiceSecurity({ origin });
    const bootstrap = security.createBrowserSession();
    const cookie = bootstrap.cookieHeader.split(";")[0] ?? "";

    expect(
      security.authorize({
        method: "POST",
        headers: { ...baseRequest.headers, cookie, "content-type": "application/json" },
      }),
    ).toMatchObject({ authorized: false });
    expect(security.authorize(mutation(cookie, "wrong-token"))).toMatchObject({
      authorized: false,
    });
    expect(
      security.authorize({
        method: "POST",
        headers: {
          ...baseRequest.headers,
          origin: undefined,
          cookie,
          "content-type": "application/json",
          "x-csrf-token": bootstrap.payload.csrfToken,
        },
      }),
    ).toMatchObject({ authorized: false });
  });

  it("rejects hostile or missing Host values and hostile Origins", () => {
    const security = new ServiceSecurity({ origin });

    for (const headers of [
      { host: "evil.example", origin },
      { host: "127.0.0.1:4317", origin: "https://127.0.0.1:4317" },
      { host: undefined, origin },
      { host: "127.0.0.1:4317, evil.example", origin },
    ]) {
      expect(security.authorize({ method: "GET", headers })).toMatchObject({ authorized: false });
    }

    expect(security.authorize({ method: "GET", headers: { host: "127.0.0.1:4317" } })).toEqual({
      authorized: true,
    });
  });

  it("rejects mutations without JSON content type", () => {
    const security = new ServiceSecurity({ origin });
    const bootstrap = security.createBrowserSession();
    const cookie = bootstrap.cookieHeader.split(";")[0] ?? "";

    expect(
      security.authorize(
        mutation(cookie, bootstrap.payload.csrfToken, { "content-type": "text/plain" }),
      ),
    ).toMatchObject({ authorized: false });
  });

  it("does not require a session for same-origin non-mutating requests", () => {
    const security = new ServiceSecurity({ origin });

    expect(security.authorize({ method: "GET", headers: baseRequest.headers })).toEqual({
      authorized: true,
    });
  });
  it("reuses a browser session and enforces the in-memory session limit", () => {
    const security = new ServiceSecurity({ origin, maxSessions: 1 });
    const bootstrap = security.createBrowserSession();
    const reused = security.createBrowserSession(bootstrap.cookieHeader.split(";", 1)[0]);

    expect(reused).toEqual(bootstrap);
    expect(() => security.createBrowserSession()).toThrow(/capacity/i);
  });

  it("rejects cross-site Fetch Metadata while preserving metadata-free same-origin requests", () => {
    const security = new ServiceSecurity({ origin });

    expect(
      security.authorize({
        method: "GET",
        headers: { ...baseRequest.headers, "sec-fetch-site": "cross-site" },
      }),
    ).toMatchObject({ authorized: false, status: 403 });
    expect(security.authorize({ method: "GET", headers: baseRequest.headers })).toEqual({
      authorized: true,
    });
  });
});
