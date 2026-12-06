import * as crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

const {
  BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS,
  isBootstrapTokenActive,
  issueBootstrapToken,
  issueBootstrapTokenIfNeeded,
  revokeBootstrapToken,
  stopBootstrapNoticeReminder,
  verifyBootstrapToken,
} = await import("./bootstrap-token");

afterEach(() => {
  revokeBootstrapToken();
  vi.useRealTimers();
  vi.mocked(crypto.timingSafeEqual).mockClear();
});

describe("verifyBootstrapToken", () => {
  it("accepts only the active token", () => {
    const token = issueBootstrapToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(verifyBootstrapToken(token)).toBe(true);
    expect(verifyBootstrapToken(`${token}x`)).toBe(false);
    expect(verifyBootstrapToken(token.slice(1))).toBe(false);
    expect(verifyBootstrapToken("")).toBe(false);
    expect(verifyBootstrapToken(undefined)).toBe(false);
    expect(verifyBootstrapToken(42)).toBe(false);
    expect(verifyBootstrapToken("x".repeat(10_000))).toBe(false);
  });

  it("compares fixed-length digests in constant time for every input, matching or not", () => {
    const token = issueBootstrapToken();
    for (const candidate of [token, "short", "x".repeat(300), undefined]) {
      verifyBootstrapToken(candidate);
    }
    const calls = vi.mocked(crypto.timingSafeEqual).mock.calls;
    expect(calls).toHaveLength(4);
    for (const [a, b] of calls) {
      expect((a as Buffer).length).toBe(32);
      expect((b as Buffer).length).toBe(32);
    }
  });

  it("still runs the comparison, and refuses, when no token is active", () => {
    expect(isBootstrapTokenActive()).toBe(false);
    expect(verifyBootstrapToken("anything")).toBe(false);
    expect(crypto.timingSafeEqual).toHaveBeenCalledOnce();
  });

  it("is spent by revocation (the first account closes the bootstrap)", () => {
    const token = issueBootstrapToken();
    revokeBootstrapToken();
    expect(verifyBootstrapToken(token)).toBe(false);
  });
});

describe("issueBootstrapTokenIfNeeded (server start)", () => {
  it("issues and logs a token once, under the [bootstrap] prefix, when no account exists", async () => {
    const log = vi.fn();
    const issued = await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      countUsers: async () => 0,
      log,
    });
    expect(issued).toBe(true);
    expect(log).toHaveBeenCalledOnce();
    const message = String(log.mock.calls[0]?.[0]);
    const token = /\[bootstrap\] {3}(\S+)/.exec(message)?.[1];
    expect(token).toBeDefined();
    expect(verifyBootstrapToken(token)).toBe(true);
    for (const line of message.split("\n")) expect(line.startsWith("[bootstrap]")).toBe(true);
  });

  it("a restart issues a new token and the previous one stops working", async () => {
    const tokens: string[] = [];
    for (let boot = 0; boot < 2; boot++) {
      await issueBootstrapTokenIfNeeded({
        adminEmailCount: 1,
        passwordSignupEnabled: true,
        countUsers: async () => 0,
        log: (m) => tokens.push(/\[bootstrap\] {3}(\S+)/.exec(m)?.[1] ?? ""),
      });
    }
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(verifyBootstrapToken(tokens[0])).toBe(false);
    expect(verifyBootstrapToken(tokens[1])).toBe(true);
  });

  it("issues and logs nothing once an account exists (a restart after the bootstrap)", async () => {
    issueBootstrapToken();
    const log = vi.fn();
    await expect(
      issueBootstrapTokenIfNeeded({
        adminEmailCount: 1,
        passwordSignupEnabled: true,
        countUsers: async () => 1,
        log,
      }),
    ).resolves.toBe(false);
    expect(log).not.toHaveBeenCalled();
    expect(isBootstrapTokenActive()).toBe(false);
  });

  it("issues nothing without ADMIN_EMAILS (and skips the database read)", async () => {
    const countUsers = vi.fn(async () => 0);
    const log = vi.fn();
    await expect(
      issueBootstrapTokenIfNeeded({
        adminEmailCount: 0,
        passwordSignupEnabled: true,
        countUsers,
        log,
      }),
    ).resolves.toBe(false);
    expect(countUsers).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("issues no unusable token under FORCE_SSO and logs how to create the administrator", async () => {
    const log = vi.fn();
    await expect(
      issueBootstrapTokenIfNeeded({
        adminEmailCount: 1,
        passwordSignupEnabled: false,
        countUsers: async () => 0,
        log,
      }),
    ).resolves.toBe(false);
    expect(isBootstrapTokenActive()).toBe(false);
    expect(log).toHaveBeenCalledOnce();
    const message = String(log.mock.calls[0]?.[0]);
    expect(message).toContain("FORCE_SSO");
    // The handoff must prove SSO reaches the administrator before forcing it.
    expect(message).toMatch(/sign in once with SSO as that administrator/);
    expect(message).toMatch(/Only then turn FORCE_SSO back on/);
    expect(message).not.toMatch(/\[bootstrap\] {3}\S/);
  });
});

