/**
 * Prepares this test run's own databases on the Postgres in TEST_POSTGRES_URL
 * (17, with pgvector), set up like the step-10 Neon branch (which steps 11 and 12 share), and drops them when
 * the run ends. It runs in Node, before any test file.
 *
 * - neondb_owner: owns both databases and runs db/migrations/, like Neon's
 *   owner but without BYPASSRLS, so forced row-level security applies to it.
 * - stockroom_app: created by migration 0005; given this run's password. The
 *   Worker connects as it.
 * - The vector extension is created by the superuser first (on Neon the owner
 *   may; this server's pgvector isn't marked trusted), so 0008's
 *   CREATE EXTENSION IF NOT EXISTS has nothing to do.
 * - Both demo companies' policies and the demo products' descriptions are
 *   embedded with the deterministic test embedder, as `npm run embed -- --test`
 *   would, so the search tools have something to find.
 */
import pg from "pg";
import { embedProducts, loadPolicies } from "../scripts/embed-lib.ts";
import { readMigrationFiles } from "../scripts/migrate.ts";
import { testEmbedding } from "../src/embed.ts";
import { applyMigrations } from "../src/migrate.ts";

interface Settings {
  server: string;
  databases: { shared: string; enterprise: string };
  passwords: { neondb_owner: string; stockroom_app: string };
}

function urlFor(settings: Settings, role: "postgres" | "neondb_owner", database: string): string {
  const url = new URL(settings.server);
  url.pathname = `/${database}`;
  if (role !== "postgres") {
    url.username = role;
    url.password = settings.passwords[role];
  }
  return url.href;
}

async function withClient<T>(url: string, work: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: url });
  db.on("error", () => {});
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
  const databases = [settings.databases.shared, settings.databases.enterprise];

  await withClient(urlFor(settings, "postgres", "postgres"), async (db) => {
    const { rows } = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'neondb_owner'");
    if (rows.length) await formatted(db, "ALTER ROLE neondb_owner WITH LOGIN CREATEROLE NOBYPASSRLS PASSWORD %L", settings.passwords.neondb_owner);
    else await formatted(db, "CREATE ROLE neondb_owner LOGIN CREATEROLE PASSWORD %L", settings.passwords.neondb_owner);
    for (const database of databases) await db.query(`CREATE DATABASE ${database} OWNER neondb_owner`);
  });
  for (const database of databases) {
    await withClient(urlFor(settings, "postgres", database), (db) => db.query("CREATE EXTENSION IF NOT EXISTS vector"));
    await withClient(urlFor(settings, "neondb_owner", database), (db) => applyMigrations(db, readMigrationFiles()));
  }
  await withClient(urlFor(settings, "neondb_owner", settings.databases.shared), (db) =>
    formatted(db, "ALTER ROLE stockroom_app WITH LOGIN PASSWORD %L", settings.passwords.stockroom_app),
  );
  const embedder = async (texts: string[]) => texts.map(testEmbedding);
  for (const database of databases) {
    await withClient(urlFor(settings, "neondb_owner", database), async (db) => {
      await loadPolicies(db, "demo-company", "a", embedder);
      await loadPolicies(db, "demo-company-b", "b", embedder);
      await embedProducts(db, "demo-company", embedder);
    });
  }

  return async () => {
    await withClient(urlFor(settings, "postgres", "postgres"), async (db) => {
      for (const database of databases) await db.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    });
  };
}
