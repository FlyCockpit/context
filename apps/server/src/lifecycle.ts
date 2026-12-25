import prisma from "@cockpit-context/db";
import {
  type InstanceHeartbeat,
  startInstanceHeartbeat,
} from "@cockpit-context/db/instance-heartbeat";
import type { JobRunnerHealth } from "@cockpit-context/jobs";
import { type BackgroundJobs, startBackgroundJobs } from "./jobs/index.js";

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

type DrainableServer = {
  close(callback: (error?: Error) => void): unknown;
  closeIdleConnections?(): void;
};

type HttpDrainOutcome = "closed" | "timed-out" | "failed";

const SHUTDOWN_WATCHDOG_MS = 25_000;
const SHUTDOWN_TEARDOWN_RESERVE_MS = 2_000;
const SHUTDOWN_DRAIN_BUDGET_MS = SHUTDOWN_WATCHDOG_MS - SHUTDOWN_TEARDOWN_RESERVE_MS;
const PROXY_DRAIN_DELAY_MS = 5_000;
const HTTP_DRAIN_TIMEOUT_MS = 10_000;
const POST_HTTP_DRAIN_MAX_MS = 5_000;

function drainHttpServer(server: DrainableServer): Promise<HttpDrainOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: HttpDrainOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(outcome);
    };
    const timeout = setTimeout(() => {
      console.error(`[server] HTTP drain timed-out after ${HTTP_DRAIN_TIMEOUT_MS}ms`);
      finish("timed-out");
    }, HTTP_DRAIN_TIMEOUT_MS);
    // close() also waits on idle keep-alive sockets; release them now so only
    // in-flight requests hold the drain.
    server.closeIdleConnections?.();
    server.close((error) => {
      if (error) {
        console.error("[server] Error closing HTTP server:", error.message);
        finish("failed");
        return;
      }
      finish("closed");
    });
  });
}

/**
 * The HTTP host owns signals before dependency startup or the first job.
 *
 * Startup: Postgres answers → pre-listen hooks (DB reads/writes that must wait
 * for the dependency) → the instance heartbeat starts → the in-process
 * job runner starts (it recovers orphaned `running` rows first) → the HTTP
 * listener opens and marks the instance ready. Shutdown: /ready
 * flips to 503 at once, the runner stops claiming and drains while HTTP drains,
 * post-HTTP tasks (such as off-path auth emails) drain after active HTTP
 * handlers settle, and only then is the heartbeat stopped and the shared Prisma
 * client disconnected.
 */
