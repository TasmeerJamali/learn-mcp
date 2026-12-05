/**
 * Bulk order imports (step 12). bulk_import_orders checks a CSV's header and
 * size, records an import in Neon, puts its rows on the order-imports queue in
 * batches of 50 (each message wrapped in the step 7 tenant envelope), and
 * answers at once. The Worker's queue consumer then, for each message:
 *
 * 1. reads the company and the person from the envelope, never from the rows;
 * 2. checks that the import belongs to that company and that person;
 * 3. re-checks in D1 that the person is still an admin of that company (the
 *    role that may import), and stops the import with a reason if not;
 * 4. writes each row inside the company's own transaction (forTenant, through
 *    the step 7 router, so row-level security applies), as one order through
 *    create_order's own code, or records why the row failed.
 *
 * A row's key in import_rows (company, import, row number) is claimed in the
 * same transaction as its order, so a message that is delivered again (queues
 * deliver at least once) never orders a row twice.
 */
import { env } from "cloudflare:workers";
import { z } from "zod";
import { ORG_CLAIM } from "./auth";
import { DatabaseError, forTenant, InputError, type Query } from "./db";
import { identityFor } from "./identity";
import { createOrder } from "./orders";
import type { TenantEnvelope } from "./tenant";

export const IMPORT_LIMITS = { characters: 100_000, rows: 1_000, batchRows: 50 } as const;
export const IMPORT_COLUMNS = ["order_date", "customer_email", "product", "quantity"] as const;
type Column = (typeof IMPORT_COLUMNS)[number];

export interface ImportRow {
  /** The row's number in the spreadsheet: the header is row 1. */
  row_no: number;
  order_date: string;
  customer_email: string;
  product: string;
  quantity: string;
  /** Set when the row itself is malformed (the wrong number of values). */
  problem?: string;
}

export interface ImportMessage {
  v: 1;
  envelope: TenantEnvelope;
  import_id: string;
  batch_no: number;
  rows: ImportRow[];
}

// ---------------------------------------------------------------------------
// The CSV

/** Splits CSV text into records: commas, double-quoted fields ("" for a quote), CRLF or LF line ends. */
export function parseCsv(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") {
      record.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i += 1;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || record.length) {
    record.push(field);
    records.push(record);
  }
  return records;
}

/**
 * The rows to import, or what is wrong with the file as a whole: too big, no
 * rows, or a header that isn't exactly the four columns (in any order). A row
 * with the wrong number of values is kept, marked, and reported as failed.
 */
export function parseOrderCsv(text: string): { ok: true; rows: ImportRow[] } | { ok: false; error: string } {
  if (text.length > IMPORT_LIMITS.characters) {
    return { ok: false, error: `The CSV is ${text.length.toLocaleString("en-US")} characters; the limit is ${IMPORT_LIMITS.characters.toLocaleString("en-US")}. Split it into smaller files.` };
  }
  const records = parseCsv(text.replace(/^﻿/, "")).filter((r) => r.some((value) => value.trim() !== ""));
  const header = (records[0] ?? []).map((name) => name.trim().toLowerCase());
  const missing = IMPORT_COLUMNS.filter((c) => !header.includes(c));
  const extra = header.filter((c) => !(IMPORT_COLUMNS as readonly string[]).includes(c));
  if (!records.length || missing.length || extra.length || new Set(header).size !== header.length) {
    return {
      ok: false,
      error: `The first line must name these four columns, in any order: ${IMPORT_COLUMNS.join(",")}. ` + (records.length ? `It has: ${header.join(",") || "nothing"}.` : "The file is empty."),
    };
  }
  const data = records.slice(1);
  if (!data.length) return { ok: false, error: "The CSV has a header but no rows to import." };
  if (data.length > IMPORT_LIMITS.rows) {
    return { ok: false, error: `The CSV has ${data.length.toLocaleString("en-US")} rows; the limit is ${IMPORT_LIMITS.rows.toLocaleString("en-US")}. Split it into smaller files.` };
  }
  const at = (record: string[], column: Column) => (record[header.indexOf(column)] ?? "").trim();
  return {
    ok: true,
    rows: data.map((record, i) => ({
      row_no: i + 2,
      order_date: at(record, "order_date"),
      customer_email: at(record, "customer_email"),
      product: at(record, "product"),
      quantity: at(record, "quantity"),
      ...(record.length !== header.length ? { problem: `The row has ${record.length} values; the header has ${header.length}.` } : {}),
    })),
  };
}

