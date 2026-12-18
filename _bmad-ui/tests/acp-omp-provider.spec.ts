import { expect, test } from "@playwright/test"
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const MARKER = "ACP_PROVIDER_SMOKE_MARKER_OK"

type ProjectRecord = { id?: string; path?: string }
type ProjectStatePayload = {
  activeProject?: ProjectRecord | null
  recentProjects?: ProjectRecord[]
}

function assertIsolatedProjectState(
  payload: ProjectStatePayload,
  canonicalProjectRoot: string | null
) {
  if (canonicalProjectRoot === null) {
    expect(payload.activeProject ?? null).toBeNull()
    expect(payload.recentProjects ?? []).toEqual([])
    return
  }
  expect(payload.activeProject?.id).toBe(canonicalProjectRoot)
  expect(payload.activeProject?.path).toBe(canonicalProjectRoot)
  expect((payload.recentProjects ?? []).map((project) => project.id)).toEqual([
    canonicalProjectRoot,
  ])
}

test("OMP ACP provider smoke", async ({ page }) => {
  const webPort = Number(process.env.PLAYWRIGHT_PORT ?? 5187)
  expect(Number.isInteger(webPort) && webPort >= 1 && webPort <= 65_535).toBe(true)
  const serviceOrigin = `http://127.0.0.1:${webPort}`

  const dataHome = process.env.XDG_DATA_HOME
  expect(dataHome && path.isAbsolute(dataHome)).toBe(true)
  expect(process.env.BMAD_UI_ACP_PROVIDER_DATA_HOME).toBe(dataHome)
  if (process.env.BMAD_UI_PORT !== undefined) {
    expect(Number(process.env.BMAD_UI_PORT)).toBe(webPort)
  }

  const instancePath = path.join(dataHome as string, "bmad-ui", "instance.json")
  const instanceRecord = JSON.parse(await readFile(instancePath, "utf8")) as {
    version?: number
    pid?: number | null
    port?: number
    controlSecret?: string
  }
  expect(instanceRecord.version).toBe(1)
  expect(instanceRecord.port).toBe(webPort)
  expect(Number.isInteger(instanceRecord.pid)).toBe(true)
  expect(typeof instanceRecord.controlSecret).toBe("string")

  const controlStatusResponse = await page.request.get("/__bmad/control/status", {
    headers: { "X-Bmad-UI-Control": instanceRecord.controlSecret as string },
  })
  expect(controlStatusResponse.ok()).toBeTruthy()
  const controlStatus = (await controlStatusResponse.json()) as {
    pid?: number
    version?: number
  }
  expect(controlStatus.version).toBe(1)
  expect(controlStatus.pid).toBe(instanceRecord.pid)

  const bootstrapResponse = await page.request.get("/api/browser-session")
  expect(bootstrapResponse.ok(), await bootstrapResponse.text()).toBeTruthy()
  const bootstrapPayload = (await bootstrapResponse.json()) as { csrfToken?: string }
  const csrfToken = bootstrapPayload.csrfToken
  expect(typeof csrfToken).toBe("string")

  const initialProjectsResponse = await page.request.get("/api/projects")
  expect(initialProjectsResponse.ok()).toBeTruthy()
  assertIsolatedProjectState(
    (await initialProjectsResponse.json()) as ProjectStatePayload,
    null
  )

  const projectRoot = await mkdtemp(path.join(os.tmpdir(), "bmad-ui-acp-project-"))
  let sessionId: string | null = null
  try {
    const canonicalProjectRoot = await realpath(projectRoot)
    const openResponse = await page.request.post("/api/projects/open", {
      headers: { Origin: serviceOrigin, "X-CSRF-Token": csrfToken as string },
      data: { path: canonicalProjectRoot },
    })
    expect(openResponse.ok()).toBeTruthy()
    assertIsolatedProjectState(
      (await openResponse.json()) as ProjectStatePayload,
      canonicalProjectRoot
    )

    const activeProjectsResponse = await page.request.get("/api/projects")
    expect(activeProjectsResponse.ok()).toBeTruthy()
    assertIsolatedProjectState(
      (await activeProjectsResponse.json()) as ProjectStatePayload,
      canonicalProjectRoot
    )

    const harnessesResponse = await page.request.get("/api/harnesses")
    expect(harnessesResponse.ok()).toBeTruthy()
    const harnessesPayload = (await harnessesResponse.json()) as {
      harnesses?: Array<{ id: string; label: string; enabled: boolean; command?: string; args?: string[] }>
    }
    const enabledHarnesses = (harnessesPayload.harnesses ?? []).filter((harness) => harness.enabled)
    const ompHarnesses = enabledHarnesses.filter(
      (harness) =>
        path.basename(harness.command ?? "") === "omp" &&
        (harness.args ?? []).some((arg) => arg.includes("acp"))
    )
    expect(ompHarnesses).toHaveLength(1)
    const harnessId = ompHarnesses[0].id

    await page.addInitScript(() => {
      type AcpWindow = { __acpDeniedPermissionCount?: number }
      const acpWindow = window as unknown as AcpWindow
      acpWindow.__acpDeniedPermissionCount = 0
      const denyPermission = () => {
        const container = document.querySelector(".acp-permission-actions")
        if (!container) return
        const denyButton = Array.from(container.querySelectorAll("button")).find((button) =>
          /deny|cancel/i.test(button.textContent ?? "")
        ) as HTMLButtonElement | undefined
        if (!denyButton || denyButton.dataset.acpDenied === "1") return
        denyButton.dataset.acpDenied = "1"
        acpWindow.__acpDeniedPermissionCount = (acpWindow.__acpDeniedPermissionCount ?? 0) + 1
        denyButton.click()
      }

      const observer = new MutationObserver(denyPermission)
      observer.observe(document, { childList: true, subtree: true })
      denyPermission()
    })

    await page.goto("/")
    await expect(page.locator(".sidebar-project-name")).toHaveText(
      path.basename(canonicalProjectRoot)
    )
    await page.getByRole("button", { name: "+ New Chat" }).click()
    const harnessSelect = page.locator("#new-chat-acp-harness")
    await expect(harnessSelect).toBeVisible()
    await harnessSelect.selectOption(harnessId)
    await page.getByRole("button", { name: "Start session" }).click()
    await page.waitForURL(/\/session\//, { timeout: 60_000 })

    const url = new URL(page.url())
    const match = url.pathname.match(/\/session\/([^/?#]+)/)
    sessionId = match ? decodeURIComponent(match[1]) : null
    expect(sessionId).toBeTruthy()

    const textarea = page.locator("textarea")
    await expect(textarea).toBeVisible({ timeout: 60_000 })
    await textarea.fill(
      `Return exactly this marker and nothing else, and do not call any tools: ${MARKER}`
    )
    await textarea.press("Enter")

    await expect(page.locator(".acp-bubble-assistant")).toContainText(MARKER, {
      timeout: 180_000,
    })
    const deniedPermissionCount = await page.evaluate(() => {
      const acpWindow = window as unknown as { __acpDeniedPermissionCount?: number }
      return acpWindow.__acpDeniedPermissionCount ?? 0
    })
    expect(deniedPermissionCount).toBe(0)
    await expect(page.locator(".acp-permission-actions")).toHaveCount(0)
  } finally {
    try {
      if (sessionId) {
        await page.request
          .post(`/api/acp/sessions/${encodeURIComponent(sessionId)}/cancel`, {
            headers: { Origin: serviceOrigin, "X-CSRF-Token": csrfToken as string },
          })
          .catch(() => undefined)
        for (let attempt = 0; attempt < 60; attempt += 1) {
          const response = await page.request.get(`/api/acp/sessions/${encodeURIComponent(sessionId)}`)
          if (!response.ok()) break
          const payload = (await response.json()) as { session?: { status?: string } }
          const status = payload.session?.status
          if (status === "closed" || status === "failed") break
          const { promise, resolve } = Promise.withResolvers<void>()
          setTimeout(resolve, 1000)
          await promise

        }
      }
    } catch {
      // Polling/cancellation errors must not skip project cleanup or mask the primary failure.
    } finally {
      await rm(projectRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})
