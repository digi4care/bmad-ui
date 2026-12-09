import type { EpicDetailResponse } from "../types"

export function selectStoriesToPlan(
  plannedStories: string[] | undefined,
  stories: EpicDetailResponse["stories"]
): string[] {
  const existingIds = new Set(stories.map((story) => story.id))
  const selectedIds = new Set<string>()
  const selected: string[] = []

  for (const id of plannedStories ?? []) {
    if (!existingIds.has(id) && !selectedIds.has(id)) {
      selectedIds.add(id)
      selected.push(id)
    }
  }

  for (const story of stories) {
    if (
      story.status !== "done" &&
      story.steps["bmad-create-story"] === "not-started" &&
      !selectedIds.has(story.id)
    ) {
      selectedIds.add(story.id)
      selected.push(story.id)
    }
  }

  return selected
}
