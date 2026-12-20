import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import qualityFixture from "./fixtures/analytics-quality-unavailable-rates.json" with {
	type: "json",
};
import { mockApi } from "./helpers/mock-api";

function captureConsoleErrors(page: Page): string[] {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	return errors;
}

const ACTIVE_PROJECT = {
	id: "/workspace/quality-rate",
	name: "Quality Rate",
	path: "/workspace/quality-rate",
};

test.beforeEach(async ({ page }) => {
	await page.route("**/api/browser-session", async (route) => {
		await route.fulfill({ json: { csrfToken: "test-csrf-token" } });
	});
	await page.route("**/api/projects", async (route) => {
		await route.fulfill({
			json: { activeProject: ACTIVE_PROJECT, recentProjects: [ACTIVE_PROJECT] },
		});
	});
});

test.describe("Analytics quality page — rate presentation", () => {
	test("renders Unavailable for all rates when there are no known outcomes", async ({ page }) => {
		const errors = captureConsoleErrors(page);
		await mockApi(page, "**/api/analytics", qualityFixture);

		await page.goto("/analytics/quality");

		await expect(page.getByText("Total Sessions")).toBeVisible();
		await expect(page.getByText("2")).toBeVisible();
		const rateCards = page.locator(".stat-card", { hasText: /Rate/ });
		await expect(rateCards).toHaveCount(3);
		for (const card of await rateCards.all()) {
			await expect(card).toContainText("Unavailable");
		}
		expect(errors).toHaveLength(0);
	});
});

test.describe("Analytics quality page — unknown outcome matrix", () => {
	test("does not show 0% or best model for unknown-only matrix cells", async ({ page }) => {
		const errors = captureConsoleErrors(page);
		await mockApi(page, "**/api/analytics", qualityFixture);

		await page.goto("/analytics/quality");

		await expect(page.getByText("0%")).toHaveCount(0);
		await expect(page.getByText("Insufficient data").first()).toBeVisible();
		expect(errors).toHaveLength(0);
	});
});
