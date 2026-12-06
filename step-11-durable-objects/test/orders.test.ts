/**
 * list_orders, get_sales_summary and create_order, end to end through MCP, as a
 * signed-in user whose company has the demo sales. Expected answers are worked
 * out a second way, from the raw spreadsheet rows.
 */
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor } from "../src/orders";
import { demoSpreadsheet, seedCompany, splitLines, withDb } from "./db-helpers";
import { companiesOf, connectUser, mcpClient, textOf } from "./helpers";

let client: Client;
let orgId: string;
let lines: ReturnType<typeof splitLines>;

beforeAll(async () => {
  const user = await connectUser({ name: "Orders Tests" });
  orgId = (await companiesOf(user.userId))[0]!.organizationId;
  await seedCompany(orgId);
  client = await mcpClient(user.accessToken);
  lines = splitLines(await demoSpreadsheet());
}, 60_000);

afterAll(async () => {
  await client?.close();
});

type Order = { order_no: string; order_date: string; customer: string; customer_email: string; total: number; lines: number };
async function page(args: Record<string, unknown>) {
  const result = await client.callTool({ name: "list_orders", arguments: args });
  expect(result.isError, textOf(result)).toBeFalsy();
  return result.structuredContent as { orders: Order[]; next_cursor: string | null };
}

async function failing(name: string, args: Record<string, unknown>) {
  return client
    .callTool({ name, arguments: args })
    .then((r) => ({ isError: r.isError === true, text: textOf(r) }))
    .catch((error: unknown) => ({ isError: true, text: String(error) }));
}

const ordersInDb = () => withDb(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n as number);

