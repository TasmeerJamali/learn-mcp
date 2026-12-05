/**
 * Copies the demo company's sales into a real company, so a signed-in account
 * sees data straight away. Used by `npm run db:seed` (scripts/seed-company.ts)
 * and by the tests. Not part of the Worker.
 *
 * Because every key includes org_id, a copy can keep the same ids under the new
 * company: (org_A, customer 3) and (org_B, customer 3) are different rows, and
 * no copied row can point at the demo company's rows.
 *
 * With row-level security forced on every table, a statement only ever sees
 * and writes the company set for its transaction. So the copy reads the demo
 * company's rows as the demo company, into temporary tables (which have no
 * policies and vanish at COMMIT), then sets the target company and writes them.
 * One transaction, and rows that already exist are skipped, so running it
 * twice is safe.
 */

/** The company the migrations load the sample spreadsheet into. Nobody can sign in to it. */
export const DEMO_ORG = "demo-company";
/** The shape of a Better Auth company id, the same check as src/identity.ts and the tables' CHECKs. */
export const ORG_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface SeedRunner {
  query(sql: string, params?: unknown[]): Promise<{ rowCount: number | null }>;
}

/** Tables in the order their foreign keys need, with the columns to copy besides org_id. */
const TABLES: Array<[table: string, columns: string[]]> = [
  ["staging.flat_sales", ["row_no", "order_no", "order_date", "customer_name", "customer_email", "customer_city", "product_name", "category", "unit_price", "quantity"]],
  ["categories", ["category_id", "name"]],
  ["customers", ["customer_id", "name", "email", "city"]],
  ["products", ["product_id", "category_id", "name", "list_price"]],
  ["orders", ["order_id", "order_no", "customer_id", "order_date"]],
  ["order_items", ["order_id", "line_no", "product_id", "quantity", "unit_price"]],
];

/** Copies every demo row into `orgId`. Returns how many rows each table gained. */
export async function copyDemoCompany(db: SeedRunner, orgId: string): Promise<Record<string, number>> {
  if (!ORG_ID_PATTERN.test(orgId)) throw new Error("That isn't a company id (letters, digits, - and _ only, up to 64).");
  if (orgId === DEMO_ORG) throw new Error("That is the demo company itself; choose your own company's id.");
  const copied: Record<string, number> = {};
  await db.query("BEGIN");
  try {
    // 1. Read, as the demo company. (The table names and columns are fixed above,
    //    and DEMO_ORG is a constant, so nothing typed by anyone reaches this SQL.)
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_ORG]);
    for (const [index, [table, columns]] of TABLES.entries()) {
      await db.query(`CREATE TEMPORARY TABLE seed_${index} ON COMMIT DROP AS SELECT ${columns.join(", ")} FROM ${table} WHERE org_id = '${DEMO_ORG}'`);
    }
    // 2. Write, as the target company: its id is a parameter.
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    for (const [index, [table, columns]] of TABLES.entries()) {
      const list = columns.join(", ");
      const result = await db.query(`INSERT INTO ${table} (org_id, ${list}) SELECT $1, ${list} FROM seed_${index} ON CONFLICT DO NOTHING`, [orgId]);
      copied[table] = result.rowCount ?? 0;
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  return copied;
}
