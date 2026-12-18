import { createRoute, lazyRouteComponent } from "@tanstack/react-router"

import { rootRoute } from "./__root"

type PrepareStorySearch = {
  skill: "bmad-create-story" | "bmad-dev-story"
  epicId: string
}

export const prepareStoryRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/prepare-story/$storyId",
  component: lazyRouteComponent(() => import("./prepare-story.$storyId.page"), "PrepareStoryPage"),
  validateSearch: (search: Record<string, unknown>): PrepareStorySearch => ({
    skill: (search.skill as PrepareStorySearch["skill"]) ?? "bmad-create-story",
    epicId: (search.epicId as string) ?? "",
  }),
})
