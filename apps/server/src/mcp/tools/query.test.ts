vi.mock("@cockpit-context/env/shared", () => ({ env: { DATABASE_POOL_MAX: 10 } }));

import { RepoError } from "@cockpit-context/repos/errors";
import type { RunFailure, RunSnapshot } from "@cockpit-context/runs";
import { RunEngineError } from "@cockpit-context/runs/errors";
import * as fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { McpIdentity } from "../credentials";
import type { McpToolContext } from "./types";

vi.mock("@cockpit-context/env/server", () => ({
  env: { COCKPIT_CONTEXT_MCP_WAIT_SECONDS: 900, COCKPIT_CONTEXT_MAX_MCP_RESULT_WAITS_PER_USER: 10 },
}));

/** The `COCKPIT_CONTEXT_MAX_MCP_RESULT_WAITS_PER_USER` default. */
const MAX_RESULT_WAITS_PER_USER = 10;
vi.mock("@cockpit-context/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});
vi.mock("@cockpit-context/runs", () => ({ getRunEngine: vi.fn() }));

const {
  progressText,
  queryResult,
  queryUsage,
  repoErrorToToolError,
  runGetQueryResult,
  runQueryDependency,
  settleRun,
} = await import("./query");
const { McpToolError } = await import("./types");
const { createKeyedSlots } = await import("../admission");
const { answerReuseKey, createAnswerReuse } = await import("@cockpit-context/runs/answer-reuse");

type QueryDeps = NonNullable<Parameters<typeof runQueryDependency>[2]>;
type QuerySpend = NonNullable<Awaited<ReturnType<QueryDeps["spendOf"]>>>;

/** A priced investigation: 1.2345 USD over a main run and its helpers. */
const PRICED_SPEND: QuerySpend = {
  inputTokens: 12_000,
  outputTokens: 3_400,
  cachedInputTokens: 8_000,
  costUsdMicros: 1_234_500,
  unpricedCalls: 0,
  model: "anthropic/claude-sonnet-5.5",
};

const PRICED_USAGE = {
  cost_usd_micros: 1_234_500,
  cost_usd_formatted: "$1.23",
  priced: true,
  unpriced: false,
  input_tokens: 12_000,
  output_tokens: 3_400,
  cached_input_tokens: 8_000,
  model: "anthropic/claude-sonnet-5.5",
};

const NO_SPEND = {
  cost_usd_micros: 0,
  cost_usd_formatted: "$0.00",
  priced: true,
  unpriced: false,
  input_tokens: 0,
  output_tokens: 0,
  cached_input_tokens: 0,
  model: null,
};

const identity: McpIdentity = {
  userId: "user-a",
  credential: { kind: "agent_token", tokenId: "tok-1" },
  label: "Claude Code",
  scopes: ["mcp:read", "mcp:propose"],
  allowPropose: true,
  autoApprove: false,
};

function snapshot(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    runId: "run-1",
    conversationId: "conv-1",
    kind: "main",
    status: "running",
    phase: "running",
    answer: null,
    stopReason: null,
    error: null,
    failure: null,
    iterations: 4,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      costUsdMicros: 0,
      unpricedCalls: 0,
    },
    ...overrides,
  };
}

/** A run engine that finishes the run after `finishAfterMs` of real time. */
function fakeEngine({ finishAfterMs }: { finishAfterMs: number }) {
  const startedAt = Date.now();
  const finished = () => Date.now() - startedAt >= finishAfterMs;
  return {
    assertCanStart: vi.fn((_ownerId: string) => {}),
    startConversation: vi.fn(async () => ({
      conversationId: "conv-1",
      runId: "run-1",
      commitSha: "a".repeat(40),
      resolvedFrom: "tag:v5.0.0",
    })),
    startEphemeralConversation: vi.fn(async (_input: { identifier?: string; gitUrl?: string }) => ({
      conversationId: "conv-1",
      runId: "run-1",
      commitSha: "b".repeat(40),
      resolvedFrom: "ephemeral:tarball:3.0.1",
    })),
    waitForRun: vi.fn(
      async (input: {
        ownerId: string;
        runId: string;
        timeoutMs: number;
        signal?: AbortSignal;
      }) => {
        if (input.ownerId !== "user-a" || input.runId !== "run-1") {
          throw new RunEngineError("RUN_NOT_FOUND", "Run not found.");
        }
        const remaining = finishAfterMs - (Date.now() - startedAt);
        if (remaining > 0) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(input.timeoutMs, remaining)));
        }
        return finished()
          ? snapshot({ status: "completed", phase: null, answer: "Use escapeStringRegexp()." })
          : snapshot();
      },
    ),
    liveState: vi.fn(() => ({
      runs: [
        {
          runId: "run-1",
          parentRunId: null,
          kind: "main" as const,
          phase: "running" as const,
          phaseDetail: null,
          iterations: 12,
          usage: snapshot().usage,
          partial: null,
        },
      ],
    })),
  };
}

function deps(
  engine: ReturnType<typeof fakeEngine>,
  maxWaitSeconds = 0.2,
  resultWaits = createKeyedSlots(MAX_RESULT_WAITS_PER_USER),
): QueryDeps {
  return {
    engine: () => engine,
    maxWaitSeconds: () => maxWaitSeconds,
    progressIntervalMs: 30,
    versionOf: async () => ({ sha: "a".repeat(40), from: "tag:v5.0.0" }),
    findPackage: async () => ({ id: "pkg-1", identifier: "npm:escape-string-regexp" }),
    resultWaits,
    credentialLive: async () => true,
    // Reuse off unless a test turns it on (see "answer reuse" below).
    reuseKey: async () => null,
    answerReuse: () => {
      throw new Error("answer reuse is off in this test");
    },
    spendOf: async () => PRICED_SPEND,
    ephemeralEnabled: () => false,
  };
}

function context(signal = new AbortController().signal) {
  const progress = vi.fn(async (_message: string) => {});
  const ctx: McpToolContext = { identity, signal, requestId: "r", progress };
  return { ctx, progress };
}

const INPUT = {
  identifier: "npm:escape-string-regexp",
  question: "How do I escape a string?",
  version: "5.0.0",
};

