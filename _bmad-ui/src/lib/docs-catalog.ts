export type DocEntry = {
  id: string
  name: string
  path: string
  description: string
}

export type DocTreeNode = {
  name: string
  type: "file" | "folder"
  doc?: DocEntry
  children?: DocTreeNode[]
}

export type DocsListResponse = {
  docs: DocEntry[]
  tree: DocTreeNode[]
}

export type DocDetailResponse = {
  doc: DocEntry
  content: string
}

const EXTERNAL_SCHEME_REGEX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/

/**
 * Map a link inside a rendered doc to its in-app docs route.
 *
 * Relative Markdown file links resolve against the current doc's repo-relative
 * path and map to the catalog ID (`README.md` → `README`,
 * `docs/troubleshooting.md` → `docs--troubleshooting`), mirroring
 * `_bmad-ui/scripts/server/routes/docs.ts`. Query strings and fragments are
 * preserved. Returns null for links that must stay untouched: external
 * schemes, protocol-relative URLs, same-page fragments, root-absolute paths,
 * and non-Markdown targets.
 */
export function resolveDocLinkHref(docPath: string, href: string): string | null {
  if (!href || href.startsWith("#") || href.startsWith("/")) return null
  if (EXTERNAL_SCHEME_REGEX.test(href)) return null

  const targetMatch = /^([^?#]*)([?#][\s\S]*)?$/.exec(href)
  const target = targetMatch?.[1] ?? ""
  const suffix = targetMatch?.[2] ?? ""
  if (!target.toLowerCase().endsWith(".md")) return null

  // Resolve the target against the directory of the current doc.
  const baseDir = docPath.includes("/") ? docPath.slice(0, docPath.lastIndexOf("/")) : ""
  const segments = baseDir ? baseDir.split("/") : []
  for (const segment of target.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  const repoPath = segments.join("/")
  if (!repoPath) return null

  const id = repoPath.replace(/\.md$/i, "").replaceAll("/", "--")
  return `/docs/${encodeURIComponent(id)}${suffix}`
}
