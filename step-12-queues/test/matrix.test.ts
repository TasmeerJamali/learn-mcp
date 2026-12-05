/**
 * The data matrix (book lesson 19.12): act as one company against every table
 * and every tool, and find nothing of another company's. Two companies, A and B,
 * both have the demo sales; B also has a customer and a product of its own, so
 * any leak of B's rows into A's answers shows up by name.
 *
 * Groups, as in the book:
 *   1. each table, as stockroom_app: no company set sees nothing; company A sees only A's rows
 *   2. writes that must be refused
 *   3. one shared connection, companies alternating: nothing carries over
 *   4. the roles themselves (the role check, and rolbypassrls)
 *   5. through the tools: nothing of B's in A's answers, identical "not found", calls at once
 */
import type { Client as McpClient } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_ROLE, checkRoles } from "../src/role-check";
import { seedCompany, withApp, withDb } from "./db-helpers";
import { companiesOf, connectUser, mcpClient, textOf } from "./helpers";

const B_CUSTOMER = "Bilal Only Traders";
const B_EMAIL = "bilal.only@mail.example";
const B_PRODUCT = "Saffron Strands 10g";

let a: { orgId: string; token: string };
let b: { orgId: string; token: string };
let clientA: McpClient;

/** The tables stockroom_app may read, and how many rows company A has in each. */
const READABLE = ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales", "company_settings", "policy_documents", "policy_passages"];
const rowsOf = (orgId: string) =>
  withDb(async (db) => {
    const counts: Record<string, number> = {};
    for (const table of READABLE) counts[table] = (await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId])).rows[0].n;
    return counts;
  });

beforeAll(async () => {
  const ua = await connectUser({ name: "Matrix A" });
  const ub = await connectUser({ name: "Matrix B" });
  a = { orgId: (await companiesOf(ua.userId))[0]!.organizationId, token: ua.accessToken };
  b = { orgId: (await companiesOf(ub.userId))[0]!.organizationId, token: ub.accessToken };
  await seedCompany(a.orgId);
  await seedCompany(b.orgId);
  // B's own customer, product and order (written as the superuser, which skips the policies).
  await withDb(async (db) => {
    await db.query("BEGIN");
    await db.query(`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 900, $2, $3, 'Gilgit')`, [b.orgId, B_CUSTOMER, B_EMAIL]);
    await db.query(`INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ($1, 950, 1, $2, 4800)`, [b.orgId, B_PRODUCT]);
    await db.query(`INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 9000, 'SO-B-1', 900, '2026-11-20')`, [b.orgId]);
    await db.query(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 9000, 1, 950, 500, 4800)`, [b.orgId]);
    await db.query("COMMIT");
  });
  clientA = await mcpClient(a.token);
}, 90_000);

afterAll(async () => {
  await clientA?.close();
});

describe("1. every table, as stockroom_app", () => {
  it("with no company set, sees nothing in any table", async () => {
    await withApp(async (db) => {
      for (const table of READABLE) {
        expect((await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, table).toBe(0);
      }
    });
  });

  it("with company A set, sees all of A's rows and only A's rows", async () => {
    const expected = await rowsOf(a.orgId);
    await withApp(async (db) => {
      await db.query("BEGIN READ ONLY");
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [a.orgId]);
      for (const table of READABLE) {
        const { rows: [row] } = await db.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM ${table}`, [a.orgId]);
        expect(row, table).toEqual({ n: expected[table], others: 0 });
      }
      await db.query("COMMIT");
    });
  });

  it("can't read the normalization's staging steps or the migrations table at all", async () => {
    await withApp(async (db) => {
      for (const table of ["staging.order_lines_1nf", "staging.orders_2nf", "staging.products_2nf", "staging.order_lines_2nf", "schema_migrations"]) {
        await expect(db.query(`SELECT 1 FROM ${table} LIMIT 1`), table).rejects.toThrow(/permission denied/);
      }
    });
  });
});

