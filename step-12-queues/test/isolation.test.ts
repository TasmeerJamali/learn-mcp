/**
 * Tenant and user isolation: the checks a cross-tenant leak would fail.
 * Every test signs real users in through the OAuth flow, puts real rows in the
 * test Postgres, and calls the real tools.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { COMPARISON_NAMES, QUESTION_NAMES, QUESTIONS } from "../src/sales";
import { seedCompany, withDb } from "./db-helpers";
import { companiesOf, connectUser, type Connection, MCP_URL, mcpClient, ORIGIN, serverAuth, textOf, workerFetch } from "./helpers";

/** Calls a tool and returns whether it failed, its text and its data, whether the failure is a tool error or a protocol error. */
async function call(accessToken: string, name: string, args: Record<string, unknown> = {}) {
  const client = await mcpClient(accessToken);
  try {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: textOf(result), data: result.structuredContent as Record<string, any> | undefined };
  } catch (error) {
    return { isError: true, text: String(error), data: undefined };
  } finally {
    await client.close();
  }
}

/** Ali: admin of his own company, with the demo sales. Bilal: his own company, demo sales plus one customer of his own.
 *  Sana: a member of Ali's company, connected to it. Dana: her own company, no data at all. */
let ali: Connection & { orgId: string };
let bilal: Connection & { orgId: string };
let sana: Connection & { orgId: string };
let dana: Connection & { orgId: string };
const BILAL_ONLY = "Bilal Only Traders";

