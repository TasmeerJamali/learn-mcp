/**
 * npm run eval:retrieval [-- --test] [--threshold 0.55]
 *
 * Runs evals/retrieval.json against the database in OWNER_DATABASE_URL (the dev
 * branch from .env), with bge-m3 on Workers AI (through Wrangler's sign-in) or,
 * with --test, the deterministic test embedder. Prints each question, the
 * similarities that decide the threshold, and the two scores. The test suite
 * runs the same eval with the test embedder and fails if either score drops
 * below evals/baseline.json.
 */
import path from "node:path";
import { ABSTAIN_BELOW, embed, testEmbedding } from "../src/embed.ts";
import { describeTarget, withOwner } from "./db.ts";
import { runEval } from "./eval-lib.ts";

const useTest = process.argv.includes("--test");
const thresholdIndex = process.argv.indexOf("--threshold");
const threshold = thresholdIndex > 0 ? Number(process.argv[thresholdIndex + 1]) : ABSTAIN_BELOW[useTest ? "test" : "bge-m3"];

let dispose = async () => {};
let embedder: (texts: string[]) => Promise<number[][]>;
if (useTest) {
  embedder = async (texts) => texts.map(testEmbedding);
} else {
  const { getPlatformProxy } = await import("wrangler");
  const proxy = await getPlatformProxy<{ AI: Parameters<typeof embed>[0]["AI"] }>({ configPath: path.join(import.meta.dirname, "ai.wrangler.jsonc") });
  dispose = proxy.dispose;
  embedder = (texts) => embed({ AI: proxy.env.AI }, texts);
}

try {
  await withOwner(async (db, url) => {
    const inCompany = async <T>(orgId: string, work: (query: never) => Promise<T>): Promise<T> => {
      await db.query("BEGIN READ ONLY");
      try {
        await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        return await work((async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows) as never);
      } finally {
        await db.query("ROLLBACK");
      }
    };
    const report = await runEval(inCompany as never, embedder, threshold);
    console.log(`Retrieval eval on ${describeTarget(url)}, ${useTest ? "test embedder" : "bge-m3"}, threshold ${threshold}`);
    for (const r of report.rows) {
      console.log(
        `  ${r.ok ? "ok  " : "MISS"} [${r.company}] ${r.question}\n        expected ${r.expected}; got ${r.got}; expected rule's similarity ${r.expectedSimilarity ?? "not in top 3"}; best ${r.bestSimilarity}`,
      );
    }
    console.log(`Found in top three: ${report.foundInTopThree.hits}/${report.foundInTopThree.of}. Correct abstentions: ${report.correctAbstentions.hits}/${report.correctAbstentions.of}.`);
  });
} finally {
  await dispose();
}
