import { type AnyTextAdapter, EventType, type StreamChunk } from "@tanstack/ai";

import {
  AgentRuntimeError,
  chunkUsage,
  errorFromRunErrorChunk,
  errorUsage,
  type ProviderTokenUsage,
} from "./errors";
import { isTruncationRunError } from "./finish-reason";
import {
  computeBackoffMs,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_WAIT_MS,
  getErrorStatus,
  isTransientModelError,
  parseRetryAfterMs,
  sleepWithAbort,
} from "./retry";

/** An attempt went `stallTimeoutMs` without sending anything. */
export class ModelStallError extends Error {
  constructor(readonly stallTimeoutMs: number) {
    super(`The model sent no data for ${Math.round(stallTimeoutMs / 1000)}s`);
    this.name = "ModelStallError";
  }
}

/**
 * Iterate `source`, failing with {@link ModelStallError} when one `next()` takes
 * longer than `stallTimeoutMs`. Each read is raced against a timer rather than
 * relying on the SDK to honor `onStall`'s abort, so a connection that hangs
 * without ever erroring still ends. Time the consumer spends between reads is
 * not counted.
 */
async function* withStallTimeout<T>(
  source: AsyncIterable<T>,
  stallTimeoutMs: number | undefined,
  onStall: () => void,
): AsyncIterable<T> {
  if (stallTimeoutMs === undefined) {
    yield* source;
    return;
  }
  const iterator = source[Symbol.asyncIterator]();
  let done = false;
  try {
    while (true) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<"stalled">((resolve) => {
        timer = setTimeout(() => resolve("stalled"), stallTimeoutMs);
      });
      let result: IteratorResult<T> | "stalled";
      try {
        // `race` subscribes to the pending read, so its later rejection is handled.
        result = await Promise.race([iterator.next(), stalled]);
      } finally {
        clearTimeout(timer);
      }
      if (result === "stalled") {
        onStall();
        throw new ModelStallError(stallTimeoutMs);
      }
      if (result.done) {
        done = true;
        return;
      }
      yield result.value;
    }
  } finally {
    // Release the underlying stream without waiting on a read that may never settle.
    if (!done) void Promise.resolve(iterator.return?.()).catch(() => {});
  }
}

/**
 * The adapters read their abort signal from `request.signal`. Give each attempt
 * its own, still tied to the run's, so a stalled attempt can be cut off alone.
 */
function withAttemptSignal(
  streamOptions: Parameters<AnyTextAdapter["chatStream"]>[0],
  attemptSignal: AbortSignal,
): Parameters<AnyTextAdapter["chatStream"]>[0] {
  const { request } = streamOptions;
  const signal = request?.signal ? AbortSignal.any([request.signal, attemptSignal]) : attemptSignal;
  return {
    ...streamOptions,
    request: request instanceof Request ? new Request(request, { signal }) : { ...request, signal },
  };
}

type RetryOptions = {
  stallTimeoutMs?: number;
  abortSignal?: AbortSignal;
  maxAttempts?: number;
  maxWaitMs?: number;
  baseDelayMs?: number;
  /**
   * Called, synchronously, for each failed attempt whose error carries the usage the
   * provider reported (retried or not): the provider may bill it, and neither the
   * retry nor the final error reports it otherwise.
   */
  onAttemptUsage?: (usage: ProviderTokenUsage) => void;
  /** Reserve funds immediately before each dispatch, retries included. */
  beforeAttempt?: () => Promise<boolean>;
  /** Release that reservation once, on a terminal chunk, failure or stream cancellation. */
  afterAttempt?: (usage?: ProviderTokenUsage) => void;
  /** Test seam: override delay scheduling (receives ms). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Test seam: fixed random for deterministic backoff. */
  random?: () => number;
};

/**
 * The `RUN_FINISHED` a truncation `RUN_ERROR` ({@link isTruncationRunError}) stands for:
 * `finishReason: "length"`, as the chat-completions adapter reports the same event, with
 * the error's usage. From there `chat()` handles a cut-off tool call as it does for that
 * adapter, and the loop reports `output-truncated`. Thrown instead, the error has no
 * status, so it would read as transient: retried at the same ceiling for the same bill,
 * then failed as a model error.
 */
const truncatedFinish = (
  chunk: Extract<StreamChunk, { type: "RUN_ERROR" }>,
  started: StreamChunk | undefined,
  streamOptions: Parameters<AnyTextAdapter["chatStream"]>[0],
): StreamChunk => {
  const ids = started?.type === "RUN_STARTED" ? started : undefined;
  return {
    type: EventType.RUN_FINISHED,
    threadId: ids?.threadId ?? chunk.threadId ?? streamOptions.threadId ?? "",
    runId: ids?.runId ?? chunk.runId ?? streamOptions.runId ?? "",
    finishReason: "length",
    timestamp: chunk.timestamp ?? Date.now(),
    ...(chunk.model ? { model: chunk.model } : {}),
    ...(chunk.usage ? { usage: chunk.usage } : {}),
  };
};

