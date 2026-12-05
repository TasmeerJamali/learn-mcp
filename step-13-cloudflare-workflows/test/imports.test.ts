/**
 * Step 12: bulk order imports. The CSV reader and the row checks on their own;
 * then the queue consumer, fed batches built the way the queue builds them
 * (createMessageBatch), so each case is exact: good and bad rows, a message
 * delivered twice, a message naming another company's import, a starter who is
 * no longer an admin, the database not answering (retry, then the dead-letter
 * queue finishes the import); and one import end to end, through MCP and the
 * local queue.
 */
import type { Client } from "@modelcontextprotocol/client";
import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { Client as PgClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { batchesOf, checkRow, GAVE_UP_REASON, importMessages, parseCsv, parseOrderCsv, type ImportRow } from "../src/imports";
import { seedCompany, withDb } from "./db-helpers";
import { companiesOf, connectUser, mcpClient, textOf } from "./helpers";

const QUEUE = "learn-mcp-step-13-order-imports";
const DLQ = "learn-mcp-step-13-order-imports-dlq";
const HEADER = "order_date,customer_email,product,quantity";

describe("the CSV", () => {
  it("reads quoted fields, commas and quotes inside them, CRLF line ends and a byte-order mark", () => {
    expect(parseCsv('a,"b, c","say ""hi"""\r\n1,2,3\n')).toEqual([["a", "b, c", 'say "hi"'], ["1", "2", "3"]]);
    const parsed = parseOrderCsv(`﻿product,QUANTITY,order_date,customer_email\r\n"Rice, Basmati 5kg",3,2026-11-02,a@b.example\r\n`);
    expect(parsed).toEqual({ ok: true, rows: [{ row_no: 2, order_date: "2026-11-02", customer_email: "a@b.example", product: "Rice, Basmati 5kg", quantity: "3" }] });
  });

  it("refuses a file whose header isn't exactly the four columns, or that is empty, rowless or too big", () => {
    expect(parseOrderCsv("order_date,customer_email,product\n2026-11-02,a@b.example,Sugar 1kg").ok).toBe(false);
    expect(parseOrderCsv(`${HEADER},price\n2026-11-02,a@b.example,Sugar 1kg,1,99`).ok).toBe(false);
    expect(parseOrderCsv("").ok).toBe(false);
    expect(parseOrderCsv(`${HEADER}\n`).ok).toBe(false);
    const tooMany = [HEADER, ...Array.from({ length: 1001 }, () => "2026-11-02,a@b.example,Sugar 1kg,1")].join("\n");
    expect(parseOrderCsv(tooMany)).toEqual({ ok: false, error: expect.stringContaining("the limit is 1,000") });
    expect(parseOrderCsv("x".repeat(100_001))).toEqual({ ok: false, error: expect.stringContaining("characters") });
  });

  it("keeps a row with the wrong number of values, marked, so it is reported rather than guessed", () => {
    const parsed = parseOrderCsv(`${HEADER}\n2026-11-02,a@b.example,Sugar 1kg`);
    expect(parsed.ok && parsed.rows[0]?.problem).toBe("The row has 3 values; the header has 4.");
  });

  it("checks each row's date, email, product and quantity before anything is written", () => {
    const row = (over: Partial<ImportRow>): ImportRow => ({ row_no: 2, order_date: "2026-11-02", customer_email: "A@B.example", product: "Sugar 1kg", quantity: "3", ...over });
    expect(checkRow(row({}), "2026-12-06")).toEqual({ ok: true, order: { customer_email: "a@b.example", order_date: "2026-11-02", product: "Sugar 1kg", quantity: 3 } });
    for (const [over, code] of [
      [{ order_date: "2026-02-30" }, "bad_date"],
      [{ order_date: "2026-12-09" }, "bad_date"],
      [{ order_date: "1999-12-31" }, "bad_date"],
      [{ customer_email: "not an email" }, "bad_email"],
      [{ product: "" }, "bad_product"],
      [{ quantity: "0" }, "bad_quantity"],
      [{ quantity: "1.5" }, "bad_quantity"],
      [{ quantity: "10001" }, "bad_quantity"],
      [{ quantity: "ten" }, "bad_quantity"],
    ] as const) {
      expect(checkRow(row(over), "2026-12-06"), JSON.stringify(over)).toMatchObject({ ok: false, code });
    }
  });

  it("splits rows into batches of 50", () => {
    expect(batchesOf(Array.from({ length: 120 }, (_, i) => i)).map((b) => b.length)).toEqual([50, 50, 20]);
  });
});

// ---------------------------------------------------------------------------
// The consumer

interface Admin {
  client: Client;
  orgId: string;
  userId: string;
}
let a: Admin;
let b: Admin;
/** A second admin of A's company, who starts nothing. */
let a2: Admin;

async function admin(name: string): Promise<Admin> {
  const user = await connectUser({ name });
  const orgId = (await companiesOf(user.userId))[0]!.organizationId;
  await seedCompany(orgId);
  return { client: await mcpClient(user.accessToken), orgId, userId: user.userId };
}

beforeAll(async () => {
  [a, b] = await Promise.all([admin("Importer A"), admin("Importer B")]);
  const person = await connectUser({ name: "A's second admin" });
  const added = await a.client.callTool({ name: "invite_member", arguments: { email: person.email, role: "admin" } });
  expect((added.structuredContent as { outcome?: string })?.outcome).toBe("added");
  const connected = await connectUser({ email: person.email, existing: true, chooseCompany: a.orgId });
  a2 = { client: await mcpClient(connected.accessToken), orgId: a.orgId, userId: connected.userId };
}, 120_000);

afterAll(async () => {
  await Promise.all([a, b, a2].map((x) => x?.client.close()));
});

/** An import recorded the way the tool records it, and its messages. */
async function newImport(who: { orgId: string; userId: string }, lines: string[]) {
  const parsed = parseOrderCsv([HEADER, ...lines].join("\n"));
  if (!parsed.ok) throw new Error(parsed.error);
  const importId = crypto.randomUUID();
  const messages = importMessages({ orgId: who.orgId, userId: who.userId, requestId: "test" }, importId, parsed.rows);
  await withDb((db) => db.query("INSERT INTO imports (org_id, import_id, started_by, total_rows, batches) VALUES ($1, $2, $3, $4, $5)", [who.orgId, importId, who.userId, parsed.rows.length, messages.length]));
  return { importId, messages };
}

/** Hands bodies to the Worker's queue handler as one batch, and returns what it acked and retried. */
async function deliver(queue: string, bodies: unknown[], attempts = 1) {
  const batch = createMessageBatch(queue, bodies.map((body, i) => ({ id: `msg-${i}`, timestamp: Date.now(), attempts, body })));
  const ctx = createExecutionContext();
  await worker.queue(batch);
  return getQueueResult(batch, ctx);
}

const importRow = (orgId: string, importId: string) =>
  withDb(async (db) => (await db.query("SELECT status, rows_done, rows_failed, refused_reason FROM imports WHERE org_id = $1 AND import_id = $2", [orgId, importId])).rows[0]);
const rowsOf = (orgId: string, importId: string) =>
  withDb(async (db) => (await db.query("SELECT row_no, outcome, order_no, reason_code FROM import_rows WHERE org_id = $1 AND import_id = $2 ORDER BY row_no", [orgId, importId])).rows);
const ordersOf = (orgId: string) => withDb(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n as number);

describe("the queue consumer", () => {
  it("turns each good row into one order, and records why each bad row failed", async () => {
    const { importId, messages } = await newImport(a, [
      "2026-11-02,khan.store@mail.example,Sugar 1kg,3",
      "2026-11-02,nobody@mail.example,Sugar 1kg,3",
      "2026-11-02,khan.store@mail.example,Unobtainium 1kg,3",
      "2026-11-02,khan.store@mail.example,Sugar 1kg,0",
    ]);
    const before = await ordersOf(a.orgId);
    const result = await deliver(QUEUE, messages);
    expect(result.explicitAcks).toEqual(["msg-0"]);
    expect(await ordersOf(a.orgId)).toBe(before + 1);
    const rows = await rowsOf(a.orgId, importId);
    expect(rows.map((r) => [r.row_no, r.outcome, r.reason_code])).toEqual([
      [2, "imported", null],
      [3, "failed", "unknown_customer"],
      [4, "failed", "unknown_product"],
      [5, "failed", "bad_quantity"],
    ]);
    expect(rows[0].order_no).toMatch(/^SO-\d+$/);
    expect(await importRow(a.orgId, importId)).toMatchObject({ status: "done", rows_done: 1, rows_failed: 3 });
  });

  it("orders each row once, even when a message is delivered again", async () => {
    const { importId, messages } = await newImport(a, ["2026-11-03,khan.store@mail.example,Sugar 1kg,2", "2026-11-03,khan.store@mail.example,Basmati Rice 5kg,1"]);
    const before = await ordersOf(a.orgId);
    await deliver(QUEUE, messages);
    const again = await deliver(QUEUE, messages, 2);
    expect(again.explicitAcks).toEqual(["msg-0"]);
    expect(await ordersOf(a.orgId)).toBe(before + 2);
    expect(await importRow(a.orgId, importId)).toMatchObject({ status: "done", rows_done: 2, rows_failed: 0 });
  });

  it("never writes into another company: an envelope naming another company, or another person, writes nothing", async () => {
    const { importId, messages } = await newImport(a, ["2026-11-04,khan.store@mail.example,Sugar 1kg,1"]);
    const [message] = messages;
    const beforeA = await ordersOf(a.orgId);
    const beforeB = await ordersOf(b.orgId);
    // B's admin, B's company, A's import id: B has no such import.
    const asB = await deliver(QUEUE, [{ ...message, envelope: { orgId: b.orgId, userId: b.userId, requestId: "x" } }]);
    // A's company, but someone who didn't start this import.
    const asOther = await deliver(QUEUE, [{ ...message, envelope: { orgId: a.orgId, userId: b.userId, requestId: "x" } }]);
    // Even an admin of A's own company who didn't start it: the import is the starter's.
    const asColleague = await deliver(QUEUE, [{ ...message, envelope: { orgId: a.orgId, userId: a2.userId, requestId: "x" } }]);
    expect(asB.explicitAcks).toEqual(["msg-0"]);
    expect(asOther.explicitAcks).toEqual(["msg-0"]);
    expect(asColleague.explicitAcks).toEqual(["msg-0"]);
    expect(await importRow(a.orgId, importId)).toMatchObject({ status: "queued", rows_done: 0 });
    expect(await ordersOf(a.orgId)).toBe(beforeA);
    expect(await ordersOf(b.orgId)).toBe(beforeB);
    expect(await rowsOf(a.orgId, importId)).toEqual([]);
    expect(await withDb(async (db) => (await db.query("SELECT count(*)::int AS n FROM import_rows WHERE org_id = $1", [b.orgId])).rows[0].n)).toBe(0);
  });

  it("stops the import, with a reason, when the person who started it is no longer an admin", async () => {
    const { importId, messages } = await newImport(a, ["2026-11-05,khan.store@mail.example,Sugar 1kg,1"]);
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(a.userId, a.orgId).run();
    try {
      const before = await ordersOf(a.orgId);
      const result = await deliver(QUEUE, messages);
      expect(result.explicitAcks).toEqual(["msg-0"]);
      expect(await ordersOf(a.orgId)).toBe(before);
      expect(await importRow(a.orgId, importId)).toMatchObject({ status: "refused", refused_reason: expect.stringContaining("no longer an admin") });
    } finally {
      await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'admin' WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(a.userId, a.orgId).run();
    }
  });

  it("retries a batch when the database doesn't answer, and the dead-letter queue finishes the import when retries run out", async () => {
    const { importId, messages } = await newImport(a, ["2026-11-06,khan.store@mail.example,Sugar 1kg,1", "2026-11-06,khan.store@mail.example,Sugar 1kg,2"]);
    vi.spyOn(PgClient.prototype, "connect").mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    const failed = await deliver(QUEUE, messages);
    expect(failed.explicitAcks).toEqual([]);
    expect(failed.retryMessages.map((m) => m.msgId)).toEqual(["msg-0"]);
    expect(await importRow(a.orgId, importId)).toMatchObject({ status: "queued", rows_done: 0, rows_failed: 0 });
    // The queue moves it to the dead-letter queue after max_retries; its consumer marks the rows failed.
    const dead = await deliver(DLQ, messages, 4);
    expect(dead.explicitAcks).toEqual(["msg-0"]);
    expect(await importRow(a.orgId, importId)).toMatchObject({ status: "done", rows_done: 0, rows_failed: 2 });
    expect((await rowsOf(a.orgId, importId)).map((r) => r.reason_code)).toEqual(["gave_up", "gave_up"]);
    expect(GAVE_UP_REASON).toContain("Import it again");
  });

  it("drops a malformed message instead of retrying it forever", async () => {
    const result = await deliver(QUEUE, [{ hello: "world" }]);
    expect(result.explicitAcks).toEqual(["msg-0"]);
    expect(result.retryMessages).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Through MCP

type Called = { isError: boolean; text: string; data: Record<string, any> | undefined };
async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Called> {
  try {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: textOf(result), data: result.structuredContent as Record<string, any> | undefined };
  } catch (error) {
    return { isError: true, text: String(error), data: undefined };
  }
}

describe("bulk_import_orders and get_import_status", () => {
  it("imports in the background: answers at once, then the status shows each row's outcome", async () => {
    const good = Array.from({ length: 58 }, (_, i) => `2026-10-${String(1 + (i % 28)).padStart(2, "0")},khan.store@mail.example,Sugar 1kg,${1 + (i % 5)}`);
    const bad = ["2026-10-02,nobody@mail.example,Sugar 1kg,1", "2026-13-01,khan.store@mail.example,Sugar 1kg,1"];
    const before = await ordersOf(a.orgId);
    const started = await call(a.client, "bulk_import_orders", { csv: [HEADER, ...good, ...bad].join("\n") });
    expect(started.isError, started.text).toBe(false);
    expect(started.data).toMatchObject({ rows: 60, batches: 2 });
    let status: Called | undefined;
    for (let i = 0; i < 60; i += 1) {
      status = await call(a.client, "get_import_status", { import_id: started.data!.import_id });
      if (status.data?.finished) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect(status?.data).toMatchObject({ status: "done", finished: true, total_rows: 60, rows_done: 58, rows_failed: 2, rows_waiting: 0 });
    expect(status?.data?.failures.map((f: { row: number }) => f.row)).toEqual([60, 61]);
    expect(status?.data?.failures_by_kind).toEqual(expect.arrayContaining([{ kind: "unknown_customer", rows: 1 }, { kind: "bad_date", rows: 1 }]));
    expect(await ordersOf(a.orgId)).toBe(before + 58);
    // The latest import, without its id.
    expect((await call(a.client, "get_import_status")).data?.import_id).toBe(started.data!.import_id);
  }, 60_000);

  it("shows each person only their own imports", async () => {
    const mine = await call(a.client, "get_import_status");
    const theirs = await call(b.client, "get_import_status", { import_id: mine.data!.import_id });
    expect(theirs.isError).toBe(true);
    expect(theirs.text).toContain("You have no import");
    // Not even another admin of the same company.
    const colleague = await call(a2.client, "get_import_status", { import_id: mine.data!.import_id });
    expect(colleague.isError).toBe(true);
    expect(colleague.text).toContain("You have no import");
  });

  it("refuses a bad header or an oversize file before anything is queued", async () => {
    const before = await withDb(async (db) => (await db.query("SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [b.orgId])).rows[0].n);
    const header = await call(b.client, "bulk_import_orders", { csv: "date,email,item,qty\n2026-11-02,a@b.example,Sugar 1kg,1" });
    expect(header.isError).toBe(true);
    expect(header.text).toContain("order_date,customer_email,product,quantity");
    const big = await call(b.client, "bulk_import_orders", { csv: [HEADER, ...Array.from({ length: 1001 }, () => "2026-11-02,a@b.example,Sugar 1kg,1")].join("\n") });
    expect(big.isError).toBe(true);
    expect(await withDb(async (db) => (await db.query("SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [b.orgId])).rows[0].n)).toBe(before);
  });

  it("is for admins only", async () => {
    const person = await connectUser({ name: "A's member" });
    expect((await call(a.client, "invite_member", { email: person.email, role: "member" })).data?.outcome).toBe("added");
    const connected = await connectUser({ email: person.email, existing: true, chooseCompany: a.orgId });
    const member = await mcpClient(connected.accessToken);
    const tried = await call(member, "bulk_import_orders", { csv: `${HEADER}\n2026-11-02,khan.store@mail.example,Sugar 1kg,1` });
    expect(tried.isError).toBe(true);
    expect(tried.text).toContain("403 Forbidden");
    await member.close();
  });
});