beforeAll(async () => {
  const a = await connectUser({ name: "Ali" });
  ali = { ...a, orgId: (await companiesOf(a.userId))[0]!.organizationId };
  const b = await connectUser({ name: "Bilal" });
  bilal = { ...b, orgId: (await companiesOf(b.userId))[0]!.organizationId };
  const d = await connectUser({ name: "Dana" });
  dana = { ...d, orgId: (await companiesOf(d.userId))[0]!.organizationId };

  // Sana signs up (getting her own company), then Ali's company adds her as a member.
  const s = await connectUser({ name: "Sana" });
  await serverAuth().api.addMember({ body: { userId: s.userId, organizationId: ali.orgId, role: "member" } });
  // Now in two companies, she is asked which one to connect, and picks Ali's.
  const sanaInAli = await connectUser({ email: s.email, existing: true, chooseCompany: ali.orgId });
  sana = { ...sanaInAli, orgId: ali.orgId };

  await seedCompany(ali.orgId);
  await seedCompany(bilal.orgId);
  // Bilal's company gets one big customer of its own, so any leak into Ali's answers would show.
  await withDb(async (db) => {
    await db.query("BEGIN");
    await db.query(`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 900, $2, 'bilal.only@mail.example', 'Gilgit')`, [bilal.orgId, BILAL_ONLY]);
    await db.query(`INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 900, 'B-1', 900, '2026-11-15')`, [bilal.orgId]);
    await db.query(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 900, 1, 1, 1000, 2450)`, [bilal.orgId]);
    await db.query("COMMIT");
  });
}, 90_000);

describe("companies only ever see their own sales", () => {
  it("every one of the ten questions, for the whole history, never shows another company's customer", async () => {
    for (const question of QUESTION_NAMES) {
      const own = await call(bilal.accessToken, "answer_business_question", { question, limit: 50 });
      const other = await call(ali.accessToken, "answer_business_question", { question, limit: 50 });
      expect(own.isError, `${question}: ${own.text}`).toBe(false);
      expect(other.isError, `${question}: ${other.text}`).toBe(false);
      expect(other.text).not.toContain(BILAL_ONLY);
      expect(other.text).not.toContain("Gilgit");
    }
    const bilalTop = await call(bilal.accessToken, "answer_business_question", { question: "top_customers", limit: 1 });
    expect(bilalTop.data?.rows[0]).toMatchObject({ customer: BILAL_ONLY, city: "Gilgit", revenue: 2_450_000 });
  });

  it("counts, schema and comparisons are per company", async () => {
    const aliSchema = await call(ali.accessToken, "describe_schema");
    const bilalSchema = await call(bilal.accessToken, "describe_schema");
    const rowsIn = (data: any, table: string) => data.tables.find((t: any) => t.table === table).rowsInYourCompany;
    expect(rowsIn(bilalSchema.data, "customers")).toBe(rowsIn(aliSchema.data, "customers") + 1);
    expect(rowsIn(bilalSchema.data, "orders")).toBe(rowsIn(aliSchema.data, "orders") + 1);
    for (const comparison of COMPARISON_NAMES) {
      const result = await call(ali.accessToken, "compare_designs", { comparison });
      expect(result.isError, result.text).toBe(false);
      expect(JSON.stringify(result.data)).not.toContain(BILAL_ONLY);
    }
  });

  it("a company with no data sees empty answers, never someone else's", async () => {
    expect((await call(dana.accessToken, "describe_schema")).text).toContain("no sales yet");
    for (const question of QUESTION_NAMES) {
      const result = await call(dana.accessToken, "answer_business_question", { question });
      expect(result.isError, result.text).toBe(false);
      expect(result.data?.rows).toEqual([]);
    }
    const compared = await call(dana.accessToken, "compare_designs", { comparison: "customer_details" });
    expect(compared.data?.findings[0]).toContain("nothing to compare");
  });

  it("no tool takes a company: an org_id slipped in as an extra argument is ignored", async () => {
    const result = await call(dana.accessToken, "answer_business_question", { question: "top_customers", org_id: ali.orgId, orgId: ali.orgId });
    expect(result.isError).toBe(false);
    expect(result.data?.rows).toEqual([]);
  });
});

describe("the database itself keeps companies apart", () => {
  it("a row can't point at another company's row: every foreign key includes org_id", async () => {
    // Customer 900 exists only in Bilal's company, so an order for it in Ali's company has nothing to point at.
    await expect(
      withDb((db) => db.query(`INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 901, 'X-1', 900, '2026-11-20')`, [ali.orgId])),
    ).rejects.toThrow(/foreign key/);
    // And Ali's order 1 can't take a line for a product id that exists only in another company.
    await withDb((db) => db.query(`INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ($1, 950, 1, 'Bilal Special', 1)`, [bilal.orgId]));
    await expect(
      withDb((db) => db.query(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 1, 99, 950, 1, 1)`, [ali.orgId])),
    ).rejects.toThrow(/foreign key/);
  });

  it("every primary key, foreign key and unique key of the business tables starts with org_id", async () => {
    const keys = await withDb(async (db) => (await db.query<{ table: string; definition: string }>(
      `SELECT c.relname AS table, pg_get_constraintdef(con.oid) AS definition
       FROM pg_constraint AS con JOIN pg_class AS c ON c.oid = con.conrelid JOIN pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND con.contype IN ('p', 'f', 'u') AND c.relname <> 'schema_migrations'`,
    )).rows);
    // 11 primary keys (company_settings and company_playbooks are keyed by the company alone), 6 unique keys, 6 foreign keys
    expect(keys).toHaveLength(23);
    for (const { table, definition } of keys) {
      expect(definition, `${table}: ${definition}`).toMatch(/^(PRIMARY KEY|UNIQUE|FOREIGN KEY) \(org_id[,)]/);
      if (definition.startsWith("FOREIGN KEY")) expect(definition, `${table}: ${definition}`).toMatch(/REFERENCES \w+\(org_id, /);
    }
  });

  it("every tool query filters on the caller's company, and joins tables only within one company", () => {
    for (const [name, question] of Object.entries(QUESTIONS)) {
      expect(question.sql, name).toContain("org_id = $1");
      const joins = question.sql.match(/JOIN\s+\w+\s+AS\s+\w+\s+ON\s+[^\n]+/g) ?? [];
      expect(joins.length, name).toBeGreaterThan(0);
      for (const join of joins) expect(join, `${name}: ${join}`).toMatch(/org_id = \w+\.org_id|org_id = \$1/);
    }
  });
});

describe("the admin-only list_company_members tool", () => {
  it("refuses a member with a clear 403 error", async () => {
    const result = await call(sana.accessToken, "list_company_members");
    expect(result.isError).toBe(true);
    expect(result.text).toContain("403 Forbidden");
    expect(result.text).not.toContain(ali.email);
  });

  it("shows an admin their own company's members with roles, and nobody from other companies", async () => {
    const result = await call(ali.accessToken, "list_company_members");
    expect(result.isError).toBe(false);
    const data = result.data as { company: string; members: Array<{ email: string; role: string }> };
    expect(data.company).toBe("Ali's company");
    expect(data.members).toEqual(
      expect.arrayContaining([expect.objectContaining({ email: ali.email, role: "admin" }), expect.objectContaining({ email: sana.email, role: "member" })]),
    );
    expect(data.members.map((m) => m.email)).not.toContain(bilal.email);
  });

  it("a member of a company reads that company's sales, the same as its admin", async () => {
    const asMember = await call(sana.accessToken, "answer_business_question", { question: "monthly_revenue" });
    const asAdmin = await call(ali.accessToken, "answer_business_question", { question: "monthly_revenue" });
    expect(asMember.data?.rows).toEqual(asAdmin.data?.rows);
  });
});

