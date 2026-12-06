import { expect, test } from "@playwright/test"

const HARNESS_ID = "550e8400-e29b-41d4-a716-446655440000"

test("enables a saved harness from the Settings list", async ({ page }) => {
  let enabled = false
  let patchCount = 0

  await page.route("**/api/harnesses", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue()
      return
    }
    await route.fulfill({
      json: {
        harnesses: [
          {
            id: HARNESS_ID,
            label: "Toggle ACP",
            command: "fake-acp",
            args: [],
            cwd: null,
            enabled,
            env: [],
          },
        ],
      },
    })
  })

  await page.route(`**/api/harnesses/${HARNESS_ID}`, async (route) => {
    if (route.request().method() !== "PATCH") {
      await route.continue()
      return
    }
    const payload = route.request().postDataJSON() as { enabled: boolean }
    enabled = payload.enabled
    patchCount += 1
    await route.fulfill({
      json: {
        harness: {
          id: HARNESS_ID,
          label: "Toggle ACP",
          command: "fake-acp",
          args: [],
          cwd: null,
          enabled,
          env: [],
        },
      },
    })
  })

  await page.goto("/settings")
  const row = page.locator("tr").filter({ hasText: "Toggle ACP" })
  const toggle = row.getByRole("switch", { name: "Toggle ACP" })
  await expect(toggle).not.toBeChecked()

  await toggle.check()

  await expect(toggle).toBeChecked()
  await expect(row.getByText("Enabled", { exact: true })).toBeVisible()
  expect(patchCount).toBe(1)
})
