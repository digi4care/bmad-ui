import { describe, expect, it } from "vite-plus/test";
import { generateQualityConfigYaml } from "./quality-config.ts";

describe("generateQualityConfigYaml", () => {
  it("does not treat three sessions with zero known outcomes as confident evidence", () => {
    const result = generateQualityConfigYaml({
      sessions: [],
      quality: {
        bySkillModel: {
          "example-skill|||unknown": {
            sessions: 3,
            oneShotRate: 0,
            outcomeSessions: 0,
          },
        },
      },
    });

    expect(result.metadata.dataCoverage).toBe(0);
    expect(result.yaml).toContain('confidence: "insufficient-data"');
    expect(result.yaml).toContain("model: \"default\"");
    expect(result.yaml).not.toContain('model: "unknown"');
    expect(result.yaml).toContain("sessions: 3");
  });
});
