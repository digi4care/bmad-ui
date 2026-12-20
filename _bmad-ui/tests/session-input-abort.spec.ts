import type { Page } from "@playwright/test"
import { expect, test } from "@playwright/test"
import sessionRunningFixture from "./fixtures/session-running.json" with { type: "json" }
import sessionWithLogsFixture from "./fixtures/session-with-logs.json" with { type: "json" }
import { mockApi } from "./helpers/mock-api"

const ACTIVE_PROJECT = {
	id: "/workspace/session-input-abort",
	name: "Session Input Abort",
	path: "/workspace/session-input-abort",
}

async function setupGlobalProjectContext(page: Page): Promise<void> {
	await page.route("**/api/browser-session", async (route) => {
		await route.fulfill({ json: { csrfToken: "test-csrf-token" } })
	})
	await page.route("**/api/projects", async (route) => {
		await route.fulfill({
			json: { activeProject: ACTIVE_PROJECT, recentProjects: [ACTIVE_PROJECT] },
		})
	})
}

test.describe("Session page — input", () => {
	test("submitting a follow-up message POSTs JSON and clears the field", async ({ page }) => {
		const errors: string[] = []
		page.on("pageerror", (error) => errors.push(error.message))

		const { session } = sessionWithLogsFixture
		await setupGlobalProjectContext(page)
		await mockApi(page, `**/api/session/${session.id}`, sessionWithLogsFixture)

		await page.route(`**/api/session/${session.id}/input`, async (route) => {
			await route.fulfill({ json: { status: "sent" } })
		})

		await page.goto(`/session/${session.id}`)

		const textarea = page.locator("textarea")
		await expect(textarea).toBeVisible()
		await textarea.fill("hello from e2e")
		const requestPromise = page.waitForRequest(`**/api/session/${session.id}/input`)
		await page.locator('button[title="Send message"]').click()
		const request = await requestPromise

		expect(request.method()).toBe("POST")
		expect(JSON.parse(request.postData() ?? "")).toEqual({ message: "hello from e2e" })
		await expect(textarea).toHaveValue("")
		expect(errors).toHaveLength(0)
	})
})

test.describe("Session page — abort", () => {
	test("a failed abort surfaces the error to the user", async ({ page }) => {
		const errors: string[] = []
		page.on("pageerror", (error) => errors.push(error.message))

		const { session } = sessionRunningFixture
		await setupGlobalProjectContext(page)
		await mockApi(page, `**/api/session/${session.id}`, sessionRunningFixture)

		let abortCalled = false
		await page.route(`**/api/session/${session.id}/abort`, async (route) => {
			abortCalled = true
			expect(route.request().method()).toBe("POST")
			await route.fulfill({ status: 502, body: "bad gateway" })
		})

		await page.goto(`/session/${session.id}`)

		const abortButton = page.getByRole("button", { name: "Abort session" })
		await expect(abortButton).toBeVisible()
		await abortButton.click()

		await expect(page.locator(".chat-error")).toContainText("session abort failed: 502")
		expect(abortCalled).toBe(true)
		expect(errors).toHaveLength(0)
	})
})
