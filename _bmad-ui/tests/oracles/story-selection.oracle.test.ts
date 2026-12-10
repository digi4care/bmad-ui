/*
This file carries two independent laws for `selectStoriesToPlan`, both checked on its returned IDs. It owns `src/lib/story-selection.ts#selectStoriesToPlan`.

```ts
selectStoriesToPlan(["7-6-"], []) // → ["7-6-"]: one untracked planned ID
selectStoriesToPlan([], [{ id: "7-3-", status: "backlog", steps: { "bmad-create-story": "not-started" } }]) // → ["7-3-"]: a tracked, non-done story whose creation step is not started
selectStoriesToPlan(["7-1-"], [{ id: "7-1-", status: "done", steps: { "bmad-create-story": "not-started" } }]) // → []: done always excludes the tracked story
selectStoriesToPlan(["7-6-", "7-6-"], []) // → ["7-6-"]: repeated planned IDs contribute one result
```

Why does planned `7-1-` disappear when the tracked `7-1-` story is done but its `bmad-create-story` step is still not-started? A tracked ID is not untracked, and done status disqualifies the tracked story regardless of that step.

The selection-membership law checks that every eligible ID appears exactly once and no other ID appears. Its domain requires unique IDs in the tracked story list; planned IDs may repeat or overlap tracked IDs. The separate uniqueness law only checks that no returned ID appears twice. It permits repeated tracked rows, including conflicting records, and makes no judgment about which record is eligible.

For every legal plan in the selection-membership domain, the returned IDs are exactly one copy of each untracked planned ID and each tracked non-done story ID whose `bmad-create-story` step is `not-started`. In particular, a done tracked story is excluded even when its creation step is not-started. Decision by Chris Engelhard (GitHub digi4care), 2026-12-09: select the untracked planned IDs and tracked non-done stories whose `bmad-create-story` step is `not-started`, with each story ID selected at most once; `done` always excludes a story.

The selection model judges each distinct input ID by its sources: it is selected when it is planned and has no tracked record, or when its unique tracked record is non-done with a not-started creation step. Its generated histories vary planned IDs, unique tracked IDs, all story statuses, and all creation-step states; constructed histories guarantee untracked-planned, tracked-eligible, done-plus-not-started, duplicate-ID, and empty plans. The driver calls the public selector and records its returned IDs. The check sorts that observation before comparison, leaving order open while preserving multiplicity, so omissions, extras, and duplicate results remain visible.

Both laws cover only the pure selector, not the UI count, POST behavior, or server parser. Each input list is bounded to eight entries and IDs to nonempty strings of at most 16 UTF-16 code units. The membership law's tracked list is canonical with unique IDs; repeated planned IDs and planned/tracked overlaps are covered, but conflicting duplicate tracked records are outside that law's domain. The uniqueness law imposes no tracked-ID uniqueness or status/step agreement and checks no eligibility or membership rule. Other workflow-step values do not affect the selection contract.
*/
import fc from "fast-check"
import { differs, oracleProperty, pass } from "@tanstack/oracles"
import type { EpicDetailResponse, StoryStatus, WorkflowStepState } from "../../src/types"
import { selectStoriesToPlan } from "../../src/lib/story-selection"

type Story = EpicDetailResponse["stories"][number]
type Plan = {
  plannedStories: string[] | undefined
  stories: EpicDetailResponse["stories"]
}

const selectionLaw = "selected set contains each eligible ID exactly once"
const uniquenessLaw = "returned IDs contain no duplicate story ID"
const untrackedId = "untracked"
const eligibleId = "eligible"
const doneId = "done"
const repeatedPlannedId = "planned"
const repeatedTrackedId = "tracked"

const idArbitrary = fc.string({ minLength: 1, maxLength: 16 })
const storyArbitrary = fc.record({
  id: idArbitrary,
  status: fc.constantFrom<StoryStatus>("backlog", "ready-for-dev", "in-progress", "review", "done"),
  steps: fc.record({
    "bmad-create-story": fc.constantFrom<WorkflowStepState>("not-started", "running", "completed", "failed"),
    "bmad-dev-story": fc.constant<WorkflowStepState>("not-started"),
    "bmad-code-review": fc.constant<WorkflowStepState>("not-started"),
  }),
})

