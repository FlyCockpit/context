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
      hasUsers: async () => false,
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
        hasUsers: async () => false,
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
        hasUsers: async () => true,
        log,
      }),
    ).resolves.toBe(false);
    expect(log).not.toHaveBeenCalled();
    expect(isBootstrapTokenActive()).toBe(false);
  });

  it("issues nothing without ADMIN_EMAILS (and skips the database read)", async () => {
    const hasUsers = vi.fn(async () => false);
    const log = vi.fn();
    await expect(
      issueBootstrapTokenIfNeeded({
        adminEmailCount: 0,
        passwordSignupEnabled: true,
        hasUsers,
        log,
      }),
    ).resolves.toBe(false);
    expect(hasUsers).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("issues no unusable token under FORCE_SSO and logs how to create the administrator", async () => {
    const log = vi.fn();
    await expect(
      issueBootstrapTokenIfNeeded({
        adminEmailCount: 1,
        passwordSignupEnabled: false,
        hasUsers: async () => false,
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
    const hasUsers = vi.fn(async () => false);
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      hasUsers,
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
    expect(hasUsers).toHaveBeenCalledTimes(3);
  });

  it("stops immediately and never prints again once revoked by the first signup", async () => {
    vi.useFakeTimers();
    const hasUsers = vi.fn(async () => false);
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      hasUsers,
      log,
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(hasUsers).toHaveBeenCalledTimes(1);

    revokeBootstrapToken();

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 5);
    expect(log).toHaveBeenCalledTimes(1);
    expect(hasUsers).toHaveBeenCalledTimes(1);
    expect(isBootstrapTokenActive()).toBe(false);
  });

  it("revokes the token and never prints again once an account exists in the database", async () => {
    vi.useFakeTimers();
    let users = false;
    const hasUsers = vi.fn(async () => users);
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      hasUsers,
      log,
    });
    const token = /\[bootstrap\] {3}(\S+)/.exec(String(log.mock.calls[0]?.[0]))?.[1];
    expect(verifyBootstrapToken(token)).toBe(true);

    users = true;
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(log).toHaveBeenCalledTimes(1);
    expect(isBootstrapTokenActive()).toBe(false);
    expect(verifyBootstrapToken(token)).toBe(false);

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(log).toHaveBeenCalledTimes(1);
    expect(hasUsers).toHaveBeenCalledTimes(2);
  });

  it("never prints if revocation happens while a reminder hasUsers check is in flight", async () => {
    vi.useFakeTimers();
    let resolvePendingCheck: ((hasUsers: boolean) => void) | undefined;
    let call = 0;
    const hasUsers = vi.fn(async () => {
      call += 1;
      if (call === 1) return false;
      return await new Promise<boolean>((resolve) => {
        resolvePendingCheck = resolve;
      });
    });
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      hasUsers,
      log,
    });
    expect(log).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS);
    expect(resolvePendingCheck).toBeDefined();

    // First admin signs up while the reminder's DB read is still in flight.
    revokeBootstrapToken();
    resolvePendingCheck?.(false);
    await Promise.resolve();
    await Promise.resolve();

    expect(log).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("fails closed on transient hasUsers errors, warns sanitized name, and retries", async () => {
    vi.useFakeTimers();
    let call = 0;
    const hasUsers = vi.fn(async () => {
      call += 1;
      if (call === 2) throw new TypeError("secret connection string");
      return false;
    });
    const log = vi.fn();
    const warn = vi.fn();

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      hasUsers,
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
        hasUsers: async () => false,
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

  it("revokes the issued token if the startup notice fails", async () => {
    vi.useFakeTimers();
    const log = vi.fn(() => {
      throw new Error("stdout failed");
    });

    await expect(
      issueBootstrapTokenIfNeeded({
        adminEmailCount: 1,
        passwordSignupEnabled: true,
        hasUsers: async () => false,
        log,
      }),
    ).rejects.toThrow("stdout failed");

    expect(isBootstrapTokenActive()).toBe(false);
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 2);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("stops reminders on shutdown without revoking an active token for in-flight requests", async () => {
    vi.useFakeTimers();
    const hasUsers = vi.fn(async () => false);
    const log = vi.fn();

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      hasUsers,
      log,
    });
    const token = /\[bootstrap\] {3}(\S+)/.exec(String(log.mock.calls[0]?.[0]))?.[1];

    stopBootstrapNoticeReminder();
    expect(verifyBootstrapToken(token)).toBe(true);

    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 3);
    expect(log).toHaveBeenCalledTimes(1);
    expect(hasUsers).toHaveBeenCalledTimes(1);
  });

  it("cancels any previous reminder when a new token is issued", async () => {
    vi.useFakeTimers();
    const logFirst = vi.fn();
    const logSecond = vi.fn();

    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      hasUsers: async () => false,
      log: logFirst,
    });
    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: true,
      hasUsers: async () => false,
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
      hasUsers: async () => false,
      log,
      reminderIntervalMs: 0,
    });
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 2);
    expect(log).toHaveBeenCalledTimes(1);

    const ssoLog = vi.fn();
    await issueBootstrapTokenIfNeeded({
      adminEmailCount: 1,
      passwordSignupEnabled: false,
      hasUsers: async () => false,
      log: ssoLog,
    });
    await vi.advanceTimersByTimeAsync(BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS * 2);
    expect(ssoLog).toHaveBeenCalledTimes(1);
  });
});