export function batchesOf<T>(rows: T[], size: number = IMPORT_LIMITS.batchRows): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < rows.length; i += size) batches.push(rows.slice(i, i + size));
  return batches;
}

/** Why a row can't be an order, before touching the database. */
export function checkRow(row: ImportRow, today: string = new Date().toISOString().slice(0, 10)):
  | { ok: true; order: { customer_email: string; order_date: string; product: string; quantity: number } }
  | { ok: false; code: string; reason: string } {
  if (row.problem) return { ok: false, code: "bad_row", reason: row.problem };
  const date = new Date(`${row.order_date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.order_date) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== row.order_date) {
    return { ok: false, code: "bad_date", reason: `order_date "${row.order_date.slice(0, 40)}" isn't a date like 2026-11-30.` };
  }
  const latest = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  if (row.order_date > latest) return { ok: false, code: "bad_date", reason: `order_date ${row.order_date} is in the future.` };
  if (row.order_date < "2000-01-01") return { ok: false, code: "bad_date", reason: `order_date ${row.order_date} is too far back.` };
  const email = row.customer_email.toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) {
    return { ok: false, code: "bad_email", reason: `customer_email "${row.customer_email.slice(0, 60)}" isn't an email address.` };
  }
  if (!row.product || row.product.length > 120) return { ok: false, code: "bad_product", reason: "product is empty or longer than 120 characters." };
  if (!/^\d{1,5}$/.test(row.quantity) || Number(row.quantity) < 1 || Number(row.quantity) > 10_000) {
    return { ok: false, code: "bad_quantity", reason: `quantity "${row.quantity.slice(0, 20)}" isn't a whole number from 1 to 10,000.` };
  }
  return { ok: true, order: { customer_email: email, order_date: row.order_date, product: row.product, quantity: Number(row.quantity) } };
}

// ---------------------------------------------------------------------------
// The database (every statement names the company; forTenant sets it too)

export const IMPORT_CREATE_SQL = "INSERT INTO imports (org_id, import_id, started_by, total_rows, batches) VALUES ($1, $2, $3, $4, $5)";
export const IMPORT_FIND_SQL = "SELECT status, started_by, total_rows FROM imports WHERE org_id = $1 AND import_id = $2";
export const IMPORT_REFUSE_SQL =
  "UPDATE imports SET status = 'refused', refused_reason = $3, finished_at = coalesce(finished_at, now()) WHERE org_id = $1 AND import_id = $2 AND status <> 'done'";
/** Claims a row for an order: nothing comes back if this row was already recorded (a message delivered again). */
export const ROW_CLAIM_SQL = "INSERT INTO import_rows (org_id, import_id, row_no, outcome) VALUES ($1, $2, $3, 'imported') ON CONFLICT DO NOTHING RETURNING row_no";
export const ROW_ORDER_SQL = "UPDATE import_rows SET order_no = $4 WHERE org_id = $1 AND import_id = $2 AND row_no = $3";
export const ROW_FAIL_SQL =
  "INSERT INTO import_rows (org_id, import_id, row_no, outcome, reason_code, reason) VALUES ($1, $2, $3, 'failed', $4, $5) ON CONFLICT DO NOTHING";
/** Recounts from import_rows (so a retry can't count a row twice) and finishes the import when every row is in. */
export const IMPORT_TALLY_SQL = `UPDATE imports AS i SET
     rows_done = t.done,
     rows_failed = t.failed,
     status = CASE WHEN i.status = 'refused' THEN 'refused' WHEN t.done + t.failed >= i.total_rows THEN 'done' ELSE 'running' END,
     finished_at = CASE WHEN i.status <> 'refused' AND t.done + t.failed >= i.total_rows THEN coalesce(i.finished_at, now()) ELSE i.finished_at END
   FROM (SELECT count(*) FILTER (WHERE outcome = 'imported')::int AS done, count(*) FILTER (WHERE outcome = 'failed')::int AS failed
         FROM import_rows WHERE org_id = $1 AND import_id = $2) AS t
   WHERE i.org_id = $1 AND i.import_id = $2`;
export const IMPORT_STATUS_SQL = `SELECT import_id, status, total_rows, rows_done, rows_failed, refused_reason, created_at, finished_at
   FROM imports WHERE org_id = $1 AND started_by = $2 AND ($3::uuid IS NULL OR import_id = $3::uuid)
   ORDER BY created_at DESC LIMIT 1`;