// Membership is modeled only for a canonical tracked list with unique IDs; planned IDs may repeat or overlap it.
const histories = fc.record({
  plannedStories: fc.option(fc.array(idArbitrary, { maxLength: 8 }), { nil: undefined }),
  stories: fc.uniqueArray(storyArbitrary, { maxLength: 8, selector: (story) => story.id }),
})

function story(id: string, status: StoryStatus, createStoryStep: WorkflowStepState): Story {
  return {
    id,
    status,
    steps: {
      "bmad-create-story": createStoryStep,
      "bmad-dev-story": "not-started",
      "bmad-code-review": "not-started",
    },
  }
}

// This reference judges each distinct ID by its sources rather than reproducing the selector's assembly.
function model(plan: Plan): string[] {
  const planned = plan.plannedStories ?? []
  const ids = new Set([...planned, ...plan.stories.map(({ id }) => id)])

  return [...ids]
    .filter((id) => {
      const tracked = plan.stories.filter((candidate) => candidate.id === id)
      if (tracked.length === 0) return planned.includes(id)
      return tracked.some(
        (candidate) =>
          candidate.status !== "done" &&
          candidate.steps["bmad-create-story"] === "not-started",
      )
    })
    .sort()
}

function reached(plan: Plan): Iterable<string> {
  const planned = plan.plannedStories ?? []
  const trackedIds = new Set(plan.stories.map(({ id }) => id))
  const allIds = [...planned, ...plan.stories.map(({ id }) => id)]
  const states: string[] = []

  if (planned.some((id) => !trackedIds.has(id))) states.push("untracked-planned")
  if (
    plan.stories.some(
      (candidate) =>
        candidate.status !== "done" &&
        candidate.steps["bmad-create-story"] === "not-started",
    )
  ) {
    states.push("tracked-eligible")
  }
  if (
    plan.stories.some(
      (candidate) =>
        candidate.status === "done" &&
        candidate.steps["bmad-create-story"] === "not-started",
    )
  ) {
    states.push("done-not-started")
  }
  if (new Set(allIds).size < allIds.length) states.push("duplicate-id")
  if (planned.length === 0 && plan.stories.length === 0) states.push("empty")
  return states
}

