/**
 * Direct access to this run's own test Postgres (started by global-setup.ts),
 * as each of its three roles, for setting up data and for checks the tools
 * can't make on their own. The Worker itself only ever uses forTenant().
 */
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { copyDemoCompany } from "../src/seed";

type TestEnv = {
  TEST_SUPERUSER_URL: string;
  TEST_OWNER_URL: string;
  TEST_APP_URL: string;
  TEST_ENTERPRISE_SUPERUSER_URL: string;
  TEST_ENTERPRISE_OWNER_URL: string;
  TEST_ENTERPRISE_APP_URL: string;
};
const urls = env as unknown as TestEnv;

/** The superuser: skips row-level security. For setup and for the query check only. */
export const databaseUrl = (): string => urls.TEST_SUPERUSER_URL;
/** neondb_owner, without BYPASSRLS here, so forced row-level security applies to it. */
export const ownerUrl = (): string => urls.TEST_OWNER_URL;
/** stockroom_app, the role the Worker connects as (its HYPERDRIVE binding points here). */
export const appUrl = (): string => urls.TEST_APP_URL;

async function withClient<T>(url: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Runs `work` as the superuser (row-level security doesn't apply). */
export const withDb = <T>(work: (client: Client) => Promise<T>) => withClient(databaseUrl(), work);
/** Runs `work` as the owner, under forced row-level security. */
export const withOwner = <T>(work: (client: Client) => Promise<T>) => withClient(ownerUrl(), work);
/** Runs `work` as stockroom_app, with no company set unless `work` sets one. */
export const withApp = <T>(work: (client: Client) => Promise<T>) => withClient(appUrl(), work);

/** Gives a company the demo sales, as `npm run db:seed -- --org <id>` does: as the owner, under row-level security. */
export const seedCompany = (orgId: string) => withOwner((client) => copyDemoCompany(client, orgId));

// ---- The dedicated (enterprise) tenant database, the HYPERDRIVE_ENTERPRISE binding's.
export const enterpriseAppUrl = (): string => urls.TEST_ENTERPRISE_APP_URL;
/** Runs `work` on the enterprise database as the superuser. */
export const withEnterpriseDb = <T>(work: (client: Client) => Promise<T>) => withClient(urls.TEST_ENTERPRISE_SUPERUSER_URL, work);
/** Gives a company the demo sales in the enterprise database, as the owner. */
export const seedEnterpriseCompany = (orgId: string) => withClient(urls.TEST_ENTERPRISE_OWNER_URL, (client) => copyDemoCompany(client, orgId));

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
