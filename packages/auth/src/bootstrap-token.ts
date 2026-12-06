import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { BOOTSTRAP_TOKEN_HEADER } from "./signup-policy.js";

export { BOOTSTRAP_TOKEN_HEADER };

/**
 * One-time first-admin bootstrap token (docs/deploy.md § First administrator: private access before public exposure).
 *
 * While no account exists and ADMIN_EMAILS is set, the server issues one
 * random token at startup, prints it to the boot log, and re-prints that same
 * unclaimed-token notice periodically until an account exists so it stays easy
 * to find in short container log views. The first-admin signup must present it
 * in {@link BOOTSTRAP_TOKEN_HEADER}; knowing a listed address is not enough.
 * Verification compares SHA-256 digests in constant time. The token and its
 * reminder live in this process's memory only: a restart issues a new one (the
 * old one stops working), and both are cleared immediately as soon as any
 * account exists, after which the bootstrap is closed for good and never
 * printed again.
 *
 * Nothing in this module logs the token on verification;
 * {@link issueBootstrapTokenIfNeeded} prints it through the injected logger.
 * The header ({@link BOOTSTRAP_TOKEN_HEADER}) is never logged: the request log
 * records no headers.
 */
const TOKEN_BYTES = 32;
// Upper bound on what is hashed for comparison, so an oversized header costs
// nothing extra. A real token is 43 base64url characters.
const MAX_CANDIDATE_LENGTH = 256;

/** Interval between re-printing an unclaimed bootstrap token notice (5 minutes). */
export const BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS = 5 * 60_000;

let activeDigest: Buffer | null = null;
// Monotonically increasing generation bumped on every issue/revoke so an
// in-flight reminder check can never outlive the token it was started for.
let tokenGeneration = 0;
// Stored at module scope (never captured in a reminder closure) so revocation
// or shutdown clears the plaintext notice immediately even if a DB check is
// still pending.
let activeReminderNotice: string | null = null;
let activeReminderStop: (() => void) | null = null;
// Compared against when no token is active, so verification takes the same
// path whether or not a token exists.
const PLACEHOLDER_DIGEST = createHash("sha256").update(randomBytes(TOKEN_BYTES)).digest();

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function formatBootstrapNotice(token: string): string {
  return [
    "[bootstrap] No account exists yet. One-time first-admin bootstrap token:",
    `[bootstrap]   ${token}`,
    "[bootstrap] Open /signup, sign up with an ADMIN_EMAILS address and paste this token.",
    "[bootstrap] It works once, only until the first account exists, and is replaced on every restart.",
  ].join("\n");
}

/**
 * Stop any scheduled reminder for the current unclaimed bootstrap token and
 * clear its in-memory notice immediately without invalidating an in-flight signup.
 */
export function stopBootstrapNoticeReminder(): void {
  activeReminderNotice = null;
  const stop = activeReminderStop;
  activeReminderStop = null;
  stop?.();
}

/** Issue a fresh token, replacing any previous one. Returns the plaintext once. */
export function issueBootstrapToken(): string {
  stopBootstrapNoticeReminder();
  tokenGeneration += 1;
  const token = randomBytes(TOKEN_BYTES).toString("base64url");
  activeDigest = digest(token);
  return token;
}

/** Whether an unconsumed token exists in this process. */
export function isBootstrapTokenActive(): boolean {
  return activeDigest !== null;
}

/**
 * Constant-time check of a presented token. Both sides are SHA-256 digests,
 * so `timingSafeEqual` always compares 32 bytes whatever the input length.
 */
export function verifyBootstrapToken(candidate: unknown): boolean {
  const expected = activeDigest;
  const presented =
    typeof candidate === "string" &&
    candidate.length > 0 &&
    candidate.length <= MAX_CANDIDATE_LENGTH
      ? candidate
      : "";
  const equal = timingSafeEqual(digest(presented), expected ?? PLACEHOLDER_DIGEST);
  return equal && expected !== null && presented !== "";
}

/** Clear the token and stop any reminder. Called once any account exists: the bootstrap is closed. */
export function revokeBootstrapToken(): void {
  activeDigest = null;
  activeReminderNotice = null;
  tokenGeneration += 1;
  stopBootstrapNoticeReminder();
}

type BootstrapUserLock = <T>(run: (countUsers: () => Promise<number>) => Promise<T>) => Promise<T>;

