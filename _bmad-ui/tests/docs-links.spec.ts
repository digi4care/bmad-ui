import { expect, test } from "@playwright/test"

const DOCS_BY_ID = {
  DEVELOPMENT: {
    doc: {
      id: "DEVELOPMENT",
      name: "Development Guide",
      path: "DEVELOPMENT.md",
      description: "",
    },
    content: [
      "# Development Guide",
      "[Deployment guide](DEPLOYMENT.md)",
      "[Troubleshooting guide](docs/troubleshooting.md)",
      "[Deployment failures](docs/troubleshooting.md#deployment-failures)",
      "[External guide](https://example.com/guide)",
      "[Project contributions](.github/CONTRIBUTING.md)",
      "[Setup section](#setup)",
      "## Setup",
    ].join("\n\n"),
  },
  DEPLOYMENT: {
    doc: {
      id: "DEPLOYMENT",
      name: "Deployment Guide",
      path: "DEPLOYMENT.md",
      description: "",
    },
    content: "# Deployment Guide",
  },
  "docs--troubleshooting": {
    doc: {
      id: "docs--troubleshooting",
      name: "Troubleshooting Guide",
      path: "docs/troubleshooting.md",
      description: "",
    },
    content: [
      "# Troubleshooting Guide",
      ...Array.from(
        { length: 25 },
        (_, index) => `Paragraph ${index + 1} above the target heading.`
      ),
      "## Deployment Failures",
      "## use_client",
      "Troubleshooting for use_client.",
    ].join("\n\n"),
  },
}

test("relative guide links map safely and cross-document fragments scroll to their heading", async ({
  page,
}) => {
  await page.route("**/api/docs", async (route) => {
    await route.fulfill({
      json: {
        docs: Object.values(DOCS_BY_ID).map(({ doc }) => doc),
        tree: [],
      },
    })
  })

  await page.route("**/api/docs/**", async (route) => {
    const docId = new URL(route.request().url()).pathname.split("/").at(-1) ?? ""
    const doc = DOCS_BY_ID[docId as keyof typeof DOCS_BY_ID]

    if (!doc) {
      await route.fulfill({ status: 404, json: { error: "document not found" } })
      return
    }

    await route.fulfill({ json: doc })
  })

  await page.goto("/docs/DEVELOPMENT")

  await expect(page.getByRole("link", { name: "External guide" })).toHaveAttribute(
    "href",
    "https://example.com/guide"
  )
  await expect(page.getByRole("link", { name: "Setup section" })).toHaveAttribute("href", "#setup")
  await expect(page.getByRole("link", { name: "Project contributions" })).toHaveAttribute(
    "href",
    "https://github.com/digi4care/bmad-ui/blob/main/.github/CONTRIBUTING.md"
  )

  await page.getByRole("link", { name: "Deployment guide" }).click()
  await expect(page).toHaveURL(/\/docs\/DEPLOYMENT$/)
  await expect(
    page.locator(".doc-prose").getByRole("heading", { name: "Deployment Guide" })
  ).toBeVisible()

  await page.goto("/docs/DEVELOPMENT")
  await page.getByRole("link", { name: "Deployment failures" }).click()
  await expect(page).toHaveURL(/\/docs\/docs--troubleshooting#deployment-failures$/)
  const targetHeading = page
    .locator(".doc-prose")
    .getByRole("heading", { name: "Deployment Failures" })
  await expect(targetHeading).toBeInViewport()
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0)

  await page.goto("/docs/DEVELOPMENT")
  await page.getByRole("link", { name: "Troubleshooting guide" }).click()
  await expect(page).toHaveURL(/\/docs\/docs--troubleshooting$/)
  await expect(
    page.locator(".doc-prose").getByRole("heading", { name: "Troubleshooting Guide" })
  ).toBeVisible()
  await page.goto("/docs/docs--troubleshooting#use_client")
  const underscoreHeading = page.locator(".doc-prose").getByRole("heading", { name: "use_client" })
  await expect(underscoreHeading).toBeInViewport()
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0)
})
