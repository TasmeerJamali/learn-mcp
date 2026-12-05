/**
 * Step 06's new tools' data access: paging through orders, sales summaries and
 * recording an order. Like src/sales.ts, every statement is fixed SQL with the
 * company as $1 and every join matched on org_id, and it runs inside forTenant,
 * so row-level security stands behind each of them as a second guard.
 */
import { InputError, type Query } from "./db";
import { answerQuestion, type Row } from "./sales";

// ---------------------------------------------------------------------------
// list_orders

export interface OrderFilters {
  from?: string;
  to?: string;
  /** Part of a customer's name or email, any case. */
  customer?: string;
  /** Part of a product's name, any case: orders that include it. */
  product?: string;
}

export interface OrderSummary {
  order_no: string;
  order_date: string;
  customer: string;
  customer_email: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}

export interface OrderPage {
  orders: OrderSummary[];
  /** Pass back as `cursor` to get the next page; null when this was the last one. */
  next_cursor: string | null;
}

/** Where the previous page stopped: the last order's date and id. Opaque to the model. */
interface Position {
  d: string;
  i: number;
}

export function encodeCursor(position: Position): string {
  return btoa(JSON.stringify(position)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeCursor(cursor: string): Position {
  try {
    const json = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
    const position = JSON.parse(json) as Partial<Position>;
    if (typeof position.d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(position.d) && Number.isInteger(position.i) && (position.i as number) > 0) {
      return { d: position.d, i: position.i as number };
    }
  } catch {
    // falls through to the error below
  }
  throw new InputError("That cursor isn't one this server gave out. Start again without a cursor.");
}

/** A LIKE pattern that matches the text literally: % and _ in what the user typed are not wildcards. */
const contains = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export const LIST_ORDERS_SQL = `
  SELECT o.order_id, o.order_no, o.order_date::text AS order_date, cu.name AS customer, cu.email AS customer_email, cu.city,
         count(i.line_no)::int AS lines, sum(i.quantity)::int AS units, sum(i.quantity * i.unit_price) AS total
  FROM orders AS o
  JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
    AND ($4::text IS NULL OR cu.name ILIKE $4 OR cu.email ILIKE $4)
    AND ($5::text IS NULL OR EXISTS (
          SELECT 1 FROM order_items AS pi
          JOIN products AS p ON p.org_id = pi.org_id AND p.product_id = pi.product_id
          WHERE pi.org_id = o.org_id AND pi.order_id = o.order_id AND p.name ILIKE $5))
    AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
  GROUP BY o.order_id, o.order_no, o.order_date, cu.name, cu.email, cu.city
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $8::int`;

/** Newest first, one page at a time; each page carries the cursor for the next. */
export async function listOrders(query: Query, orgId: string, filters: OrderFilters, pageSize: number, cursor?: string): Promise<OrderPage> {
  const after = cursor ? decodeCursor(cursor) : null;
  const rows = await query<Record<string, unknown>>(LIST_ORDERS_SQL, [
    orgId,
    filters.from ?? null,
    filters.to ?? null,
    filters.customer ? contains(filters.customer) : null,
    filters.product ? contains(filters.product) : null,
    after?.d ?? null,
    after?.i ?? null,
    pageSize + 1, // one extra row says whether another page exists
  ]);
  const page = rows.slice(0, pageSize);
  const last = page.at(-1);
  return {
    orders: page.map((r) => ({
      order_no: String(r.order_no),
      order_date: String(r.order_date),
      customer: String(r.customer),
      customer_email: String(r.customer_email),
      city: String(r.city),
      lines: Number(r.lines),
      units: Number(r.units),
      total: Number(r.total),
    })),
    next_cursor: rows.length > pageSize && last ? encodeCursor({ d: String(last.order_date), i: Number(last.order_id) }) : null,
  };
}

// ---------------------------------------------------------------------------
// get_sales_summary

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

/** The answer_business_question query each grouping reuses. */
const SUMMARY_QUESTION = { month: "monthly_revenue", product: "top_products", customer: "top_customers" } as const;

export interface SalesSummary {
  group_by: SummaryGroup;
  period: { from: string | null; to: string | null };
  totals: { orders: number; units: number; revenue: number };
  rows: Row[];
}

export async function salesSummary(
  query: Query,
  orgId: string,
  input: { group_by: SummaryGroup; from?: string; to?: string; limit: number },
): Promise<SalesSummary> {
  const answer = await answerQuestion(query, orgId, { question: SUMMARY_QUESTION[input.group_by], from: input.from, to: input.to, limit: input.limit });
  const [totals] = await query<{ orders: number; units: number | null; revenue: string | null }>(
    `SELECT count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units, sum(i.quantity * i.unit_price) AS revenue
     FROM order_items AS i JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
     WHERE i.org_id = $1 AND ($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)`,
    [orgId, input.from ?? null, input.to ?? null],
  );
  return {
    group_by: input.group_by,
    period: answer.period,
    totals: { orders: totals?.orders ?? 0, units: totals?.units ?? 0, revenue: Number(totals?.revenue ?? 0) },
    rows: answer.rows,
  };
}

// ---------------------------------------------------------------------------
// create_order

export interface NewOrder {
  customer_email: string;
  order_date: string;
  items: Array<{ product: string; quantity: number }>;
}

export interface CreatedOrder {
  order_no: string;
  order_date: string;
  customer: string;
  lines: Array<{ line_no: number; product: string; quantity: number; unit_price: number; amount: number }>;
  total: number;
}

/**
 * Records an order and its lines in the caller's transaction (forTenant, not
 * read-only), so they are saved together or not at all. The price of each line
 * is copied from the product's current list price inside the INSERT: the model
 * never sets a price. Unknown customers or products throw InputError, which
 * rolls everything back and says how to fix the call.
 */
export async function createOrder(query: Query, orgId: string, order: NewOrder): Promise<CreatedOrder> {
  const names = order.items.map((item) => item.product.trim().toLowerCase());
  if (new Set(names).size !== names.length) {
    throw new InputError("The same product is listed twice. Put each product once, with the total quantity.");
  }

  const [customer] = await query<{ customer_id: number; name: string }>(
    "SELECT customer_id, name FROM customers WHERE org_id = $1 AND email = lower(btrim($2))",
    [orgId, order.customer_email],
  );
  // The same answer whether the customer belongs to another company or doesn't exist at all.
  if (!customer) {
    throw new InputError(`No customer in your company has the email "${order.customer_email}". Check the spelling, or find the customer with list_orders.`);
  }

  const products = await query<{ product_id: number; name: string }>(
    "SELECT product_id, name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])",
    [orgId, names],
  );
  const byName = new Map(products.map((p) => [p.name.toLowerCase(), p]));
  const missing = order.items.filter((item) => !byName.has(item.product.trim().toLowerCase())).map((item) => item.product);
  if (missing.length) {
    const hints = await query<{ name: string }>(
      "SELECT name FROM products WHERE org_id = $1 AND name ILIKE ANY($2::text[]) ORDER BY name LIMIT 5",
      [orgId, missing.map((m) => contains(m.trim().split(/\s+/)[0] ?? m))],
    );
    const suggestion = hints.length ? ` Products with similar names: ${hints.map((h) => h.name).join(", ")}.` : "";
    throw new InputError(`Your company has no product named ${missing.map((m) => `"${m}"`).join(", ")}. Use the exact product name.${suggestion}`);
  }

  const [{ id } = { id: 0 }] = await query<{ id: number }>("SELECT nextval(pg_get_serial_sequence('public.orders', 'order_id'))::int AS id");
  const orderNo = `SO-${1000 + id}`;
  await query("INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, $2, $3, $4, $5)", [
    orgId,
    id,
    orderNo,
    customer.customer_id,
    order.order_date,
  ]);
  const lines = await query<{ line_no: number; product_id: number; quantity: number; unit_price: string }>(
    `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     SELECT $1, $2, x.line_no, p.product_id, x.quantity, p.list_price
     FROM unnest($3::int[], $4::int[], $5::int[]) AS x(line_no, product_id, quantity)
     JOIN products AS p ON p.org_id = $1 AND p.product_id = x.product_id
     RETURNING line_no, product_id, quantity, unit_price`,
    [
      orgId,
      id,
      order.items.map((_, i) => i + 1),
      order.items.map((item) => byName.get(item.product.trim().toLowerCase())!.product_id),
      order.items.map((item) => item.quantity),
    ],
  );
  const nameOf = new Map(products.map((p) => [p.product_id, p.name]));
  const shaped = lines
    .map((l) => ({
      line_no: l.line_no,
      product: nameOf.get(l.product_id) ?? String(l.product_id),
      quantity: l.quantity,
      unit_price: Number(l.unit_price),
      amount: Math.round(Number(l.unit_price) * l.quantity * 100) / 100,
    }))
    .sort((a, b) => a.line_no - b.line_no);
  return {
    order_no: orderNo,
    order_date: order.order_date,
    customer: customer.name,
    lines: shaped,
    total: Math.round(shaped.reduce((sum, l) => sum + l.amount, 0) * 100) / 100,
  };
}

// ---------------------------------------------------------------------------
// get_order (and the stockroom://orders/{order_no} resource)

export interface OrderDetail {
  order_no: string;
  order_date: string;
  customer: string;
  customer_email: string;
  city: string;
  lines: Array<{ line_no: number; product: string; quantity: number; unit_price: number; amount: number }>;
  total: number;
}

/** The shape of an order number: what a guess has to look like before it reaches the database. */
export const ORDER_NO_PATTERN = /^SO-\d{4,9}$/;

/**
 * One order with its lines, or null. Another company's order number gives
 * exactly the same null as a number that exists nowhere: the query names the
 * company, and row-level security stands behind it.
 */
export async function getOrder(query: Query, orgId: string, orderNo: string): Promise<OrderDetail | null> {
  if (!ORDER_NO_PATTERN.test(orderNo)) return null;
  const [order] = await query<Record<string, unknown>>(
    `SELECT o.order_id, o.order_no, o.order_date::text AS order_date, cu.name AS customer, cu.email AS customer_email, cu.city
     FROM orders AS o
     JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.order_no = $2`,
    [orgId, orderNo],
  );
  if (!order) return null;
  const lines = await query<{ line_no: number; product: string; quantity: number; unit_price: string }>(
    `SELECT i.line_no, p.name AS product, i.quantity, i.unit_price
     FROM order_items AS i
     JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
     WHERE i.org_id = $1 AND i.order_id = $2
     ORDER BY i.line_no`,
    [orgId, order.order_id],
  );
  const shaped = lines.map((l) => ({
    line_no: l.line_no,
    product: l.product,
    quantity: l.quantity,
    unit_price: Number(l.unit_price),
    amount: Math.round(Number(l.unit_price) * l.quantity * 100) / 100,
  }));
  return {
    order_no: String(order.order_no),
    order_date: String(order.order_date),
    customer: String(order.customer),
    customer_email: String(order.customer_email),
    city: String(order.city),
    lines: shaped,
    total: Math.round(shaped.reduce((sum, l) => sum + l.amount, 0) * 100) / 100,
  };
}

/** The answer for an order that isn't the caller's, whether it belongs to another company or to no one. */
export const orderNotFound = (orderNo: string) =>
  `No order ${orderNo} in your company. Order numbers look like SO-1203; list_orders shows yours.`;
