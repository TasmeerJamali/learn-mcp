/**
 * Sample tool results for the widget tests, shaped like the server's real
 * structuredContent (test/widgets.test.ts checks the real results have these
 * keys). One customer's name is page code, to prove it shows as text.
 */
export const HOSTILE_NAME = `<img src=x onerror="document.title='hacked'">Evil Mart`;

const order = (n: number, customer: string, total: number) => ({
  order_no: `SO-${1200 - n}`,
  order_date: `2026-11-${String(28 - n).padStart(2, "0")}`,
  customer,
  customer_email: `${customer.toLowerCase().replace(/[^a-z]+/g, ".")}@mail.example`,
  city: n % 2 ? "Lahore" : "Karachi",
  lines: 1 + (n % 3),
  units: 5 + n,
  total,
});

export const ordersPage = {
  orders: [order(0, "Al-Noor Traders", 64_500), order(1, HOSTILE_NAME, 9_800), order(2, "Khan General Store", 125_000)],
  next_cursor: "eyJkIjoiMjAyNi0xMS0yNiIsImkiOjE5OH0",
  filters: { from: "2026-11-01", to: "2026-11-30", customer: null, product: null, page_size: 3 },
  display: { currency: "PKR", big_sale: 100_000 },
};

export const nextOrdersPage = {
  orders: [order(3, "Madina Mart", 4_200)],
  next_cursor: null,
  filters: ordersPage.filters,
  display: ordersPage.display,
};

export const orderDetail = {
  order_no: "SO-1200",
  order_date: "2026-11-28",
  customer: "Al-Noor Traders",
  customer_email: "al.noor.traders@mail.example",
  city: "Karachi",
  lines: [
    { line_no: 1, product: "Basmati Rice 5kg", quantity: 20, unit_price: 2450, amount: 49_000 },
    { line_no: 2, product: "Sugar 1kg", quantity: 50, unit_price: 310, amount: 15_500 },
  ],
  total: 64_500,
};

/** By month, with no sales in August 2026: the chart must still show August, as zero. */
export const monthSummary = {
  group_by: "month",
  period: { from: null, to: null },
  totals: { orders: 61, units: 1_480, revenue: 2_745_300 },
  rows: [
    { month: "2026-06", orders: 12, revenue: 410_200 },
    { month: "2026-07", orders: 15, revenue: 615_000 },
    { month: "2026-09", orders: 9, revenue: 288_100 },
    { month: "2026-10", orders: 14, revenue: 702_000 },
    { month: "2026-11", orders: 11, revenue: 730_000 },
  ],
  limit: 10,
  display: { currency: "PKR", big_sale: 0 },
};

export const productSummary = {
  group_by: "product",
  period: { from: null, to: null },
  totals: monthSummary.totals,
  rows: [
    { product: "Basmati Rice 5kg", category: "Grocery", units: 410, revenue: 1_004_500 },
    { product: "Cooking Oil 5L", category: "Grocery", units: 220, revenue: 704_000 },
    { product: "Dish Soap 500ml", category: "Cleaning", units: 300, revenue: 96_000 },
  ],
  limit: 10,
  display: { currency: "PKR", big_sale: 0 },
};

export const formData = {
  customers: [
    { name: "Al-Noor Traders", email: "al.noor.traders@mail.example", city: "Karachi" },
    { name: "Khan General Store", email: "khan.store@mail.example", city: "Lahore" },
    { name: HOSTILE_NAME, email: "evil@mail.example", city: "Quetta" },
  ],
  products: [
    { name: "Basmati Rice 5kg", sku: "GRC-101", list_price: 2450, category: "Grocery" },
    { name: "Sugar 1kg", sku: "GRC-103", list_price: 310, category: "Grocery" },
    { name: "Dish Soap 500ml", sku: "CLN-201", list_price: 320, category: "Cleaning" },
  ],
  truncated: { customers: false, products: false },
  prefill: { customer_email: "khan.store@mail.example", order_date: "2026-12-01", items: [{ product: "Sugar 1kg", quantity: 40 }] },
  unmatched: { customer: null, products: ["Suger 2kg"] },
  display: { currency: "PKR", big_sale: 100_000 },
};

export const recordedOrder = {
  order_no: "SO-1501",
  order_date: "2026-12-01",
  customer: "Khan General Store",
  lines: [
    { line_no: 1, product: "Sugar 1kg", quantity: 40, unit_price: 310, amount: 12_400 },
    { line_no: 2, product: "Basmati Rice 5kg", quantity: 2, unit_price: 2450, amount: 4_900 },
  ],
  total: 17_300,
};

/** A tool result as the host passes it to the widget. */
export const result = (structuredContent: unknown, text = "(the text answer)") => ({ content: [{ type: "text" as const, text }], structuredContent: structuredContent as Record<string, unknown> });
export const toolError = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
