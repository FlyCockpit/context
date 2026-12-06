/**
 * Bounded, tracked in-process dispatcher for anonymous-triggered auth emails
 * (email verification and password reset).
 *
 * Better-Auth invokes `emailVerification.sendVerificationEmail` only for a
 * genuinely new sign-up or an unverified account, and `sendResetPassword` only
 * for an existing account. Awaiting a locale lookup or SMTP inside the HTTP
 * request therefore exposes an account-existence timing side channel whenever
 * SMTP latency exceeds a few milliseconds.
 *
 * Moving both deliveries off the request path closes that SMTP timing channel
 * without persisting live signed verification/reset links in the job table:
 * - `schedule()` returns synchronously and starts delivery in a macrotask turn
 *   (`setTimeout(..., 0)`), after the HTTP handler and its microtask chain
 *   settle, so neither locale lookup, email rendering, SMTP setup,
 *   post-delivery bookkeeping, nor failure logging runs before the HTTP
 *   response completes.
 * - Server-side retries happen inside `sendEmail()` (up to 3 attempts within
 *   `SEND_DEADLINE_MS`). Both synchronous throws and async rejections from
 *   `deliver()` and reporter callbacks are contained and logged with a fixed
 *   allowlisted error category only (never recipient email, link URL/token, or
 *   raw error text), so background failures can never surface to the requester
 *   or trigger an `unhandledRejection` shutdown.
 * - In-flight tasks are capped by `maxInFlight`. `drain(timeoutMs)` lets
 *   graceful server shutdown wait for pending tasks after HTTP close and before
 *   disconnecting Postgres, bounded by the shutdown budget.
 */

const MAX_IN_FLIGHT_AUTH_EMAILS = 64;

const ALLOWED_ERROR_CATEGORIES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "AbortError",
  "SmtpDeadlineError",
  "LocaleLookupTimeoutError",
  "PrismaClientKnownRequestError",
  "PrismaClientUnknownRequestError",
  "PrismaClientInitializationError",
  "PrismaClientValidationError",
  "PrismaClientRustPanicError",
]);

type AuthEmailKind = "verification" | "reset-password";

type AuthEmailPayload =
  | {
      kind: "verification";
      userId: string;
      email: string;
      url: string;
      locale?: string | null;
    }
  | {
      kind: "reset-password";
      userId: string;
      email: string;
      url: string;
      token: string;
      locale?: string | null;
    };

interface AuthEmailDispatcher {
  schedule(payload: AuthEmailPayload): boolean;
  drain(timeoutMs?: number): Promise<boolean>;
  inFlightCount(): number;
}

export function classifyAuthEmailError(error: unknown): string {
  try {
    if (!(error instanceof Error)) return "UnknownError";
    const name = Object.prototype.hasOwnProperty.call(error, "name")
      ? error.name
      : Object.getPrototypeOf(error)?.name;
    if (typeof name === "string" && ALLOWED_ERROR_CATEGORIES.has(name)) {
      return name;
    }
    return "Error";
  } catch {
    return "UnknownError";
  }
}

function invokeReporter<T>(reporter: (arg: T) => unknown, arg: T): void {
  try {
    void Promise.resolve(reporter(arg)).catch(() => {});
  } catch {
    // Reporter failures must never escape into uncaughtException/unhandledRejection.
  }
}

function defaultOnError({ kind, error }: { kind: AuthEmailKind; error: unknown }): void {
  const label = kind === "reset-password" ? "password reset" : "verification";
  console.error(`[auth] ${label} email delivery failed (${classifyAuthEmailError(error)})`);
}

function defaultOnDrop(droppedCount: number): void {
  console.warn(`[auth] auth email background queue full; dropped ${droppedCount} delivery(ies)`);
}

export function createAuthEmailDispatcher(
  deliver: (payload: AuthEmailPayload) => Promise<void>,
  options: {
    maxInFlight?: number;
    onError?: (info: { kind: AuthEmailKind; error: unknown }) => unknown;
    onDrop?: (droppedCount: number) => unknown;
  } = {},
): AuthEmailDispatcher {
  const maxInFlight = options.maxInFlight ?? MAX_IN_FLIGHT_AUTH_EMAILS;
  const onError = options.onError ?? defaultOnError;
  const onDrop = options.onDrop ?? defaultOnDrop;
  const inFlight = new Set<Promise<void>>();
  let droppedSinceLastReport = 0;
  let dropReportScheduled = false;

  function scheduleDropReport(): void {
    droppedSinceLastReport += 1;
    if (dropReportScheduled) return;
    dropReportScheduled = true;
    // Defer to a macrotask turn so stderr logging never runs before the
    // awaiting HTTP callback/response promise settles.
    const timer = setTimeout(() => {
      const count = droppedSinceLastReport;
      droppedSinceLastReport = 0;
      dropReportScheduled = false;
      if (count > 0) invokeReporter(onDrop, count);
    }, 0);
    timer.unref?.();
  }

  return {
    schedule(payload) {
      if (inFlight.size >= maxInFlight) {
        // Never perform synchronous stderr I/O on the HTTP request path.
        scheduleDropReport();
        return false;
      }
      const task = new Promise<void>((resolve) => {
        // Defer execution to a macrotask turn so rendering, SMTP setup, and
        // fast-failure logging all run after the HTTP response settles.
        const timer = setTimeout(() => {
          void Promise.resolve()
            .then(() => deliver(payload))
            .catch((error: unknown) => {
              invokeReporter(onError, { kind: payload.kind, error });
            })
            .finally(() => {
              inFlight.delete(task);
              resolve();
            });
        }, 0);
        timer.unref?.();
      });
      inFlight.add(task);
      return true;
    },

    async drain(timeoutMs = 5_000) {
      if (inFlight.size === 0) return true;
      const deadline = performance.now() + Math.max(0, timeoutMs);
      while (inFlight.size > 0) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) return false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settled = await Promise.race([
          Promise.allSettled([...inFlight]).then(() => true),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), remaining);
          }),
        ]).finally(() => clearTimeout(timer));
        if (!settled) return false;
      }
      return true;
    },

    inFlightCount: () => inFlight.size,
  };
}
