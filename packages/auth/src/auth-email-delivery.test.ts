import { describe, expect, it, vi } from "vitest";
import { classifyAuthEmailError, createAuthEmailDispatcher } from "./auth-email-delivery";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createAuthEmailDispatcher", () => {
  it.each(["verification", "reset-password"] as const)(
    "defers %s delivery and fast-failure logging past the response microtask turn",
    async (kind) => {
      const gate = deferred();
      const events: string[] = [];
      const deliver = vi.fn(async () => {
        events.push("deliver-start");
        await gate.promise;
        events.push("deliver-end");
      });
      const dispatcher = createAuthEmailDispatcher(deliver);

      const payload =
        kind === "reset-password"
          ? {
              kind: "reset-password" as const,
              userId: "u1",
              email: "ada@example.test",
              url: "https://app.example.test/api/auth/reset-password/secret-tok",
              token: "secret-tok",
            }
          : {
              kind: "verification" as const,
              userId: "u1",
              email: "ada@example.test",
              url: "https://app.example.test/api/auth/verify-email?token=secret-jwt",
            };

      const accepted = dispatcher.schedule(payload);
      events.push("after-schedule");

      expect(accepted).toBe(true);
      expect(dispatcher.inFlightCount()).toBe(1);
      expect(events).toEqual(["after-schedule"]);

      // Even after microtasks flush (HTTP handler continuation settling),
      // background delivery has not yet started.
      await Promise.resolve();
      await Promise.resolve();
      expect(events).toEqual(["after-schedule"]);

      await vi.waitFor(() => expect(events).toEqual(["after-schedule", "deliver-start"]));

      gate.resolve();
      await expect(dispatcher.drain(1_000)).resolves.toBe(true);
      expect(events).toEqual(["after-schedule", "deliver-start", "deliver-end"]);
      expect(dispatcher.inFlightCount()).toBe(0);
    },
  );

  it("catches sync throws and async rejections with allowlisted categories only (no email, URL, token, or arbitrary name)", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const secretEmail = "ada-secret@example.test";
      const secretToken = "eyJ-secret-token";
      const customName = `Leaked_${secretEmail}`;
      const dispatcher = createAuthEmailDispatcher((payload) => {
        if (payload.userId === "sync") {
          throw new TypeError(`failed for ${secretEmail} ${secretToken}`);
        }
        if (payload.userId === "poisoned") {
          const err = new Error(`smtp refused ${secretEmail}`);
          err.name = customName;
          return Promise.reject(err);
        }
        if (payload.userId === "throwing-name") {
          const err = new Error("opaque");
          Object.defineProperty(err, "name", {
            get() {
              throw new Error("getter exploded");
            },
          });
          return Promise.reject(err);
        }
        return Promise.reject(new RangeError(`smtp refused ${secretEmail} ${secretToken}`));
      });

      expect(
        dispatcher.schedule({
          kind: "verification",
          userId: "sync",
          email: secretEmail,
          url: `https://app.example.test/verify?token=${secretToken}`,
        }),
      ).toBe(true);
      expect(
        dispatcher.schedule({
          kind: "reset-password",
          userId: "async",
          email: secretEmail,
          url: `https://app.example.test/reset/${secretToken}`,
          token: secretToken,
        }),
      ).toBe(true);
      expect(
        dispatcher.schedule({
          kind: "verification",
          userId: "poisoned",
          email: secretEmail,
          url: `https://app.example.test/verify?token=${secretToken}`,
        }),
      ).toBe(true);
      expect(
        dispatcher.schedule({
          kind: "reset-password",
          userId: "throwing-name",
          email: secretEmail,
          url: `https://app.example.test/reset/${secretToken}`,
          token: secretToken,
        }),
      ).toBe(true);

      // Fast sync-throw logging must not run before microtasks settle.
      await Promise.resolve();
      await Promise.resolve();
      expect(errorLog).not.toHaveBeenCalled();

      await expect(dispatcher.drain(1_000)).resolves.toBe(true);
      expect(dispatcher.inFlightCount()).toBe(0);
      expect(errorLog).toHaveBeenCalledTimes(4);
      const logged = errorLog.mock.calls.flat().join(" ");
      expect(logged).toContain("verification email delivery failed (TypeError)");
      expect(logged).toContain("password reset email delivery failed (RangeError)");
      expect(logged).toContain("verification email delivery failed (Error)");
      expect(logged).toContain("password reset email delivery failed (UnknownError)");
      expect(logged).not.toContain(secretEmail);
      expect(logged).not.toContain(secretToken);
      expect(logged).not.toContain(customName);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("contains synchronous throws and rejected promises from onError and onDrop reporters", async () => {
    const gate = deferred();
    const payload = {
      kind: "verification" as const,
      userId: "u1",
      email: "a@example.test",
      url: "https://app.example.test/v",
    };

    const syncThrowDispatcher = createAuthEmailDispatcher(
      async (p) => {
        if (p.userId === "hold") await gate.promise;
        throw new Error("deliver failed");
      },
      {
        maxInFlight: 1,
        onError: () => {
          throw new Error("sync onError boom");
        },
        onDrop: () => {
          throw new Error("sync onDrop boom");
        },
      },
    );
    expect(syncThrowDispatcher.schedule({ ...payload, userId: "hold" })).toBe(true);
    expect(syncThrowDispatcher.schedule({ ...payload, userId: "dropped" })).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    gate.resolve();
    await expect(syncThrowDispatcher.drain(1_000)).resolves.toBe(true);
    expect(syncThrowDispatcher.inFlightCount()).toBe(0);

    const gate2 = deferred();
    const asyncRejectDispatcher = createAuthEmailDispatcher(
      async (p) => {
        if (p.userId === "hold") await gate2.promise;
        throw new Error("deliver failed");
      },
      {
        maxInFlight: 1,
        onError: () => Promise.reject(new Error("async onError boom")),
        onDrop: () => Promise.reject(new Error("async onDrop boom")),
      },
    );
    expect(asyncRejectDispatcher.schedule({ ...payload, userId: "hold" })).toBe(true);
    expect(asyncRejectDispatcher.schedule({ ...payload, userId: "dropped" })).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    gate2.resolve();
    await expect(asyncRejectDispatcher.drain(1_000)).resolves.toBe(true);
    expect(asyncRejectDispatcher.inFlightCount()).toBe(0);
  });

  it("caps in-flight deliveries and accepts new work once slots free", async () => {
    const first = deferred();
    const second = deferred();
    const onDrop = vi.fn();
    const deliver = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
      .mockResolvedValue(undefined);
    const dispatcher = createAuthEmailDispatcher(deliver, { maxInFlight: 2, onDrop });

    const payload = {
      kind: "verification" as const,
      userId: "u1",
      email: "a@example.test",
      url: "https://app.example.test/v",
    };
    expect(dispatcher.schedule(payload)).toBe(true);
    expect(dispatcher.schedule(payload)).toBe(true);
    expect(dispatcher.schedule(payload)).toBe(false);
    expect(dispatcher.schedule(payload)).toBe(false);
    // Saturation warning must not run synchronously or in the response microtask turn.
    expect(onDrop).not.toHaveBeenCalled();
    await Promise.resolve();
    await Promise.resolve();
    expect(onDrop).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onDrop).toHaveBeenCalledExactlyOnceWith(2));
    expect(dispatcher.inFlightCount()).toBe(2);

    first.resolve();
    await vi.waitFor(() => expect(dispatcher.inFlightCount()).toBe(1));
    expect(dispatcher.schedule(payload)).toBe(true);

    second.resolve();
    await expect(dispatcher.drain(1_000)).resolves.toBe(true);
    expect(dispatcher.inFlightCount()).toBe(0);
  });

  it("returns false from drain when the timeout elapses before a stalled send settles", async () => {
    const stalled = deferred();
    const dispatcher = createAuthEmailDispatcher(() => stalled.promise);
    dispatcher.schedule({
      kind: "reset-password",
      userId: "u1",
      email: "a@example.test",
      url: "https://app.example.test/r",
      token: "tok",
    });

    await expect(dispatcher.drain(25)).resolves.toBe(false);
    expect(dispatcher.inFlightCount()).toBe(1);

    stalled.resolve();
    await expect(dispatcher.drain(1_000)).resolves.toBe(true);
    expect(dispatcher.inFlightCount()).toBe(0);
  });

  it("classifies non-Error values as UnknownError and allowlisted names verbatim", () => {
    expect(classifyAuthEmailError("boom")).toBe("UnknownError");
    const timeout = new Error("locale timed out");
    timeout.name = "LocaleLookupTimeoutError";
    expect(classifyAuthEmailError(timeout)).toBe("LocaleLookupTimeoutError");
  });
});
