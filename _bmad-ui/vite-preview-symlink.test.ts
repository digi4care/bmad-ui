import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { URL } from "node:url"
import { afterEach, describe, expect, it } from "vite-plus/test"
import { preview } from "vite"

const previewServers: { close: () => Promise<void> }[] = []

afterEach(async () => {
  await Promise.all(previewServers.splice(0).map((server) => server.close().catch(() => undefined)))
})

function rawRequest(
  port: number,
  requestPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method: options.method ?? "GET",
        headers: { Host: `127.0.0.1:${port}`, ...options.headers },
      },
      (res) => {
        let body = ""
        res.setEncoding("utf8")
        res.on("data", (chunk) => (body += chunk))
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }))
      }
    )
    req.on("error", reject)
    if (options.body !== undefined) req.write(options.body)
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
        expect(lstatSync(symlinkPath).isSymbolicLink()).toBe(true)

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
  it(
    "denies extensionless .html fallback rewrites to escaping symlinks",
    async () => {
      const outDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-out-"))
      const sentinelDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-sentinel-"))
      const sentinel = `vite-preview-html-rewrite-sentinel-${process.pid}-${Date.now()}-${randomUUID()}`
      const sentinelFile = path.join(sentinelDir, "secret.txt")
      const rootHtmlSymlink = path.join(outDir, "escape-page.html")
      const nestedDir = path.join(outDir, "nested")
      const nestedHtmlSymlink = path.join(nestedDir, "escape-page.html")
      let server: { close: () => Promise<void>; httpServer: { address: () => { port: number; address: string } | null } } | undefined

      try {
        mkdirSync(nestedDir)
        writeFileSync(path.join(outDir, "index.html"), "<!doctype html><html><body>preview</body></html>\n")
        writeFileSync(path.join(outDir, "valid-page.html"), "<!doctype html><html><body>valid-preview-page</body></html>\n")
        writeFileSync(sentinelFile, sentinel)
        symlinkSync(sentinelFile, rootHtmlSymlink)
        symlinkSync(sentinelFile, nestedHtmlSymlink)
        expect(lstatSync(rootHtmlSymlink).isSymbolicLink()).toBe(true)
        expect(lstatSync(nestedHtmlSymlink).isSymbolicLink()).toBe(true)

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

        const validResponse = await rawRequest(address.port, "/valid-page", {
          headers: { Accept: "text/html" },
        })
        expect(validResponse.status).toBe(200)
        expect(validResponse.body).toContain("valid-preview-page")

        for (const requestPath of ["/escape-page", "/nested/escape-page"]) {
          const leakResponse = await rawRequest(address.port, requestPath, {
            headers: { Accept: "text/html" },
          })
          expect(leakResponse.status, `GET ${requestPath} must deny .html symlink escape`).toBe(403)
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
  it(
    "denies encoded %2F separators that bypass the guard before HTML fallback decoding",
    async () => {
      const outDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-out-"))
      const sentinelDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-sentinel-"))
      const sentinel = `vite-preview-encoded-separator-sentinel-${process.pid}-${Date.now()}-${randomUUID()}`
      const sentinelFile = path.join(sentinelDir, "secret.txt")
      const nestedDir = path.join(outDir, "nested")
      const nestedIndexSymlink = path.join(nestedDir, "index.html")
      let server: { close: () => Promise<void>; httpServer: { address: () => { port: number; address: string } | null } } | undefined

      try {
        mkdirSync(nestedDir)
        writeFileSync(path.join(outDir, "index.html"), "<!doctype html><html><body>preview</body></html>\n")
        writeFileSync(sentinelFile, sentinel)
        symlinkSync(sentinelFile, nestedIndexSymlink)
        expect(lstatSync(nestedIndexSymlink).isSymbolicLink()).toBe(true)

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

        for (const requestPath of ["/nested%2F", "/nested%2Findex.html", "/nested%2findex.html"]) {
          const leakResponse = await rawRequest(address.port, requestPath, {
            headers: { Accept: "text/html" },
          })
          expect(leakResponse.status, `GET ${requestPath} must deny encoded separator escape`).toBe(403)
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
  it(
    "denies escaping symlinks for non-GET methods served by the static middleware",
    async () => {
      const outDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-out-"))
      const sentinelDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-sentinel-"))
      const sentinel = `vite-preview-non-get-sentinel-${process.pid}-${Date.now()}-${randomUUID()}`
      const sentinelFile = path.join(sentinelDir, "secret.txt")
      const symlinkPath = path.join(outDir, "escape-link")
      let server: { close: () => Promise<void>; httpServer: { address: () => { port: number; address: string } | null } } | undefined

      try {
        writeFileSync(path.join(outDir, "index.html"), "<!doctype html><html><body>preview</body></html>\n")
        writeFileSync(path.join(outDir, "asset.txt"), "preview-asset-ok")
        writeFileSync(sentinelFile, sentinel)
        symlinkSync(sentinelFile, symlinkPath)
        expect(lstatSync(symlinkPath).isSymbolicLink()).toBe(true)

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

        const assetResponse = await rawRequest(address.port, "/asset.txt", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        })
        expect(assetResponse.status).toBe(200)
        expect(assetResponse.body).toBe("preview-asset-ok")

        for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
          const leakResponse = await rawRequest(address.port, "/escape-link", {
            method,
            headers: { "Content-Type": "application/json" },
            body: "{}",
          })
          expect(leakResponse.status, `${method} /escape-link must deny symlink escape`).toBe(403)
          expect(leakResponse.body, `${method} /escape-link must not leak sentinel`).not.toContain(sentinel)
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
  it(
    "denies directory and dotted extensionless paths rewritten to escaping .html symlinks",
    async () => {
      const outDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-out-"))
      const sentinelDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-sentinel-"))
      const sentinel = `vite-preview-dir-dotted-html-sentinel-${process.pid}-${Date.now()}-${randomUUID()}`
      const sentinelFile = path.join(sentinelDir, "secret.txt")
      const nestedDir = path.join(outDir, "nested")
      const nestedHtmlSymlink = path.join(outDir, "nested.html")
      const dottedHtmlSymlink = path.join(outDir, "report.txt.html")
      const validDir = path.join(outDir, "valid-dir")
      let server: { close: () => Promise<void>; httpServer: { address: () => { port: number; address: string } | null } } | undefined

      try {
        mkdirSync(nestedDir)
        mkdirSync(validDir)
        writeFileSync(path.join(outDir, "index.html"), "<!doctype html><html><body>preview</body></html>\n")
        writeFileSync(path.join(outDir, "valid-dir.html"), "<!doctype html><html><body>valid-dir-page</body></html>\n")
        writeFileSync(path.join(outDir, "valid-report.txt.html"), "<!doctype html><html><body>valid-report-page</body></html>\n")
        writeFileSync(sentinelFile, sentinel)
        symlinkSync(sentinelFile, nestedHtmlSymlink)
        symlinkSync(sentinelFile, dottedHtmlSymlink)
        expect(lstatSync(nestedHtmlSymlink).isSymbolicLink()).toBe(true)
        expect(lstatSync(dottedHtmlSymlink).isSymbolicLink()).toBe(true)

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

        for (const [requestPath, marker] of [
          ["/valid-dir", "valid-dir-page"],
          ["/valid-report.txt", "valid-report-page"],
        ]) {
          const validResponse = await rawRequest(address.port, requestPath, {
            headers: { Accept: "text/html" },
          })
          expect(validResponse.status, `GET ${requestPath} must serve in-root .html rewrite`).toBe(200)
          expect(validResponse.body).toContain(marker)
        }

        for (const requestPath of ["/nested", "/report.txt"]) {
          const leakResponse = await rawRequest(address.port, requestPath, {
            headers: { Accept: "text/html" },
          })
          expect(leakResponse.status, `GET ${requestPath} must deny .html symlink escape`).toBe(403)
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
  it(
    "denies a literal %2F filename symlink served via sirv decodeURI interpretation",
    async () => {
      const outDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-out-"))
      const sentinelDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-sentinel-"))
      const sentinel = `vite-preview-literal-percent-sentinel-${process.pid}-${Date.now()}-${randomUUID()}`
      const sentinelFile = path.join(sentinelDir, "secret.txt")
      const literalPercentSymlink = path.join(outDir, "nested%2Findex.html")
      const literalPercentAsset = path.join(outDir, "literal%2Fasset.txt")
      let server: { close: () => Promise<void>; httpServer: { address: () => { port: number; address: string } | null } } | undefined

      try {
        writeFileSync(path.join(outDir, "index.html"), "<!doctype html><html><body>preview</body></html>\n")
        writeFileSync(literalPercentAsset, "literal-percent-preview-ok")
        writeFileSync(sentinelFile, sentinel)
        symlinkSync(sentinelFile, literalPercentSymlink)
        expect(lstatSync(literalPercentSymlink).isSymbolicLink()).toBe(true)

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

        const validResponse = await rawRequest(address.port, "/literal%2Fasset.txt")
        expect(validResponse.status).toBe(200)
        expect(validResponse.body).toBe("literal-percent-preview-ok")

        const leakResponse = await rawRequest(address.port, "/nested%2Findex.html")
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
    "denies a leading-double-slash path to an escaping nested index symlink",
    async () => {
      const outDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-out-"))
      const sentinelDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-sentinel-"))
      const sentinel = `vite-preview-double-slash-sentinel-${process.pid}-${Date.now()}-${randomUUID()}`
      const sentinelFile = path.join(sentinelDir, "secret.txt")
      const nestedDir = path.join(outDir, "nested")
      const nestedIndexSymlink = path.join(nestedDir, "index.html")
      let server: { close: () => Promise<void>; httpServer: { address: () => { port: number; address: string } | null } } | undefined

      try {
        mkdirSync(nestedDir)
        writeFileSync(path.join(outDir, "index.html"), "<!doctype html><html><body>preview</body></html>\n")
        writeFileSync(path.join(nestedDir, "safe.html"), "<!doctype html><html><body>nested-safe-page</body></html>\n")
        writeFileSync(sentinelFile, sentinel)
        symlinkSync(sentinelFile, nestedIndexSymlink)
        expect(lstatSync(nestedIndexSymlink).isSymbolicLink()).toBe(true)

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

        const validResponse = await rawRequest(address.port, "/nested/safe.html")
        expect(validResponse.status).toBe(200)
        expect(validResponse.body).toContain("nested-safe-page")

        const leakResponse = await rawRequest(address.port, "//nested/index.html")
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
    "denies a raw-percent path to an escaping symlink when URI decoding fails",
    async () => {
      const outDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-out-"))
      const sentinelDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-preview-sentinel-"))
      const sentinel = `vite-preview-raw-percent-sentinel-${process.pid}-${Date.now()}-${randomUUID()}`
      const sentinelFile = path.join(sentinelDir, "secret.txt")
      const rawPercentSymlink = path.join(outDir, "50%off.html")
      const rawPercentAsset = path.join(outDir, "25%valid.html")
      let server: { close: () => Promise<void>; httpServer: { address: () => { port: number; address: string } | null } } | undefined

      try {
        writeFileSync(path.join(outDir, "index.html"), "<!doctype html><html><body>preview</body></html>\n")
        writeFileSync(rawPercentAsset, "raw-percent-preview-ok")
        writeFileSync(sentinelFile, sentinel)
        symlinkSync(sentinelFile, rawPercentSymlink)
        expect(lstatSync(rawPercentSymlink).isSymbolicLink()).toBe(true)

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

        const validResponse = await rawRequest(address.port, "/25%valid.html")
        expect(validResponse.status).toBe(200)
        expect(validResponse.body).toBe("raw-percent-preview-ok")

        const leakResponse = await rawRequest(address.port, "/50%off.html")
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
})
