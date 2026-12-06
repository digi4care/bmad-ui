import { expect, test } from "@playwright/test"

const HARNESS_ID = "550e8400-e29b-41d4-a716-446655440000"

test("manages a harness through the Settings lifecycle", async ({ page }) => {
  let harnesses: Array<{
    id: string
    label: string
    command: string
    args: string[]
    cwd: string | null
    enabled: boolean
    env: []
  }> = []
  let checkCount = 0

  await page.route("**/api/harnesses**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const id = url.pathname.split("/").at(-1)

    if (url.pathname === "/api/harnesses" && request.method() === "GET") {
      await route.fulfill({ json: { harnesses } })
      return
    }

    if (url.pathname === "/api/harnesses" && request.method() === "POST") {
      const payload = request.postDataJSON() as Omit<(typeof harnesses)[number], "id" | "env">
      const harness = { ...payload, id: HARNESS_ID, env: [] as [] }
      harnesses = [harness]
      await route.fulfill({ status: 201, json: { harness } })
      return
    }

    if (id === HARNESS_ID && request.method() === "PUT") {
      const payload = request.postDataJSON() as Omit<(typeof harnesses)[number], "id" | "env">
      const harness = { ...payload, id: HARNESS_ID, env: [] as [] }
      harnesses = [harness]
      await route.fulfill({ json: { harness } })
      return
    }

    if (
      url.pathname === `/api/harnesses/${HARNESS_ID}/check` &&
      request.method() === "POST"
    ) {
      checkCount += 1
      await route.fulfill({
        json: {
          check:
            checkCount === 1
              ? { ok: true, protocolVersion: 1, durationMs: 12 }
              : { ok: false, code: "connection_failed", message: "Harness did not respond." },
        },
      })
      return
    }

    if (id === HARNESS_ID && request.method() === "PATCH") {
      const payload = request.postDataJSON() as { enabled: boolean }
      harnesses = harnesses.map((harness) => ({ ...harness, enabled: payload.enabled }))
      await route.fulfill({ json: { harness: harnesses[0] } })
      return
    }

    if (id === HARNESS_ID && request.method() === "DELETE") {
      harnesses = []
      await route.fulfill({ status: 204 })
      return
    }

    await route.continue()
  })

  await page.goto("/settings")
  await page.getByRole("button", { name: "Add harness" }).click()
  await page.getByLabel("Display name").fill("Lifecycle ACP")
  await page.getByLabel("Command", { exact: true }).fill("fake-acp")
  await page.getByLabel("Arguments — one per line").fill("--stdio\n--model\njourney")
  await page.getByLabel("Working directory (optional)").fill("workspace")
  await page.getByRole("button", { name: "Create harness" }).click()

  await expect(page.getByRole("status")).toHaveText("Harness added.")
  let row = page.getByRole("row").filter({ hasText: "Lifecycle ACP" })
  await expect(row).toContainText("fake-acp")
  await expect(row).toContainText('["--stdio","--model","journey"]')

  await row.getByRole("button", { name: "Test connection" }).click()
  await expect(row.getByRole("status")).toHaveText(
    "ACP initialize succeeded (protocol 1, 12 ms)."
  )
  await row.getByRole("button", { name: "Test connection" }).click()
  await expect(row.getByRole("status")).toHaveText("Harness did not respond.")

  await row.getByRole("button", { name: "Edit" }).click()
  await page.getByLabel("Display name").fill("Updated ACP")
  await page.getByLabel("Command", { exact: true }).fill("updated-acp")
  await page.getByRole("button", { name: "Save changes" }).click()
  await expect(
    page.getByRole("status").filter({ hasText: "Harness settings saved." })
  ).toBeVisible()

  row = page.getByRole("row").filter({ hasText: "Updated ACP" })
  const toggle = row.getByRole("switch", { name: "Updated ACP" })
  await expect(toggle).toBeChecked()
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect(row.getByText("Disabled", { exact: true })).toBeVisible()
  await toggle.click()
  await expect(toggle).toBeChecked()
  await expect(row.getByText("Enabled", { exact: true })).toBeVisible()

  await row.getByRole("button", { name: "Remove" }).click()
  await row.getByRole("button", { name: "Confirm" }).click()
  await expect(page.getByRole("status")).toHaveText("Updated ACP removed.")
  await expect(page.getByText("No ACP harnesses configured.")).toBeVisible()
  expect(harnesses).toEqual([])
})
