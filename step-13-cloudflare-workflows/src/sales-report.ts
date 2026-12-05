/**
 * The generate_sales_report Workflow (step 13): one run per year-end report,
 * defined and bound in this same Worker. Each named step is saved when it
 * finishes; a failed step is retried on its own; and if the Worker stops, the
 * run picks up after its last finished step. The steps:
 *
 * 1. "find the company's database": the step 7 tenants table (D1).
 * 2. "read orders, page N": one page of the year's order lines at a time, in
 *    the company's own transaction (forTenant, row-level security on), summed
 *    into small partial totals. Read-only apart from noting its progress, so a
 *    retry reads the same page again.
 * 3. "compute the totals": the pages' partial totals combined (pure).
 * 4. "save the report": written to the run's own row in sales_reports, so a
 *    retry overwrites the same row instead of adding one.
 * 5. "wait for approval": step.waitForEvent, until an admin's approve_report
 *    sends the event, or the timeout passes. While it waits the run uses no CPU:
 *    its state is saved, and the event (or the timeout) wakes it.
 * 6. "publish": re-checks in D1, right before publishing, that the approver is
 *    still an admin of the company and the starter still a member; then
 *    publishes the report, or ends the run as refused, with the reason.
 *
 * The run's params are the step 7 tenant envelope and the year: the company
 * and the person always come from there, never from anything a tool passed in.
 */