function startBootstrapNoticeReminder(opts: {
  generation: number;
  intervalMs: number;
  countUsers: () => Promise<number>;
  withBootstrapLock?: BootstrapUserLock;
  log: (message: string) => void;
  warn?: (message: string) => void;
}): void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (activeReminderStop === stop) {
      activeReminderStop = null;
      activeReminderNotice = null;
    }
  };
  const isCurrent = () =>
    !stopped &&
    tokenGeneration === opts.generation &&
    activeDigest !== null &&
    activeReminderNotice !== null;
  const scheduleNext = () => {
    if (!isCurrent()) {
      stop();
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      void onTick().catch(() => {
        if (isCurrent()) {
          scheduleNext();
        } else {
          stop();
        }
      });
    }, opts.intervalMs);
    timer.unref?.();
  };
  const onTick = async () => {
    if (!isCurrent()) {
      stop();
      return;
    }
    const runLock: BootstrapUserLock = opts.withBootstrapLock ?? ((run) => run(opts.countUsers));
    try {
      await runLock(async (checkUsers) => {
        const userCount = await checkUsers();
        if (!isCurrent()) {
          stop();
          return;
        }
        if (userCount > 0) {
          // An account appeared out of band (e.g. DB restore or SQL insert):
          // close the bootstrap for good and never print the token again.
          revokeBootstrapToken();
          return;
        }
        const noticeToLog = activeReminderNotice;
        if (noticeToLog === null) {
          stop();
          return;
        }
        opts.log(noticeToLog);
      });
    } catch (err) {
      // Fail closed on transient DB/lock/logger errors: never crash the server
      // via unhandledRejection and never print when account existence is unknown.
      const errLabel = err instanceof Error ? err.name : "unknown error";
      try {
        opts.warn?.(`[bootstrap] Reminder check failed (${errLabel}); retrying on next interval.`);
      } catch {
        // Never let secondary warning output trigger an unhandled rejection.
      }
    } finally {
      if (isCurrent()) {
        scheduleNext();
      } else {
        stop();
      }
    }
  };
  activeReminderStop = stop;
  scheduleNext();
}

/**
 * Startup step: issue and print a token when the bootstrap is possible
 * (ADMIN_EMAILS set, password sign-up available and no account yet), and
 * re-print that same notice at a modest interval until an account exists or
 * the token is revoked. Returns whether one was issued.
 *
 * With FORCE_SSO password sign-up is off, so a token could never be used, and
 * the first account must be the bootstrap administrator (SSO cannot create it:
 * ./user-creation-policy.ts). Print the way out instead; without a token the
 * setup state is `configure` and /login shows the same steps.
 */
export async function issueBootstrapTokenIfNeeded(deps: {
  adminEmailCount: number;
  passwordSignupEnabled: boolean;
  countUsers: () => Promise<number>;
  log: (message: string) => void;
  /** Optional sanitized warning sink for reminder failures. */
  warn?: (message: string) => void;
  /**
   * Optional transaction/lock wrapper for startup issuance and periodic
   * reminder ticks so checking for existing users and emitting the notice
   * serialize against concurrent user inserts (in-process or out-of-band).
   */
  withBootstrapLock?: BootstrapUserLock;
  /**
   * Cadence for re-printing the same unclaimed-token notice. Defaults to
   * {@link BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS} (5 minutes); pass `0` or
   * `null` to disable periodic reminders.
   */
  reminderIntervalMs?: number | null;
}): Promise<boolean> {
  revokeBootstrapToken();
  if (deps.adminEmailCount === 0) return false;

  const runLock: BootstrapUserLock = deps.withBootstrapLock ?? ((run) => run(deps.countUsers));
  let issuedGeneration: number | undefined;
  let issuedNotice: string | null = null;
  try {
    await runLock(async (checkUsers) => {
      if ((await checkUsers()) > 0) return;
      if (!deps.passwordSignupEnabled) {
        deps.log(
          [
            "[bootstrap] No account exists yet, but FORCE_SSO=true turns password sign-up off, so the first administrator cannot be created.",
            "[bootstrap] Restart with FORCE_SSO unset, sign up at /signup with an ADMIN_EMAILS address and the [bootstrap] token, and sign in once with SSO as that administrator (the identity provider must send the same, verified email, or the accounts do not link).",
            "[bootstrap] Only then turn FORCE_SSO back on: it disables password sign-in, so an administrator SSO cannot reach is locked out.",
          ].join("\n"),
        );
        return;
      }
      const token = issueBootstrapToken();
      const generation = tokenGeneration;
      const notice = formatBootstrapNotice(token);
      deps.log(notice);
      issuedGeneration = generation;
      issuedNotice = notice;
    });
  } catch (err) {
    revokeBootstrapToken();
    throw err;
  }
  if (issuedGeneration === undefined || issuedNotice === null) return false;

  const intervalMs =
    deps.reminderIntervalMs === undefined
      ? BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS
      : deps.reminderIntervalMs;
  if (
    typeof intervalMs === "number" &&
    Number.isFinite(intervalMs) &&
    intervalMs > 0 &&
    tokenGeneration === issuedGeneration &&
    activeDigest !== null
  ) {
    activeReminderNotice = issuedNotice;
    startBootstrapNoticeReminder({
      generation: issuedGeneration,
      intervalMs,
      countUsers: deps.countUsers,
      withBootstrapLock: deps.withBootstrapLock,
      log: deps.log,
      warn: deps.warn,
    });
  }
  return true;
}
