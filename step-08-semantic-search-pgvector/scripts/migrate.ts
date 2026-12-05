/**
 * npm run db:migrate: applies db/migrations/*.sql to the database in
 * OWNER_DATABASE_URL, in order, each once (see src/migrate.ts).
 *
 * The npm script loads .env, so by default this targets the dev branch. To
 * migrate another branch, set OWNER_DATABASE_URL for this one command (a
 * variable already set wins over .env). Use the branch's direct connection
 * string as its owner (neondb_owner), not the pooled one: only the owner may
 * change the schema. The connection string is never printed.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { applyMigrations, type Migration } from "../src/migrate.ts";
import { describeTarget, withOwner } from "./db.ts";

const MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "db", "migrations");

export function readMigrationFiles(dir = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(path.join(dir, name), "utf8") }));
}

async function main() {
  await withOwner(async (db, url) => {
    console.log(`Migrating ${describeTarget(url)}`);
    const { applied, alreadyApplied } = await applyMigrations(db, readMigrationFiles());
    for (const name of alreadyApplied) console.log(`  already applied  ${name}`);
    for (const name of applied) console.log(`  applied          ${name}`);
    console.log(applied.length ? `Done: ${applied.length} applied.` : "Done: nothing to apply, the database is up to date.");
  });
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
