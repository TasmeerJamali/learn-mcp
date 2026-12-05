/// <reference types="vite/client" />
/**
 * The migration runner and the migrations themselves, against real Postgres.
 * global-setup.ts already applied db/migrations/ to this run's fresh database,
 * the same way `npm run db:migrate` applies them to a Neon branch.
 */
import { describe, expect, it } from "vitest";
import { applyMigrations, checkMigrationFiles, type Migration } from "../src/migrate";
import { withDb } from "./db-helpers";

// The SQL files, read the way the npm script reads them (as text, in name order).
const files: Migration[] = Object.entries(import.meta.glob("../db/migrations/*.sql", { query: "?raw", import: "default", eager: true }))
  .map(([path, sql]) => ({ name: path.split("/").at(-1)!, sql: sql as string }))
  .sort((a, b) => a.name.localeCompare(b.name));

/** A brand-new empty database for one test, owned by neondb_owner and used as it (as on Neon), dropped afterwards. */
async function withFreshDatabase<T>(work: (db: import("pg").Client, url: string) => Promise<T>): Promise<T> {
  const name = `fresh_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await withDb((db) => db.query(`CREATE DATABASE ${name} OWNER neondb_owner`));
  // pgvector, as the superuser (on Neon the owner may create it; here it isn't marked trusted).
  const superuser = new URL((await import("./db-helpers")).databaseUrl());
  superuser.pathname = `/${name}`;
  const { Client: SuperClient } = await import("pg");
  const su = new SuperClient({ connectionString: superuser.href });
  su.on("error", () => {});
  await su.connect();
  await su.query("CREATE EXTENSION IF NOT EXISTS vector");
  await su.end();
  try {
    const { Client } = await import("pg");
    const url = new URL((await import("./db-helpers")).ownerUrl());
    url.pathname = `/${name}`;
    const db = new Client({ connectionString: url.href });
    db.on("error", () => {});
    await db.connect();
    try {
      return await work(db, url.href);
    } finally {
      await db.end();
    }
  } finally {
    await withDb((db) => db.query(`DROP DATABASE ${name} WITH (FORCE)`));
  }
}

describe("the migrations", () => {
  it("are eleven numbered files, recorded with their checksums after the run", async () => {
    expect(files.map((f) => f.name)).toEqual([
      "0001_staging_flat_sales.sql",
      "0002_first_normal_form.sql",
      "0003_second_normal_form.sql",
      "0004_third_normal_form.sql",
      "0005_connector_role.sql",
      "0006_row_level_security.sql",
      "0007_company_settings.sql",
      "0008_semantic_search.sql",
      "0009_company_playbook.sql",
      "0010_order_imports.sql",
      "0011_sales_reports.sql",
    ]);
    const recorded = await withDb(async (db) => (await db.query("SELECT name, checksum FROM schema_migrations ORDER BY name")).rows);
    expect(recorded.map((r) => r.name)).toEqual(files.map((f) => f.name));
    expect(recorded.every((r) => /^[0-9a-f]{64}$/.test(r.checksum))).toBe(true);
  });

  it("running them again applies nothing", async () => {
    const result = await withDb((db) => applyMigrations(db, files));
    expect(result).toEqual({ applied: [], alreadyApplied: files.map((f) => f.name) });
  });

  it("apply cleanly to an empty database, from nothing to the five business tables", async () => {
    await withFreshDatabase(async (db) => {
      const result = await applyMigrations(db, files);
      expect(result.applied).toHaveLength(11);
      // Row-level security is forced, so even the owner reads only the company it sets.
      await db.query("SELECT set_config('app.tenant_id', 'demo-company', false)");
      const counts = (await db.query(`SELECT
          (SELECT count(*) FROM staging.flat_sales)::int AS flat,
          (SELECT count(*) FROM staging.order_lines_1nf)::int AS lines_1nf,
          (SELECT count(*) FROM order_items)::int AS items,
          (SELECT count(*) FROM orders)::int AS orders,
          (SELECT count(DISTINCT order_no) FROM staging.flat_sales)::int AS flat_orders`)).rows[0];
      // Splitting the multi-product cells turns 515 rows into one line per product; nothing is lost on the way to 3NF.
      expect(counts.lines_1nf).toBeGreaterThan(counts.flat);
      expect(counts.items).toBe(counts.lines_1nf);
      expect(counts.orders).toBe(counts.flat_orders);
    });
  });

  it("move every rupee: revenue is the same in 1NF, 2NF and 3NF", async () => {
    const totals = await withDb(async (db) => (await db.query(`SELECT
        (SELECT sum(quantity * unit_price) FROM staging.order_lines_1nf WHERE org_id = 'demo-company') AS nf1,
        (SELECT sum(quantity * unit_price) FROM staging.order_lines_2nf WHERE org_id = 'demo-company') AS nf2,
        (SELECT sum(quantity * unit_price) FROM order_items WHERE org_id = 'demo-company') AS nf3`)).rows[0]);
    expect(totals.nf2).toBe(totals.nf1);
    expect(totals.nf3).toBe(totals.nf1);
  });

  it("store each fact once: one city per customer, one category per product", async () => {
    const facts = await withDb(async (db) => (await db.query(`SELECT
        (SELECT city FROM customers WHERE org_id = 'demo-company' AND email = 'orders@alnoor-traders.example') AS alnoor_city,
        (SELECT name FROM customers WHERE org_id = 'demo-company' AND email = 'khan.store@mail.example') AS khan_name,
        (SELECT count(*) FROM customers WHERE org_id = 'demo-company' AND email LIKE '%madina%')::int AS madina_rows,
        (SELECT c.name FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE p.org_id = 'demo-company' AND p.name = 'Dishwashing Liquid 500ml') AS dish_category,
        (SELECT count(*) FROM categories WHERE org_id = 'demo-company')::int AS categories,
        (SELECT list_price FROM products WHERE org_id = 'demo-company' AND name = 'Cooking Oil 1L') AS oil_price`)).rows[0]);
    expect(facts).toEqual({
      alnoor_city: "Islamabad",
      khan_name: "Khan General Store",
      madina_rows: 1,
      dish_category: "Household",
      categories: 5,
      oil_price: "560.00",
    });
  });

  it("constraints refuse bad rows: duplicates, negative quantities, untrimmed emails, a company id that isn't one", async () => {
    const refused = async (sql: string) =>
      withDb((db) => db.query(sql)).then(
        () => "accepted",
        (error: Error) => error.message,
      );
    expect(await refused(`INSERT INTO customers (org_id, name, email, city) VALUES ('demo-company', 'Copy', 'khan.store@mail.example', 'Peshawar')`)).toMatch(/unique/);
    expect(await refused(`INSERT INTO customers (org_id, name, email, city) VALUES ('demo-company', 'Caps', 'Caps@Mail.example', 'Lahore')`)).toMatch(/check constraint/);
    expect(await refused(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ('demo-company', 1, 50, 2, 0, 10)`)).toMatch(/check constraint/);
    expect(await refused(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ('demo-company', 1, 51, 3, 1, -5)`)).toMatch(/check constraint/);
    expect(await refused(`INSERT INTO categories (org_id, name) VALUES ('not a company!', 'X')`)).toMatch(/check constraint/);
    expect(await refused(`INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ('demo-company', 'SO-9999', 1, NULL)`)).toMatch(/not-null/);
  });
});

describe("the migration runner", () => {
  it("stops when an applied migration was edited, before applying anything", async () => {
    const edited = files.map((f) => (f.name.startsWith("0002") ? { ...f, sql: `${f.sql}\n-- an edit after the fact\n` } : f));
    await expect(withDb((db) => applyMigrations(db, edited))).rejects.toThrow(/0002_first_normal_form.sql changed after it was applied/);
  });

  it("treats a file checked out with Windows line endings (CRLF) as unchanged", async () => {
    // Git on Windows (core.autocrlf) can check the same files out with \r\n line endings.
    const crlf = files.map((f) => ({ ...f, sql: f.sql.replace(/\r?\n/g, "\r\n") }));
    expect(crlf[0]!.sql).toContain("\r\n");
    const result = await withDb((db) => applyMigrations(db, crlf));
    expect(result).toEqual({ applied: [], alreadyApplied: files.map((f) => f.name) });
  });

  it("stops when an applied migration's file is missing", async () => {
    await expect(withDb((db) => applyMigrations(db, files.slice(0, 3)))).rejects.toThrow(/0004_third_normal_form.sql was applied .* missing/);
  });

  it("refuses badly named or duplicate-numbered files", () => {
    expect(() => checkMigrationFiles([{ name: "add-stuff.sql", sql: "" }])).toThrow(/NNNN_lowercase_words/);
    expect(() =>
      checkMigrationFiles([
        { name: "0005_one.sql", sql: "" },
        { name: "0005_two.sql", sql: "" },
      ]),
    ).toThrow(/same number/);
  });

  it("rolls a failing migration back completely and records nothing for it", async () => {
    await withFreshDatabase(async (db) => {
      const migrations: Migration[] = [
        { name: "0001_good.sql", sql: "CREATE TABLE good (id integer PRIMARY KEY)" },
        { name: "0002_bad.sql", sql: "CREATE TABLE half_done (id integer); SELECT 1 / 0;" },
        { name: "0003_never.sql", sql: "CREATE TABLE never (id integer)" },
      ];
      await expect(applyMigrations(db, migrations)).rejects.toThrow(/0002_bad.sql failed and was rolled back/);
      const state = (await db.query(`SELECT
          to_regclass('good') IS NOT NULL AS good, to_regclass('half_done') IS NOT NULL AS half_done, to_regclass('never') IS NOT NULL AS never,
          (SELECT array_agg(name ORDER BY name) FROM schema_migrations) AS recorded`)).rows[0];
      expect(state).toEqual({ good: true, half_done: false, never: false, recorded: ["0001_good.sql"] });
    });
  });

  it("two runs at once apply each file exactly once", async () => {
    await withFreshDatabase(async (db, url) => {
      const { Client } = await import("pg");
      const second = new Client({ connectionString: url });
      second.on("error", () => {});
      await second.connect();
      try {
        const migrations: Migration[] = [{ name: "0001_slow.sql", sql: "SELECT pg_sleep(0.3); CREATE TABLE once (id integer)" }];
        const [a, b] = await Promise.all([applyMigrations(db, migrations), applyMigrations(second, migrations)]);
        expect([...a.applied, ...b.applied]).toEqual(["0001_slow.sql"]);
        expect([...a.alreadyApplied, ...b.alreadyApplied]).toEqual(["0001_slow.sql"]);
      } finally {
        await second.end();
      }
    });
  });
});
