import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync, readdirSync, readFileSync, statSync } from "node:fs"
import { randomUUID } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vite-plus/test"
import { build } from "vite"

const viteConfig = path.resolve(__dirname, "vite.config.ts")

function walkFiles(dir: string): string[] {
  const result: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) result.push(...walkFiles(full))
    else if (entry.isFile()) result.push(full)
  }
  return result
}

describe("Vite production build public symlink guard", () => {
  it(
    "rejects a publicDir symlink whose real target escapes the app root",
    async () => {
      const appRoot = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-build-app-"))
      const sentinelDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-build-sentinel-"))
      const distDir = mkdtempSync(path.join(os.tmpdir(), "bmad-ui-vite-build-dist-"))
      const publicDir = path.join(appRoot, "public")
      const sentinel = `vite-build-symlink-escape-sentinel-${process.pid}-${Date.now()}-${randomUUID()}`
      const sentinelFile = path.join(sentinelDir, "secret.txt")

      try {
        mkdirSync(publicDir, { recursive: true })
        writeFileSync(path.join(appRoot, "index.html"), "<!doctype html><html><body>hi</body></html>\n")
        writeFileSync(sentinelFile, sentinel)
        symlinkSync(sentinelFile, path.join(publicDir, "escape-link"))

        let status: number | null = null
        let output = ""
        try {
          await build({
            configFile: viteConfig,
            root: appRoot,
            build: { outDir: distDir, emptyOutDir: true },
            mode: "production",
          })
          status = 0
        } catch (error) {
          status = 1
          const err = error as { message?: string; stack?: string; errors?: unknown }
          output = [err?.message, err?.stack, err?.errors ? JSON.stringify(err.errors) : ""]
            .filter(Boolean)
            .join("\n")
        }
        expect(status).not.toBe(0)
        const diagnostic = output.toLowerCase()
        expect(diagnostic).toContain("symlink")
        expect(diagnostic).toContain("outside")

        const distFiles = statSync(distDir, { throwIfNoEntry: false }) ? walkFiles(distDir) : []
        for (const file of distFiles) {
          const bytes = readFileSync(file)
          expect(bytes.includes(Buffer.from(sentinel, "utf8"))).toBe(false)
        }
      } finally {
        rmSync(appRoot, { recursive: true, force: true })
        rmSync(sentinelDir, { recursive: true, force: true })
        rmSync(distDir, { recursive: true, force: true })
      }
    },
    120_000
  )
})
