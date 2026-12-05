/**
 * The retrieval eval in CI: evals/retrieval.json run with the test embedder,
 * through the same search the tool uses, as stockroom_app, for each question's
 * company. It fails if either score drops below evals/baseline.json. (The real
 * model's run is `npm run eval:retrieval`; NOTES.md records it.)
 */
import { describe, expect, it } from "vitest";
import { forTenantAt } from "../src/db";
import { ABSTAIN_BELOW, testEmbedding } from "../src/embed";
import baseline from "../evals/baseline.json";
import questions from "../evals/retrieval.json";
import { runEval, type EvalQuestion } from "../scripts/eval-lib";
import { appUrl } from "./db-helpers";

describe("the retrieval eval (test embedder)", () => {
  it("keeps found-in-top-three and correct abstentions at or above the baseline", async () => {
    const report = await runEval(
      (orgId, work) => forTenantAt(appUrl(), { orgId }, work, { readOnly: true }),
      async (texts) => texts.map(testEmbedding),
      ABSTAIN_BELOW.test,
      questions.questions as EvalQuestion[],
    );
    console.log(`retrieval eval, test embedder, threshold ${ABSTAIN_BELOW.test}: found in top three ${report.foundInTopThree.hits}/${report.foundInTopThree.of}, correct abstentions ${report.correctAbstentions.hits}/${report.correctAbstentions.of}`);
    for (const r of report.rows) console.log(`  ${r.ok ? "ok  " : "MISS"} [${r.company}] expected ${r.expected}; got ${r.got}; best ${r.bestSimilarity}`);
    const misses = report.rows.filter((r) => !r.ok).map((r) => `[${r.company}] ${r.question}: expected ${r.expected}, got ${r.got}`);
    expect(report.foundInTopThree.of).toBe(10);
    expect(report.correctAbstentions.of).toBe(2);
    expect(report.foundInTopThree.hits, misses.join("\n")).toBeGreaterThanOrEqual(baseline.test.foundInTopThree);
    expect(report.correctAbstentions.hits, misses.join("\n")).toBeGreaterThanOrEqual(baseline.test.correctAbstentions);
  });
});
