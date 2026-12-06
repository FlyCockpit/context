import { formatApiUsdMicros } from "@cockpit-context/config/spend";
import prisma, { type Prisma } from "@cockpit-context/db";
import { env } from "@cockpit-context/env/server";
import {
  getRunEngine,
  partsFromJson,
  type RunEvent,
  runFailureFromJson,
} from "@cockpit-context/runs";
import { z } from "zod";

import { protectedProcedure } from "../index";
import { ACTIVE_RUN_STATUSES, ongoingWhere } from "../lib/conversation-activity";
import { reasonError, withDomainErrors } from "../lib/domain-errors";
import { openLiveStream } from "../lib/live-streams";
import { findOwnedOrThrow } from "../lib/ownership";
import { lower } from "../lib/packages";
import {
  cursorPage,
  cursorPageInput,
  cursorTokenSchema,
  pageTake,
  withCursor,
} from "../lib/pagination";
import { createProcedureBudget } from "../lib/procedure-budget";
import { cockpitContextRateBudget } from "../lib/rate-budgets";
import { entityId } from "../lib/schemas";
import { getUserSpendSummary } from "../lib/spend";

/**
 * Conversations with the investigation agent (docs/product.md). Only
 * their owner ever reads them — admins included (docs/access-matrix.md).
 * Every query is scoped by `ownerId = session.user.id`, and every engine
 * call passes that id so the engine scopes too; a foreign id is NOT_FOUND.
 */

/**
 * One point per run started from the web: a new conversation or a
 * follow-up. Each is a full explore-agent run (model spend), on top of the
 * engine's per-user concurrency cap. The default 60 per hour
 * (`COCKPIT_CONTEXT_RUNS_PER_HOUR`) is a question a minute;
 * fail-closed because each point spends.
 */
const consumeRunBudget = createProcedureBudget({
  keyPrefix: "rl:conversations-run",
  budget: () => cockpitContextRateBudget("conversationRun"),
  failClosed: true,
  overBudgetMessage: (seconds) => `Too many questions. Try again in ${seconds}s.`,
  unavailableMessage: "Asking is temporarily unavailable. Try again in a moment.",
  unavailableLog: "[conversations] run budget unavailable, failing closed:",
});

/**
 * One point per steering message: a saved turn the live run reads at its
 * next step. Only possible while the owner's own run is live, so the default
 * 120 per 10 minutes (`COCKPIT_CONTEXT_STEERS_PER_10_MINUTES`) is far above a person typing; fail-closed (unbounded writes).
 */
const consumeSteerBudget = createProcedureBudget({
  keyPrefix: "rl:conversations-steer",
  budget: () => cockpitContextRateBudget("conversationSteer"),
  failClosed: true,
  overBudgetMessage: (seconds) => `Too many steering messages. Try again in ${seconds}s.`,
  unavailableMessage: "Steering is temporarily unavailable. Try again in a moment.",
  unavailableLog: "[conversations] steer budget unavailable, failing closed:",
});

/** A conversation is finished once none of its main runs is queued or running. */
const finishedWhere = {
  AgentRuns: { none: { kind: "MAIN", status: { in: ACTIVE_RUN_STATUSES } } },
} satisfies Prisma.ConversationWhereInput;
/** The same rule as {@link ongoingWhere}, counted per row so the item flag matches its segment. */
const activeMainRunCount = {
  _count: {
    select: { AgentRuns: { where: { kind: "MAIN", status: { in: ACTIVE_RUN_STATUSES } } } },
  },
} satisfies Prisma.ConversationSelect;

/** Runs and turns returned by `get` / the `watch` snapshot. */
const MAX_RUNS = 200;
const MAX_TURNS = 5_000;
const MAX_MESSAGE_LENGTH = 20_000;
/** Same bound as the Packages and Users search boxes. */
const MAX_SEARCH_LENGTH = 200;

const messageText = z.string().trim().min(1).max(MAX_MESSAGE_LENGTH);

const runUsageSelect = {
  inputTokens: true,
  outputTokens: true,
  cachedInputTokens: true,
  costUsdMicros: true,
  unpricedCalls: true,
} satisfies Prisma.AgentRunSelect;

