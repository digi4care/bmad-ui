import { request as httpRequest } from "node:http"
import { lstat, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { URL } from "node:url"
import { afterEach, describe, expect, it } from "vite-plus/test"
import { createServer as createViteServer } from "vite"
import { setActiveProjectRoot } from "../project-context.ts"

const viteServers: { close: () => Promise<void> }[] = []

afterEach(async () => {
  await Promise.all(viteServers.splice(0).map((server) => server.close()))
})

async function startVite(options: { root?: string; configFile?: string; fsAllow?: string[] } = {}) {
  const server = await createViteServer({
    configFile: options.configFile ?? path.resolve(__dirname, "../../../vite.config.ts"),
    ...(options.root ? { root: options.root } : {}),
    mode: "test",
    server: {
      host: "127.0.0.1",
      port: 0,
      strictPort: false,
      ...(options.fsAllow ? { fs: { allow: options.fsAllow } } : {}),
    },
  })
  await server.listen()
  const baseUrl = server.resolvedUrls?.local?.[0]?.replace(/\/$/, "") ?? `http://127.0.0.1:${server.config.server.port}`
  viteServers.push(server)
  return { server, baseUrl }
}

function rawRequest(baseUrl: string, options: { method?: string; path?: string; headers?: Record<string, string>; body?: string }) {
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
    if (options.method && options.method !== "GET" && options.method !== "HEAD") req.write(options.body ?? "{}")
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
    const projectRoot = await mkdtemp(path.join(tmpdir(), "bmad-ui-vite-csrf-"))
    const mutationStepId = `csrf-boundary-${process.pid}`
    const invalidStepId = `${mutationStepId}-invalid`
    const artifactsDirectory = path.resolve("..", "_bmad-output", "planning-artifacts")
    setActiveProjectRoot(projectRoot)
    try {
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
        path: "/api/workflow/skip-step",
        headers: {
          Origin: baseUrl,
          Cookie: cookie,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ stepId: mutationStepId }),
      })
      expect(response.status).toBe(200)
      expect(JSON.parse(response.body)).toEqual({ status: "skipped", stepId: mutationStepId })
      const rejectedMutation = await rawRequest(baseUrl, {
        method: "POST",
        path: "/api/workflow/skip-step",
        headers: {
          Origin: baseUrl,
          Cookie: cookie,
          "Content-Type": "application/json",
          "X-CSRF-Token": `${csrfToken}-invalid`,
        },
        body: JSON.stringify({ stepId: invalidStepId }),
      })
      expect(rejectedMutation.status).toBe(403)
    } finally {
      setActiveProjectRoot(null)
      await Promise.all(
        [mutationStepId, invalidStepId].map((stepId) =>
          rm(path.join(artifactsDirectory, `${stepId}.skipped`), { force: true }),
        ),
      )
      await rm(projectRoot, { recursive: true, force: true })
    }
  })
})

