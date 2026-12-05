/**
 * The sales questions the tools can answer, each one fixed SQL that was
 * written and reviewed here. The model never sends SQL: it picks a question
 * from a list and fills in typed parameters (dates and a row limit), which go
 * to Postgres as query parameters ($1, $2, ...), never pasted into the text.
 *
 * Every query is scoped to one company: $1 is always the caller's org_id, from
 * the verified token, and every table in every join is matched on org_id too.
 */
import type { Query } from "./db";

// ---------------------------------------------------------------------------
// answer_business_question

type Kind = "text" | "int" | "money" | "percent";
type Value = string | number | null;
export type Row = Record<string, Value>;

interface Question {
  title: string;
  /** One line for the model: what it answers, and when to choose it. */
  summary: string;
  /** Ranked lists honor the caller's limit; series (one row per month) return every row. */
  ranked: boolean;
  columns: Array<[name: string, kind: Kind]>;
  sql: string;
}

/** The period filter every question shares: $2 and $3 are the first and last day, both optional. */
const IN_PERIOD = "($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)";
/** Joins an order line to its order, inside one company. */
const LINE_TO_ORDER = "JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id";

export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue by month",
    summary: "revenue and number of orders in each month",
    ranked: false,
    columns: [["month", "text"], ["orders", "int"], ["revenue", "money"]],
    sql: `SELECT to_char(o.order_date, 'YYYY-MM') AS month,
                 count(DISTINCT o.order_id)::int AS orders,
                 sum(i.quantity * i.unit_price) AS revenue
          FROM order_items AS i ${LINE_TO_ORDER}
          WHERE i.org_id = $1 AND ${IN_PERIOD}
          GROUP BY 1 ORDER BY 1 LIMIT $4::int`,
  },
  top_products: {
    title: "Top products by revenue",
    summary: "the products that brought in the most revenue, with units sold",
    ranked: true,
    columns: [["product", "text"], ["category", "text"], ["units", "int"], ["revenue", "money"]],
    sql: `SELECT p.name AS product, c.name AS category, sum(i.quantity)::int AS units, sum(i.quantity * i.unit_price) AS revenue
          FROM order_items AS i ${LINE_TO_ORDER}
          JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
          JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE i.org_id = $1 AND ${IN_PERIOD}
          GROUP BY p.product_id, p.name, c.name
          ORDER BY revenue DESC, product LIMIT $4::int`,
  },
  top_customers: {
    title: "Best customers by revenue",
    summary: "the customers who bought the most (who bought the most last month, for example)",
    ranked: true,
    columns: [["customer", "text"], ["city", "text"], ["orders", "int"], ["revenue", "money"]],
    sql: `SELECT cu.name AS customer, cu.city, count(DISTINCT o.order_id)::int AS orders, sum(i.quantity * i.unit_price) AS revenue
          FROM order_items AS i ${LINE_TO_ORDER}
          JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          WHERE i.org_id = $1 AND ${IN_PERIOD}
          GROUP BY cu.customer_id, cu.name, cu.city
          ORDER BY revenue DESC, customer LIMIT $4::int`,
  },
  revenue_by_category: {
    title: "Revenue by category",
    summary: "revenue, units and share of the total for each product category",
    ranked: false,
    columns: [["category", "text"], ["units", "int"], ["revenue", "money"], ["share_percent", "percent"]],
    sql: `SELECT c.name AS category, sum(i.quantity)::int AS units, sum(i.quantity * i.unit_price) AS revenue,
                 round(100 * sum(i.quantity * i.unit_price) / sum(sum(i.quantity * i.unit_price)) OVER (), 1) AS share_percent
          FROM order_items AS i ${LINE_TO_ORDER}
          JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
          JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE i.org_id = $1 AND ${IN_PERIOD}
          GROUP BY c.category_id, c.name
          ORDER BY revenue DESC, category LIMIT $4::int`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    summary: "revenue, customers and orders for each city the customers are in now",
    ranked: false,
    columns: [["city", "text"], ["customers", "int"], ["orders", "int"], ["revenue", "money"]],
    sql: `SELECT cu.city, count(DISTINCT cu.customer_id)::int AS customers, count(DISTINCT o.order_id)::int AS orders,
                 sum(i.quantity * i.unit_price) AS revenue
          FROM order_items AS i ${LINE_TO_ORDER}
          JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          WHERE i.org_id = $1 AND ${IN_PERIOD}
          GROUP BY cu.city
          ORDER BY revenue DESC, cu.city LIMIT $4::int`,
  },
  average_order_value: {
    title: "Average order value by month",
    summary: "the number of orders, revenue and average order value in each month",
    ranked: false,
    columns: [["month", "text"], ["orders", "int"], ["revenue", "money"], ["average_order", "money"]],
    sql: `WITH order_totals AS (
            SELECT o.order_id, o.order_date, sum(i.quantity * i.unit_price) AS total
            FROM order_items AS i ${LINE_TO_ORDER}
            WHERE i.org_id = $1 AND ${IN_PERIOD}
            GROUP BY o.order_id, o.order_date
          )
          SELECT to_char(order_date, 'YYYY-MM') AS month, count(*)::int AS orders, sum(total) AS revenue,
                 round(avg(total), 2) AS average_order
          FROM order_totals GROUP BY 1 ORDER BY 1 LIMIT $4::int`,
  },
  repeat_customers: {
    title: "Repeat customers",
    summary: "customers who ordered two or more times, with their first and last order",
    ranked: true,
    columns: [["customer", "text"], ["city", "text"], ["orders", "int"], ["first_order", "text"], ["last_order", "text"], ["revenue", "money"]],
    sql: `SELECT cu.name AS customer, cu.city, count(DISTINCT o.order_id)::int AS orders,
                 min(o.order_date)::text AS first_order, max(o.order_date)::text AS last_order,
                 sum(i.quantity * i.unit_price) AS revenue
          FROM order_items AS i ${LINE_TO_ORDER}
          JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          WHERE i.org_id = $1 AND ${IN_PERIOD}
          GROUP BY cu.customer_id, cu.name, cu.city
          HAVING count(DISTINCT o.order_id) >= 2
          ORDER BY orders DESC, revenue DESC, customer LIMIT $4::int`,
  },
  lapsed_customers: {
    title: "Customers who stopped ordering",
    summary: "customers whose last order is more than 60 days before the end of the period (or before the latest sale)",
    ranked: true,
    columns: [["customer", "text"], ["city", "text"], ["last_order", "text"], ["days_since_last_order", "int"], ["orders", "int"]],
    sql: `WITH as_of AS (
            SELECT coalesce($3::date, (SELECT max(order_date) FROM orders WHERE org_id = $1)) AS day
          ),
          last_orders AS (
            SELECT o.customer_id, max(o.order_date) AS last_order, count(*)::int AS orders
            FROM orders AS o
            WHERE o.org_id = $1 AND ${IN_PERIOD}
            GROUP BY o.customer_id
          )
          SELECT cu.name AS customer, cu.city, l.last_order::text AS last_order,
                 ((SELECT day FROM as_of) - l.last_order)::int AS days_since_last_order, l.orders
          FROM last_orders AS l
          JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
          WHERE (SELECT day FROM as_of) - l.last_order > 60
          ORDER BY l.last_order, customer LIMIT $4::int`,
  },
  unsold_products: {
    title: "Products with no sales",
    summary: "products that sold nothing in the period, with when each last sold",
    ranked: true,
    columns: [["product", "text"], ["category", "text"], ["list_price", "money"], ["last_sold", "text"]],
    sql: `SELECT p.name AS product, c.name AS category, p.list_price,
                 (SELECT max(o.order_date)::text FROM order_items AS i ${LINE_TO_ORDER}
                  WHERE i.org_id = p.org_id AND i.product_id = p.product_id) AS last_sold
          FROM products AS p
          JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE p.org_id = $1
            AND NOT EXISTS (SELECT 1 FROM order_items AS i ${LINE_TO_ORDER}
                            WHERE i.org_id = p.org_id AND i.product_id = p.product_id AND ${IN_PERIOD})
          ORDER BY last_sold NULLS FIRST, product LIMIT $4::int`,
  },
  price_changes: {
    title: "Products sold at more than one price",
    summary: "products whose sale price changed, with the first, latest and current list price",
    ranked: true,
    columns: [["product", "text"], ["first_price", "money"], ["latest_price", "money"], ["list_price", "money"], ["distinct_prices", "int"]],
    sql: `SELECT p.name AS product,
                 (array_agg(i.unit_price ORDER BY o.order_date, o.order_no))[1] AS first_price,
                 (array_agg(i.unit_price ORDER BY o.order_date DESC, o.order_no DESC))[1] AS latest_price,
                 p.list_price,
                 count(DISTINCT i.unit_price)::int AS distinct_prices
          FROM order_items AS i ${LINE_TO_ORDER}
          JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
          WHERE i.org_id = $1 AND ${IN_PERIOD}
          GROUP BY p.product_id, p.name, p.list_price
          HAVING count(DISTINCT i.unit_price) > 1
          ORDER BY product LIMIT $4::int`,
  },
} satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

