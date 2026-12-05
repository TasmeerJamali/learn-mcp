/**
 * Step 09's screens as a host sees them through MCP: which tools point to a
 * widget and which page each gets; that every page is one self-contained MCP
 * Apps page with no company data in it; that each widget reads every field its
 * tool returns (the widgets' own readers run here against the real results);
 * that the order form lists only the caller's company and records nothing; and
 * that each tool a widget calls back re-checks the caller's company.
 */
import type { Client } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PAYLOAD_BUDGET, WIDGET_PAGE_BUDGET } from "../src/widgets";
import { readForm } from "../widgets/order-form/data.ts";
import { readOrders } from "../widgets/orders-table/data.ts";
import { readSummary } from "../widgets/sales-chart/data.ts";
import { seedCompany, withDb } from "./db-helpers";
import { companiesOf, connectUser, mcpClient, textOf } from "./helpers";

let a: Client;
let b: Client;
let orgA: string;
let orgB: string;

type Meta = { ui?: { resourceUri?: string }; "ui/resourceUri"?: string };
type Result = Awaited<ReturnType<Client["callTool"]>>;
const structured = (result: Result) => result.structuredContent as Record<string, any>;

beforeAll(async () => {
  const userA = await connectUser({ name: "Widgets A" });
  const userB = await connectUser({ name: "Widgets B" });
  orgA = (await companiesOf(userA.userId))[0]!.organizationId;
  orgB = (await companiesOf(userB.userId))[0]!.organizationId;
  await seedCompany(orgA);
  await seedCompany(orgB);
  // Rows only one company has, so a screen that leaks the other's would show them.
  await withDb(async (db) => {
    await db.query(`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 900, 'B Only Mart', 'b.only@mail.example', 'Skardu')`, [orgB]);
    await db.query(`INSERT INTO products (org_id, product_id, category_id, name, list_price, sku) VALUES ($1, 960, 1, 'B Only Saffron', 4800, 'BOS-901')`, [orgB]);
    await db.query(`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 901, 'A Only Traders', 'a.only@mail.example', 'Gilgit')`, [orgA]);
  });
  a = await mcpClient(userA.accessToken);
  b = await mcpClient(userB.accessToken);
  const settings = await b.callTool({ name: "update_company_settings", arguments: { currency: "USD", sales_threshold: 500 } });
  expect(settings.isError, textOf(settings)).toBeFalsy();
}, 120_000);

afterAll(async () => {
  await a?.close();
  await b?.close();
});

