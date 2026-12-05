/**
 * The widgets in a test host (book lesson 20 field guide F1: test a page on
 * its own with sample results, state by state, before trying it in Claude and
 * ChatGPT). Each test loads a built page (dist/widgets/<name>.html) into a
 * sandboxed frame in Chromium, connects it with the standard MCP Apps
 * AppBridge (host-page.ts), sends it a tool result, and checks what a person
 * would see and what the page sends back to the host.
 *
 * Run with `npm run test:widgets` (it builds the widgets first). It needs
 * Playwright's Chromium once: `npx playwright-core install chromium`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { chromium, type Browser, type FrameLocator, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as fx from "./fixtures";

const root = path.join(import.meta.dirname, "..", "..");
const pageOf = (name: string) => readFileSync(path.join(root, "dist", "widgets", `${name}.html`), "utf8");

type Answer = (name: string, args: Record<string, unknown>) => unknown;
interface Opened {
  page: Page;
  widget: FrameLocator;
  errors: string[];
  /** Runs a TestHost method in the host page, like `toolResult(...)`. */
  host: (method: string, ...args: unknown[]) => Promise<unknown>;
  calls: () => Promise<Array<{ name: string; arguments: Record<string, unknown> }>>;
  sent: () => Promise<Array<{ kind: string; params: unknown }>>;
}

let browser: Browser;
let hostScript: string;
const opened: Page[] = [];

beforeAll(async () => {
  const built = await build({
    entryPoints: [path.join(import.meta.dirname, "host-page.ts")],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
    logLevel: "silent",
  });
  hostScript = built.outputFiles[0]!.text;
  try {
    browser = await chromium.launch({ channel: "chromium" });
  } catch (error) {
    throw new Error(`Playwright's Chromium isn't installed: run "npx playwright-core install chromium" once. (${String(error).split("\n")[0]})`);
  }
}, 60_000);

afterEach(async () => {
  await Promise.all(opened.splice(0).map((page) => page.close()));
});

afterAll(async () => {
  await browser?.close();
});

