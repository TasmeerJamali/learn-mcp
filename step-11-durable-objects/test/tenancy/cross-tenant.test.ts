/**
 * The cross-tenant suite (step 07, prompt 7): two companies, one on the shared
 * tier and one on a dedicated database, and every way company S might try to
 * reach company D (and the other way round). Every attempt must fail, and each
 * company must still get its own data.
 *
 *   S, "Shared Co":     shared tier, rows in the shared database (HYPERDRIVE)
 *   D, "Dedicated Co":  dedicated tier, rows in its own database (HYPERDRIVE_ENTERPRISE)
 *
 * Each has an order only it has (SO-66001 in S, SO-77001 in D), so a leak shows by number.
 */
import type { Client as McpClient } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenantAt } from "../../src/db";
import { appUrl, enterpriseAppUrl, seedCompany, seedEnterpriseCompany, withDb, withEnterpriseDb } from "../db-helpers";
import { companiesOf, connectUser, type Connection, MCP_URL, mcpClient, serverAuth, textOf, workerFetch } from "../helpers";

let s: Connection & { orgId: string };
let d: Connection & { orgId: string };
let clientS: McpClient;
let clientD: McpClient;

async function call(client: McpClient, name: string, args: Record<string, unknown> = {}) {
  try {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: textOf(result), data: result.structuredContent as Record<string, any> | undefined };
  } catch (error) {
    return { isError: true, text: String(error), data: undefined };
  }
}

beforeAll(async () => {
  const us = await connectUser({ name: "Shared Co" });
  const ud = await connectUser({ name: "Dedicated Co" });
  s = { ...us, orgId: (await companiesOf(us.userId))[0]!.organizationId };
  d = { ...ud, orgId: (await companiesOf(ud.userId))[0]!.organizationId };
  // D is an enterprise company: its own database, named in the tenants table.
  await env.AUTH_DB.prepare(`INSERT INTO "tenants" ("organizationId", "tier", "databaseBinding") VALUES (?1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')`).bind(d.orgId).run();
  await seedCompany(s.orgId);
  await seedEnterpriseCompany(d.orgId);
  await withDb((db) => db.query(`INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 66001, 'SO-66001', 1, '2026-12-01')`, [s.orgId]));
  await withDb((db) => db.query(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 66001, 1, 1, 3, 2450)`, [s.orgId]));
  await withEnterpriseDb((db) => db.query(`INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 77001, 'SO-77001', 1, '2026-12-02')`, [d.orgId]));
  await withEnterpriseDb((db) => db.query(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 77001, 1, 2, 7, 1620)`, [d.orgId]));
  clientS = await mcpClient(s.accessToken);
  clientD = await mcpClient(d.accessToken);
}, 90_000);

afterAll(async () => {
  await clientS?.close();
  await clientD?.close();
});

describe("each tier's data lives where it should, and each company reads from its own database", () => {
  it("D's rows exist only in the dedicated database, S's only in the shared one", async () => {
    const count = (where: typeof withDb, orgId: string) => where(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n as number);
    expect(await count(withDb, d.orgId)).toBe(0);
    expect(await count(withEnterpriseDb, d.orgId)).toBeGreaterThan(200);
    expect(await count(withEnterpriseDb, s.orgId)).toBe(0);
    expect(await count(withDb, s.orgId)).toBeGreaterThan(200);
  });

  it("get_company_settings says which tier and which database answered", async () => {
    const shared = await call(clientS, "get_company_settings");
    const dedicated = await call(clientD, "get_company_settings");
    // This run's databases are named stockroom_test_<run> and stockroom_enterprise_test_<run>.
    expect(shared.data).toMatchObject({ tier: "shared", currency: "PKR" });
    expect(shared.data?.database).toMatch(/^stockroom_test_/);
    expect(dedicated.data).toMatchObject({ tier: "dedicated", currency: "PKR" });
    expect(dedicated.data?.database).toMatch(/^stockroom_enterprise_test_/);
  });

  it("each company sees its own newest order, from its own database", async () => {
    const newestS = await call(clientS, "list_orders", { page_size: 1 });
    const newestD = await call(clientD, "list_orders", { page_size: 1 });
    expect(newestS.data?.orders[0].order_no).toBe("SO-66001");
    expect(newestD.data?.orders[0].order_no).toBe("SO-77001");
  });
});

describe("guessed order ids", () => {
  it("S asking for D's order gets the same answer as for an order that doesn't exist, and the other way round", async () => {
    const theirs = await call(clientS, "get_order", { order_no: "SO-77001" });
    const nowhere = await call(clientS, "get_order", { order_no: "SO-99999" });
    expect(theirs.isError).toBe(true);
    expect(theirs.text.replace("SO-77001", "<no>")).toBe(nowhere.text.replace("SO-99999", "<no>"));
    const back = await call(clientD, "get_order", { order_no: "SO-66001" });
    expect(back.isError).toBe(true);
    expect(back.text).toContain("No order SO-66001 in your company");
  });

  it("each company can read its own order", async () => {
    expect((await call(clientS, "get_order", { order_no: "so-66001" })).data).toMatchObject({ order_no: "SO-66001", total: 7350 });
    expect((await call(clientD, "get_order", { order_no: "SO-77001" })).data).toMatchObject({ order_no: "SO-77001", total: 11340 });
  });
});

