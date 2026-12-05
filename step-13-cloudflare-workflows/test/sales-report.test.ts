/**
 * Step 13: the generate_sales_report Workflow, run by the test runtime's own
 * Workflows engine and watched with its introspection API: the year read in
 * many small pages gives the same totals as one query; the full flow through
 * MCP (start, status, approval, publish), with other companies and members
 * refused; the publish step's re-checks; a failed step retried; and an
 * approval that never comes.
 */
import type { Client } from "@modelcontextprotocol/client";
import { env, introspectWorkflow, introspectWorkflowInstance } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { combineReport, type Report } from "../src/sales-report";
import { seedCompany, withDb } from "./db-helpers";
import { companiesOf, connectUser, mcpClient, textOf } from "./helpers";

interface Person {
  client: Client;
  orgId: string;
  userId: string;
}
let a: Person;
let b: Person;
let memberOfA: Person;
let secondAdminOfA: Person;

type Called = { isError: boolean; text: string; data: Record<string, any> | undefined };
async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Called> {
  try {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: textOf(result), data: result.structuredContent as Record<string, any> | undefined };
  } catch (error) {
    return { isError: true, text: String(error), data: undefined };
  }
}

async function admin(name: string): Promise<Person> {
  const user = await connectUser({ name });
  const orgId = (await companiesOf(user.userId))[0]!.organizationId;
  await seedCompany(orgId);
  return { client: await mcpClient(user.accessToken), orgId, userId: user.userId };
}

async function joinA(name: string, role: "member" | "admin"): Promise<Person> {
  const person = await connectUser({ name });
  expect((await call(a.client, "invite_member", { email: person.email, role })).data?.outcome).toBe("added");
  const connected = await connectUser({ email: person.email, existing: true, chooseCompany: a.orgId });
  return { client: await mcpClient(connected.accessToken), orgId: a.orgId, userId: connected.userId };
}

beforeAll(async () => {
  [a, b] = await Promise.all([admin("Reports A"), admin("Reports B")]);
  memberOfA = await joinA("A's member", "member");
  secondAdminOfA = await joinA("A's second admin", "admin");
}, 120_000);

afterAll(async () => {
  await Promise.all([a, b, memberOfA, secondAdminOfA].map((p) => p?.client.close()));
});

/** A run recorded the way start_sales_report records it, then created with these params. */
async function startRun(starter: Person, options: { pageSize?: number } = {}) {
  const runId = crypto.randomUUID();
  await withDb((db) => db.query("INSERT INTO sales_reports (org_id, run_id, started_by, year) VALUES ($1, $2, $3, 2026)", [starter.orgId, runId, starter.userId]));
  return {
    runId,
    create: () =>
      env.SALES_REPORT.create({
        id: runId,
        params: { envelope: { orgId: starter.orgId, userId: starter.userId, requestId: "test" }, year: 2026, ...(options.pageSize ? { page_size: options.pageSize } : {}) },
      }),
  };
}

const runRow = (orgId: string, runId: string) =>
  withDb(async (db) => (await db.query("SELECT stage, current_step, report, approved_by, refused_reason FROM sales_reports WHERE org_id = $1 AND run_id = $2", [orgId, runId])).rows[0]);

describe("the report", () => {
  it("adds up a year read in many small pages to exactly what one query over the year gives", async () => {
    const run = await startRun(a, { pageSize: 40 });
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, run.runId);
    await run.create();
    await instance.waitForStepResult({ name: "save the report" });
    const row = await runRow(a.orgId, run.runId);
    expect(row.stage).toBe("awaiting approval");
    const report = row.report as Report;
    const direct = await withDb(async (db) => (await db.query(
      `SELECT count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units, sum(i.quantity * i.unit_price)::numeric AS revenue, count(*)::int AS lines
       FROM order_items AS i JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
       WHERE i.org_id = $1 AND o.order_date >= '2026-01-01' AND o.order_date < '2027-01-01'`,
      [a.orgId],
    )).rows[0]);
    expect(report.lines).toBe(direct.lines);
    expect(report.pages).toBe(Math.floor(direct.lines / 40) + 1);
    expect(report.totals).toEqual({ orders: direct.orders, units: direct.units, revenue: Number(direct.revenue) });
    expect(report.months).toHaveLength(12);
    expect(report.months.reduce((s, m) => s + m.orders, 0)).toBe(direct.orders);
    expect(report.complete).toBe(true);
  });

  it("combines pages by first lines, so an order split across two pages counts once", () => {
    const page1 = { lines: 1, months: { "2026-01": { orders: 1, units: 2, cents: 1000 } }, products: { P: { units: 2, cents: 1000 } }, customers: { C: { orders: 1, cents: 1000 } } };
    const page2 = { lines: 1, months: { "2026-01": { orders: 0, units: 1, cents: 550 } }, products: { Q: { units: 1, cents: 550 } }, customers: { C: { orders: 0, cents: 550 } } };
    const report = combineReport(2026, [page1, page2], true);
    expect(report.totals).toEqual({ orders: 1, units: 3, revenue: 15.5 });
    expect(report.top_customers).toEqual([{ customer: "C", orders: 1, revenue: 15.5 }]);
  });
});

