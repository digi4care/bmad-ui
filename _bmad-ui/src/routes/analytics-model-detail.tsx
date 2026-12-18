import { createRoute, lazyRouteComponent } from "@tanstack/react-router"

import { analyticsLayoutRoute } from "./analytics"

export const analyticsModelDetailRoute = createRoute({
  getParentRoute: () => analyticsLayoutRoute,
  path: "model/$modelId",
  component: lazyRouteComponent(
    () => import("./analytics-model-detail.page"),
    "AnalyticsModelDetailPage"
  ),
})