oracleProperty<Plan, string[]>({
  id: "story-selection/selected-set",
  owns: ["src/lib/story-selection.ts#selectStoriesToPlan"],
  law: {
    statement:
      "For every plan whose tracked list has unique IDs, the selector returns exactly one occurrence of each untracked planned ID and each tracked non-done story ID whose bmad-create-story step is not-started, and no other IDs.",
    authority:
      "Decision by Chris Engelhard (GitHub digi4care), 2026-12-09: select the untracked planned IDs and tracked non-done stories whose bmad-create-story step is not-started, with each story ID selected at most once; done always excludes a story.",
    limits:
      "This covers only the pure selector over planned and tracked lists of at most eight entries and nonempty string IDs of at most 16 UTF-16 code units. Planned IDs may repeat or overlap tracked IDs, but tracked IDs are unique in this law. It does not establish UI counts, POST behavior, parser output, input ordering, or behavior for conflicting duplicate tracked records.",
  },
  histories: {
    arbitrary: histories,
    runs: 100,
    fixedSeeds: [1776],
    states: [
      "untracked-planned",
      "tracked-eligible",
      "done-not-started",
      "duplicate-id",
      "empty",
    ],
    constructed: [
      {
        name: "untracked-planned",
        enters: ["untracked-planned"],
        build: (base: Plan): Plan => ({
          plannedStories: [
            ...(base.plannedStories ?? []).filter((id) => id !== untrackedId).slice(0, 7),
            untrackedId,
          ],
          stories: base.stories.filter(({ id }) => id !== untrackedId).slice(0, 7),
        }),
      },
      {
        name: "tracked-eligible",
        enters: ["tracked-eligible"],
        build: (base: Plan): Plan => ({
          plannedStories: (base.plannedStories ?? []).filter((id) => id !== eligibleId),
          stories: [
            ...base.stories.filter(({ id }) => id !== eligibleId).slice(0, 7),
            story(eligibleId, "backlog", "not-started"),
          ],
        }),
      },
      {
        name: "done-not-started",
        enters: ["done-not-started"],
        build: (base: Plan): Plan => ({
          plannedStories: [
            ...(base.plannedStories ?? []).filter((id) => id !== doneId).slice(0, 7),
            doneId,
          ],
          stories: [
            ...base.stories.filter(({ id }) => id !== doneId).slice(0, 7),
            story(doneId, "done", "not-started"),
          ],
        }),
      },
      {
        name: "duplicate-id",
        enters: ["duplicate-id"],
        build: (base: Plan): Plan => ({
          plannedStories: [
            ...(base.plannedStories ?? []).filter(
              (id) => id !== repeatedPlannedId && id !== repeatedTrackedId,
            ).slice(0, 4),
            repeatedPlannedId,
            repeatedPlannedId,
            repeatedTrackedId,
            repeatedTrackedId,
          ],
          stories: [
            ...base.stories.filter(
              ({ id }) => id !== repeatedPlannedId && id !== repeatedTrackedId,
            ).slice(0, 7),
            story(repeatedTrackedId, "backlog", "not-started"),
          ],
        }),
      },
      {
        name: "empty",
        enters: ["empty"],
        build: (_base: Plan): Plan => ({ plannedStories: [], stories: [] }),
      },
    ],
  },
  model,
  reached,
  driver: (plan, observe) => {
    observe("selected-ids", selectStoriesToPlan(plan.plannedStories, plan.stories))
  },
  check: (_plan, observations, expected) => {
    const observed = observations.find(({ checkpoint }) => checkpoint === "selected-ids")?.value
    const orderIndependent = Array.isArray(observed) ? [...observed].sort() : observed
    return differs("selected-ids", selectionLaw, orderIndependent, expected) ?? pass
  },
  calibrations: [
    {
      name: "a done story with a not-started creation step is included",
      law: selectionLaw,
      history: { constructed: "done-not-started" },
      corrupt: (trace) => {
        const selected = trace.find(({ checkpoint }) => checkpoint === "selected-ids")?.value
        if (!Array.isArray(selected)) return undefined
        return trace.map((observation) =>
          observation.checkpoint === "selected-ids"
            ? { ...observation, value: [...selected, doneId] }
            : observation,
        )
      },
    },
    {
      name: "one selected ID produces two requests",
      law: selectionLaw,
      history: { constructed: "duplicate-id" },
      corrupt: (trace) => {
        const selected = trace.find(({ checkpoint }) => checkpoint === "selected-ids")?.value
        if (!Array.isArray(selected) || selected.length === 0) return undefined
        return trace.map((observation) =>
          observation.checkpoint === "selected-ids"
            ? { ...observation, value: [...selected, selected[0]] }
            : observation,
        )
      },
    },
  ],
})
const uniquenessHistories = fc.record({
  plannedStories: fc.option(fc.array(idArbitrary, { maxLength: 8 }), { nil: undefined }),
  // Keep every status and create-step state available, including on repeated IDs.
  stories: fc.array(storyArbitrary, { maxLength: 8 }),
})

function reachedUniqueness(plan: Plan): Iterable<string> {
  const planned = plan.plannedStories ?? []
  const trackedById = new Map<string, Story[]>()
  const states: string[] = []

  if (new Set(planned).size < planned.length) states.push("repeated-planned-id")
  for (const candidate of plan.stories) {
    const records = trackedById.get(candidate.id) ?? []
    records.push(candidate)
    trackedById.set(candidate.id, records)
  }

  const duplicateRecords = [...trackedById.values()].filter((records) => records.length > 1)
  if (duplicateRecords.length > 0) states.push("repeated-tracked-row")
  if (
    duplicateRecords.some(([first, ...rest]) =>
      rest.some(
        (candidate) =>
          candidate.status !== first?.status ||
          candidate.steps["bmad-create-story"] !== first?.steps["bmad-create-story"],
      ),
    )
  ) {
    states.push("conflicting-duplicate-tracked-records")
  }
  if (planned.length === 0 && plan.stories.length === 0) states.push("empty")
  return states
}