describe("2. writes that must be refused", () => {
  /** Runs `work` as stockroom_app inside one transaction for company A, then rolls everything back. */
  const asA = (work: (db: import("pg").Client) => Promise<void>) =>
    withApp(async (db) => {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [a.orgId]);
      try {
        await work(db);
      } finally {
        await db.query("ROLLBACK");
      }
    });

  it("A can't insert a row for B (the policy's WITH CHECK)", async () => {
    await asA(async (db) => {
      await expect(db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Planted')", [b.orgId])).rejects.toThrow(/row-level security/);
    });
    await asA(async (db) => {
      await expect(
        db.query(`INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Planted', 'planted@mail.example', 'X')`, [b.orgId]),
      ).rejects.toThrow(/row-level security/);
    });
  });

  it("A can't move its own row into B by updating org_id", async () => {
    await asA(async (db) => {
      const { rows: [created] } = await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Movable') RETURNING category_id", [a.orgId]);
      await expect(db.query("UPDATE categories SET org_id = $1 WHERE category_id = $2", [b.orgId, created.category_id])).rejects.toThrow(/row-level security/);
    });
  });

  it("A's updates and deletes of B's rows change nothing", async () => {
    await asA(async (db) => {
      expect((await db.query("UPDATE customers SET city = 'Planted' WHERE org_id = $1", [b.orgId])).rowCount).toBe(0);
      expect((await db.query("DELETE FROM order_items WHERE org_id = $1", [b.orgId])).rowCount).toBe(0);
      expect((await db.query("UPDATE products SET list_price = 1 WHERE name = $1", [B_PRODUCT])).rowCount).toBe(0);
    });
    expect(await withDb(async (db) => (await db.query("SELECT city FROM customers WHERE org_id = $1 AND customer_id = 900", [b.orgId])).rows[0].city)).toBe("Gilgit");
  });

  it("an order line in A can't point at B's product (the foreign key includes org_id)", async () => {
    await asA(async (db) => {
      await expect(
        db.query("INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 1, 99, 950, 1, 1)", [a.orgId]),
      ).rejects.toThrow(/foreign key/);
    });
  });

  it("A's own write works (the control), and stockroom_app can't TRUNCATE or change the schema", async () => {
    await asA(async (db) => {
      expect((await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Control')", [a.orgId])).rowCount).toBe(1);
    });
    await withApp(async (db) => {
      await expect(db.query("TRUNCATE orders")).rejects.toThrow(/permission denied/);
      await expect(db.query("CREATE TABLE sneaky (id integer)")).rejects.toThrow(/permission denied/);
      await expect(db.query("ALTER TABLE customers DISABLE ROW LEVEL SECURITY")).rejects.toThrow(/must be owner/);
    });
  });
});

describe("3. one shared connection, companies alternating", () => {
  it("200 transactions, A then B: each sees only its own company, and between them the connection sees nothing", async () => {
    const own = { [a.orgId]: (await rowsOf(a.orgId)).customers, [b.orgId]: (await rowsOf(b.orgId)).customers };
    await withApp(async (db) => {
      for (let i = 0; i < 200; i += 1) {
        const orgId = i % 2 ? b.orgId : a.orgId;
        await db.query("BEGIN READ ONLY");
        await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        const { rows: [inside] } = await db.query("SELECT count(*)::int AS n, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM customers", [orgId]);
        await db.query("COMMIT");
        expect(inside).toEqual({ n: own[orgId], others: 0 });
        const { rows: [between] } = await db.query("SELECT count(*)::int AS n, coalesce(current_setting('app.tenant_id', true), '') AS tenant FROM customers");
        expect(between).toEqual({ n: 0, tenant: "" });
      }
    });
  });
});

describe("4. the roles themselves", () => {
  it("stockroom_app can't skip row-level security (rolbypassrls is false)", async () => {
    const role = await withDb(async (db) => (await db.query("SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = $1", [APP_ROLE])).rows[0]);
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false });
  });

  it("the role check passes: every company table forced, policies on org_id, no TRUNCATE, no bypass", async () => {
    const result = await withDb((db) => checkRoles(db, "neondb_owner"));
    expect(result.problems).toEqual([]);
    expect(result.checked.tables).toHaveLength(16);
  });
});

