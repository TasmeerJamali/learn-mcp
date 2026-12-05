/**
 * npm run db:migrate: applies db/migrations/*.sql to the database in
 * DATABASE_URL, in order, each once (see src/migrate.ts).
 *
 * The npm script loads .dev.vars, so by default this targets the dev branch.
 * To migrate another branch, put its connection string in DATABASE_URL for
 * this one command (a variable already set wins over .dev.vars). Use the
 * branch's direct connection string, not the pooled (-pooler) one, for
 * migrations. The connection string is never printed.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { applyMigrations, type Migration } from "../src/migrate.ts";

const MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "db", "migrations");

export function readMigrationFiles(dir = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(path.join(dir, name), "utf8") }));
}

/** Which database this is, without the password: user, host and database name. */
export function describeTarget(url: string): string {
  const { username, hostname, pathname } = new URL(url);
  return `${username}@${hostname}${pathname}`;
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set. Put the dev branch's connection string in .dev.vars (see .dev.vars.example).");
    process.exit(1);
  }
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("connection error:", error.message));
  await client.connect();
  try {
    console.log(`Migrating ${describeTarget(url)}`);
    const { applied, alreadyApplied } = await applyMigrations(client, readMigrationFiles());
    for (const name of alreadyApplied) console.log(`  already applied  ${name}`);
    for (const name of applied) console.log(`  applied          ${name}`);
    console.log(applied.length ? `Done: ${applied.length} applied.` : "Done: nothing to apply, the database is up to date.");
  } finally {
    await client.end();
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
