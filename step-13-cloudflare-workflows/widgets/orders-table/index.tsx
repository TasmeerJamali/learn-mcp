/**
 * OrdersTable: list_orders' result as a table. The page of orders comes with
 * the tool's result; the next page and an order's lines are fetched from
 * inside the table (list_orders with the cursor, get_order), through the host,
 * only when the user asks for them, so the result itself stays small.
 */
import "../shared/styles.css";
import { Fragment, useCallback, useState } from "react";
import { useFullscreen, useStockroom } from "../shared/app";
import { formats, type Formats } from "../shared/format";
import { mount, NotReady, Problem } from "../shared/ui";
import { readLines, readOrders, type Detail, type Filters } from "./data.ts";

/** The filters as list_orders takes them, for the next page: the same filters, plus the cursor. */
const argumentsFor = (filters: Filters, cursor: string): Record<string, unknown> => ({
  ...(filters.from ? { from: filters.from } : {}),
  ...(filters.to ? { to: filters.to } : {}),
  ...(filters.customer ? { customer: filters.customer } : {}),
  ...(filters.product ? { product: filters.product } : {}),
  page_size: filters.page_size,
  cursor,
});

function describe(filters: Filters, f: Formats): string {
  const parts: string[] = [];
  if (filters.from && filters.to) parts.push(`${f.day(filters.from)} to ${f.day(filters.to)}`);
  else if (filters.from) parts.push(`from ${f.day(filters.from)}`);
  else if (filters.to) parts.push(`up to ${f.day(filters.to)}`);
  if (filters.customer) parts.push(`customer “${filters.customer}”`);
  if (filters.product) parts.push(`with “${filters.product}”`);
  return parts.length ? parts.join(" · ") : "All orders";
}

function OrdersTable() {
  const { app, phase, setData, host, canCallTools, callTool } = useStockroom("orders-table", readOrders);
  const screen = useFullscreen(app, host);
  const [more, setMore] = useState<{ loading: boolean; error: string | null }>({ loading: false, error: null });
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [details, setDetails] = useState<Record<string, Detail>>({});

  const data = phase.kind === "ready" ? phase.data : null;

  const loadMore = useCallback(async () => {
    if (!data?.next_cursor) return;
    setMore({ loading: true, error: null });
    const result = await callTool("list_orders", argumentsFor(data.filters, data.next_cursor));
    const page = result.ok ? readOrders(result.data) : null;
    if (!page) {
      setMore({ loading: false, error: result.ok ? "The next page couldn't be read." : result.message });
      return;
    }
    setData({ ...data, orders: [...data.orders, ...page.orders], next_cursor: page.next_cursor });
    setMore({ loading: false, error: null });
  }, [data, callTool, setData]);

  const toggle = useCallback(
    async (orderNo: string) => {
      const opening = !open[orderNo];
      setOpen((now) => ({ ...now, [orderNo]: opening }));
      const known = details[orderNo];
      if (!opening || known?.state === "ready" || known?.state === "loading") return;
      setDetails((now) => ({ ...now, [orderNo]: { state: "loading" } }));
      const result = await callTool("get_order", { order_no: orderNo });
      const lines = result.ok ? readLines(result.data) : null;
      setDetails((now) => ({
        ...now,
        [orderNo]: lines ? { state: "ready", lines } : { state: "error", message: result.ok ? "The order's lines couldn't be read." : result.message },
      }));
    },
    [open, details, callTool],
  );

  if (!data) return <NotReady phase={phase as Exclude<typeof phase, { kind: "ready" }>} noun="orders" />;

  const f = formats(host?.locale, data.display.currency);
  const count = data.orders.length;
  const big = (total: number) => data.display.big_sale > 0 && total >= data.display.big_sale;

  return (
    <main aria-labelledby="title">
      <div className="head">
        <div>
          <h1 id="title">Orders</h1>
          <p>
            {describe(data.filters, f)} · newest first · {f.count(count)} {count === 1 ? "order" : "orders"} shown
            {data.next_cursor ? ", more match" : ""}
          </p>
        </div>
        {screen.available && (
          <div className="head-actions">
            <button type="button" className="button" onClick={screen.toggle}>
              {screen.fullscreen ? "Exit full screen" : "Full screen"}
            </button>
          </div>
        )}
      </div>

      {count === 0 ? (
        <div className="empty">No orders match these filters.</div>
      ) : (
        <div className="table-wrap">
          <table>
            <caption className="visually-hidden">Your company's orders, newest first</caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col" className="num">Lines</th>
                <th scope="col" className="num">Units</th>
                <th scope="col" className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {data.orders.map((order) => {
                const expanded = Boolean(open[order.order_no]);
                const detail = details[order.order_no];
                const panel = `lines-${order.order_no}`;
                return (
                  <Fragment key={order.order_no}>
                    <tr>
                      <th scope="row">
                        {canCallTools ? (
                          <button
                            type="button"
                            className="button link"
                            aria-expanded={expanded}
                            aria-controls={panel}
                            title={expanded ? "Hide this order's lines" : "Show this order's lines"}
                            onClick={() => void toggle(order.order_no)}
                          >
                            {order.order_no}
                          </button>
                        ) : (
                          order.order_no
                        )}
                      </th>
                      <td>{f.day(order.order_date)}</td>
                      <td>
                        {order.customer}
                        <span className="sub">{order.city}</span>
                      </td>
                      <td className="num">{f.count(order.lines)}</td>
                      <td className="num">{f.count(order.units)}</td>
                      <td className="num">
                        {f.money(order.total)}
                        {big(order.total) && (
                          <>
                            {" "}
                            <span className="badge">Big sale</span>
                          </>
                        )}
                      </td>
                    </tr>
                    {expanded && (
                      <tr id={panel}>
                        <td colSpan={6}>
                          <OrderLines detail={detail} f={f} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {more.error && <Problem title="Couldn't load more.">{more.error}</Problem>}
      <div className="footer">
        <span>
          {canCallTools
            ? "Select an order number to see its lines."
            : "Ask in the chat to see an order's lines or the next page."}
        </span>
        {data.next_cursor && canCallTools && (
          <button type="button" className="button" disabled={more.loading} onClick={() => void loadMore()}>
            {more.loading ? "Loading…" : `Load ${f.count(data.filters.page_size)} more`}
          </button>
        )}
      </div>
    </main>
  );
}

function OrderLines({ detail, f }: { detail: Detail | undefined; f: Formats }) {
  if (!detail || detail.state === "loading") {
    return (
      <div role="status" className="sub">
        Loading the order's lines…
      </div>
    );
  }
  if (detail.state === "error") return <Problem title="Couldn't load the lines.">{detail.message}</Problem>;
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">Product</th>
          <th scope="col" className="num">Quantity</th>
          <th scope="col" className="num">Unit price</th>
          <th scope="col" className="num">Amount</th>
        </tr>
      </thead>
      <tbody>
        {detail.lines.map((line) => (
          <tr key={line.line_no}>
            <td>{line.product}</td>
            <td className="num">{f.count(line.quantity)}</td>
            <td className="num">{f.money(line.unit_price)}</td>
            <td className="num">{f.money(line.amount)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

mount(<OrdersTable />);
