/**
 * The retrieval eval, shared by `npm run eval:retrieval` (the real model) and
 * the test suite (the test embedder): runs each question of
 * evals/retrieval.json through the same search the tool uses, for the
 * question's company, and scores it.
 *
 *   found in top three: of the questions the policies answer, how many got
 *                       the expected rule among the passages returned
 *   correct abstentions: of the questions they don't answer, how many abstained
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Query } from "../src/db";
import { POLICY_SOURCES } from "../src/seed.ts";
import { searchPolicies } from "../src/search.ts";

export interface EvalQuestion {
  company: "a" | "b";
  question: string;
  expect: { document: string; line: number } | "abstain";
}

export const evalQuestions = (): EvalQuestion[] =>
  JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "evals", "retrieval.json"), "utf8")).questions;

export interface EvalRow {
  company: string;
  question: string;
  expected: string;
  got: string;
  ok: boolean;
  /** The similarity of the expected rule, if it was among the three nearest (before the threshold). */
  expectedSimilarity: number | null;
  /** The best similarity of anything found (before the threshold). */
  bestSimilarity: number;
}

export interface EvalReport {
  foundInTopThree: { hits: number; of: number };
  correctAbstentions: { hits: number; of: number };
  rows: EvalRow[];
}

/**
 * Runs the eval. `inCompany(orgId, work)` gives a query for one company's
 * transaction; `embedder` turns the questions into vectors.
 */
export async function runEval(
  inCompany: <T>(orgId: string, work: (query: Query) => Promise<T>) => Promise<T>,
  embedder: (texts: string[]) => Promise<number[][]>,
  threshold: number,
  questions: EvalQuestion[] = evalQuestions(),
): Promise<EvalReport> {
  const vectors = await embedder(questions.map((q) => q.question));
  const rows: EvalRow[] = [];
  for (const [i, q] of questions.entries()) {
    const orgId = POLICY_SOURCES[q.company];
    // Everything the three nearest rules score, before the threshold, to tune it.
    const nearest = await inCompany(orgId, (query) => searchPolicies(query, orgId, vectors[i]!, -1));
    const answer = await inCompany(orgId, (query) => searchPolicies(query, orgId, vectors[i]!, threshold));
    const expected = q.expect === "abstain" ? "abstain" : `${q.expect.document} ${q.expect.line}`;
    const got = answer.abstained ? "abstain" : answer.passages.map((p) => `${p.document_id} ${p.line}`).join(", ");
    const ok = q.expect === "abstain" ? answer.abstained : answer.passages.some((p) => `${p.document_id} ${p.line}` === expected);
    const expectedHit = q.expect === "abstain" ? undefined : nearest.passages.find((p) => `${p.document_id} ${p.line}` === expected);
    rows.push({
      company: q.company,
      question: q.question,
      expected,
      got,
      ok,
      expectedSimilarity: expectedHit?.similarity ?? null,
      bestSimilarity: nearest.passages[0]?.similarity ?? 0,
    });
  }
  const answerable = rows.filter((r) => r.expected !== "abstain");
  const offTopic = rows.filter((r) => r.expected === "abstain");
  return {
    foundInTopThree: { hits: answerable.filter((r) => r.ok).length, of: answerable.length },
    correctAbstentions: { hits: offTopic.filter((r) => r.ok).length, of: offTopic.length },
    rows,
  };
}
