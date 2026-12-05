/**
 * The migration runner: applies the numbered SQL files in db/migrations/ in
 * order, each exactly once, and records which ones ran.
 *
 * It lives in this project (no migration tool to install) and works the same
 * from the npm script (scripts/migrate.ts, in Node) and from the tests (inside
 * the Workers runtime): it only needs something that runs SQL.
 *
 * - Each file runs in its own transaction together with the row that records
 *   it, so a file either applies completely and is recorded, or not at all.
 * - A transaction-level advisory lock means two runs at once can't both apply
 *   the same file; it also works through Neon's connection pooler.
 * - Each recorded file keeps a SHA-256 checksum. If an applied file is later
 *   edited, the runner stops instead of letting databases drift apart: the fix
 *   is a new numbered migration, never an edit to an old one.
 */

export interface Migration {
  /** The file name, like 0002_first_normal_form.sql. Its number sets the order. */
  name: string;
  sql: string;
}

/** Anything that can run SQL with parameters, such as a pg Client. */
export interface SqlRunner {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export interface MigrationResult {
  applied: string[];
  alreadyApplied: string[];
}

const NAME_PATTERN = /^(\d{4})_[a-z0-9_]+\.sql$/;
/** Any number works as long as every runner uses the same one. */
const LOCK_KEY = 5_005_005;

/**
 * The checksum of a migration's text. Line endings are made the same first:
 * git on Windows can check a file out with \r\n instead of \n, and that isn't
 * an edit, so it mustn't stop the runner.
 */
async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text.replace(/\r\n/g, "\n")));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Checks the files themselves: names, numbering and order. */
export function checkMigrationFiles(migrations: Migration[]): Migration[] {
  const seen = new Map<string, string>();
  for (const { name } of migrations) {
    const match = NAME_PATTERN.exec(name);
    if (!match) throw new Error(`${name}: migration files are named NNNN_lowercase_words.sql`);
    const number = match[1] as string;
    const other = seen.get(number);
    if (other) throw new Error(`${name} and ${other} have the same number; each migration needs its own`);
    seen.set(number, name);
  }
  return [...migrations].sort((a, b) => a.name.localeCompare(b.name));
}

async function inTransaction(db: SqlRunner, work: () => Promise<void>): Promise<void> {
  await db.query("BEGIN");
  try {
    await work();
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

export async function applyMigrations(db: SqlRunner, files: Migration[]): Promise<MigrationResult> {
  const migrations = checkMigrationFiles(files);
  // Created under the same lock, so two first runs at once don't both try to create it.
  await inTransaction(db, async () => {
    await db.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
    await db.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (
      name       text        PRIMARY KEY,
      checksum   text        NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
  });

  // Before applying anything, make sure what already ran is still what's in the files.
  const { rows } = await db.query("SELECT name, checksum FROM public.schema_migrations ORDER BY name");
  const recorded = new Map(rows.map((row) => [String(row.name), String(row.checksum)]));
  const byName = new Map(migrations.map((m) => [m.name, m]));
  for (const [name, checksum] of recorded) {
    const file = byName.get(name);
    if (!file) throw new Error(`${name} was applied to this database but its file is missing from db/migrations/`);
    if ((await sha256(file.sql)) !== checksum) {
      throw new Error(`${name} changed after it was applied to this database. Never edit an applied migration: add a new numbered one instead.`);
    }
  }

  const result: MigrationResult = { applied: [], alreadyApplied: [] };
  for (const migration of migrations) {
    const checksum = await sha256(migration.sql);
    await db.query("BEGIN");
    try {
      await db.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
      // Checked again under the lock: another run may have applied it meanwhile.
      const done = await db.query("SELECT 1 FROM public.schema_migrations WHERE name = $1", [migration.name]);
      if (done.rows.length) {
        await db.query("COMMIT");
        result.alreadyApplied.push(migration.name);
        continue;
      }
      await db.query(migration.sql);
      await db.query("INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)", [migration.name, checksum]);
      await db.query("COMMIT");
      result.applied.push(migration.name);
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${migration.name} failed and was rolled back, so nothing from it was applied: ${reason}`);
    }
  }
  return result;
}
