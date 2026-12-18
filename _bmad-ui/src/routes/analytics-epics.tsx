import { createRoute, lazyRouteComponent } from "@tanstack/react-router"

import { analyticsLayoutRoute } from "./analytics"

export const analyticsEpicsRoute = createRoute({
  getParentRoute: () => analyticsLayoutRoute,
  path: "epics",
  component: lazyRouteComponent(() => import("./analytics-epics.page"), "AnalyticsEpicsPage"),
})
