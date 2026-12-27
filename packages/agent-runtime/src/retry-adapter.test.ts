import type { AnyTextAdapter, StreamChunk } from "@tanstack/ai";
import { describe, expect, it, vi } from "vitest";

import { AgentRuntimeError } from "./errors";
import { createRetryAdapter, ModelStallError } from "./retry-adapter";

const finished = (usage?: { promptTokens: number; completionTokens: number }): StreamChunk =>
  ({
    type: "RUN_FINISHED",
    finishReason: "stop",
    usage: usage ?? { promptTokens: 3, completionTokens: 1 },
  }) as StreamChunk;

/** Build a test adapter. `impl` throws and/or yields via a plain async function returning an iterable. */
const makeAdapter = (
  modelId: string,
  impl: () => AsyncIterable<StreamChunk> | Promise<AsyncIterable<StreamChunk>>,
): AnyTextAdapter =>
  ({
    kind: "text",
    name: "test",
    model: modelId,
    chatStream: async function* () {
      const iterable = await impl();
      for await (const chunk of iterable) yield chunk;
    },
    structuredOutput: async () => ({ data: null, rawText: "" }),
  }) as unknown as AnyTextAdapter;

/** Async iterable that fails before yielding. */
function failStream(error: unknown): AsyncIterable<StreamChunk> {
  return {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<StreamChunk>> {
          throw error;
        },
      };
    },
  };
}

async function* okStream(usage?: {
  promptTokens: number;
  completionTokens: number;
}): AsyncIterable<StreamChunk> {
  yield finished(usage);
}

const drain = async (adapter: AnyTextAdapter) => {
  const chunks: StreamChunk[] = [];
  for await (const chunk of adapter.chatStream({} as never)) {
    chunks.push(chunk);
  }
  return chunks;
};

