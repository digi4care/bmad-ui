import { createRoute, lazyRouteComponent } from "@tanstack/react-router"

import { analyticsLayoutRoute } from "./analytics"

export const analyticsDashboardRoute = createRoute({
  getParentRoute: () => analyticsLayoutRoute,
  path: "/",
  component: lazyRouteComponent(
    () => import("./analytics-dashboard.page"),
    "AnalyticsDashboardPage"
  ),
})