const latestMainRunArgs = {
  where: { kind: "MAIN" },
  orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  take: 1,
  select: {
    id: true,
    status: true,
    iterations: true,
    startedAt: true,
    finishedAt: true,
    stopReason: true,
    ...runUsageSelect,
  },
} satisfies Prisma.Conversation$AgentRunsArgs;

/** A conversation as every list shows it (`list`, `pins.list`). */
export const conversationSelect = {
  id: true,
  createdAt: true,
  title: true,
  packageId: true,
  packageIdentifier: true,
  requestedVersion: true,
  requestedRef: true,
  commitSha: true,
  resolvedFrom: true,
  checkoutId: true,
  origin: true,
  mcpConnectionLabel: true,
  lastActivityAt: true,
  AgentRuns: latestMainRunArgs,
  ...activeMainRunCount,
} satisfies Prisma.ConversationSelect;

type ConversationRow = Prisma.ConversationGetPayload<{ select: typeof conversationSelect }>;

/**
 * `get` / `watch` only: where the commit lives, for links to cited files. Only
 * the checkout's own repository, and only when it is a PUBLIC (https) clone:
 * it is the exact remote the commit came from. The package's URL is never a
 * stand-in (it can be edited later, or be a private repository's https form),
 * so a private or pruned checkout gives no links.
 */
const conversationSourceSelect = {
  Checkout: { select: { Repository: { select: { remoteUrl: true, visibility: true } } } },
} satisfies Prisma.ConversationSelect;

const conversationDetailSelect = {
  ...conversationSelect,
  ...conversationSourceSelect,
} satisfies Prisma.ConversationSelect;

/** The public https clone URL the commit came from, or null. */
function sourceUrlOf(
  row: Prisma.ConversationGetPayload<{ select: typeof conversationSourceSelect }>,
): string | null {
  const repository = row.Checkout?.Repository;
  if (repository?.visibility !== "PUBLIC") return null;
  return /^https:\/\//i.test(repository.remoteUrl) ? repository.remoteUrl : null;
}

/** `sourceUrlOf` read now (owner-scoped; null if the conversation is gone). */
async function resolvedSourceUrl(ownerId: string, conversationId: string): Promise<string | null> {
  const row = await prisma.conversation.findFirst({
    where: { id: conversationId, ownerId },
    select: conversationSourceSelect,
  });
  return row ? sourceUrlOf(row) : null;
}

function usageOf(row: {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsdMicros: number;
  unpricedCalls: number;
}) {
  return {
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cachedInputTokens: row.cachedInputTokens,
    /** The priced dispatches only: a lower bound when `unpricedCalls` > 0. */
    costUsdMicros: row.costUsdMicros,
    /** Formatted USD string (null when wholly unpriced; `>= $...` when partial). */
    costUsdFormatted: formatApiUsdMicros(row.costUsdMicros, row.unpricedCalls),
    /** True when any provider dispatch reported no cost. */
    unpriced: row.unpricedCalls > 0,
    /** Dispatches whose provider reported no cost; any at all makes the cost unknown. */
    unpricedCalls: row.unpricedCalls,
  };
}

