/** SalesChart's data: get_sales_summary's structuredContent, checked, and the chart's arithmetic. No DOM here: the tests use it too. */
import { isRecord, maybeText, number, readDisplay, records, text, type Display } from "../shared/read.ts";

export const GROUPS = ["month", "product", "customer"] as const;
export type Group = (typeof GROUPS)[number];

export interface Bar {
  /** The month (YYYY-MM), product or customer. */
  key: string;
  /** Category for a product, city for a customer. */
  detail: string | null;
  revenue: number;
  /** Orders (month, customer) or units (product). */
  count: number;
}

export interface Summary {
  group_by: Group;
  period: { from: string | null; to: string | null };
  totals: { orders: number; units: number; revenue: number };
  bars: Bar[];
  limit: number;
  display: Display;
}

export function readSummary(value: unknown): Summary | null {
  if (!isRecord(value) || !Array.isArray(value.rows)) return null;
  const group = GROUPS.find((g) => g === value.group_by);
  if (!group) return null;
  const period = isRecord(value.period) ? value.period : {};
  const totals = isRecord(value.totals) ? value.totals : {};
  const bars = records(value.rows).map((row) => ({
    key: text(row[group]),
    detail: group === "product" ? maybeText(row.category) : group === "customer" ? maybeText(row.city) : null,
    revenue: number(row.revenue),
    count: group === "product" ? number(row.units) : number(row.orders),
  }));
  return {
    group_by: group,
    period: { from: maybeText(period.from), to: maybeText(period.to) },
    totals: { orders: number(totals.orders), units: number(totals.units), revenue: number(totals.revenue) },
    bars,
    limit: number(value.limit) || 10,
    display: readDisplay(value.display),
  };
}

/** Every month from the first to the last (or across the asked-for period), with no sales as zero. At most ten years. */
export function fillMonths(bars: Bar[], period: Summary["period"]): Bar[] {
  const byMonth = new Map(bars.map((b) => [b.key, b]));
  const months = [...byMonth.keys()].filter((k) => /^\d{4}-\d{2}$/.test(k)).sort();
  const first = period.from?.slice(0, 7) ?? months[0];
  const last = period.to?.slice(0, 7) ?? months[months.length - 1];
  if (!first || !last || first > last) return bars;
  const filled: Bar[] = [];
  let [year, month] = first.split("-").map(Number) as [number, number];
  for (let i = 0; i < 120; i += 1) {
    const key = `${year}-${String(month).padStart(2, "0")}`;
    filled.push(byMonth.get(key) ?? { key, detail: null, revenue: 0, count: 0 });
    if (key >= last) break;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return filled;
}

/** Round axis steps (1, 2 or 5 times a power of ten) giving about four gridlines. */
export function ticksFor(max: number): number[] {
  if (max <= 0) return [0];
  const rough = max / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= rough) ?? 10 * power;
  const ticks: number[] = [];
  for (let t = 0; t <= max + step * 0.0001; t += step) ticks.push(t);
  if (ticks[ticks.length - 1]! < max) ticks.push(ticks[ticks.length - 1]! + step);
  return ticks;
}
