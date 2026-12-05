/**
 * Direct access to this run's own test Postgres (started by global-setup.ts),
 * for setting up data the way an operator would. The Worker itself only ever
 * reads, through src/db.ts.
 */
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { copyDemoCompany } from "../src/seed";

export const databaseUrl = (): string => (env as unknown as { DATABASE_URL: string }).DATABASE_URL;

/** Runs `work` on its own connection (as the test database's owner), then closes it. */
export async function withDb<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: databaseUrl() });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Gives a company the demo sales, as `npm run db:seed -- --org <id>` does. */
export const seedCompany = (orgId: string) => withDb((client) => copyDemoCompany(client, orgId));

/** One spreadsheet row, as imported. */
export interface FlatRow {
  order_no: string;
  order_date: string;
  customer_name: string;
  customer_email: string;
  customer_city: string;
  product_name: string;
  category: string;
  unit_price: string;
  quantity: string;
}

/** The demo company's spreadsheet, for working out expected answers independently of the SQL under test. */
export const demoSpreadsheet = () =>
  withDb(async (client) => (await client.query<FlatRow>(
    `SELECT order_no, order_date::text, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
     FROM staging.flat_sales WHERE org_id = 'demo-company' ORDER BY row_no`,
  )).rows);

/** The spreadsheet split into one line per product, in plain TypeScript (not the migrations' SQL). */
export function splitLines(rows: FlatRow[]) {
  return rows.flatMap((row) => {
    const products = row.product_name.split(";");
    const categories = row.category.split(";");
    const prices = row.unit_price.split(";");
    const quantities = row.quantity.split(";");
    return products.map((product, i) => ({
      order: row.order_no,
      date: row.order_date,
      email: row.customer_email.trim().toLowerCase(),
      name: row.customer_name.trim(),
      city: row.customer_city.trim(),
      product: product.trim(),
      category: (categories[i] ?? "").trim(),
      price: Number(prices[i]),
      quantity: Number(quantities[i]),
      amount: Number(prices[i]) * Number(quantities[i]),
    }));
  });
}
