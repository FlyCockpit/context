import { describe, expect, it } from "vitest";

import { costCertainty, formatApiUsdMicros, formatUsdMicros, utcSpendWindows } from "./spend";

describe("spend formatting and UTC windows", () => {
  it("formats zero, sub-dollar fixed-4 decimals, and >= $1 fixed-2 decimals consistently", () => {
    expect(formatUsdMicros(0, "en-US")).toBe("$0.00");
    expect(formatUsdMicros(-500, "en-US")).toBe("$0.00");
    expect(formatUsdMicros(2_000, "en-US")).toBe("$0.0020");
    expect(formatUsdMicros(4_400, "en-US")).toBe("$0.0044");
    expect(formatUsdMicros(1_234, "en-US")).toBe("$0.0012");
    expect(formatUsdMicros(999_900, "en-US")).toBe("$0.9999");
    expect(formatUsdMicros(1_000_000, "en-US")).toBe("$1.00");
    expect(formatUsdMicros(1_234_567, "en-US")).toBe("$1.23");
    expect(formatUsdMicros(12_340_000, "en-US")).toBe("$12.34");
    // Large sums past 32-bit int max (~$2,147.48) stay exact.
    expect(formatUsdMicros(3_500_000_000, "en-US")).toBe("$3,500.00");
  });

  it("classifies priced, partial, and unknown certainty and formats API cost strings", () => {
    expect(costCertainty(0, 0)).toBe("priced");
    expect(costCertainty(4_000, 0)).toBe("priced");
    expect(costCertainty(4_000, 1)).toBe("partial");
    expect(costCertainty(0, 1)).toBe("unknown");

    expect(formatApiUsdMicros(0, 0)).toBe("$0.00");
    expect(formatApiUsdMicros(2_000, 0)).toBe("$0.0020");
    expect(formatApiUsdMicros(2_000, 1)).toBe(">= $0.0020");
    expect(formatApiUsdMicros(0, 2)).toBeNull();
  });

  it("computes UTC day and month boundaries regardless of local offset", () => {
    const { todayStartUtc, monthStartUtc } = utcSpendWindows(new Date("2026-12-06T23:45:12.345Z"));
    expect(todayStartUtc.toISOString()).toBe("2026-12-06T00:00:00.000Z");
    expect(monthStartUtc.toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });
});
