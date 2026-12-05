/**
 * Writes db/migrations/0001_staging_flat_sales.sql: a year of a small
 * distributor's sales as one flat spreadsheet, one row per order line, with
 * the mistakes real spreadsheets have. Seeded, so running it again produces the
 * same file byte for byte (a test checks this). Run it only before the
 * migration has been applied anywhere: an applied migration never changes.
 *
 *   node db/tools/generate-flat-sales.ts
 *
 * The demo company is a wholesale distributor in Pakistan selling to shops,
 * Dec 1, 2025 to Nov 30, 2026, prices in rupees. Planted on purpose:
 * - Al-Noor Traders moved from Lahore to Islamabad in July 2026; one later
 *   order still says Lahore on one of its lines (the city is copied onto every row).
 * - Khan General Store is sometimes typed "Khan Gen. Store" (same email).
 * - Madina Cash & Carry's email is sometimes typed with capitals.
 * - Dishwashing Liquid 500ml is filed under "Cleaning" on some rows, "Household" on the rest.
 * - "Personal care" and "Personal Care" are both used.
 * - Prices change during the year (cooking oil, atta, tea up; sugar down).
 * - A few rows put two products in one cell, with "; " between the values.
 * - Sunrise Mart ordered once, so deleting that order deletes the customer.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";

const OUTPUT = path.join(import.meta.dirname, "..", "migrations", "0001_staging_flat_sales.sql");
const DEMO_ORG = "demo-company";

/** mulberry32: a tiny seeded random number generator, so the data never changes between runs. */
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = seeded(20261205);
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
const between = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));

interface Product {
  name: string;
  category: string;
  /** Price changes: [from date, price], oldest first. */
  prices: Array<[string, number]>;
  /** Usual order quantity range. */
  quantity: [number, number];
  /** Months (1-12) when it sells more. */
  peak?: number[];
}

const PRODUCTS: Product[] = [
  { name: "Basmati Rice 5kg", category: "Grocery", prices: [["2025-12-01", 2450]], quantity: [2, 10], peak: [2, 3] },
  { name: "Chakki Atta 10kg", category: "Grocery", prices: [["2025-12-01", 1550], ["2026-04-01", 1620]], quantity: [3, 12] },
  { name: "Sugar 1kg", category: "Grocery", prices: [["2025-12-01", 165], ["2026-08-01", 158]], quantity: [10, 50], peak: [2, 3] },
  { name: "Red Lentils 1kg", category: "Grocery", prices: [["2025-12-01", 380]], quantity: [5, 25] },
  { name: "Cooking Oil 1L", category: "Grocery", prices: [["2025-12-01", 520], ["2026-06-01", 560]], quantity: [6, 36], peak: [2, 3] },
  { name: "Desi Ghee 1kg", category: "Grocery", prices: [["2025-12-01", 2300]], quantity: [1, 6], peak: [3, 6] },
  { name: "Black Tea 950g", category: "Beverages", prices: [["2025-12-01", 1600], ["2026-09-01", 1650]], quantity: [2, 12], peak: [12, 1] },
  { name: "Instant Coffee 100g", category: "Beverages", prices: [["2025-12-01", 1150]], quantity: [1, 6], peak: [12, 1] },
  { name: "Mango Juice 1L", category: "Beverages", prices: [["2025-12-01", 330]], quantity: [6, 24], peak: [5, 6, 7] },
  { name: "Dishwashing Liquid 500ml", category: "Household", prices: [["2025-12-01", 310]], quantity: [6, 24] },
  { name: "Laundry Detergent 1kg", category: "Household", prices: [["2025-12-01", 520]], quantity: [4, 20] },
  { name: "Floor Cleaner 1L", category: "Household", prices: [["2025-12-01", 450]], quantity: [3, 12] },
  { name: "Garbage Bags (30 pack)", category: "Household", prices: [["2025-12-01", 280]], quantity: [5, 20] },
  { name: "Bath Soap 120g", category: "Personal Care", prices: [["2025-12-01", 125]], quantity: [12, 72] },
  { name: "Shampoo 360ml", category: "Personal Care", prices: [["2025-12-01", 780]], quantity: [3, 12] },
  { name: "Toothpaste 150g", category: "Personal Care", prices: [["2025-12-01", 290]], quantity: [6, 36] },
  { name: "A4 Paper Ream", category: "Stationery", prices: [["2025-12-01", 1850]], quantity: [2, 15], peak: [8, 9] },
  { name: "Ballpoint Pens (box of 50)", category: "Stationery", prices: [["2025-12-01", 900]], quantity: [1, 6], peak: [8, 9] },
];

interface Customer {
  name: string;
  email: string;
  city: string;
  /** How often this shop orders, relative to the others. */
  weight: number;
  /** Categories this shop mostly buys. */
  buys: string[];
}

