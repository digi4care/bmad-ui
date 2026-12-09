import { expect, test } from "@playwright/test"
import analyticsFixture from "./fixtures/analytics-with-sessions.json" with { type: "json" }
import globalProjectsFixture from "./fixtures/global-app-projects.json" with { type: "json" }
import overviewFixture from "./fixtures/overview-known-counts.json" with { type: "json" }
import { abortRoute, mockApi } from "./helpers/mock-api"

test("activating a recent project opens the global workspace @global-app", async ({ page }) => {
	const activationRequests: Array<{
		method: string
		body: string
		csrfToken: string | undefined
	}> = []

	await page.route("**/api/browser-session", async (route) => {
		await route.fulfill({ json: { csrfToken: "fixture-csrf-token" } })
	})
	await mockApi(page, "**/api/projects", globalProjectsFixture.initial)
	await page.route("**/api/projects/activate", async (route) => {
		const request = route.request()
		activationRequests.push({
			method: request.method(),
			body: request.postData() ?? "",
			csrfToken: request.headers()["x-csrf-token"],
		})
		await route.fulfill({ json: globalProjectsFixture.afterActivation })
	})
	await mockApi(page, "**/api/overview", overviewFixture)
	await mockApi(page, "**/api/analytics", analyticsFixture)
	await abortRoute(page, "**/api/events/**")

	await page.goto("/")

	await expect(page.getByRole("heading", { name: "Choose a project" })).toBeVisible()
	await page.getByRole("button", { name: /Project One/ }).click()

	await expect(page.locator(".sidebar-project")).toContainText("Project One")
	await expect(page.getByRole("heading", { name: "At a Glance" })).toBeVisible()
	expect(activationRequests).toEqual([
		{
			method: "POST",
			body: JSON.stringify({ id: "project-1" }),
			csrfToken: "fixture-csrf-token",
		},
	])
})
