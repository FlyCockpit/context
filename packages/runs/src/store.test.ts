import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cockpit-context/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});

vi.mock("@cockpit-context/repos", async () => vi.importActual("../../repos/src/locks"));

const { default: prisma } = await import("@cockpit-context/db");
const { MAX_HISTORY_TURNS, MAX_SUMMARY_JOBS_SCANNED, partsFromJson, prismaRunStore } = await import(
  "./store"
);

type Fn = ReturnType<typeof vi.fn>;
const db = prisma as unknown as {
  package: { findFirst: Fn };
  conversation: { findFirst: Fn; create: Fn };
  agentRun: {
    create: Fn;
    update: Fn;
    findFirst: Fn;
    updateMany: Fn;
    updateManyAndReturn: Fn;
    findMany: Fn;
  };
  runTurn: { create: Fn; findMany: Fn; findFirst: Fn };
  checkoutLease: { upsert: Fn; deleteMany: Fn; updateMany: Fn };
  checkout: { updateMany: Fn; findFirst: Fn; findUnique: Fn };
  user: { findUnique: Fn };
  usageLedger: { aggregate: Fn; create: Fn };
  checkoutSummaryOverride: { findUnique: Fn; deleteMany: Fn; updateMany: Fn };
  backgroundJob: { findMany: Fn };
  $transaction: Fn;
};

beforeEach(() => {
  vi.clearAllMocks();
  db.checkoutLease.updateMany.mockResolvedValue({ count: 0 });
  db.$transaction.mockImplementation(async (work: unknown) =>
    typeof work === "function" ? work(db) : work,
  );
  db.usageLedger.aggregate.mockResolvedValue({
    _count: { _all: 0 },
    _max: { entrySeq: null },
    _sum: {
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      costUsdMicros: null,
      unpricedCalls: null,
    },
  });
  db.usageLedger.create.mockResolvedValue({ id: "ul-default" });
});

