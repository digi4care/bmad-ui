import { createRoute, Link, Outlet, useRouterState } from "@tanstack/react-router"

import { rootRoute } from "./__root"

const ANALYTICS_TABS = [
  { label: "Overview", to: "/analytics" },
  { label: "Epics", to: "/analytics/epics", detailPrefix: "/analytics/epic" },
  { label: "Stories", to: "/analytics/stories", detailPrefix: "/analytics/story" },
  { label: "Sessions", to: "/analytics/sessions" },
  { label: "Models", to: "/analytics/models", detailPrefix: "/analytics/model" },
  { label: "Quality", to: "/analytics/quality" },
] as const

function isAnalyticsTabActive(pathname: string, tab: (typeof ANALYTICS_TABS)[number]): boolean {
  const normalizedPathname = pathname.replace(/\/+$/, "") || "/"

  if (tab.to === "/analytics") {
    return normalizedPathname === "/analytics"
  }

  if (normalizedPathname === tab.to || normalizedPathname.startsWith(`${tab.to}/`)) {
    return true
  }

  if ("detailPrefix" in tab) {
    return (
      normalizedPathname === tab.detailPrefix ||
      normalizedPathname.startsWith(`${tab.detailPrefix}/`)
    )
  }

  return false
}

function AnalyticsLayoutPage() {
  const pathname = useRouterState({ select: (s) => s.location.pathname })

  return (
    <>
      <nav className="sub-nav reveal">
        {ANALYTICS_TABS.map((tab) => {
          const isActive = isAnalyticsTabActive(pathname, tab)
          return (
            <Link
              key={tab.to}
              to={tab.to}
              className={`sub-nav-tab${isActive ? " active" : ""}`}
              aria-current={isActive ? "page" : undefined}
              activeOptions={{ exact: true }}
              activeProps={{}}
            >
              {tab.label}
            </Link>
          )
        })}
      </nav>
      <Outlet />
    </>
  )
}

export const analyticsLayoutRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "analytics",
  component: AnalyticsLayoutPage,
})
