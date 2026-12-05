/**
 * npm run db:anomalies: shows, with real queries, the three anomalies the flat
 * spreadsheet (staging.flat_sales) suffers from. Everything runs inside one
 * transaction that is rolled back at the end, so the database is unchanged.
 *
 * It reads the demo company's rows on the database in DATABASE_URL (the dev
 * branch, from .dev.vars). The connection string is never printed.
 */
import pg from "pg";
import { DEMO_ORG } from "../src/seed.ts";

const show = (title: string) => console.log(`\n=== ${title}`);
const table = (rows: Array<Record<string, unknown>>) => console.table(rows);

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set (see .dev.vars.example).");
  const db = new pg.Client({ connectionString: url });
  db.on("error", (error) => console.error("connection error:", error.message));
  await db.connect();
  await db.query("BEGIN");
  try {
    // 1. Update anomaly: one fact (a customer's city) is stored on many rows, so
    //    changing it means changing every copy, and missing one leaves two answers.
    show("Update anomaly: a customer's city is stored on every order line");
    const cities = await db.query(
      `SELECT customer_name, customer_city, count(*)::int AS rows, min(order_date)::text AS first, max(order_date)::text AS last
       FROM staging.flat_sales
       WHERE org_id = $1 AND customer_email = 'orders@alnoor-traders.example'
       GROUP BY customer_name, customer_city ORDER BY first`,
      [DEMO_ORG],
    );
    table(cities.rows);
    const update = await db.query(
      `UPDATE staging.flat_sales SET customer_city = 'Islamabad'
       WHERE org_id = $1 AND customer_email = 'orders@alnoor-traders.example' AND order_date >= '2026-08-01'`,
      [DEMO_ORG],
    );
    console.log(`Fixing the city "from August" touched ${update.rowCount} rows, yet the customer still has two cities:`);
    table((await db.query(
      `SELECT customer_city, count(*)::int AS rows FROM staging.flat_sales
       WHERE org_id = $1 AND customer_email = 'orders@alnoor-traders.example' GROUP BY customer_city`,
      [DEMO_ORG],
    )).rows);

    // 2. Insert anomaly: a new product (or customer) can't be recorded until someone orders it.
    show("Insert anomaly: a new product can't be added without inventing a sale");
    await db.query("SAVEPOINT insert_product");
    try {
      await db.query(
        `INSERT INTO staging.flat_sales (org_id, row_no, product_name, category, unit_price, quantity)
         VALUES ($1, 9999, 'Green Tea (25 bags)', 'Beverages', '450', '0')`,
        [DEMO_ORG],
      );
      console.log("unexpected: the insert worked");
    } catch (error) {
      console.log(`Refused: ${(error as Error).message}`);
      console.log("The only way in is a fake order with a made-up number, date and customer, which then counts as a sale.");
      await db.query("ROLLBACK TO SAVEPOINT insert_product");
    }

    // 3. Delete anomaly: deleting the only order of a customer deletes everything known about them.
    show("Delete anomaly: deleting Sunrise Mart's only order deletes Sunrise Mart");
    const before = await db.query(
      `SELECT DISTINCT customer_name, customer_email, customer_city, order_no FROM staging.flat_sales
       WHERE org_id = $1 AND lower(customer_email) = 'orders@sunrise-mart.example'`,
      [DEMO_ORG],
    );
    table(before.rows);
    const removed = await db.query(`DELETE FROM staging.flat_sales WHERE org_id = $1 AND order_no = $2`, [DEMO_ORG, before.rows[0]?.order_no]);
    const after = await db.query(
      `SELECT count(*)::int AS rows_about_sunrise_mart FROM staging.flat_sales
       WHERE org_id = $1 AND lower(customer_email) = 'orders@sunrise-mart.example'`,
      [DEMO_ORG],
    );
    console.log(`Deleted ${removed.rowCount} order rows; rows left about the customer:`, after.rows[0]?.rows_about_sunrise_mart);
    console.log("Their email and city are gone too: the flat table had nowhere else to keep them.");
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
  console.log("\nRolled back: the database is unchanged.");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