describe("prismaRunStore", () => {
  it("scopes package and conversation reads by owner", async () => {
    db.package.findFirst.mockResolvedValue(null);
    db.conversation.findFirst.mockResolvedValue(null);
    await prismaRunStore.loadPackage("u1", "p1");
    await prismaRunStore.loadConversation("u1", "c1");
    expect(db.package.findFirst.mock.calls[0]?.[0].where).toEqual({ id: "p1", ownerId: "u1" });
    expect(db.conversation.findFirst.mock.calls[0]?.[0].where).toEqual({ id: "c1", ownerId: "u1" });
  });

  it("writes stored enum spellings and reads back API spellings", async () => {
    db.agentRun.create.mockResolvedValue({ id: "r1" });
    await prismaRunStore.createRun({
      ownerId: "u1",
      conversationId: "c1",
      parentRunId: null,
      checkoutId: "k1",
      kind: "main",
      trigger: "web_message",
      status: "queued",
      model: "m",
      focus: null,
      helperIndex: null,
      startedAt: null,
    });
    expect(db.agentRun.create.mock.calls[0]?.[0].data).toMatchObject({
      kind: "MAIN",
      trigger: "WEB_MESSAGE",
      status: "QUEUED",
    });
    await prismaRunStore.createRun({
      ownerId: "u1",
      conversationId: "c1",
      parentRunId: "r0",
      checkoutId: "k1",
      kind: "helper",
      trigger: "web_message",
      status: "running",
      model: "m",
      focus: "src",
      helperIndex: 3,
      startedAt: null,
    });
    expect(db.agentRun.create.mock.calls[1]?.[0].data).toMatchObject({
      kind: "HELPER",
      helperIndex: 3,
    });
    db.agentRun.findFirst.mockResolvedValue({
      id: "r1",
      conversationId: "c1",
      kind: "HELPER",
      status: "INTERRUPTED",
      stopReason: null,
      error: null,
      answer: null,
      iterations: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      costUsdMicros: 0,
    });
    await expect(prismaRunStore.getRun("u1", "r1")).resolves.toMatchObject({
      kind: "helper",
      status: "interrupted",
    });
    expect(db.agentRun.findFirst.mock.calls[0]?.[0].where).toEqual({ id: "r1", ownerId: "u1" });
  });

  it("saves turns with the stored role and reads only finished main runs' history", async () => {
    db.runTurn.create.mockResolvedValue({ id: "t1" });
    await prismaRunStore.insertTurn({
      runId: "r1",
      seq: 0,
      role: "tool",
      parts: [{ type: "tool-result", toolCallId: "c", content: "x", state: "done" }],
      steering: false,
    });
    expect(db.runTurn.create.mock.calls[0]?.[0].data).toMatchObject({ role: "TOOL", seq: 0 });

    // Read newest first (so the cap keeps the latest turns), returned oldest first.
    db.runTurn.findMany.mockResolvedValue([
      {
        id: "t2",
        runId: "r1",
        seq: 1,
        role: "ASSISTANT",
        parts: [{ type: "text", content: "a" }],
        steering: false,
      },
      {
        id: "t1",
        runId: "r1",
        seq: 0,
        role: "USER",
        parts: [{ type: "text", content: "q" }],
        steering: true,
      },
    ]);
    await expect(prismaRunStore.listHistoryTurns("c1")).resolves.toEqual([
      {
        id: "t1",
        runId: "r1",
        seq: 0,
        role: "user",
        parts: [{ type: "text", content: "q" }],
        steering: true,
      },
      {
        id: "t2",
        runId: "r1",
        seq: 1,
        role: "assistant",
        parts: [{ type: "text", content: "a" }],
        steering: false,
      },
    ]);
    const args = db.runTurn.findMany.mock.calls[0]?.[0];
    expect(args.where).toEqual({
      AgentRun: {
        conversationId: "c1",
        kind: "MAIN",
        status: { notIn: ["QUEUED", "RUNNING"] },
        startedAt: { not: null },
        retriedAt: null,
      },
    });
    expect(args.orderBy).toEqual([
      { AgentRun: { createdAt: "desc" } },
      { runId: "desc" },
      { seq: "desc" },
    ]);
    expect(args.take).toBe(MAX_HISTORY_TURNS);
  });

  it("reports a lease on a vanished checkout as false instead of throwing", async () => {
    db.checkout.findUnique.mockResolvedValue({ repositoryId: "repository-1" });
    db.checkoutLease.upsert.mockRejectedValueOnce(
      Object.assign(new Error("fk"), { code: "P2003" }),
    );
    await expect(prismaRunStore.acquireLease("r1", "k1", new Date())).resolves.toBe(false);
    db.checkoutLease.upsert.mockRejectedValueOnce(new Error("db down"));
    await expect(prismaRunStore.acquireLease("r1", "k1", new Date())).rejects.toThrow("db down");
    db.checkoutLease.upsert.mockResolvedValueOnce({ id: "l1" });
    await expect(prismaRunStore.acquireLease("r1", "k1", new Date())).resolves.toBe(true);
  });

  it("releases leases by run and recovers orphans in bounded transactional batches with ledger capture", async () => {
    const finishedAt = new Date("2026-12-06T12:00:00.000Z");
    db.agentRun.findMany.mockResolvedValueOnce([{ id: "o1" }, { id: "o2" }]);
    db.checkout.updateMany.mockResolvedValueOnce({ count: 1 });
    db.checkoutLease.deleteMany.mockResolvedValue({ count: 3 });
    db.agentRun.updateManyAndReturn.mockResolvedValueOnce([
      {
        id: "o1",
        ownerId: "u1",
        kind: "MAIN",
        status: "INTERRUPTED",
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        costUsdMicros: 0,
        unpricedCalls: 0,
        finishedAt,
        updatedAt: finishedAt,
        Conversation: { origin: "WEB", mcpAgentTokenId: null, mcpGrantId: null },
      },
      {
        id: "o2",
        ownerId: "u1",
        kind: "SUMMARY",
        status: "INTERRUPTED",
        inputTokens: 300,
        outputTokens: 50,
        cachedInputTokens: 0,
        costUsdMicros: 900,
        unpricedCalls: 0,
        finishedAt,
        updatedAt: finishedAt,
        Conversation: null,
      },
    ]);
    await expect(prismaRunStore.interruptOrphanRuns(finishedAt, ["live1"])).resolves.toBe(2);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    // A summary left PENDING by an interrupted SUMMARY run can be requested again.
    expect(db.checkout.updateMany.mock.calls[0]?.[0]).toEqual({
      where: {
        summaryStatus: "PENDING",
        AgentRuns: {
          some: {
            kind: "SUMMARY",
            status: { in: ["QUEUED", "RUNNING"] },
            id: { in: ["o1", "o2"] },
          },
        },
      },
      data: { summaryStatus: "NONE" },
    });
    expect(db.checkoutLease.deleteMany.mock.calls[0]?.[0]).toEqual({
      where: { runId: { in: ["o1", "o2"] } },
    });
    expect(db.checkoutLease.deleteMany.mock.calls[1]?.[0]).toEqual({
      where: { runId: { notIn: ["live1"] } },
    });
    expect(db.agentRun.updateManyAndReturn.mock.calls[0]?.[0].where).toEqual({
      id: { in: ["o1", "o2"] },
      status: { in: ["QUEUED", "RUNNING"] },
    });
    expect(db.usageLedger.create).toHaveBeenCalledTimes(2);
    expect(db.usageLedger.create.mock.calls[0]?.[0].data).toMatchObject({
      runId: "o1",
      entrySeq: 0,
      runDelta: 1,
      costUsdMicros: 0,
    });
    expect(db.usageLedger.create.mock.calls[1]?.[0].data).toMatchObject({
      runId: "o2",
      entrySeq: 0,
      runDelta: 1,
      kind: "SUMMARY",
      costUsdMicros: 900,
    });

    db.checkoutLease.deleteMany.mockResolvedValue({ count: 1 });
    await prismaRunStore.releaseLeases("r1");
    expect(db.checkoutLease.deleteMany.mock.calls[2]?.[0]).toEqual({ where: { runId: "r1" } });
  });

  it("finishes a run atomically only while it is still queued or running", async () => {
    const finishedAt = new Date("2026-12-06T12:10:00.000Z");
    db.agentRun.updateManyAndReturn
      .mockResolvedValueOnce([
        {
          id: "r1",
          ownerId: "u1",
          kind: "MAIN",
          status: "FAILED",
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          costUsdMicros: 0,
          unpricedCalls: 0,
          finishedAt,
          updatedAt: finishedAt,
          Conversation: { origin: "WEB", mcpAgentTokenId: null, mcpGrantId: null },
        },
      ])
      .mockResolvedValueOnce([]);
    await expect(
      prismaRunStore.finishRunIfActive("r1", {
        status: "failed",
        stopReason: "engine-error",
        finishedAt,
      }),
    ).resolves.toBe(true);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.agentRun.updateManyAndReturn.mock.calls[0]?.[0]).toMatchObject({
      where: { id: "r1", status: { in: ["QUEUED", "RUNNING"] } },
      data: { status: "FAILED", stopReason: "engine-error", finishedAt },
    });
    expect(db.usageLedger.create).toHaveBeenCalledTimes(1);
    // Already terminal: nothing is overwritten and no ledger entry is added.
    await expect(prismaRunStore.finishRunIfActive("r1", { status: "failed" })).resolves.toBe(false);
    expect(db.usageLedger.create).toHaveBeenCalledTimes(1);
  });

  it("closes only the run's still-active helpers", async () => {
    db.agentRun.updateManyAndReturn.mockResolvedValueOnce([{ id: "h1" }, { id: "h2" }]);
    const finishedAt = new Date();
    await expect(
      prismaRunStore.closeActiveHelpers("r1", {
        status: "interrupted",
        stopReason: "interrupted",
        error: null,
        finishedAt,
      }),
    ).resolves.toEqual(["h1", "h2"]);
    expect(db.agentRun.updateManyAndReturn.mock.calls[0]?.[0]).toMatchObject({
      where: { parentRunId: "r1", kind: "HELPER", status: { in: ["QUEUED", "RUNNING"] } },
      data: { status: "INTERRUPTED", stopReason: "interrupted", error: null, finishedAt },
      select: expect.objectContaining({ id: true, ownerId: true, kind: true }),
    });
  });

  it("leaves the helpers still executing in this process alone", async () => {
    db.agentRun.updateManyAndReturn.mockResolvedValueOnce([]);
    const finishedAt = new Date();
    await prismaRunStore.closeActiveHelpers(
      "r1",
      { status: "failed", stopReason: "engine-error", error: "x", finishedAt },
      ["h1", "h2"],
    );
    expect(db.agentRun.updateManyAndReturn.mock.calls[0]?.[0]).toMatchObject({
      where: {
        parentRunId: "r1",
        kind: "HELPER",
        status: { in: ["QUEUED", "RUNNING"] },
        id: { notIn: ["h1", "h2"] },
      },
    });
  });

  it("reads only a checkout's status when that is all it needs", async () => {
    db.checkout.findUnique.mockResolvedValueOnce({ status: "READY" }).mockResolvedValueOnce(null);
    await expect(prismaRunStore.loadCheckoutStatus("k1")).resolves.toBe("ready");
    expect(db.checkout.findUnique.mock.calls[0]?.[0]).toEqual({
      where: { id: "k1" },
      select: { status: true },
    });
    await expect(prismaRunStore.loadCheckoutStatus("k2")).resolves.toBeNull();
  });

  it("resets PENDING summaries with no active summary run and no live summarize job", async () => {
    db.backgroundJob.findMany.mockResolvedValueOnce([
      { payload: { checkoutId: "k1", ownerId: "u1" } },
      { payload: { ownerId: "u1" } },
      { payload: null },
    ]);
    db.checkout.updateMany.mockResolvedValueOnce({ count: 4 });
    await expect(prismaRunStore.resetOrphanSummaries()).resolves.toBe(4);
    const query = db.backgroundJob.findMany.mock.calls[0]?.[0];
    expect(query).toMatchObject({
      where: {
        type: "checkout.summarize",
        OR: [{ status: "queued" }, { status: "running", attempts: { lt: expect.anything() } }],
      },
      select: { payload: true },
      take: MAX_SUMMARY_JOBS_SCANNED,
    });
    expect(db.checkout.updateMany.mock.calls[0]?.[0]).toEqual({
      where: {
        summaryStatus: "PENDING",
        id: { notIn: ["k1"] },
        AgentRuns: { none: { kind: "SUMMARY", status: { in: ["QUEUED", "RUNNING"] } } },
      },
      data: { summaryStatus: "NONE" },
    });
  });

  it("resets nothing when the summarize jobs read were truncated", async () => {
    db.backgroundJob.findMany.mockResolvedValueOnce(
      Array.from({ length: MAX_SUMMARY_JOBS_SCANNED }, (_, index) => ({
        payload: { checkoutId: `k${index}` },
      })),
    );
    await expect(prismaRunStore.resetOrphanSummaries()).resolves.toBe(0);
    expect(db.checkout.updateMany).not.toHaveBeenCalled();
  });

  it("lets only an existing, unarchived owner run", async () => {
    const future = new Date(Date.now() + 60_000);
    const past = new Date(Date.now() - 60_000);
    db.user.findUnique
      .mockResolvedValueOnce({ banned: false, banExpires: null })
      .mockResolvedValueOnce({ banned: null, banExpires: null })
      .mockResolvedValueOnce({ banned: true, banExpires: null })
      .mockResolvedValueOnce({ banned: true, banExpires: future })
      .mockResolvedValueOnce({ banned: true, banExpires: past })
      .mockResolvedValueOnce(null);
    const results = [];
    for (let index = 0; index < 6; index += 1) results.push(await prismaRunStore.ownerMayRun("u1"));
    expect(results).toEqual([true, true, false, false, true, false]);
    expect(db.user.findUnique.mock.calls[0]?.[0].where).toEqual({ id: "u1" });
  });

  it("checks checkout ownership through the user's packages on its repository", async () => {
    db.checkout.findFirst.mockResolvedValueOnce({ id: "k1" }).mockResolvedValueOnce(null);
    await expect(prismaRunStore.ownsCheckout("u1", "k1", "p1")).resolves.toBe(true);
    expect(db.checkout.findFirst.mock.calls[0]?.[0].where).toEqual({
      id: "k1",
      Repository: { Packages: { some: { ownerId: "u1", id: "p1" } } },
    });
    await expect(prismaRunStore.ownsCheckout("u2", "k1")).resolves.toBe(false);
    expect(db.checkout.findFirst.mock.calls[1]?.[0].where).toEqual({
      id: "k1",
      Repository: { Packages: { some: { ownerId: "u2" } } },
    });
  });

  it("moves the generated summary conditionally and never touches overrides", async () => {
    db.checkout.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await expect(prismaRunStore.markSummaryPending("k1", ["none", "ready"])).resolves.toBe(true);
    // Status only: the previous generated text stays readable meanwhile.
    expect(db.checkout.updateMany.mock.calls[0]?.[0]).toEqual({
      where: { id: "k1", summaryStatus: { in: ["NONE", "READY"] } },
      data: { summaryStatus: "PENDING" },
    });
    await expect(
      prismaRunStore.finishSummary("k1", {
        status: "ready",
        summary: "s",
        model: "m",
        generatedAt: new Date(0),
      }),
    ).resolves.toBe(false);
    expect(db.checkout.updateMany.mock.calls[1]?.[0]).toEqual({
      where: { id: "k1", summaryStatus: "PENDING" },
      data: {
        summaryStatus: "READY",
        summary: "s",
        summaryModel: "m",
        summaryGeneratedAt: new Date(0),
      },
    });
    expect(db.checkoutSummaryOverride.deleteMany).not.toHaveBeenCalled();
    expect(db.checkoutSummaryOverride.updateMany).not.toHaveBeenCalled();

    db.checkout.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(prismaRunStore.markSummaryPending("k1", ["none"])).resolves.toBe(false);
  });

  it("loads only the run owner's override", async () => {
    db.checkoutSummaryOverride.findUnique
      .mockResolvedValueOnce({ body: "Mine" })
      .mockResolvedValueOnce(null);
    await expect(prismaRunStore.loadSummaryOverride("k1", "u1")).resolves.toBe("Mine");
    expect(db.checkoutSummaryOverride.findUnique.mock.calls[0]?.[0]).toEqual({
      where: { checkoutId_userId: { checkoutId: "k1", userId: "u1" } },
      select: { body: true },
    });
    await expect(prismaRunStore.loadSummaryOverride("k1", "u2")).resolves.toBeNull();
  });
});

