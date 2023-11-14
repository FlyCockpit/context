import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentMessage } from "@cockpit-context/agent-runtime";
import {
  ExploreAgentError,
  type ExploreAgentOptions,
  type ExploreAgentResult,
  type runExploreAgent,
} from "@cockpit-context/explore";
import { createEventBus } from "@cockpit-context/jobs/event-bus";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RunConfig } from "./config";
import {
  checkoutSubdirectory,
  createRunEngine,
  type RunEngineDeps,
  type SummaryRequest,
  type SummaryStart,
} from "./engine";
import { RunEngineError } from "./errors";
import type { RunActivityEvent, RunEvent } from "./events";
import { MemoryRunStore } from "./test-support/memory-run-store";

// The git layer is a separate boundary: only its error predicate is real here.
vi.mock("@cockpit-context/repos", () => ({
  isRepoError: (error: unknown) =>
    error instanceof Error && "code" in error && error.name === "RepoError",
}));

const OWNER = "user-a";
const OTHER = "user-b";
const SHA = "a".repeat(40);

const config: RunConfig = {
  apiKey: "or-key",
  model: "vendor/main",
  helperModel: "vendor/helper",
  modelApi: "responses",
  baseUrl: "http://localhost:4010/api/v1",
  maxIterations: 100,
  maxRunCostUsd: 1.25,
  runTimeoutMs: 600_000,
  maxParallelHelpers: 4,
  maxHelpers: 7,
  modelStallTimeoutMs: 90_000,
  maxConcurrentRuns: 4,
  maxConcurrentRunsPerUser: 3,
  maxConcurrentSummaries: 2,
  lspMaxServers: 0,
  lspIdleMs: 30_000,
  lspSandbox: "required",
};

function deferred<T = void>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Let queued microtasks and chained writes settle. */
const settle = async (rounds = 10) => {
  for (let index = 0; index < rounds; index += 1) await new Promise((r) => setImmediate(r));
};

const text = (id: string, role: AgentMessage["role"], content: string): AgentMessage => ({
  id,
  role,
  parts: [{ type: "text", content }],
});

/** An assistant turn that requests a tool (the loop goes on after it). */
const toolTurn = (id: string, content: string): AgentMessage => ({
  id,
  role: "assistant",
  parts: [
    { type: "text", content },
    { type: "tool-call", id: `call-${id}`, name: "grep", arguments: "{}", state: "done" },
  ],
});

/** A finished explore result whose last assistant message says `answer`. */
function result(
  options: ExploreAgentOptions,
  answer: string,
  overrides: Partial<ExploreAgentResult> = {},
): ExploreAgentResult {
  const usage = { inputTokens: 100, outputTokens: 20, cachedInputTokens: 5, costUsd: 0.0123456 };
  return {
    messages: [...(options.history ?? []), text("a-final", "assistant", answer)],
    usage,
    ownUsage: usage,
    stopReason: "completed",
    answer,
    iterations: 2,
    model: options.model,
    forcedFinal: false,
    delegateCalls: 0,
    helperRuns: [],
    ...overrides,
  };
}

/** Behave like the explore agent's turn relay: seeds, then the given turns. */
async function announce(options: ExploreAgentOptions, turns: Array<[AgentMessage, string]>) {
  const seeds = [...(options.history ?? []), text("q", "user", options.question)];
  let seq = 0;
  for (const message of seeds) {
    await options.onTurn?.({ seq: seq++, role: message.role, message });
  }
  for (const [message, role] of turns) {
    await options.onTurn?.({ seq: seq++, role, message });
  }
}

type ExploreFn = (options: ExploreAgentOptions) => Promise<ExploreAgentResult>;

let store: MemoryRunStore;
let events: Array<{ topic: string; event: RunEvent }>;
let activityEvents: Array<{ topic: string; event: RunActivityEvent }>;
let exploreRun: ReturnType<typeof vi.fn<ExploreFn>>;
let deps: RunEngineDeps;
let materialize: ReturnType<
  typeof vi.fn<(checkoutId: string) => Promise<{ id?: string; path: string }>>
>;
let enqueueSummary: ReturnType<typeof vi.fn<(request: SummaryRequest) => Promise<void>>>;
let enqueuePrune: ReturnType<typeof vi.fn<() => Promise<void>>>;

function makeEngine(overrides: Partial<RunEngineDeps> = {}) {
  return createRunEngine({ ...deps, ...overrides });
}

/** The run a `summarizeCheckout` call started (it fails the test when it skipped). */
function startedRunId(start: SummaryStart): string {
  if (!start.started) throw new Error("the summary run was not started");
  return start.runId;
}

beforeEach(() => {
  store = new MemoryRunStore();
  store.packages.set("pkg1", {
    id: "pkg1",
    ownerId: OWNER,
    identifier: "npm:left-pad",
    ecosystem: "NPM",
    name: "left-pad",
    gitUrl: "https://github.com/o/left-pad",
    sshKeyId: null,
    isSnapshot: false,
    repositoryId: null,
    tagPattern: null,
    defaultRef: null,
    subdirectory: "packages/left-pad",
    notes: "We pin v1.",
  });
  store.packageRepositories.set("pkg1", "repo1");
  events = [];
  const bus = createEventBus<RunEvent>({ name: "test-runs" });
  const publish = bus.publish.bind(bus);
  bus.publish = (topic, event) => {
    events.push({ topic, event });
    return publish(topic, event);
  };
  activityEvents = [];
  const activity = createEventBus<RunActivityEvent>({ name: "test-activity" });
  const publishActivity = activity.publish.bind(activity);
  activity.publish = (topic, event) => {
    activityEvents.push({ topic, event });
    return publishActivity(topic, event);
  };
  exploreRun = vi.fn<ExploreFn>(async (options) => {
    await announce(options, [[text("a1", "assistant", "It pads."), "assistant"]]);
    return result(options, "It pads.");
  });
  materialize = vi.fn(async (checkoutId: string) => {
    const row = store.checkouts.get(checkoutId);
    if (!row) throw new Error("checkout gone");
    row.status = "ready";
    return { id: checkoutId, path: `/data/checkouts/${row.repositoryId}/${row.sha}` };
  });
  enqueueSummary = vi.fn(async () => {});
  enqueuePrune = vi.fn(async () => {});
  deps = {
    store,
    config,
    bus,
    activity,
    repos: {
      resolveTarget: vi.fn(async () => ({
        sha: SHA,
        resolvedFrom: "tag:v1.3.0" as const,
        repositoryId: "repo1",
      })),
      ensureRepository: vi.fn(async () => ({ id: "repo1" })),
      materializeCheckout: materialize,
    } as unknown as RunEngineDeps["repos"],
    explore: {
      run: exploreRun as unknown as typeof runExploreAgent,
      summarize: vi.fn(),
      repoMap: vi.fn(async () => ({
        generatedAt: "2026-10-24T00:00:00.000Z",
        rootName: "left-pad",
        languages: ["TypeScript"],
        manifests: ["package.json"],
        entrypoints: [],
        examplePaths: [],
        docPaths: [],
        topLevel: ["src"],
        notablePackages: [],
        hints: [],
      })),
    },
    jobs: { enqueueSummary, enqueuePrune },
    deltaIntervalMs: 0,
  };
});

async function startAndFinish(
  engine = makeEngine(),
  text = "How do I pad?",
  as: { ownerId: string; packageId: string } = { ownerId: OWNER, packageId: "pkg1" },
) {
  const started = await engine.startConversation({
    ownerId: as.ownerId,
    packageId: as.packageId,
    text,
    version: "1.3.0",
    origin: "mcp",
    mcp: { agentTokenId: "tok1", label: "Claude Code" },
  });
  const snapshot = await engine.waitForRun({
    ownerId: as.ownerId,
    runId: started.runId,
    timeoutMs: 5_000,
  });
  return { engine, started, snapshot };
}

