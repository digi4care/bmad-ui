import { createRoute, lazyRouteComponent } from "@tanstack/react-router"

import { rootRoute } from "./__root"

export const docDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/docs/$docId",
  component: lazyRouteComponent(() => import("./docs.$docId.page"), "DocDetailPage"),
})
