import type { Session } from "@cockpit-context/auth";
import { createRouterClient, ORPCError } from "@orpc/server";
import type { MockInstance } from "vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Context } from "../context";
import {
  authRouter,
  passwordCapabilities,
  resetVerifyTransportCacheForTests,
  verifyEmailTransportBudgetKey,
} from "./auth";

vi.mock("@cockpit-context/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  const db = mockDeep();
  db.appSetting.findMany.mockResolvedValue([]);
  return { default: db };
});

vi.mock("@cockpit-context/env/server", () => ({
  env: {},
  ADMIN_EMAILS: new Set<string>(),
  FORCE_SSO: false,
}));

// authRouter imports verifyTransport for the email-OTP delivery preflight.
const verifyTransportMock = vi.fn<() => Promise<boolean>>();
vi.mock("@cockpit-context/mailer", () => ({
  verifyTransport: () => verifyTransportMock(),
}));

// Capture how the budget is DECLARED, what key it is charged against, and
// let a test make the next consume throw — `createProcedureBudget` itself is
// covered by its own test.
const budget = vi.hoisted(() => ({
  options: [] as Array<Record<string, unknown>>,
  keys: [] as string[],
  errorQueue: [] as unknown[],
}));
vi.mock("../lib/procedure-budget", () => ({
  createProcedureBudget: (options: Record<string, unknown>) => {
    budget.options.push(options);
    return async (key: string) => {
      budget.keys.push(key);
      const error = budget.errorQueue.shift();
      if (error) throw error;
    };
  },
}));

const { default: prisma } = await import("@cockpit-context/db");

const db = prisma as unknown as {
  account: { findFirst: MockInstance };
  user: { update: MockInstance };
};

function buildContext(
  sessionOverride?: Partial<{
    user: Partial<Session["user"]>;
    session: Partial<Session["session"]>;
  }> | null,
  clientIp?: string,
): Context {
  if (sessionOverride === null) return { session: null, clientIp };
  return {
    session: {
      user: {
        id: "test-user-id",
        email: "test@example.com",
        name: "Test User",
        emailVerified: true,
        role: "user",
        twoFactorEnabled: false,
        image: null,
        banned: false,
        banReason: null,
        banExpires: null,
        createdAt: new Date("2025-01-01"),
        updatedAt: new Date("2025-01-01"),
        ...sessionOverride?.user,
      },
      session: {
        id: "test-session-id",
        userId: sessionOverride?.user?.id ?? "test-user-id",
        token: "test-token",
        expiresAt: new Date(Date.now() + 86_400_000),
        ipAddress: "127.0.0.1",
        userAgent: "vitest",
        createdAt: new Date("2025-01-01"),
        updatedAt: new Date("2025-01-01"),
        ...sessionOverride?.session,
      },
    } as Session,
    clientIp,
  };
}