/** The most rows a series question (one row per month or category) returns. */
const SERIES_CAP = 120;

/** pg returns numeric and bigint values as strings, to keep them exact; turn them into numbers for the reply. */
function convert(value: unknown, kind: Kind): Value {
  if (value === null || value === undefined) return null;
  if (kind === "text") return String(value);
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export interface Answer {
  question: QuestionName;
  title: string;
  period: { from: string | null; to: string | null };
  rows: Row[];
}

export interface AnswerInput {
  question: QuestionName;
  from?: string;
  to?: string;
  limit: number;
}

export async function answerQuestion(query: Query, orgId: string, input: AnswerInput): Promise<Answer> {
  const question: Question = QUESTIONS[input.question];
  const from = input.from ?? null;
  const to = input.to ?? null;
  const limit = question.ranked ? input.limit : SERIES_CAP;
  const raw = await query(question.sql, [orgId, from, to, limit]);
  const rows = raw.map((row) => Object.fromEntries(question.columns.map(([name, kind]) => [name, convert(row[name], kind)])));
  return { question: input.question, title: question.title, period: { from, to }, rows };
}

const money = (value: Value) => (typeof value === "number" ? value.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "n/a");

/** One readable line per row, for the text part of the reply. */
export function answerAsText(answer: Answer): string {
  const question: Question = QUESTIONS[answer.question];
  const { from, to } = answer.period;
  const period = from || to ? ` (${from ?? "start"} to ${to ?? "latest"})` : " (all of your sales history)";
  if (!answer.rows.length) return `${answer.title}${period}: nothing found.`;
  const lines = answer.rows.map((row) =>
    question.columns
      .map(([name, kind]) => {
        const value = row[name] ?? null;
        if (kind === "money") return `${name.replaceAll("_", " ")} ${money(value)}`;
        if (kind === "percent") return `${value}%`;
        if (kind === "int") return `${value} ${name.replaceAll("_", " ")}`;
        return String(value);
      })
      .join(", "),
  );
  return [`${answer.title}${period}, amounts in your company's currency (the demo data is in rupees):`, ...lines.map((l) => `- ${l}`)].join("\n");
}

// ---------------------------------------------------------------------------
// describe_schema

/** The tables the tools explain: the five business tables and the imported spreadsheet. */
export const SCHEMA_TABLES = ["public.categories", "public.customers", "public.products", "public.orders", "public.order_items", "staging.flat_sales"];

export interface TableDescription {
  table: string;
  purpose: string;
  rowsInYourCompany: number;
  columns: Array<{ name: string; type: string; required: boolean }>;
  primaryKey: string;
  foreignKeys: string[];
  unique: string[];
  checks: string[];
}

export interface SchemaDescription {
  tables: TableDescription[];
  salesHistory: { firstOrder: string | null; lastOrder: string | null; orders: number };
}

const displayName = (qualified: string) => qualified.replace(/^public\./, "");

export async function describeSchema(query: Query, orgId: string): Promise<SchemaDescription> {
  const tables = await query<{ table: string; purpose: string | null }>(
    `SELECT n.nspname || '.' || c.relname AS table, obj_description(c.oid, 'pg_class') AS purpose
     FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND n.nspname || '.' || c.relname = ANY($1::text[])`,
    [SCHEMA_TABLES],
  );
  const columns = await query<{ table: string; name: string; type: string; required: boolean }>(
    `SELECT n.nspname || '.' || c.relname AS table, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required
     FROM pg_attribute AS a JOIN pg_class AS c ON c.oid = a.attrelid JOIN pg_namespace AS n ON n.oid = c.relnamespace
     WHERE a.attnum > 0 AND NOT a.attisdropped AND n.nspname || '.' || c.relname = ANY($1::text[])
     ORDER BY a.attnum`,
    [SCHEMA_TABLES],
  );
  const constraints = await query<{ table: string; type: string; definition: string }>(
    `SELECT n.nspname || '.' || c.relname AS table, con.contype AS type, pg_get_constraintdef(con.oid) AS definition
     FROM pg_constraint AS con JOIN pg_class AS c ON c.oid = con.conrelid JOIN pg_namespace AS n ON n.oid = c.relnamespace
     WHERE con.contype IN ('p', 'f', 'u', 'c') AND n.nspname || '.' || c.relname = ANY($1::text[])
     ORDER BY con.contype, con.conname`,
    [SCHEMA_TABLES],
  );
  // Row counts and dates for the caller's own company only.
  const counts = await query<{ table: string; rows: number }>(
    `SELECT 'public.categories' AS table, count(*)::int AS rows FROM categories WHERE org_id = $1
     UNION ALL SELECT 'public.customers', count(*)::int FROM customers WHERE org_id = $1
     UNION ALL SELECT 'public.products', count(*)::int FROM products WHERE org_id = $1
     UNION ALL SELECT 'public.orders', count(*)::int FROM orders WHERE org_id = $1
     UNION ALL SELECT 'public.order_items', count(*)::int FROM order_items WHERE org_id = $1
     UNION ALL SELECT 'staging.flat_sales', count(*)::int FROM staging.flat_sales WHERE org_id = $1`,
    [orgId],
  );
  const [history] = await query<{ first: string | null; last: string | null; orders: number }>(
    "SELECT min(order_date)::text AS first, max(order_date)::text AS last, count(*)::int AS orders FROM orders WHERE org_id = $1",
    [orgId],
  );

  const purposeOf = new Map(tables.map((t) => [t.table, t.purpose ?? ""]));
  const rowsOf = new Map(counts.map((c) => [c.table, c.rows]));
  const described = SCHEMA_TABLES.filter((table) => purposeOf.has(table)).map((table): TableDescription => {
    const own = constraints.filter((c) => c.table === table);
    const ofType = (type: string) => own.filter((c) => c.type === type).map((c) => c.definition);
    return {
      table: displayName(table),
      purpose: purposeOf.get(table) ?? "",
      rowsInYourCompany: rowsOf.get(table) ?? 0,
      columns: columns.filter((c) => c.table === table).map(({ name, type, required }) => ({ name, type, required })),
      primaryKey: ofType("p")[0] ?? "",
      foreignKeys: ofType("f"),
      unique: ofType("u"),
      checks: ofType("c"),
    };
  });
  return {
    tables: described,
    salesHistory: { firstOrder: history?.first ?? null, lastOrder: history?.last ?? null, orders: history?.orders ?? 0 },
  };
}

export function schemaAsText(schema: SchemaDescription): string {
  const { firstOrder, lastOrder, orders } = schema.salesHistory;
  const lines = [
    "Sales database (Neon Postgres). Every table has an org_id column: each row belongs to one company, every key",
    "includes org_id, and you only ever see your own company's rows. Row counts are your company's.",
    orders ? `Your sales history runs ${firstOrder} to ${lastOrder} (${orders} orders).` : "Your company has no sales yet.",
  ];
  for (const t of schema.tables) {
    lines.push("", `${t.table} (${t.rowsInYourCompany} rows): ${t.purpose}`);
    lines.push(`  columns: ${t.columns.map((c) => `${c.name} ${c.type}${c.required ? "" : " (optional)"}`).join(", ")}`);
    lines.push(`  ${t.primaryKey}`);
    for (const fk of t.foreignKeys) lines.push(`  ${fk}`);
    for (const u of t.unique) lines.push(`  ${u}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// compare_designs

export const COMPARISONS = {
  customer_details: "how each customer's name, email and city are stored: many copies in the spreadsheet, one row in customers",
  revenue_by_city: "revenue per city from the spreadsheet against the normalized tables",
  revenue_by_category: "revenue per category from the spreadsheet against the normalized tables",
  top_customers: "revenue per customer from the spreadsheet (grouped by the name typed) against the normalized tables",
  product_prices: "each product's categories and prices in the spreadsheet against one list price plus the price kept on each sale",
} as const;
export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

export interface Comparison {
  comparison: ComparisonName;
  /** What the flat spreadsheet says. */
  flat: Row[];
  /** What the normalized tables say. */
  normalized: Row[];
  /** Plain-language findings: each difference and the anomaly behind it. */
  findings: string[];
}

/** A spreadsheet row whose price and quantity cells each hold exactly one number. */
const ONE_VALUE = String.raw`f.unit_price ~ '^\s*[0-9]+(\.[0-9]+)?\s*$' AND f.quantity ~ '^\s*[0-9]+\s*$'`;
const FLAT_AMOUNT = "f.unit_price::numeric * f.quantity::integer";

async function skippedRows(query: Query, orgId: string): Promise<number> {
  const [row] = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM staging.flat_sales AS f WHERE f.org_id = $1 AND NOT (${ONE_VALUE})`,
    [orgId],
  );
  return row?.n ?? 0;
}

/** Compares two "key -> amount" lists and describes what differs. */
function revenueFindings(label: string, flat: Row[], normalized: Row[], skipped: number): string[] {
  const findings: string[] = [];
  const flatBy = new Map(flat.map((r) => [String(r.key), Number(r.revenue)]));
  const normBy = new Map(normalized.map((r) => [String(r.key), Number(r.revenue)]));
  const onlyFlat = [...flatBy.keys()].filter((k) => !normBy.has(k));
  const onlyNorm = [...normBy.keys()].filter((k) => !flatBy.has(k));
  if (onlyFlat.length) findings.push(`The spreadsheet has ${label} values the clean data doesn't: ${onlyFlat.join(", ")}. They are inconsistent copies of a fact stored on every row.`);
  if (onlyNorm.length) findings.push(`Only the normalized tables have: ${onlyNorm.join(", ")}.`);
  const changed = [...flatBy.keys()].filter((k) => normBy.has(k) && Math.abs((flatBy.get(k) ?? 0) - (normBy.get(k) ?? 0)) > 0.005);
  if (changed.length) findings.push(`Different totals for: ${changed.map((k) => `${k} (spreadsheet ${money(flatBy.get(k) ?? 0)}, normalized ${money(normBy.get(k) ?? 0)})`).join("; ")}.`);
  const flatTotal = [...flatBy.values()].reduce((a, b) => a + b, 0);
  const normTotal = [...normBy.values()].reduce((a, b) => a + b, 0);
  findings.push(`Total revenue: spreadsheet ${money(flatTotal)}, normalized ${money(normTotal)}.`);
  if (skipped) findings.push(`${skipped} spreadsheet rows hold several products in one cell (they break first normal form), so a query can't sum their price and quantity without splitting them first; their revenue is missing from the spreadsheet total.`);
  return findings;
}

export async function compareDesigns(query: Query, orgId: string, comparison: ComparisonName): Promise<Comparison> {
  const [present] = await query<{ n: number }>("SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = $1", [orgId]);
  if (!present?.n) {
    return { comparison, flat: [], normalized: [], findings: ["Your company has no imported spreadsheet (no rows in staging.flat_sales), so there is nothing to compare."] };
  }
  switch (comparison) {
    case "customer_details": {
      const flat = await query(
        `WITH variants AS (
           SELECT lower(btrim(f.customer_email)) AS customer_key, btrim(f.customer_name) AS name, btrim(f.customer_email) AS email,
                  btrim(f.customer_city) AS city, count(*)::int AS rows, min(f.order_date)::text AS first_seen, max(f.order_date)::text AS last_seen
           FROM staging.flat_sales AS f WHERE f.org_id = $1
           GROUP BY 1, 2, 3, 4
         )
         SELECT * FROM variants AS v
         WHERE (SELECT count(*) FROM variants AS w WHERE w.customer_key = v.customer_key) > 1
         ORDER BY customer_key, first_seen, name LIMIT 50`,
        [orgId],
      );
      const keys = [...new Set(flat.map((r) => String(r.customer_key)))];
      const normalized = await query(
        "SELECT email AS customer_key, name, city FROM customers WHERE org_id = $1 AND email = ANY($2::text[]) ORDER BY email",
        [orgId, keys],
      );
      const [counts] = await query<{ by_name: number; by_email: number; customers: number; city_cells: number }>(
        `SELECT (SELECT count(DISTINCT btrim(customer_name))::int FROM staging.flat_sales WHERE org_id = $1) AS by_name,
                (SELECT count(DISTINCT lower(btrim(customer_email)))::int FROM staging.flat_sales WHERE org_id = $1) AS by_email,
                (SELECT count(*)::int FROM customers WHERE org_id = $1) AS customers,
                (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS city_cells`,
        [orgId],
      );
      const findings = keys.map((key) => {
        const variants = flat.filter((r) => r.customer_key === key);
        const clean = normalized.find((r) => r.customer_key === key);
        const parts = variants.map((v) => `"${v.name}", ${v.email}, ${v.city} on ${v.rows} rows (${v.first_seen} to ${v.last_seen})`);
        return `${clean?.name ?? key}: the spreadsheet stores ${variants.length} versions: ${parts.join("; ")}. The customers table keeps one row: ${clean ? `${clean.name}, ${clean.city}` : "not found"}.`;
      });
      findings.push(
        `The spreadsheet stores a customer's name, email and city on every one of its ${counts?.city_cells} rows, so when a detail changes, old rows keep the old value: that is how one customer ends up with two cities (an update anomaly).`,
        `Counting customers by the name typed gives ${counts?.by_name}, by email ${counts?.by_email}; the customers table has ${counts?.customers}, one row each.`,
      );
      return { comparison, flat: rowsOf(flat), normalized: rowsOf(normalized), findings };
    }
    case "revenue_by_city":
    case "revenue_by_category":
    case "top_customers": {
      const flatKey = { revenue_by_city: "btrim(f.customer_city)", revenue_by_category: "btrim(f.category)", top_customers: "btrim(f.customer_name)" }[comparison];
      const normalizedSql = {
        revenue_by_city: `SELECT cu.city AS key, sum(i.quantity * i.unit_price) AS revenue FROM order_items AS i ${LINE_TO_ORDER}
                          JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
                          WHERE i.org_id = $1 GROUP BY 1 ORDER BY revenue DESC, key`,
        revenue_by_category: `SELECT c.name AS key, sum(i.quantity * i.unit_price) AS revenue FROM order_items AS i
                              JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
                              JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
                              WHERE i.org_id = $1 GROUP BY 1 ORDER BY revenue DESC, key`,
        top_customers: `SELECT cu.name AS key, sum(i.quantity * i.unit_price) AS revenue FROM order_items AS i ${LINE_TO_ORDER}
                        JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
                        WHERE i.org_id = $1 GROUP BY cu.customer_id, cu.name ORDER BY revenue DESC, key`,
      }[comparison];
      const flat = rowsOf(
        await query(
          `SELECT ${flatKey} AS key, sum(${FLAT_AMOUNT}) AS revenue
           FROM staging.flat_sales AS f WHERE f.org_id = $1 AND ${ONE_VALUE}
           GROUP BY 1 ORDER BY revenue DESC, key`,
          [orgId],
        ),
      );
      const normalized = rowsOf(await query(normalizedSql, [orgId]));
      const label = { revenue_by_city: "city", revenue_by_category: "category", top_customers: "customer name" }[comparison];
      const findings = revenueFindings(label, flat, normalized, await skippedRows(query, orgId));
      if (comparison === "revenue_by_city") {
        findings.push("The spreadsheet files each sale under the city typed on that row; the normalized tables use the city each customer is in now. If you need the city at the time of the sale, store it on the order on purpose, the way order_items keeps unit_price.");
      }
      return { comparison, flat, normalized, findings };
    }
    case "product_prices": {
      const flat = rowsOf(
        await query(
          `SELECT btrim(f.product_name) AS product,
                  string_agg(DISTINCT btrim(f.category), ', ') AS categories,
                  string_agg(DISTINCT btrim(f.unit_price), ', ') AS prices,
                  count(*)::int AS rows
           FROM staging.flat_sales AS f WHERE f.org_id = $1 AND ${ONE_VALUE}
           GROUP BY 1
           HAVING count(DISTINCT btrim(f.category)) > 1 OR count(DISTINCT btrim(f.unit_price)) > 1
           ORDER BY 1`,
          [orgId],
        ),
      );
      const normalized = rowsOf(
        await query(
          `SELECT p.name AS product, c.name AS category, p.list_price,
                  string_agg(DISTINCT i.unit_price::text, ', ') AS prices_sold_at
           FROM products AS p
           JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
           JOIN order_items AS i ON i.org_id = p.org_id AND i.product_id = p.product_id
           WHERE p.org_id = $1 AND p.name = ANY($2::text[])
           GROUP BY p.product_id, p.name, c.name, p.list_price ORDER BY 1`,
          [orgId, flat.map((r) => String(r.product))],
        ),
      );
      const findings = flat.map((r) => {
        const clean = normalized.find((n) => n.product === r.product);
        return `${r.product}: the spreadsheet shows categories "${r.categories}" and prices ${r.prices} across ${r.rows} rows. Normalized: category ${clean?.category}, list price ${clean?.list_price}, and each sale keeps the price it was sold at (${clean?.prices_sold_at}).`;
      });
      findings.push("A different category on some rows is an inconsistent copy (a product has one category). A different price is real history: unit_price on order_items is a copy kept on purpose, so a price change never rewrites past sales.");
      return { comparison, flat, normalized, findings };
    }
  }
}

/** Plain JSON values for the reply: numbers as numbers, everything else as text. */
function rowsOf(rows: Array<Record<string, unknown>>): Row[] {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => {
        if (value === null || value === undefined) return [key, null];
        if (typeof value === "number") return [key, value];
        if (typeof value === "string" && key !== "key" && /^-?\d+(\.\d+)?$/.test(value)) return [key, Number(value)];
        return [key, String(value)];
      }),
    ),
  );
}

export function comparisonAsText(result: Comparison): string {
  return [`Comparing designs: ${COMPARISONS[result.comparison]}.`, ...result.findings.map((f) => `- ${f}`)].join("\n");
}
