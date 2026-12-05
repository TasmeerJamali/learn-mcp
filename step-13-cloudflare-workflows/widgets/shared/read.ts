/**
 * Reading a tool result's structuredContent. It comes from our own server, but
 * through the host, so a widget checks its shape instead of trusting it: a
 * value of the wrong type becomes a safe default, never a crash. Text is only
 * ever shown as text (React's normal rendering), never as HTML.
 */
export type Data = Record<string, unknown>;

export const isRecord = (value: unknown): value is Data => typeof value === "object" && value !== null && !Array.isArray(value);
export const text = (value: unknown): string => (typeof value === "string" ? value : value === null || value === undefined ? "" : String(value));
export const maybeText = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
export const number = (value: unknown): number => {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : 0;
};
export const records = (value: unknown): Data[] => (Array.isArray(value) ? value.filter(isRecord) : []);

/** How the company shows money: its currency and the order total that counts as a big sale (0 = none). */
export interface Display {
  currency: string;
  big_sale: number;
}
export const readDisplay = (value: unknown): Display => {
  const d = isRecord(value) ? value : {};
  return { currency: /^[A-Z]{3}$/.test(text(d.currency)) ? text(d.currency) : "PKR", big_sale: number(d.big_sale) };
};

/** The text blocks of a tool result, joined: what the model reads, and what a widget shows when a call fails. */
export function textOf(content: unknown): string {
  return records(content)
    .filter((block) => block.type === "text")
    .map((block) => text(block.text))
    .join("\n")
    .trim();
}