describe("authRouter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    budget.keys.length = 0;
    budget.errorQueue.length = 0;
    // The verifyTransport cache is module state shared with the other tests in
    // this file; without this reset one test's probe leaks into the next.
    resetVerifyTransportCacheForTests();
  });

  describe("passwordCapabilities", () => {
    it("requires authentication", async () => {
      const ctx = buildContext(null);
      const client = createRouterClient(authRouter, { context: ctx });

      await expect(client.passwordCapabilities()).rejects.toSatisfy((err: ORPCError) => {
        expect(err).toBeInstanceOf(ORPCError);
        expect(err.code).toBe("UNAUTHORIZED");
        return true;
      });
      expect(db.account.findFirst).not.toHaveBeenCalled();
    });

    it("enables changes for the calling user's password-bearing credential account", async () => {
      db.account.findFirst.mockResolvedValue({ id: "credential-account-id" });

      const ctx = buildContext();
      const client = createRouterClient(authRouter, { context: ctx });

      const result = await client.passwordCapabilities();

      expect(result).toEqual({ canChangePassword: true });
      expect(db.account.findFirst).toHaveBeenCalledWith({
        where: {
          userId: "test-user-id",
          providerId: "credential",
          password: { not: null },
        },
        select: { id: true },
      });
      expect(Object.keys(result)).toEqual(["canChangePassword"]);
      expect(typeof result.canChangePassword).toBe("boolean");
    });

    it("disables changes when no password-bearing credential account exists", async () => {
      db.account.findFirst.mockResolvedValue(null);

      const ctx = buildContext();
      const client = createRouterClient(authRouter, { context: ctx });

      await expect(client.passwordCapabilities()).resolves.toEqual({
        canChangePassword: false,
      });
    });

    it("disables changes when force-SSO policy is active", () => {
      expect(
        passwordCapabilities({
          forceSso: true,
          hasPasswordCredential: true,
        }),
      ).toEqual({ canChangePassword: false });
    });
  });

  describe("updateLocale", () => {
    it("requires authentication (unauthenticated → UNAUTHORIZED)", async () => {
      const ctx = buildContext(null);
      const client = createRouterClient(authRouter, { context: ctx });

      await expect(client.updateLocale({ locale: "es-MX" })).rejects.toSatisfy((err: ORPCError) => {
        expect(err).toBeInstanceOf(ORPCError);
        expect(err.code).toBe("UNAUTHORIZED");
        return true;
      });
      expect(db.user.update).not.toHaveBeenCalled();
    });

    it("updates the calling user's locale on a valid input", async () => {
      db.user.update.mockResolvedValue({});

      const ctx = buildContext();
      const client = createRouterClient(authRouter, { context: ctx });

      const result = await client.updateLocale({ locale: "es-MX" });

      expect(result).toEqual({ success: true });
      expect(db.user.update).toHaveBeenCalledWith({
        where: { id: "test-user-id" },
        data: { locale: "es-MX" },
      });
    });

    it("rejects an unsupported locale at Zod input validation (no Prisma write)", async () => {
      const ctx = buildContext();
      const client = createRouterClient(authRouter, { context: ctx });

      await expect(
        // @ts-expect-error — exercising input validation against an unsupported locale.
        client.updateLocale({ locale: "fr-FR" }),
      ).rejects.toBeInstanceOf(Error);
      expect(db.user.update).not.toHaveBeenCalled();
    });
  });

  describe("verifyEmailTransport", () => {
    it("is public — callable without a session", async () => {
      verifyTransportMock.mockResolvedValue(true);
      const client = createRouterClient(authRouter, { context: buildContext(null) });

      const result = await client.verifyEmailTransport();

      expect(result).toEqual({ ok: true });
    });

    it("reports ok=false when the SMTP transport is unreachable", async () => {
      verifyTransportMock.mockResolvedValue(false);
      const client = createRouterClient(authRouter, { context: buildContext(null) });

      const result = await client.verifyEmailTransport();

      expect(result).toEqual({ ok: false });
      expect(verifyTransportMock).toHaveBeenCalledOnce();
    });

    it("refuses the call over budget WITHOUT opening an SMTP connection", async () => {
      budget.errorQueue.push(
        new ORPCError("TOO_MANY_REQUESTS", {
          message: "Too many email code requests. Try again in 42s.",
          data: { retryAfterSeconds: 42 },
        }),
      );
      const client = createRouterClient(authRouter, {
        context: buildContext(null, "198.51.100.9"),
      });

      await expect(client.verifyEmailTransport()).rejects.toSatisfy((err: ORPCError) => {
        expect(err).toBeInstanceOf(ORPCError);
        expect(err.code).toBe("TOO_MANY_REQUESTS");
        return true;
      });
      // The budget must be consumed BEFORE verifyTransport: a refused call
      // must never reach SMTP.
      expect(verifyTransportMock).not.toHaveBeenCalled();
      expect(budget.keys).toEqual(["ip:198.51.100.9"]);
    });

    it("surfaces the fail-closed SERVICE_UNAVAILABLE mode without touching SMTP", async () => {
      budget.errorQueue.push(new ORPCError("SERVICE_UNAVAILABLE", { message: "unavailable" }));
      const client = createRouterClient(authRouter, {
        context: buildContext(null, "198.51.100.9"),
      });

      await expect(client.verifyEmailTransport()).rejects.toSatisfy((err: ORPCError) => {
        expect(err).toBeInstanceOf(ORPCError);
        expect(err.code).toBe("SERVICE_UNAVAILABLE");
        return true;
      });
      expect(verifyTransportMock).not.toHaveBeenCalled();
    });

    it("caches the probe for 60s — a second call within the TTL reuses it", async () => {
      verifyTransportMock.mockResolvedValue(true);
      const client = createRouterClient(authRouter, { context: buildContext(null, "10.0.0.1") });

      expect(await client.verifyEmailTransport()).toEqual({ ok: true });
      expect(await client.verifyEmailTransport()).toEqual({ ok: true });

      expect(verifyTransportMock).toHaveBeenCalledOnce();
      // The budget still charges per call — the cache never makes probing free.
      expect(budget.keys).toEqual(["ip:10.0.0.1", "ip:10.0.0.1"]);
    });

    it("caches a false probe too, so an SMTP outage is not re-probed per login", async () => {
      verifyTransportMock.mockResolvedValue(false);
      const client = createRouterClient(authRouter, { context: buildContext(null, "10.0.0.2") });

      expect(await client.verifyEmailTransport()).toEqual({ ok: false });
      expect(await client.verifyEmailTransport()).toEqual({ ok: false });

      expect(verifyTransportMock).toHaveBeenCalledOnce();
    });

    it("collapses concurrent callers onto one in-flight probe", async () => {
      let releaseProbe: ((value: boolean) => void) | undefined;
      verifyTransportMock.mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            releaseProbe = resolve;
          }),
      );
      const client = createRouterClient(authRouter, { context: buildContext(null, "10.0.0.3") });

      const first = client.verifyEmailTransport();
      const second = client.verifyEmailTransport();
      const third = client.verifyEmailTransport();
      // The handler only reaches verifyTransport after its budget await, so
      // give the in-flight probe a tick to start before releasing it.
      await vi.waitFor(() => expect(verifyTransportMock).toHaveBeenCalledOnce());
      releaseProbe?.(true);
      expect(await Promise.all([first, second, third])).toEqual([
        { ok: true },
        { ok: true },
        { ok: true },
      ]);

      expect(verifyTransportMock).toHaveBeenCalledOnce();
      expect(budget.keys).toEqual(["ip:10.0.0.3", "ip:10.0.0.3", "ip:10.0.0.3"]);
    });

    it("re-probes once the 60s TTL has expired", async () => {
      vi.useFakeTimers();
      try {
        verifyTransportMock.mockResolvedValue(true);
        const client = createRouterClient(authRouter, { context: buildContext(null, "10.0.0.4") });

        await client.verifyEmailTransport();
        await vi.advanceTimersByTimeAsync(59_000);
        await client.verifyEmailTransport();
        expect(verifyTransportMock).toHaveBeenCalledOnce();

        await vi.advanceTimersByTimeAsync(1_001);
        await client.verifyEmailTransport();
        expect(verifyTransportMock).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not cache a probe that threw — the next call tries SMTP again", async () => {
      verifyTransportMock.mockRejectedValueOnce(new Error("smtp timeout"));
      verifyTransportMock.mockResolvedValueOnce(true);
      const client = createRouterClient(authRouter, { context: buildContext(null, "10.0.0.5") });

      await expect(client.verifyEmailTransport()).rejects.toThrow("smtp timeout");
      expect(await client.verifyEmailTransport()).toEqual({ ok: true });
      expect(verifyTransportMock).toHaveBeenCalledTimes(2);
    });
  });

  describe("verifyEmailTransport rate budget", () => {
    it("is declared fail-closed with its own SMTP-sized bucket", () => {
      expect(budget.options[0]).toMatchObject({
        keyPrefix: "rl:auth-verify-email-transport",
        points: 5,
        durationSeconds: 600,
        failClosed: true,
      });
    });

    it("charges the budget keyed on the resolved client IP", async () => {
      verifyTransportMock.mockResolvedValue(true);
      const client = createRouterClient(authRouter, {
        context: buildContext(null, "203.0.113.7"),
      });

      await client.verifyEmailTransport();

      expect(budget.keys).toEqual(["ip:203.0.113.7"]);
    });

    it("shares one fallback bucket when the client IP cannot be resolved", async () => {
      verifyTransportMock.mockResolvedValue(true);
      const unknown = createRouterClient(authRouter, { context: buildContext(null, "unknown") });
      const absent = createRouterClient(authRouter, { context: buildContext(null) });

      await unknown.verifyEmailTransport();
      await absent.verifyEmailTransport();

      expect(budget.keys).toEqual(["ip:unknown", "ip:unknown"]);
    });
  });

  describe("verifyEmailTransportBudgetKey", () => {
    it('treats the literal "unknown" and an absent IP alike', () => {
      expect(verifyEmailTransportBudgetKey("198.51.100.1")).toBe("ip:198.51.100.1");
      expect(verifyEmailTransportBudgetKey("unknown")).toBe("ip:unknown");
      expect(verifyEmailTransportBudgetKey(undefined)).toBe("ip:unknown");
      expect(verifyEmailTransportBudgetKey("")).toBe("ip:unknown");
    });
  });
});
