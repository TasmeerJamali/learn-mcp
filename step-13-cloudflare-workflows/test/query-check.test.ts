/**
 * The query check: every tool query must filter on the company itself, not
 * lean on row-level security alone (book lessons 19.9 and 19.12).
 *
 * A query that forgot `org_id = $1` still passes the data matrix, because the
 * policies hide the other company's rows from stockroom_app. So this check runs
 * each tool's queries twice for company A: once as the Worker does (forTenant,
 * as stockroom_app, policies on), and once as a role that skips row-level
 * security (this run's superuser), with the same company set. The answers must
 * be identical: if the policies were the only thing keeping B's rows out, the
 * second run shows them.
 *
 * A second, static check reads the SQL itself: every tool query names
 * `org_id = $1`, and every join matches org_id.
 */
import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenantAt, type Query } from "../src/db";
import { createOrder, getOrder, LIST_ORDERS_SQL, listOrders, salesSummary, SUMMARY_GROUPS } from "../src/orders";
import { answerQuestion, compareDesigns, COMPARISON_NAMES, describeSchema, QUESTION_NAMES, QUESTIONS } from "../src/sales";
import { testEmbedding } from "../src/embed";
import { findProducts, searchPolicies } from "../src/search";
import { PLAYBOOK_LOCK_SQL, PLAYBOOK_READ_SQL, readPlaybook } from "../src/playbook";
import { checkDraftChange, DRAFT_CUSTOMER_SQL, DRAFT_PRICES_SQL, DRAFT_PRODUCTS_SQL, viewDraft } from "../src/draft";
import { findReportRun, readReportPage, REPORT_FIND_SQL, REPORT_PAGE_SQL } from "../src/sales-report";
import { IMPORT_FAILURE_COUNTS_SQL, IMPORT_FAILURES_SQL, IMPORT_FIND_SQL, IMPORT_STATUS_SQL, IMPORT_TALLY_SQL, importStatus } from "../src/imports";
import { DISPLAY_SQL, displaySettings, FORM_CUSTOMERS_SQL, FORM_FIND_CUSTOMER_SQL, FORM_FIND_PRODUCTS_SQL, FORM_PRODUCTS_SQL, orderForm } from "../src/widgets";
import { appUrl, seedCompany, withDb } from "./db-helpers";

const A = "query-check-a";
const B = "query-check-b";

