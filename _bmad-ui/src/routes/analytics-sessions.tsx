import { createRoute, lazyRouteComponent } from "@tanstack/react-router"

import { analyticsLayoutRoute } from "./analytics"

export const analyticsSessionsRoute = createRoute({
  getParentRoute: () => analyticsLayoutRoute,
  path: "sessions",
  component: lazyRouteComponent(() => import("./analytics-sessions.page"), "AnalyticsSessionsPage"),
})
