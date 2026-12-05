/**
 * Step 09's screens: three MCP Apps widgets, served as ui:// resources with
 * the standard @modelcontextprotocol/ext-apps server helpers, and the data the
 * screens need beyond the step 6 tools.
 *
 * - orders-table  shows list_orders' result
 * - sales-chart   shows get_sales_summary's result
 * - order-form    shows open_order_form's result, and records the order by
 *                 calling create_order through the host
 *
 * A page is the same for every company and holds no data: each company's rows
 * reach it only in a tool result, which the server builds for the caller's
 * company alone (forTenant, row-level security). The pages are built from
 * widgets/ by scripts/build-widgets.ts before every deploy and test run.
 */
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { BUILT_WIDGETS } from "../dist/widgets/widgets.ts";
import type { Query } from "./db";
import { DEFAULT_SETTINGS } from "./settings";

export type WidgetName = keyof typeof BUILT_WIDGETS;

/** Each page's name and what it shows, as hosts list them. */
export const WIDGETS: Record<WidgetName, { title: string; description: string }> = {
  "orders-table": {
    title: "Orders table",
    description: "Your company's orders as a table: page through them and open an order to see its lines.",
  },
  "sales-chart": {
    title: "Sales chart",
    description: "Your company's sales totals for a period, charted by month, product or customer, with a table view.",
  },
  "order-form": {
    title: "Order form",
    description: "A form to enter a new order: customer, products and quantities. It records the order with create_order when the user presses Record order.",
  },
};

/**
 * ui://stockroom/<name>.<hash>.html. The hash is the page's own (the first 12
 * hex digits of its SHA-256), so a new build gets a new address and a host
 * that caches pages (Claude Desktop does) fetches the new one after a deploy.
 */
export const widgetUri = (name: WidgetName) => `ui://stockroom/${name}.${BUILT_WIDGETS[name].hash}.html`;

/** What `_meta` a tool needs to show a widget with its result. */
export const showsWidget = (name: WidgetName) => ({ ui: { resourceUri: widgetUri(name) } });

/**
 * Hosts cut a tool result that is too long and pass the widget something that
 * isn't JSON (claude.ai and Claude Desktop at about 150,000 characters), so
 * every widget's result stays well under this. The tests measure the largest.
 */
export const PAYLOAD_BUDGET = 130_000;
/** A page is React, ext-apps and the widget, inlined; the tests keep each one under this. */
export const WIDGET_PAGE_BUDGET = 800 * 1024;

export function registerWidgets(server: McpServer): void {
  for (const name of Object.keys(WIDGETS) as WidgetName[]) {
    const uri = widgetUri(name);
    registerAppResource(server, WIDGETS[name].title, uri, { description: WIDGETS[name].description }, async () => ({
      // No _meta.ui.csp: the page declares no outside origins, so the host lets it reach none.
      contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: BUILT_WIDGETS[name].html, _meta: { ui: { prefersBorder: true } } }],
    }));
  }
}

// ---------------------------------------------------------------------------
// How the company shows money on its screens

export interface Display {
  currency: string;
  /** The order total that counts as a big sale (0: none), from the company's settings. */
  big_sale: number;
}

export const DISPLAY_SQL = "SELECT currency, sales_threshold FROM company_settings WHERE org_id = $1";

/** The company's currency and big-sale threshold, read in the caller's transaction (the defaults if it never set them). */
export async function displaySettings(query: Query, orgId: string): Promise<Display> {
  const [row] = await query<{ currency: string; sales_threshold: string }>(DISPLAY_SQL, [orgId]);
  return row
    ? { currency: row.currency, big_sale: Number(row.sales_threshold) }
    : { currency: DEFAULT_SETTINGS.currency, big_sale: DEFAULT_SETTINGS.sales_threshold };
}

// ---------------------------------------------------------------------------
// open_order_form

/** The form lists at most this many customers and products (by name); it says so when there are more. */
export const FORM_LIST_CAP = 200;

export const FORM_CUSTOMERS_SQL = `SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY lower(name), email LIMIT $2::int`;
export const FORM_PRODUCTS_SQL = `SELECT p.name, p.sku, p.list_price, c.name AS category
   FROM products AS p
   JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
   WHERE p.org_id = $1
   ORDER BY lower(p.name) LIMIT $2::int`;
/** The customer the model named: their email exactly, or part of their name. */
export const FORM_FIND_CUSTOMER_SQL = `SELECT name, email, city FROM customers
   WHERE org_id = $1 AND (email = lower(btrim($2)) OR name ILIKE $3)
   ORDER BY (email = lower(btrim($2))) DESC, lower(name) LIMIT 2`;
/** The products the model named: by name (any case) or by code (like GRC-105). */
export const FORM_FIND_PRODUCTS_SQL = `SELECT p.name, p.sku, p.list_price, c.name AS category
   FROM products AS p
   JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
   WHERE p.org_id = $1 AND (lower(p.name) = ANY($2::text[]) OR upper(p.sku) = ANY($3::text[]))`;

