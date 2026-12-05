/**
 * Numbers, money and dates in the user's language, from the host's locale
 * (hostContext.locale) when it sends one. Dates arrive as YYYY-MM-DD (a day,
 * not a moment), so they are formatted in UTC and never shift by a time zone.
 */
export interface Formats {
  money: (value: number) => string;
  /** Short money for axes and tiles: Rs 1.2M. */
  moneyShort: (value: number) => string;
  count: (value: number) => string;
  countShort: (value: number) => string;
  day: (isoDay: string) => string;
  month: (isoMonth: string) => string;
  monthShort: (isoMonth: string) => string;
}

function numberFormat(locale: string | undefined, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  try {
    return new Intl.NumberFormat(locale, options);
  } catch {
    // An unknown locale or currency: the browser's own default, without the currency style.
    const { style: _style, currency: _currency, currencyDisplay: _display, ...rest } = options;
    return new Intl.NumberFormat(undefined, rest);
  }
}

function dateFormat(locale: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" });
  } catch {
    return new Intl.DateTimeFormat(undefined, { ...options, timeZone: "UTC" });
  }
}

const asDate = (iso: string): Date | null => {
  const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(iso);
  if (!match) return null;
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, match[3] ? Number(match[3]) : 1));
};

export function formats(locale: string | undefined, currency: string): Formats {
  // Rs 12,345 for a whole amount, Rs 2,450.50 when there are paisa.
  const money = numberFormat(locale, { style: "currency", currency, currencyDisplay: "narrowSymbol", trailingZeroDisplay: "stripIfInteger" });
  const moneyShort = numberFormat(locale, { style: "currency", currency, currencyDisplay: "narrowSymbol", notation: "compact", maximumFractionDigits: 1 });
  const count = numberFormat(locale, { maximumFractionDigits: 0 });
  const countShort = numberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  const day = dateFormat(locale, { day: "numeric", month: "short", year: "numeric" });
  const month = dateFormat(locale, { month: "long", year: "numeric" });
  const monthShort = dateFormat(locale, { month: "short" });
  const withCode = (formatted: string) => (/[^\d\s.,-]/.test(formatted) ? formatted : `${currency} ${formatted}`);
  return {
    money: (value) => withCode(money.format(value)),
    moneyShort: (value) => withCode(moneyShort.format(value)),
    count: (value) => count.format(value),
    countShort: (value) => countShort.format(value),
    day: (iso) => {
      const date = asDate(iso);
      return date ? day.format(date) : iso;
    },
    month: (iso) => {
      const date = asDate(iso);
      return date ? month.format(date) : iso;
    },
    monthShort: (iso) => {
      const date = asDate(iso);
      return date ? monthShort.format(date) : iso;
    },
  };
}

/** Today's date as YYYY-MM-DD in the user's time zone (hostContext.timeZone), for the order form's date. */
export function today(timeZone: string | undefined): string {
  try {
    // en-CA formats a date as YYYY-MM-DD.
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}