const ALL = ["Grocery", "Beverages", "Household", "Personal Care"];
const CUSTOMERS: Customer[] = [
  { name: "Al-Noor Traders", email: "orders@alnoor-traders.example", city: "Lahore", weight: 3, buys: ALL },
  { name: "Khan General Store", email: "khan.store@mail.example", city: "Peshawar", weight: 3, buys: ALL },
  { name: "Madina Cash & Carry", email: "purchasing@madina-cc.example", city: "Karachi", weight: 4, buys: ALL },
  { name: "City Super Mart", email: "citysupermart@mail.example", city: "Faisalabad", weight: 2, buys: ALL },
  { name: "Bismillah Kiryana", email: "bismillah.kiryana@mail.example", city: "Multan", weight: 2, buys: ["Grocery", "Beverages"] },
  { name: "Green Valley Grocers", email: "accounts@greenvalley.example", city: "Islamabad", weight: 2, buys: ["Grocery", "Beverages", "Household"] },
  { name: "Royal Departmental Store", email: "royal.dept@mail.example", city: "Rawalpindi", weight: 2, buys: ALL },
  { name: "Sea Breeze Mart", email: "seabreeze@mail.example", city: "Karachi", weight: 2, buys: ALL },
  { name: "Chenab Wholesale", email: "chenab.wholesale@mail.example", city: "Sialkot", weight: 2, buys: ["Grocery", "Household"] },
  { name: "Quetta Fresh Store", email: "orders@quettafresh.example", city: "Quetta", weight: 1, buys: ["Grocery", "Beverages"] },
  { name: "Indus Corner Shop", email: "induscorner@mail.example", city: "Hyderabad", weight: 1, buys: ALL },
  { name: "Faisal Stationers", email: "faisal.stationers@mail.example", city: "Lahore", weight: 2, buys: ["Stationery"] },
  { name: "Model Town Pharmacy & Store", email: "mt.store@mail.example", city: "Lahore", weight: 1, buys: ["Personal Care", "Household"] },
  { name: "Gulshan Family Mart", email: "gulshan.mart@mail.example", city: "Karachi", weight: 2, buys: ALL },
  { name: "Margalla Mini Mart", email: "margalla.mart@mail.example", city: "Islamabad", weight: 1, buys: ALL },
  { name: "Shalimar Kiryana", email: "shalimar.kiryana@mail.example", city: "Lahore", weight: 1, buys: ["Grocery"] },
  { name: "Clifton Corner Store", email: "clifton.corner@mail.example", city: "Karachi", weight: 1, buys: ["Beverages", "Personal Care", "Household"] },
];
const SUNRISE: Customer = { name: "Sunrise Mart", email: "Orders@Sunrise-Mart.example", city: "Multan", weight: 0, buys: ["Grocery"] };

/** Orders per month, Dec 2025 to Nov 2026: busier in Ramadan (Feb to Mar 2026) and back-to-school (Aug). */
const MONTHS: Array<[string, number]> = [
  ["2025-12", 16], ["2026-01", 15], ["2026-02", 21], ["2026-03", 22], ["2026-04", 14], ["2026-05", 15],
  ["2026-06", 16], ["2026-07", 15], ["2026-08", 19], ["2026-09", 16], ["2026-10", 15], ["2026-11", 17],
];

const priceOn = (product: Product, date: string) => product.prices.filter(([from]) => from <= date).at(-1)?.[1] ?? 0;
const daysIn = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();

function weightedCustomer(): Customer {
  const total = CUSTOMERS.reduce((sum, c) => sum + c.weight, 0);
  let roll = random() * total;
  for (const customer of CUSTOMERS) {
    roll -= customer.weight;
    if (roll < 0) return customer;
  }
  return CUSTOMERS[0] as Customer;
}

interface Line { product: Product; quantity: number; price: number }
interface Order { date: string; customer: Customer; lines: Line[] }

const orders: Order[] = [];
for (const [month, count] of MONTHS) {
  const monthNumber = Number(month.slice(5, 7));
  for (let i = 0; i < count; i += 1) {
    const date = `${month}-${String(between(1, daysIn(month))).padStart(2, "0")}`;
    const customer = weightedCustomer();
    const shelf = PRODUCTS.filter((p) => customer.buys.includes(p.category));
    const lineCount = Math.min(shelf.length, between(1, 4));
    const chosen = new Set<Product>();
    // Seasonal products are more likely to be picked in their peak months.
    while (chosen.size < lineCount) {
      const product = pick(shelf);
      if (product.peak?.includes(monthNumber) || random() < 0.7) chosen.add(product);
    }
    const lines = [...chosen].map((product) => {
      const [low, high] = product.quantity;
      const boost = product.peak?.includes(monthNumber) ? 1.5 : 1;
      return { product, quantity: Math.max(1, Math.round(between(low, high) * boost)), price: priceOn(product, date) };
    });
    orders.push({ date, customer, lines });
  }
}
// Sunrise Mart's only order, in Ramadan.
orders.push({
  date: "2026-03-07",
  customer: SUNRISE,
  lines: [
    { product: PRODUCTS[0] as Product, quantity: 4, price: priceOn(PRODUCTS[0] as Product, "2026-03-07") },
    { product: PRODUCTS[2] as Product, quantity: 20, price: priceOn(PRODUCTS[2] as Product, "2026-03-07") },
  ],
});
orders.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