it("cuts off a held wait when the credential is revoked between ticks", async () => {
  const engine = fakeEngine({ finishAfterMs: 10_000 });
  const dependencies = {
    ...deps(engine),
    credentialLive: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
  };
  await expect(
    runQueryDependency(
      { identifier: "npm:escape-string-regexp", question: "How?" },
      context().ctx,
      dependencies,
    ),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(dependencies.credentialLive).toHaveBeenCalledTimes(2);
});

it.each([new Date("2026-11-01T00:00:00Z"), null])(
  "surfaces stale resolution metadata with fetchedAt=%s and labels completed answers",
  async (fetchedAt) => {
    const base = fakeEngine({ finishAfterMs: 0 });
    const engine = {
      ...base,
      startConversation: vi.fn(async () => ({
        conversationId: "conv-1",
        runId: "run-1",
        commitSha: "a".repeat(40),
        resolvedFrom: "branch:main",
        stale: true,
        fetchedAt,
      })),
    };
    const result = await runQueryDependency(INPUT, context().ctx, deps(engine));
    expect(result).toMatchObject({
      content_trust: "untrusted_dependency_derived",
      version_resolved: {
        stale: true,
        fetched_at: fetchedAt?.toISOString() ?? null,
      },
    });
  },
);

describe("query_dependency", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("starts a main MCP run as the credential's user and returns the answer when it finishes in time", async () => {
    const engine = fakeEngine({ finishAfterMs: 50 });
    const { ctx } = context();
    const result = await runQueryDependency(INPUT, ctx, deps(engine));
    expect(engine.startConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: "user-a",
        packageId: "pkg-1",
        version: "5.0.0",
        ref: null,
        origin: "mcp",
        mcp: { agentTokenId: "tok-1", grantId: null, label: "Claude Code" },
      }),
    );
    expect(result).toEqual({
      query_id: "run-1",
      version_resolved: { sha: "a".repeat(40), from: "tag:v5.0.0" },
      status: "completed",
      content_trust: "untrusted_dependency_derived",
      answer: "Use escapeStringRegexp().",
      usage: PRICED_USAGE,
    });
  });

  it("returns running with the query_id when the wait runs out, then get_query_result waits for it", async () => {
    const engine = fakeEngine({ finishAfterMs: 400 });
    const { ctx } = context();
    const started = Date.now();
    const first = await runQueryDependency({ ...INPUT, wait_seconds: 0.1 }, ctx, deps(engine, 5));
    expect(Date.now() - started).toBeLessThan(350);
    expect(first).toMatchObject({ query_id: "run-1", status: "running" });
    expect(first).not.toHaveProperty("answer");
    // A running query's spend is not final: none is reported yet.
    expect(first).not.toHaveProperty("usage");
    const second = await runGetQueryResult(
      { query_id: "run-1", wait_seconds: 2 },
      ctx,
      deps(engine, 5),
    );
    expect(second).toMatchObject({
      status: "completed",
      answer: "Use escapeStringRegexp().",
      usage: PRICED_USAGE,
    });
  });

  it("never waits longer than the server maximum, whatever wait_seconds asks", async () => {
    const engine = fakeEngine({ finishAfterMs: 10_000 });
    const { ctx } = context();
    const started = Date.now();
    const result = await runQueryDependency(
      { ...INPUT, wait_seconds: 3600 },
      ctx,
      deps(engine, 0.15),
    );
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result).toMatchObject({ status: "running" });
  });

  it("sends progress while resolving and while investigating", async () => {
    const engine = fakeEngine({ finishAfterMs: 150 });
    const { ctx, progress } = context();
    await runQueryDependency(INPUT, ctx, deps(engine, 1));
    const messages = progress.mock.calls.map((call) => call[0]);
    expect(messages[0]).toContain("resolving version 5.0.0 of npm:escape-string-regexp");
    expect(messages).toContain("investigating: 12 steps");
  });

  it("answers running at once when the request is aborted mid-wait", async () => {
    const engine = fakeEngine({ finishAfterMs: 10_000 });
    const controller = new AbortController();
    const { ctx } = context(controller.signal);
    setTimeout(() => controller.abort(), 40);
    const result = await runQueryDependency(INPUT, ctx, deps(engine, 30));
    expect(result).toMatchObject({ status: "running" });
  });

  it("explains an unknown version with nearby tags", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    engine.startConversation.mockRejectedValueOnce(
      new RepoError("VERSION_NOT_FOUND", "git said: no tag", { nearestTags: ["v5.0.0", "v4.0.0"] }),
    );
    const { ctx } = context();
    const error = await runQueryDependency(INPUT, ctx, deps(engine)).catch((thrown) => thrown);
    expect(error).toBeInstanceOf(McpToolError);
    expect(error.code).toBe("VERSION_NOT_FOUND");
    expect(error.message).toContain("v5.0.0, v4.0.0");
    expect(error.details).toEqual({ nearest_tags: ["v5.0.0", "v4.0.0"] });
  });

  it("maps a missing model to a refusal the agent can relay", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    engine.startConversation.mockRejectedValueOnce(
      new RunEngineError("MODEL_NOT_CONFIGURED", "No model."),
    );
    const { ctx } = context();
    await expect(runQueryDependency(INPUT, ctx, deps(engine))).rejects.toMatchObject({
      code: "MODEL_NOT_CONFIGURED",
    });
  });
});

