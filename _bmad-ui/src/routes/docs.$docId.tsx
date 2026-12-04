import { useQuery } from "@tanstack/react-query"
import { createRoute, Link, useParams } from "@tanstack/react-router"
import { marked, Renderer } from "marked"
import { useEffect } from "react"
import type { DocDetailResponse, DocsListResponse } from "../lib/docs-catalog"
import { resolveDocLinkHref } from "../lib/docs-catalog"
import { PageSkeleton, QueryErrorState } from "../lib/loading-states"
import { apiUrl } from "../lib/mode"
import { rootRoute } from "./__root"

function createDocsRenderer(docPath: string, catalogPaths: readonly string[]): Renderer {
  const renderer = new Renderer()
  const defaultLink = renderer.link
  const defaultHeading = renderer.heading
  const headingIds = new Map<string, number>()

  renderer.link = function (token) {
    const mapped = resolveDocLinkHref(docPath, token.href, catalogPaths)
    return defaultLink.call(this, mapped === null ? token : { ...token, href: mapped })
  }
  renderer.heading = function (token) {
    const slug = token.text
      .toLowerCase()
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/(^|[^\p{L}\p{N}])(_+)(\S(?:.*?\S)?)\2(?=$|[^\p{L}\p{N}])/gu, "$1$3")
      .replace(/[`*~]/g, "")
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .trim()
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
    const count = headingIds.get(slug) ?? 0
    headingIds.set(slug, count + 1)
    const id = count === 0 ? slug : `${slug}-${count}`
    return defaultHeading.call(this, token).replace(/^<h(\d)(?=[ >])/, `<h$1 id="${id}"`)
  }
  return renderer
}

function DocDetailPage() {
  const { docId } = useParams({ from: "/docs/$docId" as const })

  const {
    data: catalog,
    isLoading: isCatalogLoading,
    error: catalogError,
    refetch: refetchCatalog,
  } = useQuery<DocsListResponse>({
    queryKey: ["docs-list"],
    queryFn: async () => {
      const response = await fetch(apiUrl("/api/docs"))
      if (!response.ok) throw new Error(`Failed to load document catalog: ${response.status}`)
      return (await response.json()) as DocsListResponse
    },
  })

  const { data, isLoading, error, refetch } = useQuery<DocDetailResponse>({
    queryKey: ["doc-content", docId],
    queryFn: async () => {
      const response = await fetch(apiUrl(`/api/docs/${encodeURIComponent(docId)}`))
      if (!response.ok) {
        throw new Error(`Failed to load document: ${response.status}`)
      }
      return (await response.json()) as DocDetailResponse
    },
  })

  const docPath = data?.doc.path
  useEffect(() => {
    if (!catalog || !docPath || !data?.content || !window.location.hash) return
    const id = decodeURIComponent(window.location.hash.slice(1))
    document.getElementById(id)?.scrollIntoView()
  }, [catalog, docPath, data?.content])
  if (isLoading || isCatalogLoading) {
    return <PageSkeleton />
  }

  if (error) {
    const isNotFound = String(error).includes("404")
    if (isNotFound) {
      return (
        <main className="screen">
          <section className="panel reveal">
            <Link className="epic-back-link" to="/docs">
              ← Back to Docs
            </Link>
            <h1 className="text-2xl font-bold mt-4 mb-2" style={{ color: "var(--text)" }}>
              Document not found
            </h1>
            <p className="subtitle">No document matches the ID: {docId}</p>
          </section>
        </main>
      )
    }
    return <QueryErrorState message={String(error)} onRetry={refetch} />
  }
  if (catalogError) {
    return <QueryErrorState message={String(catalogError)} onRetry={refetchCatalog} />
  }
  if (!catalog) {
    return <PageSkeleton />
  }

  const doc = data?.doc
  const htmlContent = data?.content
    ? String(
        marked.parse(data.content, {
          renderer: createDocsRenderer(
            doc?.path ?? "",
            catalog.docs.map((catalogDoc) => catalogDoc.path)
          ),
        })
      )
    : ""

  return (
    <main className="screen">
      <section className="panel reveal" style={{ padding: "2rem 2.5rem" }}>
        <Link className="epic-back-link" to="/docs">
          ← Back to Docs
        </Link>
        <p className="eyebrow mt-4">Documentation</p>
        <h1 className="text-2xl font-bold mb-2" style={{ color: "var(--text)" }}>
          {doc?.name ?? docId}
        </h1>
        {doc?.path ? (
          <p className="mb-6 text-xs text-(--muted) opacity-60 font-mono">{doc.path}</p>
        ) : null}
        <div
          className="doc-prose"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: rendering trusted local markdown files
          dangerouslySetInnerHTML={{ __html: htmlContent }}
        />
      </section>
    </main>
  )
}

export const docDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/docs/$docId",
  component: DocDetailPage,
})
