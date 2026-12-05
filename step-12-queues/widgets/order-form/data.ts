/** OrderForm's data: open_order_form's structuredContent and create_order's, checked, and the form's rules. No DOM here: the tests use it too. */
import { isRecord, maybeText, number, readDisplay, records, text, type Display } from "../shared/read.ts";

export const MAX_LINES = 20;
export const MAX_QUANTITY = 10_000;

export interface Customer {
  name: string;
  email: string;
  city: string;
}
export interface Product {
  name: string;
  sku: string | null;
  list_price: number;
  category: string;
}
export interface FormData {
  customers: Customer[];
  products: Product[];
  truncated: { customers: boolean; products: boolean };
  prefill: { customer_email: string | null; order_date: string | null; items: Array<{ product: string; quantity: number }> };
  unmatched: { customer: string | null; products: string[] };
  display: Display;
}

export function readForm(value: unknown): FormData | null {
  if (!isRecord(value) || !Array.isArray(value.customers) || !Array.isArray(value.products)) return null;
  const truncated = isRecord(value.truncated) ? value.truncated : {};
  const prefill = isRecord(value.prefill) ? value.prefill : {};
  const unmatched = isRecord(value.unmatched) ? value.unmatched : {};
  return {
    customers: records(value.customers).map((c) => ({ name: text(c.name), email: text(c.email), city: text(c.city) })),
    products: records(value.products).map((p) => ({ name: text(p.name), sku: maybeText(p.sku), list_price: number(p.list_price), category: text(p.category) })),
    truncated: { customers: truncated.customers === true, products: truncated.products === true },
    prefill: {
      customer_email: maybeText(prefill.customer_email),
      order_date: maybeText(prefill.order_date),
      items: records(prefill.items).map((i) => ({ product: text(i.product), quantity: number(i.quantity) })),
    },
    unmatched: {
      customer: maybeText(unmatched.customer),
      products: Array.isArray(unmatched.products) ? unmatched.products.map(text).filter(Boolean) : [],
    },
    display: readDisplay(value.display),
  };
}

export interface Recorded {
  order_no: string;
  order_date: string;
  customer: string;
  lines: Array<{ line_no: number; product: string; quantity: number; unit_price: number; amount: number }>;
  total: number;
}
export const readRecorded = (value: unknown): Recorded | null =>
  isRecord(value) && typeof value.order_no === "string"
    ? {
        order_no: value.order_no,
        order_date: text(value.order_date),
        customer: text(value.customer),
        lines: records(value.lines).map((l) => ({
          line_no: number(l.line_no),
          product: text(l.product),
          quantity: number(l.quantity),
          unit_price: number(l.unit_price),
          amount: number(l.amount),
        })),
        total: number(value.total),
      }
    : null;

export interface Line {
  id: number;
  product: string;
  quantity: string;
}
export type Status = { kind: "editing" } | { kind: "saving" } | { kind: "saved"; order: Recorded } | { kind: "refused"; message: string };

let nextId = 1;
export const newLine = (product = "", quantity = "1"): Line => ({ id: nextId++, product, quantity });

export interface Problems {
  customer?: string;
  date?: string;
  lines: Record<number, { product?: string; quantity?: string }>;
  form?: string;
}

/** What is wrong with the form, field by field: the same rules create_order applies. */
export function check(customer: string, date: string, lines: Line[], latest: string): Problems {
  const problems: Problems = { lines: {} };
  if (!customer) problems.customer = "Choose the customer.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) problems.date = "Enter the order's date.";
  else if (date > latest) problems.date = "An order can't be dated in the future.";
  else if (date < "2000-01-01") problems.date = "Check the year.";
  const seen = new Set<string>();
  for (const line of lines) {
    const own: { product?: string; quantity?: string } = {};
    if (!line.product) own.product = "Choose a product.";
    else if (seen.has(line.product)) own.product = "This product is already on another line: change that line's quantity instead.";
    seen.add(line.product);
    const quantity = Number(line.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) own.quantity = `A whole number from 1 to ${MAX_QUANTITY.toLocaleString()}.`;
    if (own.product || own.quantity) problems.lines[line.id] = own;
  }
  if (!lines.length) problems.form = "Add at least one line.";
  return problems;
}
export const hasProblems = (p: Problems) => Boolean(p.customer || p.date || p.form || Object.keys(p.lines).length);