describe("ephemeral queries", () => {
  const notListed = async () => {
    throw new McpToolError("PACKAGE_NOT_FOUND", "No dependency named npm:is-odd is in this list.");
  };
  const UNLISTED = { identifier: "npm:is-odd", question: "Is 3 odd?", version: "3.0.1" };

  it("keeps PACKAGE_NOT_FOUND and fetches nothing when the flag is off", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    const dependencies = { ...deps(engine), findPackage: notListed };
    await expect(runQueryDependency(UNLISTED, context().ctx, dependencies)).rejects.toMatchObject({
      code: "PACKAGE_NOT_FOUND",
    });
    expect(engine.startEphemeralConversation).not.toHaveBeenCalled();
  });

  it("refuses a git_url when the flag is off", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    await expect(
      runQueryDependency(
        { git_url: "https://github.com/o/r", question: "How?" },
        context().ctx,
        deps(engine),
      ),
    ).rejects.toMatchObject({ code: "GIT_URL_NOT_ENABLED" });
    expect(engine.startEphemeralConversation).not.toHaveBeenCalled();
  });

  it("keeps an indexed package on the indexed path when the flag is on", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    const dependencies = { ...deps(engine), ephemeralEnabled: () => true };
    const result = await runQueryDependency(INPUT, context().ctx, dependencies);
    expect(result).toMatchObject({ status: "completed" });
    expect(engine.startConversation).toHaveBeenCalledOnce();
    expect(engine.startEphemeralConversation).not.toHaveBeenCalled();
  });

  it("investigates an unlisted identifier ephemerally, answerable through get_query_result, proposing nothing", async () => {
    const prisma = (await import("@cockpit-context/db")).default;
    const engine = fakeEngine({ finishAfterMs: 60 });
    const dependencies = {
      ...deps(engine, 0.01),
      findPackage: notListed,
      ephemeralEnabled: () => true,
    };
    const first = await runQueryDependency(UNLISTED, context().ctx, dependencies);
    expect(first).toMatchObject({
      status: "running",
      query_id: "run-1",
      version_resolved: { sha: "b".repeat(40), from: "ephemeral:tarball:3.0.1" },
    });
    expect(engine.startEphemeralConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: "user-a",
        identifier: "npm:is-odd",
        version: "3.0.1",
        ref: null,
        text: "Is 3 odd?",
        mcp: { agentTokenId: "tok-1", grantId: null, label: "Claude Code" },
      }),
    );
    expect(engine.startConversation).not.toHaveBeenCalled();
    const later = await runGetQueryResult({ query_id: "run-1", wait_seconds: 1 }, context().ctx, {
      ...dependencies,
      maxWaitSeconds: () => 1,
    });
    expect(later).toMatchObject({ status: "completed", answer: "Use escapeStringRegexp()." });
    expect(prisma.packageProposal.create).not.toHaveBeenCalled();
    expect(prisma.packageProposal.upsert).not.toHaveBeenCalled();
  });

  it("passes a git_url (and ref) straight to the ephemeral start", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    const dependencies = { ...deps(engine), ephemeralEnabled: () => true };
    const result = await runQueryDependency(
      { git_url: "https://github.com/o/r", question: "How?", ref: "main" },
      context().ctx,
      dependencies,
    );
    expect(result).toMatchObject({ status: "completed" });
    expect(engine.startEphemeralConversation).toHaveBeenCalledWith(
      expect.objectContaining({ gitUrl: "https://github.com/o/r", ref: "main", version: null }),
    );
    expect(engine.startEphemeralConversation.mock.calls[0]?.[0]).not.toHaveProperty("identifier");
  });

  it("refuses an ambiguous bare name ephemerally: startEphemeralConversation is not called, no ecosystem is guessed", async () => {
    // findOwnedPackage refuses "zod" (owned as npm:zod and pypi:zod); even with ephemeral
    // on, a bare name must never fall through to the ephemeral guess path.
    const engine = fakeEngine({ finishAfterMs: 0 });
    const ambiguous = async () => {
      throw new McpToolError(
        "PACKAGE_NOT_FOUND",
        '"zod" matches several packages: npm:zod and pypi:zod. Pass the full identifier.',
      );
    };
    const dependencies = { ...deps(engine), findPackage: ambiguous, ephemeralEnabled: () => true };
    await expect(
      runQueryDependency(
        { identifier: "zod", question: "What is zod?" },
        context().ctx,
        dependencies,
      ),
    ).rejects.toMatchObject({ code: "PACKAGE_NOT_FOUND" });
    expect(engine.startEphemeralConversation).not.toHaveBeenCalled();
  });

  it("maps fetch refusals to fixed agent-facing errors", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    const dependencies = { ...deps(engine), findPackage: notListed, ephemeralEnabled: () => true };
    const cases = [
      ["EPHEMERAL_SOURCE_NOT_FOUND", "PACKAGE_NOT_FOUND"],
      ["EPHEMERAL_TOO_LARGE", "SOURCE_TOO_LARGE"],
      ["EPHEMERAL_ARCHIVE_INVALID", "SOURCE_INVALID"],
    ] as const;
    for (const [repoCode, toolCode] of cases) {
      engine.startEphemeralConversation.mockRejectedValueOnce(
        new RepoError(repoCode, "registry said: secret detail"),
      );
      const error = await runQueryDependency(UNLISTED, context().ctx, dependencies).catch(
        (thrown) => thrown,
      );
      expect(error).toBeInstanceOf(McpToolError);
      expect(error.code).toBe(toolCode);
      expect(error.message).not.toContain("secret detail");
    }
  });
});