export const IMPORT_FAILURES_SQL = "SELECT row_no, reason_code, reason FROM import_rows WHERE org_id = $1 AND import_id = $2 AND outcome = 'failed' ORDER BY row_no LIMIT $3";
export const IMPORT_FAILURE_COUNTS_SQL =
  "SELECT reason_code, count(*)::int AS rows FROM import_rows WHERE org_id = $1 AND import_id = $2 AND outcome = 'failed' GROUP BY reason_code ORDER BY rows DESC, reason_code";

export async function startImport(query: Query, ctx: { orgId: string; userId: string }, importId: string, rows: number, batches: number): Promise<void> {
  await query(IMPORT_CREATE_SQL, [ctx.orgId, importId, ctx.userId, rows, batches]);
}

export function importMessages(envelope: TenantEnvelope, importId: string, rows: ImportRow[]): ImportMessage[] {
  return batchesOf(rows).map((batch, i) => ({ v: 1, envelope, import_id: importId, batch_no: i + 1, rows: batch }));
}

export interface ImportStatus {
  import_id: string;
  status: "queued" | "running" | "done" | "refused";
  finished: boolean;
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  rows_waiting: number;
  refused_reason: string | null;
  started_at: string;
  finished_at: string | null;
  failures: Array<{ row: number; reason: string }>;
  failures_by_kind: Array<{ kind: string; rows: number }>;
}

/** The caller's own import (the latest, or the one named), with the first failures and a count of each kind. */
export async function importStatus(query: Query, orgId: string, userId: string, importId: string | null, show = 10): Promise<ImportStatus | null> {
  const [row] = await query<Record<string, unknown>>(IMPORT_STATUS_SQL, [orgId, userId, importId]);
  if (!row) return null;
  const id = String(row.import_id);
  const failures = await query<{ row_no: number; reason: string }>(IMPORT_FAILURES_SQL, [orgId, id, show]);
  const kinds = await query<{ reason_code: string; rows: number }>(IMPORT_FAILURE_COUNTS_SQL, [orgId, id]);
  const total = Number(row.total_rows);
  const done = Number(row.rows_done);
  const failed = Number(row.rows_failed);
  const status = String(row.status) as ImportStatus["status"];
  return {
    import_id: id,
    status,
    finished: status === "done" || status === "refused",
    total_rows: total,
    rows_done: done,
    rows_failed: failed,
    rows_waiting: status === "refused" ? 0 : total - done - failed,
    refused_reason: row.refused_reason === null ? null : String(row.refused_reason),
    started_at: new Date(String(row.created_at)).toISOString(),
    finished_at: row.finished_at ? new Date(String(row.finished_at)).toISOString() : null,
    failures: failures.map((f) => ({ row: Number(f.row_no), reason: f.reason })),
    failures_by_kind: kinds.map((k) => ({ kind: k.reason_code, rows: Number(k.rows) })),
  };
}

// ---------------------------------------------------------------------------
// The consumer

const envelopeSchema = z.object({ orgId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), userId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), requestId: z.string().max(100) });
const rowSchema = z.object({
  row_no: z.number().int().min(2),
  order_date: z.string().max(200),
  customer_email: z.string().max(400),
  product: z.string().max(400),
  quantity: z.string().max(100),
  problem: z.string().max(200).optional(),
});
export const importMessageSchema = z.object({
  v: z.literal(1),
  envelope: envelopeSchema,
  import_id: z.string().uuid(),
  batch_no: z.number().int().min(1),
  rows: z.array(rowSchema).min(1).max(IMPORT_LIMITS.batchRows),
});

export type ConsumeResult = { outcome: "ack" | "retry"; note: string };

export const TENANT_DATABASE_SQL = `SELECT "tier" AS tier, "databaseBinding" AS database FROM "tenants" WHERE "organizationId" = ?1`;

/** The company's database binding, from the step 7 tenants table (the shared one unless it is dedicated). */
export async function databaseOf(orgId: string): Promise<string> {
  const row = await env.AUTH_DB.prepare(TENANT_DATABASE_SQL).bind(orgId).first<{ tier: string | null; database: string | null }>();
  return row?.tier === "dedicated" && row.database ? row.database : "HYPERDRIVE";
}

/** Which InputError create_order raised, as a short code for the status report. */
const codeOf = (message: string) => (message.startsWith("No customer") ? "unknown_customer" : message.includes("no product named") ? "unknown_product" : "rejected");

/** A failure that may pass (the database or D1 didn't answer): retry the message. Anything else is about the data. */
const passing = (error: unknown) => error instanceof DatabaseError || (error instanceof Error && /D1|network|timeout|reset|unavailable/i.test(error.message));