oracleProperty<Plan, boolean>({
  id: "story-selection/unique-returned-ids",
  owns: ["src/lib/story-selection.ts#selectStoriesToPlan"],
  law: {
    statement: "For every input plan, no story ID appears more than once in the selector's returned array.",
    authority:
      "Decision by Chris Engelhard (GitHub digi4care), 2026-12-09: each story ID selected at most once.",
    limits:
      "This covers only the pure selector over planned and tracked lists of at most eight entries and nonempty string IDs of at most 16 UTF-16 code units. Planned and tracked IDs may repeat; tracked rows may disagree on status or bmad-create-story state. The law judges only output uniqueness, not eligibility, membership, UI counts, POST behavior, parser output, or input ordering.",
  },
  histories: {
    arbitrary: uniquenessHistories,
    runs: 100,
    fixedSeeds: [1776],
    states: [
      "repeated-planned-id",
      "repeated-tracked-row",
      "conflicting-duplicate-tracked-records",
      "empty",
    ],
    constructed: [
      {
        name: "repeated-planned-id",
        enters: ["repeated-planned-id"],
        build: (base: Plan): Plan => ({
          plannedStories: [
            ...(base.plannedStories ?? []).filter((id) => id !== repeatedPlannedId).slice(0, 6),
            repeatedPlannedId,
            repeatedPlannedId,
          ],
          stories: base.stories,
        }),
      },
      {
        name: "conflicting-duplicate-tracked-records",
        enters: [
          "repeated-planned-id",
          "repeated-tracked-row",
          "conflicting-duplicate-tracked-records",
        ],
        build: (base: Plan): Plan => ({
          plannedStories: [
            ...(base.plannedStories ?? []).filter((id) => id !== repeatedPlannedId).slice(0, 6),
            repeatedPlannedId,
            repeatedPlannedId,
          ],
          stories: [
            ...base.stories.filter(({ id }) => id !== repeatedTrackedId).slice(0, 6),
            story(repeatedTrackedId, "done", "not-started"),
            story(repeatedTrackedId, "backlog", "not-started"),
          ],
        }),
      },
      {
        name: "identical-eligible-tracked-rows",
        enters: ["repeated-tracked-row"],
        build: (_base: Plan): Plan => ({
          plannedStories: [],
          stories: [
            story(repeatedTrackedId, "backlog", "not-started"),
            story(repeatedTrackedId, "backlog", "not-started"),
          ],
        }),
      },
      {
        name: "empty",
        enters: ["empty"],
        build: (_base: Plan): Plan => ({ plannedStories: [], stories: [] }),
      },
    ],
  },
  model: () => true,
  reached: reachedUniqueness,
  driver: (plan, observe) => {
    observe("returned-ids", selectStoriesToPlan(plan.plannedStories, plan.stories))
  },
  check: (_plan, observations, expected) => {
    const returned = observations.find(({ checkpoint }) => checkpoint === "returned-ids")?.value
    const unique =
      Array.isArray(returned) && new Set(returned).size === returned.length
    return differs("returned-ids", uniquenessLaw, unique, expected) ?? pass
  },
  calibrations: [
    {
      name: "selector returns the same ID twice",
      law: uniquenessLaw,
      history: { constructed: "conflicting-duplicate-tracked-records" },
      corrupt: (trace) => {
        const returned = trace.find(({ checkpoint }) => checkpoint === "returned-ids")?.value
        if (!Array.isArray(returned)) return undefined
        return trace.map((observation) =>
          observation.checkpoint === "returned-ids"
            ? {
                ...observation,
                value: [...returned, repeatedTrackedId, repeatedTrackedId],
              }
            : observation,
        )
      },
    },
  ],
})
