import { createRoute, lazyRouteComponent } from "@tanstack/react-router"

import { analyticsLayoutRoute } from "./analytics"

export const analyticsModelsRoute = createRoute({
  getParentRoute: () => analyticsLayoutRoute,
  path: "models",
  component: lazyRouteComponent(() => import("./analytics-models.page"), "AnalyticsModelsPage"),
})