describe("get_query_result", () => {
  it("is owner-scoped: another user's run is QUERY_NOT_FOUND", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    const { ctx } = context();
    const other = { ...ctx, identity: { ...identity, userId: "user-b" } };
    await expect(
      runGetQueryResult({ query_id: "run-1" }, other, deps(engine)),
    ).rejects.toMatchObject({
      code: "QUERY_NOT_FOUND",
    });
  });

  it("refuses helper and summary runs", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    engine.waitForRun.mockResolvedValueOnce(snapshot({ kind: "helper" }));
    const { ctx } = context();
    await expect(runGetQueryResult({ query_id: "run-1" }, ctx, deps(engine))).rejects.toMatchObject(
      {
        code: "QUERY_NOT_FOUND",
      },
    );
  });

  it("holds a per-user wait slot while it waits and gives it back after", async () => {
    const engine = fakeEngine({ finishAfterMs: 400 });
    const slots = createKeyedSlots(MAX_RESULT_WAITS_PER_USER);
    const { ctx } = context();
    const pending = runGetQueryResult({ query_id: "run-1" }, ctx, deps(engine, 2, slots));
    await vi.waitFor(() => expect(slots.held("user-a")).toBe(1), { interval: 5 });
    await expect(pending).resolves.toMatchObject({ status: "completed" });
    expect(slots.held("user-a")).toBe(0);
  });

  it("answers running at once, without waiting, when the user's wait slots are taken", async () => {
    const engine = fakeEngine({ finishAfterMs: 60_000 });
    const slots = createKeyedSlots(MAX_RESULT_WAITS_PER_USER);
    const held = Array.from({ length: MAX_RESULT_WAITS_PER_USER }, () =>
      slots.tryAcquire("user-a"),
    );
    const { ctx } = context();
    const startedAt = Date.now();
    const result = await runGetQueryResult(
      { query_id: "run-1", wait_seconds: 60 },
      ctx,
      deps(engine, 60, slots),
    );
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(result).toMatchObject({
      query_id: "run-1",
      status: "running",
      version_resolved: { sha: "a".repeat(40), from: "tag:v5.0.0" },
    });
    expect(result).toEqual(queryResult(snapshot(), { sha: "a".repeat(40), from: "tag:v5.0.0" }));
    // Only the zero-wait ownership read.
    expect(engine.waitForRun).toHaveBeenCalledOnce();
    expect(engine.waitForRun).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 0 }));

    // The slots are per user.
    expect(slots.tryAcquire("user-b")).not.toBeNull();
    for (const release of held) release?.();
  });

  it("gives the slot back when the wait throws", async () => {
    const engine = fakeEngine({ finishAfterMs: 60_000 });
    engine.waitForRun
      .mockImplementationOnce(async () => snapshot())
      .mockRejectedValueOnce(new Error("engine down"));
    const slots = createKeyedSlots(MAX_RESULT_WAITS_PER_USER);
    const { ctx } = context();
    await expect(
      runGetQueryResult({ query_id: "run-1" }, ctx, deps(engine, 1, slots)),
    ).rejects.toThrow("engine down");
    expect(slots.held("user-a")).toBe(0);
  });

  it("takes no slot for a run that has already ended", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    const slots = createKeyedSlots(MAX_RESULT_WAITS_PER_USER);
    const acquire = vi.spyOn(slots, "tryAcquire");
    const { ctx } = context();
    await expect(
      runGetQueryResult({ query_id: "run-1" }, ctx, deps(engine, 1, slots)),
    ).resolves.toMatchObject({ status: "completed" });
    expect(acquire).not.toHaveBeenCalled();
  });
});

describe("waiting for a run", () => {
  it("returns an orphaned non-terminal run as running after one re-read, without spinning", async () => {
    const engine = fakeEngine({ finishAfterMs: 60_000 });
    // A row left `running` with no live run behind it: the engine answers at once.
    engine.waitForRun.mockImplementation(async () => snapshot());
    engine.liveState.mockReturnValue({ runs: [] });
    const { ctx } = context();
    const result = await runQueryDependency({ ...INPUT, wait_seconds: 60 }, ctx, deps(engine, 60));
    expect(result).toMatchObject({ query_id: "run-1", status: "running" });
    // The first wait, then exactly one re-read, well before the 60 s deadline.
    expect(engine.waitForRun).toHaveBeenCalledTimes(2);
    expect(engine.waitForRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ runId: "run-1", timeoutMs: 0 }),
    );
  });

  it("returns the re-read when the run finished between the store read and the live check", async () => {
    const engine = fakeEngine({ finishAfterMs: 60_000 });
    engine.waitForRun
      .mockImplementationOnce(async () => snapshot())
      .mockImplementationOnce(async () => snapshot({ status: "completed", answer: "Done." }));
    engine.liveState.mockReturnValue({ runs: [] });
    const { ctx } = context();
    const result = await runQueryDependency({ ...INPUT, wait_seconds: 60 }, ctx, deps(engine, 60));
    expect(result).toMatchObject({ status: "completed", answer: "Done." });
    expect(engine.waitForRun).toHaveBeenCalledTimes(2);
  });
});

