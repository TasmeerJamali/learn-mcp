/**
 * Step 11: the UserState Durable Object, one per signed-in user. First the
 * object on its own (its name, the rate limit under truly simultaneous calls,
 * the sliding window, the alarm), then the draft tools end to end through MCP
 * as signed-in users, with Neon behind them.
 */
import type { Client } from "@modelcontextprotocol/client";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, userStateName, WRITE_LIMIT, WRITE_WINDOW_MS, type Draft, type Hit } from "../src/user-state";
import { seedCompany, withDb } from "./db-helpers";
import { companiesOf, connectUser, mcpClient, textOf } from "./helpers";

const stubFor = (orgId: string, userId: string) => env.USER_STATE.get(env.USER_STATE.idFromName(userStateName({ orgId, userId })));
const sugar = { items: [{ product: "Sugar 1kg", quantity: 1 }] };

describe("the object's name", () => {
  it("comes from the company and the user: the same user id in two companies gets two objects that never share a draft", async () => {
    expect(userStateName({ orgId: "company-a", userId: "same-user" })).toBe("org:company-a:user:same-user");
    const idA = env.USER_STATE.idFromName(userStateName({ orgId: "company-a", userId: "same-user" }));
    const idB = env.USER_STATE.idFromName(userStateName({ orgId: "company-b", userId: "same-user" }));
    expect(idA.toString()).not.toBe(idB.toString());
    await stubFor("company-a", "same-user").addToDraft(sugar);
    expect((await stubFor("company-a", "same-user").getDraft())?.items).toEqual(sugar.items);
    expect(await stubFor("company-b", "same-user").getDraft()).toBeNull();
  });

  it("can't be built from anything but plain ids, so input can't aim at another company's object", () => {
    expect(() => userStateName({ orgId: "company-a:user:someone", userId: "x" })).toThrow();
    expect(() => userStateName({ orgId: "company-a", userId: "x:user:y" })).toThrow();
    expect(() => userStateName({ orgId: "", userId: "x" })).toThrow();
  });
});

describe("the rate limit", () => {
  it(`lets exactly ${WRITE_LIMIT} of 30 truly simultaneous calls through, and tells the rest when to try again`, async () => {
    const stub = stubFor("rate-a", crypto.randomUUID());
    const now = Date.now();
    const hits: Hit[] = await Promise.all(Array.from({ length: 30 }, () => stub.hit(now)));
    const allowed = hits.filter((h) => h.allowed);
    const refused = hits.filter((h): h is Extract<Hit, { allowed: false }> => !h.allowed);
    expect(allowed).toHaveLength(WRITE_LIMIT);
    expect(refused).toHaveLength(30 - WRITE_LIMIT);
    for (const h of refused) expect(h.retryAfterMs).toBe(WRITE_WINDOW_MS);
  });

  it("slides: each call counts for exactly the 60 seconds after it", async () => {
    const stub = stubFor("rate-b", crypto.randomUUID());
    const t0 = 1_000_000_000_000;
    for (let i = 0; i < WRITE_LIMIT; i += 1) expect((await stub.hit(t0)).allowed).toBe(true);
    expect(await stub.hit(t0 + WRITE_WINDOW_MS - 1)).toEqual({ allowed: false, retryAfterMs: 1 });
    expect((await stub.hit(t0 + WRITE_WINDOW_MS)).allowed).toBe(true);
  });

  it("counts each user on their own", async () => {
    const busy = stubFor("rate-c", "busy");
    const now = Date.now();
    await Promise.all(Array.from({ length: WRITE_LIMIT }, () => busy.hit(now)));
    expect((await busy.hit(now)).allowed).toBe(false);
    expect((await stubFor("rate-c", "calm").hit(now)).allowed).toBe(true);
  });
});

describe("the alarm", () => {
  it("clears a draft left untouched for a day", async () => {
    const stub = stubFor("alarm-a", crypto.randomUUID());
    await stub.addToDraft(sugar);
    // A day passes with nobody touching it: its last change is now a day old (the alarm is still set).
    await runInDurableObject(stub, async (_instance, state) => {
      const draft = await state.storage.get<Draft>("draft");
      await state.storage.put("draft", { ...draft!, updated_at: Date.now() - DRAFT_TTL_MS - 1000 });
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).toBeNull();
  });

  it("keeps a draft that changed since, and sets the alarm a day after its last change", async () => {
    const stub = stubFor("alarm-b", crypto.randomUUID());
    const changed = Date.now() - 1000;
    await stub.addToDraft(sugar, changed);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).not.toBeNull();
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBe(changed + DRAFT_TTL_MS);
  });
});

