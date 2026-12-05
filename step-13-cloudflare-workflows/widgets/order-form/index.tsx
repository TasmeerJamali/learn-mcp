/**
 * OrderForm: open_order_form's result (the company's customers and products,
 * and whatever the model filled in) as a form. Nothing is saved until the user
 * presses "Record order": then the form calls create_order through the host
 * (app.callServerTool), the same tool the model uses, so the server checks
 * the caller's company, the customer, the products and the prices exactly as
 * it does for the model. The server sets every price; the total here is an
 * estimate from the list prices. After an order is saved the form locks, so a
 * second click can't record it twice, and the model is told what was recorded.
 */
import "../shared/styles.css";
import "./form.css";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { useStockroom } from "../shared/app";
import { formats, today, type Formats } from "../shared/format";
import { mount, NotReady, Problem } from "../shared/ui";
import { check, hasProblems, MAX_LINES, MAX_QUANTITY, newLine, readForm, readRecorded, type FormData, type Line, type Problems, type Status } from "./data.ts";

function OrderForm() {
  const { phase, host, canCallTools, callTool, tellModel } = useStockroom("order-form", readForm);
  const data = phase.kind === "ready" ? phase.data : null;
  if (!data) return <NotReady phase={phase as Exclude<typeof phase, { kind: "ready" }>} noun="order form" />;
  return <Form data={data} f={formats(host?.locale, data.display.currency)} latest={today(host?.timeZone)} canSave={canCallTools} callTool={callTool} tellModel={tellModel} />;
}

interface FormProps {
  data: FormData;
  f: Formats;
  latest: string;
  canSave: boolean;
  callTool: ReturnType<typeof useStockroom>["callTool"];
  tellModel: (text: string) => Promise<void>;
}

