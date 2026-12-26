import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  verification: { findFirst: vi.fn() },
  session: { findFirst: vi.fn() },
  $transaction: vi.fn(),
}));

vi.mock("@cockpit-context/db", () => ({ default: db }));

const {
  passwordWriteLockHeld,
  passwordWriteLockAcquiredAt,
  isResetPasswordWrite,
  serializePasswordWrite,
  withPasswordWriteLock,
} = await import("./password-write-lock");

const post = (path: string, body: unknown, query = "") =>
  new Request(`https://app.example.test/api/auth${path}${query}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => vi.resetAllMocks());

describe("guardPasswordAccountCreate", () => {
  it.each([
    undefined,
    null,
    {},
    { path: "/set-password" },
    { path: "/anything" },
    { path: "/admin/create-user" },
  ])("refuses an unlocked password-bearing create with context %j", async (context) => {
    const { guardPasswordAccountCreate } = await import("./password-write-lock");
    expect(() => guardPasswordAccountCreate({ password: "hash" }, context)).toThrow(
      /password-write lock/,
    );
  });

  it("allows only sign-up and the server-granted admin invite to create first credentials unlocked", async () => {
    const { guardPasswordAccountCreate } = await import("./password-write-lock");
    const { runWithAllowedUserCreation } = await import("./user-creation-policy");
    expect(() =>
      guardPasswordAccountCreate({ password: "hash" }, { path: "/sign-up/email" }),
    ).not.toThrow();
    await runWithAllowedUserCreation("admin-invite", async () => {
      expect(() =>
        guardPasswordAccountCreate({ password: "hash" }, { path: "/admin/create-user" }),
      ).not.toThrow();
      // The invite grant alone cannot exempt a server-only password write.
      expect(() => guardPasswordAccountCreate({ password: "hash" }, undefined)).toThrow(
        /password-write lock/,
      );
    });
    await runWithAllowedUserCreation("admin-bootstrap", async () => {
      expect(() =>
        guardPasswordAccountCreate({ password: "hash" }, { path: "/admin/create-user" }),
      ).toThrow(/password-write lock/);
    });
  });

  it.each([undefined, null, {}, { path: "/callback/sso" }, { path: "/sign-in/social" }])(
    "allows a passwordless IdP account with context %j",
    async (context) => {
      const { guardPasswordAccountCreate } = await import("./password-write-lock");
      for (const account of [{}, { password: null }, { password: undefined }]) {
        expect(() => guardPasswordAccountCreate(account, context)).not.toThrow();
      }
    },
  );
});

describe("password writes", () => {
  it.each(["body", "query"])("gets the reset target from the %s token", async (location) => {
    db.verification.findFirst.mockResolvedValue({ value: "u" });
    const request =
      location === "body"
        ? post("/reset-password", { token: "t" })
        : post("/reset-password", {}, "?token=t");
    await withPasswordWriteLock(
      "/reset-password",
      request,
      async () => {
        expect(passwordWriteLockHeld()).toBe(true);
        expect(isResetPasswordWrite()).toBe(true);
        return new Response();
      },
      { getSession: async () => null },
    );
    expect(db.verification.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { identifier: "reset-password:t" },
      select: { value: true },
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("rechecks a queued change's session before writing", async () => {
    const release = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    const reset = serializePasswordWrite("u", () => release.promise);
    const run = vi.fn(async () => new Response());
    const change = withPasswordWriteLock("/change-password", post("/change-password", {}), run, {
      getSession: async () => {
        waiting.resolve();
        return { user: { id: "u" }, session: { id: "s" } };
      },
    });
    await waiting.promise;
    expect(db.session.findFirst).not.toHaveBeenCalled();
    db.session.findFirst.mockResolvedValue(null);
    release.resolve();
    await reset;
    expect((await change).status).toBe(401);
    expect(run).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("serializes the same user through failure and lets another user proceed", async () => {
    const release = Promise.withResolvers<void>();
    const second = vi.fn(async () => "second");
    const first = serializePasswordWrite("u", async () => {
      await release.promise;
      throw new Error("first failed");
    });
    const failed = expect(first).rejects.toThrow("first failed");
    const queued = serializePasswordWrite("u", second);
    await expect(serializePasswordWrite("other", async () => "other")).resolves.toBe("other");
    expect(second).not.toHaveBeenCalled();
    release.resolve();
    await failed;
    await expect(queued).resolves.toBe("second");
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("stamps acquiredAt when the lock is granted, not while queued", async () => {
    vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00.000Z"), toFake: ["Date"] });
    try {
      const firstEntered = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      const secondQueued = Promise.withResolvers<void>();
      let firstAcquired: Date | undefined;
      let secondAcquired: Date | undefined;
      const enqueuedAt = new Date("2026-01-01T00:00:05.000Z");
      const releasedAt = new Date("2026-01-01T00:00:10.000Z");
      const grantedAt = new Date("2026-01-01T00:00:12.000Z");
      db.session.findFirst.mockResolvedValueOnce({ id: "s" }).mockImplementationOnce(async () => {
        vi.setSystemTime(grantedAt);
        return { id: "s" };
      });

      // Occupy the write lock, then queue a change behind it.
      const first = withPasswordWriteLock(
        "/change-password",
        post("/change-password", {}),
        async () => {
          firstAcquired = passwordWriteLockAcquiredAt();
          firstEntered.resolve();
          await releaseFirst.promise;
          return new Response();
        },
        { getSession: async () => ({ user: { id: "u" }, session: { id: "s" } }) },
      );
      await firstEntered.promise;
      expect(firstAcquired?.toISOString()).toBe("2026-01-01T00:00:00.000Z");

      vi.setSystemTime(enqueuedAt);
      const queued = withPasswordWriteLock(
        "/change-password",
        post("/change-password", {}),
        async () => {
          secondAcquired = passwordWriteLockAcquiredAt();
          expect(passwordWriteLockHeld()).toBe(true);
          return new Response();
        },
        {
          getSession: async () => {
            secondQueued.resolve();
            return { user: { id: "u" }, session: { id: "s" } };
          },
        },
      );
      await secondQueued.promise;
      await Promise.resolve();
      expect(secondAcquired).toBeUndefined();
      expect(passwordWriteLockAcquiredAt()).toBeUndefined();

      vi.setSystemTime(releasedAt);
      releaseFirst.resolve();
      await first;
      await queued;
      expect(secondAcquired).toEqual(grantedAt);
      expect(secondAcquired!.getTime()).toBeGreaterThan(enqueuedAt.getTime());
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps acquiredAt readable after the write settled and released, even when run failed", async () => {
    vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00.000Z"), toFake: ["Date"] });
    try {
      db.session.findFirst.mockResolvedValue({ id: "s" });
      // A continuation created inside the lock, gated on a barrier resolved only
      // AFTER withPasswordWriteLock settles and releases the lock: it must still
      // read the captured grant time while observing the lock as released.
      const afterSettled = Promise.withResolvers<void>();
      let late: Promise<{ held: boolean; acquiredAt: Date | undefined }> = Promise.resolve({
        held: false,
        acquiredAt: undefined,
      });
      let heldAtGrant: Date | undefined;
      const failing = withPasswordWriteLock(
        "/change-password",
        post("/change-password", {}),
        async () => {
          heldAtGrant = passwordWriteLockAcquiredAt();
          late = afterSettled.promise.then(() => ({
            held: passwordWriteLockHeld(),
            acquiredAt: passwordWriteLockAcquiredAt(),
          }));
          throw new Error("change failed");
        },
        { getSession: async () => ({ user: { id: "u" }, session: { id: "s" } }) },
      );
      await expect(failing).rejects.toThrow("change failed");
      expect(heldAtGrant?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
      expect(passwordWriteLockHeld()).toBe(false);
      expect(passwordWriteLockAcquiredAt()).toBeUndefined();

      const laterTime = new Date("2026-01-01T00:01:00.000Z");
      vi.setSystemTime(laterTime);
      afterSettled.resolve();
      await expect(late).resolves.toEqual({ held: false, acquiredAt: heldAtGrant });

      // Unrelated work does not inherit the earlier grant time.
      let unrelatedAcquired: Date | undefined;
      await withPasswordWriteLock(
        "/change-password",
        post("/change-password", {}),
        async () => {
          unrelatedAcquired = passwordWriteLockAcquiredAt();
          return new Response();
        },
        { getSession: async () => ({ user: { id: "u" }, session: { id: "s" } }) },
      );
      expect(unrelatedAcquired).toEqual(laterTime);
      expect(passwordWriteLockAcquiredAt()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stamps acquiredAt inside the ALS store only (nothing leaks between requests)", async () => {
    db.session.findFirst.mockResolvedValue({ id: "s" });
    const seen: (Date | undefined)[] = [];
    await withPasswordWriteLock(
      "/change-password",
      post("/change-password", {}),
      async () => {
        seen.push(passwordWriteLockAcquiredAt());
        expect(passwordWriteLockHeld()).toBe(true);
        return new Response();
      },
      { getSession: async () => ({ user: { id: "u" }, session: { id: "s" } }) },
    );
    seen.push(passwordWriteLockAcquiredAt());
    expect(seen[0]).toBeInstanceOf(Date);
    expect(seen[1]).toBeUndefined();
    expect(passwordWriteLockHeld()).toBe(false);
  });
});
