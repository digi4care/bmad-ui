import { describe, expect, it } from "vite-plus/test"

import type { AnalyticsQuality } from "../types"
import { buildOneShotRateByModelOption, buildOneShotRateBySkillOption } from "./analytics-charts"

function metrics(oneShot: number, sessions: number, outcomeSessions: number) {
  return {
    sessions,
    outcomeSessions,
    delivered: oneShot,
    oneShot,
    corrected: 0,
    aborted: 0,
    avgDurationMin: 0,
    avgAgentTurns: 0,
    avgHumanTurns: 0,
  }
}

function quality(
  bySkill: Record<string, ReturnType<typeof metrics>>,
  byModel: Record<string, ReturnType<typeof metrics>>
): AnalyticsQuality {
  return {
    bySkill,
    byModel,
    bySkillModel: {},
    overall: metrics(0, 0, 0),
  }
}

describe("quality chart rate builders", () => {
  it("uses outcomeSessions as the by-skill denominator", () => {
    const q = quality(
      {
        known: metrics(1, 2, 1),
        unknownOnly: metrics(0, 1, 0),
      },
      {}
    )
    const option = buildOneShotRateBySkillOption(q) as { series: Array<{ data: number[] }> }
    expect(option.series[0].data[0]).toBe(1)
  })

  it("uses outcomeSessions as the by-model denominator", () => {
    const q = quality(
      {},
      {
        known: metrics(1, 2, 1),
        unknownOnly: metrics(0, 1, 0),
      }
    )
    const option = buildOneShotRateByModelOption(q) as { series: Array<{ data: number[] }> }
    expect(option.series[0].data[0]).toBe(1)
  })
})