import { env as workerEnv, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { ORG_CLAIM } from "./auth";
import { forTenant, type Query } from "./db";
import { identityFor } from "./identity";
import { databaseOf } from "./imports";
import type { TenantEnvelope } from "./tenant";

export const REPORT_PAGE_SIZE = 500;
/** At most this many pages (100,000 lines a year); a longer year is reported as cut short. */
export const REPORT_MAX_PAGES = 200;
/** How long a finished report waits for approval. Free-plan runs keep their state for 3 days. */
export const APPROVAL_TIMEOUT = "2 days";
export const APPROVAL_EVENT = "approve";
const ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface ReportParams {
  envelope: TenantEnvelope;
  year: number;
  /** Lines per page; tests make it small to read a year in many pages. */
  page_size?: number;
}

export interface Report {
  year: number;
  totals: { orders: number; units: number; revenue: number };
  months: Array<{ month: string; orders: number; units: number; revenue: number }>;
  top_products: Array<{ product: string; units: number; revenue: number }>;
  top_customers: Array<{ customer: string; orders: number; revenue: number }>;
  pages: number;
  lines: number;
  complete: boolean;
}

/** One page's sums. Money in paisa (whole numbers), so adding pages up never drifts. */
export interface PageTotals {
  lines: number;
  months: Record<string, { orders: number; units: number; cents: number }>;
  products: Record<string, { units: number; cents: number }>;
  customers: Record<string, { orders: number; cents: number }>;
}

export const REPORT_PAGE_SQL = `SELECT i.order_id, i.line_no, to_char(o.order_date, 'YYYY-MM') AS month, c.name AS customer, p.name AS product, i.quantity, i.unit_price
   FROM order_items AS i
   JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
   JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
   JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
   WHERE i.org_id = $1 AND o.order_date >= make_date($2, 1, 1) AND o.order_date < make_date($2 + 1, 1, 1)
     AND (i.order_id, i.line_no) > ($3::int, $4::int)
   ORDER BY i.order_id, i.line_no
   LIMIT $5::int`;
export const REPORT_PROGRESS_SQL =
  "UPDATE sales_reports SET stage = 'reading', current_step = $3, updated_at = now() WHERE org_id = $1 AND run_id = $2 AND stage IN ('starting', 'reading')";
export const REPORT_SAVE_SQL =
  "UPDATE sales_reports SET report = $3::jsonb, stage = 'awaiting approval', current_step = 'wait for approval', updated_at = now() WHERE org_id = $1 AND run_id = $2 AND stage IN ('starting', 'reading', 'awaiting approval')";
export const REPORT_PUBLISH_SQL =
  "UPDATE sales_reports SET stage = 'published', current_step = 'done', approved_by = $3, published_at = now(), updated_at = now() WHERE org_id = $1 AND run_id = $2 AND stage = 'awaiting approval'";
export const REPORT_END_SQL =
  "UPDATE sales_reports SET stage = $3, current_step = 'done', refused_reason = $4, updated_at = now() WHERE org_id = $1 AND run_id = $2 AND stage = 'awaiting approval'";

/** One page of the year's order lines, summed. Orders are counted on their first line, so an order split across two pages counts once. */
export async function readReportPage(query: Query, orgId: string, year: number, after: { order_id: number; line_no: number }, size: number) {
  const rows = await query<{ order_id: number; line_no: number; month: string; customer: string; product: string; quantity: number; unit_price: string }>(
    REPORT_PAGE_SQL,
    [orgId, year, after.order_id, after.line_no, size],
  );
  const totals: PageTotals = { lines: rows.length, months: {}, products: {}, customers: {} };
  for (const row of rows) {
    const cents = Math.round(Number(row.quantity) * Number(row.unit_price) * 100);
    const first = Number(row.line_no) === 1 ? 1 : 0;
    const month = (totals.months[row.month] ??= { orders: 0, units: 0, cents: 0 });
    month.orders += first;
    month.units += Number(row.quantity);
    month.cents += cents;
    const product = (totals.products[row.product] ??= { units: 0, cents: 0 });
    product.units += Number(row.quantity);
    product.cents += cents;
    const customer = (totals.customers[row.customer] ??= { orders: 0, cents: 0 });
    customer.orders += first;
    customer.cents += cents;
  }
  const last = rows[rows.length - 1];
  return { totals, next: rows.length === size && last ? { order_id: Number(last.order_id), line_no: Number(last.line_no) } : null };
}

/** The pages' totals combined into the report: every month of the year, and the top ten products and customers. */
export function combineReport(year: number, pages: PageTotals[], complete: boolean): Report {
  const months = new Map<string, { orders: number; units: number; cents: number }>();
  const products = new Map<string, { units: number; cents: number }>();
  const customers = new Map<string, { orders: number; cents: number }>();
  const add = <T extends Record<string, number>>(into: Map<string, T>, key: string, value: T) => {
    const now = into.get(key);
    if (!now) into.set(key, { ...value });
    else for (const k of Object.keys(value) as Array<keyof T>) (now[k] as number) += value[k] as number;
  };
  for (const page of pages) {
    for (const [k, v] of Object.entries(page.months)) add(months, k, v);
    for (const [k, v] of Object.entries(page.products)) add(products, k, v);
    for (const [k, v] of Object.entries(page.customers)) add(customers, k, v);
  }
  const money = (cents: number) => cents / 100;
  const allMonths = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`);
  const byRevenue = <T extends { cents: number }>(a: [string, T], b: [string, T]) => b[1].cents - a[1].cents || a[0].localeCompare(b[0]);
  const monthRows = allMonths.map((month) => {
    const m = months.get(month) ?? { orders: 0, units: 0, cents: 0 };
    return { month, orders: m.orders, units: m.units, revenue: money(m.cents) };
  });
  return {
    year,
    totals: {
      orders: monthRows.reduce((s, m) => s + m.orders, 0),
      units: monthRows.reduce((s, m) => s + m.units, 0),
      revenue: money([...months.values()].reduce((s, m) => s + m.cents, 0)),
    },
    months: monthRows,
    top_products: [...products.entries()].sort(byRevenue).slice(0, 10).map(([product, v]) => ({ product, units: v.units, revenue: money(v.cents) })),
    top_customers: [...customers.entries()].sort(byRevenue).slice(0, 10).map(([customer, v]) => ({ customer, orders: v.orders, revenue: money(v.cents) })),
    pages: pages.length,
    lines: pages.reduce((s, p) => s + p.lines, 0),
    complete,
  };
}

/** The decision before publishing: the approver still an admin, the starter still a member, both read fresh from D1. */
export async function publishDecision(envelope: TenantEnvelope, approver: unknown): Promise<{ ok: true; approver: string } | { ok: false; reason: string }> {
  if (typeof approver !== "string" || !ID.test(approver)) return { ok: false, reason: "The approval didn't say who approved it, so the report wasn't published." };
  const byApprover = await identityFor(env().AUTH_DB, { sub: approver, [ORG_CLAIM]: envelope.orgId });
  if (!byApprover.ok || byApprover.identity.role !== "admin") {
    return { ok: false, reason: "The person who approved it is no longer an admin of the company, so the report wasn't published. Another admin can start and approve a new report." };
  }
  const byStarter = await identityFor(env().AUTH_DB, { sub: envelope.userId, [ORG_CLAIM]: envelope.orgId });
  if (!byStarter.ok) return { ok: false, reason: "The person who started this report is no longer a member of the company, so it wasn't published." };
  return { ok: true, approver };
}

/** The Worker's bindings (cloudflare:workers' env), read where a step runs. */
function env(): Env {
  return workerEnv as unknown as Env;
}

const DB_STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" } as const;

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  override async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep) {
    const { envelope, year } = event.payload;
    const size = Math.min(Math.max(event.payload.page_size ?? REPORT_PAGE_SIZE, 10), REPORT_PAGE_SIZE);
    const runId = event.instanceId;
    const ctx = { orgId: envelope.orgId };

    const database = await step.do("find the company's database", DB_STEP, () => databaseOf(envelope.orgId));
    const tenant = { ...ctx, database };

    const pages: PageTotals[] = [];
    let after: { order_id: number; line_no: number } | null = { order_id: 0, line_no: 0 };
    while (after && pages.length < REPORT_MAX_PAGES) {
      const name = `read orders, page ${pages.length + 1}`;
      const from: { order_id: number; line_no: number } = after;
      const page = await step.do(name, DB_STEP, () =>
        forTenant(
          tenant,
          async (query) => {
            await query(REPORT_PROGRESS_SQL, [envelope.orgId, runId, name]);
            return readReportPage(query, envelope.orgId, year, from, size);
          },
          { readOnly: false },
        ),
      );
      pages.push(page.totals);
      after = page.next;
    }

    const report = await step.do("compute the totals", async () => combineReport(year, pages, after === null));

    await step.do("save the report", DB_STEP, () =>
      forTenant(tenant, (query) => query(REPORT_SAVE_SQL, [envelope.orgId, runId, JSON.stringify(report)]), { readOnly: false }).then(() => ({ saved: true })),
    );

    let approval: { payload: unknown };
    try {
      approval = await step.waitForEvent<{ approver?: string }>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
    } catch {
      await step.do("mark it expired", DB_STEP, () =>
        forTenant(tenant, (query) => query(REPORT_END_SQL, [envelope.orgId, runId, "expired", `Nobody approved it within ${APPROVAL_TIMEOUT}.`]), { readOnly: false }).then(() => ({ expired: true })),
      );
      return { status: "expired" as const };
    }

    return step.do("publish", DB_STEP, async () => {
      const decision = await publishDecision(envelope, (approval.payload as { approver?: unknown } | undefined)?.approver);
      await forTenant(
        tenant,
        (query) => (decision.ok ? query(REPORT_PUBLISH_SQL, [envelope.orgId, runId, decision.approver]) : query(REPORT_END_SQL, [envelope.orgId, runId, "refused", decision.reason])),
        { readOnly: false },
      );
      return decision.ok ? { status: "published" as const, approved_by: decision.approver } : { status: "refused" as const, reason: decision.reason };
    });
  }
}

// ---------------------------------------------------------------------------
// What the tools read and write (each statement names the company)

export const REPORT_INSERT_SQL = "INSERT INTO sales_reports (org_id, run_id, started_by, year) VALUES ($1, $2, $3, $4)";
export const REPORT_START_FAILED_SQL =
  "UPDATE sales_reports SET stage = 'refused', current_step = 'done', refused_reason = $3, updated_at = now() WHERE org_id = $1 AND run_id = $2 AND stage = 'starting'";
/** A run of the company: the one named, or else the starter's latest. */
export const REPORT_FIND_SQL = `SELECT run_id, started_by, year, stage, current_step, report, approved_by, refused_reason, created_at, updated_at, published_at
   FROM sales_reports
   WHERE org_id = $1 AND ($2::uuid IS NULL OR run_id = $2::uuid) AND ($3::text IS NULL OR started_by = $3)
   ORDER BY created_at DESC LIMIT 1`;

export interface ReportRun {
  run_id: string;
  started_by: string;
  year: number;
  stage: string;
  current_step: string;
  report: Report | null;
  approved_by: string | null;
  refused_reason: string | null;
  started_at: string;
  updated_at: string;
  published_at: string | null;
}

export async function findReportRun(query: Query, orgId: string, runId: string | null, startedBy: string | null): Promise<ReportRun | null> {
  const [row] = await query<Record<string, unknown>>(REPORT_FIND_SQL, [orgId, runId, startedBy]);
  if (!row) return null;
  const time = (value: unknown) => (value ? new Date(String(value)).toISOString() : null);
  return {
    run_id: String(row.run_id),
    started_by: String(row.started_by),
    year: Number(row.year),
    stage: String(row.stage),
    current_step: String(row.current_step),
    report: (row.report as Report | null) ?? null,
    approved_by: row.approved_by === null ? null : String(row.approved_by),
    refused_reason: row.refused_reason === null ? null : String(row.refused_reason),
    started_at: time(row.created_at)!,
    updated_at: time(row.updated_at)!,
    published_at: time(row.published_at),
  };
}

/** A short summary of a report, so a status reply stays small: the totals, the best month, the top three of each. */
export function reportSummary(report: Report) {
  const best = report.months.reduce((top, m) => (m.revenue > top.revenue ? m : top), report.months[0]!);
  return {
    totals: report.totals,
    best_month: best.revenue > 0 ? { month: best.month, revenue: best.revenue } : null,
    months_with_sales: report.months.filter((m) => m.orders > 0).length,
    top_products: report.top_products.slice(0, 3),
    top_customers: report.top_customers.slice(0, 3),
    complete: report.complete,
  };
}