beforeAll(async () => {
  await seedCompany(A);
  await seedCompany(B);
  // Rows only B has, so a query that ignores the company can't come out the same for A.
  await withDb(async (db) => {
    await db.query(`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 900, 'B Only Mart', 'b.only@mail.example', 'Skardu')`, [B]);
    await db.query(`INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 9100, 'SO-91000', 900, '2026-11-25')`, [B]);
    await db.query(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 9100, 1, 1, 300, 2450)`, [B]);
    await db.query(`INSERT INTO products (org_id, product_id, category_id, name, list_price, sku, description, description_embedding) VALUES ($1, 960, 1, 'B Only Saffron', 4800, 'BOS-901', 'Premium saffron strands for biryani', $2::vector)`, [B, `[${testEmbedding('Premium saffron strands for biryani').join(',')}]`]);
    await db.query(`INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'b-only', 'B Only')`, [B]);
    // B's own currency and big-sale threshold; A never set its own, so A's screens show the defaults.
    await db.query(`INSERT INTO company_settings (org_id, currency, sales_threshold, updated_by) VALUES ($1, 'USD', 999, 'query-check')`, [B]);
    // B's own playbook; A never saved one, so A's company-playbook skill isn't offered at all.
    await db.query(`INSERT INTO company_playbooks (org_id, sales_targets, updated_by) VALUES ($1, ARRAY['B Only target'], 'query-check')`, [B]);
    // An import only B has, started by a person id A's status query will also ask for.
    await db.query(`INSERT INTO imports (org_id, import_id, started_by, total_rows, batches, rows_failed) VALUES ($1, '00000000-0000-4000-8000-00000000000b', 'same-person', 1, 1, 1)`, [B]);
    await db.query(`INSERT INTO import_rows (org_id, import_id, row_no, outcome, reason_code, reason) VALUES ($1, '00000000-0000-4000-8000-00000000000b', 2, 'failed', 'b_only', 'B Only Mart failure')`, [B]);
    // A report run only B has, started by the same person id.
    await db.query(`INSERT INTO sales_reports (org_id, run_id, started_by, year) VALUES ($1, '00000000-0000-4000-8000-0000000000bb', 'same-person', 2026)`, [B]);
    await db.query(`INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, 'b-only', 1, 'Saffron orders need a deposit', $2::vector)`, [B, `[${testEmbedding('Saffron orders need a deposit').join(',')}]`]);
  });
});

/** Runs `work` for company A with row-level security out of the way: the superuser, same company set, rolled back. */
async function bypassingRls<T>(work: (query: Query) => Promise<T>): Promise<T> {
  return withDb(async (db: Client) => {
    await db.query("BEGIN READ ONLY");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
    try {
      return await work(async (sql, params = []) => (await db.query(sql, params)).rows);
    } finally {
      await db.query("ROLLBACK");
    }
  });
}

const asTheWorker = <T>(work: (query: Query) => Promise<T>) => forTenantAt(appUrl(), { orgId: A }, work, { readOnly: true });
/** As the Worker runs create_order: a read-write transaction (nothing is saved here: every call below fails its checks). */
const asTheWorkerWrites = <T>(work: (query: Query) => Promise<T>) => forTenantAt(appUrl(), { orgId: A }, work);

/** Every read the tools make, for company A. */
const reads: Array<[string, (query: Query) => Promise<unknown>]> = [
  ...QUESTION_NAMES.map((q): [string, (query: Query) => Promise<unknown>] => [`answer_business_question ${q}`, (query) => answerQuestion(query, A, { question: q, limit: 50 })]),
  ...QUESTION_NAMES.map((q): [string, (query: Query) => Promise<unknown>] => [
    `answer_business_question ${q} (November)`,
    (query) => answerQuestion(query, A, { question: q, from: "2026-11-01", to: "2026-11-30", limit: 50 }),
  ]),
  ["describe_schema", (query) => describeSchema(query, A)],
  ...COMPARISON_NAMES.map((c): [string, (query: Query) => Promise<unknown>] => [`compare_designs ${c}`, (query) => compareDesigns(query, A, c)]),
  ["list_orders", (query) => listOrders(query, A, {}, 50)],
  ["list_orders November", (query) => listOrders(query, A, { from: "2026-11-01", to: "2026-11-30" }, 50)],
  ["list_orders by customer", (query) => listOrders(query, A, { customer: "mart" }, 50)],
  ["list_orders by product", (query) => listOrders(query, A, { product: "rice" }, 50)],
  ...SUMMARY_GROUPS.map((g): [string, (query: Query) => Promise<unknown>] => [`get_sales_summary ${g}`, (query) => salesSummary(query, A, { group_by: g, limit: 50 })]),
  ["get_order, one of A's", (query) => getOrder(query, A, "SO-1001")],
  ["get_order, B's own order number", (query) => getOrder(query, A, "SO-91000")],
  ["search_sales_policy, words only B's policy has", (query) => searchPolicies(query, A, testEmbedding("saffron orders need a deposit"), -1)],
  ["search_sales_policy, a discount question", (query) => searchPolicies(query, A, testEmbedding("discount for a new customer"), -1)],
  ["find_products, B's product code and words", (query) => findProducts(query, A, "BOS-901 saffron strands", testEmbedding("premium saffron strands for biryani"), 10, -1)],
  ["find_products, by meaning", (query) => findProducts(query, A, "floor cleaner", testEmbedding("floor cleaner that kills germs"), 10, -1)],
  ["the screens' display settings (currency, big sale)", (query) => displaySettings(query, A)],
  ["open_order_form", (query) => orderForm(query, A, {})],
  ["open_order_form, filled in with B's customer, product and code", (query) => orderForm(query, A, { customer: "b.only@mail.example", items: [{ product: "B Only Saffron", quantity: 1 }, { product: "BOS-901", quantity: 2 }] })],
  ["open_order_form, a customer by part of a name only B has", (query) => orderForm(query, A, { customer: "Only Mart" })],
  ["the company-playbook skill's settings", (query) => readPlaybook(query, A)],
  ["add_to_draft, B's customer, product and code", (query) => checkDraftChange(query, A, { customer_email: "b.only@mail.example", items: [{ product: "B Only Saffron", quantity: 1 }, { product: "BOS-901", quantity: 1 }] })],
  ["add_to_draft, A's own product by name and code", (query) => checkDraftChange(query, A, { items: [{ product: "sugar 1kg", quantity: 1 }, { product: "GRC-103", quantity: 1 }] })],
  ["the sales report's page of order lines (B's November order included)", (query) => readReportPage(query, A, 2026, { order_id: 0, line_no: 0 }, 1000)],
  ["get_report_status, a person id B also uses", (query) => findReportRun(query, A, null, "same-person")],
  ["get_report_status, B's run id", (query) => findReportRun(query, A, "00000000-0000-4000-8000-0000000000bb", null)],
  ["get_import_status, a person id B also uses", (query) => importStatus(query, A, "same-person", null)],
  ["get_import_status, B's import id", (query) => importStatus(query, A, "same-person", "00000000-0000-4000-8000-00000000000b")],
  ["view_draft, naming B's customer and product", (query) => viewDraft(query, A, { customer_email: "b.only@mail.example", order_date: null, items: [{ product: "B Only Saffron", quantity: 2 }], updated_at: 0, submitting: null }, 1000)],
];

describe("the query check", () => {
  it.each(reads)("%s gives the same answer with row-level security skipped", async (_name, read) => {
    const withPolicies = await asTheWorker(read);
    const withoutPolicies = await bypassingRls(read);
    expect(JSON.stringify(withoutPolicies)).toBe(JSON.stringify(withPolicies));
    expect(JSON.stringify(withoutPolicies)).not.toContain("B Only Mart");
  });

  it("create_order's lookups name the company too: with row-level security skipped, B's customer and product are still not found", async () => {
    const order = (customer_email: string, product: string) => (query: Query) =>
      createOrder(query, A, { customer_email, order_date: "2026-12-01", items: [{ product, quantity: 1 }] });
    for (const run of [asTheWorkerWrites, bypassingRls]) {
      await expect(run(order("b.only@mail.example", "Sugar 1kg"))).rejects.toThrow(/No customer in your company/);
      await expect(run(order("seabreeze@mail.example", "B Only Saffron"))).rejects.toThrow(/no product named/);
    }
  });

  it("every tool query names the company itself, and joins tables only within one company", () => {
    const statements = [
      ...Object.entries(QUESTIONS).map(([name, q]) => [name, q.sql] as const),
      ["list_orders", LIST_ORDERS_SQL] as const,
      ["display settings", DISPLAY_SQL] as const,
      ["order form customers", FORM_CUSTOMERS_SQL] as const,
      ["order form products", FORM_PRODUCTS_SQL] as const,
      ["order form customer lookup", FORM_FIND_CUSTOMER_SQL] as const,
      ["order form product lookup", FORM_FIND_PRODUCTS_SQL] as const,
      ["company playbook", PLAYBOOK_READ_SQL] as const,
      ["company playbook, locked for a save", PLAYBOOK_LOCK_SQL] as const,
      ["draft customer", DRAFT_CUSTOMER_SQL] as const,
      ["draft products", DRAFT_PRODUCTS_SQL] as const,
      ["draft prices", DRAFT_PRICES_SQL] as const,
      ["import lookup", IMPORT_FIND_SQL] as const,
      ["import tally", IMPORT_TALLY_SQL] as const,
      ["import status", IMPORT_STATUS_SQL] as const,
      ["import failures", IMPORT_FAILURES_SQL] as const,
      ["import failure counts", IMPORT_FAILURE_COUNTS_SQL] as const,
      ["sales report page", REPORT_PAGE_SQL] as const,
      ["sales report run", REPORT_FIND_SQL] as const,
    ];
    for (const [name, sql] of statements) {
      expect(sql, name).toContain("org_id = $1");
      for (const join of sql.match(/JOIN\s+\w+\s+AS\s+\w+\s+ON\s+[^\n]+/g) ?? []) expect(join, `${name}: ${join}`).toMatch(/org_id = \w+\.org_id|org_id = \$1/);
    }
  });
});
