import { expect, test, type Page } from "@playwright/test"

const HARNESS_ID = "550e8400-e29b-41d4-a716-446655440000"
type ProjectRecord = {
  id: string
  name: string
  path: string
  lastOpenedAt: string
}

type ProjectState = { activeProject: ProjectRecord | null; recentProjects: ProjectRecord[] }

const PROJECT_A: ProjectRecord = {
  id: "/workspace/project-a",
  name: "Project A",
  path: "/workspace/project-a",
  lastOpenedAt: "2026-12-07T10:00:00.000Z",
}
const PROJECT_B: ProjectRecord = {
  id: "/workspace/project-b",
  name: "Project B",
  path: "/workspace/project-b",
  lastOpenedAt: "2026-12-07T11:00:00.000Z",
}

async function mockProjectGitSettings(page: Page, activeProject: ProjectRecord | null) {
  let projects: ProjectState = {
    activeProject,
    recentProjects: [PROJECT_A, PROJECT_B],
  }
  const enabledByProject = new Map<string, boolean>([
    [PROJECT_A.id, false],
    [PROJECT_B.id, false],
  ])
  const writes: Array<{ projectId: string | null; enabled: boolean }> = []
  await page.route("**/api/browser-session", async (route) => {
    await route.fulfill({ json: { csrfToken: "test-csrf-token" } })
  })


  await page.route("**/api/projects", async (route) => {
    await route.fulfill({ json: projects })
  })
  await page.route("**/api/projects/activate", async (route) => {
    const { id } = route.request().postDataJSON() as { id: string }
    const selectedProject = projects.recentProjects.find((project) => project.id === id)
    if (selectedProject) projects = { ...projects, activeProject: selectedProject }
    await route.fulfill({ json: projects })
  })
  await page.route("**/api/project/git-automation", async (route) => {
    const projectId = projects.activeProject?.id ?? null
    if (route.request().method() === "GET") {
      await route.fulfill({
        json: { enabled: projectId ? (enabledByProject.get(projectId) ?? false) : false },
      })
      return
    }

    const { enabled } = route.request().postDataJSON() as { enabled: boolean }
    writes.push({ projectId, enabled })
    if (projectId) enabledByProject.set(projectId, enabled)
    await route.fulfill({
      json: {
        enabled,
        message: enabled
          ? "Git automation enabled for this project."
          : "Git automation turned off for this project.",
      },
    })
  })

  return { enabledByProject, writes }
}

test("@global-app Git automation settings require an active project", async ({ page }) => {
  await page.route("**/api/harnesses**", async (route) => {
    await route.fulfill({ json: { harnesses: [] } })
  })
  const { writes } = await mockProjectGitSettings(page, null)

  await page.goto("/settings")

  await expect(
    page.getByText("Open a project to configure Git automation.", { exact: true })
  ).toBeVisible()
  const chooseProject = page.getByText("Choose a project", { exact: true })
  await expect(chooseProject).toBeVisible()
  await expect(page.getByLabel("Enable Git/worktree automation after successful runs")).toHaveCount(0)
  expect(writes).toEqual([])

  await chooseProject.click()
  await expect(page.getByRole("heading", { name: "Choose a project" })).toBeVisible()
})

test("@global-app Git automation opt-in is scoped to the active project", async ({ page }) => {
  await page.route("**/api/harnesses**", async (route) => {
    await route.fulfill({ json: { harnesses: [] } })
  })
  const { enabledByProject, writes } = await mockProjectGitSettings(page, PROJECT_A)

  await page.goto("/settings")
  let gitSettings = page
    .locator("section.panel")
    .filter({ has: page.getByRole("heading", { name: "Git automation" }) })
  await expect(gitSettings.getByText(PROJECT_A.name)).toBeVisible()
  await expect(
    gitSettings.getByText("Applies only to this project: Project A (/workspace/project-a)", {
      exact: true,
    })
  ).toBeVisible()

  let toggle = page.getByLabel("Enable Git/worktree automation after successful runs")
  await expect(toggle).toBeVisible()
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(
    gitSettings.getByText(/Enabling Git automation allows merging session branches/)
  ).toBeVisible()
  expect(writes).toEqual([])

  await page.getByRole("button", { name: "Cancel" }).click()
  expect(writes).toEqual([])
  await toggle.click()
  await page.getByRole("button", { name: "Confirm enable" }).click()
  await expect(page.getByRole("status")).toHaveText("Git automation enabled for this project.")
  await expect(toggle).toBeChecked()
  expect(writes).toEqual([{ projectId: PROJECT_A.id, enabled: true }])

  await page.getByRole("button", { name: "Choose another project" }).click()
  await expect(page.getByRole("heading", { name: "Choose a project" })).toBeVisible()
  await page.getByRole("button", { name: /Project B/ }).click()
  await page.goto("/settings")
  gitSettings = page
    .locator("section.panel")
    .filter({ has: page.getByRole("heading", { name: "Git automation" }) })
  await expect(gitSettings.getByText(PROJECT_B.name)).toBeVisible()
  await expect(
    gitSettings.getByText("Applies only to this project: Project B (/workspace/project-b)", {
      exact: true,
    })
  ).toBeVisible()
  toggle = page.getByLabel("Enable Git/worktree automation after successful runs")
  await expect(toggle).toBeVisible()
  await expect(toggle).not.toBeChecked()
  expect(enabledByProject.get(PROJECT_B.id)).toBe(false)

  await page.getByRole("button", { name: "Choose another project" }).click()
  await expect(page.getByRole("heading", { name: "Choose a project" })).toBeVisible()
  await page.getByRole("button", { name: /Project A/ }).click()
  await page.goto("/settings")
  toggle = page.getByLabel("Enable Git/worktree automation after successful runs")
  await expect(toggle).toBeChecked()
  expect(enabledByProject.get(PROJECT_A.id)).toBe(true)
  expect(enabledByProject.get(PROJECT_B.id)).toBe(false)
  expect(writes).toEqual([{ projectId: PROJECT_A.id, enabled: true }])
})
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
  await mockProjectGitSettings(page, PROJECT_A)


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