// ---------------------------------------------------------------------------
// Through MCP, as signed-in users.

type Called = { isError: boolean; text: string; data: Record<string, any> | undefined };
async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Called> {
  try {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: textOf(result), data: result.structuredContent as Record<string, any> | undefined };
  } catch (error) {
    return { isError: true, text: String(error), data: undefined };
  }
}

interface Person {
  client: Client;
  orgId: string;
  userId: string;
}
async function person(name: string, seed = true): Promise<Person> {
  const user = await connectUser({ name });
  const orgId = (await companiesOf(user.userId))[0]!.organizationId;
  if (seed) await seedCompany(orgId);
  return { client: await mcpClient(user.accessToken), orgId, userId: user.userId };
}
const ordersOf = (orgId: string) => withDb(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n as number);

let a: Person;
let colleague: Person;
let b: Person;

beforeAll(async () => {
  [a, b] = await Promise.all([person("Draft A"), person("Draft B")]);
  // A second user in A's company: invited by A's admin, connected to A.
  const other = await connectUser({ name: "A's colleague" });
  expect((await call(a.client, "invite_member", { email: other.email, role: "member" })).data?.outcome).toBe("added");
  const connected = await connectUser({ email: other.email, existing: true, chooseCompany: a.orgId });
  colleague = { client: await mcpClient(connected.accessToken), orgId: a.orgId, userId: connected.userId };
  await withDb(async (db) => {
    await db.query(`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 900, 'B Only Mart', 'b.only@mail.example', 'Skardu')`, [b.orgId]);
    await db.query(`INSERT INTO products (org_id, product_id, category_id, name, list_price, sku) VALUES ($1, 960, 1, 'B Only Saffron', 4800, 'BOS-901')`, [b.orgId]);
  });
}, 120_000);

afterAll(async () => {
  await Promise.all([a, b, colleague].map((p) => p?.client.close()));
});

describe("draft orders through MCP", () => {
  it("builds a draft over several calls, then submits it as one order in Neon and clears it", async () => {
    expect((await call(a.client, "add_to_draft", { customer_email: "khan.store@mail.example" })).isError).toBe(false);
    expect((await call(a.client, "add_to_draft", { items: [{ product: "sugar 1kg", quantity: 10 }] })).isError).toBe(false);
    const third = await call(a.client, "add_to_draft", { items: [{ product: "GRC-103", quantity: 5 }, { product: "Basmati Rice 5kg", quantity: 2 }] });
    expect(third.isError, third.text).toBe(false);
    const view = await call(a.client, "view_draft");
    expect(view.data?.customer).toEqual({ name: "Khan General Store", email: "khan.store@mail.example" });
    expect(view.data?.lines.map((l: { product: string; quantity: number }) => [l.product, l.quantity])).toEqual([
      ["Sugar 1kg", 15],
      ["Basmati Rice 5kg", 2],
    ]);
    expect(view.data?.estimated_total).toBe(view.data?.lines.reduce((s: number, l: { amount: number }) => s + l.amount, 0));

    const before = await ordersOf(a.orgId);
    const submitted = await call(a.client, "submit_draft");
    expect(submitted.isError, submitted.text).toBe(false);
    expect(submitted.data?.lines.map((l: { product: string; quantity: number }) => [l.product, l.quantity])).toEqual([
      ["Sugar 1kg", 15],
      ["Basmati Rice 5kg", 2],
    ]);
    expect(await ordersOf(a.orgId)).toBe(before + 1);
    expect((await call(a.client, "view_draft")).data?.lines).toEqual([]);
    const again = await call(a.client, "submit_draft");
    expect(again.isError).toBe(true);
    expect(again.text).toContain("The draft is empty");
  });

  it("checks what is added against the caller's own company, and adds nothing it can't find", async () => {
    const product = await call(a.client, "add_to_draft", { items: [{ product: "B Only Saffron", quantity: 1 }] });
    expect(product.isError).toBe(true);
    expect(product.text).toContain('no product named "B Only Saffron"');
    const customer = await call(a.client, "add_to_draft", { customer_email: "b.only@mail.example" });
    expect(customer.isError).toBe(true);
    expect(customer.text).toContain("No customer in your company");
    expect((await call(a.client, "view_draft")).data?.lines).toEqual([]);
  });

  it("keeps the draft when the order can't be saved, to fix and submit again", async () => {
    await withDb((db) => db.query(`INSERT INTO products (org_id, product_id, category_id, name, list_price, sku) VALUES ($1, 970, 1, 'Temp Widget', 100, 'TMP-970')`, [a.orgId]));
    await call(a.client, "add_to_draft", { customer_email: "khan.store@mail.example", items: [{ product: "Temp Widget", quantity: 3 }] });
    await withDb((db) => db.query(`DELETE FROM products WHERE org_id = $1 AND product_id = 970`, [a.orgId]));
    const before = await ordersOf(a.orgId);
    const failed = await call(a.client, "submit_draft");
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain("The draft is kept as it was");
    expect(await ordersOf(a.orgId)).toBe(before);
    expect((await call(a.client, "view_draft")).data?.lines.map((l: { product: string }) => l.product)).toEqual(["Temp Widget"]);
    expect((await call(a.client, "clear_draft")).data).toEqual({ cleared: true });
    expect((await call(a.client, "clear_draft")).data).toEqual({ cleared: false });
  });

  it("turns one draft into one order, even when it is submitted twice at once", async () => {
    await call(a.client, "add_to_draft", { customer_email: "khan.store@mail.example", items: [{ product: "Sugar 1kg", quantity: 4 }] });
    const before = await ordersOf(a.orgId);
    const results = await Promise.all([call(a.client, "submit_draft"), call(a.client, "submit_draft")]);
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    expect(results.find((r) => r.isError)?.text).toMatch(/already being submitted|The draft is empty/);
    expect(await ordersOf(a.orgId)).toBe(before + 1);
  });

  it("is each user's own: a colleague in the same company and a user in another company see none of it", async () => {
    await call(a.client, "add_to_draft", { customer_email: "khan.store@mail.example", items: [{ product: "Sugar 1kg", quantity: 1 }] });
    expect((await call(a.client, "view_draft")).data?.lines).toHaveLength(1);
    expect((await call(colleague.client, "view_draft")).data?.lines).toEqual([]);
    expect((await call(b.client, "view_draft")).data?.lines).toEqual([]);
    await call(a.client, "clear_draft");
  });
});