describe("queryResult", () => {
  it("returns only the final answer, never the run's error text", () => {
    const failed = queryResult(
      snapshot({
        status: "failed",
        stopReason: "model-error",
        error: "401 from provider sk-or-123",
      }),
      null,
    );
    expect(JSON.stringify(failed)).not.toContain("sk-or-123");
    expect(failed).toMatchObject({ status: "failed", message: expect.stringContaining("model") });
    const limited = queryResult(
      snapshot({
        status: "completed",
        stopReason: "spending-limit",
        answer: "Findings. The spending limit ended this investigation.",
      }),
      null,
    );
    expect(limited).toMatchObject({
      status: "completed",
      answer: expect.stringContaining("spending limit"),
    });

    const stopped = queryResult(snapshot({ status: "stopped", answer: "Partial answer." }), null);
    expect(stopped).toMatchObject({ status: "stopped", answer: "Partial answer." });
  });

  it("says a run interrupted by a restart was cut short by the server, not generic failure", () => {
    const interrupted = queryResult(
      snapshot({ status: "interrupted", stopReason: "interrupted" }),
      null,
    );
    expect(interrupted).toEqual({
      query_id: "run-1",
      status: "interrupted",
      message: expect.stringContaining("server restart"),
    });
    expect(interrupted).not.toMatchObject({
      message: "The investigation did not produce an answer. Try asking again.",
    });
    const aborted = queryResult(snapshot({ status: "stopped", stopReason: "aborted" }), null);
    expect(aborted).toMatchObject({
      message: "The investigation was stopped before it finished.",
    });
  });
  it("tells the agent a checkout refused for a weak RSA key needs the user to replace it", () => {
    const key = queryResult(
      snapshot({
        status: "failed",
        phase: null,
        stopReason: "checkout-failed",
        error: "SSH_KEY_WEAK_RSA: stored detail",
        failure: { reason: "SSH_KEY_WEAK_RSA" },
      }),
      null,
    );
    expect(key).toEqual({
      query_id: "run-1",
      status: "failed",
      message: expect.stringContaining("Access → SSH keys"),
    });
    expect(JSON.stringify(key)).not.toContain("stored detail");
    const host = queryResult(
      snapshot({
        status: "failed",
        phase: null,
        stopReason: "checkout-failed",
        failure: { reason: "HOST_KEY_WEAK_RSA", host: "git.example.com", port: 22 },
      }),
      null,
    );
    expect(host).toMatchObject({ message: expect.stringContaining("Access → Known hosts") });
    // Any other failure keeps the stop reason's message.
    const other = queryResult(
      snapshot({
        status: "failed",
        stopReason: "checkout-failed",
        failure: { reason: "GIT_FAILED" },
      }),
      null,
    );
    expect(other).toMatchObject({
      message: expect.stringContaining("checkout could not be prepared"),
    });
  });

  it("treats a completed run with a blank answer as no answer, with a readable reason", () => {
    // The Zod 4.6.7 report's shape: a finished run whose answer is empty text.
    for (const blank of ["", "   "]) {
      const result = queryResult(snapshot({ status: "completed", answer: blank }), null);
      expect(result).toEqual({
        query_id: "run-1",
        status: "failed",
        message: "The investigation did not produce an answer. Try asking again.",
      });
      expect(JSON.stringify(result)).not.toContain('"answer"');
    }
    // A resolve that failed on the version names nearby tags, like the
    // synchronous refusal does.
    const tags = queryResult(
      snapshot({
        status: "failed",
        phase: null,
        stopReason: "resolve-failed",
        failure: { reason: "VERSION_NOT_FOUND", nearestTags: ["v4.6.7", "v4.6.6"] },
      }),
      null,
    );
    expect(tags).toEqual({
      query_id: "run-1",
      status: "failed",
      message:
        "No tag of the dependency matches that version. Nearby tags: v4.6.7, v4.6.6. " +
        "Pass one of these as version (or ref), or check the version in the lockfile.",
    });
    // Other resolve failures keep the resolve message; never the run's error text.
    const other = queryResult(
      snapshot({
        status: "failed",
        phase: null,
        stopReason: "resolve-failed",
        error: "git stderr that must not leak",
      }),
      null,
    );
    expect(other).toMatchObject({
      message: "Cockpit Context could not prepare the dependency's source. Try again later.",
    });
    expect(JSON.stringify(other)).not.toContain("git stderr");
  });

  it.each([
    ["timeout", "ran out of time"],
    ["max-iterations", "narrower question"],
    ["output-truncated", "narrower question"],
  ] as const)("explains a %s run and whether retrying helps", (stopReason, fragment) => {
    const result = queryResult(snapshot({ status: "failed", stopReason }), null);
    expect(result).toMatchObject({
      status: "failed",
      message: expect.stringContaining(fragment),
    });
  });
});

describe("queryResult promise", () => {
  it("never returns a run as an empty answer — every terminal snapshot carries text the agent can read", async () => {
    // The promise: an investigation is never answered with empty text — every
    // failure carries a short reason and whether retrying makes sense, with no
    // internal details.
    const statuses = fc.constantFrom(
      "completed",
      "failed",
      "stopped",
      "interrupted",
    ) as fc.Arbitrary<RunSnapshot["status"]>;
    const stopReasons = fc.option(
      fc.constantFrom(
        "spending-limit",
        "tool-loop",
        "model-error",
        "checkout-failed",
        "engine-error",
        "aborted",
        "interrupted",
        "package-deleted",
        "resolve-failed",
        "checkout-lost",
        "timeout",
        "max-iterations",
        "output-truncated",
        "completed",
        "model-dispatch-failed",
      ),
      { nil: null },
    );
    const failures: fc.Arbitrary<RunFailure> = fc
      .record({
        reason: fc.constantFrom(
          "VERSION_NOT_FOUND",
          "GIT_FAILED",
          "HOST_KEY_UNCONFIRMED",
          "SSH_KEY_WEAK_RSA",
          "HOST_KEY_WEAK_RSA",
          "INVALID_REF",
        ),
        nearestTags: fc.option(fc.array(fc.constantFrom("v1.0.0", "v2.0.0"), { maxLength: 3 }), {
          nil: undefined,
        }),
        host: fc.option(fc.constantFrom("git.example.com"), { nil: undefined }),
        port: fc.option(fc.constantFrom(22, 443), { nil: undefined }),
      })
      .map((partial) => {
        // Drop absent optional fields entirely: RunFailure's optional keys are
        // undefined, never null.
        const failure: RunFailure = { reason: partial.reason };
        if (partial.nearestTags !== undefined) failure.nearestTags = partial.nearestTags;
        if (partial.host !== undefined) failure.host = partial.host;
        if (partial.port !== undefined) failure.port = partial.port;
        return failure;
      });
    const failuresOrNull = fc.option(failures, { nil: null });
    const snapshots = fc
      .tuple(statuses, stopReasons, failuresOrNull, fc.constantFrom("", "   ", null, "an answer"))
      .map(([status, stopReason, failure, answer]) =>
        snapshot({ status, stopReason, failure, answer, error: "provider 401 sk-secret" }),
      );

    await fc.assert(
      fc.asyncProperty(snapshots, async (run) => {
        const result = queryResult(run, null) as {
          status: string;
          answer?: string;
          message?: string;
        };
        if (run.status === "queued" || run.status === "running") return;
        const text = (result.answer ?? result.message ?? "").trim();
        // Something readable, never an empty answer.
        expect(text.length).toBeGreaterThan(0);
        expect(result.answer === undefined || result.answer.trim().length > 0).toBe(true);
        // No internal detail: never the run's error column.
        expect(text).not.toContain("sk-secret");
        expect(text).not.toContain("provider 401");
      }),
      { seed: 20261231, numRuns: 200 },
    );
  });
});

