/**
 * SalesChart: get_sales_summary's result as three stat tiles and a chart.
 * By month it is a column chart over time (months without sales drawn as zero,
 * so the time axis doesn't lie); by product or customer it is ranked bars with
 * the value at each bar's tip. One series, so one color and no legend: the
 * heading says what is plotted. Every value is also in the table view, and the
 * columns show their values on hover and on keyboard focus (arrow keys).
 * Switching the grouping calls get_sales_summary again through the host.
 */
import "../shared/styles.css";
import "./chart.css";
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useFullscreen, useStockroom } from "../shared/app";
import { formats, type Formats } from "../shared/format";
import { mount, NotReady, Problem } from "../shared/ui";
import { fillMonths, GROUPS, readSummary, ticksFor, type Bar, type Group, type Summary } from "./data.ts";

const TITLES: Record<Group, string> = { month: "Revenue by month", product: "Top products by revenue", customer: "Top customers by revenue" };
const COUNT_NAME: Record<Group, string> = { month: "orders", product: "units", customer: "orders" };
const LABELS: Record<Group, string> = { month: "By month", product: "By product", customer: "By customer" };

function periodText(period: Summary["period"], f: Formats): string {
  if (period.from && period.to) return `${f.day(period.from)} to ${f.day(period.to)}`;
  if (period.from) return `From ${f.day(period.from)}`;
  if (period.to) return `Up to ${f.day(period.to)}`;
  return "All of your sales history";
}

/** A stat tile's number: in full below 10,000, short above it (12.9K). */
const tileNumber = (value: number, full: (v: number) => string, short: (v: number) => string) => (Math.abs(value) >= 10_000 ? short(value) : full(value));

function SalesChart() {
  const { app, phase, setData, host, canCallTools, callTool, tellModel } = useStockroom("sales-chart", readSummary);
  const screen = useFullscreen(app, host);
  const [asTable, setAsTable] = useState(false);
  const [switching, setSwitching] = useState<{ to: Group | null; error: string | null }>({ to: null, error: null });

  const data = phase.kind === "ready" ? phase.data : null;

  const regroup = useCallback(
    async (group: Group) => {
      if (!data || group === data.group_by) return;
      setSwitching({ to: group, error: null });
      const result = await callTool("get_sales_summary", {
        group_by: group,
        ...(data.period.from ? { from: data.period.from } : {}),
        ...(data.period.to ? { to: data.period.to } : {}),
        limit: data.limit,
      });
      const next = result.ok ? readSummary(result.data) : null;
      if (!next) {
        setSwitching({ to: null, error: result.ok ? "The new totals couldn't be read." : result.message });
        return;
      }
      setData(next);
      setSwitching({ to: null, error: null });
      void tellModel(`In the sales chart, the user switched to sales ${LABELS[group].toLowerCase()} (${next.bars.length} rows).`);
    },
    [data, callTool, setData, tellModel],
  );

  if (!data) return <NotReady phase={phase as Exclude<typeof phase, { kind: "ready" }>} noun="sales" />;

  const f = formats(host?.locale, data.display.currency);
  const bars = data.group_by === "month" ? fillMonths(data.bars, data.period) : data.bars;

  return (
    <main aria-labelledby="title">
      <div className="head">
        <div>
          <h1 id="title">Sales</h1>
          <p>
            {periodText(data.period, f)} · amounts in {data.display.currency}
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

      <div className="tiles" role="list" aria-label="Totals for the period">
        <div className="tile" role="listitem">
          <span className="tile-label">Revenue</span>
          <span className="tile-value">{tileNumber(data.totals.revenue, f.money, f.moneyShort)}</span>
        </div>
        <div className="tile" role="listitem">
          <span className="tile-label">Orders</span>
          <span className="tile-value">{tileNumber(data.totals.orders, f.count, f.countShort)}</span>
        </div>
        <div className="tile" role="listitem">
          <span className="tile-label">Units sold</span>
          <span className="tile-value">{tileNumber(data.totals.units, f.count, f.countShort)}</span>
        </div>
      </div>

      <div className="controls">
        {canCallTools && (
          <div className="segmented" role="group" aria-label="Group sales">
            {GROUPS.map((group) => (
              <button
                key={group}
                type="button"
                aria-pressed={data.group_by === group}
                disabled={switching.to !== null}
                onClick={() => void regroup(group)}
              >
                {LABELS[group]}
              </button>
            ))}
          </div>
        )}
        <button type="button" className="button" aria-pressed={asTable} onClick={() => setAsTable((v) => !v)}>
          {asTable ? "Show chart" : "Show table"}
        </button>
      </div>
      {switching.error && <Problem title="Couldn't switch.">{switching.error}</Problem>}

      <section className={switching.to ? "chart-area refreshing" : "chart-area"} aria-busy={switching.to !== null} aria-labelledby="chart-title">
        <h2 id="chart-title">{TITLES[data.group_by]}</h2>
        {bars.length === 0 ? (
          <div className="empty">No sales in this period.</div>
        ) : asTable ? (
          <SummaryTable summary={data} bars={bars} f={f} />
        ) : data.group_by === "month" ? (
          <MonthColumns bars={bars} f={f} />
        ) : (
          <RankedBars bars={bars} group={data.group_by} f={f} />
        )}
      </section>
    </main>
  );
}