export interface FormCustomer {
  name: string;
  email: string;
  city: string;
}
export interface FormProduct {
  name: string;
  sku: string | null;
  list_price: number;
  category: string;
}
export interface FormRequest {
  customer?: string;
  order_date?: string;
  items?: Array<{ product: string; quantity: number }>;
}
export interface OrderForm {
  customers: FormCustomer[];
  products: FormProduct[];
  truncated: { customers: boolean; products: boolean };
  prefill: { customer_email: string | null; order_date: string | null; items: Array<{ product: string; quantity: number }> };
  unmatched: { customer: string | null; products: string[] };
  display: Display;
}

const likeEscape = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);
const customerOf = (row: Record<string, unknown>): FormCustomer => ({ name: String(row.name), email: String(row.email), city: String(row.city) });
const productOf = (row: Record<string, unknown>): FormProduct => ({
  name: String(row.name),
  sku: row.sku === null ? null : String(row.sku),
  list_price: Number(row.list_price),
  category: String(row.category),
});

/**
 * Everything the order form shows, for the caller's company only: its
 * customers and products (the first FORM_LIST_CAP of each, by name), what the
 * model asked to fill in (matched against this company's own rows), what it
 * couldn't match, and how the company shows money. Reads only.
 */
export async function orderForm(query: Query, orgId: string, request: FormRequest): Promise<OrderForm> {
  const customerRows = await query<Record<string, unknown>>(FORM_CUSTOMERS_SQL, [orgId, FORM_LIST_CAP + 1]);
  const productRows = await query<Record<string, unknown>>(FORM_PRODUCTS_SQL, [orgId, FORM_LIST_CAP + 1]);
  const customers = customerRows.slice(0, FORM_LIST_CAP).map(customerOf);
  const products = productRows.slice(0, FORM_LIST_CAP).map(productOf);

  let customerEmail: string | null = null;
  let unmatchedCustomer: string | null = null;
  if (request.customer) {
    const found = (await query<Record<string, unknown>>(FORM_FIND_CUSTOMER_SQL, [orgId, request.customer, `%${likeEscape(request.customer.trim())}%`])).map(customerOf);
    const exact = found.find((c) => c.email === request.customer!.trim().toLowerCase());
    const chosen = exact ?? (found.length === 1 ? found[0] : undefined);
    if (chosen) {
      customerEmail = chosen.email;
      if (!customers.some((c) => c.email === chosen.email)) customers.push(chosen);
    } else {
      unmatchedCustomer = request.customer;
    }
  }

  const items: OrderForm["prefill"]["items"] = [];
  const unmatchedProducts: string[] = [];
  if (request.items?.length) {
    const wanted = request.items.map((item) => item.product.trim());
    const found = (await query<Record<string, unknown>>(FORM_FIND_PRODUCTS_SQL, [orgId, wanted.map((w) => w.toLowerCase()), wanted.map((w) => w.toUpperCase())])).map(productOf);
    for (const item of request.items) {
      const name = item.product.trim();
      const product = found.find((p) => p.name.toLowerCase() === name.toLowerCase() || p.sku?.toUpperCase() === name.toUpperCase());
      if (!product) {
        unmatchedProducts.push(item.product);
        continue;
      }
      // The same product twice: one line with the total quantity, as create_order wants.
      const line = items.find((i) => i.product === product.name);
      if (line) line.quantity += item.quantity;
      else items.push({ product: product.name, quantity: item.quantity });
      if (!products.some((p) => p.name === product.name)) products.push(product);
    }
  }

  return {
    customers,
    products,
    truncated: { customers: customerRows.length > FORM_LIST_CAP, products: productRows.length > FORM_LIST_CAP },
    prefill: { customer_email: customerEmail, order_date: request.order_date ?? null, items },
    unmatched: { customer: unmatchedCustomer, products: unmatchedProducts },
    display: await displaySettings(query, orgId),
  };
}

/** The text answer behind the form: what the model reads, and what an app that shows no screens shows. */
export function orderFormText(form: OrderForm): string {
  const filled: string[] = [];
  const customer = form.customers.find((c) => c.email === form.prefill.customer_email);
  if (customer) filled.push(`customer ${customer.name} (${customer.email})`);
  if (form.prefill.order_date) filled.push(`date ${form.prefill.order_date}`);
  if (form.prefill.items.length) filled.push(form.prefill.items.map((i) => `${i.quantity} x ${i.product}`).join(", "));
  const missing: string[] = [];
  if (form.unmatched.customer) missing.push(`customer "${form.unmatched.customer}" (no single customer of yours matches it)`);
  for (const product of form.unmatched.products) missing.push(`product "${product}"`);
  return [
    `Opened an order form with your company's ${form.customers.length} customers and ${form.products.length} products.`,
    filled.length ? `Filled in: ${filled.join("; ")}.` : "Nothing is filled in yet.",
    missing.length ? `Not found, so the user picks it in the form: ${missing.join(", ")}.` : "",
    "Nothing is recorded until the user presses Record order in the form, so don't call create_order for this order yourself.",
    "In an app that shows no form, ask the user for the customer, the products and their quantities, confirm them, and record the order with create_order.",
  ]
    .filter(Boolean)
    .join(" ");
}
