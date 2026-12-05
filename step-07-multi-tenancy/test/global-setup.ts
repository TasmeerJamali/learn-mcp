/**
 * Starts a throwaway Postgres for this test run, set up like the step-07 Neon
 * branch (a shared and a dedicated tenant database), and
 * removes it when the run ends. It runs in Node, before any test file.
 *
 * - postgres: the superuser, used only to create the other roles and databases
 *   and, in the query check, as a role that skips row-level security.
 * - neondb_owner: owns the database and runs db/migrations/, the way Neon's owner
 *   does, but without BYPASSRLS, so forced row-level security applies to it.
 * - stockroom_app: created by migration 0005; given its password here, as
 *   `npm run db:app-password` does on a branch. The Worker connects as it.
 *
 * Each run gets new random passwords, a free port and a temporary data folder,
 * and listens on 127.0.0.1 only; vitest.config.ts chose the port and passwords.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { readMigrationFiles } from "../scripts/migrate.ts";
import { applyMigrations } from "../src/migrate.ts";

interface Settings {
  port: number;
  databases: { shared: string; enterprise: string };
  passwords: { postgres: string; neondb_owner: string; stockroom_app: string };
}

async function withClient<T>(settings: Settings, user: keyof Settings["passwords"], database: string, work: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ host: "127.0.0.1", port: settings.port, user, password: settings.passwords[user], database });
  await db.connect();
  try {
    return await work(db);
  } finally {
    await db.end();
  }
}

/** Runs a statement that can't take parameters (CREATE ROLE, ALTER ROLE) with its values quoted by the server. */
async function formatted(db: pg.Client, template: string, ...values: string[]) {
  const { rows: [statement] } = await db.query<{ sql: string }>(`SELECT format($1, ${values.map((_, i) => `$${i + 2}::text`).join(", ")}) AS sql`, [template, ...values]);
  await db.query(statement!.sql);
}

export default async function setup() {
  const settings = JSON.parse(process.env.STOCKROOM_TEST_DATABASE ?? "null") as Settings | null;
  if (!settings) throw new Error("vitest.config.ts didn't describe the test database.");
  const dataDir = mkdtempSync(path.join(tmpdir(), "learn-mcp-step-07-pg-"));
  const server = new EmbeddedPostgres({
    databaseDir: dataDir,
    port: settings.port,
    user: "postgres",
    password: settings.passwords.postgres,
    persistent: false,
    onLog: () => {},
    onError: () => {},
  });
  await server.initialise();
  await server.start();

  // Two tenant databases, as on the step-07 branch: the shared one and a dedicated
  // one; the same migrations run on both, shared first (npm run db:migrate-all).
  await withClient(settings, "postgres", "postgres", async (db) => {
    await formatted(db, "CREATE ROLE neondb_owner LOGIN CREATEROLE PASSWORD %L", settings.passwords.neondb_owner);
    await db.query(`CREATE DATABASE ${settings.databases.shared} OWNER neondb_owner`);
    await db.query(`CREATE DATABASE ${settings.databases.enterprise} OWNER neondb_owner`);
  });
  for (const database of [settings.databases.shared, settings.databases.enterprise]) {
    await withClient(settings, "neondb_owner", database, (db) => applyMigrations(db, readMigrationFiles()));
  }
  await withClient(settings, "neondb_owner", settings.databases.shared, (db) =>
    formatted(db, "ALTER ROLE stockroom_app WITH LOGIN PASSWORD %L", settings.passwords.stockroom_app),
  );

  return async () => {
    await server.stop();
    rmSync(dataDir, { recursive: true, force: true });
  };
}