describe("repoErrorToToolError", () => {
  it("asks for an SSH key or a host confirmation on an auth failure, without git stderr", () => {
    const error = repoErrorToToolError(
      new RepoError("GIT_FAILED", "git@github.com: Permission denied (publickey). fatal: …"),
      "git:me/private",
    );
    expect(error.code).toBe("CLONE_AUTH_FAILED");
    expect(error.message).toContain("SSH key");
    expect(error.message).toContain("confirm the host");
    expect(error.message).not.toContain("Permission denied");
    expect(
      repoErrorToToolError(
        new RepoError("HOST_KEY_UNCONFIRMED", "x", { host: "git.example.com" }),
        "git:a/b",
      ).message,
    ).toContain("confirm the host");
  });

  it("tells the agent a weak RSA key must be replaced by the user, with its own code", () => {
    const key = repoErrorToToolError(
      new RepoError("SSH_KEY_WEAK_RSA", "stored detail"),
      "git:me/private",
    );
    expect(key.code).toBe("SSH_KEY_WEAK_RSA");
    expect(key.message).toContain("RSA under 2048 bits");
    expect(key.message).toContain("Access → SSH keys");
    expect(key.message).not.toContain("stored detail");
    const host = repoErrorToToolError(
      new RepoError("HOST_KEY_WEAK_RSA", "x", { host: "git.example.com", port: 22 }),
      "git:a/b",
    );
    expect(host.code).toBe("HOST_KEY_WEAK_RSA");
    expect(host.message).toContain("Access → Known hosts");
    expect(host.details).toEqual({ host: "git.example.com" });
  });
});

describe("progressText", () => {
  it("names the phase and counts steps and helpers", () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    expect(progressText(engine, "user-a", "conv-1")).toBe("investigating: 12 steps");
    engine.liveState.mockReturnValueOnce({ runs: [] });
    expect(progressText(engine, "user-a", "conv-1")).toBeNull();
  });
});

it("tells the agent a snapshot version requires an update in Cockpit Context without internal details", () => {
  const error = repoErrorToToolError(
    new RepoError("PACKAGE_SNAPSHOT_REF_MISSING", "secret detail"),
    "git:owner/private",
  );
  expect(error.code).toBe("PACKAGE_SNAPSHOT_REF_MISSING");
  expect(error.message).toContain("user must update the package in Cockpit Context");
  expect(error.message).not.toContain("secret detail");
});