const HEIGHT = 234;
const MARGIN = { top: 22, right: 8, bottom: 40, left: 44 };

function MonthColumns({ bars, f }: { bars: Bar[]; f: Formats }) {
  const frame = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(560);
  const [active, setActive] = useState<number | null>(null);
  const describedBy = useId();

  useEffect(() => {
    const node = frame.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(240, Math.round(entry?.contentRect.width ?? 560))));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const max = Math.max(...bars.map((b) => b.revenue), 0);
  const ticks = ticksFor(max);
  const top = ticks[ticks.length - 1] || 1;
  const inner = { w: width - MARGIN.left - MARGIN.right, h: HEIGHT - MARGIN.top - MARGIN.bottom };
  const band = inner.w / bars.length;
  const barWidth = Math.max(1, Math.min(24, band * 0.7));
  const y = (value: number) => MARGIN.top + inner.h - (value / top) * inner.h;
  const baseline = MARGIN.top + inner.h;
  const short = top >= 10_000;
  const tickText = (t: number) => (short ? f.countShort(t) : f.count(t));
  // Month names thinned out so they never collide (about 44px each), and the year on a second line under
  // the first month shown in each year ("Dec" over "2025", never "Dec 25", which reads as a day).
  const every = Math.max(1, Math.ceil(44 / band));
  const yearAt = new Map<number, string>();
  bars.forEach((bar, i) => {
    const year = bar.key.slice(0, 4);
    if (i % every === 0 && ![...yearAt.values()].includes(year)) yearAt.set(i, year);
  });
  const highest = bars.reduce((best, b, i) => (b.revenue > (bars[best]?.revenue ?? -1) ? i : best), 0);

  const onKey = (event: KeyboardEvent<SVGSVGElement>) => {
    const last = bars.length - 1;
    const now = active ?? -1;
    const next = { ArrowRight: now + 1, ArrowLeft: now - 1, Home: 0, End: last }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setActive(Math.min(last, Math.max(0, next)));
  };

  const current = active === null ? null : bars[active];
  const tipLeft = active === null ? 0 : Math.min(Math.max(MARGIN.left + band * active + band / 2, 70), width - 70);

  return (
    <div className="columns" ref={frame}>
      <svg
        width={width}
        height={HEIGHT}
        viewBox={`0 0 ${width} ${HEIGHT}`}
        role="img"
        tabIndex={0}
        aria-label={`Column chart of revenue for ${bars.length} months. Use the left and right arrow keys to read each month, or Show table for every value.`}
        aria-describedby={describedBy}
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
        onPointerLeave={() => setActive(null)}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line x1={MARGIN.left} x2={width - MARGIN.right} y1={y(t)} y2={y(t)} className={t === 0 ? "axis" : "grid"} />
            <text x={MARGIN.left - 6} y={y(t)} dy="0.32em" textAnchor="end" className="tick">
              {tickText(t)}
            </text>
          </g>
        ))}
        {bars.map((bar, i) => {
          const x = MARGIN.left + band * i + (band - barWidth) / 2;
          const barTop = y(bar.revenue);
          const h = baseline - barTop;
          const r = Math.min(4, barWidth / 2, h);
          const showMonth = i % every === 0;
          const year = yearAt.get(i);
          return (
            <g key={bar.key}>
              {h > 0 && (
                <path
                  className={active === i ? "bar active" : "bar"}
                  d={`M${x},${baseline}V${barTop + r}Q${x},${barTop} ${x + r},${barTop}H${x + barWidth - r}Q${x + barWidth},${barTop} ${x + barWidth},${barTop + r}V${baseline}Z`}
                />
              )}
              {i === highest && bar.revenue > 0 && (
                <text x={x + barWidth / 2} y={barTop - 6} textAnchor="middle" className="direct">
                  {f.moneyShort(bar.revenue)}
                </text>
              )}
              {showMonth && (
                <text x={MARGIN.left + band * i + band / 2} y={baseline + 14} textAnchor="middle" className="tick">
                  {f.monthShort(bar.key)}
                </text>
              )}
              {year && (
                <text x={MARGIN.left + band * i + band / 2} y={baseline + 28} textAnchor="middle" className="tick year">
                  {year}
                </text>
              )}
              <rect
                className="hit"
                x={MARGIN.left + band * i}
                y={MARGIN.top}
                width={band}
                height={inner.h}
                onPointerEnter={() => setActive(i)}
                onPointerMove={() => setActive(i)}
              />
            </g>
          );
        })}
      </svg>
      <div id={describedBy} className="visually-hidden" aria-live="polite">
        {current ? `${f.month(current.key)}: revenue ${f.money(current.revenue)}, ${f.count(current.count)} orders.` : ""}
      </div>
      {current && (
        <div className="tooltip" style={{ left: tipLeft, top: Math.max(0, y(current.revenue) - 62) }} aria-hidden="true">
          <strong>{f.money(current.revenue)}</strong>
          <span>
            {f.month(current.key)} · {f.count(current.count)} {current.count === 1 ? "order" : "orders"}
          </span>
        </div>
      )}
    </div>
  );
}

