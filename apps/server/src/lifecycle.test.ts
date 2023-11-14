import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  postgres: vi.fn(),
  heartbeat: vi.fn(),
  markReady: vi.fn(),
  stopHeartbeat: vi.fn(),
  disconnectDb: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  health: vi.fn(),
  events: [] as string[],
}));
vi.mock("@cockpit-context/db", () => ({
  default: { $queryRaw: state.postgres, $disconnect: state.disconnectDb },
}));
vi.mock("@cockpit-context/db/instance-heartbeat", () => ({
  startInstanceHeartbeat: state.heartbeat,
}));
vi.mock("./jobs/index.js", () => ({
  startBackgroundJobs: state.start,
}));
const listeners = new Map<string, (...args: unknown[]) => void>();
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
  });
  vi.resetModules();
  vi.resetAllMocks();
  listeners.clear();
  state.events.length = 0;
  vi.spyOn(process, "on").mockImplementation((event, listener) => {
    listeners.set(String(event), listener);
    return process;
  });
  vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  state.postgres.mockResolvedValue(1);
  state.heartbeat.mockImplementation(() => {
    state.events.push("heartbeat-started");
    return { markReady: state.markReady, stop: state.stopHeartbeat };
  });
  state.stopHeartbeat.mockImplementation(async () => {
    state.events.push("heartbeat-stopped");
  });
  state.health.mockReturnValue("running");
  state.stop.mockImplementation(async () => {
    state.events.push("jobs-drained");
    return true;
  });
  state.disconnectDb.mockImplementation(async () => {
    state.events.push("db-disconnect");
  });
  state.start.mockImplementation(async () => {
    expect(listeners.has("SIGTERM")).toBe(true);
    expect(listeners.has("SIGINT")).toBe(true);
    expect(listeners.has("unhandledRejection")).toBe(true);
    state.events.push("jobs-started");
    return { health: state.health, stop: state.stop };
  });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("createServerLifecycle", () => {
  it("registers after DB admission and marks ready only when the listener calls back", async () => {
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    let ready: (() => void) | undefined;
    await lifecycle.start((onReady) => {
      ready = onReady;
      return { close: vi.fn((done: () => void) => done()) };
    });
    expect(state.postgres.mock.invocationCallOrder[0]).toBeLessThan(
      state.heartbeat.mock.invocationCallOrder[0]!,
    );
    expect(state.heartbeat).toHaveBeenCalledWith({ role: "server" });
    expect(state.markReady).not.toHaveBeenCalled();
    ready?.();
    expect(state.markReady).toHaveBeenCalledOnce();
    listeners.get("SIGTERM")?.();
    ready?.();
    expect(state.markReady).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5000);
  });

  it("awaits in-flight heartbeat writes before disconnecting Prisma", async () => {
    let finish: (() => void) | undefined;
    state.stopHeartbeat.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { createServerLifecycle } = await import("./lifecycle");
    await createServerLifecycle().start(() => ({ close: vi.fn((done: () => void) => done()) }));
    listeners.get("SIGTERM")?.();
    await vi.advanceTimersByTimeAsync(5000);
    expect(state.stopHeartbeat).toHaveBeenCalledOnce();
    expect(state.disconnectDb).not.toHaveBeenCalled();
    finish?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.disconnectDb).toHaveBeenCalledOnce();
  });

  it("startup failure also awaits heartbeat writes before disconnecting", async () => {
    let finish: (() => void) | undefined;
    state.stopHeartbeat.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    state.start.mockRejectedValue(new Error("recovery failed"));
    const { createServerLifecycle } = await import("./lifecycle");
    const starting = createServerLifecycle().start(vi.fn());
    await vi.waitFor(() => expect(state.stopHeartbeat).toHaveBeenCalledOnce());
    expect(state.disconnectDb).not.toHaveBeenCalled();
    finish?.();
    await starting;
    expect(state.disconnectDb).toHaveBeenCalledOnce();
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it("does not register a heartbeat when DB admission fails", async () => {
    state.postgres.mockRejectedValue(new Error("offline"));
    const { createServerLifecycle } = await import("./lifecycle");
    const starting = createServerLifecycle().start(vi.fn());
    await vi.advanceTimersByTimeAsync(8000);
    await starting;
    expect(state.heartbeat).not.toHaveBeenCalled();
    expect(state.start).not.toHaveBeenCalled();
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it("runs before-listen hooks after Postgres and before heartbeat, jobs, and listening", async () => {
    state.postgres.mockImplementation(async () => {
      state.events.push("postgres-ping");
      return 1;
    });
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    lifecycle.beforeListen(() => {
      state.events.push("before-listen");
    });
    const listen = vi.fn(() => {
      state.events.push("listening");
      return { close: vi.fn(), closeIdleConnections: vi.fn() };
    });
    expect(lifecycle.jobsHealth()).toBe("stopped");
    await lifecycle.start(listen);
    expect(state.events).toEqual([
      "postgres-ping",
      "before-listen",
      "heartbeat-started",
      "jobs-started",
      "listening",
    ]);
    expect(lifecycle.jobsHealth()).toBe("running");
    await expect(lifecycle.start(listen)).rejects.toThrow("already started");
  });

  it("fails startup without listening when a before-listen hook rejects", async () => {
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    lifecycle.beforeListen(async () => {
      throw new Error("bootstrap failed");
    });
    const listen = vi.fn(() => ({ close: vi.fn(), closeIdleConnections: vi.fn() }));

    await lifecycle.start(listen);

    expect(listen).not.toHaveBeenCalled();
    expect(state.heartbeat).not.toHaveBeenCalled();
    expect(state.start).not.toHaveBeenCalled();
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it("rejects before-listen hook registration after startup is claimed", async () => {
    let finish: (() => void) | undefined;
    state.postgres.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    const starting = lifecycle.start(vi.fn());
    await vi.waitFor(() => expect(state.postgres).toHaveBeenCalledOnce());

    expect(() => lifecycle.beforeListen(() => {})).toThrow(/startup has begun/);
    finish?.();
    await starting;
  });

  it("rejects before-listen hook registration after startup is aborted", async () => {
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    listeners.get("SIGTERM")?.();
    expect(() => lifecycle.beforeListen(() => {})).toThrow(/startup has begun or been cancelled/);
  });

  it.each(["SIGTERM", "SIGINT", "unhandledRejection"])(
    "%s during job startup waits for the runner before shared teardown",
    async (event) => {
      let finish: (() => void) | undefined;
      state.start.mockImplementation(
        () =>
          new Promise((resolve) => {
            state.events.push("jobs-starting");
            finish = () => resolve({ health: state.health, stop: state.stop });
          }),
      );
      const { createServerLifecycle } = await import("./lifecycle");
      const lifecycle = createServerLifecycle();
      const listen = vi.fn(() => ({ close: vi.fn(), closeIdleConnections: vi.fn() }));
      const starting = lifecycle.start(listen);
      await vi.waitFor(() => expect(state.events).toContain("jobs-starting"));
      listeners.get(event)?.(new Error("fatal"));
      expect(lifecycle.isShuttingDown()).toBe(true);
      expect(lifecycle.jobsHealth()).toBe("stopped");
      expect(state.disconnectDb).not.toHaveBeenCalled();
      finish?.();
      await starting;
      await vi.waitFor(() => expect(state.disconnectDb).toHaveBeenCalled());
      expect(listen).not.toHaveBeenCalled();
      expect(state.events.indexOf("jobs-drained")).toBeLessThan(
        state.events.indexOf("db-disconnect"),
      );
      expect(process.exit).toHaveBeenCalledWith(event.startsWith("SIG") ? 0 : 1);
      await expect(lifecycle.start(listen)).rejects.toThrow("already started");
    },
  );

  it("a failed job startup exits non-zero without listening", async () => {
    state.start.mockRejectedValue(new Error("recovery query failed"));
    const { createServerLifecycle } = await import("./lifecycle");
    const listen = vi.fn(() => ({ close: vi.fn(), closeIdleConnections: vi.fn() }));
    await createServerLifecycle().start(listen);
    expect(listen).not.toHaveBeenCalled();
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(state.stopHeartbeat).toHaveBeenCalledOnce();
    expect(state.events.indexOf("heartbeat-stopped")).toBeLessThan(
      state.events.indexOf("db-disconnect"),
    );
  });

  it("exits on an unclean job drain without closing the shared client", async () => {
    state.stop.mockResolvedValue(false);
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    await lifecycle.start(() => ({
      close: vi.fn((done: () => void) => done()),
      closeIdleConnections: vi.fn(),
    }));
    listeners.get("SIGTERM")?.();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.disconnectDb).not.toHaveBeenCalled();
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it("bounds hung startup cancellation and refuses later listener admission", async () => {
    state.start.mockImplementation(() => new Promise(() => {}));
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    const listen = vi.fn(() => ({ close: vi.fn(), closeIdleConnections: vi.fn() }));
    void lifecycle.start(listen);
    await vi.waitFor(() => expect(state.start).toHaveBeenCalled());
    listeners.get("SIGTERM")?.();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(state.disconnectDb).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
  });

  it("drains HTTP and jobs, preserves a fatal exit arriving during a signal drain", async () => {
    let finish: (() => void) | undefined;
    state.stop.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finish = () => resolve(true);
        }),
    );
    const close = vi.fn((done: () => void) => {
      state.events.push("http-drained");
      done();
    });
    const closeIdleConnections = vi.fn(() => {
      state.events.push("idle-connections-closed");
    });
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    await lifecycle.start(() => ({ close, closeIdleConnections }));
    listeners.get("SIGTERM")?.();
    listeners.get("unhandledRejection")?.(new Error("fatal while draining"));
    expect(lifecycle.jobsHealth()).toBe("stopped");
    await vi.advanceTimersByTimeAsync(5000);
    expect(closeIdleConnections).toHaveBeenCalledOnce();
    expect(state.events.indexOf("idle-connections-closed")).toBeLessThan(
      state.events.indexOf("http-drained"),
    );
    expect(close).toHaveBeenCalledOnce();
    expect(state.disconnectDb).not.toHaveBeenCalled();
    finish?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.stop).toHaveBeenCalledOnce();
    expect(state.disconnectDb).toHaveBeenCalledOnce();
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it("cancels pending dependency startup without starting jobs or listener", async () => {
    let finish: (() => void) | undefined;
    state.postgres.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    const listen = vi.fn(() => ({ close: vi.fn(), closeIdleConnections: vi.fn() }));
    const starting = lifecycle.start(listen);
    listeners.get("SIGINT")?.();
    finish?.();
    await starting;
    expect(state.start).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
  });

  it("runs post-HTTP drains after a delayed HTTP request finishes scheduling work and before disconnecting Postgres", async () => {
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    let finishHttpClose: (() => void) | undefined;
    let scheduledDuringHttp = false;
    let receivedBudget: number | undefined;
    lifecycle.addPostHttpDrain(async (budgetMs) => {
      receivedBudget = budgetMs;
      expect(scheduledDuringHttp).toBe(true);
      state.events.push("post-http-drain");
    });
    const close = vi.fn((cb: () => void) => {
      finishHttpClose = () => {
        scheduledDuringHttp = true;
        state.events.push("late-request-scheduled");
        state.events.push("http-closed");
        cb();
      };
    });
    await lifecycle.start(() => ({ close, closeIdleConnections: vi.fn() }));
    listeners.get("SIGTERM")?.();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(close).toHaveBeenCalledOnce();
    expect(state.events).not.toContain("post-http-drain");
    expect(state.disconnectDb).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    finishHttpClose?.();
    await vi.waitFor(() => expect(state.disconnectDb).toHaveBeenCalledOnce());
    expect(receivedBudget).toBe(5_000);
    const lateIdx = state.events.indexOf("late-request-scheduled");
    const httpIdx = state.events.indexOf("http-closed");
    const drainIdx = state.events.indexOf("post-http-drain");
    const dbIdx = state.events.indexOf("db-disconnect");
    expect(lateIdx).toBeGreaterThan(-1);
    expect(httpIdx).toBeGreaterThan(lateIdx);
    expect(drainIdx).toBeGreaterThan(httpIdx);
    expect(dbIdx).toBeGreaterThan(drainIdx);
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  it("skips post-HTTP drains when HTTP drain times out with active requests", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { createServerLifecycle } = await import("./lifecycle");
      const lifecycle = createServerLifecycle();
      lifecycle.addPostHttpDrain(async () => {
        state.events.push("post-http-drain");
      });
      const close = vi.fn();
      await lifecycle.start(() => ({ close, closeIdleConnections: vi.fn() }));
      listeners.get("SIGTERM")?.();
      await vi.advanceTimersByTimeAsync(5_000 + 10_000);
      await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(1));
      expect(state.events).not.toContain("post-http-drain");
      expect(state.disconnectDb).not.toHaveBeenCalled();
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining("HTTP drain timed-out"));
    } finally {
      errorLog.mockRestore();
    }
  });

  it("waits for tracked async handlers after client disconnect closes sockets before running post-HTTP drains", async () => {
    const { createServerLifecycle } = await import("./lifecycle");
    const lifecycle = createServerLifecycle();
    let finishHandler!: () => void;
    let scheduledByHandler = false;
    lifecycle.addPostHttpDrain(async () => {
      expect(scheduledByHandler).toBe(true);
      state.events.push("post-http-drain");
    });
    const close = vi.fn((cb: () => void) => {
      state.events.push("sockets-closed");
      cb();
    });
    await lifecycle.start(() => ({ close, closeIdleConnections: vi.fn() }));
    const inFlight = lifecycle.trackRequest(
      () =>
        new Promise<void>((resolve) => {
          finishHandler = () => {
            scheduledByHandler = true;
            state.events.push("handler-scheduled");
            resolve();
          };
        }),
    );
    listeners.get("SIGTERM")?.();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.events).toContain("sockets-closed");
    expect(state.events).not.toContain("post-http-drain");
    expect(state.disconnectDb).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    finishHandler();
    await inFlight;
    await vi.waitFor(() => expect(state.disconnectDb).toHaveBeenCalledOnce());
    const closedIdx = state.events.indexOf("sockets-closed");
    const handlerIdx = state.events.indexOf("handler-scheduled");
    const drainIdx = state.events.indexOf("post-http-drain");
    const dbIdx = state.events.indexOf("db-disconnect");
    expect(handlerIdx).toBeGreaterThan(closedIdx);
    expect(drainIdx).toBeGreaterThan(handlerIdx);
    expect(dbIdx).toBeGreaterThan(drainIdx);
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  it("exits 1 without disconnecting Postgres if a tracked handler outlives the HTTP drain budget", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { createServerLifecycle } = await import("./lifecycle");
      const lifecycle = createServerLifecycle();
      lifecycle.addPostHttpDrain(async () => {
        state.events.push("post-http-drain");
      });
      const close = vi.fn((cb: () => void) => cb());
      await lifecycle.start(() => ({ close, closeIdleConnections: vi.fn() }));
      void lifecycle.trackRequest(() => new Promise<void>(() => {}));
      listeners.get("SIGTERM")?.();
      await vi.advanceTimersByTimeAsync(5_000 + 10_000);
      await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(1));
      expect(state.events).not.toContain("post-http-drain");
      expect(state.disconnectDb).not.toHaveBeenCalled();
      expect(errorLog).toHaveBeenCalledWith(
        expect.stringContaining("Active HTTP handlers did not settle"),
      );
    } finally {
      errorLog.mockRestore();
    }
  });

  it("the real entrypoint wires lifecycle readiness, request tracking, and post-HTTP drain into a Postgres-only /ready", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(source).toContain("const lifecycle = createServerLifecycle()");
    expect(source).toContain("lifecycle.addPostHttpDrain(");
    expect(source).toContain("drainAuthEmailDeliveries(budgetMs)");
    expect(source).toContain("lifecycle.trackRequest(() => app.fetch(request, envInfo))");
    expect(source).toContain("await lifecycle.start((onReady) =>");
    expect(source).toContain("onReady();");
    expect(source.match(/readBuildCommit\(\)/g)).toHaveLength(1);
    expect(source).toContain("shutdownReadinessResponse(buildCommit)");
    expect(source).toContain("lifecycle.isShuttingDown()");
    expect(source).toMatch(
      /readinessResponse\(\{\s*postgres,\s*jobs: lifecycle\.jobsHealth\(\),\s*commit: buildCommit,?\s*\}\)/,
    );
    // DB-touching startup work must live inside beforeListen so it runs after
    // the Postgres ping, not at module top level while Postgres may still be
    // waking up.
    expect(source).toContain("lifecycle.beforeListen(");
    expect(source).toContain("await syncPasswordPepper(prisma, passwordPepper);");
    expect(source.indexOf("lifecycle.beforeListen(")).toBeLessThan(
      source.indexOf("await lifecycle.start((onReady) =>"),
    );
    expect(source).not.toMatch(/redis/i);
  });
});
