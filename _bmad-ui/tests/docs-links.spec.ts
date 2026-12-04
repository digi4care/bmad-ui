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
      "[External guide](https://example.com/guide)",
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
    content: "# Troubleshooting Guide",
  },
}

test("relative guide links navigate to docs routes without changing external or hash links", async ({
  page,
}) => {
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
    "https://example.com/guide",
  )
  await expect(page.getByRole("link", { name: "Setup section" })).toHaveAttribute(
    "href",
    "#setup",
  )

  await page.getByRole("link", { name: "Deployment guide" }).click()
  await expect(page).toHaveURL(/\/docs\/DEPLOYMENT$/)
  await expect(page.locator(".doc-prose").getByRole("heading", { name: "Deployment Guide" })).toBeVisible()

  await page.goto("/docs/DEVELOPMENT")
  await page.getByRole("link", { name: "Troubleshooting guide" }).click()
  await expect(page).toHaveURL(/\/docs\/docs--troubleshooting$/)
  await expect(
    page.locator(".doc-prose").getByRole("heading", { name: "Troubleshooting Guide" }),
  ).toBeVisible()
})