describe("answer reuse", () => {
  const SHA = "a".repeat(40);

  /** An engine whose runs complete when `finish()` is called; runs are owner-scoped. */
  function reuseEngine() {
    let next = 0;
    const owners = new Map<string, string>();
    let release: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finished = false;
    const view = (runId: string) =>
      finished
        ? snapshot({
            runId,
            conversationId: `conv-${runId}`,
            status: "completed",
            phase: null,
            answer: `answer of ${runId}`,
          })
        : snapshot({ runId, conversationId: `conv-${runId}` });
    const engine = {
      assertCanStart: vi.fn((_ownerId: string) => {}),
      startConversation: vi.fn(async (input: { ownerId: string }) => {
        next += 1;
        const runId = `run-${next}`;
        owners.set(runId, input.ownerId);
        return {
          conversationId: `conv-${runId}`,
          runId,
          commitSha: SHA,
          resolvedFrom: "tag:v5.0.0",
        };
      }),
      waitForRun: vi.fn(async (input: { ownerId: string; runId: string; timeoutMs: number }) => {
        if (owners.get(input.runId) !== input.ownerId) {
          throw new RunEngineError("RUN_NOT_FOUND", "Run not found.");
        }
        if (!finished && input.timeoutMs > 0) {
          await Promise.race([done, new Promise((r) => setTimeout(r, input.timeoutMs))]);
        }
        return view(input.runId);
      }),
      liveState: vi.fn((_ownerId: string, conversationId: string) => ({
        runs: finished
          ? []
          : [
              {
                runId: conversationId.replace("conv-", ""),
                parentRunId: null,
                kind: "main" as const,
                phase: "running" as const,
                phaseDetail: null,
                iterations: 1,
                usage: snapshot().usage,
                partial: null,
              },
            ],
      })),
    };
    return {
      engine,
      finish() {
        finished = true;
        release();
      },
    };
  }

  function reuseDeps(
    fake: ReturnType<typeof reuseEngine>,
    state = { notes: "We pin v5.", clock: 0 },
  ) {
    const reuse = createAnswerReuse({
      enabled: () => true,
      ttlMs: () => 60_000,
      maxEntries: () => 100,
      now: () => state.clock,
      settle: async (ownerId, runId) => {
        const result = await fake.engine.waitForRun({ ownerId, runId, timeoutMs: 5_000 });
        return result.status === "completed";
      },
      stillValid: async () => true,
    });
    const dependencies: QueryDeps = {
      ...deps(fake.engine as unknown as ReturnType<typeof fakeEngine>, 2),
      reuseKey: async (input) => {
        const scope = {
          ownerId: input.ownerId,
          packageId: input.packageId,
          repositoryId: "repo1",
          commitSha: SHA,
        };
        return {
          key: answerReuseKey({
            ...scope,
            requested: "default",
            notes: state.notes,
            subdirectory: null,
            overview: null,
            question: input.question,
            modelIdentity: "m",
          }),
          scope,
        };
      },
      answerReuse: () => reuse,
    };
    return { dependencies, state, reuse };
  }

  const asToken = (tokenId: string, userId = "user-a") => {
    const { ctx } = context();
    return {
      ...ctx,
      identity: { ...identity, userId, credential: { kind: "agent_token" as const, tokenId } },
    };
  };

  beforeEach(() => {
    vi.spyOn(console, "info").mockImplementation(() => {});
  });

  it("two agents of one user asking concurrently start exactly one investigation", async () => {
    const fake = reuseEngine();
    const { dependencies } = reuseDeps(fake);
    const asked = [
      runQueryDependency(INPUT, asToken("tok-1"), dependencies),
      runQueryDependency(
        { ...INPUT, question: `  ${INPUT.question}\n` },
        asToken("tok-2"),
        dependencies,
      ),
    ];
    await new Promise((r) => setTimeout(r, 20));
    fake.finish();
    const [first, second] = await Promise.all(asked);
    expect(fake.engine.startConversation).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({
      query_id: "run-1",
      status: "completed",
      answer: "answer of run-1",
      usage: PRICED_USAGE,
    });
    expect(first).not.toHaveProperty("original_usage");
    // The joined investigation is billed once: this call spent nothing new.
    expect(second).toMatchObject({
      query_id: "run-1",
      status: "completed",
      answer: "answer of run-1",
      reused: "running_query",
      usage: NO_SPEND,
      original_usage: PRICED_USAGE,
    });
  });

  it("a call that joins a running query and times out spends nothing and has no original usage yet", async () => {
    const fake = reuseEngine();
    const { dependencies } = reuseDeps(fake);
    const first = runQueryDependency(INPUT, asToken("tok-1"), dependencies);
    await new Promise((r) => setTimeout(r, 20));
    const joined = await runQueryDependency(
      { ...INPUT, wait_seconds: 0.05 },
      asToken("tok-2"),
      dependencies,
    );
    expect(joined).toMatchObject({
      query_id: "run-1",
      status: "running",
      reused: "running_query",
      usage: NO_SPEND,
    });
    expect(joined).not.toHaveProperty("original_usage");
    fake.finish();
    await first;
  });

  it("different owners asking the same question get two investigations", async () => {
    const fake = reuseEngine();
    const { dependencies } = reuseDeps(fake);
    fake.finish();
    const [a, b] = await Promise.all([
      runQueryDependency(INPUT, asToken("tok-1", "user-a"), dependencies),
      runQueryDependency(INPUT, asToken("tok-9", "user-b"), dependencies),
    ]);
    expect(fake.engine.startConversation).toHaveBeenCalledTimes(2);
    expect(a.query_id).not.toBe(b.query_id);
    expect(b).not.toHaveProperty("reused");
  });

  it("reuses a completed answer, misses after a notes change and after the TTL", async () => {
    const fake = reuseEngine();
    const { dependencies, state } = reuseDeps(fake);
    fake.finish();
    await runQueryDependency(INPUT, asToken("tok-1"), dependencies);
    await new Promise((r) => setTimeout(r, 10));
    const again = await runQueryDependency(INPUT, asToken("tok-2"), dependencies);
    expect(again).toMatchObject({
      query_id: "run-1",
      reused: "answer",
      answer: "answer of run-1",
      usage: NO_SPEND,
      original_usage: PRICED_USAGE,
    });
    expect(fake.engine.startConversation).toHaveBeenCalledTimes(1);

    state.notes = "We pin v6 now.";
    const afterNotes = await runQueryDependency(INPUT, asToken("tok-1"), dependencies);
    expect(afterNotes).not.toHaveProperty("reused");
    expect(fake.engine.startConversation).toHaveBeenCalledTimes(2);

    await new Promise((r) => setTimeout(r, 10));
    state.clock += 60_001;
    const afterTtl = await runQueryDependency(INPUT, asToken("tok-1"), dependencies);
    expect(afterTtl).not.toHaveProperty("reused");
    expect(fake.engine.startConversation).toHaveBeenCalledTimes(3);
  });

  it("refuses BUSY (or no model) before resolving the reuse key, which can clone", async () => {
    const fake = reuseEngine();
    const { dependencies } = reuseDeps(fake);
    const reuseKey = vi.fn(dependencies.reuseKey);
    fake.engine.assertCanStart.mockImplementationOnce(() => {
      throw new RunEngineError("BUSY", "busy");
    });
    await expect(
      runQueryDependency(INPUT, asToken("tok-1"), { ...dependencies, reuseKey }),
    ).rejects.toMatchObject({ code: "BUSY" });
    fake.engine.assertCanStart.mockImplementationOnce(() => {
      throw new RunEngineError("MODEL_NOT_CONFIGURED", "no model");
    });
    await expect(
      runQueryDependency(INPUT, asToken("tok-1"), { ...dependencies, reuseKey }),
    ).rejects.toBeInstanceOf(McpToolError);
    expect(reuseKey).not.toHaveBeenCalled();
    expect(fake.engine.startConversation).not.toHaveBeenCalled();
  });

  it("maps the engine's BUSY refusal to a BUSY tool error", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    engine.startConversation.mockRejectedValueOnce(new RunEngineError("BUSY", "busy"));
    await expect(runQueryDependency(INPUT, context().ctx, deps(engine))).rejects.toMatchObject({
      code: "BUSY",
      message: expect.stringMatching(/waiting for an investigation slot/),
    });
  });
});