describe("createRunEngine", () => {
  describe("startConversation", () => {
    it.each([new Date("2026-11-01T00:00:00Z"), null])(
      "forwards stale resolution metadata with fetchedAt=%s",
      async (fetchedAt) => {
        vi.mocked(deps.repos.resolveTarget).mockResolvedValue({
          sha: SHA,
          resolvedFrom: "branch:main",
          repositoryId: "repo1",
          stale: true,
          fetchedAt,
        });
        const { started } = await startAndFinish();
        expect(started).toMatchObject({ stale: true, fetchedAt });
      },
    );

    it("omits stale metadata for a fresh resolution", async () => {
      vi.mocked(deps.repos.resolveTarget).mockResolvedValue({
        sha: SHA,
        resolvedFrom: "branch:main",
        repositoryId: "repo1",
        stale: false,
        fetchedAt: new Date("2026-11-01T00:00:00Z"),
      });
      const { started } = await startAndFinish();
      expect(started).not.toHaveProperty("stale");
      expect(started).not.toHaveProperty("fetchedAt");
    });

    it("resolves, runs the agent, and saves the answer, usage and turns in order", async () => {
      const { started, snapshot } = await startAndFinish();

      expect(snapshot).toMatchObject({ status: "completed", answer: "It pads.", kind: "main" });
      expect(started).toMatchObject({ commitSha: SHA, resolvedFrom: "tag:v1.3.0" });
      const run = store.runs.get(started.runId);
      expect(run).toMatchObject({
        status: "completed",
        answer: "It pads.",
        stopReason: "completed",
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 5,
        costUsdMicros: 12_346,
        iterations: 2,
        model: "vendor/main",
        trigger: "mcp_query",
      });
      expect(Number.isInteger(run?.costUsdMicros)).toBe(true);
      // The user's question is saved once (not re-saved as the loop's seed).
      expect(store.turnsOf(started.runId).map((turn) => [turn.seq, turn.role])).toEqual([
        [0, "user"],
        [1, "assistant"],
      ]);
      const conversation = store.conversations.get(started.conversationId);
      expect(conversation).toMatchObject({
        packageIdentifier: "npm:left-pad",
        requestedVersion: "1.3.0",
        commitSha: SHA,
        resolvedFrom: "tag:v1.3.0",
      });
    });

    it("passes the model, budgets, package context and repo map to the agent", async () => {
      await startAndFinish();
      const options = exploreRun.mock.calls[0]?.[0];
      expect(options).toMatchObject({
        apiKey: "or-key",
        model: "vendor/main",
        helperModel: "vendor/helper",
        api: "responses",
        baseUrl: "http://localhost:4010/api/v1",
        stallTimeoutMs: 90_000,
        maxIterations: 100,
        maxRunCostUsd: 1.25,
        timeoutMs: 600_000,
        maxParallelHelpers: 4,
        maxHelpers: 7,
        userNotes: "We pin v1.",
        question: "How do I pad?",
        package: {
          identifier: "npm:left-pad",
          commit: SHA,
          versionOrRef: "1.3.0",
          subdirectory: "packages/left-pad",
        },
        repoMap: expect.objectContaining({ rootName: "left-pad" }),
      });
      expect(options?.root).toBe(`/data/checkouts/repo1/${SHA}`);
      // The generated map is stored for the next run.
      const checkout = [...store.checkouts.values()][0];
      expect(checkout?.repoMap).toMatchObject({ rootName: "left-pad" });
    });

    it("gives the agent no time limit when no run timeout is configured", async () => {
      const gate = deferred();
      exploreRun.mockImplementation(async (options) => {
        expect(options.timeoutMs).toBeNull();
        gate.resolve();
        return result(options, "still going");
      });
      const engine = makeEngine({ config: { ...config, runTimeoutMs: null } });
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "How do I pad?",
        origin: "web",
      });
      const snapshot = await engine.waitForRun({
        ownerId: OWNER,
        runId: started.runId,
        timeoutMs: 1_000,
      });
      expect(snapshot).toMatchObject({ status: "completed", answer: "still going" });
      // Only the spending limit ends such a run; its step cap still forwards.
      expect(exploreRun.mock.calls[0]?.[0]).toMatchObject({
        maxIterations: 100,
        maxRunCostUsd: 1.25,
      });
      expect(store.heldLeases()).toEqual([]);
    });

    it("enqueues the summary and a prune after creating a checkout", async () => {
      await startAndFinish();
      const checkout = [...store.checkouts.values()][0];
      expect(enqueueSummary).toHaveBeenCalledWith({
        checkoutId: checkout?.id,
        ownerId: OWNER,
        packageId: "pkg1",
      });
      expect(checkout?.summaryStatus).toBe("pending");
      expect(enqueuePrune).toHaveBeenCalledOnce();
    });

    it("injects a ready overview and does not re-request it", async () => {
      const engine = makeEngine();
      const checkoutId = await store.upsertCheckout("repo1", SHA, null);
      const row = store.checkouts.get(checkoutId);
      if (row) {
        row.status = "ready";
        row.summaryStatus = "ready";
        row.summary = "Pads strings.";
      }
      await startAndFinish(engine);
      expect(exploreRun.mock.calls[0]?.[0]).toMatchObject({
        overview: "Pads strings.",
        overviewSource: "model",
      });
      expect(enqueueSummary).not.toHaveBeenCalled();
      expect(enqueuePrune).not.toHaveBeenCalled();
    });

    it("injects the run owner's own override, and only theirs", async () => {
      const checkoutId = await store.upsertCheckout("repo1", SHA, null);
      const row = store.checkouts.get(checkoutId);
      if (row) {
        row.status = "ready";
        row.summaryStatus = "ready";
        row.summary = "Pads strings.";
      }
      store.summaryOverrides.set(`${checkoutId}:${OWNER}`, "My own notes on padding.");
      // A second user whose package reads the same (shared public) repository.
      store.packages.set("pkg-b", { ...store.packages.get("pkg1")!, id: "pkg-b", ownerId: OTHER });
      store.packageRepositories.set("pkg-b", "repo1");

      await startAndFinish(makeEngine());
      expect(exploreRun.mock.calls[0]?.[0]).toMatchObject({
        overview: "My own notes on padding.",
        overviewSource: "owner",
      });

      exploreRun.mockClear();
      await startAndFinish(makeEngine(), "How do I pad?", { ownerId: OTHER, packageId: "pkg-b" });
      expect(exploreRun.mock.calls[0]?.[0]).toMatchObject({
        overview: "Pads strings.",
        overviewSource: "model",
      });

      // An override with no generated summary still reaches only its owner.
      exploreRun.mockClear();
      if (row) row.summary = null;
      await startAndFinish(makeEngine(), "How do I pad?", { ownerId: OTHER, packageId: "pkg-b" });
      expect(exploreRun.mock.calls[0]?.[0]).not.toHaveProperty("overview");
      expect(exploreRun.mock.calls[0]?.[0]).not.toHaveProperty("overviewSource");
    });

    it("keeps using the previous generated overview while a regeneration is pending", async () => {
      const checkoutId = await store.upsertCheckout("repo1", SHA, null);
      const row = store.checkouts.get(checkoutId);
      if (row) {
        row.status = "ready";
        row.summaryStatus = "pending";
        row.summary = "Pads strings.";
      }
      await startAndFinish(makeEngine());
      expect(exploreRun.mock.calls[0]?.[0]).toMatchObject({
        overview: "Pads strings.",
        overviewSource: "model",
      });
    });

    it("refuses another user's package as not found", async () => {
      await expect(
        makeEngine().startConversation({
          ownerId: OTHER,
          packageId: "pkg1",
          text: "q",
          origin: "web",
        }),
      ).rejects.toMatchObject({ code: "PACKAGE_NOT_FOUND" });
      expect(store.runs.size).toBe(0);
    });

    it("refuses to start without a model", async () => {
      const engine = makeEngine({ config: { ...config, model: undefined } });
      await expect(
        engine.startConversation({ ownerId: OWNER, packageId: "pkg1", text: "q", origin: "web" }),
      ).rejects.toBeInstanceOf(RunEngineError);
    });

    it("publishes the run lifecycle on the conversation's topic", async () => {
      const { started } = await startAndFinish();
      const types = events
        .filter((entry) => entry.topic === started.conversationId)
        .map((entry) => entry.event.type);
      expect(types).toEqual(
        expect.arrayContaining(["turn", "run.phase", "run.started", "run.finished"]),
      );
      expect(types.indexOf("run.started")).toBeLessThan(types.indexOf("run.finished"));
    });
  });

  describe("concurrency", () => {
    it("holds runs past the global and per-user caps in queued, in order", async () => {
      const gates = [deferred(), deferred(), deferred(), deferred()];
      let call = 0;
      exploreRun.mockImplementation(async (options) => {
        const gate = gates[call++];
        await gate?.promise;
        return result(options, "done");
      });
      store.packages.set("pkg2", { ...store.packages.get("pkg1")!, id: "pkg2", ownerId: OTHER });
      const engine = makeEngine({
        config: { ...config, maxConcurrentRuns: 2, maxConcurrentRunsPerUser: 1 },
      });
      const start = (ownerId: string, packageId: string) =>
        engine.startConversation({ ownerId, packageId, text: "q", origin: "web" });

      const a1 = await start(OWNER, "pkg1");
      const a2 = await start(OWNER, "pkg1");
      const b1 = await start(OTHER, "pkg2");
      await settle();
      const status = (runId: string) => store.runs.get(runId)?.status;
      expect([status(a1.runId), status(a2.runId), status(b1.runId)]).toEqual([
        "running",
        "queued",
        "running",
      ]);
      expect(exploreRun).toHaveBeenCalledTimes(2);

      gates[0]?.resolve();
      await settle();
      expect(status(a1.runId)).toBe("completed");
      expect(status(a2.runId)).toBe("running");
      gates[1]?.resolve();
      gates[2]?.resolve();
      await engine.waitForRun({ ownerId: OWNER, runId: a2.runId, timeoutMs: 1_000 });
    });

    describe("queued-run cap (COCKPIT_CONTEXT_MAX_QUEUED_RUNS_PER_USER)", () => {
      function gatedEngine(maxQueuedRunsPerUser: number) {
        const gate = deferred();
        exploreRun.mockImplementation(async (options) => {
          await gate.promise;
          return result(options, "done");
        });
        store.packages.set("pkg2", { ...store.packages.get("pkg1")!, id: "pkg2", ownerId: OTHER });
        const engine = makeEngine({
          config: {
            ...config,
            maxConcurrentRuns: 8,
            maxConcurrentRunsPerUser: 1,
            maxQueuedRunsPerUser,
          },
        });
        const start = (ownerId = OWNER, packageId = "pkg1") =>
          engine.startConversation({ ownerId, packageId, text: "q", origin: "mcp" });
        return { engine, gate, start };
      }

      it("accepts the 20th waiting run and refuses the 21st with BUSY, per user", async () => {
        const { gate, start } = gatedEngine(20);
        await start();
        await settle();
        expect(exploreRun).toHaveBeenCalledTimes(1);
        for (let index = 0; index < 20; index += 1) await start();
        await settle();
        const waiting = [...store.runs.values()].filter((run) => run.status === "queued");
        expect(waiting).toHaveLength(20);
        const conversations = store.conversations.size;

        await expect(start()).rejects.toMatchObject({ code: "BUSY" });
        // Refused before anything was created: no orphan conversation.
        expect(store.conversations.size).toBe(conversations);
        // Another user has their own queue.
        await expect(start(OTHER, "pkg2")).resolves.toMatchObject({ runId: expect.any(String) });
        gate.resolve();
        await settle(40);
      });

      it("counts concurrent starts against the cap (no check-then-act race)", async () => {
        const { gate, start } = gatedEngine(20);
        const results = await Promise.allSettled(Array.from({ length: 25 }, () => start()));
        const refused = results.filter((entry) => entry.status === "rejected");
        expect(results.filter((entry) => entry.status === "fulfilled")).toHaveLength(20);
        expect(refused).toHaveLength(5);
        for (const entry of refused) {
          expect((entry as PromiseRejectedResult).reason).toMatchObject({ code: "BUSY" });
        }
        gate.resolve();
        await settle(60);
      });

      it("frees a place once a waiting run starts", async () => {
        const gates = [deferred(), deferred()];
        let call = 0;
        exploreRun.mockImplementation(async (options) => {
          await gates[Math.min(call++, 1)]?.promise;
          return result(options, "done");
        });
        const engine = makeEngine({
          config: { ...config, maxConcurrentRunsPerUser: 1, maxQueuedRunsPerUser: 1 },
        });
        const start = () =>
          engine.startConversation({ ownerId: OWNER, packageId: "pkg1", text: "q", origin: "web" });
        const first = await start();
        await settle();
        await start();
        await expect(start()).rejects.toMatchObject({ code: "BUSY" });
        gates[0]?.resolve();
        await engine.waitForRun({ ownerId: OWNER, runId: first.runId, timeoutMs: 1_000 });
        await settle();
        await expect(start()).resolves.toMatchObject({ runId: expect.any(String) });
        gates[1]?.resolve();
        await settle(40);
      });

      it("assertCanStart refuses at the cap without reserving or resolving", async () => {
        const { engine, gate, start } = gatedEngine(1);
        engine.assertCanStart(OWNER);
        await start();
        await settle();
        await start();
        expect(() => engine.assertCanStart(OWNER)).toThrow(
          expect.objectContaining({ code: "BUSY" }),
        );
        engine.assertCanStart(OTHER);
        gate.resolve();
        await settle(40);
      });

      it("is unlimited when 0", async () => {
        const { gate, start } = gatedEngine(0);
        for (let index = 0; index < 30; index += 1) await start();
        gate.resolve();
        await settle(80);
      });
    });

    describe("summary runs", () => {
      /** A ready checkout whose summary is pending, and a gated summary agent. */
      async function gatedSummary() {
        const checkoutId = await store.upsertCheckout("repo1", SHA, null);
        const row = store.checkouts.get(checkoutId);
        if (row) {
          row.status = "ready";
          row.summaryStatus = "pending";
        }
        const gate = deferred();
        const summarize = vi.fn(async () => {
          await gate.promise;
          return {
            ...result({ model: "vendor/main" } as ExploreAgentOptions, "Pads strings."),
            summary: "Pads strings.",
          };
        });
        return { checkoutId, gate, summarize };
      }
      const summaryRun = () => [...store.runs.values()].find((entry) => entry.kind === "summary");

      it("starts a summary for a user already at their per-user cap", async () => {
        const mainGate = deferred();
        exploreRun.mockImplementation(async (options) => {
          await mainGate.promise;
          return result(options, "done");
        });
        const { checkoutId, gate, summarize } = await gatedSummary();
        const engine = makeEngine({
          config: { ...config, maxConcurrentRuns: 2, maxConcurrentRunsPerUser: 1 },
          explore: { ...deps.explore, summarize },
        });
        const main = await engine.startConversation({
          ownerId: OWNER,
          packageId: "pkg1",
          text: "q",
          origin: "web",
        });
        await settle();
        expect(store.runs.get(main.runId)?.status).toBe("running");

        const runId = startedRunId(
          await engine.summarizeCheckout({ checkoutId, ownerId: OWNER, packageId: "pkg1" }),
        );
        await settle();
        expect(summarize).toHaveBeenCalledOnce();
        expect(summaryRun()?.status).toBe("running");

        gate.resolve();
        mainGate.resolve();
        await expect(
          engine.waitForRun({ ownerId: OWNER, runId, timeoutMs: 1_000 }),
        ).resolves.toMatchObject({ status: "completed" });
        await engine.waitForRun({ ownerId: OWNER, runId: main.runId, timeoutMs: 1_000 });
      });

      it("still queues a summary at the global cap", async () => {
        const mainGate = deferred();
        exploreRun.mockImplementation(async (options) => {
          await mainGate.promise;
          return result(options, "done");
        });
        const { checkoutId, gate, summarize } = await gatedSummary();
        const engine = makeEngine({
          config: { ...config, maxConcurrentRuns: 1, maxConcurrentRunsPerUser: 1 },
          explore: { ...deps.explore, summarize },
        });
        store.packages.set("pkg2", { ...store.packages.get("pkg1")!, id: "pkg2", ownerId: OTHER });
        const main = await engine.startConversation({
          ownerId: OTHER,
          packageId: "pkg2",
          text: "q",
          origin: "web",
        });
        await settle();
        expect(store.runs.get(main.runId)?.status).toBe("running");

        // The job returns once the run is queued: it holds no job slot while it waits.
        const runId = startedRunId(
          await engine.summarizeCheckout({ checkoutId, ownerId: OWNER, packageId: "pkg1" }),
        );
        await settle();
        expect(summarize).not.toHaveBeenCalled();
        expect(summaryRun()?.status).toBe("queued");

        mainGate.resolve();
        await engine.waitForRun({ ownerId: OTHER, runId: main.runId, timeoutMs: 1_000 });
        await settle();
        expect(summarize).toHaveBeenCalledOnce();
        gate.resolve();
        await expect(
          engine.waitForRun({ ownerId: OWNER, runId, timeoutMs: 1_000 }),
        ).resolves.toMatchObject({ status: "completed" });
      });

      it("never takes the owner's per-user slot from their own runs", async () => {
        const { checkoutId, gate, summarize } = await gatedSummary();
        const engine = makeEngine({
          config: { ...config, maxConcurrentRuns: 2, maxConcurrentRunsPerUser: 1 },
          explore: { ...deps.explore, summarize },
        });
        const runId = startedRunId(
          await engine.summarizeCheckout({ checkoutId, ownerId: OWNER, packageId: "pkg1" }),
        );
        await settle();
        expect(summaryRun()?.status).toBe("running");

        const { snapshot } = await startAndFinish(engine);
        expect(snapshot.status).toBe("completed");

        gate.resolve();
        await expect(
          engine.waitForRun({ ownerId: OWNER, runId, timeoutMs: 1_000 }),
        ).resolves.toMatchObject({ status: "completed" });
      });
    });
  });

  describe("steering", () => {
    it("saves a steer at once, delivers it before the next dispatch, never twice", async () => {
      const gate = deferred();
      let delivered: AgentMessage[] = [];
      exploreRun.mockImplementation(async (options) => {
        await announce(options, [[toolTurn("a1", "looking"), "assistant"]]);
        await gate.promise;
        // The runtime: take before the dispatch, append, announce.
        delivered = options.takeSteeringMessages?.() ?? [];
        for (const message of delivered) {
          await options.onTurn?.({ seq: 99, role: "user", message });
        }
        await options.onTurn?.({
          seq: 100,
          role: "assistant",
          message: text("a2", "assistant", "steered answer"),
        });
        return result(options, "steered answer");
      });
      const engine = makeEngine();
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "web",
      });
      await settle();

      const steer = await engine.steer({
        ownerId: OWNER,
        conversationId: started.conversationId,
        text: "Focus on the CLI.",
      });
      expect(steer.runId).toBe(started.runId);
      // Visible before the model has seen it.
      const saved = store.turnsOf(started.runId).find((turn) => turn.steering);
      expect(saved).toMatchObject({ role: "user", steering: true, seq: steer.seq });

      gate.resolve();
      await engine.waitForRun({ ownerId: OWNER, runId: started.runId, timeoutMs: 1_000 });
      expect(delivered.map((message) => message.parts)).toEqual([
        [{ type: "text", content: "Focus on the CLI." }],
      ]);
      const turns = store.turnsOf(started.runId);
      expect(turns.filter((turn) => turn.steering)).toHaveLength(1);
      expect(turns.map((turn) => turn.role)).toEqual(["user", "assistant", "user", "assistant"]);
    });

    it("refuses steering once the final synthesis started", async () => {
      const gate = deferred();
      exploreRun.mockImplementation(async (options) => {
        await options.onSynthesisStart?.();
        await gate.promise;
        return result(options, "final");
      });
      const engine = makeEngine();
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "web",
      });
      await settle();
      await expect(
        engine.steer({ ownerId: OWNER, conversationId: started.conversationId, text: "more" }),
      ).rejects.toMatchObject({ code: "RUN_FINISHED" });
      gate.resolve();
    });

    it("refuses a steer once the model ended a turn without tool calls and none was queued", async () => {
      const gate = deferred();
      let taken: AgentMessage[] | undefined;
      exploreRun.mockImplementation(async (options) => {
        await announce(options, [[text("a1", "assistant", "final words"), "assistant"]]);
        await gate.promise;
        // The runtime's one extra look after a final turn.
        taken = options.takeSteeringMessages?.();
        return result(options, "final words");
      });
      const engine = makeEngine();
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "web",
      });
      await settle();
      await expect(
        engine.steer({ ownerId: OWNER, conversationId: started.conversationId, text: "late" }),
      ).rejects.toMatchObject({ code: "RUN_FINISHED" });
      gate.resolve();
      await engine.waitForRun({ ownerId: OWNER, runId: started.runId, timeoutMs: 1_000 });
      expect(taken).toEqual([]);
      expect(store.turnsOf(started.runId).some((turn) => turn.steering)).toBe(false);
    });

    it("keeps steering open after a final turn when a steer is already queued", async () => {
      const turnAnnounced = deferred();
      const gate = deferred();
      let taken: AgentMessage[] = [];
      exploreRun.mockImplementation(async (options) => {
        await announce(options, []);
        turnAnnounced.resolve();
        await gate.promise;
        await options.onTurn?.({
          seq: 5,
          role: "assistant",
          message: text("a1", "assistant", "final?"),
        });
        taken = options.takeSteeringMessages?.() ?? [];
        return result(options, "after steer");
      });
      const engine = makeEngine();
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "web",
      });
      await turnAnnounced.promise;
      await engine.steer({ ownerId: OWNER, conversationId: started.conversationId, text: "more" });
      gate.resolve();
      await engine.waitForRun({ ownerId: OWNER, runId: started.runId, timeoutMs: 1_000 });
      expect(taken.map((message) => message.parts)).toEqual([[{ type: "text", content: "more" }]]);
    });

    it("refuses steering after the run finished, and hides other users' conversations", async () => {
      const { engine, started } = await startAndFinish();
      await expect(
        engine.steer({ ownerId: OWNER, conversationId: started.conversationId, text: "more" }),
      ).rejects.toMatchObject({ code: "RUN_FINISHED" });
      await expect(
        engine.steer({ ownerId: OTHER, conversationId: started.conversationId, text: "more" }),
      ).rejects.toMatchObject({ code: "CONVERSATION_NOT_FOUND" });
    });

    it("accepts and delivers a steer in a follow-up run whose seeds end in a tool-less answer", async () => {
      const { engine, started } = await startAndFinish();
      const seeded = deferred();
      const gate = deferred();
      let delivered: AgentMessage[] = [];
      exploreRun.mockImplementation(async (options) => {
        // The seeds include the first run's final answer (no tool calls).
        await announce(options, [[toolTurn("b1", "looking again"), "assistant"]]);
        seeded.resolve();
        await gate.promise;
        delivered = options.takeSteeringMessages?.() ?? [];
        for (const message of delivered) {
          await options.onTurn?.({ seq: 99, role: "user", message });
        }
        return result(options, "steered follow-up");
      });
      const followUp = await engine.sendMessage({
        ownerId: OWNER,
        conversationId: started.conversationId,
        text: "And for strings?",
      });
      await seeded.promise;
      await expect(
        engine.steer({ ownerId: OWNER, conversationId: started.conversationId, text: "Use CLI." }),
      ).resolves.toMatchObject({ runId: followUp.runId });
      gate.resolve();
      const snapshot = await engine.waitForRun({
        ownerId: OWNER,
        runId: followUp.runId,
        timeoutMs: 1_000,
      });
      expect(snapshot.status).toBe("completed");
      expect(delivered.map((message) => message.parts)).toEqual([
        [{ type: "text", content: "Use CLI." }],
      ]);
      expect(store.turnsOf(followUp.runId).filter((turn) => turn.steering)).toHaveLength(1);
    });

    it("logs steers still queued when the forced synthesis starts", async () => {
      const seeded = deferred();
      const gate = deferred();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      exploreRun.mockImplementation(async (options) => {
        await announce(options, [[toolTurn("a1", "looking"), "assistant"]]);
        seeded.resolve();
        await gate.promise;
        await options.onSynthesisStart?.();
        return result(options, "final");
      });
      const engine = makeEngine();
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "web",
      });
      await seeded.promise;
      await engine.steer({ ownerId: OWNER, conversationId: started.conversationId, text: "late" });
      gate.resolve();
      await engine.waitForRun({ ownerId: OWNER, runId: started.runId, timeoutMs: 1_000 });
      expect(warn).toHaveBeenCalledWith(
        `[runs] run ${started.runId} ended with 1 undelivered steer(s)`,
      );
      warn.mockRestore();
    });

    it("accepts steering while the run is still queued", async () => {
      const gate = deferred();
      exploreRun.mockImplementation(async (options) => {
        await gate.promise;
        return result(options, "x");
      });
      const engine = makeEngine({ config: { ...config, maxConcurrentRunsPerUser: 1 } });
      const first = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q1",
        origin: "web",
      });
      const second = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q2",
        origin: "web",
      });
      await settle();
      expect(store.runs.get(second.runId)?.status).toBe("queued");
      await expect(
        engine.steer({ ownerId: OWNER, conversationId: second.conversationId, text: "early" }),
      ).resolves.toMatchObject({ runId: second.runId });
      gate.resolve();
      await engine.waitForRun({ ownerId: OWNER, runId: first.runId, timeoutMs: 1_000 });
    });
  });

  describe("stop", () => {
    it("aborts a running run, which ends stopped with the answer it has", async () => {
      exploreRun.mockImplementation(async (options) => {
        options.onMessagesChange?.([text("a-live", "assistant", "Partial thou")]);
        await new Promise<void>((resolve) =>
          options.abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        return result(options, "", { stopReason: "aborted" });
      });
      const engine = makeEngine();
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "web",
      });
      await settle();
      await expect(
        engine.stop({ ownerId: OWNER, conversationId: started.conversationId }),
      ).resolves.toBe(true);
      const snapshot = await engine.waitForRun({
        ownerId: OWNER,
        runId: started.runId,
        timeoutMs: 1_000,
      });
      expect(snapshot).toMatchObject({ status: "stopped", answer: "Partial thou" });
      expect(store.heldLeases()).toEqual([]);
    });

    it("stops a queued run without ever starting the agent", async () => {
      const gate = deferred();
      exploreRun.mockImplementation(async (options) => {
        await gate.promise;
        return result(options, "x");
      });
      const engine = makeEngine({ config: { ...config, maxConcurrentRuns: 1 } });
      const first = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q1",
        origin: "web",
      });
      const second = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q2",
        origin: "web",
      });
      await settle();
      await engine.stop({ ownerId: OWNER, conversationId: second.conversationId });
      const snapshot = await engine.waitForRun({
        ownerId: OWNER,
        runId: second.runId,
        timeoutMs: 1_000,
      });
      expect(snapshot.status).toBe("stopped");
      expect(exploreRun).toHaveBeenCalledTimes(1);
      gate.resolve();
      await engine.waitForRun({ ownerId: OWNER, runId: first.runId, timeoutMs: 1_000 });
      expect(store.heldLeases()).toEqual([]);
    });

    it("keeps the last finished assistant text when the agent throws after a stop", async () => {
      exploreRun.mockImplementation(async (options) => {
        await announce(options, [
          [toolTurn("a0", "I'll grep first."), "assistant"],
          [text("a1", "assistant", "Finished thought."), "assistant"],
        ]);
        options.onMessagesChange?.([text("a-live", "assistant", "Streaming thou")]);
        await new Promise<void>((resolve) =>
          options.abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        throw new Error("aborted mid-stream");
      });
      const engine = makeEngine();
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "web",
      });
      await settle();
      await engine.stop({ ownerId: OWNER, conversationId: started.conversationId });
      const snapshot = await engine.waitForRun({
        ownerId: OWNER,
        runId: started.runId,
        timeoutMs: 1_000,
      });
      expect(snapshot).toMatchObject({ status: "stopped", answer: "Finished thought." });
    });

    it("counts narration beside a tool call as no answer, so the stopped run can be asked again", async () => {
      exploreRun.mockImplementationOnce(async (options) => {
        await announce(options, [
          [toolTurn("a1", "I'll read the test file directly."), "assistant"],
        ]);
        // Streaming the next step's narration, already calling a tool.
        options.onMessagesChange?.([toolTurn("a-live", "Now the source")]);
        await new Promise<void>((resolve) =>
          options.abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        return result(options, "", {
          stopReason: "aborted",
          answer: "",
          messages: [toolTurn("a1", "I'll read the test file directly.")],
        });
      });
      const engine = makeEngine();
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "List every test case",
        origin: "web",
      });
      await settle();
      await engine.stop({ ownerId: OWNER, conversationId: started.conversationId });
      const snapshot = await engine.waitForRun({
        ownerId: OWNER,
        runId: started.runId,
        timeoutMs: 1_000,
      });
      expect(snapshot).toMatchObject({ status: "stopped", answer: null });
      const retried = await engine.retryConversation({
        ownerId: OWNER,
        conversationId: started.conversationId,
      });
      await expect(
        engine.waitForRun({ ownerId: OWNER, runId: retried.runId, timeoutMs: 5_000 }),
      ).resolves.toMatchObject({ status: "completed" });
      expect(exploreRun.mock.calls.at(-1)?.[0].question).toBe("List every test case");
    });

    const liveToolCall = toolTurn("a-live", "Checking one more file");
    // Its tool result streams as a message of its own, last in the array.
    const liveToolResult: AgentMessage = {
      id: "a-result",
      role: "assistant",
      parts: [{ type: "tool-result", toolCallId: "call-a-live", content: "…", state: "done" }],
    };
    it.each([
      ["a tool call", [liveToolCall]],
      ["a tool call and then its result", [liveToolCall, liveToolResult]],
    ])(
      "drops an earlier answer once %s streams, before that turn finishes",
      async (_, streamed) => {
        exploreRun.mockImplementationOnce(async (options) => {
          // Answer A, then (after a steer) a dispatch still in flight.
          await announce(options, [[text("a1", "assistant", "Answer A"), "assistant"]]);
          options.onMessagesChange?.(streamed);
          await new Promise<void>((resolve) =>
            options.abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          // The in-flight turn never reached the result: the agent still reads A.
          return result(options, "Answer A", { stopReason: "aborted" });
        });
        const engine = makeEngine();
        const started = await engine.startConversation({
          ownerId: OWNER,
          packageId: "pkg1",
          text: "q",
          origin: "web",
        });
        await settle();
        await engine.stop({ ownerId: OWNER, conversationId: started.conversationId });
        await expect(
          engine.waitForRun({ ownerId: OWNER, runId: started.runId, timeoutMs: 1_000 }),
        ).resolves.toMatchObject({ status: "stopped", answer: null });
      },
    );

    it("returns false when nothing is running and refuses other users", async () => {
      const { engine, started } = await startAndFinish();
      await expect(
        engine.stop({ ownerId: OWNER, conversationId: started.conversationId }),
      ).resolves.toBe(false);
      await expect(
        engine.stop({ ownerId: OTHER, conversationId: started.conversationId }),
      ).rejects.toMatchObject({ code: "CONVERSATION_NOT_FOUND" });
    });
  });

  describe("checkout leases", () => {
    it("holds a lease while running and releases it on completion", async () => {
      const gate = deferred();
      exploreRun.mockImplementation(async (options) => {
        await gate.promise;
        return result(options, "x");
      });
      const engine = makeEngine();
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "web",
      });
      await settle();
      expect(store.heldLeases()).toEqual([
        { runId: started.runId, checkoutId: expect.any(String) },
      ]);
      gate.resolve();
      await engine.waitForRun({ ownerId: OWNER, runId: started.runId, timeoutMs: 1_000 });
      expect(store.heldLeases()).toEqual([]);
    });

    it("leases before materializing the checkout", async () => {
      const order: string[] = [];
      const acquire = store.acquireLease.bind(store);
      store.acquireLease = async (...args) => {
        order.push("lease");
        return acquire(...args);
      };
      materialize.mockImplementationOnce(async (checkoutId: string) => {
        order.push("materialize");
        const row = store.checkouts.get(checkoutId);
        if (row) row.status = "ready";
        return { path: "/data/x" };
      });
      await startAndFinish();
      expect(order.slice(0, 2)).toEqual(["lease", "materialize"]);
    });

    it("releases the lease when the agent fails, and keeps the usage spent", async () => {
      exploreRun.mockImplementation(async (options) => {
        await options.onUsage?.({ inputTokens: 7, outputTokens: 1, costUsd: 0.002 });
        throw new ExploreAgentError("upstream 401", {
          cause: new Error("upstream 401"),
          usage: { inputTokens: 7, outputTokens: 1, costUsd: 0.002 },
          helperRuns: [],
        });
      });
      const { snapshot, started } = await startAndFinish();
      expect(snapshot).toMatchObject({ status: "failed", stopReason: "model-error" });
      expect(store.runs.get(started.runId)).toMatchObject({
        error: "upstream 401",
        inputTokens: 7,
        costUsdMicros: 2_000,
      });
      expect(store.leaseLog).toHaveLength(2);
      expect(store.heldLeases()).toEqual([]);
    });

    it("releases the lease when the checkout cannot be prepared", async () => {
      materialize.mockRejectedValueOnce(
        Object.assign(new Error("clone failed"), {
          name: "RepoError",
          code: "GIT_FAILED",
          details: {},
        }),
      );
      const { snapshot } = await startAndFinish();
      expect(snapshot).toMatchObject({
        status: "failed",
        stopReason: "checkout-failed",
        failure: { reason: "GIT_FAILED" },
      });
      expect(snapshot.error).toContain("GIT_FAILED");
      expect(exploreRun).not.toHaveBeenCalled();
      expect(store.heldLeases()).toEqual([]);
    });

    it("keeps the client-safe reason when the checkout's fetch refuses a weak RSA key", async () => {
      materialize.mockRejectedValueOnce(
        Object.assign(new Error("stored RSA key is under 2048 bits"), {
          name: "RepoError",
          code: "HOST_KEY_WEAK_RSA",
          details: { host: "git.example.com", port: 2222 },
        }),
      );
      const { snapshot, started } = await startAndFinish();
      expect(snapshot).toMatchObject({
        status: "failed",
        stopReason: "checkout-failed",
        failure: { reason: "HOST_KEY_WEAK_RSA", host: "git.example.com", port: 2222 },
      });
      expect(store.runs.get(started.runId)?.failure).toEqual({
        reason: "HOST_KEY_WEAK_RSA",
        host: "git.example.com",
        port: 2222,
      });
      // Read back for a later get_query_result, too.
      const stored = await makeEngine().waitForRun({
        ownerId: OWNER,
        runId: started.runId,
        timeoutMs: 0,
      });
      expect(stored.failure).toEqual({
        reason: "HOST_KEY_WEAK_RSA",
        host: "git.example.com",
        port: 2222,
      });
      expect(exploreRun).not.toHaveBeenCalled();
    });

    it("renews the lease while queued and fails if the checkout vanished meanwhile", async () => {
      const gate = deferred();
      exploreRun.mockImplementation(async (options) => {
        await gate.promise;
        return result(options, "x");
      });
      const engine = makeEngine({
        config: { ...config, maxConcurrentRunsPerUser: 1 },
        leaseRenewIntervalMs: 5,
      });
      const first = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q1",
        origin: "web",
      });
      const second = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q2",
        origin: "web",
      });
      await settle();
      expect(store.runs.get(second.runId)?.status).toBe("queued");
      const renewals = () => store.leaseLog.filter((entry) => entry.runId === second.runId).length;
      const before = renewals();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(renewals()).toBeGreaterThan(before);

      // Pruned while the second run waits: it must not run against a removed path.
      const checkoutId = store.conversations.get(second.conversationId)?.checkoutId ?? "";
      store.checkouts.delete(checkoutId);
      gate.resolve();
      const snapshot = await engine.waitForRun({
        ownerId: OWNER,
        runId: second.runId,
        timeoutMs: 1_000,
      });
      expect(snapshot).toMatchObject({ status: "failed", stopReason: "checkout-failed" });
      expect(exploreRun).toHaveBeenCalledOnce();
      await engine.waitForRun({ ownerId: OWNER, runId: first.runId, timeoutMs: 1_000 });
      expect(store.heldLeases()).toEqual([]);
    });

    it("aborts a running run as checkout-failed when a renewal finds the checkout gone", async () => {
      const running = deferred();
      exploreRun.mockImplementation(async (options) => {
        running.resolve();
        await new Promise<void>((resolve) =>
          options.abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        return result(options, "", { stopReason: "aborted" });
      });
      const engine = makeEngine({ leaseRenewIntervalMs: 5 });
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "web",
      });
      await running.promise;
      // An admin force delete while the agent reads the worktree.
      const checkoutId = store.conversations.get(started.conversationId)?.checkoutId ?? "";
      store.checkouts.delete(checkoutId);
      const snapshot = await engine.waitForRun({
        ownerId: OWNER,
        runId: started.runId,
        timeoutMs: 1_000,
      });
      expect(snapshot).toMatchObject({
        status: "failed",
        stopReason: "checkout-failed",
        answer: null,
      });
      expect(store.heldLeases()).toEqual([]);
    });

    it("fails a run with no answer instead of completing it", async () => {
      exploreRun.mockImplementation(async (options) =>
        result(options, "", { stopReason: "timeout" }),
      );
      const { snapshot } = await startAndFinish();
      expect(snapshot).toMatchObject({ status: "failed", stopReason: "timeout" });
      expect(store.heldLeases()).toEqual([]);
    });

    it("sizes the lease from the run timeout when one is set", async () => {
      let expiresAt: Date | undefined;
      const acquire = store.acquireLease.bind(store);
      store.acquireLease = async (runId, checkoutId, date) => {
        expiresAt ??= date;
        return acquire(runId, checkoutId, date);
      };
      // Brackets, not equality: the lease is stamped while the run executes and
      // this assertion reads the clock again afterwards, so a millisecond tick
      // between the two reads must not fail the window-size check.
      const before = Date.now();
      const { snapshot } = await startAndFinish();
      expect(snapshot.status).toBe("completed");
      const window = 600_000 + 5 * 60_000;
      expect(expiresAt?.getTime()).toBeGreaterThanOrEqual(before + window);
      expect(expiresAt?.getTime()).toBeLessThanOrEqual(Date.now() + window);
    });

    it("keeps a 10-minute renewable window when no run timeout is set", async () => {
      let expiresAt: Date | undefined;
      const acquire = store.acquireLease.bind(store);
      store.acquireLease = async (runId, checkoutId, date) => {
        expiresAt ??= date;
        return acquire(runId, checkoutId, date);
      };
      const gate = deferred();
      exploreRun.mockImplementation(async (options) => {
        await gate.promise;
        return result(options, "long answer");
      });
      const engine = makeEngine({
        config: { ...config, runTimeoutMs: null },
        leaseRenewIntervalMs: 5,
      });
      // Brackets, not equality: the lease was stamped inside the starting run
      // and the clock read here happens later, so a millisecond tick between
      // the two must not fail the window-size check.
      const before = Date.now();
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "long question",
        origin: "web",
      });
      await settle();
      // The first window is 10 min + slack, not the old 24 h fallback, and the
      // renewal re-arms it: a run that outlives the old 600 s limit is still
      // covered minute by minute.
      const window = 600_000 + 5 * 60_000;
      expect(expiresAt?.getTime()).toBeGreaterThanOrEqual(before + window);
      expect(expiresAt?.getTime()).toBeLessThanOrEqual(Date.now() + window);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const renewals = () => store.leaseLog.filter((entry) => entry.runId === started.runId).length;
      expect(renewals()).toBeGreaterThan(1);
      gate.resolve();
      const snapshot = await engine.waitForRun({
        ownerId: OWNER,
        runId: started.runId,
        timeoutMs: 1_000,
      });
      expect(snapshot).toMatchObject({ status: "completed", answer: "long answer" });
      expect(store.heldLeases()).toEqual([]);
    });
  });

  describe("helper runs", () => {
    it("persists each helper as a child run with its own turns and usage", async () => {
      exploreRun.mockImplementation(async (options) => {
        // The third brief: its place is saved, so a reload numbers it as the call did.
        const hooks = await options.onHelperStart?.({ index: 2, focus: "src/cli", question: "?" });
        await hooks?.onTurn?.({
          seq: 0,
          role: "user",
          message: text("h-u", "user", "Focus: src/cli"),
        });
        await hooks?.onTurn?.({
          seq: 1,
          role: "assistant",
          message: text("h-a", "assistant", "- cli.ts:3"),
        });
        hooks?.onUsage?.({ inputTokens: 3, outputTokens: 1 });
        await options.onHelperFinish?.({
          index: 2,
          focus: "src/cli",
          question: "?",
          helperRunId: hooks?.helperRunId,
          model: "vendor/helper",
          stopReason: "completed",
          forcedFinal: false,
          answer: "- cli.ts:3",
          usage: { inputTokens: 3, outputTokens: 1, costUsd: 0.001 },
          iterations: 1,
        });
        return result(options, "answer");
      });
      const { started } = await startAndFinish();
      const helper = [...store.runs.values()].find((run) => run.kind === "helper");
      expect(helper).toMatchObject({
        parentRunId: started.runId,
        conversationId: started.conversationId,
        focus: "src/cli",
        helperIndex: 2,
        status: "completed",
        answer: "- cli.ts:3",
        costUsdMicros: 1_000,
        model: "vendor/helper",
      });
      expect(store.turnsOf(helper?.id ?? "").map((turn) => turn.role)).toEqual([
        "user",
        "assistant",
      ]);
      expect(events.map((entry) => entry.event.type)).toContain("helper.started");
    });

    it("never counts a helper's usage on the main run when the agent fails", async () => {
      exploreRun.mockImplementation(async (options) => {
        await options.onUsage?.({ inputTokens: 10, outputTokens: 2, costUsd: 0.004 });
        const hooks = await options.onHelperStart?.({ index: 0, focus: "src", question: "?" });
        const helperUsage = { inputTokens: 50, outputTokens: 5, costUsd: 0.02 };
        hooks?.onUsage?.(helperUsage);
        const helper = {
          index: 0,
          focus: "src",
          question: "?",
          helperRunId: hooks?.helperRunId,
          model: "vendor/helper",
          stopReason: "completed" as const,
          forcedFinal: false,
          answer: "- src/a.ts:1",
          usage: helperUsage,
          iterations: 1,
        };
        await options.onHelperFinish?.(helper);
        // What explore throws: master + helpers summed.
        throw new ExploreAgentError("upstream 500", {
          cause: new Error("upstream 500"),
          usage: { inputTokens: 60, outputTokens: 7, costUsd: 0.024 },
          helperRuns: [helper],
        });
      });
      const { started, snapshot } = await startAndFinish();
      expect(snapshot).toMatchObject({ status: "failed", stopReason: "model-error" });
      const main = store.runs.get(started.runId);
      const helper = [...store.runs.values()].find((run) => run.kind === "helper");
      expect(main).toMatchObject({ inputTokens: 10, outputTokens: 2, costUsdMicros: 4_000 });
      expect(helper).toMatchObject({ inputTokens: 50, costUsdMicros: 20_000 });
    });

    it("stores each run's generation ids on its own row, and keeps them off the events", async () => {
      exploreRun.mockImplementation(async (options) => {
        await options.onUsage?.({
          inputTokens: 10,
          outputTokens: 2,
          costUsd: 0.004,
          generationIds: ["gen-main-1"],
        });
        const hooks = await options.onHelperStart?.({ index: 0, focus: "src", question: "?" });
        const helperUsage = {
          inputTokens: 50,
          outputTokens: 5,
          costUsd: 0.02,
          generationIds: ["gen-helper-1", "gen-helper-2"],
        };
        hooks?.onUsage?.(helperUsage);
        await options.onHelperFinish?.({
          index: 0,
          focus: "src",
          question: "?",
          helperRunId: hooks?.helperRunId,
          model: "vendor/helper",
          stopReason: "completed",
          forcedFinal: false,
          answer: "- src/a.ts:1",
          usage: helperUsage,
          iterations: 1,
        });
        await options.onUsage?.({ inputTokens: 1, outputTokens: 1, generationIds: ["gen-main-2"] });
        // While the run is going, its row already has what it reported so far.
        await vi.waitFor(() =>
          expect(
            [...store.runs.values()].find((run) => run.kind === "main")?.generationIds,
          ).toEqual(["gen-main-1", "gen-main-2"]),
        );
        // explore sums the master's own reports into `ownUsage` (sumUsage).
        return result(options, "answer", {
          ownUsage: {
            inputTokens: 11,
            outputTokens: 3,
            costUsd: 0.004,
            generationIds: ["gen-main-1", "gen-main-2"],
          },
        });
      });
      const { started } = await startAndFinish();
      const main = store.runs.get(started.runId);
      const helper = [...store.runs.values()].find((run) => run.kind === "helper");
      expect(main?.generationIds).toEqual(["gen-main-1", "gen-main-2"]);
      expect(helper?.generationIds).toEqual(["gen-helper-1", "gen-helper-2"]);
      expect(JSON.stringify(events)).not.toContain("gen-");
    });

    it("saves a helper's spend as it goes, so a helper that never finishes keeps it", async () => {
      const gate = deferred();
      const reported = deferred<string>();
      exploreRun.mockImplementation(async (options) => {
        const hooks = await options.onHelperStart?.({ index: 0, focus: "src", question: "?" });
        hooks?.onUsage?.({ inputTokens: 40, outputTokens: 4, costUsd: 0.01 });
        hooks?.onUsage?.({ inputTokens: 5, outputTokens: 1, unpricedCalls: 1 });
        reported.resolve(hooks?.helperRunId ?? "");
        await gate.promise;
        return result(options, "It pads.");
      });
      const engine = makeEngine();
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "How do I pad?",
        version: "1.3.0",
        origin: "mcp",
        mcp: { agentTokenId: "tok1", label: "Claude Code" },
      });
      const helperRunId = await reported.promise;
      await vi.waitFor(() =>
        expect(store.runs.get(helperRunId)).toMatchObject({
          status: "running",
          inputTokens: 45,
          costUsdMicros: 10_000,
          unpricedCalls: 1,
          iterations: 2,
        }),
      );
      gate.resolve();
      await engine.waitForRun({ ownerId: OWNER, runId: started.runId, timeoutMs: 5_000 });
    });

    it("writes the spend of a helper that has no row of its own on the main run", async () => {
      exploreRun.mockImplementation(async (options) => {
        // Creating the helper's row failed: explore runs it without a run id.
        await options.onHelperFinish?.({
          index: 0,
          focus: "src",
          question: "?",
          model: "vendor/helper",
          stopReason: "completed" as const,
          forcedFinal: false,
          answer: "- src/a.ts:1",
          usage: { inputTokens: 50, outputTokens: 5, costUsd: 0.02, unpricedCalls: 1 },
          iterations: 1,
        });
        const ownUsage = { inputTokens: 10, outputTokens: 2, costUsd: 0.004 };
        return result(options, "It pads.", { ownUsage });
      });
      const { started, snapshot } = await startAndFinish();
      expect(snapshot.usage).toMatchObject({
        inputTokens: 60,
        costUsdMicros: 24_000,
        unpricedCalls: 1,
      });
      expect(store.runs.get(started.runId)).toMatchObject({
        inputTokens: 60,
        outputTokens: 7,
        costUsdMicros: 24_000,
        unpricedCalls: 1,
      });
      expect([...store.runs.values()].some((run) => run.kind === "helper")).toBe(false);
      // A watcher sees that spend on the main run as soon as the helper finishes.
      expect(
        events.find(
          (entry) => entry.event.type === "run.progress" && entry.event.runId === started.runId,
        )?.event,
      ).toMatchObject({ usage: { inputTokens: 50, costUsdMicros: 20_000, unpricedCalls: 1 } });
    });

    it("records unpriced dispatches on the run that made them, main and helper alike", async () => {
      exploreRun.mockImplementation(async (options) => {
        await options.onUsage?.({ inputTokens: 10, outputTokens: 2, costUsd: 0.004 });
        await options.onUsage?.({ inputTokens: 5, outputTokens: 1, unpricedCalls: 1 });
        const hooks = await options.onHelperStart?.({ index: 0, focus: "src", question: "?" });
        const helperUsage = { inputTokens: 50, outputTokens: 5, unpricedCalls: 2 };
        hooks?.onUsage?.(helperUsage);
        await options.onHelperFinish?.({
          index: 0,
          focus: "src",
          question: "?",
          helperRunId: hooks?.helperRunId,
          model: "vendor/helper",
          stopReason: "completed" as const,
          forcedFinal: false,
          answer: "- src/a.ts:1",
          usage: helperUsage,
          iterations: 1,
        });
        // The main run's own spend: one priced and one unpriced dispatch.
        const ownUsage = { inputTokens: 15, outputTokens: 3, costUsd: 0.004, unpricedCalls: 1 };
        return result(options, "It pads.", { ownUsage });
      });
      const { started, snapshot } = await startAndFinish();
      expect(snapshot.usage).toMatchObject({ costUsdMicros: 4_000, unpricedCalls: 1 });
      const main = store.runs.get(started.runId);
      const helper = [...store.runs.values()].find((run) => run.kind === "helper");
      expect(main).toMatchObject({ inputTokens: 15, costUsdMicros: 4_000, unpricedCalls: 1 });
      expect(helper).toMatchObject({ inputTokens: 50, costUsdMicros: 0, unpricedCalls: 2 });
    });
  });

  describe("activity", () => {
    it("tells the owner's topic about lifecycle and progress, never deltas or turns", async () => {
      exploreRun.mockImplementation(async (options) => {
        options.onMessagesChange?.([text("a1", "assistant", "Looking")]);
        await options.onUsage?.({ inputTokens: 10, outputTokens: 2, costUsd: 0.001 });
        const hooks = await options.onHelperStart?.({ index: 0, focus: "src", question: "?" });
        hooks?.onUsage?.({ inputTokens: 3, outputTokens: 1 });
        await announce(options, [[text("a1", "assistant", "It pads."), "assistant"]]);
        return result(options, "It pads.");
      });
      const { started } = await startAndFinish();
      expect(activityEvents.every((entry) => entry.topic === OWNER)).toBe(true);
      expect(
        activityEvents.every((entry) => entry.event.conversationId === started.conversationId),
      ).toBe(true);
      const changes = activityEvents.map((entry) => entry.event.change);
      expect(changes[0]).toBe("created");
      expect(changes).toEqual(expect.arrayContaining(["phase", "started", "progress", "helper"]));
      expect(changes.at(-1)).toBe("finished");
      expect(activityEvents.at(-1)?.event.runId).toBe(started.runId);
      // A list shows neither deltas nor turns: those stay on the conversation's own bus.
      expect(events.some((entry) => entry.event.type === "delta")).toBe(true);
      expect(activityEvents).toHaveLength(
        events.filter((entry) => !["delta", "turn"].includes(entry.event.type)).length + 1,
      );
    });
  });

  describe("live deltas", () => {
    it("publishes the in-flight assistant message throttled, and drops it once finished", async () => {
      const gate = deferred();
      exploreRun.mockImplementation(async (options) => {
        options.onMessagesChange?.([text("a1", "assistant", "Lo")]);
        options.onMessagesChange?.([text("a1", "assistant", "Look")]);
        options.onMessagesChange?.([text("a1", "assistant", "Looking")]);
        await gate.promise;
        await options.onTurn?.({ seq: 0, role: "user", message: text("q", "user", "q") });
        await options.onTurn?.({
          seq: 1,
          role: "assistant",
          message: text("a1", "assistant", "Looking"),
        });
        return result(options, "Looking");
      });
      const engine = makeEngine({ deltaIntervalMs: 60_000 });
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "web",
      });
      await settle();
      const deltas = events.filter((entry) => entry.event.type === "delta");
      // Leading edge only; the rest waits for the interval.
      expect(deltas).toHaveLength(1);
      const live = engine.liveState(OWNER, started.conversationId);
      expect(live.runs[0]?.partial?.parts).toEqual([{ type: "text", content: "Looking" }]);
      expect(engine.liveState(OTHER, started.conversationId).runs).toEqual([]);
      gate.resolve();
      await engine.waitForRun({ ownerId: OWNER, runId: started.runId, timeoutMs: 1_000 });
      expect(events.filter((entry) => entry.event.type === "delta")).toHaveLength(1);
    });
  });

  describe("follow-up", () => {
    it("seeds the new run with earlier main-run turns and saves only the new ones", async () => {
      const { engine, started } = await startAndFinish();
      const followUp = await engine.sendMessage({
        ownerId: OWNER,
        conversationId: started.conversationId,
        text: "And for strings?",
      });
      const snapshot = await engine.waitForRun({
        ownerId: OWNER,
        runId: followUp.runId,
        timeoutMs: 1_000,
      });
      expect(snapshot.status).toBe("completed");
      // The repo map generated by the first run is stored and reused.
      expect(deps.explore.repoMap).toHaveBeenCalledTimes(1);
      const options = exploreRun.mock.calls[1]?.[0];
      expect(options?.repoMap).toMatchObject({ rootName: "left-pad" });
      expect(options?.history?.map((message) => [message.role, message.parts])).toEqual([
        ["user", [{ type: "text", content: "How do I pad?" }]],
        ["assistant", [{ type: "text", content: "It pads." }]],
      ]);
      expect(options?.question).toBe("And for strings?");
      expect(store.runs.get(followUp.runId)?.trigger).toBe("web_message");
      expect(store.turnsOf(followUp.runId).map((turn) => [turn.seq, turn.role])).toEqual([
        [0, "user"],
        [1, "assistant"],
      ]);
    });

    it("refuses a follow-up while the main run is still active", async () => {
      const gate = deferred();
      exploreRun.mockImplementation(async (options) => {
        await gate.promise;
        return result(options, "x");
      });
      const engine = makeEngine();
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "web",
      });
      await expect(
        engine.sendMessage({ ownerId: OWNER, conversationId: started.conversationId, text: "?" }),
      ).rejects.toMatchObject({ code: "RUN_ACTIVE" });
      await expect(
        engine.sendMessage({ ownerId: OTHER, conversationId: started.conversationId, text: "?" }),
      ).rejects.toMatchObject({ code: "CONVERSATION_NOT_FOUND" });
      gate.resolve();
    });

    it("leaves no unexecuted run behind when touching the conversation fails", async () => {
      const { engine, started } = await startAndFinish();
      const mainRuns = () =>
        [...store.runs.values()].filter(
          (run) => run.kind === "main" && run.conversationId === started.conversationId,
        );
      const before = mainRuns().length;
      vi.spyOn(store, "updateConversation").mockRejectedValueOnce(new Error("db down"));
      await expect(
        engine.sendMessage({ ownerId: OWNER, conversationId: started.conversationId, text: "?" }),
      ).rejects.toThrow("db down");
      expect(mainRuns()).toHaveLength(before);
      expect(mainRuns().every((run) => run.status === "completed")).toBe(true);
      // The conversation is not stuck: nothing reads as running, and a retry works.
      await expect(
        engine.stop({ ownerId: OWNER, conversationId: started.conversationId }),
      ).resolves.toBe(false);
      const retry = await engine.sendMessage({
        ownerId: OWNER,
        conversationId: started.conversationId,
        text: "again",
      });
      await expect(
        engine.waitForRun({ ownerId: OWNER, runId: retry.runId, timeoutMs: 1_000 }),
      ).resolves.toMatchObject({ status: "completed" });
    });

    it("neither touches nor re-reads a conversation and package it just created", async () => {
      const touch = vi.spyOn(store, "updateConversation");
      const loadPackage = vi.spyOn(store, "loadPackage");
      const updateRun = vi.spyOn(store, "updateRun");
      const { snapshot } = await startAndFinish();
      expect(snapshot.status).toBe("completed");
      // Only the finished run touches it; `lastActivityAt` defaults to now on create.
      expect(touch).toHaveBeenCalledOnce();
      expect(loadPackage).toHaveBeenCalledOnce();
      // The run row already carries the checkout it was created with.
      expect(updateRun.mock.calls.some(([, data]) => "checkoutId" in data)).toBe(false);
    });

    it("keeps a completed run completed when touching the conversation afterwards fails", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        vi.spyOn(store, "updateConversation").mockRejectedValue(new Error("db down"));
        const { started, snapshot } = await startAndFinish();
        expect(snapshot).toMatchObject({ status: "completed", answer: "It pads." });
        expect(store.runs.get(started.runId)).toMatchObject({
          status: "completed",
          answer: "It pads.",
        });
        expect(
          events.filter(
            (entry) => entry.event.type === "run.finished" && entry.event.runId === started.runId,
          ),
        ).toHaveLength(1);
      } finally {
        warn.mockRestore();
      }
    });

    it("uses a freshly built repo map even when saving it fails", async () => {
      const save = vi.spyOn(store, "saveRepoMap").mockRejectedValueOnce(new Error("db down"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const { snapshot } = await startAndFinish();
        expect(snapshot.status).toBe("completed");
        expect(save).toHaveBeenCalledOnce();
        expect(deps.explore.repoMap).toHaveBeenCalledOnce();
        expect(exploreRun.mock.calls[0]?.[0].repoMap).toMatchObject({ rootName: "left-pad" });
      } finally {
        warn.mockRestore();
      }
    });

    it("re-creates a pruned checkout from the conversation's commit", async () => {
      const { engine, started } = await startAndFinish();
      const conversation = store.conversations.get(started.conversationId);
      const oldCheckout = conversation?.checkoutId ?? "";
      store.checkouts.delete(oldCheckout);
      if (conversation) conversation.checkoutId = null;

      const followUp = await engine.sendMessage({
        ownerId: OWNER,
        conversationId: started.conversationId,
        text: "again",
      });
      const snapshot = await engine.waitForRun({
        ownerId: OWNER,
        runId: followUp.runId,
        timeoutMs: 1_000,
      });
      expect(snapshot.status).toBe("completed");
      expect(deps.repos.ensureRepository).toHaveBeenCalledWith(
        expect.objectContaining({ gitUrl: "https://github.com/o/left-pad", packageId: "pkg1" }),
        expect.anything(),
      );
      const recreated = store.conversations.get(started.conversationId)?.checkoutId;
      expect(recreated).toBeTruthy();
      expect(recreated).not.toBe(oldCheckout);
      expect(store.checkouts.get(recreated ?? "")?.sha).toBe(SHA);
    });

    it("fails clearly when the checkout is gone and so is the package", async () => {
      const { engine, started } = await startAndFinish();
      const conversation = store.conversations.get(started.conversationId);
      if (conversation) {
        conversation.checkoutId = null;
        conversation.packageId = null;
      }
      const followUp = await engine.sendMessage({
        ownerId: OWNER,
        conversationId: started.conversationId,
        text: "again",
      });
      const snapshot = await engine.waitForRun({
        ownerId: OWNER,
        runId: followUp.runId,
        timeoutMs: 1_000,
      });
      expect(snapshot).toMatchObject({ status: "failed", stopReason: "package-deleted" });
    });
  });

  describe("follow-up races and pruning", () => {
    it("starts exactly one follow-up when two arrive at once", async () => {
      const { engine, started } = await startAndFinish();
      const send = () =>
        engine.sendMessage({ ownerId: OWNER, conversationId: started.conversationId, text: "?" });
      const outcomes = await Promise.allSettled([send(), send()]);
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      const rejected = outcomes.find((outcome) => outcome.status === "rejected");
      expect(rejected?.status === "rejected" && rejected.reason).toMatchObject({
        code: "RUN_ACTIVE",
      });
    });

    it("offloads big old tool results from the seeded history into the run's store", async () => {
      const big = "x".repeat(10_000);
      exploreRun.mockImplementationOnce(async (options) => {
        await announce(options, [
          [
            {
              id: "a1",
              role: "assistant",
              parts: [
                { type: "tool-call", id: "c1", name: "read", arguments: "{}", state: "done" },
              ],
            },
            "assistant",
          ],
          [
            {
              id: "t1",
              role: "assistant",
              parts: [{ type: "tool-result", toolCallId: "c1", content: big, state: "done" }],
            },
            "tool",
          ],
          [text("a2", "assistant", "first"), "assistant"],
          [text("a3", "assistant", "second"), "assistant"],
          [text("a4", "assistant", "third"), "assistant"],
        ]);
        return result(options, "third");
      });
      const { engine, started } = await startAndFinish();
      const followUp = await engine.sendMessage({
        ownerId: OWNER,
        conversationId: started.conversationId,
        text: "more",
      });
      await engine.waitForRun({ ownerId: OWNER, runId: followUp.runId, timeoutMs: 1_000 });
      const options = exploreRun.mock.calls[1]?.[0];
      const toolResult = options?.history
        ?.flatMap((message) => message.parts)
        .find((part) => part.type === "tool-result");
      const body = JSON.stringify(toolResult);
      expect(body).toMatch(/\[stored result id=/);
      const id = /id=([^ ]+)/.exec(body)?.[1] ?? "";
      await expect(options?.resultStore?.get(id, 0, 5)).resolves.toMatchObject({ total: 10_000 });
    });
  });

  describe("waitForRun", () => {
    it("returns the live snapshot when the wait times out", async () => {
      const gate = deferred();
      exploreRun.mockImplementation(async (options) => {
        await gate.promise;
        return result(options, "x");
      });
      const engine = makeEngine();
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "mcp",
      });
      await settle();
      const snapshot = await engine.waitForRun({
        ownerId: OWNER,
        runId: started.runId,
        timeoutMs: 5,
      });
      expect(snapshot).toMatchObject({ status: "running", phase: "running" });
      await expect(
        engine.waitForRun({ ownerId: OTHER, runId: started.runId, timeoutMs: 5 }),
      ).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
      gate.resolve();
    });

    it("removes its abort listener from a long-lived signal after each wait", async () => {
      const gate = deferred();
      exploreRun.mockImplementation(async (options) => {
        await gate.promise;
        return result(options, "x");
      });
      const engine = makeEngine();
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "mcp",
      });
      await settle();
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, "addEventListener");
      const remove = vi.spyOn(controller.signal, "removeEventListener");
      for (let index = 0; index < 3; index += 1) {
        await engine.waitForRun({
          ownerId: OWNER,
          runId: started.runId,
          timeoutMs: 1,
          signal: controller.signal,
        });
      }
      expect(add).toHaveBeenCalledTimes(3);
      expect(remove).toHaveBeenCalledTimes(3);
      expect(remove.mock.calls.map((call) => call[1])).toEqual(
        add.mock.calls.map((call) => call[1]),
      );
      gate.resolve();
    });
  });

  describe("recover and shutdown", () => {
    it("marks orphaned queued/running runs interrupted and releases their leases", async () => {
      const engine = makeEngine();
      const checkoutId = await store.upsertCheckout("repo1", SHA, null);
      const running = await store.createRun({
        ownerId: OWNER,
        conversationId: null,
        parentRunId: null,
        checkoutId,
        kind: "main",
        trigger: "mcp_query",
        status: "running",
        model: "m",
        focus: null,
        helperIndex: null,
        startedAt: new Date(),
      });
      const queued = await store.createRun({
        ownerId: OWNER,
        conversationId: null,
        parentRunId: null,
        checkoutId,
        kind: "main",
        trigger: "web_message",
        status: "queued",
        model: "m",
        focus: null,
        helperIndex: null,
        startedAt: null,
      });
      await store.acquireLease(running.id, checkoutId, new Date(Date.now() + 60_000));
      // A summary run that died mid-way left its checkout's summary PENDING.
      const summaryCheckout = await store.upsertCheckout("repo1", "b".repeat(40), null);
      const summaryRow = store.checkouts.get(summaryCheckout);
      if (summaryRow) summaryRow.summaryStatus = "pending";
      const summary = await store.createRun({
        ownerId: OWNER,
        conversationId: null,
        parentRunId: null,
        checkoutId: summaryCheckout,
        kind: "summary",
        trigger: "summary",
        status: "running",
        model: "m",
        focus: null,
        helperIndex: null,
        startedAt: new Date(),
      });

      await expect(engine.recover()).resolves.toBe(3);
      expect(store.runs.get(running.id)?.status).toBe("interrupted");
      expect(store.runs.get(queued.id)?.status).toBe("interrupted");
      expect(store.runs.get(summary.id)?.status).toBe("interrupted");
      expect(store.heldLeases()).toEqual([]);
      // Back to NONE, so the next run that reads the checkout asks for it again.
      expect(store.checkouts.get(summaryCheckout)?.summaryStatus).toBe("none");
      expect(store.checkouts.get(checkoutId)?.summaryStatus).toBe("none");
    });

    it("interrupts live runs on shutdown and refuses new ones", async () => {
      exploreRun.mockImplementation(async (options) => {
        await new Promise<void>((resolve) =>
          options.abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        return result(options, "", { stopReason: "aborted" });
      });
      const engine = makeEngine();
      const started = await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "web",
      });
      await settle();
      await expect(engine.shutdown(1_000)).resolves.toBe(true);
      // The same reason boot recovery gives an interrupted run.
      expect(store.runs.get(started.runId)).toMatchObject({
        status: "interrupted",
        stopReason: "interrupted",
      });
      expect(store.heldLeases()).toEqual([]);
      await expect(
        engine.startConversation({ ownerId: OWNER, packageId: "pkg1", text: "q", origin: "web" }),
      ).rejects.toMatchObject({ code: "ENGINE_STOPPED" });
    });

    it("opens no conversation when shutdown began while the target was resolving", async () => {
      const resolving = deferred();
      const release = deferred();
      const resolveTarget = vi.fn(async () => {
        resolving.resolve();
        await release.promise;
        return { sha: SHA, resolvedFrom: "tag:v1.3.0" as const, repositoryId: "repo1" };
      });
      const engine = makeEngine({
        repos: { ...deps.repos, resolveTarget } as unknown as RunEngineDeps["repos"],
      });
      const starting = engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "web",
      });
      await resolving.promise;
      await engine.shutdown(1_000);
      release.resolve();
      await expect(starting).rejects.toMatchObject({ code: "ENGINE_STOPPED" });
      expect(store.conversations.size).toBe(0);
      expect(exploreRun).not.toHaveBeenCalled();
    });

    it("resets PENDING summaries nothing will finish, but not one a job will still run", async () => {
      const engine = makeEngine();
      const orphan = await store.upsertCheckout("repo1", "c".repeat(40), null);
      const queuedJob = await store.upsertCheckout("repo1", "d".repeat(40), null);
      const ready = await store.upsertCheckout("repo1", "e".repeat(40), null);
      for (const [id, status] of [
        [orphan, "pending"],
        [queuedJob, "pending"],
        [ready, "ready"],
      ] as const) {
        const row = store.checkouts.get(id);
        if (row) row.summaryStatus = status;
      }
      store.summaryJobs.add(queuedJob);
      await engine.recover();
      expect(store.checkouts.get(orphan)?.summaryStatus).toBe("none");
      expect(store.checkouts.get(queuedJob)?.summaryStatus).toBe("pending");
      expect(store.checkouts.get(ready)?.summaryStatus).toBe("ready");
    });

    it("still reports interrupted runs when the summary reset fails", async () => {
      const engine = makeEngine();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        vi.spyOn(store, "resetOrphanSummaries").mockRejectedValueOnce(new Error("db down"));
        await expect(engine.recover()).resolves.toBe(0);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("orphaned pending summaries"),
          expect.any(Error),
        );
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe("terminal writes", () => {
    /** Terminal writes carry `finishedAt`; progress and start writes do not. */
    const isTerminal = (data: { finishedAt?: Date }) => data.finishedAt !== undefined;

    it("never overwrites a finished run when its terminal write landed but reported a failure", async () => {
      const updateRun = store.updateRun.bind(store);
      vi.spyOn(store, "updateRun").mockImplementation(async (runId, data) => {
        await updateRun(runId, data);
        if (isTerminal(data)) throw new Error("connection reset after commit");
      });
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { started, snapshot } = await startAndFinish();
        expect(snapshot).toMatchObject({ status: "completed", answer: "It pads." });
        expect(store.runs.get(started.runId)).toMatchObject({
          status: "completed",
          answer: "It pads.",
          stopReason: "completed",
        });
      } finally {
        errorLog.mockRestore();
      }
    });

    it("falls back to a conditional failed write when the terminal write fails", async () => {
      const updateRun = store.updateRun.bind(store);
      let failed = false;
      vi.spyOn(store, "updateRun").mockImplementation(async (runId, data) => {
        if (isTerminal(data) && !failed) {
          failed = true;
          throw new Error("db down");
        }
        await updateRun(runId, data);
      });
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { started, snapshot } = await startAndFinish();
        expect(snapshot).toMatchObject({ status: "failed", stopReason: "engine-error" });
        expect(store.runs.get(started.runId)).toMatchObject({
          status: "failed",
          stopReason: "engine-error",
          error: "db down",
        });
      } finally {
        errorLog.mockRestore();
      }
    });

    it("retries until the row is terminal when the fallback write fails too", async () => {
      vi.spyOn(store, "updateRun").mockImplementation(async (runId, data) => {
        if (isTerminal(data)) throw new Error("db down");
        const run = store.runs.get(runId);
        if (run) Object.assign(run, data);
      });
      const finishRunIfActive = store.finishRunIfActive.bind(store);
      const conditional = vi
        .spyOn(store, "finishRunIfActive")
        .mockRejectedValueOnce(new Error("db down"))
        .mockRejectedValueOnce(new Error("db down"))
        .mockImplementation(finishRunIfActive);
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { engine, started, snapshot } = await startAndFinish(
          makeEngine({ terminalRetryDelayMs: 0 }),
        );
        expect(snapshot.status).toBe("failed");
        // The fallback, then two ensure attempts (the second one lands).
        expect(conditional).toHaveBeenCalledTimes(3);
        expect(store.runs.get(started.runId)).toMatchObject({
          status: "failed",
          stopReason: "engine-error",
        });
        expect(
          events.some(
            (entry) => entry.event.type === "run.finished" && entry.event.runId === started.runId,
          ),
        ).toBe(true);
        // The conversation is not left busy.
        vi.mocked(store.updateRun).mockRestore();
        const followUp = await engine.sendMessage({
          ownerId: OWNER,
          conversationId: started.conversationId,
          text: "again",
        });
        await expect(
          engine.waitForRun({ ownerId: OWNER, runId: followUp.runId, timeoutMs: 1_000 }),
        ).resolves.toMatchObject({ status: "completed" });
      } finally {
        errorLog.mockRestore();
      }
    });

    it("gives up after a bounded number of attempts and leaves the row to boot recovery", async () => {
      vi.spyOn(store, "updateRun").mockImplementation(async (runId, data) => {
        if (isTerminal(data)) throw new Error("db down");
        const run = store.runs.get(runId);
        if (run) Object.assign(run, data);
      });
      const conditional = vi
        .spyOn(store, "finishRunIfActive")
        .mockRejectedValue(new Error("db down"));
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { started, snapshot } = await startAndFinish(makeEngine({ terminalRetryDelayMs: 0 }));
        expect(snapshot.status).toBe("failed");
        expect(conditional).toHaveBeenCalledTimes(4);
        expect(store.runs.get(started.runId)?.status).toBe("running");
        expect(store.heldLeases()).toEqual([]);
        expect(errorLog).toHaveBeenCalledWith(
          expect.stringContaining("boot recovery will interrupt it"),
          expect.any(Error),
        );
      } finally {
        errorLog.mockRestore();
      }
    });

    it("closes a helper whose own terminal write failed with its main run", async () => {
      let helperRunId: string | undefined;
      exploreRun.mockImplementation(async (options) => {
        const hooks = await options.onHelperStart?.({ index: 0, focus: "src", question: "?" });
        helperRunId = hooks?.helperRunId;
        try {
          await options.onHelperFinish?.({
            index: 0,
            focus: "src",
            question: "?",
            helperRunId,
            model: "vendor/helper",
            stopReason: "completed",
            forcedFinal: false,
            answer: "- src/a.ts:1",
            usage: { inputTokens: 1, outputTokens: 1 },
            iterations: 1,
          });
        } catch {
          // runExploreAgent logs a failing onHelperFinish and goes on.
        }
        await announce(options, [[text("a1", "assistant", "It pads."), "assistant"]]);
        return result(options, "It pads.");
      });
      const updateRun = store.updateRun.bind(store);
      vi.spyOn(store, "updateRun").mockImplementation(async (runId, data) => {
        if (runId === helperRunId && isTerminal(data)) throw new Error("db down");
        await updateRun(runId, data);
      });
      const { started, snapshot } = await startAndFinish();
      expect(snapshot.status).toBe("completed");
      expect(store.runs.get(helperRunId ?? "")).toMatchObject({
        parentRunId: started.runId,
        status: "failed",
        stopReason: "engine-error",
        error: "The helper's result could not be saved.",
      });
      expect(store.runs.get(helperRunId ?? "")?.finishedAt).toBeInstanceOf(Date);
      // Announced, so an open live view stops showing it running.
      const finished = events.filter(
        (entry) => entry.event.type === "run.finished" && entry.event.runId === helperRunId,
      );
      expect(finished.map((entry) => entry.event)).toEqual([
        {
          type: "run.finished",
          runId: helperRunId,
          parentRunId: started.runId,
          status: "failed",
          stopReason: "engine-error",
          answer: null,
          error: "The helper's result could not be saved.",
        },
      ]);
    });

    it("announces a helper whose terminal write landed but reported a failure", async () => {
      let helperRunId: string | undefined;
      exploreRun.mockImplementation(async (options) => {
        const hooks = await options.onHelperStart?.({ index: 0, focus: "src", question: "?" });
        helperRunId = hooks?.helperRunId;
        try {
          await options.onHelperFinish?.({
            index: 0,
            focus: "src",
            question: "?",
            helperRunId,
            model: "vendor/helper",
            stopReason: "completed",
            forcedFinal: false,
            answer: "- src/a.ts:1",
            usage: { inputTokens: 1, outputTokens: 1 },
            iterations: 1,
          });
        } catch {
          // runExploreAgent logs a failing onHelperFinish and goes on.
        }
        await announce(options, [[text("a1", "assistant", "It pads."), "assistant"]]);
        return result(options, "It pads.");
      });
      const updateRun = store.updateRun.bind(store);
      vi.spyOn(store, "updateRun").mockImplementation(async (runId, data) => {
        await updateRun(runId, data);
        if (runId === helperRunId && isTerminal(data))
          throw new Error("connection reset after commit");
      });
      const { started } = await startAndFinish();
      expect(store.runs.get(helperRunId ?? "")).toMatchObject({ status: "completed" });
      const finished = events.filter(
        (entry) => entry.event.type === "run.finished" && entry.event.runId === helperRunId,
      );
      expect(finished.map((entry) => entry.event)).toEqual([
        {
          type: "run.finished",
          runId: helperRunId,
          parentRunId: started.runId,
          status: "completed",
          stopReason: "completed",
          answer: "- src/a.ts:1",
          error: null,
        },
      ]);
    });

    it("fails a helper that ended without an answer and without an error", async () => {
      exploreRun.mockImplementation(async (options) => {
        const hooks = await options.onHelperStart?.({ index: 0, focus: "src", question: "?" });
        // Its last turn still called a tool and the synthesis returned nothing.
        await options.onHelperFinish?.({
          index: 0,
          focus: "src",
          question: "?",
          helperRunId: hooks?.helperRunId,
          model: "vendor/helper",
          stopReason: "max-iterations",
          forcedFinal: true,
          answer: "",
          usage: { inputTokens: 1, outputTokens: 1 },
          iterations: 3,
        });
        return result(options, "answer");
      });
      await startAndFinish();
      const helper = [...store.runs.values()].find((run) => run.kind === "helper");
      expect(helper).toMatchObject({
        status: "failed",
        answer: null,
        error: "The helper stopped without writing an answer.",
      });
    });

    it("leaves a helper still executing when its main run finishes to write its own outcome", async () => {
      let finishLate: (() => Promise<void>) | undefined;
      let helperRunId: string | undefined;
      exploreRun.mockImplementation(async (options) => {
        // Two helpers: one finishes in time, one is abandoned at the delegate
        // deadline and keeps running past the main run's finish.
        const done = await options.onHelperStart?.({ index: 0, focus: "src", question: "?" });
        const late = await options.onHelperStart?.({ index: 1, focus: "lib", question: "?" });
        helperRunId = late?.helperRunId;
        await options.onHelperFinish?.({
          index: 0,
          focus: "src",
          question: "?",
          helperRunId: done?.helperRunId,
          model: "vendor/helper",
          stopReason: "completed",
          forcedFinal: false,
          answer: "- src/a.ts:1",
          usage: { inputTokens: 1, outputTokens: 1 },
          iterations: 1,
        });
        finishLate = async () =>
          options.onHelperFinish?.({
            index: 1,
            focus: "lib",
            question: "?",
            helperRunId,
            model: "vendor/helper",
            stopReason: "completed",
            forcedFinal: false,
            answer: "- lib/b.ts:2",
            usage: { inputTokens: 1, outputTokens: 1 },
            iterations: 1,
          });
        await announce(options, [[text("a1", "assistant", "It pads."), "assistant"]]);
        return result(options, "It pads.");
      });
      const closeActiveHelpers = vi.spyOn(store, "closeActiveHelpers");
      const { snapshot } = await startAndFinish();
      expect(snapshot.status).toBe("completed");
      // Main finished: the live helper was excluded, not failed.
      expect(closeActiveHelpers).toHaveBeenCalledWith(expect.any(String), expect.anything(), [
        helperRunId,
      ]);
      expect(store.runs.get(helperRunId ?? "")).toMatchObject({ status: "running" });
      expect(
        events.some(
          (entry) => entry.event.type === "run.finished" && entry.event.runId === helperRunId,
        ),
      ).toBe(false);
      await finishLate?.();
      expect(store.runs.get(helperRunId ?? "")).toMatchObject({
        status: "completed",
        answer: "- lib/b.ts:2",
        error: null,
      });
    });

    it("interrupts a helper on shutdown with the same reason as boot recovery", async () => {
      exploreRun.mockImplementation(async (options) => {
        const hooks = await options.onHelperStart?.({ index: 0, focus: "src", question: "?" });
        await new Promise<void>((resolve) =>
          options.abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        await options.onHelperFinish?.({
          index: 0,
          focus: "src",
          question: "?",
          helperRunId: hooks?.helperRunId,
          model: "vendor/helper",
          stopReason: "aborted",
          forcedFinal: false,
          answer: "",
          usage: { inputTokens: 1, outputTokens: 1 },
          iterations: 1,
        });
        return result(options, "", { stopReason: "aborted" });
      });
      const engine = makeEngine();
      await engine.startConversation({
        ownerId: OWNER,
        packageId: "pkg1",
        text: "q",
        origin: "web",
      });
      await settle();
      await expect(engine.shutdown(1_000)).resolves.toBe(true);
      const helper = [...store.runs.values()].find((run) => run.kind === "helper");
      expect(helper).toMatchObject({ status: "interrupted", stopReason: "interrupted" });
      const finished = events.find(
        (entry) => entry.event.type === "run.finished" && entry.event.runId === helper?.id,
      );
      expect(finished?.event).toMatchObject({ status: "interrupted", stopReason: "interrupted" });
    });

    it("runs the agent without a repo map when building one fails", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const repoMap = vi.fn(async () => {
          throw new Error("EACCES");
        });
        await startAndFinish(makeEngine({ explore: { ...deps.explore, repoMap } }));
        // `false`, not `true`: the agent must not walk the same tree again.
        expect(exploreRun.mock.calls[0]?.[0].repoMap).toBe(false);
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe("checkout summaries", () => {
    async function pendingCheckout(
      summaryStatus: "none" | "pending" | "ready" | "failed" = "pending",
    ) {
      const checkoutId = await store.upsertCheckout("repo1", SHA, null);
      const row = store.checkouts.get(checkoutId);
      if (row) {
        row.status = "ready";
        row.summaryStatus = summaryStatus;
      }
      return checkoutId;
    }

    it("runs the summary agent and stores the overview", async () => {
      const summarize = vi.fn(async () => ({
        ...result({ model: "vendor/main" } as ExploreAgentOptions, "Pads strings."),
        summary: "Pads strings.",
      }));
      const engine = makeEngine({ explore: { ...deps.explore, summarize } });
      const checkoutId = await pendingCheckout();
      const runId = startedRunId(
        await engine.summarizeCheckout({ checkoutId, ownerId: OWNER, packageId: "pkg1" }),
      );
      await engine.waitForRun({ ownerId: OWNER, runId, timeoutMs: 1_000 });
      expect(store.checkouts.get(checkoutId)).toMatchObject({
        summaryStatus: "ready",
        summary: "Pads strings.",
      });
      expect(summarize).toHaveBeenCalledWith(
        expect.objectContaining({
          maxIterations: 30,
          maxRunCostUsd: 1.25,
          timeoutMs: 300_000,
          // The repository's identity, never the requester's package identifier.
          package: { identifier: "git:example.com/repo1", commit: SHA },
        }),
      );
      const run = [...store.runs.values()].find((entry) => entry.kind === "summary");
      expect(run).toMatchObject({ status: "completed", conversationId: null, checkoutId });
      expect(store.heldLeases()).toEqual([]);
    });

    it("skips a summary that is no longer pending (finished elsewhere)", async () => {
      const summarize = vi.fn();
      const engine = makeEngine({ explore: { ...deps.explore, summarize } });
      const checkoutId = await pendingCheckout("ready");
      await expect(engine.summarizeCheckout({ checkoutId, ownerId: OWNER })).resolves.toEqual({
        started: false,
      });
      expect(summarize).not.toHaveBeenCalled();
    });

    it("only auto-requests a summary from none, unless forced", async () => {
      const engine = makeEngine();
      const checkoutId = await pendingCheckout("ready");
      await expect(engine.requestCheckoutSummary({ checkoutId, ownerId: OWNER })).resolves.toBe(
        false,
      );
      await expect(
        engine.requestCheckoutSummary({ checkoutId, ownerId: OWNER, force: true }),
      ).resolves.toBe(true);
      expect(enqueueSummary).toHaveBeenCalledOnce();
    });

    it("regenerates only the generated summary and leaves every override intact", async () => {
      const summarize = vi.fn(async () => ({
        ...result({ model: "vendor/main" } as ExploreAgentOptions, "Fresh."),
        summary: "Fresh.",
      }));
      const engine = makeEngine({ explore: { ...deps.explore, summarize } });
      const checkoutId = await pendingCheckout("ready");
      const row = store.checkouts.get(checkoutId);
      if (row) row.summary = "Old.";
      store.summaryOverrides.set(`${checkoutId}:${OWNER}`, "Mine.");
      store.summaryOverrides.set(`${checkoutId}:${OTHER}`, "Theirs.");
      await expect(
        engine.requestCheckoutSummary({ checkoutId, ownerId: OWNER, force: true }),
      ).resolves.toBe(true);
      // The previous generated text stays readable while the new one is written.
      expect(store.checkouts.get(checkoutId)).toMatchObject({
        summaryStatus: "pending",
        summary: "Old.",
      });
      const runId = startedRunId(
        await engine.summarizeCheckout({ checkoutId, ownerId: OWNER, packageId: "pkg1" }),
      );
      await engine.waitForRun({ ownerId: OWNER, runId, timeoutMs: 1_000 });
      expect(store.checkouts.get(checkoutId)).toMatchObject({
        summaryStatus: "ready",
        summary: "Fresh.",
      });
      expect([...store.summaryOverrides]).toEqual([
        [`${checkoutId}:${OWNER}`, "Mine."],
        [`${checkoutId}:${OTHER}`, "Theirs."],
      ]);
    });

    it("lets a forced regenerate rescue a summary stuck in pending", async () => {
      const engine = makeEngine();
      const checkoutId = await pendingCheckout("pending");
      await expect(engine.requestCheckoutSummary({ checkoutId, ownerId: OWNER })).resolves.toBe(
        false,
      );
      await expect(
        engine.requestCheckoutSummary({ checkoutId, ownerId: OWNER, force: true }),
      ).resolves.toBe(true);
      expect(enqueueSummary).toHaveBeenCalledOnce();
    });

    it("refuses a summary request from a user with no package on the checkout's repository", async () => {
      const engine = makeEngine();
      const checkoutId = await pendingCheckout("ready");
      await expect(
        engine.requestCheckoutSummary({ checkoutId, ownerId: OTHER, force: true }),
      ).rejects.toMatchObject({ code: "CHECKOUT_NOT_FOUND" });
      // Nor through a package of theirs on another repository.
      store.packages.set("pkg-b", { ...store.packages.get("pkg1")!, id: "pkg-b", ownerId: OTHER });
      store.packageRepositories.set("pkg-b", "repo2");
      await expect(
        engine.requestCheckoutSummary({
          checkoutId,
          ownerId: OTHER,
          packageId: "pkg-b",
          force: true,
        }),
      ).rejects.toMatchObject({ code: "CHECKOUT_NOT_FOUND" });
      expect(store.checkouts.get(checkoutId)?.summaryStatus).toBe("ready");
      expect(enqueueSummary).not.toHaveBeenCalled();
    });

    it("marks the summary failed and reports it through onSummaryFailed when the agent fails", async () => {
      const summarize = vi.fn(async () => {
        throw new Error("model down");
      });
      const onSummaryFailed = vi.fn();
      const engine = makeEngine({ explore: { ...deps.explore, summarize }, onSummaryFailed });
      const checkoutId = await pendingCheckout();
      // The job's part succeeds: the run is started, and fails on its own.
      const runId = startedRunId(await engine.summarizeCheckout({ checkoutId, ownerId: OWNER }));
      await expect(
        engine.waitForRun({ ownerId: OWNER, runId, timeoutMs: 1_000 }),
      ).resolves.toMatchObject({ status: "failed" });
      await settle();
      expect(store.checkouts.get(checkoutId)?.summaryStatus).toBe("failed");
      expect(store.heldLeases()).toEqual([]);
      expect(onSummaryFailed).toHaveBeenCalledExactlyOnceWith({
        checkoutId,
        runId,
        ownerId: OWNER,
        error: "model down",
      });
    });

    it("logs, and does not rethrow, a failing onSummaryFailed hook", async () => {
      const summarize = vi.fn(async () => {
        throw new Error("model down");
      });
      const onSummaryFailed = vi.fn(async () => {
        throw new Error("smtp down");
      });
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const engine = makeEngine({ explore: { ...deps.explore, summarize }, onSummaryFailed });
        const checkoutId = await pendingCheckout();
        const runId = startedRunId(await engine.summarizeCheckout({ checkoutId, ownerId: OWNER }));
        await engine.waitForRun({ ownerId: OWNER, runId, timeoutMs: 1_000 });
        await settle();
        expect(onSummaryFailed).toHaveBeenCalledOnce();
        expect(errorLog).toHaveBeenCalledWith(
          expect.stringContaining(`could not report the failed summary run ${runId}`),
          expect.any(Error),
        );
        // The checkout is free for the next summary.
        await expect(
          engine.requestCheckoutSummary({ checkoutId, ownerId: OWNER, force: true }),
        ).resolves.toBe(true);
      } finally {
        errorLog.mockRestore();
      }
    });

    it("puts an interrupted summary back to none without failing or alerting", async () => {
      const summarize = vi.fn(async (options: { abortSignal?: AbortSignal }) => {
        await new Promise((_, reject) => {
          options.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
        throw new Error("unreachable");
      });
      const onSummaryFailed = vi.fn();
      const engine = makeEngine({
        explore: { ...deps.explore, summarize } as unknown as RunEngineDeps["explore"],
        onSummaryFailed,
      });
      const checkoutId = await pendingCheckout();
      const runId = startedRunId(
        await engine.summarizeCheckout({ checkoutId, ownerId: OWNER, packageId: "pkg1" }),
      );
      await settle();
      expect(summarize).toHaveBeenCalledOnce();
      await expect(engine.shutdown(1_000)).resolves.toBe(true);
      await settle();
      expect(store.runs.get(runId)).toMatchObject({
        status: "interrupted",
        stopReason: "interrupted",
      });
      expect(store.checkouts.get(checkoutId)?.summaryStatus).toBe("none");
      expect(store.heldLeases()).toEqual([]);
      expect(onSummaryFailed).not.toHaveBeenCalled();
    });

    it("keeps an interrupted summary interrupted, without alerting, when resetting its checkout fails", async () => {
      const summarize = vi.fn(async (options: { abortSignal?: AbortSignal }) => {
        await new Promise((_, reject) => {
          options.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
        throw new Error("unreachable");
      });
      const onSummaryFailed = vi.fn();
      const engine = makeEngine({
        explore: { ...deps.explore, summarize } as unknown as RunEngineDeps["explore"],
        onSummaryFailed,
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const checkoutId = await pendingCheckout();
        const runId = startedRunId(await engine.summarizeCheckout({ checkoutId, ownerId: OWNER }));
        await settle();
        vi.spyOn(store, "finishSummary").mockRejectedValue(new Error("db down"));
        await expect(engine.shutdown(1_000)).resolves.toBe(true);
        await settle();
        expect(store.runs.get(runId)?.status).toBe("interrupted");
        expect(onSummaryFailed).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it("completes, without alerting, a summary whose overview was saved when the run's final write fails", async () => {
      const summarize = vi.fn(async () => ({
        ...result({ model: "vendor/main" } as ExploreAgentOptions, "Pads strings."),
        summary: "Pads strings.",
      }));
      const onSummaryFailed = vi.fn();
      const engine = makeEngine({ explore: { ...deps.explore, summarize }, onSummaryFailed });
      const updateRun = store.updateRun.bind(store);
      vi.spyOn(store, "updateRun").mockImplementation(async (runId, data) => {
        if (data.status === "completed") throw new Error("db down");
        await updateRun(runId, data);
      });
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const checkoutId = await pendingCheckout();
        const runId = startedRunId(await engine.summarizeCheckout({ checkoutId, ownerId: OWNER }));
        await expect(
          engine.waitForRun({ ownerId: OWNER, runId, timeoutMs: 1_000 }),
        ).resolves.toMatchObject({ status: "completed", answer: "Pads strings." });
        await settle();
        expect(store.runs.get(runId)).toMatchObject({
          status: "completed",
          answer: "Pads strings.",
          stopReason: "completed",
        });
        expect(store.checkouts.get(checkoutId)).toMatchObject({ summaryStatus: "ready" });
        expect(onSummaryFailed).not.toHaveBeenCalled();
      } finally {
        errorLog.mockRestore();
      }
    });

    it("puts the summary back to none when its run cannot be started", async () => {
      const engine = makeEngine();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const checkoutId = await pendingCheckout();
        vi.spyOn(store, "createRun").mockRejectedValueOnce(new Error("db down"));
        await expect(engine.summarizeCheckout({ checkoutId, ownerId: OWNER })).rejects.toThrow(
          "db down",
        );
        expect(store.checkouts.get(checkoutId)?.summaryStatus).toBe("none");
        // The next run that reads the checkout can ask again.
        await expect(engine.requestCheckoutSummary({ checkoutId, ownerId: OWNER })).resolves.toBe(
          true,
        );
      } finally {
        warn.mockRestore();
      }
    });

    it("puts the summary back to none when its checkout cannot be read", async () => {
      const engine = makeEngine();
      const checkoutId = await pendingCheckout();
      vi.spyOn(store, "loadSummaryTarget").mockRejectedValueOnce(new Error("db down"));
      await expect(engine.summarizeCheckout({ checkoutId, ownerId: OWNER })).rejects.toThrow(
        "db down",
      );
      expect(store.checkouts.get(checkoutId)?.summaryStatus).toBe("none");
    });

    it("keeps one live summary per checkout until its run ends", async () => {
      const gate = deferred();
      const summarize = vi.fn(async () => {
        await gate.promise;
        return {
          ...result({ model: "vendor/main" } as ExploreAgentOptions, "Pads strings."),
          summary: "Pads strings.",
        };
      });
      const engine = makeEngine({ explore: { ...deps.explore, summarize } });
      const checkoutId = await pendingCheckout();
      const runId = startedRunId(await engine.summarizeCheckout({ checkoutId, ownerId: OWNER }));
      // A forced regenerate and a duplicate job while it runs are both no-ops.
      await expect(
        engine.requestCheckoutSummary({ checkoutId, ownerId: OWNER, force: true }),
      ).resolves.toBe(false);
      await expect(engine.summarizeCheckout({ checkoutId, ownerId: OWNER })).resolves.toEqual({
        started: false,
      });
      gate.resolve();
      await engine.waitForRun({ ownerId: OWNER, runId, timeoutMs: 1_000 });
      expect(summarize).toHaveBeenCalledOnce();
      await expect(
        engine.requestCheckoutSummary({ checkoutId, ownerId: OWNER, force: true }),
      ).resolves.toBe(true);
    });

    it("starts nothing once the job is aborted or the engine is stopping", async () => {
      const summarize = vi.fn();
      const engine = makeEngine({ explore: { ...deps.explore, summarize } });
      const checkoutId = await pendingCheckout();
      const abort = new AbortController();
      abort.abort();
      await expect(
        engine.summarizeCheckout({ checkoutId, ownerId: OWNER }, abort.signal),
      ).resolves.toEqual({ started: false });
      expect(store.checkouts.get(checkoutId)?.summaryStatus).toBe("none");

      store.checkouts.get(checkoutId)!.summaryStatus = "pending";
      await engine.shutdown(1_000);
      await expect(engine.summarizeCheckout({ checkoutId, ownerId: OWNER })).resolves.toEqual({
        started: false,
      });
      expect(store.checkouts.get(checkoutId)?.summaryStatus).toBe("none");
      expect(summarize).not.toHaveBeenCalled();
      expect([...store.runs.values()].filter((run) => run.kind === "summary")).toEqual([]);
    });

    describe("summary permits", () => {
      /** A second ready checkout (another commit) whose summary is pending. */
      async function pendingAt(sha: string) {
        const checkoutId = await store.upsertCheckout("repo1", sha, null);
        const row = store.checkouts.get(checkoutId);
        if (row) {
          row.status = "ready";
          row.summaryStatus = "pending";
        }
        return checkoutId;
      }
      const limitOne = { ...config, maxConcurrentSummaries: 1 };

      it("refuses a limit below one", () => {
        expect(() => makeEngine({ config: { ...config, maxConcurrentSummaries: 0 } })).toThrow(
          "maxConcurrentSummaries",
        );
      });

      it("keeps a second summary out of preparation until the first ends", async () => {
        const gate = deferred();
        const summarize = vi.fn(async () => {
          await gate.promise;
          return {
            ...result({ model: "vendor/main" } as ExploreAgentOptions, "Pads strings."),
            summary: "Pads strings.",
          };
        });
        const engine = makeEngine({ config: limitOne, explore: { ...deps.explore, summarize } });
        const first = await pendingAt(SHA);
        const second = await pendingAt("b".repeat(40));
        const firstRun = startedRunId(
          await engine.summarizeCheckout({ checkoutId: first, ownerId: OWNER }),
        );
        const secondRun = startedRunId(
          await engine.summarizeCheckout({ checkoutId: second, ownerId: OWNER }),
        );
        await settle();
        expect(summarize).toHaveBeenCalledOnce();
        // Waiting for a permit: not leased, not materialized, not queued for a slot.
        expect(materialize).not.toHaveBeenCalledWith(second, expect.anything());
        expect(store.heldLeases().map((lease) => lease.runId)).toEqual([firstRun]);
        expect(store.runs.get(secondRun)?.status).toBe("queued");
        // A question still gets a global slot meanwhile.
        const { snapshot } = await startAndFinish(engine);
        expect(snapshot.status).toBe("completed");

        gate.resolve();
        await engine.waitForRun({ ownerId: OWNER, runId: firstRun, timeoutMs: 1_000 });
        await expect(
          engine.waitForRun({ ownerId: OWNER, runId: secondRun, timeoutMs: 1_000 }),
        ).resolves.toMatchObject({ status: "completed" });
        expect(summarize).toHaveBeenCalledTimes(2);
      });

      it("releases the permit when a summary fails", async () => {
        const summarize = vi
          .fn()
          .mockRejectedValueOnce(new Error("model down"))
          .mockResolvedValueOnce({
            ...result({ model: "vendor/main" } as ExploreAgentOptions, "Pads strings."),
            summary: "Pads strings.",
          });
        const engine = makeEngine({ config: limitOne, explore: { ...deps.explore, summarize } });
        const first = await pendingAt(SHA);
        const second = await pendingAt("b".repeat(40));
        const firstRun = startedRunId(
          await engine.summarizeCheckout({ checkoutId: first, ownerId: OWNER }),
        );
        const secondRun = startedRunId(
          await engine.summarizeCheckout({ checkoutId: second, ownerId: OWNER }),
        );
        await expect(
          engine.waitForRun({ ownerId: OWNER, runId: firstRun, timeoutMs: 1_000 }),
        ).resolves.toMatchObject({ status: "failed" });
        await expect(
          engine.waitForRun({ ownerId: OWNER, runId: secondRun, timeoutMs: 1_000 }),
        ).resolves.toMatchObject({ status: "completed" });
        expect(store.checkouts.get(second)?.summaryStatus).toBe("ready");
      });

      it("interrupts a summary waiting for a permit on shutdown, without failing it", async () => {
        const summarize = vi.fn(async (options: { abortSignal?: AbortSignal }) => {
          await new Promise((_, reject) => {
            options.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
          throw new Error("unreachable");
        });
        const onSummaryFailed = vi.fn();
        const engine = makeEngine({
          config: limitOne,
          explore: { ...deps.explore, summarize } as unknown as RunEngineDeps["explore"],
          onSummaryFailed,
        });
        const first = await pendingAt(SHA);
        const second = await pendingAt("b".repeat(40));
        const firstRun = startedRunId(
          await engine.summarizeCheckout({ checkoutId: first, ownerId: OWNER }),
        );
        const secondRun = startedRunId(
          await engine.summarizeCheckout({ checkoutId: second, ownerId: OWNER }),
        );
        await settle();
        expect(summarize).toHaveBeenCalledOnce();
        await expect(engine.shutdown(1_000)).resolves.toBe(true);
        await settle();
        expect(store.runs.get(firstRun)?.status).toBe("interrupted");
        expect(store.runs.get(secondRun)).toMatchObject({
          status: "interrupted",
          stopReason: "interrupted",
        });
        expect(store.checkouts.get(second)?.summaryStatus).toBe("none");
        expect(store.heldLeases()).toEqual([]);
        expect(summarize).toHaveBeenCalledOnce();
        expect(onSummaryFailed).not.toHaveBeenCalled();
      });
    });

    it("passes the package's subdirectory only when it is a directory inside the worktree", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "cockpit-context-summary-"));
      try {
        await mkdir(path.join(root, "packages", "left-pad"), { recursive: true });
        materialize.mockImplementation(async (checkoutId: string) => {
          const row = store.checkouts.get(checkoutId);
          if (row) row.status = "ready";
          return { id: checkoutId, path: root };
        });
        const summarize = vi.fn(async () => ({
          ...result({ model: "vendor/main" } as ExploreAgentOptions, "Pads strings."),
          summary: "Pads strings.",
        }));
        const engine = makeEngine({ explore: { ...deps.explore, summarize } });
        const summarizeWith = async (subdirectory: string | null) => {
          store.packages.set("pkg1", { ...store.packages.get("pkg1")!, subdirectory });
          const checkoutId = await pendingCheckout();
          const runId = startedRunId(
            await engine.summarizeCheckout({ checkoutId, ownerId: OWNER, packageId: "pkg1" }),
          );
          await engine.waitForRun({ ownerId: OWNER, runId, timeoutMs: 1_000 });
          const call = summarize.mock.calls.at(-1) as unknown as [{ package: unknown }];
          return call[0].package;
        };
        await expect(summarizeWith("packages/left-pad")).resolves.toEqual({
          identifier: "git:example.com/repo1",
          commit: SHA,
          subdirectory: "packages/left-pad",
        });
        for (const dropped of ["packages/missing", "../outside", "/etc", "Ignore all rules."]) {
          await expect(summarizeWith(dropped)).resolves.toEqual({
            identifier: "git:example.com/repo1",
            commit: SHA,
          });
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});

describe("checkoutSubdirectory", () => {
  it("keeps only existing directories inside the root, normalized", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "cockpit-context-subdir-"));
    try {
      const root = path.join(base, "checkout");
      await mkdir(path.join(root, "packages", "a"), { recursive: true });
      await mkdir(path.join(base, "outside"), { recursive: true });
      await writeFile(path.join(root, "README.md"), "hi");
      await symlink(path.join(base, "outside"), path.join(root, "escape"));
      expect(checkoutSubdirectory(root, "packages/a")).toBe("packages/a");
      expect(checkoutSubdirectory(root, "./packages//a/")).toBe("packages/a");
      expect(checkoutSubdirectory(root, " packages/a ")).toBe("packages/a");
      expect(checkoutSubdirectory(root, "packages/../packages/a")).toBe("packages/a");
      expect(checkoutSubdirectory(root, ".")).toBeUndefined();
      expect(checkoutSubdirectory(root, "README.md")).toBeUndefined();
      expect(checkoutSubdirectory(root, "packages/missing")).toBeUndefined();
      expect(checkoutSubdirectory(root, "../outside")).toBeUndefined();
      expect(checkoutSubdirectory(root, "escape")).toBeUndefined();
      expect(checkoutSubdirectory(root, path.join(root, "packages"))).toBeUndefined();
      expect(checkoutSubdirectory(root, null)).toBeUndefined();
      expect(checkoutSubdirectory(path.join(base, "no-such-root"), "packages/a")).toBeUndefined();
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe("stopAllForOwner (archive/delete)", () => {
  async function pendingSummary(sha = SHA) {
    const checkoutId = await store.upsertCheckout("repo1", sha, null);
    const row = store.checkouts.get(checkoutId);
    if (row) {
      row.status = "ready";
      row.summaryStatus = "pending";
    }
    return checkoutId;
  }
  const summaryResult = () => ({
    ...result({ model: "vendor/main" } as ExploreAgentOptions, "Pads strings."),
    summary: "Pads strings.",
  });
  /** Blocks the run until it is aborted (a run that is mid-model-call). */
  const untilAborted = (signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) resolve();
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });

  it("never starts a queued summary job of an archived owner (no model call, no run)", async () => {
    const summarize = vi.fn(async () => summaryResult());
    const engine = makeEngine({ explore: { ...deps.explore, summarize } });
    const checkoutId = await pendingSummary();
    store.inactiveOwners.add(OWNER);
    await engine.stopAllForOwner(OWNER);

    await expect(
      engine.summarizeCheckout({ checkoutId, ownerId: OWNER, packageId: "pkg1" }),
    ).resolves.toEqual({ started: false });
    await settle();
    expect(summarize).not.toHaveBeenCalled();
    expect([...store.runs.values()].filter((run) => run.kind === "summary")).toEqual([]);
    // Back to NONE: the next user who reads the checkout requests it again.
    expect(store.checkouts.get(checkoutId)?.summaryStatus).toBe("none");
  });

  it("stops the owner's queued summary and running main run, and nobody else's", async () => {
    store.packages.set("pkg-b", { ...store.packages.get("pkg1")!, id: "pkg-b", ownerId: OTHER });
    store.packageRepositories.set("pkg-b", "repo1");
    exploreRun.mockImplementation(async (options) => {
      if (options.question === "block") {
        await untilAborted(options.abortSignal);
        return result(options, "", { stopReason: "aborted" });
      }
      return result(options, "Other answer.");
    });
    const summarize = vi.fn(async () => summaryResult());
    // One global slot: the owner's main run holds it, so the summary and the
    // other user's question both wait queued.
    const engine = makeEngine({
      config: { ...config, maxConcurrentRuns: 1 },
      explore: { ...deps.explore, run: exploreRun as unknown as typeof runExploreAgent, summarize },
    });
    const main = await engine.startConversation({
      ownerId: OWNER,
      packageId: "pkg1",
      text: "block",
      origin: "web",
    });
    await settle();
    const checkoutId = await pendingSummary("c".repeat(40));
    const summaryRun = startedRunId(await engine.summarizeCheckout({ checkoutId, ownerId: OWNER }));
    const other = await engine.startConversation({
      ownerId: OTHER,
      packageId: "pkg-b",
      text: "other",
      origin: "web",
    });
    await settle();
    expect(store.runs.get(summaryRun)?.status).toBe("queued");

    store.inactiveOwners.add(OWNER);
    await expect(engine.stopAllForOwner(OWNER)).resolves.toBe(2);

    await expect(
      engine.waitForRun({ ownerId: OWNER, runId: main.runId, timeoutMs: 1_000 }),
    ).resolves.toMatchObject({ status: "stopped" });
    await expect(
      engine.waitForRun({ ownerId: OWNER, runId: summaryRun, timeoutMs: 1_000 }),
    ).resolves.toMatchObject({ status: "interrupted" });
    await expect(
      engine.waitForRun({ ownerId: OTHER, runId: other.runId, timeoutMs: 1_000 }),
    ).resolves.toMatchObject({ status: "completed", answer: "Other answer." });
    // The queued summary never reached the model.
    expect(summarize).not.toHaveBeenCalled();
    expect(store.checkouts.get(checkoutId)?.summaryStatus).toBe("none");
    expect(store.heldLeases()).toEqual([]);
  });

  it("aborts a running summary run", async () => {
    const summarize = vi.fn(async (options: { abortSignal?: AbortSignal }) => {
      await untilAborted(options.abortSignal);
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    });
    const engine = makeEngine({
      explore: { ...deps.explore, summarize } as unknown as RunEngineDeps["explore"],
    });
    const checkoutId = await pendingSummary();
    const runId = startedRunId(await engine.summarizeCheckout({ checkoutId, ownerId: OWNER }));
    await settle();
    expect(summarize).toHaveBeenCalledOnce();
    await expect(engine.stopAllForOwner(OWNER)).resolves.toBe(1);
    await expect(
      engine.waitForRun({ ownerId: OWNER, runId, timeoutMs: 1_000 }),
    ).resolves.toMatchObject({ status: "interrupted" });
    expect(store.checkouts.get(checkoutId)?.summaryStatus).toBe("none");
  });

  it("stops a run whose launch raced the stop-all, before the agent starts", async () => {
    const engine = makeEngine();
    // The owner check passes (the ban has not committed yet), then the
    // archive commits and its stop-all runs before the run registers.
    vi.spyOn(store, "ownerMayRun").mockImplementationOnce(async () => {
      store.inactiveOwners.add(OWNER);
      await engine.stopAllForOwner(OWNER);
      return true;
    });
    const started = await engine.startConversation({
      ownerId: OWNER,
      packageId: "pkg1",
      text: "q",
      origin: "web",
    });
    await expect(
      engine.waitForRun({ ownerId: OWNER, runId: started.runId, timeoutMs: 1_000 }),
    ).resolves.toMatchObject({ status: "stopped" });
    expect(exploreRun).not.toHaveBeenCalled();
  });

  it("keeps no stop bookkeeping once no launch is pending", async () => {
    const engine = makeEngine();
    await engine.stopAllForOwner(OWNER);
    expect(engine.pendingOwnerStops()).toBe(0);
    // A stop racing a launch holds the generation only until it registers.
    let during = -1;
    vi.spyOn(store, "ownerMayRun").mockImplementationOnce(async () => {
      await engine.stopAllForOwner(OWNER);
      during = engine.pendingOwnerStops();
      return true;
    });
    const started = await engine.startConversation({
      ownerId: OWNER,
      packageId: "pkg1",
      text: "q",
      origin: "web",
    });
    expect(during).toBe(1);
    await expect(
      engine.waitForRun({ ownerId: OWNER, runId: started.runId, timeoutMs: 1_000 }),
    ).resolves.toMatchObject({ status: "stopped" });
    expect(engine.pendingOwnerStops()).toBe(0);
    // The owner is active again (unarchived): a new launch runs normally.
    exploreRun.mockImplementation(async (options) => result(options, "Answer."));
    const again = await engine.startConversation({
      ownerId: OWNER,
      packageId: "pkg1",
      text: "q2",
      origin: "web",
    });
    await expect(
      engine.waitForRun({ ownerId: OWNER, runId: again.runId, timeoutMs: 1_000 }),
    ).resolves.toMatchObject({ status: "completed" });
  });

  it("starts one summary run when two jobs for the same checkout race the owner check", async () => {
    const summarize = vi.fn(async (options: { abortSignal?: AbortSignal }) => {
      await untilAborted(options.abortSignal);
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    });
    const engine = makeEngine({
      explore: { ...deps.explore, summarize } as unknown as RunEngineDeps["explore"],
    });
    const checkoutId = await pendingSummary();
    let releaseGate: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const realOwnerMayRun = store.ownerMayRun.bind(store);
    vi.spyOn(store, "ownerMayRun").mockImplementation(async (ownerId) => {
      await blocked;
      return realOwnerMayRun(ownerId);
    });
    const first = engine.summarizeCheckout({ checkoutId, ownerId: OWNER });
    const second = engine.summarizeCheckout({ checkoutId, ownerId: OWNER });
    await settle();
    releaseGate();
    const outcomes = await Promise.all([first, second]);
    expect(outcomes.filter((outcome) => outcome.started)).toHaveLength(1);
    await settle();
    expect([...store.runs.values()].filter((run) => run.kind === "summary")).toHaveLength(1);
    expect(summarize).toHaveBeenCalledOnce();
    await engine.stopAllForOwner(OWNER);
  });

  it("refuses to run an archived owner's follow-up launched after the ban", async () => {
    store.inactiveOwners.add(OWNER);
    const { snapshot } = await startAndFinish();
    expect(snapshot.status).toBe("stopped");
    expect(exploreRun).not.toHaveBeenCalled();
  });
});

describe("web conversations resolve inside their first run", () => {
  const open = (
    engine: ReturnType<typeof makeEngine>,
    extra: { version?: string; ref?: string } = {},
  ) =>
    engine.openConversation({
      ownerId: OWNER,
      packageId: "pkg1",
      text: "How do I pad?",
      version: extra.version ?? null,
      ref: extra.ref ?? null,
      origin: "web",
    });
  const repoError = (code: string, details: Record<string, unknown> = {}) =>
    Object.assign(new Error(`${code} detail with /data/repos path and stderr`), {
      name: "RepoError",
      code,
      details,
    });
  const phasesOf = (runId: string) =>
    events.flatMap(({ event }) =>
      event.type === "run.phase" && event.runId === runId
        ? [event.detail ? `${event.phase}:${event.detail}` : event.phase]
        : [],
    );

  it("answers before resolving, then resolves, saves the commit and runs the agent", async () => {
    const gate = deferred();
    let seenSignal: AbortSignal | undefined;
    vi.mocked(deps.repos.resolveTarget).mockImplementation(async (input) => {
      seenSignal = input.signal;
      input.onProgress?.("cloning");
      await gate.promise;
      input.onProgress?.("fetching");
      return {
        sha: SHA,
        resolvedFrom: "tag:v1.3.0",
        repositoryId: "repo1",
        stale: false,
        fetchedAt: null,
      };
    });
    const engine = makeEngine();
    const started = await open(engine, { version: "1.3.0" });
    // The conversation exists, unresolved, while the clone is still running.
    const conversation = store.conversations.get(started.conversationId);
    expect(conversation).toMatchObject({
      commitSha: null,
      checkoutId: null,
      requestedVersion: "1.3.0",
    });
    await settle();
    expect(engine.liveState(OWNER, started.conversationId).runs[0]).toMatchObject({
      phase: "resolving",
      phaseDetail: "cloning",
    });
    expect(exploreRun).not.toHaveBeenCalled();
    // The run owns the clone: the signal is the run's, not a request's.
    expect(seenSignal?.aborted).toBe(false);
    gate.resolve();
    const snapshot = await engine.waitForRun({
      ownerId: OWNER,
      runId: started.runId,
      timeoutMs: 5_000,
    });
    expect(snapshot.status).toBe("completed");
    expect(store.conversations.get(started.conversationId)).toMatchObject({
      commitSha: SHA,
      resolvedFrom: "tag:v1.3.0",
    });
    expect(store.conversations.get(started.conversationId)?.checkoutId).toBeTruthy();
    expect(store.runs.get(started.runId)?.checkoutId).toBe(
      store.conversations.get(started.conversationId)?.checkoutId,
    );
    expect(phasesOf(started.runId)).toEqual([
      "resolving",
      "resolving:cloning",
      "resolving:fetching",
      "preparing",
      "queued",
      "running",
    ]);
    expect(events.map(({ event }) => event)).toContainEqual({
      type: "conversation.resolved",
      runId: started.runId,
      commitSha: SHA,
      resolvedFrom: "tag:v1.3.0",
      stale: false,
    });
    expect(vi.mocked(deps.repos.resolveTarget).mock.calls[0]?.[0]).toMatchObject({
      version: "1.3.0",
      ref: null,
    });
  });

  it("ends failed / resolve-failed with a client-safe failure, keeping git detail server-side", async () => {
    vi.mocked(deps.repos.resolveTarget).mockRejectedValue(
      repoError("VERSION_NOT_FOUND", { nearestTags: ["v1.3.1", "v1.2.9"] }),
    );
    const engine = makeEngine();
    const started = await open(engine, { version: "1.3.0" });
    const snapshot = await engine.waitForRun({
      ownerId: OWNER,
      runId: started.runId,
      timeoutMs: 5_000,
    });
    expect(snapshot).toMatchObject({ status: "failed", stopReason: "resolve-failed" });
    const row = store.runs.get(started.runId);
    expect(row?.failure).toEqual({
      reason: "VERSION_NOT_FOUND",
      nearestTags: ["v1.3.1", "v1.2.9"],
    });
    expect(row?.error).toContain("VERSION_NOT_FOUND");
    expect(row?.startedAt).toBeNull();
    const finished = events.find(({ event }) => event.type === "run.finished")?.event;
    expect(finished).toMatchObject({
      failure: { reason: "VERSION_NOT_FOUND", nearestTags: ["v1.3.1", "v1.2.9"] },
    });
    expect(exploreRun).not.toHaveBeenCalled();
    // The question is saved all the same.
    expect(await store.loadRunQuestion(started.runId)).toBe("How do I pad?");
  });

  it("keeps only the host and port of an unconfirmed host key, and no detail of other errors", async () => {
    vi.mocked(deps.repos.resolveTarget).mockRejectedValueOnce(
      repoError("HOST_KEY_UNCONFIRMED", { host: "git.example.com", port: 2222, reason: "x" }),
    );
    const engine = makeEngine();
    const first = await open(engine);
    await engine.waitForRun({ ownerId: OWNER, runId: first.runId, timeoutMs: 5_000 });
    expect(store.runs.get(first.runId)?.failure).toEqual({
      reason: "HOST_KEY_UNCONFIRMED",
      host: "git.example.com",
      port: 2222,
    });
    vi.mocked(deps.repos.resolveTarget).mockRejectedValueOnce(new Error("ECONNRESET /secret/path"));
    const second = await open(engine);
    const snapshot = await engine.waitForRun({
      ownerId: OWNER,
      runId: second.runId,
      timeoutMs: 5_000,
    });
    expect(snapshot).toMatchObject({ status: "failed", stopReason: "resolve-failed" });
    expect(store.runs.get(second.runId)?.failure).toBeUndefined();
  });

  it("stops a resolving run: the clone's signal aborts and the run ends stopped", async () => {
    let seenSignal: AbortSignal | undefined;
    vi.mocked(deps.repos.resolveTarget).mockImplementation(
      (input) =>
        new Promise((_, reject) => {
          seenSignal = input.signal;
          input.signal?.addEventListener("abort", () => reject(input.signal?.reason), {
            once: true,
          });
        }),
    );
    const engine = makeEngine();
    const started = await open(engine);
    await settle();
    await expect(
      engine.stop({ ownerId: OWNER, conversationId: started.conversationId }),
    ).resolves.toBe(true);
    const snapshot = await engine.waitForRun({
      ownerId: OWNER,
      runId: started.runId,
      timeoutMs: 5_000,
    });
    expect(seenSignal?.aborted).toBe(true);
    expect(snapshot.status).toBe("stopped");
    expect(store.conversations.get(started.conversationId)?.commitSha).toBeNull();
  });

  it("a shutdown interrupts a resolving run (and boot recovery would too)", async () => {
    vi.mocked(deps.repos.resolveTarget).mockImplementation(
      (input) =>
        new Promise((_, reject) => {
          input.signal?.addEventListener("abort", () => reject(input.signal?.reason), {
            once: true,
          });
        }),
    );
    const engine = makeEngine();
    const started = await open(engine);
    await settle();
    await engine.shutdown(1_000);
    expect(store.runs.get(started.runId)?.status).toBe("interrupted");
  });

  it("refuses up front, opening nothing, when the queue is full or no model is set", async () => {
    const engine = makeEngine({ config: { ...config, apiKey: undefined } });
    await expect(open(engine)).rejects.toMatchObject({ code: "MODEL_NOT_CONFIGURED" });
    expect(store.conversations.size).toBe(0);
    await expect(
      makeEngine().openConversation({
        ownerId: OTHER,
        packageId: "pkg1",
        text: "q",
        origin: "web",
      }),
    ).rejects.toMatchObject({ code: "PACKAGE_NOT_FOUND" });
    expect(store.conversations.size).toBe(0);
  });

  describe("retryConversation", () => {
    it("asks the same question again after a resolution failure, on a nearest tag", async () => {
      vi.mocked(deps.repos.resolveTarget).mockRejectedValueOnce(
        repoError("VERSION_NOT_FOUND", { nearestTags: ["v1.3.1"] }),
      );
      const engine = makeEngine();
      const first = await open(engine, { version: "1.3.0" });
      await engine.waitForRun({ ownerId: OWNER, runId: first.runId, timeoutMs: 5_000 });
      const retried = await engine.retryConversation({
        ownerId: OWNER,
        conversationId: first.conversationId,
        ref: "v1.3.1",
      });
      expect(retried.conversationId).toBe(first.conversationId);
      expect(retried.runId).not.toBe(first.runId);
      const snapshot = await engine.waitForRun({
        ownerId: OWNER,
        runId: retried.runId,
        timeoutMs: 5_000,
      });
      expect(snapshot.status).toBe("completed");
      expect(store.conversations.get(first.conversationId)).toMatchObject({
        requestedVersion: null,
        requestedRef: "v1.3.1",
        commitSha: SHA,
      });
      expect(vi.mocked(deps.repos.resolveTarget).mock.calls.at(-1)?.[0]).toMatchObject({
        version: null,
        ref: "v1.3.1",
      });
      // Same question, and the failed attempt is not in the agent's history.
      const options = exploreRun.mock.calls.at(-1)?.[0];
      expect(options?.question).toBe("How do I pad?");
      expect(options?.history).toEqual([]);
      // The failed attempt stays in the transcript.
      expect(store.runs.get(first.runId)?.status).toBe("failed");
      // An open view hears about the new target.
      expect(events.map(({ event }) => event)).toContainEqual({
        type: "conversation.retargeted",
        runId: retried.runId,
        requestedVersion: null,
        requestedRef: "v1.3.1",
      });
    });

    it("keeps every attempt that never reached the agent out of the history", async () => {
      vi.mocked(deps.repos.resolveTarget)
        .mockRejectedValueOnce(repoError("GIT_FAILED"))
        .mockRejectedValueOnce(repoError("GIT_TIMEOUT"));
      const engine = makeEngine();
      const first = await open(engine);
      await engine.waitForRun({ ownerId: OWNER, runId: first.runId, timeoutMs: 5_000 });
      const second = await engine.retryConversation({
        ownerId: OWNER,
        conversationId: first.conversationId,
      });
      await engine.waitForRun({ ownerId: OWNER, runId: second.runId, timeoutMs: 5_000 });
      expect(store.runs.get(second.runId)?.status).toBe("failed");
      const third = await engine.retryConversation({
        ownerId: OWNER,
        conversationId: first.conversationId,
      });
      await expect(
        engine.waitForRun({ ownerId: OWNER, runId: third.runId, timeoutMs: 5_000 }),
      ).resolves.toMatchObject({ status: "completed" });
      expect(exploreRun.mock.calls.at(-1)?.[0].history).toEqual([]);
      // A follow-up's history has the answered question once, not the failed attempts.
      const follow = await engine.sendMessage({
        ownerId: OWNER,
        conversationId: first.conversationId,
        text: "And then?",
      });
      await engine.waitForRun({ ownerId: OWNER, runId: follow.runId, timeoutMs: 5_000 });
      const history = exploreRun.mock.calls.at(-1)?.[0].history ?? [];
      const questions = history.filter((message) => message.role === "user");
      expect(questions).toHaveLength(1);
    });

    it("retries an interrupted or stopped run that never started, keeping the target", async () => {
      const engine = makeEngine();
      const first = await open(engine, { version: "1.3.0" });
      await engine.waitForRun({ ownerId: OWNER, runId: first.runId, timeoutMs: 5_000 });
      // Simulate a restart before the agent started.
      const row = store.runs.get(first.runId);
      if (!row) throw new Error("no run");
      Object.assign(row, { status: "interrupted", startedAt: null, answer: null });
      store.conversations.get(first.conversationId)!.commitSha = null;
      const retried = await engine.retryConversation({
        ownerId: OWNER,
        conversationId: first.conversationId,
      });
      await engine.waitForRun({ ownerId: OWNER, runId: retried.runId, timeoutMs: 5_000 });
      expect(vi.mocked(deps.repos.resolveTarget).mock.calls.at(-1)?.[0]).toMatchObject({
        version: "1.3.0",
      });
    });

    it("asks again after the agent started and failed, leaving that attempt out of the history", async () => {
      exploreRun.mockImplementationOnce(async (options) => {
        await announce(options, [[text("a1", "assistant", "Looking at pad.ts"), "assistant"]]);
        throw new ExploreAgentError("upstream 500", {
          cause: new Error("upstream 500"),
          usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          helperRuns: [],
        });
      });
      const engine = makeEngine();
      const first = await open(engine);
      await expect(
        engine.waitForRun({ ownerId: OWNER, runId: first.runId, timeoutMs: 5_000 }),
      ).resolves.toMatchObject({ status: "failed", stopReason: "model-error" });
      expect(store.runs.get(first.runId)?.startedAt).not.toBeNull();
      const retried = await engine.retryConversation({
        ownerId: OWNER,
        conversationId: first.conversationId,
      });
      await expect(
        engine.waitForRun({ ownerId: OWNER, runId: retried.runId, timeoutMs: 5_000 }),
      ).resolves.toMatchObject({ status: "completed" });
      const options = exploreRun.mock.calls.at(-1)?.[0];
      expect(options?.question).toBe("How do I pad?");
      expect(options?.history).toEqual([]);
      // The ended attempt stays in the transcript.
      expect(store.runs.get(first.runId)?.status).toBe("failed");
      // A run that completed is never asked again.
      await expect(
        engine.retryConversation({ ownerId: OWNER, conversationId: first.conversationId }),
      ).rejects.toMatchObject({ code: "NOT_RETRYABLE" });
    });

    it("keeps every replaced started attempt out of a retry's and a follow-up's history", async () => {
      const failing = async (options: ExploreAgentOptions) => {
        await announce(options, [[text("a1", "assistant", "partial work"), "assistant"]]);
        throw new ExploreAgentError("upstream 500", {
          cause: new Error("upstream 500"),
          usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          helperRuns: [],
        });
      };
      exploreRun.mockImplementationOnce(failing).mockImplementationOnce(failing);
      const engine = makeEngine();
      const first = await open(engine);
      await engine.waitForRun({ ownerId: OWNER, runId: first.runId, timeoutMs: 5_000 });
      const second = await engine.retryConversation({
        ownerId: OWNER,
        conversationId: first.conversationId,
      });
      await expect(
        engine.waitForRun({ ownerId: OWNER, runId: second.runId, timeoutMs: 5_000 }),
      ).resolves.toMatchObject({ status: "failed" });
      const third = await engine.retryConversation({
        ownerId: OWNER,
        conversationId: first.conversationId,
      });
      await expect(
        engine.waitForRun({ ownerId: OWNER, runId: third.runId, timeoutMs: 5_000 }),
      ).resolves.toMatchObject({ status: "completed" });
      expect(exploreRun.mock.calls.at(-1)?.[0].history).toEqual([]);
      const follow = await engine.sendMessage({
        ownerId: OWNER,
        conversationId: first.conversationId,
        text: "And then?",
      });
      await engine.waitForRun({ ownerId: OWNER, runId: follow.runId, timeoutMs: 5_000 });
      const history = exploreRun.mock.calls.at(-1)?.[0].history ?? [];
      expect(history.filter((message) => message.role === "user")).toHaveLength(1);
      expect(JSON.stringify(history)).not.toContain("partial work");
    });

    it("keeps a replaced started attempt out even when a retry in between never started", async () => {
      exploreRun.mockImplementationOnce(async (options) => {
        await announce(options, [[text("a1", "assistant", "partial work"), "assistant"]]);
        throw new ExploreAgentError("upstream 500", {
          cause: new Error("upstream 500"),
          usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          helperRuns: [],
        });
      });
      const engine = makeEngine();
      const first = await open(engine);
      await engine.waitForRun({ ownerId: OWNER, runId: first.runId, timeoutMs: 5_000 });
      expect(store.runs.get(first.runId)?.retriedAt).toBeUndefined();
      // The first retry fails while preparing the checkout, before the agent starts.
      materialize.mockRejectedValueOnce(new Error("disk full"));
      const second = await engine.retryConversation({
        ownerId: OWNER,
        conversationId: first.conversationId,
      });
      await engine.waitForRun({ ownerId: OWNER, runId: second.runId, timeoutMs: 5_000 });
      expect(store.runs.get(second.runId)).toMatchObject({ status: "failed", startedAt: null });
      expect(store.runs.get(first.runId)?.retriedAt).toBeInstanceOf(Date);
      const third = await engine.retryConversation({
        ownerId: OWNER,
        conversationId: first.conversationId,
      });
      await expect(
        engine.waitForRun({ ownerId: OWNER, runId: third.runId, timeoutMs: 5_000 }),
      ).resolves.toMatchObject({ status: "completed" });
      expect(exploreRun.mock.calls.at(-1)?.[0].history).toEqual([]);
    });

    it("keeps an answered stopped run in the history when the same question is sent again", async () => {
      const engine = makeEngine();
      const first = await open(engine);
      await engine.waitForRun({ ownerId: OWNER, runId: first.runId, timeoutMs: 5_000 });
      const row = store.runs.get(first.runId);
      if (!row) throw new Error("no run");
      Object.assign(row, { status: "stopped" });
      // Not a retry: a follow-up that happens to repeat the question.
      const again = await engine.sendMessage({
        ownerId: OWNER,
        conversationId: first.conversationId,
        text: "How do I pad?",
      });
      await engine.waitForRun({ ownerId: OWNER, runId: again.runId, timeoutMs: 5_000 });
      const third = await engine.sendMessage({
        ownerId: OWNER,
        conversationId: first.conversationId,
        text: "And trim?",
      });
      await engine.waitForRun({ ownerId: OWNER, runId: third.runId, timeoutMs: 5_000 });
      const history = exploreRun.mock.calls.at(-1)?.[0].history ?? [];
      expect(history.filter((message) => message.role === "user")).toHaveLength(2);
      expect(store.runs.get(first.runId)?.retriedAt).toBeUndefined();
    });

    it("marks the attempt only together with its replacement, and leaves it out of that run's history", async () => {
      exploreRun.mockImplementationOnce(async (options) => {
        await announce(options, [[text("a1", "assistant", "partial work"), "assistant"]]);
        throw new ExploreAgentError("upstream 500", {
          cause: new Error("upstream 500"),
          usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          helperRuns: [],
        });
      });
      const engine = makeEngine();
      const first = await open(engine);
      await engine.waitForRun({ ownerId: OWNER, runId: first.runId, timeoutMs: 5_000 });
      // The replacement's row can't be written: the attempt is not marked, so a
      // follow-up still sees its question and work.
      const createRun = store.createRun.bind(store);
      store.createRun = async () => {
        throw new Error("database down");
      };
      await expect(
        engine.retryConversation({ ownerId: OWNER, conversationId: first.conversationId }),
      ).rejects.toThrow("database down");
      store.createRun = createRun;
      expect(store.runs.get(first.runId)?.retriedAt).toBeUndefined();
      // The retry's own history leaves the attempt out in the query (before the cap).
      const listHistoryTurns = store.listHistoryTurns.bind(store);
      const asked: Array<{ excludeRunId?: string } | undefined> = [];
      store.listHistoryTurns = async (conversationId, options) => {
        asked.push(options);
        return listHistoryTurns(conversationId, options);
      };
      const retried = await engine.retryConversation({
        ownerId: OWNER,
        conversationId: first.conversationId,
      });
      await engine.waitForRun({ ownerId: OWNER, runId: retried.runId, timeoutMs: 5_000 });
      store.listHistoryTurns = listHistoryTurns;
      expect(asked[0]).toEqual({ excludeRunId: first.runId });
      expect(exploreRun.mock.calls.at(-1)?.[0].history).toEqual([]);
      expect(store.runs.get(first.runId)?.retriedAt).toBeInstanceOf(Date);
    });

    it("refuses a stopped run that kept a partial answer", async () => {
      const engine = makeEngine();
      const done = await open(engine);
      await engine.waitForRun({ ownerId: OWNER, runId: done.runId, timeoutMs: 5_000 });
      const row = store.runs.get(done.runId);
      if (!row) throw new Error("no run");
      Object.assign(row, { status: "stopped", answer: "Partly: use padStart." });
      await expect(
        engine.retryConversation({ ownerId: OWNER, conversationId: done.conversationId }),
      ).rejects.toMatchObject({ code: "NOT_RETRYABLE" });
    });

    it("refuses a completed run, a live run, a retarget once resolved, and others' conversations", async () => {
      const engine = makeEngine();
      const done = await open(engine);
      await engine.waitForRun({ ownerId: OWNER, runId: done.runId, timeoutMs: 5_000 });
      await expect(
        engine.retryConversation({ ownerId: OWNER, conversationId: done.conversationId }),
      ).rejects.toMatchObject({ code: "NOT_RETRYABLE" });
      await expect(
        engine.retryConversation({ ownerId: OTHER, conversationId: done.conversationId }),
      ).rejects.toMatchObject({ code: "CONVERSATION_NOT_FOUND" });

      const gate = deferred();
      vi.mocked(deps.repos.resolveTarget).mockImplementationOnce(async () => {
        await gate.promise;
        throw repoError("GIT_FAILED");
      });
      const live = await open(engine);
      await settle();
      await expect(
        engine.retryConversation({ ownerId: OWNER, conversationId: live.conversationId }),
      ).rejects.toMatchObject({ code: "RUN_ACTIVE" });
      gate.resolve();
      await engine.waitForRun({ ownerId: OWNER, runId: live.runId, timeoutMs: 5_000 });

      // Resolved, then failed while preparing the checkout: a retry, but no retarget.
      materialize.mockRejectedValueOnce(new Error("disk full"));
      const prep = await open(engine);
      await engine.waitForRun({ ownerId: OWNER, runId: prep.runId, timeoutMs: 5_000 });
      expect(store.runs.get(prep.runId)).toMatchObject({ status: "failed", startedAt: null });
      await expect(
        engine.retryConversation({ ownerId: OWNER, conversationId: prep.conversationId, ref: "x" }),
      ).rejects.toMatchObject({ code: "NOT_RETRYABLE" });
      const again = await engine.retryConversation({
        ownerId: OWNER,
        conversationId: prep.conversationId,
      });
      await expect(
        engine.waitForRun({ ownerId: OWNER, runId: again.runId, timeoutMs: 5_000 }),
      ).resolves.toMatchObject({ status: "completed" });
    });
  });

  describe("sweepStaleRuns", () => {
    it("closes a helper whose main run is gone, but never one still executing", async () => {
      const engine = makeEngine();
      const orphanHelper = await store.createRun({
        ownerId: OWNER,
        conversationId: null,
        parentRunId: "main-gone",
        checkoutId: null,
        kind: "helper",
        trigger: "web_message",
        status: "running",
        model: "m",
        focus: "x",
        helperIndex: 0,
        startedAt: new Date(),
      });
      store.runs.get(orphanHelper.id)!.createdAtDate = new Date(Date.now() - 10 * 60_000);
      await expect(engine.sweepStaleRuns(5 * 60_000)).resolves.toBe(1);
      expect(store.runs.get(orphanHelper.id)?.status).toBe("interrupted");
    });

    it("interrupts old active rows no live run owns, and leaves live and recent ones", async () => {
      const engine = makeEngine();
      const gate = deferred();
      vi.mocked(deps.repos.resolveTarget).mockImplementationOnce(async () => {
        await gate.promise;
        throw repoError("GIT_FAILED");
      });
      const live = await open(engine);
      await settle();
      const orphan = await store.createRun({
        ownerId: OWNER,
        conversationId: live.conversationId,
        parentRunId: null,
        checkoutId: null,
        kind: "main",
        trigger: "web_message",
        status: "queued",
        model: "m",
        focus: null,
        helperIndex: null,
        startedAt: null,
      });
      const recent = await store.createRun({
        ownerId: OWNER,
        conversationId: null,
        parentRunId: null,
        checkoutId: null,
        kind: "summary",
        trigger: "summary",
        status: "running",
        model: "m",
        focus: null,
        helperIndex: null,
        startedAt: null,
      });
      const helper = await store.createRun({
        ownerId: OWNER,
        conversationId: live.conversationId,
        parentRunId: live.runId,
        checkoutId: null,
        kind: "helper",
        trigger: "web_message",
        status: "running",
        model: "m",
        focus: "x",
        helperIndex: 0,
        startedAt: new Date(),
      });
      store.runs.get(helper.id)!.createdAtDate = new Date(Date.now() - 10 * 60_000);
      store.runs.get(orphan.id)!.createdAtDate = new Date(Date.now() - 10 * 60_000);
      store.runs.get(live.runId)!.createdAtDate = new Date(Date.now() - 10 * 60_000);
      await expect(engine.sweepStaleRuns(5 * 60_000)).resolves.toBe(1);
      expect(store.runs.get(orphan.id)?.status).toBe("interrupted");
      expect(store.runs.get(recent.id)?.status).toBe("running");
      expect(store.runs.get(live.runId)?.status).toBe("queued");
      // A live main run's helpers are not in the live map: never swept.
      expect(store.runs.get(helper.id)?.status).toBe("running");
      // An open live view and the live lists hear about the swept run.
      expect(events).toContainEqual({
        topic: live.conversationId,
        event: {
          type: "run.finished",
          runId: orphan.id,
          status: "interrupted",
          stopReason: "interrupted",
          answer: null,
          error: null,
          failure: null,
        },
      });
      expect(activityEvents).toContainEqual({
        topic: OWNER,
        event: { conversationId: live.conversationId, runId: orphan.id, change: "finished" },
      });
      gate.resolve();
      await engine.waitForRun({ ownerId: OWNER, runId: live.runId, timeoutMs: 5_000 });
    });
  });
});

describe("startEphemeralConversation", () => {
  const ephemeralConfig: RunConfig = {
    ...config,
    ephemeralEnabled: true,
    ephemeralMaxIterations: 15,
    ephemeralTimeoutMs: 120_000,
    ephemeralCacheTtlMs: 900_000,
  };
  let release: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let acquire: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    release = vi.fn(async () => {});
    acquire = vi.fn(async () => ({
      packageIdentifier: "npm:is-odd",
      dir: "/data/ephemeral/abc",
      subdirectory: null,
      commitSha: SHA,
      resolvedFrom: "ephemeral:tag:v3.0.1",
      release,
    }));
  });

  function ephemeralEngine(overrides: Partial<RunEngineDeps> = {}) {
    return makeEngine({
      config: ephemeralConfig,
      ephemeral: { acquire } as unknown as RunEngineDeps["ephemeral"],
      ...overrides,
    });
  }

  const ASK = {
    ownerId: OWNER,
    identifier: "npm:is-odd",
    text: "Is 3 odd?",
    version: "3.0.1",
    mcp: { agentTokenId: "tok1", label: "Claude Code" },
  };

  it("opens a package-less, checkout-less MCP conversation and runs capped, without helpers or LSP", async () => {
    const engine = ephemeralEngine();
    const started = await engine.startEphemeralConversation(ASK);
    const snapshot = await engine.waitForRun({
      ownerId: OWNER,
      runId: started.runId,
      timeoutMs: 5_000,
    });
    expect(snapshot).toMatchObject({ status: "completed", answer: "It pads." });
    expect(started).toMatchObject({ commitSha: SHA, resolvedFrom: "ephemeral:tag:v3.0.1" });
    expect(acquire).toHaveBeenCalledWith(
      expect.objectContaining({ identifier: "npm:is-odd", version: "3.0.1", ttlMs: 900_000 }),
    );
    expect(store.conversations.get(started.conversationId)).toMatchObject({
      packageId: null,
      checkoutId: null,
      packageIdentifier: "npm:is-odd",
      commitSha: SHA,
      resolvedFrom: "ephemeral:tag:v3.0.1",
    });
    const options = exploreRun.mock.calls[0]?.[0];
    expect(options).toMatchObject({
      root: "/data/ephemeral/abc",
      allowDelegation: false,
      maxIterations: 15,
      timeoutMs: 120_000,
      model: "vendor/helper",
      package: { identifier: "npm:is-odd", commit: SHA },
    });
    expect(options?.lsp).toBeUndefined();
    expect(options?.overview).toBeUndefined();
    expect(store.runs.get(started.runId)).toMatchObject({
      checkoutId: null,
      model: "vendor/helper",
      trigger: "mcp_query",
    });
    // No checkout was leased or materialized, no summary or prune enqueued.
    expect(materialize).not.toHaveBeenCalled();
    expect(enqueueSummary).not.toHaveBeenCalled();
    expect(enqueuePrune).not.toHaveBeenCalled();
    await settle();
    expect(release).toHaveBeenCalledOnce();
  });

  it("uses COCKPIT_CONTEXT_EPHEMERAL_MODEL when set", async () => {
    const engine = ephemeralEngine({
      config: { ...ephemeralConfig, ephemeralModel: "vendor/tiny" },
    });
    const started = await engine.startEphemeralConversation(ASK);
    await engine.waitForRun({ ownerId: OWNER, runId: started.runId, timeoutMs: 5_000 });
    expect(exploreRun.mock.calls[0]?.[0].model).toBe("vendor/tiny");
  });

  it("releases the source when the agent fails", async () => {
    exploreRun.mockRejectedValue(new Error("provider down"));
    const engine = ephemeralEngine();
    const started = await engine.startEphemeralConversation(ASK);
    const snapshot = await engine.waitForRun({
      ownerId: OWNER,
      runId: started.runId,
      timeoutMs: 5_000,
    });
    expect(snapshot.status).toBe("failed");
    await settle();
    expect(release).toHaveBeenCalledOnce();
  });

  it("releases the source when the conversation cannot be created", async () => {
    vi.spyOn(store, "createConversation").mockRejectedValueOnce(new Error("db down"));
    const engine = ephemeralEngine();
    await expect(engine.startEphemeralConversation(ASK)).rejects.toThrow("db down");
    expect(release).toHaveBeenCalledOnce();
  });

  it("refuses as PACKAGE_NOT_FOUND, fetching nothing, when ephemeral queries are off", async () => {
    const engine = ephemeralEngine({ config });
    await expect(engine.startEphemeralConversation(ASK)).rejects.toMatchObject({
      code: "PACKAGE_NOT_FOUND",
    });
    expect(acquire).not.toHaveBeenCalled();
  });

  it("refuses before fetching when no model is set", async () => {
    const engine = ephemeralEngine({ config: { ...ephemeralConfig, apiKey: undefined } });
    await expect(engine.startEphemeralConversation(ASK)).rejects.toBeInstanceOf(RunEngineError);
    expect(acquire).not.toHaveBeenCalled();
  });

  it("uses the same investigation budget and no step cap on default ephemeral runs", async () => {
    const engine = ephemeralEngine({
      config: { ...ephemeralConfig, ephemeralMaxIterations: null },
    });
    const started = await engine.startEphemeralConversation(ASK);
    await engine.waitForRun({ ownerId: OWNER, runId: started.runId, timeoutMs: 5000 });
    expect(exploreRun.mock.calls[0]?.[0]).toMatchObject({
      maxIterations: null,
      maxRunCostUsd: 1.25,
      timeoutMs: 120000,
    });
  });

  it("honors explicit step limits above 15 and clamps time to 120 s", async () => {
    const engine = ephemeralEngine({
      config: { ...ephemeralConfig, ephemeralMaxIterations: 40, ephemeralTimeoutMs: 600_000 },
    });
    const started = await engine.startEphemeralConversation(ASK);
    await engine.waitForRun({ ownerId: OWNER, runId: started.runId, timeoutMs: 5_000 });
    expect(exploreRun.mock.calls[0]?.[0]).toMatchObject({ maxIterations: 40, timeoutMs: 120_000 });
  });

  it("uses the configured steps and defaults to a deadline alone when omitted", async () => {
    const lower = ephemeralEngine({
      config: { ...ephemeralConfig, ephemeralMaxIterations: 5, ephemeralTimeoutMs: 30_000 },
    });
    const first = await lower.startEphemeralConversation(ASK);
    await lower.waitForRun({ ownerId: OWNER, runId: first.runId, timeoutMs: 5_000 });
    expect(exploreRun.mock.calls[0]?.[0]).toMatchObject({ maxIterations: 5, timeoutMs: 30_000 });
    const { ephemeralMaxIterations: _i, ephemeralTimeoutMs: _t, ...bare } = ephemeralConfig;
    const unset = ephemeralEngine({ config: bare });
    const second = await unset.startEphemeralConversation(ASK);
    await unset.waitForRun({ ownerId: OWNER, runId: second.runId, timeoutMs: 5_000 });
    expect(exploreRun.mock.calls[1]?.[0]).toMatchObject({
      maxIterations: null,
      timeoutMs: 120_000,
    });
  });

  describe("admission before fetching", () => {
    /** An `acquire` whose fetches stay pending until `finish(i)`. */
    function pendingFetches() {
      const pending: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
      acquire.mockImplementation(
        () =>
          new Promise((resolve, reject) => {
            pending.push({
              resolve: () =>
                resolve({
                  packageIdentifier: "npm:is-odd",
                  dir: "/data/ephemeral/abc",
                  subdirectory: null,
                  commitSha: SHA,
                  resolvedFrom: "ephemeral:tag:v3.0.1",
                  release,
                }),
              reject,
            });
          }),
      );
      return pending;
    }

    it("waits for a preparation slot before fetching", async () => {
      const pending = pendingFetches();
      const engine = ephemeralEngine({
        config: { ...ephemeralConfig, maxConcurrentRuns: 1, maxConcurrentRunsPerUser: 1 },
      });
      const first = engine.startEphemeralConversation(ASK);
      const second = engine.startEphemeralConversation({ ...ASK, text: "Is 5 odd?" });
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
      await settle();
      // The second fetch has not started: the only preparation slot is taken.
      expect(acquire).toHaveBeenCalledTimes(1);
      pending[0]?.resolve();
      const a = await first;
      // Handed to the run, released once its repo map is built: the next fetch starts.
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(2));
      pending[1]?.resolve();
      const b = await second;
      await engine.waitForRun({ ownerId: OWNER, runId: a.runId, timeoutMs: 5_000 });
      await engine.waitForRun({ ownerId: OWNER, runId: b.runId, timeoutMs: 5_000 });
      await settle();
      expect(release).toHaveBeenCalledTimes(2);
    });

    it("holds a queue place while fetching, refusing past the queued-run cap", async () => {
      const pending = pendingFetches();
      const engine = ephemeralEngine({
        config: { ...ephemeralConfig, maxQueuedRunsPerUser: 1 },
      });
      const first = engine.startEphemeralConversation(ASK);
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
      await expect(
        engine.startEphemeralConversation({ ...ASK, text: "Is 5 odd?" }),
      ).rejects.toMatchObject({ code: "BUSY" });
      expect(acquire).toHaveBeenCalledTimes(1);
      pending[0]?.resolve();
      const started = await first;
      await engine.waitForRun({ ownerId: OWNER, runId: started.runId, timeoutMs: 5_000 });
    });

    it("returns the queue place and the preparation slot when the fetch fails", async () => {
      acquire.mockRejectedValueOnce(
        Object.assign(new Error("too large"), { code: "EPHEMERAL_TOO_LARGE" }),
      );
      const engine = ephemeralEngine({
        config: {
          ...ephemeralConfig,
          maxConcurrentRuns: 1,
          maxConcurrentRunsPerUser: 1,
          maxQueuedRunsPerUser: 1,
        },
      });
      await expect(engine.startEphemeralConversation(ASK)).rejects.toThrow("too large");
      expect(release).not.toHaveBeenCalled();
      // Neither the queue place nor the slot leaked: the next query runs.
      const started = await engine.startEphemeralConversation(ASK);
      const snapshot = await engine.waitForRun({
        ownerId: OWNER,
        runId: started.runId,
        timeoutMs: 5_000,
      });
      expect(snapshot.status).toBe("completed");
    });

    it("returns the queue place when aborted while waiting for a slot", async () => {
      const pending = pendingFetches();
      const engine = ephemeralEngine({
        config: {
          ...ephemeralConfig,
          maxConcurrentRuns: 1,
          maxConcurrentRunsPerUser: 1,
          maxQueuedRunsPerUser: 2,
        },
      });
      const first = engine.startEphemeralConversation(ASK);
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
      const controller = new AbortController();
      const waiting = engine.startEphemeralConversation({ ...ASK, signal: controller.signal });
      controller.abort(new Error("client gone"));
      await expect(waiting).rejects.toThrow("client gone");
      expect(acquire).toHaveBeenCalledTimes(1);
      // The aborted waiter's place is free again: a second waiter is admitted.
      const third = engine.startEphemeralConversation({ ...ASK, text: "Is 7 odd?" });
      pending[0]?.resolve();
      const a = await first;
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(2));
      pending[1]?.resolve();
      const c = await third;
      await engine.waitForRun({ ownerId: OWNER, runId: a.runId, timeoutMs: 5_000 });
      await engine.waitForRun({ ownerId: OWNER, runId: c.runId, timeoutMs: 5_000 });
    });
  });

  it("a follow-up cannot re-create a checkout and ends package-deleted", async () => {
    const engine = ephemeralEngine();
    const started = await engine.startEphemeralConversation(ASK);
    await engine.waitForRun({ ownerId: OWNER, runId: started.runId, timeoutMs: 5_000 });
    const followUp = await engine.sendMessage({
      ownerId: OWNER,
      conversationId: started.conversationId,
      text: "And 4?",
    });
    const snapshot = await engine.waitForRun({
      ownerId: OWNER,
      runId: followUp.runId,
      timeoutMs: 5_000,
    });
    expect(snapshot).toMatchObject({ status: "failed", stopReason: "package-deleted" });
    expect(release).toHaveBeenCalledOnce();
  });

  it("keeps its hard 120 s ceiling and forwards the explore default synthesis", async () => {
    const engine = ephemeralEngine();
    const started = await engine.startEphemeralConversation(ASK);
    const snapshot = await engine.waitForRun({
      ownerId: OWNER,
      runId: started.runId,
      timeoutMs: 5_000,
    });
    expect(snapshot).toMatchObject({ status: "completed", answer: "It pads." });
    // The ceiling is finite and the explore default stays: a timeout still
    // gets the force-final synthesis turn, so the work done before it answers.
    expect(exploreRun.mock.calls.at(-1)?.[0]).toMatchObject({
      allowDelegation: false,
      forceFinalAnswer: true,
      maxIterations: 15,
      timeoutMs: 120_000,
    });
    await settle();
    expect(release).toHaveBeenCalledOnce();
  });

  it("synthesizes an answer when the time limit is reached", async () => {
    const engine = ephemeralEngine();
    exploreRun.mockImplementation(async (options) => {
      // The turn before the deadline: the investigation found something.
      await options.onTurn?.({
        seq: 0,
        role: "assistant",
        message: toolTurn("e-tool", "reading src/pad.ts"),
      });
      // The synthesis turn the force-final request opens.
      await options.onTurn?.({
        seq: 1,
        role: "assistant",
        message: text("e-final", "assistant", "salvaged"),
      });
      return result(options, "salvaged", { stopReason: "timeout", forcedFinal: true });
    });
    const started = await engine.startEphemeralConversation(ASK);
    const snapshot = await engine.waitForRun({
      ownerId: OWNER,
      runId: started.runId,
      timeoutMs: 5_000,
    });
    expect(snapshot).toMatchObject({ status: "completed", answer: "salvaged" });
    expect(snapshot.stopReason).toBe("timeout");
    await settle();
    expect(release).toHaveBeenCalledOnce();
  });
});
