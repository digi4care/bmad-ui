import { createRoute, lazyRouteComponent } from "@tanstack/react-router"

import { analyticsLayoutRoute } from "./analytics"

export const analyticsEpicDetailRoute = createRoute({
  getParentRoute: () => analyticsLayoutRoute,
  path: "epic/$epicId",
  component: lazyRouteComponent(
    () => import("./analytics-epic-detail.page"),
    "AnalyticsEpicDetailPage"
  ),
})
