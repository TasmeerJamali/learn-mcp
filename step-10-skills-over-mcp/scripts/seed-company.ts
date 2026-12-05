/**
 * npm run db:seed -- --org <companyId> [--policies a|b]: copies the demo company's sales into
 * your own company, so your signed-in account sees data (see src/seed.ts).
 *
 * Find your company id after you have signed in once through Claude or ChatGPT:
 *   npx wrangler d1 execute learn-mcp-step-10-auth --remote --command
 *     "SELECT o.id, o.name FROM organization o JOIN member m ON m.organizationId = o.id
 *      JOIN user u ON u.id = m.userId WHERE u.email = 'you@example.com'"
 *
 * It targets OWNER_DATABASE_URL (the dev branch from .env, unless you set
 * another branch's owner connection string for this one command). Safe to run twice.
 */
import { copyDemoCompany } from "../src/seed.ts";
import { describeTarget, withOwner } from "./db.ts";

async function main() {
  const index = process.argv.indexOf("--org");
  const orgId = index > 0 ? process.argv[index + 1] : undefined;
  if (!orgId) throw new Error("Usage: npm run db:seed -- --org <companyId> [--policies a|b]");
  const policyIndex = process.argv.indexOf("--policies");
  const policies = (policyIndex > 0 ? process.argv[policyIndex + 1] : "a") as "a" | "b";
  if (policies !== "a" && policies !== "b") throw new Error("--policies is a or b.");
  await withOwner(async (db, url) => {
    console.log(`Copying the demo company's sales into ${orgId} on ${describeTarget(url)}`);
    const copied = await copyDemoCompany(db, orgId, { policies });
    for (const [table, rows] of Object.entries(copied)) console.log(`  ${table.padEnd(20)} ${rows} new rows`);
    console.log("Done.");
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
