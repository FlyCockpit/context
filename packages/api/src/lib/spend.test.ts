import type { MockInstance } from "vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cockpit-context/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});

const { default: prisma } = await import("@cockpit-context/db");
const { getAdminSpendSummary, getGrantMonthSpend, getTokenMonthSpend, getUserSpendSummary } =
  await import("./spend");

const db = prisma as unknown as {
  usageLedger: { groupBy: MockInstance };
};

describe("spend aggregations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("computes instance-wide admin totals split by questions (MAIN+HELPER) and summaries across UTC windows", async () => {
    const now = new Date("2026-12-06T14:30:00.000Z");
    db.usageLedger.groupBy
      // todayUtc
      .mockResolvedValueOnce([
        {
          kind: "MAIN",
          _sum: {
            runDelta: 2,
            costUsdMicros: 3_000,
            unpricedCalls: 0,
            inputTokens: 1_000,
            outputTokens: 200,
            cachedInputTokens: 50,
          },
        },
        {
          kind: "HELPER",
          _sum: {
            runDelta: 1,
            costUsdMicros: 1_000,
            unpricedCalls: 0,
            inputTokens: 400,
            outputTokens: 100,
            cachedInputTokens: 0,
          },
        },
        {
          kind: "SUMMARY",
          _sum: {
            runDelta: 1,
            costUsdMicros: 500,
            unpricedCalls: 0,
            inputTokens: 300,
            outputTokens: 50,
            cachedInputTokens: 0,
          },
        },
      ])
      // monthUtc (includes an unpriced call)
      .mockResolvedValueOnce([
        {
          kind: "MAIN",
          _sum: {
            runDelta: 5,
            costUsdMicros: 12_000,
            unpricedCalls: 1,
            inputTokens: 5_000,
            outputTokens: 1_000,
            cachedInputTokens: 250,
          },
        },
      ])
      // allTime
      .mockResolvedValueOnce([
        {
          kind: "MAIN",
          _sum: {
            runDelta: 10,
            costUsdMicros: 2_500_000,
            unpricedCalls: 0,
            inputTokens: 50_000,
            outputTokens: 10_000,
            cachedInputTokens: 1_000,
          },
        },
      ]);

    const summary = await getAdminSpendSummary(now);
    expect(summary.todayUtc).toEqual({
      totalCostUsdMicros: 4_500,
      totalCostUsdFormatted: "$0.0045",
      unpriced: false,
      unpricedCalls: 0,
      runCount: 4,
      questionCount: 2,
      questionsCostUsdMicros: 4_000,
      questionsCostUsdFormatted: "$0.0040",
      questionsUnpricedCalls: 0,
      questionsRunCount: 3,
      summaryCostUsdMicros: 500,
      summaryCostUsdFormatted: "$0.0005",
      summaryUnpricedCalls: 0,
      summaryRunCount: 1,
      inputTokens: 1_700,
      outputTokens: 350,
      cachedInputTokens: 50,
    });
    expect(summary.monthUtc).toMatchObject({
      totalCostUsdMicros: 12_000,
      totalCostUsdFormatted: ">= $0.0120",
      unpriced: true,
      unpricedCalls: 1,
      questionCount: 5,
    });
    expect(summary.allTime).toMatchObject({
      totalCostUsdMicros: 2_500_000,
      totalCostUsdFormatted: "$2.50",
      unpriced: false,
      runCount: 10,
    });

    // Verifies UTC day/month boundaries and zero per-user grouping.
    expect(db.usageLedger.groupBy.mock.calls[0]?.[0]).toMatchObject({
      by: ["kind"],
      where: { recordedAt: { gte: new Date("2026-12-06T00:00:00.000Z") } },
    });
    expect(db.usageLedger.groupBy.mock.calls[1]?.[0]).toMatchObject({
      by: ["kind"],
      where: { recordedAt: { gte: new Date("2026-12-01T00:00:00.000Z") } },
    });
  });

  it("scopes user spend summary to ownerId and excludes SUMMARY runs", async () => {
    const now = new Date("2026-12-06T14:30:00.000Z");
    db.usageLedger.groupBy
      .mockResolvedValueOnce([
        {
          kind: "MAIN",
          _sum: {
            runDelta: 3,
            costUsdMicros: 6_000,
            unpricedCalls: 0,
            inputTokens: 2_000,
            outputTokens: 400,
            cachedInputTokens: 100,
          },
        },
        {
          kind: "HELPER",
          _sum: {
            runDelta: 2,
            costUsdMicros: 2_000,
            unpricedCalls: 0,
            inputTokens: 800,
            outputTokens: 150,
            cachedInputTokens: 0,
          },
        },
      ])
      .mockResolvedValueOnce([]);

    const summary = await getUserSpendSummary("u-1", now);
    expect(summary).toEqual({
      monthUtc: {
        costUsdMicros: 8_000,
        costUsdFormatted: "$0.0080",
        unpriced: false,
        unpricedCalls: 0,
        questionCount: 3,
        runCount: 5,
        inputTokens: 2_800,
        outputTokens: 550,
        cachedInputTokens: 100,
      },
      todayUtc: {
        costUsdMicros: 0,
        costUsdFormatted: "$0.00",
        unpriced: false,
        unpricedCalls: 0,
        questionCount: 0,
        runCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
      },
      monthStartUtc: "2026-12-01T00:00:00.000Z",
    });
    expect(db.usageLedger.groupBy.mock.calls[0]?.[0].where).toMatchObject({
      ownerId: "u-1",
      kind: { in: ["MAIN", "HELPER"] },
    });
  });

  it("computes bounded per-token and per-grant monthly spend", async () => {
    const now = new Date("2026-12-06T14:30:00.000Z");
    expect(await getTokenMonthSpend("u-1", [], now)).toEqual(new Map());
    expect(await getGrantMonthSpend("u-1", [], now)).toEqual(new Map());
    expect(db.usageLedger.groupBy).not.toHaveBeenCalled();

    db.usageLedger.groupBy.mockResolvedValueOnce([
      {
        mcpAgentTokenId: "tok-1",
        kind: "MAIN",
        _sum: {
          runDelta: 2,
          costUsdMicros: 2_000,
          unpricedCalls: 0,
          inputTokens: 500,
          outputTokens: 100,
        },
      },
      {
        mcpAgentTokenId: "tok-1",
        kind: "HELPER",
        _sum: {
          runDelta: 1,
          costUsdMicros: 500,
          unpricedCalls: 0,
          inputTokens: 100,
          outputTokens: 20,
        },
      },
    ]);
    const tokenSpend = await getTokenMonthSpend("u-1", ["tok-1", "tok-2"], now);
    expect(tokenSpend.get("tok-1")).toEqual({
      costUsdMicros: 2_500,
      costUsdFormatted: "$0.0025",
      unpriced: false,
      unpricedCalls: 0,
      questionCount: 2,
      inputTokens: 600,
      outputTokens: 120,
    });
    expect(tokenSpend.get("tok-2")).toBeUndefined();
  });
});