describe("roles and memberships are checked on every request, not only at sign-in", () => {
  it("a promotion to admin works on the next call, with the same token", async () => {
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'admin' WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(sana.userId, ali.orgId).run();
    try {
      const result = await call(sana.accessToken, "list_company_members");
      expect(result.isError).toBe(false);
    } finally {
      await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(sana.userId, ali.orgId).run();
    }
    expect((await call(sana.accessToken, "list_company_members")).isError).toBe(true);
  });

  it("a removed member is refused at once (403), and can't refresh a token for that company", async () => {
    // A separate person, so removing them doesn't affect the other tests.
    const z = await connectUser({ name: "Zara" });
    await serverAuth().api.addMember({ body: { userId: z.userId, organizationId: ali.orgId, role: "member" } });
    const zara = await connectUser({ email: z.email, existing: true, chooseCompany: ali.orgId });
    expect((await call(zara.accessToken, "describe_schema")).isError).toBe(false);

    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(zara.userId, ali.orgId).run();

    const response = await workerFetch(MCP_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${zara.accessToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no longer a member");

    const refreshed = await workerFetch(`${ORIGIN}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: zara.refreshToken!, client_id: zara.clientId, resource: MCP_URL.href }),
    });
    expect(refreshed.status).toBe(400);
    expect(await refreshed.text()).toContain("invalid_grant");
  });
});

describe("an admin removing a member", () => {
  it("deletes that member's consents and refresh tokens for the company, and the next call is refused", async () => {
    const o = await connectUser({ name: "Omar" });
    await serverAuth().api.addMember({ body: { userId: o.userId, organizationId: ali.orgId, role: "member" } });
    const omar = await connectUser({ email: o.email, existing: true, chooseCompany: ali.orgId });
    const stored = async (table: string) =>
      (await env.AUTH_DB.prepare(`SELECT count(*) AS n FROM "${table}" WHERE "userId" = ?1 AND "referenceId" = ?2`).bind(omar.userId, ali.orgId).first<{ n: number }>())!.n;
    expect(await stored("oauthConsent")).toBeGreaterThan(0);
    expect(await stored("oauthRefreshToken")).toBeGreaterThan(0);

    // Ali removes Omar through Better Auth's API, signed in as the company's admin.
    const removed = await ali.browser.post("/api/auth/organization/remove-member", { memberIdOrEmail: omar.email, organizationId: ali.orgId });
    expect(removed.status, JSON.stringify(removed.data)).toBe(200);

    expect(await stored("oauthConsent")).toBe(0);
    expect(await stored("oauthRefreshToken")).toBe(0);
    // Refused before any tool runs: connecting with his old token now gets a 403.
    await expect(mcpClient(omar.accessToken)).rejects.toThrow(/403/);
    // His personal company is untouched.
    expect((await companiesOf(omar.userId)).map((c) => c.organizationId)).not.toContain(ali.orgId);
    expect(await companiesOf(omar.userId)).toHaveLength(1);
  });

  it("a member can't remove anyone", async () => {
    const attempt = await sana.browser.post("/api/auth/organization/remove-member", { memberIdOrEmail: ali.email, organizationId: ali.orgId });
    expect(attempt.status).toBeGreaterThanOrEqual(400);
    expect((await companiesOf(ali.userId)).map((c) => c.organizationId)).toContain(ali.orgId);
  });
});

describe("choosing a company while connecting", () => {
  it("won't let someone pick a company they don't belong to", async () => {
    const outsider = await connectUser({ name: "Outsider" });
    const result = await outsider.browser.post("/api/auth/organization/set-active", { organizationId: ali.orgId });
    expect(result.status).toBeGreaterThanOrEqual(400);
  });

  it("asks a person in two companies which one to connect", async () => {
    const companies = await companiesOf(sana.userId);
    expect(companies).toHaveLength(2);
    // connectUser asserts the company page appeared and that the chosen company is in the token.
    const claims = JSON.parse(atob((sana.accessToken.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/")));
    expect(claims.org_id).toBe(ali.orgId);
  });
});