describe("guessed resource URIs", () => {
  it("S reading D's order as a resource is 'not found', exactly like a number that doesn't exist", async () => {
    const read = (uri: string) => clientS.readResource({ uri }).then(() => "read", (error: unknown) => String(error));
    const theirs = await read("stockroom://orders/SO-77001");
    const nowhere = await read("stockroom://orders/SO-99999");
    expect(theirs).toContain("No order SO-77001 in your company");
    expect(theirs.replace("SO-77001", "<no>")).toBe(nowhere.replace("SO-99999", "<no>"));
    const own = await clientS.readResource({ uri: "stockroom://orders/SO-66001" });
    expect((own.contents[0] as { text: string }).text).toContain("Total: 7350");
  });
});

describe("KV keys", () => {
  it("settings are cached per company: S's change never reaches D, and every key starts with the company", async () => {
    await call(clientS, "get_company_settings");
    await call(clientD, "get_company_settings");
    const changed = await call(clientS, "update_company_settings", { currency: "USD", sales_threshold: 50_000 });
    expect(changed.isError, changed.text).toBe(false);
    expect((await call(clientS, "get_company_settings")).data).toMatchObject({ currency: "USD", sales_threshold: 50_000 });
    expect((await call(clientD, "get_company_settings")).data).toMatchObject({ currency: "PKR", sales_threshold: 0 });
    const { keys } = await env.CACHE.list();
    expect(keys.length).toBeGreaterThanOrEqual(2);
    for (const { name } of keys) expect(name).toMatch(/^org:[A-Za-z0-9_-]{1,64}:/);
    expect(keys.map((k) => k.name)).toEqual(expect.arrayContaining([`org:${s.orgId}:settings`, `org:${d.orgId}:settings`]));
  });
});

describe("a query with its WHERE clause removed", () => {
  it("still returns only the company's own rows, in both tiers: row-level security blocks the rest", async () => {
    const unfiltered = (url: string, orgId: string) =>
      forTenantAt(url, { orgId }, async (query) => (await query<{ n: number; others: number }>("SELECT count(*)::int AS n, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM orders", [orgId]))[0]!);
    const shared = await unfiltered(appUrl(), s.orgId);
    expect(shared.others).toBe(0);
    expect(shared.n).toBeGreaterThan(200);
    const dedicated = await unfiltered(enterpriseAppUrl(), d.orgId);
    expect(dedicated.others).toBe(0);
    expect(dedicated.n).toBeGreaterThan(200);
  });
});

describe("switching to a company you don't belong to", () => {
  it("no tool takes a company: an org_id slipped in is ignored, and list_my_companies shows only your own", async () => {
    const tried = await call(clientS, "get_order", { order_no: "SO-77001", org_id: d.orgId, orgId: d.orgId });
    expect(tried.isError).toBe(true);
    const mine = await call(clientS, "list_my_companies");
    expect(mine.data?.companies).toEqual([{ name: "Shared Co's company", role: "admin", tier: "shared", current: true }]);
  });

  it("can't choose D's company while connecting, and a token naming D's company is refused", async () => {
    const chose = await s.browser.post("/api/auth/organization/set-active", { organizationId: d.orgId });
    expect(chose.status).toBeGreaterThanOrEqual(400);
    const { token } = await serverAuth().api.signJWT({
      body: { payload: { sub: s.userId, aud: [MCP_URL.href], iss: "http://localhost/api/auth", azp: s.clientId, org_id: d.orgId, scope: "openid", iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300 } },
    });
    const response = await workerFetch(MCP_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(403);
  });
});

describe("the router never falls back", () => {
  it("a company routed to a binding this Worker doesn't have gets an error, not the shared database", async () => {
    const lost = await connectUser({ name: "Lost Co" });
    const orgId = (await companiesOf(lost.userId))[0]!.organizationId;
    await seedCompany(orgId); // its rows are in the shared database, where a fallback would find them
    await env.AUTH_DB.prepare(`INSERT INTO "tenants" ("organizationId", "tier", "databaseBinding") VALUES (?1, 'dedicated', 'HYPERDRIVE_MISSING')`).bind(orgId).run();
    const client = await mcpClient(lost.accessToken);
    try {
      const result = await call(client, "list_orders", { page_size: 1 });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("Something went wrong on the server");
    } finally {
      await client.close();
    }
  });
});