describe("many calls at once", () => {
  it("keeps every accepted change: each round's draft holds exactly one addition per call that got through", async () => {
    const rounds: Array<{ accepted: number; quantity: number }> = [];
    for (let round = 0; round < 6; round += 1) {
      const rep = await person(`Burst ${round}`);
      const results = await Promise.all(Array.from({ length: WRITE_LIMIT + 1 }, () => call(rep.client, "add_to_draft", { items: [{ product: "Sugar 1kg", quantity: 1 }] })));
      const view = await call(rep.client, "view_draft");
      rounds.push({ accepted: results.filter((r) => !r.isError).length, quantity: view.data?.lines[0]?.quantity ?? 0 });
      await rep.client.close();
    }
    expect(rounds).toEqual(Array.from({ length: 6 }, () => ({ accepted: WRITE_LIMIT, quantity: WRITE_LIMIT })));
  }, 120_000);
});

describe("the rate limit through MCP", () => {
  it(`stops the ${WRITE_LIMIT + 1}st write in a minute, for every write tool, and says when to try again`, async () => {
    const rep = await person("Busy rep");
    const results = await Promise.all(Array.from({ length: WRITE_LIMIT + 1 }, () => call(rep.client, "add_to_draft", { items: [{ product: "Sugar 1kg", quantity: 1 }] })));
    expect(results.filter((r) => !r.isError)).toHaveLength(WRITE_LIMIT);
    const stopped = results.find((r) => r.isError)!;
    expect(stopped.text).toMatch(/^Rate limit: .* nothing was changed\. Try again in \d+ seconds?\.$/);
    // Each call that got through added exactly once.
    expect((await call(rep.client, "view_draft")).data?.lines).toEqual([expect.objectContaining({ product: "Sugar 1kg", quantity: WRITE_LIMIT })]);
    // Every write tool checks the same limit; reading still works.
    const order = await call(rep.client, "create_order", { customer_email: "khan.store@mail.example", items: [{ product: "Sugar 1kg", quantity: 1 }] });
    expect(order.isError).toBe(true);
    expect(order.text).toContain("Rate limit");
    expect((await call(rep.client, "update_company_settings", { currency: "USD" })).text).toContain("Rate limit");
    expect((await call(rep.client, "list_orders", { page_size: 1 })).isError).toBe(false);
    // Another user isn't held back by it.
    expect((await call(a.client, "clear_draft")).isError).toBe(false);
    await rep.client.close();
  });
});