function RankedBars({ bars, group, f }: { bars: Bar[]; group: Group; f: Formats }) {
  const max = Math.max(...bars.map((b) => b.revenue), 0) || 1;
  return (
    <ol className="ranked">
      {bars.map((bar) => (
        <li key={bar.key}>
          <span className="ranked-name">
            {bar.key}
            <span className="sub">
              {bar.detail ? `${bar.detail} · ` : ""}
              {f.count(bar.count)} {COUNT_NAME[group]}
            </span>
          </span>
          {/* The value at the bar's tip: the longest bar takes 72% of the row, leaving room for its value. */}
          <span className="ranked-track">
            <span className="ranked-bar" aria-hidden="true" style={{ width: `${Math.max(0.5, (bar.revenue / max) * 72)}%` }} />
            <span className="ranked-value">{f.money(bar.revenue)}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

function SummaryTable({ summary, bars, f }: { summary: Summary; bars: Bar[]; f: Formats }) {
  const group = summary.group_by;
  const name = { month: "Month", product: "Product", customer: "Customer" }[group];
  const detail = group === "product" ? "Category" : group === "customer" ? "City" : null;
  return (
    <div className="table-wrap">
      <table>
        <caption className="visually-hidden">{TITLES[group]}</caption>
        <thead>
          <tr>
            <th scope="col">{name}</th>
            {detail && <th scope="col">{detail}</th>}
            <th scope="col" className="num">
              {group === "product" ? "Units" : "Orders"}
            </th>
            <th scope="col" className="num">
              Revenue
            </th>
          </tr>
        </thead>
        <tbody>
          {bars.map((bar) => (
            <tr key={bar.key}>
              <th scope="row">{group === "month" ? f.month(bar.key) : bar.key}</th>
              {detail && <td>{bar.detail ?? ""}</td>}
              <td className="num">{f.count(bar.count)}</td>
              <td className="num">{f.money(bar.revenue)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

mount(<SalesChart />);