describe("Vite development filesystem boundary", () => {
  it("serves an in-root app asset", async () => {
    const { baseUrl } = await startVite()
    const response = await rawRequest(baseUrl, { path: "/index.html" })
    expect(response.status).toBe(200)

    const allowedFile = path.resolve("index.html").replace(/\\/g, "/")
    const allowedFsResponse = await rawRequest(baseUrl, { path: `/@fs/${allowedFile}` })
    expect(allowedFsResponse.status).toBe(200)
    expect(allowedFsResponse.body).toContain("<title>BMAD UI")
  })

  it("serves an in-root /@fs asset when the project root is opened through a symlink", async () => {
    const appRoot = path.resolve(__dirname, "../../..")
    const linkDir = await mkdtemp(path.join(tmpdir(), "bmad-ui-vite-root-link-"))
    const linkedRoot = path.join(linkDir, "app-root")
    try {
      await symlink(appRoot, linkedRoot, process.platform === "win32" ? "junction" : "dir")
      expect((await lstat(linkedRoot)).isSymbolicLink()).toBe(true)

      const { baseUrl } = await startVite({
        root: linkedRoot,
        configFile: path.join(linkedRoot, "vite.config.ts"),
        fsAllow: [linkedRoot],
      })
      const normalized = path.join(linkedRoot, "index.html").replace(/\\/g, "/")
      const response = await rawRequest(baseUrl, { path: `/@fs/${normalized}` })
      expect(response.status).toBe(200)
      expect(response.body).toContain("<title>BMAD UI")
    } finally {
      await rm(linkDir, { recursive: true, force: true })
    }
  })

  it("rejects reading outside the allowed roots", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "bmad-ui-vite-fs-"))
    const outsideFile = path.join(tempDir, "outside.txt")
    await writeFile(outsideFile, "secret")
    const normalized = outsideFile.replace(/\\/g, "/")
    try {
      const { baseUrl } = await startVite()
      const response = await rawRequest(baseUrl, { path: `/@fs/${normalized}` })
      expect(response.status).toBe(403)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it("rejects reading an outside file through an in-root symlink", async () => {
    const appRoot = path.resolve(__dirname, "../../..")
    const secretDir = await mkdtemp(path.join(tmpdir(), "bmad-ui-vite-symlink-secret-"))
    let symlinkDir: string | undefined
    let symlinkPath: string | undefined
    let sentinel = ""
    try {
      const secretFile = path.join(secretDir, "secret.txt")
      sentinel = `vite-symlink-escape-sentinel-${process.pid}-${Date.now()}`
      await writeFile(secretFile, sentinel)

      symlinkDir = await mkdtemp(path.join(appRoot, ".vite-symlink-escape-"))
      symlinkPath = path.join(symlinkDir, "secret-link")
      await symlink(secretFile, symlinkPath)

      const { baseUrl } = await startVite()
      const response = await rawRequest(baseUrl, {
        path: `/@fs/${symlinkPath.replace(/\\/g, "/")}`,
      })
      expect(response.status).toBe(403)
      expect(response.body).not.toContain(sentinel)
    } finally {
      if (symlinkDir) await rm(symlinkDir, { recursive: true, force: true })
      await rm(secretDir, { recursive: true, force: true })
    }
  })

  it("rejects reading an outside file through an in-root symlink via single-slash /@fs path", async () => {
    const appRoot = path.resolve(__dirname, "../../..")
    const secretDir = await mkdtemp(path.join(tmpdir(), "bmad-ui-vite-symlink-secret-"))
    let symlinkDir: string | undefined
    let symlinkPath: string | undefined
    let sentinel = ""
    try {
      const secretFile = path.join(secretDir, "secret.txt")
      sentinel = `vite-symlink-escape-sentinel-${process.pid}-${Date.now()}`
      await writeFile(secretFile, sentinel)

      symlinkDir = await mkdtemp(path.join(appRoot, ".vite-symlink-escape-"))
      symlinkPath = path.join(symlinkDir, "secret-link")
      await symlink(secretFile, symlinkPath)

      const { baseUrl } = await startVite()
      const singleSlashPath = symlinkPath.replace(/^\/+/, "").replace(/\\/g, "/")
      const response = await rawRequest(baseUrl, {
        path: `/@fs/${singleSlashPath}`,
      })
      expect(response.status).toBe(403)
      expect(response.body).not.toContain(sentinel)
    } finally {
      if (symlinkDir) await rm(symlinkDir, { recursive: true, force: true })
      await rm(secretDir, { recursive: true, force: true })
    }
  })

  it("rejects reading an outside file through an in-root literal %2F symlink via /@fs", async () => {
    const appRoot = path.resolve(__dirname, "../../..")
    const secretDir = await mkdtemp(path.join(tmpdir(), "bmad-ui-vite-symlink-secret-"))
    let symlinkDir: string | undefined
    let symlinkPath: string | undefined
    let sentinel = ""
    try {
      const secretFile = path.join(secretDir, "secret.txt")
      sentinel = `vite-literal-percent-symlink-sentinel-${process.pid}-${Date.now()}`
      await writeFile(secretFile, sentinel)

      symlinkDir = await mkdtemp(path.join(appRoot, ".vite-symlink-escape-"))
      const literalAssetPath = path.join(symlinkDir, "literal%2Fasset.txt")
      await writeFile(literalAssetPath, "literal-percent-dev-ok")
      symlinkPath = path.join(symlinkDir, "secret%2Flink")
      await symlink(secretFile, symlinkPath)
      expect((await lstat(symlinkPath)).isSymbolicLink()).toBe(true)

      const { baseUrl } = await startVite()
      const validResponse = await rawRequest(baseUrl, {
        path: `/@fs/${literalAssetPath.replace(/\\/g, "/")}`,
      })
      expect(validResponse.status).toBe(200)
      expect(validResponse.body).toBe("literal-percent-dev-ok")

      const response = await rawRequest(baseUrl, {
        path: `/@fs/${symlinkPath.replace(/\\/g, "/")}`,
      })
      expect(response.status).toBe(403)
      expect(response.body).not.toContain(sentinel)
    } finally {
      if (symlinkDir) await rm(symlinkDir, { recursive: true, force: true })
      await rm(secretDir, { recursive: true, force: true })
    }
  })
})
