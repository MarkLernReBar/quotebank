import { describe, expect, it } from "vitest";
import { FROZEN_CASSETTES_V1, runAllFrozenReplays } from "../src/replay/index.js";

describe("Deterministic frozen cassette replay suite", () => {
  it("passes all synthetic .example cassettes in <1s with fv=0, dup_u=0, dup_q=0", async () => {
    const result = await runAllFrozenReplays();
    expect(result.passed).toBe(true);
    expect(result.reports).toHaveLength(FROZEN_CASSETTES_V1.length);
    expect(result.totalDurationMs).toBeLessThan(1_000);

    for (const report of result.reports) {
      expect(report.passed, `Cassette ${report.caseId} failed: ${report.failures.join("; ")}`).toBe(
        true,
      );
      expect(report.fabricatedValues).toBe(0);
      expect(report.duplicateUrls).toBe(0);
      expect(report.duplicateQueries).toBe(0);
      expect(report.r2ObjectCount).toBeGreaterThan(0);
      expect(report.verifiedFields).toBeGreaterThanOrEqual(2);
      expect(report.rejectedAdversarial).toBeGreaterThanOrEqual(1);
    }
  });
});