// The spreadsheet rows, one per order line, with the planted mistakes.
interface Row {
  orderNo: string;
  date: string;
  customerName: string;
  email: string;
  city: string;
  product: string;
  category: string;
  price: string;
  quantity: string;
}
const rows: Row[] = [];
let multiCells = 0;
let staleCityPlanted = false;
orders.forEach((order, index) => {
  const orderNo = `SO-${1001 + index}`;
  const c = order.customer;
  let name = c.name;
  let email = c.email;
  let city = c.city;
  if (c.name === "Al-Noor Traders" && order.date >= "2026-07-01") city = "Islamabad";
  if (c.name === "Khan General Store" && random() < 0.35) name = "Khan Gen. Store";
  if (c.name === "Madina Cash & Carry" && random() < 0.3) email = "Purchasing@Madina-CC.example";

  const lines = order.lines.map((line) => {
    let category = line.product.category;
    if (line.product.name === "Dishwashing Liquid 500ml" && random() < 0.35) category = "Cleaning";
    if (category === "Personal Care" && random() < 0.3) category = "Personal care";
    return { ...line, category };
  });

  // Some orders with two lines were typed into one row: several products in one cell.
  if (lines.length === 2 && multiCells < 6 && random() < 0.25) {
    multiCells += 1;
    const [a, b] = lines as [typeof lines[number], typeof lines[number]];
    rows.push({
      orderNo, date: order.date, customerName: name, email, city,
      product: `${a.product.name}; ${b.product.name}`,
      category: `${a.category}; ${b.category}`,
      price: `${a.price}; ${b.price}`,
      quantity: `${a.quantity}; ${b.quantity}`,
    });
    return;
  }
  lines.forEach((line, lineIndex) => {
    // After the move, one Al-Noor order still says Lahore on its second line.
    let rowCity = city;
    if (c.name === "Al-Noor Traders" && order.date >= "2026-08-01" && lineIndex === 1 && !staleCityPlanted) {
      rowCity = "Lahore";
      staleCityPlanted = true;
    }
    rows.push({
      orderNo, date: order.date, customerName: name, email, city: rowCity,
      product: line.product.name, category: line.category, price: String(line.price), quantity: String(line.quantity),
    });
  });
});
if (!staleCityPlanted) throw new Error("No Al-Noor order after August with two lines; change the seed.");
if (multiCells === 0) throw new Error("No multi-product cells were planted; change the seed.");

const sqlText = (value: string) => `'${value.replaceAll("'", "''")}'`;
const values = rows.map((row, index) =>
  `  (${sqlText(DEMO_ORG)}, ${index + 2}, ${sqlText(row.orderNo)}, ${sqlText(row.date)}, ${sqlText(row.customerName)}, ` +
  `${sqlText(row.email)}, ${sqlText(row.city)}, ${sqlText(row.product)}, ${sqlText(row.category)}, ${sqlText(row.price)}, ${sqlText(row.quantity)})`,
);

const sql = `-- 0001: the flat spreadsheet, loaded as it arrived.
--
-- One row per order line, the way the demo company kept its sales in a
-- spreadsheet: the customer's name, email and city and the product's name,
-- category and price are repeated on every row. A few rows hold two products
-- in one cell ("A; B"), so their price and quantity cells hold two values too,
-- which is why price and quantity are text here. Nothing is cleaned yet:
-- migrations 0002 to 0004 normalize it one form at a time.
--
-- Generated by db/tools/generate-flat-sales.ts (seeded, so it is reproducible).
-- ${rows.length} rows, ${orders.length} orders, Dec 1, 2025 to Nov 30, 2026, prices in rupees (PKR).

CREATE SCHEMA staging;
COMMENT ON SCHEMA staging IS 'Imported spreadsheets and the steps that normalize them. Only compare_designs reads them.';

CREATE TABLE staging.flat_sales (
  org_id         text    NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  row_no         integer NOT NULL CHECK (row_no > 1),
  order_no       text    NOT NULL,
  order_date     date    NOT NULL,
  customer_name  text    NOT NULL,
  customer_email text    NOT NULL,
  customer_city  text    NOT NULL,
  product_name   text    NOT NULL,
  category       text    NOT NULL,
  unit_price     text    NOT NULL,
  quantity       text    NOT NULL,
  PRIMARY KEY (org_id, row_no)
);
COMMENT ON TABLE staging.flat_sales IS 'The sales spreadsheet as imported: one row per order line, customer and product details repeated on every row (not normalized).';
COMMENT ON COLUMN staging.flat_sales.org_id IS 'The company that imported the spreadsheet.';
COMMENT ON COLUMN staging.flat_sales.row_no IS 'The spreadsheet row number (row 1 was the header).';

INSERT INTO staging.flat_sales
  (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
VALUES
${values.join(",\n")};
`;

writeFileSync(OUTPUT, sql);
console.log(`Wrote ${path.relative(process.cwd(), OUTPUT)}: ${rows.length} rows, ${orders.length} orders, ${multiCells} multi-product cells.`);