describe("unclaimed bootstrap token reminder", () => {
  it("re-prints the exact same unclaimed-token notice every 5 minutes without rotating the token", async () => {
    vi.useFakeTimers();
    const countUsers = vi.fn(async () => 0);
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      countUsers,
      log,
    });

    expect(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS).toBe(5 * 60_000);
    expect(log).toHaveBeenCalledTimes(1);
    const initialNotice = String(log.mock.calls[0]?.[0]);
    const initialToken = /\[bootstrap\] {3}(\S+)/.exec(initialNotice)?.[1];
    expect(initialToken).toBeDefined();

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS - 1);
    expect(log).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[1]?.[0]).toBe(initialNotice);

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(log).toHaveBeenCalledTimes(3);
    expect(log.mock.calls[2]?.[0]).toBe(initialNotice);
    expect(verifyBootstrapToken(initialToken)).toBe(true);
    expect(countUsers).toHaveBeenCalledTimes(3);
  });

  it("stops immediately and never prints again once revoked by the first signup", async () => {
    vi.useFakeTimers();
    const countUsers = vi.fn(async () => 0);
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      countUsers,
      log,
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(countUsers).toHaveBeenCalledTimes(1);

    revokeBootstrapToken();

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 5);
    expect(log).toHaveBeenCalledTimes(1);
    expect(countUsers).toHaveBeenCalledTimes(1);
    expect(isBootstrapTokenActive()).toBe(false);
  });

  it("revokes the token and never prints again once an account exists in the database", async () => {
    vi.useFakeTimers();
    let users = 0;
    const countUsers = vi.fn(async () => users);
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      countUsers,
      log,
    });
    const token = /\[bootstrap\] {3}(\S+)/.exec(String(log.mock.calls[0]?.[0]))?.[1];
    expect(verifyBootstrapToken(token)).toBe(true);

    users = 1;
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(log).toHaveBeenCalledTimes(1);
    expect(isBootstrapTokenActive()).toBe(false);
    expect(verifyBootstrapToken(token)).toBe(false);

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(log).toHaveBeenCalledTimes(1);
    expect(countUsers).toHaveBeenCalledTimes(2);
  });

  it("never prints if revocation happens while a reminder countUsers check is in flight", async () => {
    vi.useFakeTimers();
    let resolvePendingCheck: ((count: number) => void) | undefined;
    let call = 0;
    const countUsers = vi.fn(async () => {
      call += 1;
      if (call === 1) return 0;
      return await new Promise<number>((resolve) => {
        resolvePendingCheck = resolve;
      });
    });
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      countUsers,
      log,
    });
    expect(log).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(resolvePendingCheck).toBeDefined();

    // First admin signs up while the reminder's DB read is still in flight.
    revokeBootstrapToken();
    resolvePendingCheck?.(0);
    await Promise.resolve();
    await Promise.resolve();

    expect(log).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("fails closed on transient countUsers errors, warns sanitized name, and retries", async () => {
    vi.useFakeTimers();
    let call = 0;
    const countUsers = vi.fn(async () => {
      call += 1;
      if (call === 2) throw new TypeError("secret connection string");
      return 0;
    });
    const log = vi.fn();
    const warn = vi.fn();

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      countUsers,
      log,
      warn,
    });
    expect(log).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(log).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain("TypeError");
    expect(warn.mock.calls[0]?.[0]).not.toContain("secret connection string");
    expect(isBootstrapTokenActive()).toBe(true);

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[1]?.[0]).toBe(log.mock.calls[0]?.[0]);
  });

  it("handles a throwing logger on reminder ticks without unhandled rejections and retries", async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let logCalls = 0;
      const log = vi.fn(() => {
        logCalls += 1;
        if (logCalls === 2) throw new RangeError("stdout unavailable");
      });
      const warn = vi.fn(() => {
        throw new Error("stderr unavailable");
      });

      await issueBootstrapTokenIfNeeded({
        adminEmailCount: 1,
        passwordSignupEnabled: true,
        countUsers: async () => 0,
        log,
        warn,
      });
      expect(log).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
      expect(log).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]?.[0]).toContain("RangeError");
      expect(warn.mock.calls[0]?.[0]).not.toContain("stdout unavailable");
      expect(unhandled).toEqual([]);
      expect(isBootstrapTokenActive()).toBe(true);

      await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
      expect(log).toHaveBeenCalledTimes(3);
      expect(log.mock.calls[2]?.[0]).toBe(log.mock.calls[0]?.[0]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("serializes startup and reminder checks/emission inside withBootstrapLock against external inserts", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    let usersInDb = 0;
    let lockHeld = false;

    const withBootstrapLock = vi.fn(
      async <T>(run: (checkUsers: () => Promise<number>) => Promise<T>): Promise<T> => {
        lockHeld = true;
        events.push("lock:acquire");
        try {
          return await run(async () => {
            events.push(`check:locked=${lockHeld}`);
            return usersInDb;
          });
        } finally {
          events.push("lock:release");
          lockHeld = false;
        }
      },
    );
    const unlockedCountUsers = vi.fn(async () => usersInDb);
    const log = vi.fn(() => {
      events.push(`log:locked=${lockHeld}`);
    });

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      countUsers: unlockedCountUsers,
      withBootstrapLock,
      log,
    });
    // Startup check, issuance, and notice emission all execute under the lock.
    expect(unlockedCountUsers).not.toHaveBeenCalled();
    expect(events).toEqual([
      "lock:acquire",
      "check:locked=true",
      "log:locked=true",
      "lock:release",
    ]);
    events.length = 0;

    // First reminder: check and notice emission both execute while the lock is held.
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(events).toEqual([
      "lock:acquire",
      "check:locked=true",
      "log:locked=true",
      "lock:release",
    ]);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[1]?.[0]).toBe(log.mock.calls[0]?.[0]);
    events.length = 0;

    // An out-of-band writer commits a user before the next tick acquires the lock.
    usersInDb = 1;
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(events).toEqual(["lock:acquire", "check:locked=true", "lock:release"]);
    expect(log).toHaveBeenCalledTimes(2);
    expect(isBootstrapTokenActive()).toBe(false);

    // No further lock acquisitions or logs once closed.
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 2);
    expect(withBootstrapLock).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("issues nothing at startup if an external insert commits before withBootstrapLock acquires", async () => {
    vi.useFakeTimers();
    let usersInDb = 0;
    const log = vi.fn();

    const issued = await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      countUsers: async () => 0,
      withBootstrapLock: async (run) => {
        // Simulate an external INSERT committing right before the lock is granted.
        usersInDb = 1;
        return run(async () => usersInDb);
      },
      log,
    });

    expect(issued).toBe(false);
    expect(log).not.toHaveBeenCalled();
    expect(isBootstrapTokenActive()).toBe(false);
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 2);
    expect(log).not.toHaveBeenCalled();
  });

  it("revokes the issued token if startup initialization fails inside withBootstrapLock", async () => {
    vi.useFakeTimers();
    const log = vi.fn(() => {
      throw new Error("stdout failed");
    });

    await expect(
      issueBootstrapTokenIfNeeded({
        adminEmailCount: 1,
        passwordSignupEnabled: true,
        countUsers: async () => 0,
        withBootstrapLock: async (run) => run(async () => 0),
        log,
      }),
    ).rejects.toThrow("stdout failed");

    expect(isBootstrapTokenActive()).toBe(false);
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 2);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("stops reminders on shutdown without revoking an active token for in-flight requests", async () => {
    vi.useFakeTimers();
    const countUsers = vi.fn(async () => 0);
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      countUsers,
      log,
    });
    const token = /\[bootstrap\] {3}(\S+)/.exec(String(log.mock.calls[0]?.[0]))?.[1];

    stopBootstrapNoticeReminder();
    expect(verifyBootstrapToken(token)).toBe(true);

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(log).toHaveBeenCalledTimes(1);
    expect(countUsers).toHaveBeenCalledTimes(1);
  });

  it("cancels any previous reminder when a new token is issued", async () => {
    vi.useFakeTimers();
    const logFirst = vi.fn();
    const logSecond = vi.fn();

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      countUsers: async () => 0,
      log: logFirst,
    });
    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      countUsers: async () => 0,
      log: logSecond,
    });

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(logFirst).toHaveBeenCalledTimes(1);
    expect(logSecond).toHaveBeenCalledTimes(2);
    expect(logSecond.mock.calls[1]?.[0]).toBe(logSecond.mock.calls[0]?.[0]);
  });

  it("allows disabling reminders and starts none when no token is issued", async () => {
    vi.useFakeTimers();
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      countUsers: async () => 0,
      log,
      reminderIntervalMs: 0,
    });
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 2);
    expect(log).toHaveBeenCalledTimes(1);

    const ssoLog = vi.fn();
    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: false,
      countUsers: async () => 0,
      log: ssoLog,
    });
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 2);
    expect(ssoLog).toHaveBeenCalledTimes(1);
  });
});
