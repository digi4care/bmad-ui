import { type ChildProcess, spawn } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vitest/config"
import { attachApi } from "./scripts/agent-server.ts"
import { staticDataPlugin } from "./scripts/vite-plugin-static-data.ts"

const __viteConfigDir = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig(({ mode }) => ({
  plugins: [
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
      configureServer(server) {
        attachApi(server)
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
  ],
  resolve: {
    alias: {
      "@": "/src/",
    },
  },
  server: {
    fs: {
      allow: ["..", "../.."],
    },
  },
  test: {
    exclude: ["**/node_modules/**", "**/dist/**", "tests/**"],
  },
}))
