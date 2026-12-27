/**
 * Wall-clock deadline support for the agent loop.
 *
 * With iteration caps relaxed (expand 60 / leaf 100 / reduce 40, `null` = unlimited) and
 * cost caps optional, wall-clock time is the primary backstop against a run that never
 * terminates. The runtime half is here: the loop takes a relative timeout and/or an
 * absolute deadline, stops cleanly at the earlier of the two, and reports it with a
 * distinct stop reason instead of looking like a clean finish.
 *
 * It cooperates with the existing abort plumbing rather than duplicating it: expiry
 * aborts the same `AbortController` the loop already threads through `chat()` and the
 * retry adapter, using {@link DEADLINE_ABORT_REASON} as the abort reason so an
 * abort caused by the deadline stays distinguishable from a caller-requested cancel.
 */

/** Abort reason used when the loop's wall-clock deadline elapses. */
export const DEADLINE_ABORT_REASON = "agent-runtime:wall-clock-deadline-exceeded";

/** True when an `AbortSignal.reason` came from a deadline rather than a caller cancel. */
export const isDeadlineAbort = (reason: unknown): boolean => reason === DEADLINE_ABORT_REASON;

/** The subset of loop options that determine the effective deadline. */
export interface DeadlineOptions {
  /** Relative wall-clock budget in ms, measured from loop start. `null` disables it. */
  timeoutMs?: number | null;
  /** Absolute epoch-ms deadline (e.g. a shared per-run deadline). `null` disables it. */
  deadlineAt?: number | null;
  /**
   * Read at resolve time: the current absolute deadline (epoch ms) or `null`.
   * For a deadline armed while the loop is already running — the unpriced
   * run's fallback, armed by the first dispatch the provider answered without
   * a cost. Non-`null`, it wins over a stale `deadlineAt`.
   */
  deadlineAtSource?: () => number | null;
}

/**
 * The effective absolute deadline, or `null` when the loop is uncapped in time.
 * When a relative timeout, an absolute deadline or a live deadline source is
 * given, the earliest wins — that is exactly the per-node (relative) vs
 * per-run (absolute) pairing. `deadlineAtSource` is read last and wins over a
 * stale `deadlineAt`: a fallback armed mid-flight must not be shadowed by a
 * snapshot taken before it existed.
 */
export const resolveDeadlineAt = (options: DeadlineOptions, now: number): number | null => {
  const candidates: number[] = [];
  const { timeoutMs, deadlineAt, deadlineAtSource } = options;
  if (timeoutMs !== undefined && timeoutMs !== null && Number.isFinite(timeoutMs)) {
    candidates.push(now + Math.max(0, timeoutMs));
  }
  if (deadlineAt !== undefined && deadlineAt !== null && Number.isFinite(deadlineAt)) {
    candidates.push(deadlineAt);
  }
  const live = deadlineAtSource?.() ?? null;
  if (live !== null && Number.isFinite(live)) candidates.push(live);
  if (candidates.length === 0) return null;
  return Math.min(...candidates);
};

/** A live deadline: checked between iterations and enforced mid-stream via abort. */
export interface DeadlineHandle {
  /** The resolved absolute deadline, or `null` when uncapped. */
  readonly deadlineAt: number | null;
  /** True once the deadline has elapsed (or its timer fired). */
  expired: () => boolean;
  /** Stop the timer. Idempotent; always called from a `finally`. */
  cancel: () => void;
  /**
   * Adopt a deadline armed after this handle started (a fallback that only
   * exists once the first unpriced dispatch reports). Earlier deadline wins.
   */
  armAt: (deadline: number) => void;
}

/**
 * Arm the deadline. Expiry aborts `abortController` with {@link DEADLINE_ABORT_REASON}
 * so an in-flight provider stream is cut off promptly instead of running to completion.
 */
export const startDeadline = (
  options: DeadlineOptions,
  abortController: AbortController,
  now: () => number = Date.now,
): DeadlineHandle => {
  let deadlineAt = resolveDeadlineAt(options, now());
  if (deadlineAt === null && options.deadlineAtSource === undefined) {
    return { deadlineAt: null, expired: () => false, cancel: () => {}, armAt: () => {} };
  }

  let fired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (until: number) => {
    timer = setTimeout(
      () => {
        fired = true;
        if (!abortController.signal.aborted) abortController.abort(DEADLINE_ABORT_REASON);
      },
      Math.max(0, until - now()),
    );
    // Never keep a worker process alive just to watch a 24h deadline.
    timer.unref?.();
  };
  if (deadlineAt !== null) arm(deadlineAt);

  return {
    /** Live: a fallback adopted later (`armAt`) is reported here too. */
    get deadlineAt() {
      return deadlineAt;
    },
    expired: () => fired || (deadlineAt !== null && now() >= deadlineAt),
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
    /** Adopt a fallback deadline armed after this handle started (idempotent). */
    armAt: (at: number) => {
      if (deadlineAt !== null && deadlineAt <= at) return;
      deadlineAt = at;
      if (timer !== undefined) clearTimeout(timer);
      arm(at);
    },
  };
};