export function createServerLifecycle() {
  const startup = new AbortController();
  let jobs: BackgroundJobs | undefined;
  let heartbeat: InstanceHeartbeat | undefined;
  let starting: Promise<BackgroundJobs> | undefined;
  // closeIdleConnections exists on plain HTTP servers (Node >= 18.2); hono's
  // serve() return union also admits Http2 servers, which lack it — hence optional.
  let server: DrainableServer | undefined;
  let closing: Promise<void> | undefined;
  let claimed = false;
  let exitCode = 0;
  const beforeListenHooks: Array<() => Promise<void> | void> = [];
  const shutdownHooks: Array<() => Promise<void> | void> = [];
  const postHttpDrains: Array<(budgetMs: number) => Promise<void>> = [];
  const activeRequests = new Set<Promise<void>>();

  function requireRunning() {
    if (startup.signal.aborted) throw new Error("Server startup cancelled.");
  }
  async function waitForDependency(name: string, ping: () => Promise<unknown>) {
    for (let attempt = 1; attempt <= 5; attempt++) {
      requireRunning();
      try {
        await withTimeout(ping(), 5000, `${name} startup ping`);
        requireRunning();
        console.log(`[server] ${name} is reachable.`);
        return;
      } catch (error) {
        requireRunning();
        if (attempt === 5) throw error;
        const delay = 500 * 2 ** (attempt - 1);
        console.warn(`[server] ${name} not ready (attempt ${attempt}/5), retrying in ${delay}ms.`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
  function shutdown(reason: string, code = 0): Promise<void> {
    if (code) exitCode = code;
    if (closing) return closing;
    // Set the process watchdog before cancellation invokes any callbacks.
    const watchdog = setTimeout(() => process.exit(exitCode || 1), SHUTDOWN_WATCHDOG_MS);
    const drainDeadline = performance.now() + SHUTDOWN_DRAIN_BUDGET_MS;
    startup.abort();
    console.log(`[server] Received ${reason} — starting graceful shutdown…`);
    closing = (async () => {
      // Hooks start at once and run alongside the drains below (MCP closes
      // its admission gate so long waits answer now instead of holding the
      // HTTP drain). A failing hook is logged, never fatal to the shutdown.
      const hooksDone = Promise.allSettled(
        shutdownHooks.map(async (hook) => {
          try {
            await hook();
          } catch (error) {
            console.error("[server] Shutdown hook failed:", error);
          }
        }),
      );
      const jobDrain = (async () => {
        let active = jobs;
        if (!active && starting) {
          // A startup that rejected never started the runner's claim loop.
          active = await starting.catch(() => undefined);
        }
        return (await active?.stop()) ?? true;
      })();
      // Handle rejection now while the independent HTTP drain is in progress.
      const jobResult = jobDrain.then(
        (drained) => {
          if (!drained) console.error("[server] Background jobs did not drain in time.");
          return drained;
        },
        (error: unknown) => {
          console.error("[server] Background job drain failed:", error);
          return false;
        },
      );
      let httpResult: HttpDrainOutcome = "closed";
      if (server) {
        // /ready has already flipped to 503, allowing the proxy to stop routing.
        await new Promise((resolve) => setTimeout(resolve, PROXY_DRAIN_DELAY_MS));
        const httpDeadline = Math.min(drainDeadline, performance.now() + HTTP_DRAIN_TIMEOUT_MS);
        httpResult = await drainHttpServer(server);
        if (httpResult === "closed") {
          // A client can disconnect mid-request so server.close() resolves while
          // the async handler (e.g. signup or password reset) is still awaiting DB
          // work and has not yet scheduled post-HTTP tasks. Wait for every tracked
          // handler promise within the same HTTP drain budget before running
          // post-HTTP drains.
          let handlersSettled = true;
          while (activeRequests.size > 0) {
            const remaining = Math.max(0, httpDeadline - performance.now());
            if (remaining <= 0) {
              handlersSettled = false;
              break;
            }
            let timer: ReturnType<typeof setTimeout> | undefined;
            const done = await Promise.race([
              Promise.allSettled([...activeRequests]).then(() => true),
              new Promise<false>((resolve) => {
                timer = setTimeout(() => resolve(false), remaining);
              }),
            ]).finally(() => clearTimeout(timer));
            if (!done) {
              handlersSettled = false;
              break;
            }
          }
          if (!handlersSettled) {
            console.error(
              `[server] Active HTTP handlers did not settle within ${HTTP_DRAIN_TIMEOUT_MS}ms (${activeRequests.size} remaining)`,
            );
            httpResult = "timed-out";
          }
        }
      }
      await withTimeout(hooksDone, 5000, "shutdown hooks").catch(() => {
        console.error("[server] Shutdown hooks did not finish in time.");
      });
      if (httpResult !== "closed") {
        console.error(`[server] HTTP drain ${httpResult}; skipping shared dependency teardown.`);
        clearTimeout(watchdog);
        process.exit(1);
        return;
      }
      // Background tasks scheduled by HTTP handlers (e.g. off-path auth emails)
      // drain after the last HTTP request finishes and before disconnecting
      // Prisma, bounded by the remaining shutdown budget.
      if (postHttpDrains.length > 0) {
        const postHttpBudgetMs = Math.round(
          Math.min(POST_HTTP_DRAIN_MAX_MS, Math.max(0, drainDeadline - performance.now())),
        );
        if (postHttpBudgetMs === 0) {
          console.warn("[server] Post-HTTP drain skipped: shutdown budget exhausted");
        } else {
          await withTimeout(
            Promise.all(
              postHttpDrains.map((drain) =>
                drain(postHttpBudgetMs).catch((error: unknown) => {
                  console.error("[server] Post-HTTP drain failed:", error);
                }),
              ),
            ),
            postHttpBudgetMs,
            "Post-HTTP drain",
          ).catch((error: unknown) => {
            console.error("[server] Post-HTTP drain timed out:", error);
          });
        }
      }
      if (!(await jobResult)) {
        // An aborted job may still hold the shared client; never disconnect
        // under it. Its row stays `running` and is recovered on the next boot.
        process.exit(1);
        return;
      }
      await heartbeat?.stop();
      await prisma.$disconnect();
      clearTimeout(watchdog);
      process.exit(exitCode);
    })().catch((error: unknown) => {
      console.error("[server] Shutdown failed:", error);
      process.exit(1);
    });
    return closing;
  }
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("unhandledRejection", (error) => {
    console.error("[server] unhandledRejection", error);
    void shutdown("unhandledRejection", 1);
  });
  process.on("uncaughtException", (error) => {
    // An unwound stack may leave shared state inconsistent; don't run a drain.
    console.error("[server] uncaughtException", error);
    process.exit(1);
  });
  return {
    beforeListen(hook: () => Promise<void> | void) {
      if (claimed || startup.signal.aborted) {
        throw new Error(
          "Cannot register a before-listen hook after startup has begun or been cancelled.",
        );
      }
      beforeListenHooks.push(hook);
    },
    addPostHttpDrain(drain: (budgetMs: number) => Promise<void>) {
      if (startup.signal.aborted) throw new Error("Server startup cancelled.");
      postHttpDrains.push(drain);
    },
    trackRequest<T>(run: () => T | Promise<T>): T | Promise<T> {
      const result = run();
      if (!(result instanceof Promise)) return result;
      const settled = result.then(
        () => undefined,
        () => undefined,
      );
      activeRequests.add(settled);
      void settled.finally(() => {
        activeRequests.delete(settled);
      });
      return result;
    },
    isShuttingDown: () => startup.signal.aborted,
    /** Run `hook` when shutdown begins (before the HTTP drain), at most 5 s. */
    onShutdown(hook: () => Promise<void> | void) {
      shutdownHooks.push(hook);
    },
    /** The job runner's coarse health; `stopped` before start and after shutdown begins. */
    jobsHealth: (): JobRunnerHealth =>
      startup.signal.aborted ? "stopped" : (jobs?.health() ?? "stopped"),
    async start(listen: (onReady: () => void) => NonNullable<typeof server>) {
      if (claimed) throw new Error("Server already started; restart the process to re-enter.");
      claimed = true;
      try {
        await waitForDependency("Postgres", () => prisma.$queryRaw`SELECT 1`);
        requireRunning();
        for (const hook of beforeListenHooks) {
          await hook();
          requireRunning();
        }
        heartbeat = startInstanceHeartbeat({ role: "server" });
        starting = startBackgroundJobs();
        jobs = await starting;
        requireRunning();
        server = listen(() => {
          if (!startup.signal.aborted) heartbeat?.markReady();
        });
      } catch (error) {
        console.error("[server] Startup failed:", error);
        await shutdown("startup failure", startup.signal.aborted ? 0 : 1);
      }
    },
  };
}
