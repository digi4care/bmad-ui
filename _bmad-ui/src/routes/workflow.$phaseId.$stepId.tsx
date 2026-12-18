import { createRoute, lazyRouteComponent } from "@tanstack/react-router"

import { workflowLayoutRoute } from "./workflow"

export const workflowStepDetailRoute = createRoute({
  getParentRoute: () => workflowLayoutRoute,
  path: "$phaseId/$stepId",
  component: lazyRouteComponent(
    () => import("./workflow.$phaseId.$stepId.page"),
    "WorkflowStepDetailPage"
  ),
})