describe("prismaRunStore: background resolution and the stale sweep", () => {
  it("stores a run failure as JSON and leaves the column alone otherwise", async () => {
    db.agentRun.update.mockResolvedValue({ id: "r1" });
    await prismaRunStore.updateRun("r1", {
      status: "failed",
      stopReason: "resolve-failed",
      failure: { reason: "VERSION_NOT_FOUND", nearestTags: ["v1"] },
    });
    expect(db.agentRun.update.mock.calls[0]?.[0].data).toEqual({
      status: "FAILED",
      stopReason: "resolve-failed",
      failure: { reason: "VERSION_NOT_FOUND", nearestTags: ["v1"] },
    });
    await prismaRunStore.updateRun("r1", { iterations: 2 });
    expect(db.agentRun.update.mock.calls[1]?.[0].data).toEqual({ iterations: 2 });
  });

  it("reads the latest main run's start and a run's question", async () => {
    const startedAt = new Date("2026-11-23T00:00:00Z");
    db.agentRun.findFirst.mockResolvedValue({
      id: "r1",
      status: "FAILED",
      startedAt,
      answer: null,
    });
    await expect(prismaRunStore.latestMainRun("c1")).resolves.toEqual({
      id: "r1",
      status: "failed",
      startedAt,
      answered: false,
    });
    db.agentRun.findFirst.mockResolvedValue({
      id: "r1",
      status: "STOPPED",
      startedAt,
      answer: "partial",
    });
    await expect(prismaRunStore.latestMainRun("c1")).resolves.toMatchObject({ answered: true });
    db.runTurn.findFirst.mockResolvedValue({
      parts: [
        { type: "text", content: "How " },
        { type: "text", content: "do I pad?" },
      ],
    });
    await expect(prismaRunStore.loadRunQuestion("r1")).resolves.toBe("How do I pad?");
    expect(db.runTurn.findFirst.mock.calls[0]?.[0].where).toEqual({
      runId: "r1",
      role: "USER",
      steering: false,
    });
    db.runTurn.findFirst.mockResolvedValue(null);
    await expect(prismaRunStore.loadRunQuestion("r2")).resolves.toBeNull();
  });

  it("creates a retry's run and marks the run it replaces in one transaction", async () => {
    db.agentRun.create.mockReturnValue("create-op" as never);
    db.agentRun.update.mockReturnValue("mark-op" as never);
    db.$transaction.mockResolvedValue([{ id: "r2" }, { id: "r1" }]);
    const base = {
      ownerId: "u1",
      conversationId: "c1",
      parentRunId: null,
      checkoutId: null,
      kind: "main" as const,
      trigger: "web_message" as const,
      status: "queued" as const,
      model: "m",
      focus: null,
      helperIndex: null,
      startedAt: null,
    };
    await expect(prismaRunStore.createRun({ ...base, replacesRunId: "r1" })).resolves.toEqual({
      id: "r2",
    });
    expect(db.$transaction).toHaveBeenCalledWith(["create-op", "mark-op"]);
    expect(db.agentRun.update.mock.calls.at(-1)?.[0]).toMatchObject({
      where: { id: "r1" },
      data: { retriedAt: expect.any(Date) },
    });
    // An ordinary run marks nothing.
    db.agentRun.create.mockResolvedValue({ id: "r3" });
    db.agentRun.update.mockClear();
    await expect(prismaRunStore.createRun(base)).resolves.toEqual({ id: "r3" });
    expect(db.agentRun.update).not.toHaveBeenCalled();
  });

  it("leaves out the run a retry is about to replace, in the query", async () => {
    db.runTurn.findMany.mockResolvedValue([]);
    await prismaRunStore.listHistoryTurns("c1", { excludeRunId: "r9" });
    expect(db.runTurn.findMany.mock.calls.at(-1)?.[0].where.AgentRun).toMatchObject({
      retriedAt: null,
      id: { not: "r9" },
    });
  });

  it("leaves runs that never reached the agent, and attempts a retry replaced, out of the history", async () => {
    db.runTurn.findMany.mockResolvedValue([]);
    await prismaRunStore.listHistoryTurns("c1");
    // In the query itself, so a replaced attempt never takes room under the cap.
    expect(db.runTurn.findMany.mock.calls[0]?.[0].where).toEqual({
      AgentRun: {
        conversationId: "c1",
        kind: "MAIN",
        status: { notIn: ["QUEUED", "RUNNING"] },
        startedAt: { not: null },
        retriedAt: null,
      },
    });
  });

  it("sweeps only old, non-live MAIN and SUMMARY rows, with their leases and ledger capture, in one batch", async () => {
    const cutoff = new Date("2026-11-23T00:00:00Z");
    const at = new Date("2026-11-23T00:05:00Z");
    db.agentRun.findMany.mockResolvedValue([
      { id: "old-1", ownerId: "u", conversationId: "c1", parentRunId: null, kind: "MAIN" },
      { id: "old-2", ownerId: "u", conversationId: null, parentRunId: null, kind: "SUMMARY" },
    ]);
    db.agentRun.updateManyAndReturn.mockResolvedValueOnce([
      {
        id: "old-1",
        ownerId: "u",
        kind: "MAIN",
        status: "INTERRUPTED",
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 0,
        costUsdMicros: 500,
        unpricedCalls: 0,
        finishedAt: at,
        updatedAt: at,
        Conversation: { origin: "WEB", mcpAgentTokenId: null, mcpGrantId: null },
      },
      {
        id: "old-2",
        ownerId: "u",
        kind: "SUMMARY",
        status: "INTERRUPTED",
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        costUsdMicros: 0,
        unpricedCalls: 0,
        finishedAt: at,
        updatedAt: at,
        Conversation: null,
      },
    ]);
    await expect(prismaRunStore.interruptStaleRuns(at, cutoff, ["live-1"])).resolves.toEqual([
      { id: "old-1", ownerId: "u", conversationId: "c1", parentRunId: null, kind: "main" },
      { id: "old-2", ownerId: "u", conversationId: null, parentRunId: null, kind: "summary" },
    ]);
    expect(db.agentRun.findMany.mock.calls[0]?.[0]).toMatchObject({
      where: {
        status: { in: ["QUEUED", "RUNNING"] },
        id: { notIn: ["live-1"] },
        createdAt: { lt: cutoff },
        // Never a helper of a live run.
        OR: [{ kind: { not: "HELPER" } }, { parentRunId: { notIn: ["live-1"] } }],
      },
      take: 500,
    });
    expect(db.checkoutLease.deleteMany).toHaveBeenCalledWith({
      where: { runId: { in: ["old-1", "old-2"] } },
    });
    expect(db.agentRun.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ["old-1", "old-2"] }, status: { in: ["QUEUED", "RUNNING"] } },
        data: expect.objectContaining({
          status: "INTERRUPTED",
          stopReason: "interrupted",
          finishedAt: at,
        }),
      }),
    );
    expect(db.usageLedger.create).toHaveBeenCalledTimes(2);
  });

  it("reports only the runs this sweep closed when some finished meanwhile", async () => {
    const at = new Date("2026-11-23T00:05:00Z");
    db.agentRun.findMany.mockResolvedValueOnce([
      { id: "old-1", ownerId: "u", conversationId: "c1", parentRunId: null, kind: "MAIN" },
      { id: "old-2", ownerId: "u", conversationId: "c2", parentRunId: null, kind: "MAIN" },
    ]);
    db.agentRun.updateManyAndReturn.mockResolvedValueOnce([
      {
        id: "old-2",
        ownerId: "u",
        kind: "MAIN",
        status: "INTERRUPTED",
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        costUsdMicros: 0,
        unpricedCalls: 0,
        finishedAt: at,
        updatedAt: at,
        Conversation: { origin: "WEB", mcpAgentTokenId: null, mcpGrantId: null },
      },
    ]);
    const swept = await prismaRunStore.interruptStaleRuns(at, new Date(), []);
    expect(swept.map((run) => run.id)).toEqual(["old-2"]);
  });

  it("does nothing without stale rows", async () => {
    db.agentRun.findMany.mockResolvedValue([]);
    await expect(prismaRunStore.interruptStaleRuns(new Date(), new Date(), [])).resolves.toEqual(
      [],
    );
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("appends immutable UTC-timestamped deltas without shifting earlier buckets across midnight", async () => {
    const decTime = new Date("2026-12-31T23:59:00.000Z");
    const janTime = new Date("2027-01-01T00:01:00.000Z");
    db.agentRun.update
      .mockResolvedValueOnce({
        id: "r-rollover",
        ownerId: "u1",
        kind: "MAIN",
        status: "RUNNING",
        inputTokens: 1000,
        outputTokens: 200,
        cachedInputTokens: 50,
        costUsdMicros: 2_000,
        unpricedCalls: 0,
        finishedAt: null,
        updatedAt: decTime,
        Conversation: { origin: "MCP", mcpAgentTokenId: "tok-1", mcpGrantId: null },
      })
      .mockResolvedValueOnce({
        id: "r-rollover",
        ownerId: "u1",
        kind: "MAIN",
        status: "COMPLETED",
        inputTokens: 1600,
        outputTokens: 350,
        cachedInputTokens: 50,
        costUsdMicros: 4_500,
        unpricedCalls: 1,
        finishedAt: janTime,
        updatedAt: janTime,
        Conversation: { origin: "MCP", mcpAgentTokenId: "tok-1", mcpGrantId: null },
      });
    db.usageLedger.aggregate
      .mockResolvedValueOnce({
        _count: { _all: 0 },
        _max: { entrySeq: null },
        _sum: {
          inputTokens: null,
          outputTokens: null,
          cachedInputTokens: null,
          costUsdMicros: null,
          unpricedCalls: null,
        },
      })
      .mockResolvedValueOnce({
        _count: { _all: 1 },
        _max: { entrySeq: 0 },
        _sum: {
          inputTokens: 1000,
          outputTokens: 200,
          cachedInputTokens: 50,
          costUsdMicros: 2_000,
          unpricedCalls: 0,
        },
      });

    await prismaRunStore.updateRun("r-rollover", {
      inputTokens: 1000,
      outputTokens: 200,
      cachedInputTokens: 50,
      costUsdMicros: 2_000,
    });
    await prismaRunStore.updateRun("r-rollover", {
      status: "completed",
      inputTokens: 1600,
      outputTokens: 350,
      cachedInputTokens: 50,
      costUsdMicros: 4_500,
      unpricedCalls: 1,
      finishedAt: janTime,
    });

    expect(db.usageLedger.create).toHaveBeenCalledTimes(2);
    expect(db.usageLedger.create.mock.calls[0]?.[0].data).toEqual({
      runId: "r-rollover",
      entrySeq: 0,
      runDelta: 1,
      recordedAt: decTime,
      ownerId: "u1",
      mcpAgentTokenId: "tok-1",
      mcpGrantId: null,
      origin: "MCP",
      kind: "MAIN",
      inputTokens: 1000,
      outputTokens: 200,
      cachedInputTokens: 50,
      costUsdMicros: 2_000,
      unpricedCalls: 0,
    });
    expect(db.usageLedger.create.mock.calls[1]?.[0].data).toEqual({
      runId: "r-rollover",
      entrySeq: 1,
      runDelta: 0,
      recordedAt: janTime,
      ownerId: "u1",
      mcpAgentTokenId: "tok-1",
      mcpGrantId: null,
      origin: "MCP",
      kind: "MAIN",
      inputTokens: 600,
      outputTokens: 150,
      cachedInputTokens: 0,
      costUsdMicros: 2_500,
      unpricedCalls: 1,
    });
  });

  it("preserves ownerId when retrying a concurrent credential FK failure", async () => {
    const finishedAt = new Date("2026-12-06T12:05:00.000Z");
    const row = {
      id: "r-tok-gone",
      ownerId: "u-still-here",
      kind: "MAIN",
      status: "COMPLETED",
      inputTokens: 500,
      outputTokens: 80,
      cachedInputTokens: 0,
      costUsdMicros: 1_200,
      unpricedCalls: 0,
      finishedAt,
      updatedAt: finishedAt,
      Conversation: { origin: "MCP", mcpAgentTokenId: "tok-gone", mcpGrantId: null },
    };
    db.agentRun.update.mockResolvedValue(row);
    db.usageLedger.create
      .mockRejectedValueOnce({ code: "P2003" })
      .mockResolvedValueOnce({ id: "ul-owner-kept" });

    await prismaRunStore.updateRun("r-tok-gone", {
      status: "completed",
      costUsdMicros: 1_200,
      finishedAt,
    });

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(db.usageLedger.create).toHaveBeenCalledTimes(2);
    expect(db.usageLedger.create.mock.calls[1]?.[0].data).toMatchObject({
      runId: "r-tok-gone",
      ownerId: "u-still-here",
      mcpAgentTokenId: null,
      mcpGrantId: null,
      costUsdMicros: 1_200,
    });
  });

  it("falls back to null FKs if owner was also deleted concurrently", async () => {
    const finishedAt = new Date("2026-12-06T12:05:00.000Z");
    const row = {
      id: "r-fk",
      ownerId: "u-gone",
      kind: "SUMMARY",
      status: "COMPLETED",
      inputTokens: 500,
      outputTokens: 80,
      cachedInputTokens: 0,
      costUsdMicros: 1_200,
      unpricedCalls: 0,
      finishedAt,
      updatedAt: finishedAt,
      Conversation: null,
    };
    db.agentRun.update.mockResolvedValue(row);
    db.usageLedger.create
      .mockRejectedValueOnce({ code: "P2003" })
      .mockResolvedValueOnce({ id: "ul-2" });

    await prismaRunStore.updateRun("r-fk", {
      status: "completed",
      costUsdMicros: 1_200,
      finishedAt,
    });

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(db.usageLedger.create).toHaveBeenCalledTimes(2);
    expect(db.usageLedger.create.mock.calls[1]?.[0].data).toMatchObject({
      runId: "r-fk",
      ownerId: null,
      mcpAgentTokenId: null,
      mcpGrantId: null,
      kind: "SUMMARY",
      costUsdMicros: 1_200,
    });
  });

  it("scopes batch recovery FK fallback strictly to the failing run, keeping sibling credentials intact", async () => {
    const at = new Date("2026-12-06T12:15:00.000Z");
    db.agentRun.findMany.mockResolvedValueOnce([
      { id: "r-a", ownerId: "u-a", conversationId: "c-a", parentRunId: null, kind: "MAIN" },
      { id: "r-b", ownerId: "u-b", conversationId: "c-b", parentRunId: null, kind: "MAIN" },
    ]);
    db.agentRun.updateManyAndReturn.mockResolvedValue([
      {
        id: "r-a",
        ownerId: "u-a",
        kind: "MAIN",
        status: "INTERRUPTED",
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        costUsdMicros: 0,
        unpricedCalls: 0,
        finishedAt: at,
        updatedAt: at,
        Conversation: { origin: "MCP", mcpAgentTokenId: "tok-gone", mcpGrantId: null },
      },
      {
        id: "r-b",
        ownerId: "u-b",
        kind: "MAIN",
        status: "INTERRUPTED",
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        costUsdMicros: 0,
        unpricedCalls: 0,
        finishedAt: at,
        updatedAt: at,
        Conversation: { origin: "MCP", mcpAgentTokenId: "tok-valid", mcpGrantId: null },
      },
    ]);
    db.usageLedger.create.mockImplementation(
      async ({ data }: { data: { runId: string; mcpAgentTokenId: string | null } }) => {
        if (data.runId === "r-a" && data.mcpAgentTokenId === "tok-gone") {
          throw { code: "P2003" };
        }
        return { id: `ul-${data.runId}` };
      },
    );

    const swept = await prismaRunStore.interruptStaleRuns(at, new Date("2026-12-06T12:00:00Z"), []);
    expect(swept.map((run) => run.id)).toEqual(["r-a", "r-b"]);
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    // Attempt 1 failed on r-a; attempt 2 retried r-a in owner-only mode and kept r-b's valid token.
    const finalCreates = db.usageLedger.create.mock.calls.slice(-2).map((call) => call[0].data);
    expect(finalCreates).toEqual([
      expect.objectContaining({
        runId: "r-a",
        ownerId: "u-a",
        mcpAgentTokenId: null,
        mcpGrantId: null,
      }),
      expect.objectContaining({
        runId: "r-b",
        ownerId: "u-b",
        mcpAgentTokenId: "tok-valid",
        mcpGrantId: null,
      }),
    ]);
  });
});

describe("partsFromJson", () => {
  it("keeps typed part objects and drops anything else", () => {
    expect(
      partsFromJson([{ type: "text", content: "a" }, "x", null, { content: "no type" }, [1]]),
    ).toEqual([{ type: "text", content: "a" }]);
    expect(partsFromJson({ type: "text" })).toEqual([]);
  });
});
