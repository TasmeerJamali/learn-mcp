/**
 * Starts a throwaway Postgres for this test run, applies db/migrations/ to it,
 * and removes it when the run ends. It runs in Node, before any test file.
 *
 * The tests use a real Postgres (the same major version as the Neon project)
 * rather than a mock, because only a real database catches a wrong SQL
 * statement, a missing constraint or a migration that doesn't apply. Each run
 * gets a new random password, a free port and a temporary data folder, and
 * listens on 127.0.0.1 only. vitest.config.ts chose the port and password and
 * gave the Worker the matching DATABASE_URL.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { readMigrationFiles } from "../scripts/migrate.ts";
import { applyMigrations } from "../src/migrate.ts";

export default async function setup() {
  const settings = JSON.parse(process.env.STOCKROOM_TEST_DATABASE ?? "null") as { port: number; password: string; database: string } | null;
  if (!settings) throw new Error("vitest.config.ts didn't describe the test database.");
  const dataDir = mkdtempSync(path.join(tmpdir(), "learn-mcp-step-05-pg-"));
  const server = new EmbeddedPostgres({
    databaseDir: dataDir,
    port: settings.port,
    user: "postgres",
    password: settings.password,
    persistent: false,
    onLog: () => {},
    onError: () => {},
  });
  await server.initialise();
  await server.start();
  await server.createDatabase(settings.database);

  const client = new pg.Client({
    host: "127.0.0.1",
    port: settings.port,
    user: "postgres",
    password: settings.password,
    database: settings.database,
  });
  await client.connect();
  try {
    await applyMigrations(client, readMigrationFiles());
  } finally {
    await client.end();
  }

  return async () => {
    await server.stop();
    rmSync(dataDir, { recursive: true, force: true });
  };
}
