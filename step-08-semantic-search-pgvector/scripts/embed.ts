/**
 * npm run embed -- --org <companyId> [--policies a|b] [--products] [--test]
 *
 * Loads a company's sales policies (one passage per rule) and embeds its
 * product descriptions, on the database in OWNER_DATABASE_URL (.env; set it for
 * one command to target another branch or tenant database).
 *
 * The real model runs on Workers AI through Wrangler's own sign-in
 * (getPlatformProxy with an AI binding, scripts/ai.wrangler.jsonc), so no API
 * token is ever created, stored or typed. --test uses the deterministic test
 * embedder instead (no network). Nothing secret is printed.
 *
 * The demo companies are loaded once per database:
 *   npm run embed -- --org demo-company --policies a --products
 *   npm run embed -- --org demo-company-b --policies b
 * and `npm run db:seed` copies them into a real company.
 */
import path from "node:path";
import { embed as embedTexts, testEmbedding } from "../src/embed.ts";
import { describeTarget, withOwner } from "./db.ts";
import { embedProducts, loadPolicies, POLICY_SETS, type Embedder, type PolicySet } from "./embed-lib.ts";

const arg = (name: string) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
};
const org = arg("org");
const policies = arg("policies") as PolicySet | undefined;
const products = process.argv.includes("--products");
const useTest = process.argv.includes("--test");

if (!org || !/^[A-Za-z0-9_-]{1,64}$/.test(org)) throw new Error("Usage: npm run embed -- --org <companyId> [--policies a|b] [--products] [--test]");
if (policies && !POLICY_SETS.includes(policies)) throw new Error("--policies is a or b.");
if (!policies && !products) throw new Error("Say what to load: --policies a|b, --products, or both.");

let dispose = async () => {};
let embedder: Embedder;
if (useTest) {
  embedder = async (texts) => texts.map(testEmbedding);
} else {
  const { getPlatformProxy } = await import("wrangler");
  const proxy = await getPlatformProxy<{ AI: Parameters<typeof embedTexts>[0]["AI"] }>({ configPath: path.join(import.meta.dirname, "ai.wrangler.jsonc") });
  dispose = proxy.dispose;
  embedder = (texts) => embedTexts({ AI: proxy.env.AI }, texts);
}

try {
  await withOwner(async (db, url) => {
    console.log(`Embedding for ${org} on ${describeTarget(url)} with ${useTest ? "the test embedder" : "bge-m3 on Workers AI"}`);
    if (policies) console.log(`  policies (set ${policies}): ${await loadPolicies(db, org, policies, embedder)} passages`);
    if (products) console.log(`  products: ${await embedProducts(db, org, embedder)} descriptions embedded`);
  });
} finally {
  await dispose();
}