async function linkedTools(client: Client) {
  const { tools } = await client.listTools();
  return Object.fromEntries(tools.filter((t) => (t._meta as Meta | undefined)?.ui?.resourceUri).map((t) => [t.name, t]));
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("which tools show a screen", () => {
  it("list_orders, get_sales_summary and open_order_form each name their own ui:// page, and no other tool names one", async () => {
    const linked = await linkedTools(a);
    expect(Object.keys(linked).sort()).toEqual(["get_sales_summary", "list_orders", "open_order_form"]);
    const uri = (name: string) => (linked[name]!._meta as Meta).ui!.resourceUri!;
    expect(uri("list_orders")).toMatch(/^ui:\/\/stockroom\/orders-table\.[0-9a-f]{12}\.html$/);
    expect(uri("get_sales_summary")).toMatch(/^ui:\/\/stockroom\/sales-chart\.[0-9a-f]{12}\.html$/);
    expect(uri("open_order_form")).toMatch(/^ui:\/\/stockroom\/order-form\.[0-9a-f]{12}\.html$/);
    // The older key some hosts still read points to the same page.
    for (const tool of Object.values(linked)) expect((tool._meta as Meta)["ui/resourceUri"]).toBe((tool._meta as Meta).ui!.resourceUri);
  });

  it("each linked tool's description says which screen it shows, and create_order points to the form", async () => {
    const { tools } = await a.listTools();
    const description = (name: string) => tools.find((t) => t.name === name)?.description ?? "";
    expect(description("list_orders")).toMatch(/table/i);
    expect(description("get_sales_summary")).toMatch(/chart/i);
    expect(description("open_order_form")).toMatch(/form/i);
    expect(description("create_order")).toContain("open_order_form");
    expect(tools.find((t) => t.name === "open_order_form")?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });
});

describe("the pages", () => {
  it("each is listed and reads back as one MCP Apps page", async () => {
    const linked = await linkedTools(a);
    const { resources } = await a.listResources();
    for (const tool of Object.values(linked)) {
      const uri = (tool._meta as Meta).ui!.resourceUri!;
      expect(resources.find((r) => r.uri === uri), uri).toMatchObject({ uri, mimeType: RESOURCE_MIME_TYPE });
      const { contents } = await a.readResource({ uri });
      expect(contents).toHaveLength(1);
      expect(contents[0]).toMatchObject({ uri, mimeType: RESOURCE_MIME_TYPE });
      expect((contents[0] as { text: string }).text.startsWith("<!doctype html>")).toBe(true);
    }
  });

  it("is self-contained: no outside scripts, styles, fonts, frames or connections", async () => {
    for (const tool of Object.values(await linkedTools(a))) {
      const uri = (tool._meta as Meta).ui!.resourceUri!;
      const { contents } = await a.readResource({ uri });
      const html = (contents[0] as { text: string }).text;
      expect(html, uri).not.toMatch(/<script[^>]*\bsrc\s*=/i);
      expect(html, uri).not.toMatch(/<link\b/i);
      expect(html, uri).not.toMatch(/@import/i);
      const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
      expect(css, uri).not.toMatch(/url\(|@font-face/i);
      expect(html, uri).not.toMatch(/<iframe\b/i);
      // One inline script, ended only by its own closing tag ("<script>" may appear inside it as a string).
      expect(html.match(/<script\b/gi)?.length ?? 0, uri).toBeGreaterThanOrEqual(1);
      expect(html.match(/<\/script/gi), uri).toHaveLength(1);
      expect(html.endsWith("</script>\n</body>\n</html>\n"), uri).toBe(true);
      // No outside origins declared, so the host's default applies: the page can't connect anywhere.
      expect((contents[0] as { _meta?: { ui?: { csp?: unknown } } })._meta?.ui?.csp, uri).toBeUndefined();
    }
  });

  it("carries no company data: every company gets the same page, under the size budget", async () => {
    const forA = await linkedTools(a);
    const forB = await linkedTools(b);
    for (const name of Object.keys(forA)) {
      const uri = (forA[name]!._meta as Meta).ui!.resourceUri!;
      expect((forB[name]!._meta as Meta).ui!.resourceUri).toBe(uri);
      const pageA = ((await a.readResource({ uri })).contents[0] as { text: string }).text;
      const pageB = ((await b.readResource({ uri })).contents[0] as { text: string }).text;
      expect(pageB).toBe(pageA);
      expect(pageA).not.toContain("@mail.example");
      expect(pageA).not.toContain("Al-Noor");
      expect(new TextEncoder().encode(pageA).length, uri).toBeLessThan(WIDGET_PAGE_BUDGET);
    }
  });

  it("names each page by its content, so a host that caches pages fetches the new one after a deploy", async () => {
    for (const tool of Object.values(await linkedTools(a))) {
      const uri = (tool._meta as Meta).ui!.resourceUri!;
      const html = ((await a.readResource({ uri })).contents[0] as { text: string }).text;
      expect(uri).toContain(`.${(await sha256(html)).slice(0, 12)}.html`);
    }
  });
});

describe("what each widget is given, and reads", () => {
  it("list_orders gives the table the company's currency, big-sale threshold and the filters for the next page, and the table reads every field", async () => {
    const result = await b.callTool({ name: "list_orders", arguments: { from: "2026-11-01", to: "2026-11-30", page_size: 5 } });
    expect(result.isError, textOf(result)).toBeFalsy();
    const content = structured(result);
    expect(content.display).toEqual({ currency: "USD", big_sale: 500 });
    expect(content.filters).toEqual({ from: "2026-11-01", to: "2026-11-30", customer: null, product: null, page_size: 5 });
    const read = readOrders(content)!;
    expect(read.orders).toEqual(content.orders);
    expect(read.next_cursor).toBe(content.next_cursor);
    expect(read.filters).toEqual(content.filters);
    expect(read.display).toEqual(content.display);
  });

  it("get_sales_summary gives the chart the period, totals, rows and limit, and the chart reads them for each grouping", async () => {
    for (const group_by of ["month", "product", "customer"] as const) {
      const result = await a.callTool({ name: "get_sales_summary", arguments: { group_by, limit: 5 } });
      expect(result.isError, textOf(result)).toBeFalsy();
      const content = structured(result);
      expect(content.display).toEqual({ currency: "PKR", big_sale: 0 });
      expect(content.limit).toBe(5);
      const read = readSummary(content)!;
      expect(read.group_by).toBe(group_by);
      expect(read.totals).toEqual(content.totals);
      expect(read.bars.map((bar) => bar.key)).toEqual(content.rows.map((row: Record<string, unknown>) => row[group_by]));
      expect(read.bars.map((bar) => bar.revenue)).toEqual(content.rows.map((row: Record<string, unknown>) => row.revenue));
      const count = group_by === "product" ? "units" : "orders";
      expect(read.bars.map((bar) => bar.count)).toEqual(content.rows.map((row: Record<string, unknown>) => row[count]));
    }
  });

  it("a full page of orders stays far below the host's cap on a tool result", async () => {
    const result = await a.callTool({ name: "list_orders", arguments: { page_size: 50 } });
    expect(JSON.stringify(result).length).toBeLessThan(PAYLOAD_BUDGET / 4);
    const form = await a.callTool({ name: "open_order_form", arguments: {} });
    expect(JSON.stringify(form).length).toBeLessThan(PAYLOAD_BUDGET / 4);
  });
});

describe("open_order_form", () => {
  it("lists the company's customers and products by name, with a text answer for apps that show no screens", async () => {
    const result = await a.callTool({ name: "open_order_form", arguments: {} });
    expect(result.isError, textOf(result)).toBeFalsy();
    const content = structured(result);
    const counts = await withDb(async (db) => ({
      customers: (await db.query("SELECT count(*)::int AS n FROM customers WHERE org_id = $1", [orgA])).rows[0].n as number,
      products: (await db.query("SELECT count(*)::int AS n FROM products WHERE org_id = $1", [orgA])).rows[0].n as number,
    }));
    expect(content.customers).toHaveLength(counts.customers);
    expect(content.products).toHaveLength(counts.products);
    const names = content.customers.map((c: { name: string }) => c.name.toLowerCase());
    expect(names).toEqual([...names].sort());
    expect(content.truncated).toEqual({ customers: false, products: false });
    expect(content.prefill).toEqual({ customer_email: null, order_date: null, items: [] });
    expect(content.unmatched).toEqual({ customer: null, products: [] });
    const said = textOf(result);
    expect(said).toContain("Nothing is recorded until the user presses Record order");
    expect(said).toContain("create_order");
    const read = readForm(content)!;
    expect(read.customers).toEqual(content.customers);
    expect(read.products).toEqual(content.products);
  });

  it("fills in the customer and products the model passed, and names what it couldn't find", async () => {
    const result = await a.callTool({
      name: "open_order_form",
      arguments: { customer: "khan", order_date: "2026-12-01", items: [{ product: "sugar 1kg", quantity: 40 }, { product: "Suger 2kg", quantity: 1 }] },
    });
    const content = structured(result);
    expect(content.prefill).toEqual({ customer_email: "khan.store@mail.example", order_date: "2026-12-01", items: [{ product: "Sugar 1kg", quantity: 40 }] });
    expect(content.unmatched).toEqual({ customer: null, products: ["Suger 2kg"] });
    expect(textOf(result)).toContain("Suger 2kg");

    const ambiguous = structured(await a.callTool({ name: "open_order_form", arguments: { customer: "mart" } }));
    expect(ambiguous.prefill.customer_email).toBeNull();
    expect(ambiguous.unmatched.customer).toBe("mart");

    const byCode = structured(await a.callTool({ name: "open_order_form", arguments: { items: [{ product: "grc-103", quantity: 2 }] } }));
    expect(byCode.prefill.items).toEqual([{ product: "Sugar 1kg", quantity: 2 }]);
  });

  it("never lists or fills in another company's customers or products", async () => {
    const forA = structured(await a.callTool({ name: "open_order_form", arguments: { customer: "b.only@mail.example", items: [{ product: "B Only Saffron", quantity: 1 }] } }));
    expect(JSON.stringify(forA)).not.toContain("B Only Mart");
    expect(forA.products.map((p: { name: string }) => p.name)).not.toContain("B Only Saffron");
    expect(forA.prefill).toEqual({ customer_email: null, order_date: null, items: [] });
    expect(forA.unmatched).toEqual({ customer: "b.only@mail.example", products: ["B Only Saffron"] });

    const forB = structured(await b.callTool({ name: "open_order_form", arguments: {} }));
    expect(forB.customers.map((c: { name: string }) => c.name)).toContain("B Only Mart");
    expect(forB.products.map((p: { name: string }) => p.name)).toContain("B Only Saffron");
    expect(JSON.stringify(forB)).not.toContain("A Only Traders");
    expect(forB.display).toEqual({ currency: "USD", big_sale: 500 });
  });

  it("records nothing: opening the form leaves the orders as they were", async () => {
    const count = () => withDb(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgA])).rows[0].n as number);
    const before = await count();
    await a.callTool({ name: "open_order_form", arguments: { customer: "khan", items: [{ product: "Sugar 1kg", quantity: 5 }] } });
    expect(await count()).toBe(before);
  });
});

