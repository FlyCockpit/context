import enAdmin from "@cockpit-context/locales/src/en-US/admin.json";
import enCommon from "@cockpit-context/locales/src/en-US/common.json";
import { createInstance } from "i18next";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: state.data, isPending: !state.data }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/utils/orpc", () => ({
  orpc: { adminOverview: { stats: { queryOptions: () => ({}) } } },
}));

const { AdminOverviewCards } = await import("./overview-cards");
const i18n = createInstance();
beforeAll(async () => {
  await i18n.init({
    lng: "en-US",
    resources: { "en-US": { admin: enAdmin, common: enCommon } },
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
});
const render = () =>
  renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <AdminOverviewCards lang="en-US" />
    </I18nextProvider>,
  );
const emptySpendWindow: {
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
} = {
  totalCostUsdMicros: 0,
  totalCostUsdFormatted: "$0.00",
  unpriced: false,
  unpricedCalls: 0,
  runCount: 0,
  questionCount: 0,
  questionsCostUsdMicros: 0,
  questionsCostUsdFormatted: "$0.00",
  questionsUnpricedCalls: 0,
  questionsRunCount: 0,
  summaryCostUsdMicros: 0,
  summaryCostUsdFormatted: "$0.00",
  summaryUnpricedCalls: 0,
  summaryRunCount: 0,
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
};

const stats = (
  sshKeys: number,
  knownHosts: number,
  spend = {
    todayUtc: emptySpendWindow,
    monthUtc: emptySpendWindow,
    allTime: emptySpendWindow,
  },
) => ({
  users: { active: 0, archived: 0 },
  storage: { totalBytes: 0, capBytes: 0 },
  jobs: { failed: 0 },
  settings: { signupOpen: false },
  weakRsaKeys: { sshKeys, knownHosts },
  spend,
});
describe("admin weak RSA notice", () => {
  it("shows pluralized counts when weak keys exist", () => {
    state.data = stats(1, 2);
    expect(render()).toContain("1 SSH key and 2 confirmed host keys");
    expect(render()).toContain('role="status"');
  });
  it("stays hidden while loading or when both counts are zero", () => {
    state.data = undefined;
    expect(render()).not.toContain('role="status"');
    state.data = stats(0, 0);
    expect(render()).not.toContain('role="status"');
  });
});

describe("admin spend card", () => {
  it("renders UTC calendar totals, questions vs overview summaries breakdown and unpriced calls", () => {
    state.data = stats(0, 0, {
      todayUtc: {
        ...emptySpendWindow,
        totalCostUsdMicros: 2_000,
        totalCostUsdFormatted: "$0.0020",
        runCount: 2,
        questionCount: 1,
        inputTokens: 4_000,
        outputTokens: 1_000,
      },
      monthUtc: {
        ...emptySpendWindow,
        totalCostUsdMicros: 1_250_000,
        totalCostUsdFormatted: "$1.25",
        runCount: 12,
        questionCount: 7,
        questionsCostUsdMicros: 1_000_000,
        questionsCostUsdFormatted: "$1.00",
        questionsRunCount: 9,
        summaryCostUsdMicros: 250_000,
        summaryCostUsdFormatted: "$0.2500",
        summaryRunCount: 3,
        inputTokens: 120_000,
        outputTokens: 24_000,
      },
      allTime: {
        ...emptySpendWindow,
        totalCostUsdMicros: 3_500_000,
        totalCostUsdFormatted: null,
        unpriced: true,
        unpricedCalls: 2,
        runCount: 40,
        questionCount: 25,
        inputTokens: 500_000,
        outputTokens: 90_000,
      },
    });
    const html = render();
    expect(html).toContain("This month (UTC)");
    expect(html).toContain("Today (UTC)");
    expect(html).toContain("All time");
    expect(html).toContain("$1.25");
    expect(html).toContain("$0.0020");
    expect(html).toContain("≥ $3.50");
    expect(html).toContain("This month (UTC): $1.00 across 7 questions");
    expect(html).toContain("Overview summaries: $0.2500 (3 runs)");
    expect(html).toContain("2 unpriced calls all time");
    expect(html).toContain("tabular-nums");
  });
});
