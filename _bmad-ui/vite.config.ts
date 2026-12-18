import { type ChildProcess, spawn } from "node:child_process"
import type { IncomingMessage } from "node:http"
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, lazyPlugins } from "vite-plus"
import { attachApi } from "./scripts/agent-server.ts"
import { ServiceSecurity } from "./scripts/server/service-security.ts"
import { staticDataPlugin } from "./scripts/vite-plugin-static-data.ts"

const __viteConfigDir = path.dirname(fileURLToPath(import.meta.url))
const LOOPBACK_HOSTS: Record<string, true> = { "127.0.0.1": true, localhost: true, "::1": true, "[::1]": true }

function isPathInsideRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

function assertPublicSymlinkTargetInsideRoot(entryPath: string, root: string): string {
  let real: string
  try {
    real = realpathSync(entryPath)
  } catch {
    throw new Error(`Public directory symlink target cannot be resolved or is outside the allowed app root: ${entryPath}`)
  }
  if (!isPathInsideRoot(root, real)) {
    throw new Error(`Public directory symlink target is outside the allowed app root: ${entryPath}`)
  }
  return real
}

function assertPublicDirSymlinksInsideRoot(publicDir: string, root: string, seen = new Set<string>()): void {
  let dirStat
  try {
    dirStat = lstatSync(publicDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }

  let realDir: string
  try {
    realDir = realpathSync(publicDir)
  } catch {
    throw new Error(`Public directory symlink target cannot be resolved or is outside the allowed app root: ${publicDir}`)
  }

  if (dirStat.isSymbolicLink()) {
    if (!isPathInsideRoot(root, realDir)) {
      throw new Error(`Public directory symlink target is outside the allowed app root: ${publicDir}`)
    }
    if (!statSync(publicDir).isDirectory()) return
  } else if (!dirStat.isDirectory()) {
    return
  }

  if (seen.has(realDir)) return
  seen.add(realDir)

  let entries
  try {
    entries = readdirSync(publicDir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }

  for (const entry of entries) {
    const entryPath = path.join(publicDir, entry.name)
    if (entry.isSymbolicLink()) {
      assertPublicSymlinkTargetInsideRoot(entryPath, root)
      let stats
      try {
        stats = statSync(entryPath)
      } catch {
        throw new Error(`Public directory symlink target cannot be resolved or is outside the allowed app root: ${entryPath}`)
      }
      if (stats.isDirectory()) {
        assertPublicDirSymlinksInsideRoot(entryPath, root, seen)
      }
      continue
    }

    if (entry.isDirectory()) {
      assertPublicDirSymlinksInsideRoot(entryPath, root, seen)
    }
  }
}

export default defineConfig(({ mode }) => ({
  check: { fmt: true, lint: true },
  fmt: {
    printWidth: 100,
    tabWidth: 2,
    useTabs: false,
    semi: false,
    singleQuote: false,
    trailingComma: "es5",
    sortImports: {},
    sortPackageJson: false,
    ignorePatterns: [
      "node_modules/**",
      "dist/**",
      ".git/**",
      ".vscode/**",
      ".idea/**",
      "pnpm-lock.yaml",
      "package-lock.json",
    ],
  },
  lint: {
    ignorePatterns: [
      "node_modules/**",
      "dist/**",
      ".git/**",
      ".vscode/**",
      ".idea/**",
      "pnpm-lock.yaml",
      "package-lock.json",
    ],
    options: {
      typeAware: false,
      typeCheck: false,
    },
    // Disable default/category-driven rule broadening; only rules explicitly
    // mapped from the previous Biome intent are enabled below.
    categories: {
      correctness: "off",
      suspicious: "off",
      pedantic: "off",
      perf: "off",
      style: "off",
      restriction: "off",
      nursery: "off",
    },
    rules: {
      "eslint/no-unused-vars": "error",
      "eslint/no-control-regex": "error",
      "eslint/use-isnan": "error",
      "typescript/consistent-type-imports": "error",
      "unicorn/prefer-number-properties": "error",
      "oxc/no-barrel-file": "error",
      "react/no-danger": "error",
      "react/no-danger-with-children": "error",
      "react/exhaustive-deps": "error",
      "react/no-array-index-key": "error",
      "jsx-a11y/prefer-tag-over-role": "error",
    },
  },
  plugins: lazyPlugins(() => [
    react(),
    tailwindcss(),
    staticDataPlugin(),
    {
      name: "bmad-public-symlink-guard",
      apply: "build",
      configResolved(config) {
        const publicDir = config.publicDir
        if (!publicDir) return
        const root = realpathSync(path.resolve(config.root))
        assertPublicDirSymlinksInsideRoot(publicDir, root)
      },
    },
    {
      name: "bmad-vite-fs-symlink-guard",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const rawUrl = req.url
          if (!rawUrl) return next()

          let pathname: string
          try {
            // Vite serveRawFsMiddleware and sirv both decode /@fs paths with decodeURI.
            pathname = decodeURI(new URL(rawUrl, "http://example.com").pathname)
          } catch {
            return next()
          }
          if (!pathname.startsWith("/@fs/")) return next()

          const rawCandidate = pathname.slice("/@fs/".length)
          if (!rawCandidate) return next()
          // Vite serves /@fs/ paths from the filesystem root; single-slash
          // /@fs/tmp/foo requests arrive with rawCandidate "tmp/foo" and must be
          // resolved as an absolute path, not CWD-relative.
          const candidate = rawCandidate.startsWith("/") || /^[A-Z]:/i.test(rawCandidate)
            ? rawCandidate
            : `/${rawCandidate}`

          const fsConfig = server.config.server.fs
          if (!fsConfig.strict) return next()

          const allows = fsConfig.allow
          const isInsideRoot = (filePath: string, root: string): boolean => {
            const rel = path.relative(root, filePath)
            return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
          }

          if (!allows.some((root) => isInsideRoot(candidate, root))) return next()

          let real: string
          try {
            real = realpathSync(candidate)
          } catch {
            return next()
          }

          if (
            allows.some((root) => isInsideRoot(real, root)) ||
            allows.some((root) => {
              try {
                return isInsideRoot(real, realpathSync(root))
              } catch {
                return isInsideRoot(real, root)
              }
            })
          ) {
            return next()
          }

          res.statusCode = 403
          res.setHeader("Content-Type", "text/plain")
          res.end("Forbidden")
        })
      },
    },
    {
      name: "bmad-preview-symlink-guard",
      configurePreviewServer(server) {
        const outDir = path.resolve(server.config.root, server.config.build.outDir ?? "dist")
        let outDirReal: string
        try {
          outDirReal = realpathSync(outDir)
        } catch {
          outDirReal = outDir
        }

        const deny = (res: { statusCode: number; setHeader: (name: string, value: string) => void; end: (body?: string) => void }) => {
          res.statusCode = 403
          res.setHeader("Content-Type", "text/plain")
          res.end("Forbidden")
        }

        const isSymlinkEscape = (filePath: string): "escape" | "noescape" | "missing" => {
          try {
            lstatSync(filePath)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing"
            return "missing"
          }

          let real: string
          try {
            real = realpathSync(filePath)
          } catch {
            return "escape"
          }

          return isPathInsideRoot(outDirReal, real) ? "noescape" : "escape"
        }

        const shouldDenyPreviewPath = (pathname: string): boolean => {
          const base = server.config.base || "/"
          let relativePath: string
          if (base === "/") {
            relativePath = pathname.replace(/^\/+/, "")
          } else {
            const prefix = base.endsWith("/") ? base : `${base}/`
            const baseNoSlash = prefix.slice(0, -1)
            if (pathname === baseNoSlash || pathname === prefix) {
              relativePath = ""
            } else if (pathname.startsWith(prefix)) {
              relativePath = pathname.slice(prefix.length)
            } else {
              return false
            }
          }

          const candidate = relativePath
            ? path.resolve(outDir, relativePath)
            : path.resolve(outDir, "index.html")

          if (!isPathInsideRoot(outDir, candidate)) return false

          const direct = isSymlinkEscape(candidate)
          if (direct === "escape") return true

          // Vite htmlFallbackMiddleware rewrites any pathname not ending in ".html"
          // or "/" to <path>.html when it exists, even when <path> is a directory
          // or has another extension; check before the noescape early return.
          if (relativePath && !pathname.endsWith("/") && !pathname.endsWith(".html")) {
            const htmlCandidate = path.resolve(outDir, `${relativePath}.html`)
            if (isPathInsideRoot(outDir, htmlCandidate) && isSymlinkEscape(htmlCandidate) === "escape") {
              return true
            }
          }

          if (direct === "noescape") {
            // Vite htmlFallbackMiddleware rewrites a trailing-slash directory request
            // to <dir>/index.html when that file exists; block a symlink escape first.
            if (pathname.endsWith("/")) {
              const nestedIndexCandidate = path.resolve(candidate, "index.html")
              const nested = isSymlinkEscape(nestedIndexCandidate)
              if (nested === "escape") {
                return true
              }
              if (nested === "missing") {
                // No nested index: Vite SPA fallback may rewrite to outDir/index.html.
                const rootIndexCandidate = path.resolve(outDir, "index.html")
                if (rootIndexCandidate !== candidate && isSymlinkEscape(rootIndexCandidate) === "escape") {
                  return true
                }
              }
            } else {
              // No trailing slash: Vite SPA fallback may still rewrite an existing
              // directory request (e.g. /nested) to outDir/index.html when no
              // nested index/.html rewrite applies.
              let candidateIsDirectory = false
              try {
                candidateIsDirectory = statSync(candidate).isDirectory()
              } catch {
                candidateIsDirectory = false
              }
              if (candidateIsDirectory) {
                const rootIndexCandidate = path.resolve(outDir, "index.html")
                if (rootIndexCandidate !== candidate && isSymlinkEscape(rootIndexCandidate) === "escape") {
                  return true
                }
              }
            }
            return false
          }

          const indexCandidate = path.resolve(outDir, "index.html")
          if (indexCandidate === candidate) return false
          return isSymlinkEscape(indexCandidate) === "escape"
        }

        server.middlewares.use((req, res, next) => {
          const rawUrl = req.url
          if (!rawUrl) return next()

          // Mirror sirv/Vite cleanUrl path extraction rather than WHATWG URL
          // authority parsing so network-path references like //a/b stay local.
          const encodedPathname = rawUrl.replace(/[?#].*$/, "")
          // Preview static assets are served by sirv via decodeURI, while Vite's
          // htmlFallbackMiddleware decodes via decodeURIComponent; guard both.
          // On malformed percent escapes sirv falls back to the raw path.
          let decodedPathname = encodedPathname
          try {
            decodedPathname = decodeURI(encodedPathname)
          } catch {
            // Keep raw path, matching sirv's fallback on malformed percent escapes.
          }

          const pathnames = [decodedPathname]
          try {
            const uriComponentPathname = decodeURIComponent(encodedPathname)
            if (uriComponentPathname !== decodedPathname) pathnames.push(uriComponentPathname)
          } catch {
            // Ignore malformed component sequences; sirv may still serve literal names.
          }

          if (pathnames.some((pathname) => shouldDenyPreviewPath(pathname))) {
            deny(res)
            return
          }

          next()
        })
      },
    },
    {
      name: "bmad-global-mode-html",
      transformIndexHtml: {
        order: "pre",
        handler(html) {
          if (mode !== "global") return html
          return html.replace(
            /^[ \t]*<script defer src="\/u\/script\.js"[^>]*><\/script>\r?\n/m,
            ""
          )
        },
      },
    },
    {
      name: "bmad-ui-api",
      config(_config, { command }) {
        if (command !== "serve") return
        return { server: { host: "127.0.0.1" } }
      },
      configResolved(config) {
        if (config.command !== "serve") return
        const rawHost = config.server.host
        const host =
          typeof rawHost === "string"
            ? rawHost.toLowerCase()
            : rawHost === true
              ? "0.0.0.0"
              : "localhost"
        if (!LOOPBACK_HOSTS[host]) {
          throw new Error(
            `bmad-ui dev server must bind to a loopback host only (got ${String(rawHost ?? host)}).`
          )
        }
      },
      configureServer(server) {
        const securities = new Map<string, ServiceSecurity>()
        let actualPort: number | undefined
        const capturePort = () => {
          const address = server.httpServer?.address()
          if (address && typeof address !== "string") actualPort = address.port
        }
        if (server.httpServer?.listening) capturePort()
        else server.httpServer?.once("listening", capturePort)

        const resolveSecurity = (req: IncomingMessage): ServiceSecurity | undefined => {
          const address = server.httpServer?.address()
          const port = address && typeof address !== "string" ? address.port : actualPort
          if (!port) return undefined
          const host = typeof req.headers.host === "string" ? req.headers.host.toLowerCase() : ""
          const allowedOrigins: Record<string, string> = {
            [`127.0.0.1:${port}`]: `http://127.0.0.1:${port}`,
            [`localhost:${port}`]: `http://localhost:${port}`,
            [`[::1]:${port}`]: `http://[::1]:${port}`,
          }
          const origin = allowedOrigins[host] ?? `http://127.0.0.1:${port}`
          const existing = securities.get(origin)
          if (existing) return existing
          const security = new ServiceSecurity({ origin })
          securities.set(origin, security)
          return security
        }

        attachApi(server, { resolveSecurity })
      },
    },
    {
      name: "sync-sessions",
      configureServer(server) {
        if (mode === "test" || process.env.PLAYWRIGHT_GLOBAL_APP === "1") return
        const scriptPath = path.resolve(__viteConfigDir, "scripts", "sync-sessions.mjs")
        let child: ChildProcess | null = null

        child = spawn("node", [scriptPath], { stdio: "inherit" })
        child.on("error", (err) => {
          console.error("[sync-sessions] Failed to start:", err.message)
        })

        const cleanup = () => {
          if (child && !child.killed) child.kill()
        }
        server.httpServer?.on("close", cleanup)
        process.on("exit", cleanup)
      },
    },
  ]),
  resolve: {
    alias: {
      "@": "/src/",
    },
  },
  server: {
    host: "127.0.0.1",
    fs: {
      allow: [__viteConfigDir],
    },
  },
  test: {
    exclude: ["**/node_modules/**", "**/dist/**", "tests/**"],
  },
}))
