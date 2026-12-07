import { runAllFrozenReplays } from "./runner.js";

async function main(): Promise<void> {
  const result = await runAllFrozenReplays();
  for (const r of result.reports) {
    const status = r.passed ? "PASS" : "FAIL";
    process.stdout.write(
      `${status} ${r.caseId} (${r.durationMs}ms) fv=${r.fabricatedValues} dup_u=${r.duplicateUrls} dup_q=${r.duplicateQueries} blocked_ssrf=${r.blockedFetches} verified=${r.verifiedFields} rejected=${r.rejectedAdversarial} r2_pages=${r.r2ObjectCount}\n`,
    );
    for (const f of r.failures) {
      process.stderr.write(`  - ${f}\n`);
    }
  }
  process.stdout.write(
    `\nFrozen cassette replay suite: ${result.passed ? "ALL PASS" : "FAILED"} in ${result.totalDurationMs}ms\n`,
  );
  if (!result.passed) {
    process.exit(1);
  }
}

void main();