describe("every tool a widget calls back re-checks the caller's company", () => {
  it("the next page, an order's lines, regrouping and recording an order all run as the caller", async () => {
    // An order only A has (a new number from the shared sequence) and a customer only A has.
    const recorded = await a.callTool({
      name: "create_order",
      arguments: { customer_email: "a.only@mail.example", order_date: "2026-12-01", items: [{ product: "Sugar 1kg", quantity: 3 }] },
    });
    expect(recorded.isError, textOf(recorded)).toBeFalsy();
    const aOrder = structured(recorded).order_no as string;

    // The table's "Load more", with a cursor taken from A's table, still lists only B's own orders.
    const firstA = structured(await a.callTool({ name: "list_orders", arguments: { page_size: 5 } }));
    const pageB = structured(await b.callTool({ name: "list_orders", arguments: { page_size: 50, cursor: firstA.next_cursor } }));
    const ownB = await withDb(async (db) => new Set((await db.query("SELECT order_no FROM orders WHERE org_id = $1", [orgB])).rows.map((r) => r.order_no as string)));
    expect(pageB.orders.length).toBeGreaterThan(0);
    for (const order of pageB.orders) expect(ownB.has(order.order_no), order.order_no).toBe(true);
    expect(JSON.stringify(pageB)).not.toContain("A Only Traders");

    // The table's order lines: A's order number is "not found" for B, the same answer as a number nobody has.
    const lines = await b.callTool({ name: "get_order", arguments: { order_no: aOrder } });
    expect(lines.isError).toBe(true);
    expect(textOf(lines)).toContain("No order");

    // The chart's regrouping: B's totals are B's alone.
    const summary = structured(await b.callTool({ name: "get_sales_summary", arguments: { group_by: "customer", limit: 50 } }));
    const ordersB = await withDb(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgB])).rows[0].n as number);
    expect(summary.totals.orders).toBe(ordersB);
    expect(JSON.stringify(summary)).not.toContain("A Only Traders");

    // The form's "Record order": B can't record an order for A's customer.
    const refused = await b.callTool({
      name: "create_order",
      arguments: { customer_email: "a.only@mail.example", order_date: "2026-12-01", items: [{ product: "Sugar 1kg", quantity: 1 }] },
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("No customer in your company");
  });
});