describe("createRetryAdapter", () => {
  it("retries a transient 503 twice then succeeds; only one successful stream is yielded", async () => {
    let calls = 0;
    const primary = makeAdapter("primary", () => {
      calls += 1;
      if (calls < 3) {
        return failStream(Object.assign(new Error("unavailable"), { status: 503 }));
      }
      return okStream();
    });

    const sleeps: number[] = [];
    const adapter = createRetryAdapter(primary, {
      maxAttempts: 3,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0,
    });

    const chunks = await drain(adapter);
    expect(calls).toBe(3);
    expect(chunks).toHaveLength(1);
    expect(sleeps).toHaveLength(2);
  });

  it("fails immediately on 401 with no retry", async () => {
    let calls = 0;
    const primary = makeAdapter("primary", () => {
      calls += 1;
      return failStream(Object.assign(new Error("unauthorized"), { status: 401 }));
    });
    const sleep = vi.fn();
    const adapter = createRetryAdapter(primary, {
      sleep,
    });
    await expect(drain(adapter)).rejects.toMatchObject({ status: 401 });
    expect(calls).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("honors Retry-After for the backoff delay", async () => {
    let calls = 0;
    const primary = makeAdapter("primary", () => {
      calls += 1;
      if (calls === 1) {
        return failStream(
          Object.assign(new Error("rate limited"), {
            status: 429,
            headers: { "retry-after": "1" },
          }),
        );
      }
      return okStream();
    });
    const sleeps: number[] = [];
    const adapter = createRetryAdapter(primary, {
      maxAttempts: 2,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 1,
    });
    await drain(adapter);
    expect(sleeps).toEqual([1000]);
  });

  it("aborts promptly during backoff when the signal fires", async () => {
    const controller = new AbortController();
    let calls = 0;
    const primary = makeAdapter("primary", () => {
      calls += 1;
      return failStream(Object.assign(new Error("503"), { status: 503 }));
    });
    const adapter = createRetryAdapter(primary, {
      maxAttempts: 3,
      abortSignal: controller.signal,
      sleep: async (_ms, signal) => {
        controller.abort();
        if (signal?.aborted) {
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        }
      },
      random: () => 0,
    });
    await expect(drain(adapter)).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toBe(1);
  });

  it("throws a retryable AgentRuntimeError when all attempts fail", async () => {
    const primary = makeAdapter("p", () =>
      failStream(Object.assign(new Error("down"), { status: 503 })),
    );
    const adapter = createRetryAdapter(primary, {
      maxAttempts: 2,
      sleep: async () => undefined,
      random: () => 0,
    });
    try {
      await drain(adapter);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AgentRuntimeError);
      const runtime = error as AgentRuntimeError;
      expect(runtime.retryable).toBe(true);
      expect(runtime.message).toMatch(/2 attempt\(s\)/);
    }
  });

  // THE RETRY WINDOW CLOSES WITH THE FIRST CHUNK. Retrying after text has been
  // handed downstream would replay the answer from the top on top of tokens the
  // consumer has already rendered and — in the chat feature — already published
  // over SSE. Transient or not, a committed dispatch is over; the error goes to
  // the caller, which turns it into a failure the user can retry deliberately.
  it("surfaces a mid-stream failure instead of retrying over emitted chunks", async () => {
    let calls = 0;
    const primary = makeAdapter("primary", () => {
      calls += 1;
      if (calls === 1) {
        return (async function* () {
          yield { type: "TEXT_MESSAGE_CONTENT", delta: "first-half" } as StreamChunk;
          throw Object.assign(new Error("stream died"), { status: 503 });
        })();
      }
      return okStream();
    });
    const adapter = createRetryAdapter(primary, {
      maxAttempts: 2,
      sleep: async () => undefined,
      random: () => 0,
    });

    await expect(drain(adapter)).rejects.toThrow("stream died");
    // The 503 is transient and there was an attempt left — the emitted chunk is
    // the only reason this did not retry.
    expect(calls).toBe(1);
  });

  // The other half of the same rule, and the one the buffering design broke: a
  // successful response must reach the consumer AS IT ARRIVES. Buffering until
  // completion silently defeats streaming for every successful answer — the
  // common case — leaving a durable SSE stream with nothing to publish until the
  // model finishes.
  it("forwards chunks as they arrive rather than buffering to completion", async () => {
    const seen: string[] = [];
    let released!: () => void;
    const gate = new Promise<void>((resolve) => {
      released = resolve;
    });
    const primary = makeAdapter("primary", () =>
      (async function* () {
        yield { type: "TEXT_MESSAGE_CONTENT", delta: "one" } as StreamChunk;
        // The stream does not finish until the consumer has already seen "one".
        // Under the buffering design this deadlocks the assertion below.
        await gate;
        yield { type: "TEXT_MESSAGE_CONTENT", delta: "two" } as StreamChunk;
      })(),
    );
    const adapter = createRetryAdapter(primary, {});

    const consumer = (async () => {
      for await (const chunk of adapter.chatStream({} as never)) {
        seen.push(JSON.stringify(chunk));
        if (seen.length === 1) released();
      }
    })();
    await consumer;
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain("one");
  });
});

// The TanStack adapters report a failed provider call as RUN_STARTED, then RUN_ERROR,
// instead of throwing.
async function* runErrorStream(code: unknown, message = "boom"): AsyncIterable<StreamChunk> {
  yield { type: "RUN_STARTED", runId: "r", threadId: "t" } as unknown as StreamChunk;
  yield { type: "RUN_ERROR", message, rawEvent: { code, message } } as unknown as StreamChunk;
}

describe("createRetryAdapter — truncation reported as RUN_ERROR", () => {
  const usage = { promptTokens: 25, completionTokens: 40, cost: 0.0000225 };
  const cases: Array<[string, Record<string, unknown>]> = [
    ["messages (max_tokens)", { code: "max_tokens", message: "The response was cut off" }],
    ["responses (incomplete)", { code: "incomplete", message: "max_output_tokens" }],
  ];
  for (const [label, error] of cases) {
    it(`finishes a ${label} turn as truncated, without retrying`, async () => {
      let calls = 0;
      const primary = makeAdapter("primary", () => {
        calls += 1;
        return (async function* () {
          yield { type: "RUN_STARTED", runId: "r", threadId: "t" } as unknown as StreamChunk;
          yield { type: "RUN_ERROR", ...error, error, usage } as unknown as StreamChunk;
        })();
      });
      const adapter = createRetryAdapter(primary, {
        sleep: async () => {},
      });
      const chunks = await drain(adapter);
      expect(calls).toBe(1);
      expect(chunks).toEqual([
        { type: "RUN_STARTED", runId: "r", threadId: "t" },
        expect.objectContaining({
          type: "RUN_FINISHED",
          runId: "r",
          threadId: "t",
          finishReason: "length",
          usage,
        }),
      ]);
    });
  }

  it("still fails an incomplete response that was not cut off by the ceiling", async () => {
    const primary = makeAdapter("primary", () =>
      (async function* () {
        yield { type: "RUN_STARTED", runId: "r", threadId: "t" } as unknown as StreamChunk;
        yield { type: "TEXT_MESSAGE_START", messageId: "m" } as unknown as StreamChunk;
        yield {
          type: "RUN_ERROR",
          code: "incomplete",
          message: "content_filter",
        } as unknown as StreamChunk;
      })(),
    );
    const adapter = createRetryAdapter(primary, {
      sleep: async () => {},
    });
    await expect(drain(adapter)).rejects.toThrow("content_filter");
  });
});

describe("createRetryAdapter — RUN_ERROR chunks", () => {
  it("retries a transient RUN_ERROR; RUN_STARTED does not commit the attempt", async () => {
    let calls = 0;
    const primary = makeAdapter("primary", () => {
      calls += 1;
      return calls === 1 ? runErrorStream(503) : okStream();
    });
    const adapter = createRetryAdapter(primary, {
      sleep: async () => {},
    });
    const chunks = await drain(adapter);
    expect(calls).toBe(2);
    // The failed attempt's RUN_STARTED was never handed on.
    expect(chunks.map((chunk) => chunk.type)).toEqual(["RUN_FINISHED"]);
  });

  it("settles a charged failure before asking for permission to retry", async () => {
    const calls = vi.fn();
    const primary = makeAdapter("p", async function* () {
      calls();
      yield {
        type: "RUN_ERROR",
        message: "busy",
        rawEvent: { code: 503 },
        usage: { promptTokens: 1, completionTokens: 1, cost: 1 },
      } as unknown as StreamChunk;
    });
    const settled = vi.fn();
    const adapter = createRetryAdapter(primary, {
      beforeAttempt: async () => !settled.mock.calls.length,
      afterAttempt: settled,
      sleep: async () => {},
    });
    await expect(drain(adapter)).rejects.toThrow(/spending limit/i);
    expect(calls).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cost: 1 }));
  });

  it("reports the usage of a failed attempt, both a retried one and a final one", async () => {
    const reported: unknown[] = [];
    let calls = 0;
    const primary = makeAdapter("primary", async function* () {
      calls += 1;
      yield { type: "RUN_STARTED", runId: "r", threadId: "t" } as unknown as StreamChunk;
      yield {
        type: "RUN_ERROR",
        message: "boom",
        rawEvent: { code: calls === 1 ? 503 : 400 },
        usage: { promptTokens: calls, completionTokens: 1, totalTokens: calls + 1 },
      } as unknown as StreamChunk;
    });
    const adapter = createRetryAdapter(primary, {
      sleep: async () => {},
      onAttemptUsage: (usage) => reported.push(usage),
    });
    await expect(drain(adapter)).rejects.toMatchObject({ status: 400 });
    expect(calls).toBe(2);
    expect(reported).toEqual([
      expect.objectContaining({ promptTokens: 1 }),
      expect.objectContaining({ promptTokens: 2 }),
    ]);
  });

  it("reports the usage of a terminal chunk that arrives after the run was stopped", async () => {
    const reported: unknown[] = [];
    const stop = new AbortController();
    const primary = makeAdapter("primary", async function* () {
      yield { type: "RUN_STARTED", runId: "r", threadId: "t" } as unknown as StreamChunk;
      stop.abort();
      yield {
        type: "RUN_ERROR",
        message: "aborted",
        code: "aborted",
        usage: { promptTokens: 900, completionTokens: 0, totalTokens: 900 },
      } as unknown as StreamChunk;
    });
    const adapter = createRetryAdapter(primary, {
      abortSignal: stop.signal,
      onAttemptUsage: (usage) => reported.push(usage),
    });
    await expect(drain(adapter)).rejects.toMatchObject({ name: "AbortError" });
    expect(reported).toEqual([expect.objectContaining({ promptTokens: 900 })]);
  });

  it("reports no usage for a failed attempt that carried none", async () => {
    const onAttemptUsage = vi.fn();
    const primary = makeAdapter("primary", () => runErrorStream(400));
    const adapter = createRetryAdapter(primary, {
      onAttemptUsage,
    });
    await expect(drain(adapter)).rejects.toThrow();
    expect(onAttemptUsage).not.toHaveBeenCalled();
  });

  it("fails fast on a 4xx RUN_ERROR with the status attached", async () => {
    let calls = 0;
    const primary = makeAdapter("primary", () => {
      calls += 1;
      return runErrorStream(400, "not a valid model ID");
    });
    const adapter = createRetryAdapter(primary, {
      sleep: async () => {},
    });
    await expect(drain(adapter)).rejects.toMatchObject({
      name: "ModelRunError",
      status: 400,
      message: "not a valid model ID",
    });
    expect(calls).toBe(1);
  });

  it("passes a held RUN_STARTED on once the model answers", async () => {
    const primary = makeAdapter("primary", async function* () {
      yield { type: "RUN_STARTED" } as unknown as StreamChunk;
      yield finished();
    });
    const adapter = createRetryAdapter(primary, {});
    expect((await drain(adapter)).map((chunk) => chunk.type)).toEqual([
      "RUN_STARTED",
      "RUN_FINISHED",
    ]);
  });
});

