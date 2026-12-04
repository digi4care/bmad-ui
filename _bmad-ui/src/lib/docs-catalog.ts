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
 * Map a relative Markdown link to a catalog route or its repository source.
 * The supplied paths are the current docs catalog, so non-catalog files never
 * become in-app routes that are guaranteed to 404.
 */
export function resolveDocLinkHref(
  docPath: string,
  href: string,
  catalogPaths: readonly string[] = []
): string | null {
  if (!href || href.startsWith("#") || href.startsWith("/")) return null
  if (EXTERNAL_SCHEME_REGEX.test(href)) return null

  const targetMatch = /^([^?#]*)([?#][\s\S]*)?$/.exec(href)
  const target = targetMatch?.[1] ?? ""
  const suffix = targetMatch?.[2] ?? ""
  let decodedTarget: string
  try {
    decodedTarget = decodeURIComponent(target)
  } catch {
    return null
  }
  if (!decodedTarget.toLowerCase().endsWith(".md")) return null

  // Resolve decoded path segments against the directory of the current doc.
  const baseDir = docPath.includes("/") ? docPath.slice(0, docPath.lastIndexOf("/")) : ""
  const segments = baseDir ? baseDir.split("/") : []
  for (const segment of decodedTarget.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      if (segments.length === 0) return null
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  const repoPath = segments.join("/")
  if (!repoPath) return null

  if (!catalogPaths.includes(repoPath)) {
    const encodedPath = repoPath.split("/").map(encodeURIComponent).join("/")
    return `https://github.com/digi4care/bmad-ui/blob/main/${encodedPath}${suffix}`
  }

  const id = repoPath.replace(/\.md$/i, "").replaceAll("/", "--")
  return `/docs/${encodeURIComponent(id)}${suffix}`
}