/** A conversation's spend over every run (helpers included). */
interface ConversationCost {
  /** The priced part only: a lower bound when `unpricedCalls` > 0. */
  costUsdMicros: number;
  unpricedCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

const NO_COST: ConversationCost = {
  costUsdMicros: 0,
  unpricedCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
};

function serializeConversation(row: ConversationRow, total: ConversationCost) {
  const latest = row.AgentRuns[0] ?? null;
  return {
    id: row.id,
    createdAt: row.createdAt,
    /** The question's first line (agent-written over MCP): plain text. */
    title: row.title,
    packageId: row.packageId,
    packageIdentifier: row.packageIdentifier,
    requestedVersion: row.requestedVersion,
    requestedRef: row.requestedRef,
    commitSha: row.commitSha,
    resolvedFrom: row.resolvedFrom,
    /** False once the checkout was pruned; a follow-up re-creates it first. */
    checkoutAvailable: row.checkoutId !== null,
    origin: lower(row.origin),
    mcpConnectionLabel: row.mcpConnectionLabel,
    lastActivityAt: row.lastActivityAt,
    /** Some main run is queued or running: the `ongoing` list segment's rule. */
    ongoing: row._count.AgentRuns > 0,
    totalCostUsdMicros: total.costUsdMicros,
    totalCostUsdFormatted: formatApiUsdMicros(total.costUsdMicros, total.unpricedCalls),
    totalUnpriced: total.unpricedCalls > 0,
    /** Any unpriced call makes `totalCostUsdMicros` a lower bound, never the whole cost. */
    totalUnpricedCalls: total.unpricedCalls,
    usage: usageOf(total),
    latestRun: latest
      ? {
          id: latest.id,
          status: lower(latest.status),
          stopReason: latest.stopReason,
          iterations: latest.iterations,
          startedAt: latest.startedAt,
          finishedAt: latest.finishedAt,
          usage: usageOf(latest),
        }
      : null,
  };
}

/** Sum of every run's cost per conversation (helpers included), one query per page. */
async function totalCosts(
  ownerId: string,
  conversationIds: string[],
): Promise<Map<string, ConversationCost>> {
  if (conversationIds.length === 0) return new Map();
  const sums = await prisma.agentRun.groupBy({
    by: ["conversationId"],
    where: { ownerId, conversationId: { in: conversationIds } },
    _sum: {
      costUsdMicros: true,
      unpricedCalls: true,
      inputTokens: true,
      outputTokens: true,
      cachedInputTokens: true,
    },
  });
  return new Map(
    sums.flatMap((row) =>
      row.conversationId
        ? [
            [
              row.conversationId,
              {
                costUsdMicros: row._sum.costUsdMicros ?? 0,
                unpricedCalls: row._sum.unpricedCalls ?? 0,
                inputTokens: row._sum.inputTokens ?? 0,
                outputTokens: row._sum.outputTokens ?? 0,
                cachedInputTokens: row._sum.cachedInputTokens ?? 0,
              },
            ] as const,
          ]
        : [],
    ),
  );
}

/** List rows as the client sees them, each with its total cost (one query for all). */
export async function serializeConversationRows(ownerId: string, rows: ConversationRow[]) {
  const costs = await totalCosts(
    ownerId,
    rows.map((row) => row.id),
  );
  return rows.map((row) => serializeConversation(row, costs.get(row.id) ?? NO_COST));
}

const runSelect = {
  id: true,
  createdAt: true,
  parentRunId: true,
  kind: true,
  status: true,
  trigger: true,
  model: true,
  focus: true,
  helperIndex: true,
  stopReason: true,
  failure: true,
  iterations: true,
  startedAt: true,
  finishedAt: true,
  answer: true,
  ...runUsageSelect,
} satisfies Prisma.AgentRunSelect;

const turnSelect = {
  runId: true,
  seq: true,
  role: true,
  parts: true,
  steering: true,
  createdAt: true,
} satisfies Prisma.RunTurnSelect;

/**
 * A conversation with its runs and their saved turns, owner-scoped at every
 * level. Bounded: at most {@link MAX_RUNS} runs and {@link MAX_TURNS} turns
 * (`truncated` says when a bound was hit).
 */
async function loadConversationDetail(ownerId: string, conversationId: string) {
  const conversation = await findOwnedOrThrow({
    find: (args) => prisma.conversation.findFirst(args),
    args: { where: { id: conversationId }, select: conversationDetailSelect },
    owner: { field: "ownerId", id: ownerId },
    notFound: "Conversation not found.",
  });
  // Reserve space for live runs even if a long-lived main has many newer helpers.
  const liveIds = getRunEngine()
    .liveState(ownerId, conversation.id)
    .runs.slice()
    .sort((a, b) => Number(a.kind !== "main") - Number(b.kind !== "main"))
    .slice(0, MAX_RUNS)
    .map((run) => run.runId);
  const liveRuns =
    liveIds.length === 0
      ? []
      : await prisma.agentRun.findMany({
          where: { conversationId: conversation.id, ownerId, id: { in: liveIds } },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: MAX_RUNS,
          select: runSelect,
        });
  const recentRuns =
    liveRuns.length >= MAX_RUNS
      ? []
      : await prisma.agentRun.findMany({
          where: {
            conversationId: conversation.id,
            ownerId,
            ...(liveRuns.length ? { id: { notIn: liveRuns.map((run) => run.id) } } : {}),
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: MAX_RUNS - liveRuns.length,
          select: runSelect,
        });
  const runs = [...liveRuns, ...recentRuns].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
  );
  const turns =
    runs.length === 0
      ? []
      : await prisma.runTurn.findMany({
          where: { runId: { in: runs.map((run) => run.id) } },
          orderBy: [{ createdAt: "desc" }, { runId: "desc" }, { seq: "desc" }],
          take: MAX_TURNS,
          select: turnSelect,
        });
  const turnsByRun = new Map<string, ReturnType<typeof serializeTurn>[]>();
  for (const turn of turns) {
    const list = turnsByRun.get(turn.runId) ?? [];
    list.push(serializeTurn(turn));
    turnsByRun.set(turn.runId, list);
  }
  for (const list of turnsByRun.values()) list.sort((a, b) => a.seq - b.seq);
  const costs = (await totalCosts(ownerId, [conversation.id])).get(conversation.id) ?? NO_COST;
  return {
    ...serializeConversation(conversation, costs),
    /** The public https repository the commit came from; null when private, pruned or unresolved. */
    sourceUrl: sourceUrlOf(conversation),
    runs: runs.map((run) => ({
      id: run.id,
      createdAt: run.createdAt,
      parentRunId: run.parentRunId,
      kind: lower(run.kind),
      status: lower(run.status),
      trigger: lower(run.trigger),
      model: run.model,
      focus: run.focus,
      /** HELPER runs: the 0-based position of its brief among the main run's briefs. */
      helperIndex: run.helperIndex,
      stopReason: run.stopReason,
      /** Why a run that never reached the agent failed (a RepoError code and safe details). */
      failure: runFailureFromJson(run.failure),
      iterations: run.iterations,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      answer: run.answer,
      usage: usageOf(run),
      turns: turnsByRun.get(run.id) ?? [],
    })),
    truncated: runs.length === MAX_RUNS || turns.length === MAX_TURNS,
  };
}

function serializeTurn(turn: Prisma.RunTurnGetPayload<{ select: typeof turnSelect }>) {
  return {
    seq: turn.seq,
    role: lower(turn.role),
    parts: partsFromJson(turn.parts),
    steering: turn.steering,
    createdAt: turn.createdAt,
  };
}

function ownerOf(context: { session: { user: { id: string } } }) {
  return { field: "ownerId", id: context.session.user.id };
}

async function ownedConversation(context: { session: { user: { id: string } } }, id: string) {
  return findOwnedOrThrow({
    find: (args) => prisma.conversation.findFirst(args),
    args: { where: { id }, select: { id: true } },
    owner: ownerOf(context),
    notFound: "Conversation not found.",
  });
}

const segmentSchema = z.enum(["ongoing", "finished"]);

/**
 * `run.finished` as a client sees it: no `error` text (docs/product.md), and
 * the current source (a follow-up may have re-created a pruned checkout).
 */
type ClientRunFinished = Omit<Extract<RunEvent, { type: "run.finished" }>, "error"> & {
  sourceUrl: string | null;
};
/** `conversation.resolved` as a client sees it: with the source the commit lives in. */
type ClientConversationResolved = Extract<RunEvent, { type: "conversation.resolved" }> & {
  sourceUrl: string | null;
};
type ClientRunEvent =
  | Exclude<RunEvent, { type: "run.finished" } | { type: "conversation.resolved" }>
  | ClientRunFinished
  | ClientConversationResolved;

/**
 * Map a bus event to what `watch` sends. A run's `error` text can carry git
 * stderr, filesystem paths or provider messages, so it never leaves the
 * server (`get` leaves it out too); `stopReason` is the stable reason code.
 * The two events after which the conversation's checkout may have changed
 * (its version resolved; a run, which may have re-created a pruned checkout,
 * finished) carry `sourceUrl` (`sourceUrlOf`), read when the event is sent.
 */
async function toClientEvent(
  event: RunEvent,
  sourceUrl: () => Promise<string | null>,
): Promise<ClientRunEvent> {
  if (event.type === "conversation.resolved") return { ...event, sourceUrl: await sourceUrl() };
  if (event.type !== "run.finished") return event;
  const { error: _error, ...rest } = event;
  return { ...rest, sourceUrl: await sourceUrl() };
}

export const conversationsRouter = {
  /**
   * The instance-wide retention period (COCKPIT_CONTEXT_CONVERSATION_RETENTION_DAYS), for
   * the history page's "deleted N days after last activity" line. 0 means
   * conversations are kept until deleted. Global, not per-user.
   */
  retention: protectedProcedure.handler(() => ({
    days: env.COCKPIT_CONTEXT_CONVERSATION_RETENTION_DAYS,
  })),

  /**
   * Caller's own durable UTC monthly and daily question spend (MAIN + HELPER,
   * excluding shared SUMMARY runs) from `usage_ledger`. Survives conversation
   * deletion and retention pruning.
   */
  spendSummary: protectedProcedure.handler(({ context }) =>
    getUserSpendSummary(context.session.user.id),
  ),

  /**
   * Ongoing conversations first, then finished ones, each newest activity
   * first. The page token is `next = { segment, cursor }`: pass both back
   * unchanged (a null cursor is the first page of that segment).
   * A conversation that finishes between two pages can show up in both
   * segments (the list is live; the UI dedupes by id).
   */
  list: protectedProcedure
    .input(
      z.object({
        limit: cursorPageInput.shape.limit,
        segment: segmentSchema.default("ongoing"),
        cursor: cursorTokenSchema.nullish(),
        packageId: entityId.optional(),
        origin: z.enum(["mcp", "web"]).optional(),
        /** Case-insensitive substring of the title (the question's first line); blank = no filter. */
        search: z.string().trim().max(MAX_SEARCH_LENGTH).optional(),
      }),
    )
    .handler(async ({ input, context }) => {
      const ownerId = context.session.user.id;
      const base: Prisma.ConversationWhereInput = {
        ownerId,
        ...(input.packageId ? { packageId: input.packageId } : {}),
        ...(input.origin ? { origin: input.origin === "mcp" ? "MCP" : "WEB" } : {}),
        ...(input.search ? { title: { contains: input.search, mode: "insensitive" } } : {}),
      };
      const fetchSegment = (
        segment: z.infer<typeof segmentSchema>,
        cursor: string | undefined,
        limit: number,
      ) =>
        prisma.conversation.findMany({
          where: withCursor(
            { AND: [base, segment === "ongoing" ? ongoingWhere : finishedWhere] },
            "lastActivityAt",
            cursor,
            "desc",
          ),
          orderBy: [{ lastActivityAt: "desc" }, { id: "desc" }],
          take: pageTake(limit),
          select: conversationSelect,
        });

      const items: ConversationRow[] = [];
      let next: { segment: z.infer<typeof segmentSchema>; cursor: string | null } | null = null;
      const inputCursor = input.cursor ?? undefined;
      let finishedCursor = input.segment === "finished" ? inputCursor : undefined;
      let remaining = input.limit;

      if (input.segment === "ongoing") {
        const page = cursorPage(
          await fetchSegment("ongoing", inputCursor, input.limit),
          input.limit,
          "lastActivityAt",
        );
        items.push(...page.items);
        remaining -= page.items.length;
        if (page.nextCursor) next = { segment: "ongoing", cursor: page.nextCursor };
        finishedCursor = undefined;
      }

      if (next === null && remaining > 0) {
        const page = cursorPage(
          await fetchSegment("finished", finishedCursor, remaining),
          remaining,
          "lastActivityAt",
        );
        items.push(...page.items);
        if (page.nextCursor) next = { segment: "finished", cursor: page.nextCursor };
      } else if (next === null) {
        // The ongoing segment filled this page exactly: say whether any
        // finished conversation follows.
        const anyFinished = await prisma.conversation.findFirst({
          where: { AND: [base, finishedWhere] },
          select: { id: true },
        });
        if (anyFinished) next = { segment: "finished", cursor: null };
      }

      return { items: await serializeConversationRows(ownerId, items), next };
    }),

  get: protectedProcedure
    .input(z.object({ id: entityId }))
    .handler(async ({ input, context }) =>
      loadConversationDetail(context.session.user.id, input.id),
    ),

  /**
   * Live view: a `snapshot` (saved runs and turns, plus the engine's
   * in-memory phase, usage and in-flight assistant text), then every bus
   * event for the conversation until the client disconnects or the user is
   * banned (then `UNAUTHORIZED`, ../lib/live-streams.ts). Ownership is
   * checked before subscribing; the subscription is opened before the
   * snapshot is read so nothing published in between is lost (a turn can
   * then arrive in both; the client dedupes by run id and `seq`).
   */
  watch: protectedProcedure.input(z.object({ id: entityId })).handler(async function* ({
    input,
    context,
    signal,
  }) {
    const ownerId = context.session.user.id;
    const conversation = await ownedConversation(context, input.id);
    const engine = getRunEngine();
    const stream = await openLiveStream(ownerId, context.session.session.id, signal);
    try {
      const events = engine.bus.iterate(conversation.id, { signal: stream.signal });
      try {
        const detail = await stream.untilBanned(loadConversationDetail(ownerId, conversation.id));
        stream.assertOpen();
        yield {
          type: "snapshot" as const,
          conversation: detail,
          live: engine.liveState(ownerId, conversation.id),
        };
        // A ban ends the subscription (../lib/live-streams.ts): fail it like
        // any other request of a banned user, and drop what the bus buffered.
        for await (const event of events) {
          stream.assertOpen();
          const relayed = await toClientEvent(event, () =>
            resolvedSourceUrl(ownerId, conversation.id),
          );
          stream.assertOpen();
          yield relayed;
        }
      } finally {
        await events.return?.();
      }
      stream.assertOpen();
    } finally {
      stream.release();
    }
  }),

  /**
   * Live-list hints: `{ type: "ready" }` once subscribed, then one
   * `{ type: "activity", conversationId, runId, change }` per lifecycle or
   * progress event of the caller's own runs (never deltas or turns). The
   * topic is the session user's id, so nothing of another user's ever
   * arrives. The client re-reads `list` on these (and once on `ready`, to
   * cover anything that happened before it subscribed).
   */
  activity: protectedProcedure.handler(async function* ({ context, signal }) {
    const userId = context.session.user.id;
    const engine = getRunEngine();
    const stream = await openLiveStream(userId, context.session.session.id, signal);
    try {
      const events = engine.activity.iterate(userId, { signal: stream.signal });
      try {
        yield { type: "ready" as const };
        for await (const event of events) {
          stream.assertOpen();
          yield { type: "activity" as const, ...event };
        }
      } finally {
        await events.return?.();
      }
      stream.assertOpen();
    } finally {
      stream.release();
    }
  }),

  /**
   * Start a web conversation about an own package (spends model tokens). It
   * answers at once: the conversation opens unresolved and its first run
   * resolves the version (cloning or fetching) in its `resolving` phase,
   * shown live by `watch`. That work belongs to the run, so a slow first clone
   * never holds this request open (docs/deploy.md).
   */
  create: protectedProcedure
    .input(
      z
        .object({
          packageId: entityId,
          text: messageText,
          version: z.string().trim().min(1).max(100).optional(),
          ref: z.string().trim().min(1).max(250).optional(),
        })
        .refine((value) => !(value.version && value.ref), {
          message: "Give a version or a ref, not both",
          path: ["ref"],
        }),
    )
    .handler(async ({ input, context }) => {
      const ownerId = context.session.user.id;
      await findOwnedOrThrow({
        find: (args) => prisma.package.findFirst(args),
        args: { where: { id: input.packageId }, select: { id: true } },
        owner: ownerOf(context),
        notFound: "Package not found.",
      });
      // Charged up front on purpose: resolving a version or ref clones or
      // fetches from the user-named remote (outbound work), so a run that
      // then fails (VERSION_NOT_FOUND, HOST_KEY_UNCONFIRMED) still costs its
      // point. Otherwise unresolvable versions would be a free way to make
      // the server fetch.
      await consumeRunBudget(`user:${ownerId}`);
      return withDomainErrors(() =>
        getRunEngine().openConversation({
          ownerId,
          packageId: input.packageId,
          text: input.text,
          version: input.version ?? null,
          ref: input.ref ?? null,
          origin: "web",
        }),
      );
    }),

  /**
   * Ask the latest question again when its run ended without completing
   * (it failed, was stopped or was interrupted, before or after it reached
   * the agent). While the conversation is unresolved, a `version` or `ref`
   * may replace the target (e.g. a nearest tag). Costs a run point, as `send`.
   */
  retry: protectedProcedure
    .input(
      z
        .object({
          id: entityId,
          version: z.string().trim().min(1).max(100).optional(),
          ref: z.string().trim().min(1).max(250).optional(),
        })
        .refine((value) => !(value.version && value.ref), {
          message: "Give a version or a ref, not both",
          path: ["ref"],
        }),
    )
    .handler(async ({ input, context }) => {
      const ownerId = context.session.user.id;
      const conversation = await ownedConversation(context, input.id);
      await consumeRunBudget(`user:${ownerId}`);
      return withDomainErrors(() =>
        getRunEngine().retryConversation({
          ownerId,
          conversationId: conversation.id,
          ...(input.version ? { version: input.version } : {}),
          ...(input.ref ? { ref: input.ref } : {}),
        }),
      );
    }),

  /** Follow-up in a finished conversation. Never reaches the coding agent. */
  send: protectedProcedure
    .input(z.object({ id: entityId, text: messageText }))
    .handler(async ({ input, context }) => {
      const ownerId = context.session.user.id;
      const conversation = await ownedConversation(context, input.id);
      await consumeRunBudget(`user:${ownerId}`);
      return withDomainErrors(() =>
        getRunEngine().sendMessage({ ownerId, conversationId: conversation.id, text: input.text }),
      );
    }),

  /** Steer the live main run (CONFLICT / RUN_FINISHED once it is past steering). */
  steer: protectedProcedure
    .input(z.object({ id: entityId, text: messageText }))
    .handler(async ({ input, context }) => {
      const ownerId = context.session.user.id;
      const conversation = await ownedConversation(context, input.id);
      await consumeSteerBudget(`user:${ownerId}`);
      return withDomainErrors(() =>
        getRunEngine().steer({ ownerId, conversationId: conversation.id, text: input.text }),
      );
    }),

  stop: protectedProcedure.input(z.object({ id: entityId })).handler(async ({ input, context }) => {
    const ownerId = context.session.user.id;
    const conversation = await ownedConversation(context, input.id);
    const stopped = await withDomainErrors(() =>
      getRunEngine().stop({ ownerId, conversationId: conversation.id }),
    );
    return { stopped };
  }),

  /** Delete a conversation with its runs and turns. Refused while any run is live. */
  delete: protectedProcedure
    .input(z.object({ id: entityId }))
    .handler(async ({ input, context }) => {
      const ownerId = context.session.user.id;
      const conversation = await ownedConversation(context, input.id);
      // One statement: a run that starts after a separate check could not
      // slip in between the check and the delete.
      const { count } = await prisma.conversation.deleteMany({
        where: {
          id: conversation.id,
          ownerId,
          AgentRuns: { none: { status: { in: ACTIVE_RUN_STATUSES } } },
        },
      });
      if (count === 0) {
        throw reasonError("CONFLICT", "RUN_ACTIVE", "Stop the running investigation first.");
      }
      return { ok: true as const };
    }),
};
