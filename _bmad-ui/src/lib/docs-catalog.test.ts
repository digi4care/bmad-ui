import { describe, expect, it } from "vite-plus/test"

import { resolveDocLinkHref } from "./docs-catalog"

describe("resolveDocLinkHref", () => {
  it("matches URL-encoded paths against catalog entries", () => {
    expect(
      resolveDocLinkHref("docs/index.md", "User%20Guide.md#overview", ["docs/User Guide.md"])
    ).toBe("/docs/docs--User%20Guide#overview")
  })

  it("encodes non-catalog paths only once in repository URLs", () => {
    expect(resolveDocLinkHref("docs/index.md", "../.github/CONTRIBUTING%20GUIDE.md", [])).toBe(
      "https://github.com/digi4care/bmad-ui/blob/main/.github/CONTRIBUTING%20GUIDE.md"
    )
  })
  it("rejects encoded traversal above the repository root", () => {
    expect(resolveDocLinkHref("docs/index.md", "%2e%2e/%2e%2e/secret.md", [])).toBeNull()
  })
})
