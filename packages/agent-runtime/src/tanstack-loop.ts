import { randomUUID } from "node:crypto";

import {
  chat,
  convertMessagesToModelMessages,
  fromSpecTokenUsage,
  maxIterations,
  type StreamChunk,
  StreamProcessor,
  toolDefinition,
  type UIMessage,
} from "@tanstack/ai";

import { createModelAdapter, resolveMaxOutputTokens, resolvePromptCache } from "./adapters";
import { pruneAgentMessages } from "./context-prune";
import { isDeadlineAbort, startDeadline } from "./deadline";
import {
  errorFromRunErrorChunk,
  errorUsage,
  FatalToolError,
  type ProviderTokenUsage,
} from "./errors";
import { isTruncatedFinish, normalizeFinishReason } from "./finish-reason";
import { LoopGuard } from "./loop-guard";
import { createUsageTap, type RawUsage } from "./raw-usage";
import { createRetryAdapter } from "./retry-adapter";
import { executeToolWithAbort } from "./tool-execution";
import { buildRetrieveToolResultTool, serializeToolResultWithStore } from "./tools";
import type { AgentLoopOptions, AgentMessage, AgentMessagePart, AgentUsage } from "./types";

export interface TanstackLoopResult {
  messages: AgentMessage[];
  usage: AgentUsage;
  hitIterationLimit: boolean;
  limitReason?: "spending-limit" | "tool-loop";
  /**
   * The model's output hit the token ceiling (any provider spelling of `length`), so its
   * final message — plausibly a long tool call — was cut off mid-stream. Never a clean
   * finish; see the `"output-truncated"` stop reason.
   */
  outputTruncated?: boolean;
  /** Raw provider finish reason of the last completed dispatch, when reported. */
  finishReason?: string;
  /** The wall-clock deadline elapsed. */
  timedOut?: boolean;
}

const toUIMessage = (message: AgentMessage): UIMessage => ({
  id: message.id,
  role: message.role,
  parts: message.parts as UIMessage["parts"],
  createdAt: message.createdAt ? new Date(message.createdAt) : undefined,
});

/** Read the first present, finite numeric field from a raw usage object; else undefined. */
const numericField = (source: Record<string, unknown>, keys: string[]): number | undefined => {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
};

// AG-UI `activity` messages are frontend-only render state — never model input or a
// stored turn — so they are dropped rather than widening `AgentMessage.role`.
//
// `cache` is keyed by UIMessage IDENTITY. TanStack's StreamProcessor emits a fresh
// array on every streamed chunk, but its message updaters return an untouched
// message object as-is (`if (msg.id !== messageId) return msg`) and rebuild the one
// they change, so a hit is always a message whose content has not changed since it
// was converted. Without it every text/tool-args chunk re-converted the whole
// conversation.
const fromUIMessages = (
  messages: UIMessage[],
  cache?: WeakMap<UIMessage, AgentMessage>,
): AgentMessage[] =>
  messages.flatMap((message) => {
    if (message.role === "activity") return [];
    const cached = cache?.get(message);
    if (cached) return [cached];
    const converted: AgentMessage = {
      id: message.id,
      role: message.role,
      parts: message.parts as unknown as AgentMessagePart[],
      createdAt: message.createdAt?.toISOString(),
    };
    cache?.set(message, converted);
    return [converted];
  });

/**
 * Storage role for one turn. `AgentMessage.role` has no `"tool"` member — a tool
 * result arrives as a message whose parts are all `tool-result` — so it is derived
 * here rather than invented at each call site.
 */
const turnRole = (message: AgentMessage): string =>
  message.parts.length > 0 && message.parts.every((part) => part.type === "tool-result")
    ? "tool"
    : message.role;

/** Append generation ids to a usage record, leaving the field unset when there are none. */
const addGenerationIds = (target: AgentUsage, ids: readonly string[]): void => {
  if (ids.length === 0) return;
  target.generationIds = [...(target.generationIds ?? []), ...ids];
};

