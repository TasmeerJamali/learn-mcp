/**
 * The three sales tools against real data. Expected answers are worked out a
 * second way, in plain TypeScript from the raw spreadsheet rows, never by
 * running the same SQL again, so a wrong query can't agree with itself.
 */
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DatabaseError, readDatabaseUrl, readOnly } from "../src/db";
import { QUESTION_NAMES } from "../src/sales";
import { databaseUrl, demoSpreadsheet, seedCompany, splitLines, withDb } from "./db-helpers";
import { companiesOf, connectUser, mcpClient, textOf } from "./helpers";

let client: Client;
let lines: ReturnType<typeof splitLines>;
let rawRows: Awaited<ReturnType<typeof demoSpreadsheet>>;

beforeAll(async () => {
  const user = await connectUser({ name: "Sales Tests" });
  await seedCompany((await companiesOf(user.userId))[0]!.organizationId);
  client = await mcpClient(user.accessToken);
  rawRows = await demoSpreadsheet();
  lines = splitLines(rawRows);
}, 60_000);

afterAll(async () => {
  await client?.close();
});

async function ask(args: Record<string, unknown>) {
  const result = await client.callTool({ name: "answer_business_question", arguments: args });
  expect(result.isError, textOf(result)).toBeFalsy();
  return result.structuredContent as { rows: Array<Record<string, any>>; period: { from: string | null; to: string | null } };
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const round2 = (n: number) => Math.round(n * 100) / 100;

describe("answer_business_question", () => {
  it("monthly_revenue: every month's revenue and order count match the spreadsheet", async () => {
    const { rows } = await ask({ question: "monthly_revenue" });
    const months = [...new Set(lines.map((l) => l.date.slice(0, 7)))].sort();
    expect(rows.map((r) => r.month)).toEqual(months);
    for (const row of rows) {
      const inMonth = lines.filter((l) => l.date.startsWith(row.month));
      expect(row.revenue, row.month).toBeCloseTo(sum(inMonth.map((l) => l.amount)), 2);
      expect(row.orders, row.month).toBe(new Set(inMonth.map((l) => l.order)).size);
    }
    expect(sum(rows.map((r) => r.revenue))).toBeCloseTo(sum(lines.map((l) => l.amount)), 2);
  });

  it("top_customers for one month: the biggest buyer of November 2026, by email, not by the name typed", async () => {
    const november = lines.filter((l) => l.date >= "2026-11-01" && l.date <= "2026-11-30");
    const byCustomer = new Map<string, number>();
    for (const l of november) byCustomer.set(l.email, (byCustomer.get(l.email) ?? 0) + l.amount);
    const expected = [...byCustomer.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);

    const { rows, period } = await ask({ question: "top_customers", from: "2026-11-01", to: "2026-11-30", limit: 3 });
    expect(period).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(rows).toHaveLength(3);
    rows.forEach((row, i) => expect(row.revenue).toBeCloseTo(expected[i]![1], 2));
  });

  it("top_products ranks by revenue and honors the limit", async () => {
    const byProduct = new Map<string, number>();
    for (const l of lines) byProduct.set(l.product, (byProduct.get(l.product) ?? 0) + l.amount);
    const expected = [...byProduct.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
    const { rows } = await ask({ question: "top_products", limit: 5 });
    expect(rows.map((r) => r.product)).toEqual(expected.map(([name]) => name));
    rows.forEach((row, i) => expect(row.revenue).toBeCloseTo(expected[i]![1], 2));
  });

  it("revenue_by_category: one row per category, shares add up to 100, and 'Personal care' is not a separate category", async () => {
    const { rows } = await ask({ question: "revenue_by_category" });
    expect(rows.map((r) => r.category).sort()).toEqual(["Beverages", "Grocery", "Household", "Personal Care", "Stationery"]);
    expect(sum(rows.map((r) => r.share_percent))).toBeCloseTo(100, 0);
    expect(sum(rows.map((r) => r.revenue))).toBeCloseTo(sum(lines.map((l) => l.amount)), 2);
    // Dishwashing liquid counts under Household, the category most of its rows carry.
    const household = rows.find((r) => r.category === "Household")!;
    const householdProducts = ["Dishwashing Liquid 500ml", "Laundry Detergent 1kg", "Floor Cleaner 1L", "Garbage Bags (30 pack)"];
    expect(household.revenue).toBeCloseTo(sum(lines.filter((l) => householdProducts.includes(l.product)).map((l) => l.amount)), 2);
  });

  it("revenue_by_city files each customer under the city they are in now (Al-Noor Traders: Islamabad)", async () => {
    const { rows } = await ask({ question: "revenue_by_city" });
    const alNoor = sum(lines.filter((l) => l.email === "orders@alnoor-traders.example").map((l) => l.amount));
    const otherIslamabad = sum(lines.filter((l) => l.city === "Islamabad" && l.email !== "orders@alnoor-traders.example").map((l) => l.amount));
    expect(rows.find((r) => r.city === "Islamabad")?.revenue).toBeCloseTo(alNoor + otherIslamabad, 2);
  });

  it("average_order_value: revenue divided by orders, month by month", async () => {
    const { rows } = await ask({ question: "average_order_value", from: "2026-03-01", to: "2026-03-31" });
    expect(rows).toHaveLength(1);
    const march = lines.filter((l) => l.date.startsWith("2026-03"));
    const orders = new Set(march.map((l) => l.order)).size;
    expect(rows[0]!.orders).toBe(orders);
    expect(rows[0]!.average_order).toBeCloseTo(round2(sum(march.map((l) => l.amount)) / orders), 2);
  });

  it("repeat_customers lists only customers with two or more orders", async () => {
    const { rows } = await ask({ question: "repeat_customers", limit: 50 });
    const orderCount = new Map<string, Set<string>>();
    for (const l of lines) orderCount.set(l.email, (orderCount.get(l.email) ?? new Set()).add(l.order));
    expect(rows).toHaveLength([...orderCount.values()].filter((orders) => orders.size >= 2).length);
    expect(rows.map((r) => r.customer)).not.toContain("Sunrise Mart");
    expect(rows.every((r) => r.orders >= 2)).toBe(true);
  });

  it("lapsed_customers finds Sunrise Mart, whose only order was on 2026-03-07", async () => {
    const { rows } = await ask({ question: "lapsed_customers", limit: 50 });
    const latest = lines.map((l) => l.date).sort().at(-1)!;
    const days = (Date.parse(latest) - Date.parse("2026-03-07")) / 86_400_000;
    expect(rows.find((r) => r.customer === "Sunrise Mart")).toMatchObject({ last_order: "2026-03-07", days_since_last_order: days, orders: 1 });
    expect(rows.every((r) => r.days_since_last_order > 60)).toBe(true);
  });

  it("unsold_products: on one day, everything not sold that day", async () => {
    const day = lines[0]!.date;
    const soldThatDay = new Set(lines.filter((l) => l.date === day).map((l) => l.product));
    const { rows } = await ask({ question: "unsold_products", from: day, to: day, limit: 50 });
    expect(rows).toHaveLength(18 - soldThatDay.size);
    for (const row of rows) expect(soldThatDay.has(row.product)).toBe(false);
  });

  it("price_changes shows the copy kept on purpose: past sales keep their price, list_price is today's", async () => {
    const { rows } = await ask({ question: "price_changes", limit: 50 });
    expect(rows.map((r) => r.product).sort()).toEqual(["Black Tea 950g", "Chakki Atta 10kg", "Cooking Oil 1L", "Sugar 1kg"]);
    expect(rows.find((r) => r.product === "Cooking Oil 1L")).toMatchObject({ first_price: 520, latest_price: 560, list_price: 560, distinct_prices: 2 });
    expect(rows.find((r) => r.product === "Sugar 1kg")).toMatchObject({ first_price: 165, latest_price: 158, list_price: 158 });
  });

  it("an empty period answers with no rows, not an error", async () => {
    for (const question of QUESTION_NAMES.filter((q) => q !== "unsold_products")) {
      const { rows } = await ask({ question, from: "2020-01-01", to: "2020-01-31" });
      expect(rows, question).toEqual([]);
    }
  });
});

describe("inputs the model might get wrong", () => {
  async function failing(args: Record<string, unknown>) {
    return client
      .callTool({ name: "answer_business_question", arguments: args })
      .then((r) => ({ isError: r.isError === true, text: textOf(r) }))
      .catch((error: unknown) => ({ isError: true, text: String(error) }));
  }

  it("refuses a question that isn't on the list, a day that doesn't exist and a period that ends before it starts", async () => {
    expect((await failing({ question: "drop_everything" })).isError).toBe(true);
    const badDay = await failing({ question: "monthly_revenue", from: "2026-02-30" });
    expect(badDay).toMatchObject({ isError: true });
    expect(badDay.text).toContain("doesn't exist");
    const backwards = await failing({ question: "monthly_revenue", from: "2026-11-30", to: "2026-11-01" });
    expect(backwards.isError).toBe(true);
    expect(backwards.text).toContain("Swap them");
    expect((await failing({ question: "top_products", limit: 0 })).isError).toBe(true);
  });

  it("SQL sent as an extra argument is never run", async () => {
    const result = await client.callTool({
      name: "answer_business_question",
      arguments: { question: "monthly_revenue", sql: "DELETE FROM customers", query: "DROP TABLE orders" },
    });
    expect(result.isError).toBeFalsy();
    const counts = await withDb(async (db) => (await db.query("SELECT (SELECT count(*) FROM customers)::int AS c, to_regclass('public.orders') IS NOT NULL AS orders")).rows[0]);
    expect(counts.c).toBeGreaterThan(0);
    expect(counts.orders).toBe(true);
  });
});

describe("describe_schema", () => {
  it("describes the six tables with their keys and links, and the company's own row counts, without any rows of data", async () => {
    const result = await client.callTool({ name: "describe_schema", arguments: {} });
    const data = result.structuredContent as { tables: Array<{ table: string; primaryKey: string; foreignKeys: string[]; rowsInYourCompany: number }>; salesHistory: any };
    expect(data.tables.map((t) => t.table)).toEqual(["categories", "customers", "products", "orders", "order_items", "staging.flat_sales"]);
    const byName = new Map(data.tables.map((t) => [t.table, t]));
    expect(byName.get("order_items")?.primaryKey).toBe("PRIMARY KEY (org_id, order_id, line_no)");
    expect(byName.get("order_items")?.foreignKeys).toEqual(
      expect.arrayContaining(["FOREIGN KEY (org_id, order_id) REFERENCES orders(org_id, order_id) ON DELETE CASCADE"]),
    );
    expect(byName.get("customers")?.rowsInYourCompany).toBe(new Set(lines.map((l) => l.email)).size);
    expect(byName.get("staging.flat_sales")?.rowsInYourCompany).toBe(rawRows.length);
    expect(data.salesHistory.orders).toBe(new Set(lines.map((l) => l.order)).size);
    // Structure only: no customer, email or product from the data.
    const text = textOf(result);
    for (const leak of ["Al-Noor", "alnoor", "Sunrise", "Basmati"]) expect(text).not.toContain(leak);
  });
});

describe("compare_designs", () => {
  async function compare(comparison: string) {
    const result = await client.callTool({ name: "compare_designs", arguments: { comparison } });
    expect(result.isError, textOf(result)).toBeFalsy();
    return result.structuredContent as { flat: Array<Record<string, any>>; normalized: Array<Record<string, any>>; findings: string[] };
  }

  it("customer_details explains the two cities: the spreadsheet copies the city onto every row", async () => {
    const { flat, normalized, findings } = await compare("customer_details");
    const alNoorCities = flat.filter((r) => r.customer_key === "orders@alnoor-traders.example").map((r) => r.city).sort();
    expect([...new Set(alNoorCities)]).toEqual(["Islamabad", "Lahore"]);
    expect(normalized.find((r) => r.customer_key === "orders@alnoor-traders.example")).toMatchObject({ city: "Islamabad" });
    expect(flat.filter((r) => r.customer_key === "khan.store@mail.example").map((r) => r.name)).toEqual(
      expect.arrayContaining(["Khan General Store", "Khan Gen. Store"]),
    );
    expect(findings.join(" ")).toContain("update anomaly");
  });

  it("revenue_by_category finds the inconsistent categories and the revenue hidden in multi-product cells", async () => {
    const { flat, normalized, findings } = await compare("revenue_by_category");
    expect(flat.map((r) => r.key)).toEqual(expect.arrayContaining(["Cleaning", "Personal care"]));
    expect(normalized.map((r) => r.key)).not.toContain("Cleaning");
    const multiCell = rawRows.filter((r) => r.unit_price.includes(";"));
    const hidden = sum(splitLines(multiCell).map((l) => l.amount));
    expect(sum(normalized.map((r) => r.revenue)) - sum(flat.map((r) => r.revenue))).toBeCloseTo(hidden, 2);
    expect(findings.join(" ")).toContain(`${multiCell.length} spreadsheet rows hold several products in one cell`);
  });

  it("top_customers shows one customer split across two typed names", async () => {
    const { flat, normalized } = await compare("top_customers");
    expect(flat.map((r) => r.key)).toEqual(expect.arrayContaining(["Khan General Store", "Khan Gen. Store"]));
    expect(normalized.map((r) => r.key)).not.toContain("Khan Gen. Store");
  });

  it("revenue_by_city and product_prices explain their differences", async () => {
    const byCity = await compare("revenue_by_city");
    expect(byCity.findings.join(" ")).toContain("city each customer is in now");
    const prices = await compare("product_prices");
    const dish = prices.flat.find((r) => r.product === "Dishwashing Liquid 500ml");
    expect(dish?.categories).toBe("Cleaning, Household");
    expect(prices.normalized.find((r) => r.product === "Dishwashing Liquid 500ml")).toMatchObject({ category: "Household" });
    expect(prices.findings.join(" ")).toContain("copy kept on purpose");
  });
});

describe("the database door (src/db.ts)", () => {
  it("runs every call in a READ ONLY transaction: Postgres itself refuses a write", async () => {
    await expect(readOnly(databaseUrl(), (query) => query("INSERT INTO categories (org_id, name) VALUES ('demo-company', 'Sneaky')"))).rejects.toThrow(
      DatabaseError,
    );
    const sneaky = await withDb(async (db) => (await db.query("SELECT count(*)::int AS n FROM categories WHERE name = 'Sneaky'")).rows[0].n);
    expect(sneaky).toBe(0);
  });

  it("survives the connection dropping mid-call: the error is handled, not an unhandled crash", async () => {
    // The server ends this very connection, the way Neon does when it suspends or restarts.
    const outcome = await readOnly(databaseUrl(), (query) => query("SELECT pg_terminate_backend(pg_backend_pid())")).then(
      () => "no error",
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(DatabaseError);
  });

  it("says the database couldn't be reached, without the address or password, when it is down", async () => {
    const down = databaseUrl().replace(/:(\d+)\//, ":1/");
    const outcome = await readOnly(down, (query) => query("SELECT 1")).catch((error: unknown) => error as Error);
    expect(outcome).toBeInstanceOf(DatabaseError);
    expect((outcome as Error).message).toBe("The sales database couldn't be reached.");
  });

  it("refuses to start without a postgres:// connection string, instead of falling back to anything", () => {
    expect(() => readDatabaseUrl({})).toThrow(/DATABASE_URL/);
    expect(() => readDatabaseUrl({ DATABASE_URL: "" })).toThrow(/DATABASE_URL/);
    expect(() => readDatabaseUrl({ DATABASE_URL: "https://example.com" })).toThrow(/DATABASE_URL/);
    expect(readDatabaseUrl({ DATABASE_URL: databaseUrl() })).toBe(databaseUrl());
  });

  it("closes every connection it opens", async () => {
    const pids = await Promise.all(
      Array.from({ length: 5 }, () => readOnly(databaseUrl(), async (query) => (await query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))[0]!.pid)),
    );
    // A closed connection's server process exits a moment after the client says goodbye.
    let open = pids.length;
    for (let attempt = 0; attempt < 40 && open > 0; attempt += 1) {
      open = await withDb(async (db) => (await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ANY($1::int[])", [pids])).rows[0].n);
      if (open) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(open).toBe(0);
  });
});

