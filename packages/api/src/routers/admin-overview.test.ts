import { createRouterClient, ORPCError } from "@orpc/server";
import type { MockInstance } from "vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { adminContext, anonymousContext, sessionContext } from "../test-support/context";

vi.mock("@cockpit-context/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  const db = mockDeep();
  db.appSetting.findMany.mockResolvedValue([]);
  return { default: db };
});
vi.mock("@cockpit-context/env/server", () => ({ env: {}, ADMIN_EMAILS: new Set<string>() }));
vi.mock("@cockpit-context/repos", () => ({
  totalStorageBytes: vi.fn(async () => 5_000n),
  maxStorageBytes: vi.fn(() => 20_000_000_000n),
  // Stand-ins for the RSA modulus checks (tested in packages/repos): "weak" in the blob marks one.
  isWeakRsaKeyLine: vi.fn((line: string) => line.includes("weak")),
  isWeakRsaKey: vi.fn((_type: string, blob: string) => blob.includes("weak")),
}));
vi.mock("@cockpit-context/auth/signup-availability", () => ({
  isSignupOpen: vi.fn(async () => false),
}));

const { default: prisma } = await import("@cockpit-context/db");
const repos = await import("@cockpit-context/repos");
const { isSignupOpen } = await import("@cockpit-context/auth/signup-availability");
const { adminOverviewRouter } = await import("./admin-overview");

const db = prisma as unknown as {
  user: { count: MockInstance; findMany: MockInstance };
  backgroundJob: { count: MockInstance; findMany: MockInstance };
  sshKey: { findMany: MockInstance };
  knownHost: { findMany: MockInstance };
  usageLedger: { groupBy: MockInstance; findMany: MockInstance };
};

function client(context = adminContext()) {
  return createRouterClient(adminOverviewRouter, { context });
}

describe("adminOverviewRouter.stats", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.sshKey.findMany.mockResolvedValue([]);
    db.knownHost.findMany.mockResolvedValue([]);
    db.usageLedger.groupBy.mockResolvedValue([]);
  });

  it("is 404-hidden from anonymous callers and regular users", async () => {
    for (const context of [anonymousContext, sessionContext({ id: "user-a" })]) {
      await expect(client(context).stats()).rejects.toSatisfy(
        (error: ORPCError<string, unknown>) => error.code === "NOT_FOUND",
      );
    }
    expect(db.user.count).not.toHaveBeenCalled();
    expect(db.backgroundJob.count).not.toHaveBeenCalled();
    expect(db.usageLedger.groupBy).not.toHaveBeenCalled();
    expect(repos.totalStorageBytes).not.toHaveBeenCalled();
    expect(isSignupOpen).not.toHaveBeenCalled();
  });

  it("returns one figure per card from counts and sums, never row lists", async () => {
    db.user.count.mockImplementation(async (args: { where: unknown }) =>
      JSON.stringify(args.where).includes('"banned":true') ? 2 : 7,
    );
    db.backgroundJob.count.mockResolvedValue(3);
    vi.mocked(isSignupOpen).mockResolvedValue(true);

    const emptySpendWindow = {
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

    await expect(client().stats()).resolves.toEqual({
      users: { active: 7, archived: 2 },
      storage: { totalBytes: 5_000, capBytes: 20_000_000_000 },
      jobs: { failed: 3 },
      settings: { signupOpen: true },
      weakRsaKeys: { sshKeys: 0, knownHosts: 0 },
      spend: {
        todayUtc: emptySpendWindow,
        monthUtc: emptySpendWindow,
        allTime: emptySpendWindow,
      },
    });

    // Same definitions as the Users page filters and the Jobs page `failed` filter.
    expect(db.user.count).toHaveBeenCalledWith({
      where: { OR: [{ banned: false }, { banned: null }] },
    });
    expect(db.user.count).toHaveBeenCalledWith({ where: { banned: true } });
    expect(db.backgroundJob.count).toHaveBeenCalledWith({ where: { status: "failed" } });
    // Bounded: aggregates only, no unbounded list reads and no per-user spend breakdown.
    expect(db.user.findMany).not.toHaveBeenCalled();
    expect(db.backgroundJob.findMany).not.toHaveBeenCalled();
    expect(db.usageLedger.findMany).not.toHaveBeenCalled();
    for (const call of db.usageLedger.groupBy.mock.calls) {
      expect(call[0]?.by).toEqual(["kind"]);
    }
  });

  it("counts stored RSA keys under 2048 bits by keyset pages of RSA rows only", async () => {
    db.user.count.mockResolvedValue(0);
    db.backgroundJob.count.mockResolvedValue(0);
    // A full first page (500) forces a second, keyset-bounded page.
    const firstPage = Array.from({ length: 500 }, (_, index) => ({
      id: `k${String(index).padStart(4, "0")}`,
      publicKey: index % 100 === 0 ? "ssh-rsa weak" : "ssh-rsa strong",
    }));
    db.sshKey.findMany
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce([{ id: "k9999", publicKey: "ssh-rsa weak" }]);
    db.knownHost.findMany.mockResolvedValueOnce([
      { id: "h1", keyType: "ssh-rsa", publicKey: "weak" },
      { id: "h2", keyType: "ssh-rsa", publicKey: "strong" },
    ]);

    const result = await client().stats();
    expect(result.weakRsaKeys).toEqual({ sshKeys: 6, knownHosts: 1 });
    expect(db.sshKey.findMany).toHaveBeenNthCalledWith(1, {
      where: { algorithm: "ssh-rsa" },
      orderBy: { id: "asc" },
      take: 500,
      select: { id: true, publicKey: true },
    });
    expect(db.sshKey.findMany).toHaveBeenNthCalledWith(2, {
      where: { algorithm: "ssh-rsa", id: { gt: "k0499" } },
      orderBy: { id: "asc" },
      take: 500,
      select: { id: true, publicKey: true },
    });
    expect(db.knownHost.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { keyType: "ssh-rsa" }, take: 500 }),
    );
  });
});