async function open(name: string, options: Record<string, unknown> = {}, answer?: Answer): Promise<Opened> {
  const page = await browser.newPage({ viewport: { width: 800, height: 720 } });
  opened.push(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.exposeFunction("hostCallTool", async (tool: string, args: Record<string, unknown>) =>
    answer ? await answer(tool, args) : fx.toolError(`The test has no answer for ${tool}.`),
  );
  await page.setContent("<!doctype html><html><head><meta charset='utf-8'></head><body></body></html>");
  await page.addScriptTag({ content: hostScript });
  const host = (method: string, ...args: unknown[]) =>
    page.evaluate(([m, a]) => (globalThis as unknown as Record<string, Record<string, (...x: unknown[]) => unknown>>).testHost![m as string]!(...(a as unknown[])), [method, args] as const);
  await host("mount", pageOf(name), options);
  return {
    page,
    widget: page.frameLocator("iframe"),
    errors,
    host,
    calls: () => page.evaluate(() => (globalThis as unknown as { testHost: { calls: Array<{ name: string; arguments: Record<string, unknown> }> } }).testHost.calls),
    sent: () => page.evaluate(() => (globalThis as unknown as { testHost: { sent: Array<{ kind: string; params: unknown }> } }).testHost.sent),
  };
}

/** What a person reads in the element (the narrow no-break spaces Intl puts in amounts read as spaces). */
const textIn = async (widget: FrameLocator, selector = "body") => (await widget.locator(selector).first().innerText()).replace(/[\u00a0\u202f]/g, " ");

describe("OrdersTable", () => {
  it("shows a loading state until the result arrives, then one row per order with the company's money", async () => {
    const { widget, host, errors } = await open("orders-table");
    await expect.poll(() => widget.getByRole("status").count()).toBeGreaterThan(0);
    await host("toolInput", { from: "2026-11-01", to: "2026-11-30", page_size: 3 });
    await host("toolResult", fx.result(fx.ordersPage));
    await expect.poll(() => widget.locator("tbody > tr").count()).toBe(3);
    const table = await textIn(widget, "table");
    expect(table).toContain("SO-1200");
    expect(table).toContain("Rs 64,500");
    expect(await textIn(widget, ".head")).toContain("Nov 1, 2026 to Nov 30, 2026");
    expect(errors).toEqual([]);
  });

  it("shows a customer's name that is page code as text, and never runs it", async () => {
    const { widget, host, page } = await open("orders-table");
    await host("toolResult", fx.result(fx.ordersPage));
    await expect.poll(() => textIn(widget, "table")).toContain(fx.HOSTILE_NAME);
    expect(await widget.locator("img").count()).toBe(0);
    expect(await widget.locator("title").innerText()).toBe("Orders");
    expect(await page.title()).not.toBe("hacked");
  });

  it("marks the orders at or above the company's big-sale threshold", async () => {
    const { widget, host } = await open("orders-table");
    await host("toolResult", fx.result(fx.ordersPage));
    await expect.poll(() => widget.locator(".badge").count()).toBe(1);
    expect(await widget.locator("tbody > tr", { has: widget.locator(".badge") }).innerText()).toContain("Khan General Store");
  });

  it("loads the next page through the host with the same filters and the cursor, and adds it below", async () => {
    const { widget, host, calls } = await open("orders-table", {}, (name) => (name === "list_orders" ? fx.result(fx.nextOrdersPage) : fx.toolError("unexpected")));
    await host("toolResult", fx.result(fx.ordersPage));
    await widget.getByRole("button", { name: "Load 3 more" }).click();
    await expect.poll(() => widget.locator("tbody > tr").count()).toBe(4);
    expect(await calls()).toEqual([
      { name: "list_orders", arguments: { from: "2026-11-01", to: "2026-11-30", page_size: 3, cursor: fx.ordersPage.next_cursor } },
    ]);
    expect(await widget.getByRole("button", { name: /more/ }).count()).toBe(0);
  });

  it("opens an order's lines on request with get_order, once", async () => {
    const { widget, host, calls } = await open("orders-table", {}, (name, args) =>
      name === "get_order" && args.order_no === "SO-1200" ? fx.result(fx.orderDetail) : fx.toolError("unexpected"),
    );
    await host("toolResult", fx.result(fx.ordersPage));
    const button = widget.getByRole("button", { name: "SO-1200" });
    await button.click();
    await expect.poll(() => textIn(widget, "#lines-SO-1200")).toContain("Basmati Rice 5kg");
    expect(await button.getAttribute("aria-expanded")).toBe("true");
    await button.click();
    await button.click();
    expect((await calls()).filter((c) => c.name === "get_order")).toHaveLength(1);
  });

  it("says what went wrong when a call back fails, and keeps the table", async () => {
    const { widget, host } = await open("orders-table", {}, () => fx.toolError("Stockroom's database didn't answer in time. Try again in a moment."));
    await host("toolResult", fx.result(fx.ordersPage));
    await widget.getByRole("button", { name: "Load 3 more" }).click();
    await expect.poll(() => textIn(widget, "[role=alert]")).toContain("didn't answer in time");
    expect(await widget.locator("tbody > tr").count()).toBe(3);
  });

  it("shows the tool's own error, an empty result, and a stopped call, each in words", async () => {
    const failed = await open("orders-table");
    await failed.host("toolResult", fx.toolError("The period starts (2026-12-01) after it ends (2026-11-01). Swap them, or check the dates."));
    await expect.poll(() => textIn(failed.widget, "[role=alert]")).toContain("Swap them");

    const empty = await open("orders-table");
    await empty.host("toolResult", fx.result({ ...fx.ordersPage, orders: [], next_cursor: null }));
    await expect.poll(() => textIn(empty.widget)).toContain("No orders match these filters.");

    const stopped = await open("orders-table");
    await stopped.host("cancelled");
    await expect.poll(() => textIn(stopped.widget)).toContain("stopped before it finished");
  });

  it("without the host's server-tools capability, offers no buttons that would need it", async () => {
    const { widget, host } = await open("orders-table", { serverTools: false });
    await host("toolResult", fx.result(fx.ordersPage));
    await expect.poll(() => widget.locator("tbody > tr").count()).toBe(3);
    expect(await widget.getByRole("button").count()).toBe(0);
    expect(await textIn(widget, ".footer")).toContain("Ask in the chat");
  });

  it("follows the host's theme, and its switch from dark to light", async () => {
    const { widget, host, page } = await open("orders-table", { theme: "dark" });
    await host("toolResult", fx.result(fx.ordersPage));
    const html = widget.locator("html");
    await expect.poll(() => html.getAttribute("data-theme")).toBe("dark");
    const frame = page.frames()[1]!;
    // A string, run in the widget's frame: this file is checked without the DOM types.
    const background = () => frame.evaluate<string>("getComputedStyle(document.body).backgroundColor");
    expect(await background()).toBe("rgb(26, 26, 25)");
    await host("theme", "light");
    await expect.poll(() => html.getAttribute("data-theme")).toBe("light");
    expect(await background()).toBe("rgb(255, 255, 255)");
  });
});

describe("SalesChart", () => {
  it("shows the totals and a column per month, with a month that had no sales drawn as zero", async () => {
    const { widget, host, errors } = await open("sales-chart");
    await host("toolResult", fx.result(fx.monthSummary));
    await expect.poll(() => widget.locator(".tile").count()).toBe(3);
    expect(await textIn(widget, ".tiles")).toContain("Rs 2.7M");
    // June to November is six months; August had no sales, so it has a place on the axis but no column.
    expect(await widget.locator("rect.hit").count()).toBe(6);
    expect(await widget.locator("path.bar").count()).toBe(5);
    expect(errors).toEqual([]);
  });

  it("has every value in the table view, the empty month included", async () => {
    const { widget, host } = await open("sales-chart");
    await host("toolResult", fx.result(fx.monthSummary));
    await widget.getByRole("button", { name: "Show table" }).click();
    const rows = widget.locator("tbody > tr");
    await expect.poll(() => rows.count()).toBe(6);
    expect(await rows.nth(2).innerText()).toMatch(/August 2026\s+0\s+Rs\s?0/);
  });

  it("reads each month out on keyboard focus with the arrow keys", async () => {
    const { widget, host } = await open("sales-chart");
    await host("toolResult", fx.result(fx.monthSummary));
    const chart = widget.locator("svg[role=img]");
    await chart.focus();
    await chart.press("End");
    await expect.poll(() => textIn(widget, "[aria-live=polite]")).toContain("November 2026: revenue Rs 730,000, 11 orders.");
    await chart.press("ArrowLeft");
    await expect.poll(() => textIn(widget, "[aria-live=polite]")).toContain("October 2026");
  });

  it("switches to ranked products by calling get_sales_summary through the host, and tells the model", async () => {
    const { widget, host, calls, sent } = await open("sales-chart", {}, (name) => (name === "get_sales_summary" ? fx.result(fx.productSummary) : fx.toolError("unexpected")));
    await host("toolResult", fx.result(fx.monthSummary));
    await widget.getByRole("button", { name: "By product" }).click();
    await expect.poll(() => widget.locator("ol.ranked > li").count()).toBe(3);
    expect(await calls()).toEqual([{ name: "get_sales_summary", arguments: { group_by: "product", limit: 10 } }]);
    expect(await textIn(widget, "ol.ranked")).toContain("Rs 1,004,500");
    expect(await widget.getByRole("button", { name: "By product" }).getAttribute("aria-pressed")).toBe("true");
    const context = (await sent()).filter((s) => s.kind === "context");
    expect(JSON.stringify(context)).toContain("switched to sales by product");
  });
});

describe("OrderForm", () => {
  it("fills in what the model passed, and flags the product it couldn't find", async () => {
    const { widget, host, errors } = await open("order-form");
    await host("toolResult", fx.result(fx.formData));
    await expect.poll(() => widget.getByLabel("Customer", { exact: true }).inputValue()).toBe("khan.store@mail.example");
    expect(await widget.getByLabel("Product, line 1").inputValue()).toBe("Sugar 1kg");
    expect(await widget.getByLabel("Quantity, line 1").inputValue()).toBe("40");
    expect(await widget.getByLabel("Date").inputValue()).toBe("2026-12-01");
    expect(await textIn(widget, ".notice.warning")).toContain("“Suger 2kg”");
    expect(await textIn(widget, ".footer")).toContain("Rs 12,400");
    expect(errors).toEqual([]);
  });

  it("won't send an order with a missing product, and says which field to fix", async () => {
    const { widget, host, calls, page } = await open("order-form", {}, () => fx.result(fx.recordedOrder));
    await host("toolResult", fx.result(fx.formData));
    await widget.getByRole("button", { name: "Add a line" }).click();
    await widget.getByRole("button", { name: "Record order" }).click();
    await expect.poll(() => textIn(widget, "[role=alert]")).toContain("Fix the highlighted field");
    expect(await widget.getByLabel("Product, line 2").getAttribute("aria-invalid")).toBe("true");
    // The user is taken to the field to fix (read in the widget's frame, as a string: this file has no DOM types).
    const focused = () => page.frames()[1]!.evaluate<string | null>("document.activeElement && document.activeElement.getAttribute('aria-label')");
    await expect.poll(focused).toBe("Product, line 2");
    expect(await calls()).toEqual([]);
  });

  it("can't put the same product on two lines", async () => {
    const { widget, host } = await open("order-form");
    await host("toolResult", fx.result(fx.formData));
    await widget.getByRole("button", { name: "Add a line" }).click();
    const sugar = widget.getByLabel("Product, line 2").locator("option", { hasText: "Sugar 1kg" });
    expect(await sugar.isDisabled()).toBe(true);
  });

  it("records the order with create_order through the host, once, then locks and tells the model", async () => {
    const { widget, host, calls, sent } = await open("order-form", {}, async (name) => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return name === "create_order" ? fx.result(fx.recordedOrder) : fx.toolError("unexpected");
    });
    await host("toolResult", fx.result(fx.formData));
    await widget.getByRole("button", { name: "Add a line" }).click();
    await widget.getByLabel("Product, line 2").selectOption("Basmati Rice 5kg");
    await widget.getByLabel("Quantity, line 2").fill("2");
    // Two quick clicks on the submit button (its label changes to "Recording…" after the first).
    await widget.locator("button[type=submit]").dblclick();
    await expect.poll(() => textIn(widget, "h1")).toBe("Recorded SO-1501");
    expect(await calls()).toEqual([
      {
        name: "create_order",
        arguments: {
          customer_email: "khan.store@mail.example",
          order_date: "2026-12-01",
          items: [
            { product: "Sugar 1kg", quantity: 40 },
            { product: "Basmati Rice 5kg", quantity: 2 },
          ],
        },
      },
    ]);
    expect(await widget.getByRole("button", { name: "Record order" }).count()).toBe(0);
    const context = JSON.stringify((await sent()).filter((s) => s.kind === "context"));
    expect(context).toContain("SO-1501");
    expect(context).toContain("don't record it again");
  });

  it("shows the server's refusal and keeps the form to fix it", async () => {
    const { widget, host } = await open("order-form", {}, () => fx.toolError(`Your company has no product named "Sugar 1kg". Use the exact product name.`));
    await host("toolResult", fx.result(fx.formData));
    await widget.getByRole("button", { name: "Record order" }).click();
    await expect.poll(() => textIn(widget, "[role=alert]")).toContain("no product named");
    expect(await widget.getByRole("button", { name: "Record order" }).isEnabled()).toBe(true);
  });

  it("in a host that can't call tools, says so and can't submit", async () => {
    const { widget, host } = await open("order-form", { serverTools: false });
    await host("toolResult", fx.result(fx.formData));
    await expect.poll(() => textIn(widget, ".notice.info")).toContain("can't record an order from a form");
    expect(await widget.getByRole("button", { name: "Record order" }).isDisabled()).toBe(true);
  });

  it("shows a customer's name that is page code as text in the list", async () => {
    const { widget, host } = await open("order-form");
    await host("toolResult", fx.result(fx.formData));
    const option = widget.getByLabel("Customer", { exact: true }).locator("option", { hasText: "Evil Mart" });
    expect(await option.innerText()).toContain("<img src=x");
    expect(await widget.locator("img").count()).toBe(0);
  });
});