/**
 * Retries transient failures before the first response chunk. Once a chunk has
 * reached the consumer, errors propagate so delivered text is never replayed.
 */
export function createRetryAdapter(
  modelAdapter: AnyTextAdapter,
  options: RetryOptions,
): AnyTextAdapter {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const sleep = options.sleep ?? sleepWithAbort;

  const chatStream = async function* (
    streamOptions: Parameters<AnyTextAdapter["chatStream"]>[0],
  ): AsyncIterable<StreamChunk> {
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let committed = false;
      if (options.abortSignal?.aborted) {
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      // `RUN_STARTED` is emitted before the request goes out, so it says nothing about
      // whether the model is answering. Hold it back until something else arrives, or a
      // failure on the request itself could never be retried.
      if (options.beforeAttempt && !(await options.beforeAttempt())) {
        throw new AgentRuntimeError("Run spending limit reached", { retryable: false });
      }
      const held: StreamChunk[] = [];
      let started: StreamChunk | undefined;
      const attemptAbort = new AbortController();
      let settled = false;
      const settle = (usage?: ProviderTokenUsage) => {
        if (settled) return;
        settled = true;
        options.afterAttempt?.(usage);
      };
      try {
        const chunks = withStallTimeout(
          modelAdapter.chatStream(
            options.stallTimeoutMs === undefined
              ? streamOptions
              : withAttemptSignal(streamOptions, attemptAbort.signal),
          ),
          options.stallTimeoutMs,
          () => attemptAbort.abort(),
        );
        for await (let chunk of chunks) {
          if (options.abortSignal?.aborted) {
            // A terminal chunk arriving after the stop still reports what was spent.
            const usage =
              chunk.type === "RUN_ERROR" || chunk.type === "RUN_FINISHED"
                ? chunkUsage(chunk)
                : undefined;
            throw Object.assign(new Error("aborted"), {
              name: "AbortError",
              ...(usage ? { usage } : {}),
            });
          }
          if (chunk.type === "RUN_STARTED") started = chunk;
          // Hitting the output ceiling is a finished, truncated turn on every API,
          // never a failure to retry: see truncatedFinish.
          if (chunk.type === "RUN_ERROR" && isTruncationRunError(chunk)) {
            chunk = truncatedFinish(chunk, started, streamOptions);
          }
          // The adapters report a failed call as this chunk instead of throwing.
          if (chunk.type === "RUN_ERROR") throw errorFromRunErrorChunk(chunk);
          if (!committed && chunk.type === "RUN_STARTED") {
            held.push(chunk);
            continue;
          }
          if (!committed) {
            committed = true;
            yield* held;
          }
          // Release before the consumer starts tools (which can delegate).
          if (chunk.type === "RUN_FINISHED") settle(chunkUsage(chunk));
          yield chunk;
        }
        // A stream that completed without emitting anything is still a
        // success — an empty completion is a legitimate model response, and
        // the caller decides what it means.
        if (!committed) yield* held;
        return;
      } catch (error) {
        lastError = error;
        const attemptUsage = errorUsage(error);
        settle(attemptUsage);
        if (attemptUsage) options.onAttemptUsage?.(attemptUsage);
        if (
          (error instanceof Error && error.name === "AbortError") ||
          options.abortSignal?.aborted
        ) {
          throw error;
        }
        // COMMITTED: chunks are already downstream, rendered and very likely
        // published. Restarting would replay the answer from the top on top of
        // them. Transient or not, this one is over.
        if (committed) {
          throw error;
        }
        // A stall before the first chunk is transient by definition: nothing was
        // answered, so trying again is safe.
        if (!(error instanceof ModelStallError) && !isTransientModelError(error)) {
          throw error;
        }
        if (attempt === maxAttempts - 1) break;
        const delay = computeBackoffMs(attempt, {
          baseDelayMs: options.baseDelayMs,
          maxWaitMs,
          retryAfterMs: parseRetryAfterMs(error),
          random: options.random,
        });
        await sleep(delay, options.abortSignal);
      } finally {
        settle();
      }
    }

    const message =
      `Model dispatch failed after ${maxAttempts} attempt(s)` +
      (lastError instanceof Error ? `: ${lastError.message}` : "");
    throw new AgentRuntimeError(message, {
      retryable: true,
      status: getErrorStatus(lastError),
      cause: lastError,
    });
  };

  return { ...modelAdapter, model: modelAdapter.model, chatStream };
}
