import { request as httpRequest } from "node:http"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { URL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { createServer as createViteServer } from "vite"

const viteServers: { close: () => Promise<void> }[] = []

afterEach(async () => {
  await Promise.all(viteServers.splice(0).map((server) => server.close()))
})

async function startVite() {
  const server = await createViteServer({
    configFile: path.resolve(__dirname, "../../../vite.config.ts"),
    mode: "test",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  })
  await server.listen()
  const baseUrl = server.resolvedUrls?.local?.[0]?.replace(/\/$/, "") ?? `http://127.0.0.1:${server.config.server.port}`
  viteServers.push(server)
  return { server, baseUrl }
}

function rawRequest(baseUrl: string, options: { method?: string; path?: string; headers?: Record<string, string> }) {
  const url = new URL(options.path ?? "/", baseUrl)
  return new Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
    const req = httpRequest(
      url,
      { method: options.method ?? "GET", headers: options.headers ?? {} },
      (res) => {
        let body = ""
        res.setEncoding("utf8")
        res.on("data", (chunk) => (body += chunk))
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }))
      }
    )
    req.on("error", reject)
    if (options.method && options.method !== "GET" && options.method !== "HEAD") req.write("{}")
    req.end()
  })
}

describe("Vite development API boundary", () => {
  it("rejects hostile Host values", async () => {
    const { baseUrl } = await startVite()
    const response = await rawRequest(baseUrl, {
      path: "/api/overview",
      headers: { Host: "evil.example", Origin: baseUrl },
    })
    expect(response.status).toBe(403)
  })

  it("rejects hostile Origin values", async () => {
    const { baseUrl } = await startVite()
    const response = await rawRequest(baseUrl, {
      path: "/api/overview",
      headers: { Origin: "https://evil.example" },
    })
    expect(response.status).toBe(403)
  })

  it("rejects cross-site Fetch Metadata", async () => {
    const { baseUrl } = await startVite()
    const response = await rawRequest(baseUrl, {
      path: "/api/overview",
      headers: { "Sec-Fetch-Site": "cross-site" },
    })
    expect(response.status).toBe(403)
  })

  it("rejects unauthenticated mutations", async () => {
    const { baseUrl } = await startVite()
    const response = await rawRequest(baseUrl, {
      method: "POST",
      path: "/api/overview",
      headers: {
        Origin: baseUrl,
        "Content-Type": "application/json",
      },
    })
    expect(response.status).toBe(403)
  })

  it("allows same-origin bootstrap plus valid CSRF mutation", async () => {
    const { baseUrl } = await startVite()
    const bootstrap = await rawRequest(baseUrl, {
      path: "/api/browser-session",
      headers: { Origin: baseUrl },
    })
    expect(bootstrap.status).toBe(200)
    const cookie = String(bootstrap.headers["set-cookie"] ?? "").split(";", 1)[0]
    const { csrfToken } = JSON.parse(bootstrap.body) as { csrfToken: string }

    const response = await rawRequest(baseUrl, {
      method: "POST",
      path: "/api/overview",
      headers: {
        Origin: baseUrl,
        Cookie: cookie,
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
      },
    })
    expect(response.status).not.toBe(403)
  })
})

describe("Vite development filesystem boundary", () => {
  it("serves an in-root app asset", async () => {
    const { baseUrl } = await startVite()
    const response = await rawRequest(baseUrl, { path: "/index.html" })
    expect(response.status).toBe(200)
  })

  it("rejects reading outside the allowed roots", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "bmad-ui-vite-fs-"))
    const outsideFile = path.join(tempDir, "outside.txt")
    await writeFile(outsideFile, "secret")
    const normalized = outsideFile.replace(/\\/g, "/")
    try {
      const { baseUrl } = await startVite()
      const response = await rawRequest(baseUrl, { path: `/@fs/${normalized}` })
      expect(response.status).not.toBe(200)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})
