/**
 * npm run db:migrate-all: applies db/migrations/ to every tenant database, the
 * shared one and each dedicated one, so they never drift apart.
 *
 * The databases are the owner connection strings in .env: OWNER_DATABASE_URL
 * (the shared database) and one OWNER_DATABASE_URL_<NAME> per dedicated
 * database (for example OWNER_DATABASE_URL_ENTERPRISE). Each one is migrated
 * in turn with the same runner as `npm run db:migrate`; the first failure stops
 * the run and says which database it was, and a later run carries on from
 * there (each file is applied once per database). Nothing secret is printed.
 */
import pg from "pg";
import { applyMigrations } from "../src/migrate.ts";
import { describeTarget } from "./db.ts";
import { readMigrationFiles } from "./migrate.ts";

/** Every tenant database's owner connection string, by name: "shared" first. */
export function tenantDatabases(environment: NodeJS.ProcessEnv = process.env): Array<[name: string, url: string]> {
  const found: Array<[string, string]> = [];
  if (environment.OWNER_DATABASE_URL) found.push(["shared", environment.OWNER_DATABASE_URL]);
  for (const [key, value] of Object.entries(environment).sort(([a], [b]) => a.localeCompare(b))) {
    const match = /^OWNER_DATABASE_URL_([A-Z0-9_]+)$/.exec(key);
    if (match && value) found.push([match[1]!.toLowerCase(), value]);
  }
  return found;
}

async function main() {
  const databases = tenantDatabases();
  if (!databases.length) throw new Error("No OWNER_DATABASE_URL in .env (see .env.example).");
  const files = readMigrationFiles();
  for (const [name, url] of databases) {
    const db = new pg.Client({ connectionString: url });
    db.on("error", (error) => console.error("connection error:", error.message));
    await db.connect();
    try {
      const { applied, alreadyApplied } = await applyMigrations(db, files);
      console.log(`${name.padEnd(12)} ${describeTarget(url)}: ${applied.length} applied, ${alreadyApplied.length} already applied${applied.length ? ` (${applied.join(", ")})` : ""}`);
    } catch (error) {
      throw new Error(`${name} (${describeTarget(url)}): ${error instanceof Error ? error.message : error}`);
    } finally {
      await db.end();
    }
  }
  console.log(`Done: ${databases.length} tenant database${databases.length === 1 ? "" : "s"} up to date.`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
