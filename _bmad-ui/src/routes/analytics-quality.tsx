import { createRoute, lazyRouteComponent } from "@tanstack/react-router"

import { analyticsLayoutRoute } from "./analytics"

export const analyticsQualityRoute = createRoute({
  getParentRoute: () => analyticsLayoutRoute,
  path: "quality",
  component: lazyRouteComponent(() => import("./analytics-quality.page"), "AnalyticsQualityPage"),
})