/** One message from the order-imports queue. */
export async function consumeImportMessage(body: unknown, today?: string): Promise<ConsumeResult> {
  const parsed = importMessageSchema.safeParse(body);
  if (!parsed.success) return { outcome: "ack", note: "malformed message, dropped" };
  const { envelope, import_id: importId, rows } = parsed.data;
  try {
    const database = await databaseOf(envelope.orgId);
    const member = await identityFor(env.AUTH_DB, { sub: envelope.userId, [ORG_CLAIM]: envelope.orgId });
    return await forTenant(
      { orgId: envelope.orgId, database },
      async (query) => {
        const [found] = await query<{ status: string; started_by: string }>(IMPORT_FIND_SQL, [envelope.orgId, importId]);
        // Not this company's import, or not this person's: write nothing at all.
        if (!found || found.started_by !== envelope.userId) return { outcome: "ack", note: "no such import for this company and person, dropped" };
        if (found.status === "refused") return { outcome: "ack", note: "import already refused" };
        if (!member.ok || member.identity.role !== "admin") {
          const reason = member.ok
            ? "The person who started this import is no longer an admin of the company, so it was stopped. An admin can import the remaining rows again."
            : "The person who started this import is no longer a member of the company, so it was stopped. An admin can import the remaining rows again.";
          await query(IMPORT_REFUSE_SQL, [envelope.orgId, importId, reason]);
          return { outcome: "ack", note: "refused: starter's role" };
        }
        for (const row of rows) {
          const checked = checkRow(row, today);
          if (!checked.ok) {
            await query(ROW_FAIL_SQL, [envelope.orgId, importId, row.row_no, checked.code, checked.reason]);
            continue;
          }
          await query("SAVEPOINT import_row");
          const [claimed] = await query(ROW_CLAIM_SQL, [envelope.orgId, importId, row.row_no]);
          if (!claimed) {
            // Already recorded by an earlier delivery of this message: never order it twice.
            await query("RELEASE SAVEPOINT import_row");
            continue;
          }
          try {
            const order = await createOrder(query, envelope.orgId, {
              customer_email: checked.order.customer_email,
              order_date: checked.order.order_date,
              items: [{ product: checked.order.product, quantity: checked.order.quantity }],
            });
            await query(ROW_ORDER_SQL, [envelope.orgId, importId, row.row_no, order.order_no]);
            await query("RELEASE SAVEPOINT import_row");
          } catch (error) {
            if (!(error instanceof InputError)) throw error;
            await query("ROLLBACK TO SAVEPOINT import_row");
            await query(ROW_FAIL_SQL, [envelope.orgId, importId, row.row_no, codeOf(error.message), error.message.slice(0, 300)]);
          }
        }
        await query(IMPORT_TALLY_SQL, [envelope.orgId, importId]);
        return { outcome: "ack", note: `${rows.length} rows handled` };
      },
      { readOnly: false },
    );
  } catch (error) {
    return passing(error) ? { outcome: "retry", note: "the database or D1 didn't answer; retrying" } : { outcome: "retry", note: "unexpected error; retrying until the dead-letter queue" };
  }
}

export const GAVE_UP_REASON = "This row's batch failed every try (the database kept failing), so it wasn't imported. Import it again.";

/**
 * One message from the dead-letter queue: its batch ran out of retries. Its
 * rows that have no outcome yet are marked failed, so the import still finishes
 * instead of waiting forever. No order is written here.
 */
export async function consumeDeadLetter(body: unknown): Promise<ConsumeResult> {
  const parsed = importMessageSchema.safeParse(body);
  if (!parsed.success) return { outcome: "ack", note: "malformed message, dropped" };
  const { envelope, import_id: importId, rows } = parsed.data;
  try {
    const database = await databaseOf(envelope.orgId);
    return await forTenant(
      { orgId: envelope.orgId, database },
      async (query) => {
        const [found] = await query<{ started_by: string }>(IMPORT_FIND_SQL, [envelope.orgId, importId]);
        if (!found || found.started_by !== envelope.userId) return { outcome: "ack", note: "no such import for this company and person, dropped" };
        for (const row of rows) await query(ROW_FAIL_SQL, [envelope.orgId, importId, row.row_no, "gave_up", GAVE_UP_REASON]);
        await query(IMPORT_TALLY_SQL, [envelope.orgId, importId]);
        return { outcome: "ack", note: `${rows.length} rows marked failed` };
      },
      { readOnly: false },
    );
  } catch {
    return { outcome: "retry", note: "the database didn't answer; retrying" };
  }
}