export const executeTanstackLoop = async (
  options: AgentLoopOptions,
  abortController: AbortController,
): Promise<TanstackLoopResult> => {
  let currentMessages: AgentMessage[] = options.messages.map((m) => ({
    ...m,
    parts: m.parts.map((p) => ({ ...p })),
  }));
  let callbackQueue = Promise.resolve();
  let fatalError: FatalToolError | undefined;
  const usage: AgentUsage = { inputTokens: 0, outputTokens: 0 };
  let runCount = 0;
  let finalFinishReason: string | null = null;
  let outputTruncated = false;
  let lastDispatchAt: number | null = null;
  // A null step count leaves time, spending and the loop guard in force.
  const iterationCap =
    options.maxIterations === null ? Number.POSITIVE_INFINITY : options.maxIterations;

  // When a store is injected, register `retrieve_tool_result` so the agent can page
  // any body that overflowed a tool's cap.
  const runtimeTools = options.resultStore
    ? [...options.tools, buildRetrieveToolResultTool(options.resultStore)]
    : options.tools;

  // Back-to-back identical tool calls waste iterations; the guard synthesizes a
  // stable error result instead of re-executing. Even tools whose results could
  // change from *sibling* agents cannot observe new writes from *this* agent
  // without an intervening call — so consecutive identical calls are safe to block.
  // ── Per-turn observability ────────────────────────────────────────────────────
  // `seq` is the APPEND ORDER of turns, not a position in `currentMessages`. Two
  // things make a positional scheme wrong: the pre-dispatch prune pass rewrites
  // message bodies in place (and may in future compact them), and the stream
  // processor returns a freshly constructed array on every dispatch. Tracking which
  // messages have already been announced by IDENTITY keeps `seq` stable and monotonic
  // across both. The counter only ever moves forward.
  let nextTurnSeq = 0;
  const announcedTurns = new Set<string>();
  const turnKey = (message: AgentMessage, index: number): string =>
    message.id ? `id:${message.id}` : `pos:${index}:${message.role}`;

  /**
   * Announce every message not yet seen, in array order. Never throws: an
   * observability hook must not be able to fail the agent loop.
   */
  const announceTurns = async (messages: AgentMessage[]): Promise<void> => {
    const onTurn = options.onTurn;
    if (!onTurn) return;
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index];
      if (!message) continue;
      const key = turnKey(message, index);
      if (announcedTurns.has(key)) continue;
      announcedTurns.add(key);
      const seq = nextTurnSeq;
      nextTurnSeq += 1;
      try {
        await onTurn({ seq, role: turnRole(message), message });
      } catch (error) {
        console.warn(`[agent-runtime] onTurn hook failed at seq=${seq}`, error);
      }
    }
  };

  // ── Steering ─────────────────────────────────────────────────────────────────
  // `takeSteeringMessages` hands over user messages the host queued while the loop
  // was running. Each is appended exactly once: ids already in the conversation or
  // delivered earlier are dropped, so a host that hands the same message back twice
  // (or a retry of a dispatch) can never duplicate it.
  const deliveredSteeringIds = new Set<string>();
  const takeSteering = (): AgentMessage[] => {
    const take = options.takeSteeringMessages;
    if (!take) return [];
    let taken: AgentMessage[];
    try {
      taken = take() ?? [];
    } catch (error) {
      console.warn("[agent-runtime] takeSteeringMessages hook failed", error);
      return [];
    }
    const present = new Set(currentMessages.map((message) => message.id));
    const fresh: AgentMessage[] = [];
    for (const message of taken) {
      if (message?.role !== "user") {
        console.warn("[agent-runtime] ignored a steering message that is not a user message");
        continue;
      }
      if (present.has(message.id) || deliveredSteeringIds.has(message.id)) continue;
      present.add(message.id);
      deliveredSteeringIds.add(message.id);
      fresh.push({ ...message, parts: message.parts.map((part) => ({ ...part })) });
    }
    return fresh;
  };
  /** Steering taken after a final turn, carried into the extra dispatch it causes. */
  let carriedSteering: AgentMessage[] = [];

  const { budget, finalAnswer = false } = options;
  let limitReason: TanstackLoopResult["limitReason"];
  let previousBlocked = false;
  let blockedCalls = 0;
  let toolCalls = 0;
  const loopGuard = new LoopGuard(options.loopGuardThreshold);
  const allToolNames = runtimeTools.map((tool) => tool.name);

  const tools = runtimeTools.map((tool) =>
    toolDefinition({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }).server(async (input) => {
      if (budget?.reached(finalAnswer)) return "";
      toolCalls++;
      const guarded = loopGuard.check(tool.name, input, allToolNames);
      if (guarded !== null) {
        blockedCalls++;
        return guarded;
      }
      try {
        // Raced against the run's abort signal, which the deadline fires. A
        // tool that never settles would otherwise hold the loop open forever
        // and the wall-clock bound would not exist — see tool-execution.ts.
        // Nothing below this line runs for an abandoned call, so a late result
        // can never be stored, returned, or announced.
        const output = await executeToolWithAbort(tool, input, abortController.signal);
        return await serializeToolResultWithStore(output, tool.maxResultChars, {
          store: options.resultStore,
          untrusted: tool.untrusted,
        });
      } catch (error) {
        if (error instanceof FatalToolError) {
          fatalError = error;
          abortController.abort(error);
        }
        throw error;
      }
    }),
  );

  const cacheOpts = {
    enabled: options.cache !== false,
    cacheKey: options.cacheKey,
  };
  const promptCache = resolvePromptCache(cacheOpts);
  // TanStack AI 1.0 requires a thread id on every chat() call. One loop is one thread:
  // nothing here resumes or persists through TanStack, so it only labels the run's events.
  const threadId = randomUUID();
  // Explicit output ceiling (see DEFAULT_MAX_OUTPUT_TOKENS).
  const maxOutputTokens = resolveMaxOutputTokens(options.maxOutputTokens);
  const { adapter: modelAdapter, modelOptions } = createModelAdapter(
    options.model,
    cacheOpts,
    maxOutputTokens,
  );
  const model = options.model.model;
  /** Set for the dispatch in flight: takes the usage a failed attempt reported. */
  let recordFailedAttempt: ((attemptUsage: ProviderTokenUsage) => void) | undefined;
  // Each dispatch owns a wire tap. A retry settles before the next fetch resets it.
  let activeTap: ReturnType<typeof createUsageTap> | undefined;
  const adapter = createRetryAdapter(modelAdapter, {
    ...(budget
      ? {
          beforeAttempt: async () => {
            const admitted = await budget.acquire(finalAnswer, abortController.signal);
            if (!admitted) limitReason = "spending-limit";
            return admitted;
          },
          afterAttempt: (tokens?: ProviderTokenUsage) => {
            const reported =
              tokens && numericField(tokens as unknown as Record<string, unknown>, ["cost"]);
            budget.settle(reported ?? activeTap?.latest()?.costUsd);
          },
        }
      : {}),
    stallTimeoutMs: options.model.stallTimeoutMs,
    abortSignal: abortController.signal,
    onAttemptUsage: (attemptUsage) => recordFailedAttempt?.(attemptUsage),
  });

  // Wall-clock backstop. Expiry aborts the same controller the dispatch already uses,
  // so an in-flight stream is cut off instead of running to completion.
  const deadline = startDeadline(options, abortController);
  let timedOut = false;

  try {
    // The seed messages are turns too: without them the persisted history opens
    // mid-conversation, with no record of the prompt the node was actually given.
    await announceTurns(currentMessages);

    // Each chat() call runs one model turn so the loop can steer and prune between dispatches.
    for (let iteration = 0; iteration < iterationCap; iteration += 1) {
      // The source is the contract for a fallback armed while the loop runs (the
      // unpriced run's 600 s cap, armed by the master's or a helper's first
      // unpriced dispatch — a helper's `delegate_explore` executes inside the
      // master's in-flight dispatch). Read it before every dispatch, as
      // `AgentLoopOptions.deadlineAtSource` promises, so the expiry check below
      // sees the freshest deadline and the next dispatch can never start past
      // an arm that landed inside the previous one.
      const pendingDeadline = options.deadlineAtSource?.() ?? null;
      if (pendingDeadline !== null) deadline.armAt(pendingDeadline);
      if (deadline.expired()) {
        timedOut = true;
        break;
      }
      if (abortController.signal.aborted) {
        if (isDeadlineAbort(abortController.signal.reason)) timedOut = true;
        break;
      }

      if (budget?.reached(finalAnswer)) {
        limitReason = "spending-limit";
        break;
      }
      blockedCalls = 0;
      toolCalls = 0;
      // Steering lands right before the dispatch, so the model reads it at its next
      // step. The messages are announced at once: they are turns like any other.
      const steering = carriedSteering.length > 0 ? carriedSteering : takeSteering();
      carriedSteering = [];
      if (steering.length > 0) {
        currentMessages = [...currentMessages, ...steering];
        await announceTurns(currentMessages);
      }

      if (options.prune?.enabled !== false && options.resultStore) {
        const pruneStats = await pruneAgentMessages(currentMessages, options.resultStore, {
          enabled: options.prune?.enabled,
          cacheTtlMs: options.prune?.cacheTtlMs,
          tokenThreshold: options.prune?.tokenThreshold,
          lastDispatchAt,
        });
        if (pruneStats.ran) {
          await options.onPruneStats?.(pruneStats);
        }
      }

      lastDispatchAt = Date.now();
      const uiMessages = currentMessages.map(toUIMessage);
      // Per dispatch: the processor's message objects live only as long as it does.
      const emittedMessages = new WeakMap<UIMessage, AgentMessage>();
      const processor = new StreamProcessor({
        initialMessages: uiMessages,
        events: {
          // Only the hook reads these arrays: `currentMessages` is rebuilt from the
          // processor once `process()` returns, and a throw leaves the loop, so with
          // no hook there is nothing to convert.
          onMessagesChange: (messages) => {
            if (!options.onMessagesChange) return;
            const serializable = fromUIMessages(messages, emittedMessages);
            callbackQueue = callbackQueue.then(() => options.onMessagesChange?.(serializable));
            // Mark the tail handled at once. Awaiting it below still rethrows a hook
            // failure; without this, a rejection that nothing awaits before the next
            // macrotask (a dispatch still streaming, or any throw out of the loop) is an
            // unhandled rejection, which ends the process.
            callbackQueue.catch(() => {});
          },
        },
      });

      // Reads the wire usage alongside the adapter, for the fields it drops (raw-usage.ts).
      const usageTap = createUsageTap();
      activeTap = usageTap;
      /** Attempts of this dispatch whose reported usage was counted (finished or failed). */
      let attemptsWithUsage = 0;
      let dispatchSettled = false;
      /**
       * Failed attempts that reported usage (a `RUN_ERROR` after the provider answered,
       * retried or not). The adapter reports them synchronously; they are counted once
       * the dispatch is over, with the wire usage the attempt left in the tap.
       */
      const failedAttempts: {
        usage: ProviderTokenUsage;
        wire?: RawUsage;
        generationId?: string;
      }[] = [];
      recordFailedAttempt = (attemptUsage) => {
        failedAttempts.push({
          usage: attemptUsage,
          wire: usageTap.latest(),
          // Reported as the attempt fails, before any retry fetches again.
          generationId: usageTap.takeLatestGenerationId(),
        });
      };

      /**
       * Counts one attempt's reported usage; without a cost it is an unpriced call. The
       * attempt's generation id travels with it, so each report's ids are its own calls.
       */
      const countUsage = async (
        tokenUsage: ProviderTokenUsage,
        wire: RawUsage | undefined,
        generationId: string | undefined,
      ) => {
        attemptsWithUsage += 1;
        const turnUsage: AgentUsage = {
          inputTokens: tokenUsage.promptTokens,
          outputTokens: tokenUsage.completionTokens,
          model,
        };
        addGenerationIds(turnUsage, generationId ? [generationId] : []);
        const rawUsage = tokenUsage as unknown as Record<string, unknown>;
        const cachedInputTokens =
          tokenUsage.promptTokensDetails?.cachedTokens ??
          numericField(rawUsage, ["cachedTokens", "cached_tokens"]);
        const cacheCreationInputTokens =
          tokenUsage.promptTokensDetails?.cacheWriteTokens ??
          numericField(rawUsage, [
            "cacheCreationTokens",
            "cache_creation_input_tokens",
            "cacheCreationInputTokens",
          ]) ??
          wire?.cacheWriteTokens;
        if (cachedInputTokens !== undefined) {
          turnUsage.cachedInputTokens = cachedInputTokens;
          usage.cachedInputTokens = (usage.cachedInputTokens ?? 0) + cachedInputTokens;
        }
        // OpenRouter reports the dispatch's billed cost in USD as `usage.cost`.
        const costUsd = numericField(rawUsage, ["cost"]) ?? wire?.costUsd;
        if (costUsd !== undefined) {
          turnUsage.costUsd = costUsd;
          usage.costUsd = (usage.costUsd ?? 0) + costUsd;
        } else {
          turnUsage.unpricedCalls = 1;
          usage.unpricedCalls = (usage.unpricedCalls ?? 0) + 1;
        }
        if (cacheCreationInputTokens !== undefined) {
          turnUsage.cacheCreationInputTokens = cacheCreationInputTokens;
          usage.cacheCreationInputTokens =
            (usage.cacheCreationInputTokens ?? 0) + cacheCreationInputTokens;
        }
        if (turnUsage.generationIds) addGenerationIds(usage, turnUsage.generationIds);
        usage.inputTokens += turnUsage.inputTokens;
        usage.outputTokens += turnUsage.outputTokens;
        if (usage.model === undefined) usage.model = turnUsage.model;
        await options.onUsage?.(turnUsage);
      };

      /**
       * Once the dispatch is over: count the failed attempts' reported usage, then every
       * other attempt the provider answered whose usage never arrived (it failed or was
       * stopped mid-stream, was retried, or reported none), and every attempt stopped
       * while its request was still waiting for the response. Those may still be billed:
       * each counts as unpriced, so the cost reads as unknown, never as $0. Their tokens
       * are unknown, so none are added.
       */
      const settleDispatchUsage = async () => {
        if (dispatchSettled) return;
        dispatchSettled = true;
        recordFailedAttempt = undefined;
        for (const failed of failedAttempts.splice(0)) {
          await countUsage(failed.usage, failed.wire, failed.generationId);
        }
        const unreported = usageTap.answered() + usageTap.abandoned() - attemptsWithUsage;
        if (unreported <= 0) return;
        usage.unpricedCalls = (usage.unpricedCalls ?? 0) + unreported;
        if (usage.model === undefined) usage.model = model;
        const unreportedUsage: AgentUsage = {
          inputTokens: 0,
          outputTokens: 0,
          unpricedCalls: unreported,
          model,
        };
        // Every counted attempt took its own id, so what is left belongs to the
        // attempts that never reported.
        addGenerationIds(unreportedUsage, usageTap.takeGenerationIds());
        if (unreportedUsage.generationIds) addGenerationIds(usage, unreportedUsage.generationIds);
        await options.onUsage?.(unreportedUsage);
      };
      const stream = chat({
        adapter,
        messages: convertMessagesToModelMessages(uiMessages),
        systemPrompts: [options.systemPrompt],
        tools,
        abortController,
        agentLoopStrategy: maxIterations(1),
        ...(modelOptions ? { modelOptions } : {}),
        threadId,
        promptCache,
        wrapFetch: usageTap.wrap,
      });

      async function* observe(): AsyncIterable<StreamChunk> {
        for await (const chunk of stream) {
          // A failed dispatch arrives as a chunk, not a throw (see errorFromRunErrorChunk).
          // Without this the loop would end as `completed` with no answer.
          if (chunk.type === "RUN_ERROR") {
            const error = errorFromRunErrorChunk(chunk);
            const failedUsage = errorUsage(error);
            if (failedUsage) recordFailedAttempt?.(failedUsage);
            throw error;
          }
          await options.onChunk?.(chunk);
          if (chunk.type === "RUN_FINISHED") {
            runCount += 1;
            finalFinishReason =
              chunk.finishReason ?? chunk.metadata?.tanstack?.finishReason ?? null;
            // Any provider spelling of "hit the output ceiling" — the chunk's own field,
            // a passed-through native reason, or an incomplete-details reason.
            if (isTruncatedFinish(chunk) || isTruncatedFinish(chunk.metadata?.tanstack)) {
              outputTruncated = true;
            }
            // AG-UI reports an array; the public normalizer also restores cache details
            // from TanStack metadata. Older adapters still report the legacy object.
            const tokenUsage = Array.isArray(chunk.usage)
              ? fromSpecTokenUsage(chunk.usage, chunk.metadata?.tanstack?.usage)
              : chunk.usage;
            if (tokenUsage) {
              await countUsage(tokenUsage, usageTap.latest(), usageTap.takeLatestGenerationId());
            }
          }
          yield chunk;
        }
      }

      try {
        await processor.process(observe());
      } catch (error) {
        // Never let the accounting hook mask the dispatch's own error.
        await settleDispatchUsage().catch(() => {});
        if (fatalError) throw fatalError;
        if (limitReason) break;
        throw error;
      }
      await settleDispatchUsage();
      if (fatalError) throw fatalError;
      // A fallback deadline armed by the dispatch that just settled (an
      // unpriced run's 600 s cap) is adopted here: the timer then enforces it
      // like a start-time one, including mid-stream. The top-of-loop read above
      // catches arms from tool execution within that dispatch (a helper).
      const liveDeadline = options.deadlineAtSource?.() ?? null;
      if (liveDeadline !== null) deadline.armAt(liveDeadline);

      currentMessages = fromUIMessages(processor.getMessages());

      // Announce completed turns, including truncated ones. A mid-stream error
      // propagates before this point and leaves the partial text out of turn history.
      await announceTurns(currentMessages);

      if (budget?.reached(finalAnswer)) {
        limitReason = "spending-limit";
        break;
      }
      // Give the model one turn to act on the guard's feedback. Stop if it
      // spends another full turn asking only for blocked work.
      if (toolCalls > 0 && blockedCalls === toolCalls) {
        if (previousBlocked) {
          limitReason = "tool-loop";
          break;
        }
        previousBlocked = true;
      } else previousBlocked = false;

      // A truncated turn is never a reason to dispatch again: whatever the model was
      // emitting (very plausibly a long tool call) is incomplete, and the caller must be
      // told rather than shown a clean-looking stop.
      if (outputTruncated) break;

      // Continue only when the model requested more tools — or when a steer arrived
      // while the model was writing what would have been its final turn: dropping it
      // would lose an instruction the host already accepted.
      if (normalizeFinishReason(finalFinishReason) !== "tool-calls") {
        const canDispatchAgain =
          iteration + 1 < iterationCap && !deadline.expired() && !abortController.signal.aborted;
        if (canDispatchAgain) carriedSteering = takeSteering();
        if (carriedSteering.length === 0) break;
      }
    }

    await callbackQueue;
    if (fatalError) throw fatalError;

    return {
      messages: currentMessages,
      usage,
      ...(limitReason ? { limitReason } : {}),
      hitIterationLimit:
        !outputTruncated &&
        !timedOut &&
        runCount >= iterationCap &&
        normalizeFinishReason(finalFinishReason) === "tool-calls",
      ...(outputTruncated ? { outputTruncated: true } : {}),
      ...(timedOut ? { timedOut: true } : {}),
      ...(finalFinishReason !== null ? { finishReason: finalFinishReason } : {}),
    };
  } finally {
    deadline.cancel();
  }
};
