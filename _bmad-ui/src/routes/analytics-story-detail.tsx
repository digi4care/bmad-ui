import { createRoute, lazyRouteComponent } from "@tanstack/react-router"

import { analyticsLayoutRoute } from "./analytics"

export const analyticsStoryDetailRoute = createRoute({
  getParentRoute: () => analyticsLayoutRoute,
  path: "story/$storyId",
  component: lazyRouteComponent(
    () => import("./analytics-story-detail.page"),
    "AnalyticsStoryDetailPage"
  ),
})