describe("through MCP: start, check, approve", () => {
  it("builds the report in the background, waits for an admin, and publishes it; others are refused", async () => {
    await using workflow = await introspectWorkflow(env.SALES_REPORT);
    const started = await call(a.client, "start_sales_report", { year: 2026 });
    expect(started.isError, started.text).toBe(false);
    const runId = started.data!.run_id as string;
    const [instance] = await workflow.get();
    await instance!.waitForStepResult({ name: "save the report" });

    const waiting = await call(a.client, "get_report_status");
    expect(waiting.data).toMatchObject({ run_id: runId, year: 2026, stage: "awaiting approval", current_step: "wait for approval" });
    expect(waiting.data?.summary.totals.orders).toBeGreaterThan(0);
    expect(waiting.data?.summary.top_products).toHaveLength(3);

    // Not another company: it can't see or approve the run.
    const seenByB = await call(b.client, "get_report_status", { run_id: runId });
    expect(seenByB.isError).toBe(true);
    expect(seenByB.text).toContain("Your company has no report run");
    expect((await call(b.client, "approve_report", { run_id: runId })).text).toContain("Your company has no report run");
    // Not a member: only admins approve. (A member of the company does see the run.)
    expect((await call(memberOfA.client, "get_report_status", { run_id: runId })).data?.stage).toBe("awaiting approval");
    expect((await call(memberOfA.client, "approve_report", { run_id: runId })).text).toContain("403 Forbidden");

    const approved = await call(a.client, "approve_report", { run_id: runId });
    expect(approved.isError, approved.text).toBe(false);
    await instance!.waitForStatus("complete");
    expect(await instance!.getOutput()).toEqual({ status: "published", approved_by: a.userId });
    const published = await call(a.client, "get_report_status", { run_id: runId });
    expect(published.data).toMatchObject({ stage: "published", approved_by: a.userId, run_status: "complete" });
    expect((await call(a.client, "approve_report", { run_id: runId })).text).toContain("already published");
  });
});

describe("the publish step re-checks rights", () => {
  it("refuses when the approver is no longer an admin", async () => {
    const run = await startRun(a);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, run.runId);
    await instance.modify(async (m) => {
      await m.mockEvent({ type: "approve", payload: { approver: secondAdminOfA.userId } });
    });
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(secondAdminOfA.userId, a.orgId).run();
    try {
      await run.create();
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "refused" });
      expect(await runRow(a.orgId, run.runId)).toMatchObject({ stage: "refused", refused_reason: expect.stringContaining("no longer an admin") });
    } finally {
      await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'admin' WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(secondAdminOfA.userId, a.orgId).run();
    }
  });

  it("refuses when the person who started it is no longer a member", async () => {
    const leaver = await joinA("A's leaver", "member");
    const run = await startRun(leaver);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, run.runId);
    await instance.modify(async (m) => {
      await m.mockEvent({ type: "approve", payload: { approver: a.userId } });
    });
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(leaver.userId, a.orgId).run();
    await run.create();
    await instance.waitForStatus("complete");
    expect(await runRow(a.orgId, run.runId)).toMatchObject({ stage: "refused", refused_reason: expect.stringContaining("no longer a member") });
    await leaver.client.close();
  });
});

describe("durability", () => {
  it("retries a step that fails, and carries on from it", async () => {
    const run = await startRun(a);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, run.runId);
    await instance.modify(async (m) => {
      await m.mockStepError({ name: "save the report" }, new Error("the database blinked"), 1);
    });
    await run.create();
    await instance.waitForStepResult({ name: "save the report" });
    expect((await runRow(a.orgId, run.runId)).stage).toBe("awaiting approval");
  }, 60_000);

  it("ends as expired when nobody approves in time", async () => {
    const run = await startRun(a);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, run.runId);
    await instance.modify(async (m) => {
      await m.forceEventTimeout({ name: "wait for approval" });
    });
    await run.create();
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ status: "expired" });
    expect(await runRow(a.orgId, run.runId)).toMatchObject({ stage: "expired", refused_reason: expect.stringContaining("Nobody approved it") });
  });
});