describe("list_orders", () => {
  it("pages through every order exactly once, newest first", async () => {
    const seen: Order[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const result: { orders: Order[]; next_cursor: string | null } = await page({ page_size: 37, ...(cursor ? { cursor } : {}) });
      seen.push(...result.orders);
      cursor = result.next_cursor;
      pages += 1;
    } while (cursor && pages < 20);
    const expected = new Set(lines.map((l) => l.order));
    expect(seen).toHaveLength(expected.size);
    expect(new Set(seen.map((o) => o.order_no))).toEqual(expected);
    const dates = seen.map((o) => o.order_date);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(pages).toBe(Math.ceil(expected.size / 37));
  });

  it("puts the next page's cursor in the text too, for clients that only read the text", async () => {
    const first = await client.callTool({ name: "list_orders", arguments: { page_size: 5 } });
    const { next_cursor } = first.structuredContent as { next_cursor: string | null };
    expect(next_cursor).toBeTruthy();
    expect(textOf(first)).toContain(next_cursor!);
    const second = await client.callTool({ name: "list_orders", arguments: { page_size: 5, cursor: next_cursor } });
    expect(second.isError, textOf(second)).toBeFalsy();
    const last = await client.callTool({ name: "list_orders", arguments: { customer: "khan", page_size: 50 } });
    expect((last.structuredContent as { next_cursor: string | null }).next_cursor).toBeNull();
    expect(textOf(last)).not.toContain("cursor");
  });

  it("each order's total is the sum of its lines", async () => {
    const { orders } = await page({ page_size: 50 });
    for (const order of orders) {
      const own = lines.filter((l) => l.order === order.order_no);
      expect(order.total, order.order_no).toBeCloseTo(own.reduce((s, l) => s + l.amount, 0), 2);
      expect(order.lines, order.order_no).toBe(own.length);
    }
  });

  it("filters by period, customer and product, and keeps the filters across pages", async () => {
    const november = await page({ from: "2026-11-01", to: "2026-11-30", page_size: 50 });
    expect(november.orders).toHaveLength(new Set(lines.filter((l) => l.date.startsWith("2026-11")).map((l) => l.order)).size);

    const khan = await page({ customer: "khan", page_size: 50 });
    expect(khan.orders.length).toBeGreaterThan(0);
    expect(khan.orders.every((o) => o.customer === "Khan General Store")).toBe(true);
    expect(khan.orders).toHaveLength(new Set(lines.filter((l) => l.email === "khan.store@mail.example").map((l) => l.order)).size);

    const ghee: Order[] = [];
    let cursor: string | null = null;
    do {
      const result: { orders: Order[]; next_cursor: string | null } = await page({ product: "ghee", page_size: 5, ...(cursor ? { cursor } : {}) });
      ghee.push(...result.orders);
      cursor = result.next_cursor;
    } while (cursor);
    expect(new Set(ghee.map((o) => o.order_no))).toEqual(new Set(lines.filter((l) => l.product === "Desi Ghee 1kg").map((l) => l.order)));
  });

  it("treats % and _ in a filter as plain characters, not wildcards", async () => {
    expect((await page({ customer: "%" })).orders).toEqual([]);
    expect((await page({ product: "_" })).orders).toEqual([]);
  });

  it("refuses a cursor it didn't hand out, saying to start again", async () => {
    const result = await failing("list_orders", { cursor: "not-a-real-cursor" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Start again without a cursor");
    expect(() => decodeCursor(encodeCursor({ d: "2026-11-30", i: 5 }))).not.toThrow();
    expect(() => decodeCursor(btoa(JSON.stringify({ d: "'; DROP TABLE orders; --", i: 1 })))).toThrow();
  });
});

describe("get_sales_summary", () => {
  it("by month: the totals match the spreadsheet, and the months add up to the total", async () => {
    const result = await client.callTool({ name: "get_sales_summary", arguments: { group_by: "month" } });
    const data = result.structuredContent as { totals: { orders: number; units: number; revenue: number }; rows: Array<{ month: string; revenue: number }> };
    expect(data.totals.revenue).toBeCloseTo(lines.reduce((s, l) => s + l.amount, 0), 2);
    expect(data.totals.units).toBe(lines.reduce((s, l) => s + l.quantity, 0));
    expect(data.totals.orders).toBe(new Set(lines.map((l) => l.order)).size);
    expect(data.rows.reduce((s, r) => s + r.revenue, 0)).toBeCloseTo(data.totals.revenue, 2);
  });

  it("by product and by customer, for one month, honoring the limit", async () => {
    for (const group_by of ["product", "customer"]) {
      const result = await client.callTool({ name: "get_sales_summary", arguments: { group_by, from: "2026-11-01", to: "2026-11-30", limit: 3 } });
      expect(result.isError, textOf(result)).toBeFalsy();
      const data = result.structuredContent as { rows: Array<{ revenue: number }> };
      expect(data.rows).toHaveLength(3);
      expect(data.rows[0]!.revenue).toBeGreaterThanOrEqual(data.rows[1]!.revenue);
    }
  });
});

describe("create_order", () => {
  it("records the order and its lines together, at today's list prices, and it shows up first in list_orders", async () => {
    const result = await client.callTool({
      name: "create_order",
      arguments: { customer_email: "Orders@AlNoor-Traders.example", items: [{ product: "sugar 1kg", quantity: 10 }, { product: "Cooking Oil 1L", quantity: 4 }] },
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    const order = result.structuredContent as { order_no: string; customer: string; lines: Array<{ product: string; unit_price: number; amount: number }>; total: number };
    expect(order.customer).toBe("Al-Noor Traders");
    expect(order.order_no).toMatch(/^SO-\d+$/);
    // The server copies the current list price: sugar 158 (after its price drop), cooking oil 560.
    expect(order.lines).toEqual([
      { line_no: 1, product: "Sugar 1kg", quantity: 10, unit_price: 158, amount: 1580 },
      { line_no: 2, product: "Cooking Oil 1L", quantity: 4, unit_price: 560, amount: 2240 },
    ]);
    expect(order.total).toBe(3820);
    const newest = (await page({ page_size: 1 })).orders[0]!;
    expect(newest.order_no).toBe(order.order_no);
    expect(newest.total).toBe(3820);
  });

  it("a later price change doesn't rewrite the order: the copy kept on purpose", async () => {
    const result = await client.callTool({ name: "create_order", arguments: { customer_email: "seabreeze@mail.example", items: [{ product: "Shampoo 360ml", quantity: 2 }] } });
    const order = result.structuredContent as { order_no: string };
    await withDb((db) => db.query("UPDATE products SET list_price = 999 WHERE org_id = $1 AND name = 'Shampoo 360ml'", [orgId]));
    try {
      const { orders } = await page({ customer: "Sea Breeze", page_size: 1 });
      expect(orders[0]).toMatchObject({ order_no: order.order_no, total: 1560 });
    } finally {
      await withDb((db) => db.query("UPDATE products SET list_price = 780 WHERE org_id = $1 AND name = 'Shampoo 360ml'", [orgId]));
    }
  });

  it("an unknown product saves nothing at all, even when the other lines are fine, and suggests names", async () => {
    const before = await ordersInDb();
    const result = await failing("create_order", { customer_email: "seabreeze@mail.example", items: [{ product: "Sugar 1kg", quantity: 1 }, { product: "Basmati Rice", quantity: 1 }] });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('no product named "Basmati Rice"');
    expect(result.text).toContain("Basmati Rice 5kg");
    expect(await ordersInDb()).toBe(before);
  });

  it("refuses an unknown customer, a repeated product, a future date and a zero quantity, saving nothing", async () => {
    const before = await ordersInDb();
    const unknown = await failing("create_order", { customer_email: "nobody@nowhere.example", items: [{ product: "Sugar 1kg", quantity: 1 }] });
    expect(unknown.text).toContain('No customer in your company has the email "nobody@nowhere.example"');
    const twice = await failing("create_order", { customer_email: "seabreeze@mail.example", items: [{ product: "Sugar 1kg", quantity: 1 }, { product: "SUGAR 1KG", quantity: 2 }] });
    expect(twice.text).toContain("listed twice");
    const future = await failing("create_order", { customer_email: "seabreeze@mail.example", order_date: "2099-01-01", items: [{ product: "Sugar 1kg", quantity: 1 }] });
    expect(future.text).toContain("future");
    const zero = await failing("create_order", { customer_email: "seabreeze@mail.example", items: [{ product: "Sugar 1kg", quantity: 0 }] });
    expect(zero.isError).toBe(true);
    for (const result of [unknown, twice, future, zero]) expect(result.isError).toBe(true);
    expect(await ordersInDb()).toBe(before);
  });

  it("ignores a price the model tries to set: the server decides the price", async () => {
    const result = await client.callTool({
      name: "create_order",
      arguments: { customer_email: "seabreeze@mail.example", items: [{ product: "Bath Soap 120g", quantity: 12, unit_price: 1 }], unit_price: 1, total: 1 },
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect((result.structuredContent as { total: number }).total).toBe(1500);
  });
});
