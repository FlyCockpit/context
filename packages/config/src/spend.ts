/**
 * Shared spend formatting and UTC calendar windows (docs/product.md).
 *
 * One number format across the API, MCP tool responses, conversation rows,
 * credential rows, and admin overview cards:
 * - `$0.00` for zero
 * - fixed 4 decimals (`$0.0020`, `$0.0044`) for sub-dollar non-zero amounts
 * - fixed 2 decimals (`$1.23`, `$12.34`) at `$1.00` and above
 *
 * Pair rendered values with `tabular-nums` so columns align cleanly.
 */

const NUMBER_FORMATTERS = new Map<string, Intl.NumberFormat>();

type CurrencyVariant = "usd2" | "usd4";

const CURRENCY_OPTIONS: Record<CurrencyVariant, Intl.NumberFormatOptions> = {
  usd2: { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 },
  usd4: { style: "currency", currency: "USD", minimumFractionDigits: 4, maximumFractionDigits: 4 },
};

function currencyFormatter(locale: string, variant: CurrencyVariant): Intl.NumberFormat {
  const key = `${locale}\u0000${variant}`;
  let formatter = NUMBER_FORMATTERS.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, CURRENCY_OPTIONS[variant]);
    NUMBER_FORMATTERS.set(key, formatter);
  }
  return formatter;
}

/**
 * `2000` micro-dollars → `$0.0020`, `0` → `$0.00`, `1_234_567` → `$1.23`.
 * Fixed 4 decimals below a dollar, 2 decimals at zero or >= $1.
 */
export function formatUsdMicros(micros: number, locale = "en-US"): string {
  const safe = Number.isFinite(micros) ? Math.max(0, micros) : 0;
  const usd = safe / 1_000_000;
  return currencyFormatter(locale, usd > 0 && usd < 1 ? "usd4" : "usd2").format(usd);
}

/**
 * How much of a cost is known. Any unpriced model call makes the total a
 * lower bound (`partial`), or wholly `unknown` when nothing was priced; it is
 * never shown as a plain total.
 */
export type CostCertainty = "priced" | "partial" | "unknown";

export function costCertainty(costUsdMicros: number, unpricedCalls: number): CostCertainty {
  if (!(unpricedCalls > 0)) return "priced";
  return costUsdMicros > 0 ? "partial" : "unknown";
}

/**
 * API-facing formatted cost string (`en-US` USD):
 * - fully priced → `"$0.0020"` / `"$0.00"` / `"$1.23"`
 * - partially priced (`unpricedCalls > 0` and `costUsdMicros > 0`) → `">= $0.0020"`
 * - wholly unpriced (`unpricedCalls > 0` and `costUsdMicros <= 0`) → `null`
 */
export function formatApiUsdMicros(
  costUsdMicros: number,
  unpricedCalls: number,
  locale = "en-US",
): string | null {
  const certainty = costCertainty(costUsdMicros, unpricedCalls);
  if (certainty === "unknown") return null;
  const formatted = formatUsdMicros(costUsdMicros, locale);
  return certainty === "partial" ? `>= ${formatted}` : formatted;
}

/** UTC calendar day and month starts for aggregate spend windows. */
export function utcSpendWindows(now = new Date()): {
  todayStartUtc: Date;
  monthStartUtc: Date;
} {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  return {
    todayStartUtc: new Date(Date.UTC(year, month, day, 0, 0, 0, 0)),
    monthStartUtc: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)),
  };
}
