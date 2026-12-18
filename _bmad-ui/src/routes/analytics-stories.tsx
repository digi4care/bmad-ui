import { createRoute, lazyRouteComponent } from "@tanstack/react-router"

import { analyticsLayoutRoute } from "./analytics"

export const analyticsStoriesRoute = createRoute({
  getParentRoute: () => analyticsLayoutRoute,
  path: "stories",
  component: lazyRouteComponent(() => import("./analytics-stories.page"), "AnalyticsStoriesPage"),
})
