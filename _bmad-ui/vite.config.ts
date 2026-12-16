import { type ChildProcess, spawn } from "node:child_process"
import type { IncomingMessage } from "node:http"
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

export default defineConfig(({ mode }) => ({
  fmt: {},
  lint: {"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"rules":{"vite-plus/prefer-vite-plus-imports":"error"},"options":{"typeAware":true,"typeCheck":true}},
  plugins: lazyPlugins(() => [
    react(),
    tailwindcss(),
    staticDataPlugin(),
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
