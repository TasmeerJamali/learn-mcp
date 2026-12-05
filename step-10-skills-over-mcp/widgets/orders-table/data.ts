/** OrdersTable's data: list_orders' structuredContent, checked (and get_order's lines). No DOM here: the server tests use it too. */
import { isRecord, maybeText, number, readDisplay, records, text, type Display } from "../shared/read.ts";

export interface Order {
  order_no: string;
  order_date: string;
  customer: string;
  customer_email: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}

export interface Filters {
  from: string | null;
  to: string | null;
  customer: string | null;
  product: string | null;
  page_size: number;
}

export interface OrdersPage {
  orders: Order[];
  next_cursor: string | null;
  filters: Filters;
  display: Display;
}

export function readOrders(value: unknown): OrdersPage | null {
  if (!isRecord(value) || !Array.isArray(value.orders)) return null;
  const filters = isRecord(value.filters) ? value.filters : {};
  return {
    orders: records(value.orders).map((o) => ({
      order_no: text(o.order_no),
      order_date: text(o.order_date),
      customer: text(o.customer),
      customer_email: text(o.customer_email),
      city: text(o.city),
      lines: number(o.lines),
      units: number(o.units),
      total: number(o.total),
    })),
    next_cursor: maybeText(value.next_cursor),
    filters: {
      from: maybeText(filters.from),
      to: maybeText(filters.to),
      customer: maybeText(filters.customer),
      product: maybeText(filters.product),
      page_size: number(filters.page_size) || 20,
    },
    display: readDisplay(value.display),
  };
}

export interface Line {
  line_no: number;
  product: string;
  quantity: number;
  unit_price: number;
  amount: number;
}
export type Detail = { state: "loading" } | { state: "ready"; lines: Line[] } | { state: "error"; message: string };

export const readLines = (value: unknown): Line[] | null =>
  isRecord(value) && Array.isArray(value.lines)
    ? records(value.lines).map((l) => ({
        line_no: number(l.line_no),
        product: text(l.product),
        quantity: number(l.quantity),
        unit_price: number(l.unit_price),
        amount: number(l.amount),
      }))
    : null;
