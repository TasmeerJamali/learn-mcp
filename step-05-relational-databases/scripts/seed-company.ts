/**
 * npm run db:seed -- --org <companyId>: copies the demo company's sales into
 * your own company, so your signed-in account sees data (see src/seed.ts).
 *
 * Find your company id after you have signed in once through Claude or ChatGPT:
 *   npx wrangler d1 execute learn-mcp-step-05-auth --remote --command
 *     "SELECT o.id, o.name FROM organization o JOIN member m ON m.organizationId = o.id
 *      JOIN user u ON u.id = m.userId WHERE u.email = 'you@example.com'"
 *
 * It targets DATABASE_URL (the dev branch from .dev.vars, unless you set
 * another branch's connection string for this one command). Safe to run twice.
 */
import pg from "pg";
import { copyDemoCompany } from "../src/seed.ts";
import { describeTarget } from "./migrate.ts";

async function main() {
  const index = process.argv.indexOf("--org");
  const orgId = index > 0 ? process.argv[index + 1] : undefined;
  if (!orgId) throw new Error("Usage: npm run db:seed -- --org <companyId>");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set (see .dev.vars.example).");
  const db = new pg.Client({ connectionString: url });
  db.on("error", (error) => console.error("connection error:", error.message));
  await db.connect();
  try {
    console.log(`Copying the demo company's sales into ${orgId} on ${describeTarget(url)}`);
    const copied = await copyDemoCompany(db, orgId);
    for (const [table, rows] of Object.entries(copied)) console.log(`  ${table.padEnd(20)} ${rows} new rows`);
    console.log("Done.");
  } finally {
    await db.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
