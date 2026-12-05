/**
 * The draft order's database side (step 11). The draft itself lives in the
 * user's UserState Durable Object (src/user-state.ts) as product names and
 * quantities; these queries check what is added against the caller's own
 * company (so the draft only ever names its own customers and products) and
 * price it for view_draft. Like every tool query, each one names the company
 * (org_id = $1) and runs in the caller's forTenant transaction.
 */
import type { Query } from "./db";
import type { Draft, DraftChange, DraftLine } from "./user-state";

export const DRAFT_CUSTOMER_SQL = "SELECT name, email FROM customers WHERE org_id = $1 AND email = lower(btrim($2))";
/** Products by name (any case) or by code (like GRC-103). */
export const DRAFT_PRODUCTS_SQL = "SELECT name, sku FROM products WHERE org_id = $1 AND (lower(name) = ANY($2::text[]) OR upper(sku) = ANY($3::text[]))";
export const DRAFT_PRICES_SQL = "SELECT name, list_price FROM products WHERE org_id = $1 AND name = ANY($2::text[])";

/**
 * The change with each product's stored name (so "sugar 1kg" and "GRC-103"
 * both become "Sugar 1kg"), or what the caller must fix. Nothing unknown to
 * the caller's own company gets into a draft.
 */
export async function checkDraftChange(
  query: Query,
  orgId: string,
  change: DraftChange,
): Promise<{ ok: true; change: DraftChange } | { ok: false; error: string }> {
  if (change.customer_email !== undefined) {
    const [customer] = await query(DRAFT_CUSTOMER_SQL, [orgId, change.customer_email]);
    if (!customer) {
      return { ok: false, error: `No customer in your company has the email "${change.customer_email}". Check the spelling, or find the customer with list_orders. Nothing was added.` };
    }
  }
  if (!change.items?.length) return { ok: true, change };
  const wanted = change.items.map((item) => item.product.trim());
  const found = await query<{ name: string; sku: string | null }>(DRAFT_PRODUCTS_SQL, [orgId, wanted.map((w) => w.toLowerCase()), wanted.map((w) => w.toUpperCase())]);
  const items: DraftLine[] = [];
  const unknown: string[] = [];
  for (const item of change.items) {
    const name = item.product.trim();
    const product = found.find((p) => p.name.toLowerCase() === name.toLowerCase() || p.sku?.toUpperCase() === name.toUpperCase());
    if (product) items.push({ product: product.name, quantity: item.quantity });
    else unknown.push(item.product);
  }
  if (unknown.length) {
    return { ok: false, error: `Your company has no product named ${unknown.map((u) => `"${u}"`).join(", ")}. Use the exact name or code (find_products can look it up). Nothing was added.` };
  }
  return { ok: true, change: { ...change, items } };
}

export interface DraftView {
  customer: { name: string; email: string } | null;
  order_date: string | null;
  lines: Array<{ product: string; quantity: number; list_price: number; amount: number }>;
  estimated_total: number;
  updated_at: string | null;
  expires_at: string | null;
  submitting: boolean;
}

/** The draft with the customer's name and today's list prices, for view_draft (an estimate: prices are set on submit). */
export async function viewDraft(query: Query, orgId: string, draft: Draft | null, ttlMs: number): Promise<DraftView> {
  if (!draft) return { customer: null, order_date: null, lines: [], estimated_total: 0, updated_at: null, expires_at: null, submitting: false };
  const [customer] = draft.customer_email ? await query<{ name: string; email: string }>(DRAFT_CUSTOMER_SQL, [orgId, draft.customer_email]) : [];
  const prices = draft.items.length ? await query<{ name: string; list_price: string }>(DRAFT_PRICES_SQL, [orgId, draft.items.map((i) => i.product)]) : [];
  const priceOf = new Map(prices.map((p) => [p.name, Number(p.list_price)]));
  const lines = draft.items.map((item) => {
    const price = priceOf.get(item.product) ?? 0;
    return { product: item.product, quantity: item.quantity, list_price: price, amount: Math.round(price * item.quantity * 100) / 100 };
  });
  return {
    customer: customer ? { name: customer.name, email: customer.email } : null,
    order_date: draft.order_date,
    lines,
    estimated_total: Math.round(lines.reduce((sum, line) => sum + line.amount, 0) * 100) / 100,
    updated_at: new Date(draft.updated_at).toISOString(),
    expires_at: new Date(draft.updated_at + ttlMs).toISOString(),
    submitting: Boolean(draft.submitting && draft.submitting.until > Date.now()),
  };
}

/** The draft in words, for the model and for apps that show no screens. */
export function draftAsText(view: DraftView): string {
  if (!view.lines.length && !view.customer) return "The draft is empty. Start one with add_to_draft.";
  const lines = view.lines.map((l) => `- ${l.quantity} x ${l.product} at ${l.list_price.toLocaleString("en-US")} = ${l.amount.toLocaleString("en-US")}`);
  return [
    `Draft order for ${view.customer ? `${view.customer.name} (${view.customer.email})` : "no customer yet"}, dated ${view.order_date ?? "the day it is submitted"}:`,
    ...(lines.length ? lines : ["- no products yet"]),
    `Estimated total ${view.estimated_total.toLocaleString("en-US")} at today's list prices; the prices are set when it is submitted.`,
    `It is kept until ${view.expires_at ?? "a day after the last change"} unless it changes again. Submit it with submit_draft.`,
  ].join("\n");
}
