import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { URL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { preview } from "vite"

const previewServers: { close: () => Promise<void> }[] = []

afterEach(async () => {
  await Promise.all(previewServers.splice(0).map((server) => server.close().catch(() => undefined)))
})

function rawRequest(port: number, requestPath: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      new URL(requestPath, `http://127.0.0.1:${port}`),
      { method: "GET" },
      (res) => {
        let body = ""
        res.setEncoding("utf8")
        res.on("data", (chunk) => (body += chunk))
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }))
      }
    )
    req.on("error", reject)
    req.end()
  })
}

describe("Vite production preview symlink guard", () => {
  it(
    "denies a symlink inside the served outDir that escapes to an outside sentinel",
    async () => {
      const outDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-out-"))
      const sentinelDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-sentinel-"))
      const sentinel = `vite-preview-symlink-escape-sentinel-${process.pid}-${Date.now()}-${randomUUID()}`
      const sentinelFile = path.join(sentinelDir, "secret.txt")
      const symlinkPath = path.join(outDir, "escape-link")
      let server: { close: () => Promise<void>; httpServer: { address: () => { port: number; address: string } | null } } | undefined

      try {
        writeFileSync(path.join(outDir, "index.html"), "<!doctype html><html><body>preview</body></html>\n")
        writeFileSync(path.join(outDir, "asset.txt"), "preview-asset-ok")
        writeFileSync(sentinelFile, sentinel)
        symlinkSync(sentinelFile, symlinkPath)

        server = await preview({
          configFile: path.resolve(__dirname, "vite.config.ts"),
          mode: "production",
          root: __dirname,
          build: { outDir },
          preview: { host: "127.0.0.1", port: 0, strictPort: false },
        })
        previewServers.push(server)

        const address = server.httpServer.address()
        if (!address) throw new Error("Vite preview server did not bind to an address")
        expect(["127.0.0.1", "localhost", "::1"]).toContain(address.address)

        const assetResponse = await rawRequest(address.port, "/asset.txt")
        expect(assetResponse.status).toBe(200)
        expect(assetResponse.body).toBe("preview-asset-ok")

        const leakResponse = await rawRequest(address.port, "/escape-link")
        expect([403, 404]).toContain(leakResponse.status)
        expect(leakResponse.body).not.toContain(sentinel)
      } finally {
        if (server) {
          const index = previewServers.indexOf(server)
          if (index >= 0) previewServers.splice(index, 1)
          await server.close().catch(() => undefined)
        }
        rmSync(outDir, { recursive: true, force: true })
        rmSync(sentinelDir, { recursive: true, force: true })
      }
    },
    60_000
  )
  it(
    "denies a nested directory index symlink that escapes to an outside sentinel",
    async () => {
      const outDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-out-"))
      const sentinelDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-sentinel-"))
      const sentinel = `vite-preview-nested-symlink-escape-sentinel-${process.pid}-${Date.now()}-${randomUUID()}`
      const sentinelFile = path.join(sentinelDir, "secret.txt")
      const nestedDir = path.join(outDir, "nested")
      let server: { close: () => Promise<void>; httpServer: { address: () => { port: number; address: string } | null } } | undefined

      try {
        mkdirSync(nestedDir)
        writeFileSync(path.join(outDir, "index.html"), "<!doctype html><html><body>preview</body></html>\n")
        writeFileSync(sentinelFile, sentinel)
        symlinkSync(sentinelFile, path.join(nestedDir, "index.html"))

        server = await preview({
          configFile: path.resolve(__dirname, "vite.config.ts"),
          mode: "production",
          root: __dirname,
          build: { outDir },
          preview: { host: "127.0.0.1", port: 0, strictPort: false },
        })
        previewServers.push(server)

        const address = server.httpServer.address()
        if (!address) throw new Error("Vite preview server did not bind to an address")
        expect(["127.0.0.1", "localhost", "::1"]).toContain(address.address)

        const leakResponse = await rawRequest(address.port, "/nested/")
        expect(leakResponse.status).toBe(403)
        expect(leakResponse.body).not.toContain(sentinel)
      } finally {
        if (server) {
          const index = previewServers.indexOf(server)
          if (index >= 0) previewServers.splice(index, 1)
          await server.close().catch(() => undefined)
        }
        rmSync(outDir, { recursive: true, force: true })
        rmSync(sentinelDir, { recursive: true, force: true })
      }
    },
    60_000
  )
  it(
    "denies SPA fallback to an escaping root index.html symlink when a nested directory has no index",
    async () => {
      const outDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-out-"))
      const sentinelDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-sentinel-"))
      const sentinel = `vite-preview-spa-root-symlink-escape-sentinel-${process.pid}-${Date.now()}-${randomUUID()}`
      const sentinelFile = path.join(sentinelDir, "secret.txt")
      const nestedDir = path.join(outDir, "nested")
      let server: { close: () => Promise<void>; httpServer: { address: () => { port: number; address: string } | null } } | undefined

      try {
        mkdirSync(nestedDir)
        writeFileSync(sentinelFile, sentinel)
        symlinkSync(sentinelFile, path.join(outDir, "index.html"))

        server = await preview({
          configFile: path.resolve(__dirname, "vite.config.ts"),
          mode: "production",
          root: __dirname,
          build: { outDir },
          preview: { host: "127.0.0.1", port: 0, strictPort: false },
        })
        previewServers.push(server)

        const address = server.httpServer.address()
        if (!address) throw new Error("Vite preview server did not bind to an address")
        expect(["127.0.0.1", "localhost", "::1"]).toContain(address.address)

        for (const requestPath of ["/nested/", "/nested"]) {
          const leakResponse = await rawRequest(address.port, requestPath)
          expect(leakResponse.status, `GET ${requestPath} must deny root SPA fallback escape`).toBe(403)
          expect(leakResponse.body, `GET ${requestPath} must not leak sentinel`).not.toContain(sentinel)
        }
      } finally {
        if (server) {
          const index = previewServers.indexOf(server)
          if (index >= 0) previewServers.splice(index, 1)
          await server.close().catch(() => undefined)
        }
        rmSync(outDir, { recursive: true, force: true })
        rmSync(sentinelDir, { recursive: true, force: true })
      }
    },
    60_000
  )
})