describe("createRetryAdapter — stall timeout", () => {
  /** An adapter whose first call hangs before answering and later calls answer at once. */
  const hangsOnce = () => {
    const signals: AbortSignal[] = [];
    let calls = 0;
    const adapter = {
      kind: "text",
      name: "test",
      model: "primary",
      chatStream: async function* (options: { request?: RequestInit }) {
        calls += 1;
        if (options.request?.signal) signals.push(options.request.signal);
        yield { type: "RUN_STARTED" } as StreamChunk;
        // Never settles on the first call: a connection that stays open and silent.
        if (calls === 1) await new Promise(() => {});
        yield finished();
      },
    } as unknown as AnyTextAdapter;
    return { adapter, signals, calls: () => calls };
  };

  it("retries an attempt that sends nothing in time, and aborts the stalled one", async () => {
    const primary = hangsOnce();
    const adapter = createRetryAdapter(primary.adapter, {
      stallTimeoutMs: 20,
      maxAttempts: 2,
      sleep: async () => {},
    });

    const chunks = await drain(adapter);

    expect(primary.calls()).toBe(2);
    expect(chunks.map((c) => c.type)).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
    expect(primary.signals[0]?.aborted).toBe(true);
    expect(primary.signals[1]?.aborted).toBe(false);
  });

  it("fails the dispatch when the model goes silent mid-answer, without retrying", async () => {
    let calls = 0;
    const midStall = {
      kind: "text",
      name: "test",
      model: "primary",
      chatStream: async function* () {
        calls += 1;
        yield { type: "TEXT_MESSAGE_CONTENT", delta: "partial" } as unknown as StreamChunk;
        await new Promise(() => {});
      },
    } as unknown as AnyTextAdapter;
    const adapter = createRetryAdapter(midStall, {
      stallTimeoutMs: 20,
      maxAttempts: 3,
      sleep: async () => {},
    });

    await expect(drain(adapter)).rejects.toBeInstanceOf(ModelStallError);
    expect(calls).toBe(1);
  });

  it("keeps the run's own abort signal in force on each attempt", async () => {
    const primary = hangsOnce();
    const run = new AbortController();
    const adapter = createRetryAdapter(primary.adapter, {
      stallTimeoutMs: 60_000,
    });

    const iterator = adapter
      .chatStream({ request: { signal: run.signal } } as never)
      [Symbol.asyncIterator]();
    // Starts the attempt; RUN_STARTED is held back, so this read waits on the hang.
    const pending = iterator.next().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    run.abort();

    expect(primary.signals[0]?.aborted).toBe(true);
    void pending;
    void iterator.return?.();
  });
});