function Form({ data, f, latest, canSave, callTool, tellModel }: FormProps) {
  const known = useMemo(() => new Map(data.products.map((p) => [p.name, p])), [data.products]);
  const [customer, setCustomer] = useState(() => data.customers.find((c) => c.email === data.prefill.customer_email)?.email ?? "");
  const [search, setSearch] = useState("");
  const [date, setDate] = useState(() => data.prefill.order_date ?? latest);
  const [lines, setLines] = useState<Line[]>(() => {
    const prefilled = data.prefill.items.filter((i) => known.has(i.product)).map((i) => newLine(i.product, String(i.quantity)));
    return prefilled.length ? prefilled : [newLine()];
  });
  const [status, setStatus] = useState<Status>({ kind: "editing" });
  const [showProblems, setShowProblems] = useState(false);
  /** Counts refused submits: each one takes the user to the first field to fix, once its mark is drawn. */
  const [refusals, setRefusals] = useState(0);
  const savedHeading = useRef<HTMLHeadingElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const formId = useId();

  const problems = check(customer, date, lines, latest);
  const estimate = lines.reduce((sum, line) => {
    const product = known.get(line.product);
    const quantity = Number(line.quantity);
    return product && Number.isInteger(quantity) && quantity > 0 ? sum + product.list_price * quantity : sum;
  }, 0);
  const shownCustomers = data.customers.filter(
    (c) => c.email === customer || !search.trim() || `${c.name} ${c.email} ${c.city}`.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const categories = [...new Set(data.products.map((p) => p.category))].sort();

  useEffect(() => {
    if (status.kind === "saved") savedHeading.current?.focus();
  }, [status.kind]);
  useEffect(() => {
    if (refusals) formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [refusals]);

  const update = (id: number, change: Partial<Line>) => setLines((now) => now.map((line) => (line.id === id ? { ...line, ...change } : line)));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (status.kind === "saving" || status.kind === "saved") return;
    if (hasProblems(problems)) {
      setShowProblems(true);
      setRefusals((n) => n + 1);
      return;
    }
    setStatus({ kind: "saving" });
    const items = lines.map((line) => ({ product: line.product, quantity: Number(line.quantity) }));
    const result = await callTool("create_order", { customer_email: customer, order_date: date, items });
    const order = result.ok ? readRecorded(result.data) : null;
    if (!order) {
      setStatus({ kind: "refused", message: result.ok ? "The order was sent, but its confirmation couldn't be read. Check list_orders before trying again." : result.message });
      return;
    }
    setStatus({ kind: "saved", order });
    void tellModel(
      `Through the order form, the user recorded order ${order.order_no} for ${order.customer}, dated ${order.order_date}, total ${order.total} ${data.display.currency}: ` +
        order.lines.map((l) => `${l.quantity} x ${l.product}`).join(", ") +
        ". It is saved; don't record it again.",
    );
  }

  function startAnother() {
    setLines([newLine()]);
    setShowProblems(false);
    setStatus({ kind: "editing" });
  }

  if (status.kind === "saved") {
    const order = status.order;
    return (
      <main aria-labelledby="saved-title">
        <div className="notice success" role="status">
          <h1 id="saved-title" ref={savedHeading} tabIndex={-1} className="saved-title">
            Recorded {order.order_no}
          </h1>
          {order.customer}, {f.day(order.order_date)}, total {f.money(order.total)}. The prices are the list prices when it was recorded.
        </div>
        <div className="table-wrap">
          <table>
            <caption className="visually-hidden">The lines of {order.order_no}</caption>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col" className="num">Quantity</th>
                <th scope="col" className="num">Unit price</th>
                <th scope="col" className="num">Amount</th>
              </tr>
            </thead>
            <tbody>
              {order.lines.map((line) => (
                <tr key={line.line_no}>
                  <td>{line.product}</td>
                  <td className="num">{f.count(line.quantity)}</td>
                  <td className="num">{f.money(line.unit_price)}</td>
                  <td className="num">{f.money(line.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="footer">
          <span>Saved. This form is locked now, so the order can't be recorded twice.</span>
          <button type="button" className="button" onClick={startAnother}>
            Record another order
          </button>
        </div>
      </main>
    );
  }

  const shown = showProblems ? problems : { lines: {} as Problems["lines"] };
  const saving = status.kind === "saving";
  const customerError = shown.customer ? `${formId}-customer-error` : undefined;
  const dateError = shown.date ? `${formId}-date-error` : undefined;

  return (
    <main aria-labelledby="title">
      <div className="head">
        <div>
          <h1 id="title">New order</h1>
          <p>Nothing is saved until you press Record order.</p>
        </div>
      </div>

      {!canSave && (
        <div className="notice info">This chat app can't record an order from a form. Tell the assistant the order in the chat instead.</div>
      )}
      {data.unmatched.customer && (
        <div className="notice warning">
          <strong>Check the customer.</strong> No customer matches “{data.unmatched.customer}”: choose one below.
        </div>
      )}
      {data.unmatched.products.length > 0 && (
        <div className="notice warning">
          <strong>Check the products.</strong> Not in your product list: {data.unmatched.products.map((p) => `“${p}”`).join(", ")}. Choose them below.
        </div>
      )}
      {(data.truncated.customers || data.truncated.products) && (
        <div className="notice info">
          The form lists your first {data.truncated.customers ? `${f.count(data.customers.length)} customers` : ""}
          {data.truncated.customers && data.truncated.products ? " and " : ""}
          {data.truncated.products ? `${f.count(data.products.length)} products` : ""}, by name. For anything else, tell the assistant the order in the chat.
        </div>
      )}

      <form id={formId} ref={formRef} noValidate onSubmit={(e) => void submit(e)} aria-busy={saving}>
        <fieldset disabled={saving} className="plain">
          <div className="row">
            <div className="field grow">
              <label htmlFor={`${formId}-search`}>Find a customer</label>
              <input id={`${formId}-search`} type="search" value={search} placeholder="Name, email or city" onChange={(e) => setSearch(e.target.value)} />
            </div>
            <div className="field grow">
              <label htmlFor={`${formId}-customer`}>Customer</label>
              <select
                id={`${formId}-customer`}
                value={customer}
                aria-invalid={Boolean(shown.customer)}
                aria-describedby={customerError}
                onChange={(e) => setCustomer(e.target.value)}
              >
                <option value="">{shownCustomers.length ? "Choose a customer" : "No customer matches"}</option>
                {shownCustomers.map((c) => (
                  <option key={c.email} value={c.email}>
                    {c.name} · {c.city}
                  </option>
                ))}
              </select>
              {shown.customer && (
                <span id={customerError} className="field-error">
                  {shown.customer}
                </span>
              )}
            </div>
            <div className="field">
              <label htmlFor={`${formId}-date`}>Date</label>
              <input
                id={`${formId}-date`}
                type="date"
                value={date}
                max={latest}
                aria-invalid={Boolean(shown.date)}
                aria-describedby={dateError}
                onChange={(e) => setDate(e.target.value)}
              />
              {shown.date && (
                <span id={dateError} className="field-error">
                  {shown.date}
                </span>
              )}
            </div>
          </div>

          <table className="lines">
            <caption className="visually-hidden">The order's lines</caption>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col" className="num">Quantity</th>
                <th scope="col" className="num">Estimate</th>
                <th scope="col">
                  <span className="visually-hidden">Remove</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line, index) => {
                const product = known.get(line.product);
                const quantity = Number(line.quantity);
                const own = shown.lines[line.id] ?? {};
                const productError = own.product ? `${formId}-p${line.id}-error` : undefined;
                const quantityError = own.quantity ? `${formId}-q${line.id}-error` : undefined;
                const usedElsewhere = new Set(lines.filter((l) => l.id !== line.id).map((l) => l.product));
                return (
                  <tr key={line.id}>
                    <td>
                      <select
                        aria-label={`Product, line ${index + 1}`}
                        value={line.product}
                        aria-invalid={Boolean(own.product)}
                        aria-describedby={productError}
                        onChange={(e) => update(line.id, { product: e.target.value })}
                      >
                        <option value="">Choose a product</option>
                        {categories.map((category) => (
                          <optgroup key={category} label={category}>
                            {data.products
                              .filter((p) => p.category === category)
                              .map((p) => (
                                <option key={p.name} value={p.name} disabled={usedElsewhere.has(p.name)}>
                                  {p.name} · {f.money(p.list_price)}
                                </option>
                              ))}
                          </optgroup>
                        ))}
                      </select>
                      {own.product && (
                        <span id={productError} className="field-error">
                          {own.product}
                        </span>
                      )}
                    </td>
                    <td className="num">
                      <input
                        className="quantity"
                        aria-label={`Quantity, line ${index + 1}`}
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={MAX_QUANTITY}
                        step={1}
                        value={line.quantity}
                        aria-invalid={Boolean(own.quantity)}
                        aria-describedby={quantityError}
                        onChange={(e) => update(line.id, { quantity: e.target.value })}
                      />
                      {own.quantity && (
                        <span id={quantityError} className="field-error">
                          {own.quantity}
                        </span>
                      )}
                    </td>
                    <td className="num">{product && Number.isInteger(quantity) && quantity > 0 ? f.money(product.list_price * quantity) : "–"}</td>
                    <td className="num">
                      <button
                        type="button"
                        className="button link"
                        aria-label={`Remove line ${index + 1}`}
                        disabled={lines.length === 1}
                        onClick={() => setLines((now) => now.filter((l) => l.id !== line.id))}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <button type="button" className="button" disabled={lines.length >= MAX_LINES} onClick={() => setLines((now) => [...now, newLine()])}>
            Add a line
          </button>
          {lines.length >= MAX_LINES && <span className="sub">An order has at most {MAX_LINES} lines.</span>}
        </fieldset>

        {status.kind === "refused" && <Problem title="Not recorded.">{status.message}</Problem>}
        {showProblems && hasProblems(problems) && (
          <div className="notice error" role="alert">
            <strong>Not recorded yet.</strong> Fix the highlighted {Object.keys(problems.lines).length + (problems.customer ? 1 : 0) + (problems.date ? 1 : 0) === 1 ? "field" : "fields"}.
          </div>
        )}

        <div className="footer">
          <span>
            Estimated total <strong className="estimate">{f.money(estimate)}</strong>
            {data.display.big_sale > 0 && estimate >= data.display.big_sale && (
              <>
                {" "}
                <span className="badge">Big sale</span>
              </>
            )}
            <span className="sub">From today's list prices; Stockroom sets each price when the order is recorded.</span>
          </span>
          <button type="submit" className="button primary" disabled={!canSave || saving}>
            {saving ? "Recording…" : "Record order"}
          </button>
        </div>
      </form>
      <div className="visually-hidden" aria-live="polite">
        {saving ? "Recording the order…" : ""}
      </div>
    </main>
  );
}

mount(<OrderForm />);
