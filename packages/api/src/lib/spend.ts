import { formatApiUsdMicros, utcSpendWindows } from "@cockpit-context/config/spend";
import prisma, { type Prisma } from "@cockpit-context/db";

/**
 * Durable aggregate spend queries over `usage_ledger` (docs/product.md).
 *
 * Every query is a bounded aggregate/groupBy — never an unbounded row list.
 * Admin aggregates return instance-wide totals only (never per-user rows);
 * user aggregates are strictly scoped to `ownerId`.
 */

interface AdminSpendWindow {
  totalCostUsdMicros: number;
  totalCostUsdFormatted: string | null;
  unpriced: boolean;
  unpricedCalls: number;
  runCount: number;
  questionCount: number;
  questionsCostUsdMicros: number;
  questionsCostUsdFormatted: string | null;
  questionsUnpricedCalls: number;
  questionsRunCount: number;
  summaryCostUsdMicros: number;
  summaryCostUsdFormatted: string | null;
  summaryUnpricedCalls: number;
  summaryRunCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

export interface AdminSpendSummary {
  todayUtc: AdminSpendWindow;
  monthUtc: AdminSpendWindow;
  allTime: AdminSpendWindow;
}

interface UserSpendWindow {
  costUsdMicros: number;
  costUsdFormatted: string | null;
  unpriced: boolean;
  unpricedCalls: number;
  questionCount: number;
  runCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

export interface UserSpendSummary {
  monthUtc: UserSpendWindow;
  todayUtc: UserSpendWindow;
  monthStartUtc: string;
}

export interface CredentialMonthSpend {
  costUsdMicros: number;
  costUsdFormatted: string | null;
  unpriced: boolean;
  unpricedCalls: number;
  questionCount: number;
  inputTokens: number;
  outputTokens: number;
}

export const ZERO_CREDENTIAL_SPEND: CredentialMonthSpend = {
  costUsdMicros: 0,
  costUsdFormatted: "$0.00",
  unpriced: false,
  unpricedCalls: 0,
  questionCount: 0,
  inputTokens: 0,
  outputTokens: 0,
};

type KindGroupRow = {
  kind: "MAIN" | "HELPER" | "SUMMARY";
  _sum: {
    runDelta: number | null;
    costUsdMicros: number | null;
    unpricedCalls: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    cachedInputTokens: number | null;
  };
};

function summarizeAdminWindow(rows: readonly KindGroupRow[]): AdminSpendWindow {
  let totalCostUsdMicros = 0;
  let unpricedCalls = 0;
  let runCount = 0;
  let questionCount = 0;
  let questionsCostUsdMicros = 0;
  let questionsUnpricedCalls = 0;
  let questionsRunCount = 0;
  let summaryCostUsdMicros = 0;
  let summaryUnpricedCalls = 0;
  let summaryRunCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;

  for (const row of rows) {
    const count = Number(row._sum.runDelta ?? 0);
    const cost = Number(row._sum.costUsdMicros ?? 0);
    const unpriced = Number(row._sum.unpricedCalls ?? 0);
    const inp = Number(row._sum.inputTokens ?? 0);
    const out = Number(row._sum.outputTokens ?? 0);
    const cached = Number(row._sum.cachedInputTokens ?? 0);

    runCount += count;
    totalCostUsdMicros += cost;
    unpricedCalls += unpriced;
    inputTokens += inp;
    outputTokens += out;
    cachedInputTokens += cached;

    if (row.kind === "SUMMARY") {
      summaryRunCount += count;
      summaryCostUsdMicros += cost;
      summaryUnpricedCalls += unpriced;
    } else {
      questionsRunCount += count;
      questionsCostUsdMicros += cost;
      questionsUnpricedCalls += unpriced;
      if (row.kind === "MAIN") questionCount += count;
    }
  }

  return {
    totalCostUsdMicros,
    totalCostUsdFormatted: formatApiUsdMicros(totalCostUsdMicros, unpricedCalls),
    unpriced: unpricedCalls > 0,
    unpricedCalls,
    runCount,
    questionCount,
    questionsCostUsdMicros,
    questionsCostUsdFormatted: formatApiUsdMicros(questionsCostUsdMicros, questionsUnpricedCalls),
    questionsUnpricedCalls,
    questionsRunCount,
    summaryCostUsdMicros,
    summaryCostUsdFormatted: formatApiUsdMicros(summaryCostUsdMicros, summaryUnpricedCalls),
    summaryUnpricedCalls,
    summaryRunCount,
    inputTokens,
    outputTokens,
    cachedInputTokens,
  };
}

function summarizeUserWindow(rows: readonly KindGroupRow[]): UserSpendWindow {
  let costUsdMicros = 0;
  let unpricedCalls = 0;
  let questionCount = 0;
  let runCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;

  for (const row of rows) {
    if (row.kind === "SUMMARY") continue;
    const count = Number(row._sum.runDelta ?? 0);
    runCount += count;
    if (row.kind === "MAIN") questionCount += count;
    costUsdMicros += Number(row._sum.costUsdMicros ?? 0);
    unpricedCalls += Number(row._sum.unpricedCalls ?? 0);
    inputTokens += Number(row._sum.inputTokens ?? 0);
    outputTokens += Number(row._sum.outputTokens ?? 0);
    cachedInputTokens += Number(row._sum.cachedInputTokens ?? 0);
  }

  return {
    costUsdMicros,
    costUsdFormatted: formatApiUsdMicros(costUsdMicros, unpricedCalls),
    unpriced: unpricedCalls > 0,
    unpricedCalls,
    questionCount,
    runCount,
    inputTokens,
    outputTokens,
    cachedInputTokens,
  };
}

async function groupByKind(where?: Prisma.UsageLedgerWhereInput) {
  // Bounded by the 3 AgentRunKind enum values (MAIN, HELPER, SUMMARY).
  return prisma.usageLedger.groupBy({
    by: ["kind"],
    ...(where ? { where } : {}),
    _sum: {
      runDelta: true,
      costUsdMicros: true,
      unpricedCalls: true,
      inputTokens: true,
      outputTokens: true,
      cachedInputTokens: true,
    },
  });
}

/**
 * Instance-wide admin spend totals (today UTC, this month UTC, all-time).
 * Counts and sums only — no per-user rows or breakdowns (docs/product.md).
 */
export async function getAdminSpendSummary(now = new Date()): Promise<AdminSpendSummary> {
  const { todayStartUtc, monthStartUtc } = utcSpendWindows(now);
  const [todayRows, monthRows, allRows] = await Promise.all([
    groupByKind({ recordedAt: { gte: todayStartUtc } }),
    groupByKind({ recordedAt: { gte: monthStartUtc } }),
    groupByKind(),
  ]);
  return {
    todayUtc: summarizeAdminWindow(todayRows),
    monthUtc: summarizeAdminWindow(monthRows),
    allTime: summarizeAdminWindow(allRows),
  };
}

/**
 * Caller's own question spend (`MAIN` + `HELPER`, excluding shared `SUMMARY`
 * overview runs) for the current UTC month and UTC day.
 */
export async function getUserSpendSummary(
  ownerId: string,
  now = new Date(),
): Promise<UserSpendSummary> {
  const { todayStartUtc, monthStartUtc } = utcSpendWindows(now);
  const kinds: Prisma.UsageLedgerWhereInput["kind"] = { in: ["MAIN", "HELPER"] };
  const [monthRows, todayRows] = await Promise.all([
    groupByKind({ ownerId, kind: kinds, recordedAt: { gte: monthStartUtc } }),
    groupByKind({ ownerId, kind: kinds, recordedAt: { gte: todayStartUtc } }),
  ]);
  return {
    monthUtc: summarizeUserWindow(monthRows),
    todayUtc: summarizeUserWindow(todayRows),
    monthStartUtc: monthStartUtc.toISOString(),
  };
}

type CredentialGroupRow = {
  mcpAgentTokenId?: string | null;
  mcpGrantId?: string | null;
  kind: "MAIN" | "HELPER" | "SUMMARY";
  _sum: {
    runDelta: number | null;
    costUsdMicros: number | null;
    unpricedCalls: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
  };
};

function accumulateCredentialSpend(
  rows: readonly CredentialGroupRow[],
  idField: "mcpAgentTokenId" | "mcpGrantId",
): Map<string, CredentialMonthSpend> {
  const raw = new Map<
    string,
    {
      costUsdMicros: number;
      unpricedCalls: number;
      questionCount: number;
      inputTokens: number;
      outputTokens: number;
    }
  >();
  for (const row of rows) {
    const id = row[idField];
    if (!id || row.kind === "SUMMARY") continue;
    const entry = raw.get(id) ?? {
      costUsdMicros: 0,
      unpricedCalls: 0,
      questionCount: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
    entry.costUsdMicros += Number(row._sum.costUsdMicros ?? 0);
    entry.unpricedCalls += Number(row._sum.unpricedCalls ?? 0);
    if (row.kind === "MAIN") entry.questionCount += Number(row._sum.runDelta ?? 0);
    entry.inputTokens += Number(row._sum.inputTokens ?? 0);
    entry.outputTokens += Number(row._sum.outputTokens ?? 0);
    raw.set(id, entry);
  }
  const out = new Map<string, CredentialMonthSpend>();
  for (const [id, entry] of raw) {
    out.set(id, {
      ...entry,
      costUsdFormatted: formatApiUsdMicros(entry.costUsdMicros, entry.unpricedCalls),
      unpriced: entry.unpricedCalls > 0,
    });
  }
  return out;
}

/**
 * Current UTC month spend per MCP API token id for one paginated list page.
 * Bounded by `tokenIds.length` (at most `pageTake(limit)`).
 */
export async function getTokenMonthSpend(
  ownerId: string,
  tokenIds: readonly string[],
  now = new Date(),
): Promise<Map<string, CredentialMonthSpend>> {
  if (tokenIds.length === 0) return new Map();
  const { monthStartUtc } = utcSpendWindows(now);
  const rows = await prisma.usageLedger.groupBy({
    by: ["mcpAgentTokenId", "kind"],
    where: {
      ownerId,
      mcpAgentTokenId: { in: [...tokenIds] },
      kind: { in: ["MAIN", "HELPER"] },
      recordedAt: { gte: monthStartUtc },
    },
    _sum: {
      runDelta: true,
      costUsdMicros: true,
      unpricedCalls: true,
      inputTokens: true,
      outputTokens: true,
    },
  });
  return accumulateCredentialSpend(rows, "mcpAgentTokenId");
}

/**
 * Current UTC month spend per MCP OAuth grant id for one paginated list page.
 * Bounded by `grantIds.length` (at most `pageTake(limit)`).
 */
export async function getGrantMonthSpend(
  ownerId: string,
  grantIds: readonly string[],
  now = new Date(),
): Promise<Map<string, CredentialMonthSpend>> {
  if (grantIds.length === 0) return new Map();
  const { monthStartUtc } = utcSpendWindows(now);
  const rows = await prisma.usageLedger.groupBy({
    by: ["mcpGrantId", "kind"],
    where: {
      ownerId,
      mcpGrantId: { in: [...grantIds] },
      kind: { in: ["MAIN", "HELPER"] },
      recordedAt: { gte: monthStartUtc },
    },
    _sum: {
      runDelta: true,
      costUsdMicros: true,
      unpricedCalls: true,
      inputTokens: true,
      outputTokens: true,
    },
  });
  return accumulateCredentialSpend(rows, "mcpGrantId");
}