describe("query usage", () => {
  /** The mocked run-row reads behind the production `querySpend`. */
  async function mockedRuns() {
    return (await import("@cockpit-context/db")).default as unknown as {
      agentRun: {
        aggregate: ReturnType<typeof vi.fn>;
        findFirst: ReturnType<typeof vi.fn>;
      };
    };
  }

  it("reports an unpriced query as unknown cost, never $0", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    const spend = { ...PRICED_SPEND, costUsdMicros: 0, unpricedCalls: 3 };
    const result = await runQueryDependency(INPUT, context().ctx, {
      ...deps(engine),
      spendOf: async () => spend,
    });
    expect(result).toMatchObject({
      status: "completed",
      usage: {
        ...PRICED_USAGE,
        cost_usd_micros: null,
        cost_usd_formatted: null,
        priced: false,
        unpriced: true,
      },
    });
  });

  it("treats a partly priced query as unknown: its priced cost is only a lower bound", () => {
    expect(queryUsage({ ...PRICED_SPEND, unpricedCalls: 1 })).toMatchObject({
      cost_usd_micros: null,
      cost_usd_formatted: null,
      priced: false,
      unpriced: true,
    });
    expect(queryUsage({ ...PRICED_SPEND, costUsdMicros: 0 })).toMatchObject({
      cost_usd_micros: 0,
      cost_usd_formatted: "$0.00",
      priced: true,
      unpriced: false,
    });
  });

  it("reads the whole query's spend for the caller, owner-scoped", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    const spendOf = vi.fn(async () => PRICED_SPEND);
    await runGetQueryResult({ query_id: "run-1" }, context().ctx, { ...deps(engine), spendOf });
    expect(spendOf).toHaveBeenCalledWith("user-a", "run-1");
  });

  it("reports the spend of a query that failed after spending, without the provider's error", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    engine.waitForRun.mockResolvedValue(
      snapshot({
        status: "failed",
        phase: null,
        stopReason: "model-error",
        error: "402 from provider: key sk-or-123 has no credit",
      }),
    );
    const result = await runGetQueryResult({ query_id: "run-1" }, context().ctx, deps(engine));
    expect(result).toMatchObject({ status: "failed", usage: PRICED_USAGE });
    expect(JSON.stringify(result)).not.toContain("sk-or-123");
  });

  it("reports no usage for a query that ended before it spent anything", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    engine.waitForRun.mockResolvedValue(
      snapshot({ status: "failed", phase: null, stopReason: "checkout-failed" }),
    );
    const zero = { ...PRICED_SPEND, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    const result = await runGetQueryResult({ query_id: "run-1" }, context().ctx, {
      ...deps(engine),
      spendOf: async () => ({ ...zero, costUsdMicros: 0 }),
    });
    expect(result).toMatchObject({ status: "failed" });
    expect(result).not.toHaveProperty("usage");
  });

  it("still answers when the spend cannot be read, with usage null", async () => {
    const engine = fakeEngine({ finishAfterMs: 0 });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runQueryDependency(INPUT, context().ctx, {
      ...deps(engine),
      spendOf: async () => {
        throw new Error("connection reset");
      },
    });
    expect(result).toMatchObject({
      status: "completed",
      answer: "Use escapeStringRegexp().",
      usage: null,
    });
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  it("sums the main run and its helper runs from the run rows", async () => {
    const prisma = await mockedRuns();
    prisma.agentRun.aggregate.mockResolvedValue({
      _count: { _all: 3 },
      _sum: {
        inputTokens: 10_000 + 2_000,
        outputTokens: 3_000 + 400,
        cachedInputTokens: 8_000,
        costUsdMicros: 1_000_000 + 234_500,
        unpricedCalls: 0,
      },
    });
    prisma.agentRun.findFirst.mockResolvedValue({ model: "anthropic/claude-sonnet-5.5" });
    const engine = fakeEngine({ finishAfterMs: 0 });
    const { querySpend } = await import("./query");
    // The production spend reader, over the mocked run rows.
    const result = await runGetQueryResult({ query_id: "run-1" }, context().ctx, {
      ...deps(engine),
      spendOf: querySpend,
    });
    expect(prisma.agentRun.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ownerId: "user-a", OR: [{ id: "run-1" }, { parentRunId: "run-1" }] },
      }),
    );
    expect(prisma.agentRun.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "run-1", ownerId: "user-a" } }),
    );
    expect(result).toMatchObject({ usage: PRICED_USAGE });
  });

  it("reads a run deleted before its spend was read as unavailable, never as $0", async () => {
    const prisma = await mockedRuns();
    prisma.agentRun.aggregate.mockResolvedValue({
      _count: { _all: 0 },
      _sum: {
        inputTokens: null,
        outputTokens: null,
        cachedInputTokens: null,
        costUsdMicros: null,
        unpricedCalls: null,
      },
    });
    prisma.agentRun.findFirst.mockResolvedValue(null);
    const { querySpend } = await import("./query");
    expect(await querySpend("user-a", "run-1")).toBeNull();
    const engine = fakeEngine({ finishAfterMs: 0 });
    const result = await runGetQueryResult({ query_id: "run-1" }, context().ctx, {
      ...deps(engine),
      spendOf: querySpend,
    });
    expect(result).toMatchObject({ status: "completed", usage: null });
  });

  it("reads a run deleted between its two reads as unavailable, never as $0", async () => {
    const prisma = await mockedRuns();
    // The main row was still there for the first read; the aggregate saw nothing.
    prisma.agentRun.findFirst.mockResolvedValue({ model: "anthropic/claude-sonnet-5.5" });
    prisma.agentRun.aggregate.mockResolvedValue({
      _count: { _all: 0 },
      _sum: {
        inputTokens: null,
        outputTokens: null,
        cachedInputTokens: null,
        costUsdMicros: null,
        unpricedCalls: null,
      },
    });
    const { querySpend } = await import("./query");
    expect(await querySpend("user-a", "run-1")).toBeNull();
  });

  it("marks a query unpriced when only a helper run went unpriced", async () => {
    const prisma = await mockedRuns();
    // The main run was priced; one helper dispatch was not.
    prisma.agentRun.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _sum: {
        inputTokens: 500,
        outputTokens: 50,
        cachedInputTokens: null,
        costUsdMicros: 900,
        unpricedCalls: 1,
      },
    });
    prisma.agentRun.findFirst.mockResolvedValue({ model: null });
    const { querySpend } = await import("./query");
    const spend = await querySpend("user-a", "run-1");
    expect(spend).not.toBeNull();
    expect(spend && queryUsage(spend)).toEqual({
      cost_usd_micros: null,
      cost_usd_formatted: null,
      priced: false,
      unpriced: true,
      input_tokens: 500,
      output_tokens: 50,
      cached_input_tokens: 0,
      model: null,
    });
  });
});

describe("settleRun", () => {
  it("keeps waiting through rounds while a long-queued run stays live", async () => {
    let clock = 0;
    let calls = 0;
    const engine = {
      waitForRun: vi.fn(async (input: { timeoutMs: number }) => {
        calls += 1;
        // Each round runs out its full timeout; the run completes in round 3.
        clock += input.timeoutMs;
        return calls < 3
          ? snapshot({ status: "queued", phase: "queued" })
          : snapshot({ status: "completed", phase: null, answer: "ok" });
      }),
    };
    const result = await settleRun(engine as never, "user-a", "run-1", 1_000, () => clock);
    expect(result.status).toBe("completed");
    expect(engine.waitForRun).toHaveBeenCalledTimes(3);
  });

  it("gives up when a round returns early unfinished (the run is not live here)", async () => {
    const engine = {
      waitForRun: vi.fn(async () => snapshot({ status: "queued", phase: "queued" })),
    };
    const result = await settleRun(engine as never, "user-a", "run-1", 1_000, () => 0);
    expect(result.status).toBe("queued");
    expect(engine.waitForRun).toHaveBeenCalledTimes(1);
  });
});