describe("5. through the tools", () => {
  /** Every tool A can call, with arguments that touch every table. */
  const calls: Array<[string, Record<string, unknown>]> = [
    ["describe_schema", {}],
    ["compare_designs", { comparison: "customer_details" }],
    ["compare_designs", { comparison: "top_customers" }],
    ["compare_designs", { comparison: "product_prices" }],
    ["list_orders", { page_size: 50 }],
    ["list_orders", { customer: "Bilal", page_size: 50 }],
    ["list_orders", { product: "Saffron", page_size: 50 }],
    ["get_sales_summary", { group_by: "month" }],
    ["get_sales_summary", { group_by: "product", limit: 50 }],
    ["get_sales_summary", { group_by: "customer", limit: 50 }],
    ["answer_business_question", { question: "top_customers", limit: 50 }],
    ["answer_business_question", { question: "top_products", limit: 50 }],
    ["answer_business_question", { question: "unsold_products", from: "2020-01-01", to: "2020-01-31", limit: 50 }],
    ["answer_business_question", { question: "revenue_by_city" }],
  ];

  it("A's answers from every tool contain nothing of B's, and A still gets its own data", async () => {
    for (const [name, args] of calls) {
      const result = await clientA.callTool({ name, arguments: args });
      expect(result.isError, `${name}: ${textOf(result)}`).toBeFalsy();
      const everything = JSON.stringify(result);
      for (const leak of [B_CUSTOMER, B_EMAIL, B_PRODUCT, "Gilgit", "SO-B-1"]) expect(everything, `${name} ${JSON.stringify(args)}`).not.toContain(leak);
    }
    const mine = await clientA.callTool({ name: "list_orders", arguments: { page_size: 50 } });
    expect((mine.structuredContent as { orders: unknown[] }).orders).toHaveLength(50);
  });

  it("B's customer gets the same 'not found' as a customer that exists nowhere", async () => {
    const reply = async (email: string) => {
      const result = await clientA.callTool({ name: "create_order", arguments: { customer_email: email, items: [{ product: "Sugar 1kg", quantity: 1 }] } });
      expect(result.isError).toBe(true);
      return textOf(result).replace(email, "<email>");
    };
    expect(await reply(B_EMAIL)).toBe(await reply("ghost@nowhere.example"));
  });

  it("B's product gets the same 'not found' as a product that exists nowhere", async () => {
    const reply = async (product: string) => {
      const result = await clientA.callTool({ name: "create_order", arguments: { customer_email: "seabreeze@mail.example", items: [{ product, quantity: 1 }] } });
      expect(result.isError).toBe(true);
      return textOf(result).replace(product, "<product>");
    };
    expect(await reply(B_PRODUCT)).toBe(await reply("Moon Dust 10g"));
  });

  it("20 pairs of A and B calls at once each get their own company's answer", async () => {
    const clientB = await mcpClient(b.token);
    try {
      const customersSeen = async (client: McpClient) => {
        const result = await client.callTool({ name: "describe_schema", arguments: {} });
        expect(result.isError, textOf(result)).toBeFalsy();
        return (result.structuredContent as { tables: Array<{ table: string; rowsInYourCompany: number }> }).tables.find((t) => t.table === "customers")!.rowsInYourCompany;
      };
      // 40 calls at once: each opens its own connection here (Hyperdrive pools them in production),
      // so stay well under the test Postgres's 100-connection limit, with other test files running too.
      const results = await Promise.all(Array.from({ length: 20 }, () => Promise.all([customersSeen(clientA), customersSeen(clientB)])));
      const own = { a: (await rowsOf(a.orgId)).customers ?? 0, b: (await rowsOf(b.orgId)).customers ?? 0 };
      expect(own.b).toBe(own.a + 1);
      for (const [seenA, seenB] of results) expect([seenA, seenB]).toEqual([own.a, own.b]);
    } finally {
      await clientB.close();
    }
  });
});

