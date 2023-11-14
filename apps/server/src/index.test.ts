import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";

const state = vi.hoisted(() => ({
  getSession: vi.fn(),
  authHandler: vi.fn(),
  findCredential: vi.fn(async () => null),
  withPasswordWriteLock: vi.fn(),
  order: [] as string[],
}));

vi.mock("@cockpit-context/db", async () => {
  const { createMockContext } = await import("../../../packages/test-utils/src/index");
  const { db } = createMockContext();
  (db.account.findFirst as MockInstance).mockImplementation(state.findCredential);
  return { default: db };
});
vi.mock("../../../packages/auth/src/password-write-lock.js", () => ({
  PASSWORD_WRITE_PATHS: new Set(["/change-password", "/reset-password"]),
  withPasswordWriteLock: state.withPasswordWriteLock,
}));

const { handlePasswordAuthRequest } = await import("@cockpit-context/auth/password-sign-in-fence");
const app = new Hono();
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const start = source.indexOf('app.on(["POST", "GET"], "/api/auth/*",');
const end = source.indexOf("\n});", start) + "\n});".length;
if (start < 0 || end <= start) throw new Error("Better-Auth mount missing");
runInNewContext(source.slice(start, end), {
  app,
  auth: { handler: state.authHandler, api: { getSession: state.getSession } },
  Headers,
  Request,
  handlePasswordAuthRequest,
});
function request(path: string, init?: RequestInit) {
  return app.request(new Request(`https://app.example.test${path}`, init));
}

beforeEach(() => {
  vi.clearAllMocks();
  state.getSession.mockResolvedValue({
    user: { id: "admin", role: "admin", emailVerified: true, twoFactorEnabled: true },
    session: { id: "cookie-session" },
  });
  state.authHandler.mockImplementation(() => new Response("auth ok"));
  state.order.length = 0;
  state.findCredential.mockImplementation(async () => {
    state.order.push("credential-snapshot");
    return null;
  });
  state.withPasswordWriteLock.mockImplementation(
    async (
      path: string,
      _request: Request,
      run: () => Promise<Response>,
      { getSession }: { getSession: (headers: Headers) => Promise<unknown> },
    ) => {
      state.order.push(`write-lock:${path}`);
      await getSession(new Headers());
      const response = await run();
      state.order.push("write-unlock");
      return response;
    },
  );
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it("keeps environment loading before the shared password handler's validating imports", () => {
  expect(source.split("\n").find((line) => line.startsWith("import "))).toBe(
    'import "@cockpit-context/env/load-dotenv";',
  );
});

describe("/api/auth password sign-in", () => {
  it("runs the sign-in POST inside the credential fence, body intact and Authorization stripped", async () => {
    state.authHandler.mockImplementation(async (request: Request) => {
      state.order.push("handler");
      return Response.json({
        body: await request.json(),
        authorization: request.headers.get("authorization"),
      });
    });
    const body = { email: "a@example.test", password: "correct horse battery" };

    const res = await request("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer untrusted" },
      body: JSON.stringify(body),
    });

    expect(await res.json()).toEqual({ body, authorization: null });
    expect(state.order).toEqual(["credential-snapshot", "handler"]);
    expect(state.findCredential).toHaveBeenCalledExactlyOnceWith({
      where: { providerId: "credential", user: { email: body.email } },
      select: { userId: true, password: true },
    });
  });

  it.each([
    ["POST", "/api/auth/sign-up/email"],
    ["POST", "/api/auth/two-factor/verify-totp"],
    ["POST", "/api/auth/request-password-reset"],
  ])("never fences %s %s", async (method, path) => {
    await request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_code: "dc-1" }),
    });

    expect(state.authHandler).toHaveBeenCalledOnce();
    expect(state.findCredential).not.toHaveBeenCalled();
  });
});

describe("/api/auth password writes", () => {
  it.each(["/change-password", "/reset-password"])(
    "runs POST /api/auth%s inside the password-write lock, body intact and Authorization stripped",
    async (path) => {
      state.authHandler.mockImplementation(async (request: Request) => {
        state.order.push("handler");
        return Response.json({
          body: await request.json(),
          authorization: request.headers.get("authorization"),
        });
      });
      const body = { newPassword: "a-new-password-123", token: "t", userId: "u1" };

      const res = await request(`/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer untrusted" },
        body: JSON.stringify(body),
      });

      expect(await res.json()).toEqual({ body, authorization: null });
      expect(state.order).toEqual([`write-lock:${path}`, "handler", "write-unlock"]);
      const [, locked] = state.withPasswordWriteLock.mock.calls[0] as [string, Request];
      expect(locked.headers.get("authorization")).toBeNull();
      // The session lookup it is given is Better-Auth's.
      expect(state.getSession).toHaveBeenCalled();
    },
  );

  it.each([
    ["POST", "/api/auth/sign-in/email"],
    ["POST", "/api/auth/two-factor/disable"],
    ["GET", "/api/auth/reset-password/tok"],
    ["GET", "/api/auth/reset-password"],
    ["GET", "/api/auth/change-password"],
    ["GET", "/api/auth/admin/set-user-password"],
    ["POST", "/api/auth/request-password-reset"],
  ])("never takes the password-write lock for %s %s", async (method, path) => {
    await request(path, {
      method,
      ...(method === "POST"
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify({}) }
        : {}),
    });
    expect(state.authHandler).toHaveBeenCalledOnce();
    expect(state.withPasswordWriteLock).not.toHaveBeenCalled();
  });
});

describe("auth email post-HTTP drain wiring", () => {
  it("registers the auth email drain and logs sanitized incomplete warnings", async () => {
    const drainStart = source.indexOf("lifecycle.addPostHttpDrain(");
    const drainEnd = source.indexOf("\n});", drainStart) + "\n});".length;
    if (drainStart < 0 || drainEnd <= drainStart) {
      throw new Error("Auth email post-HTTP drain registration missing");
    }
    const hooks: Array<(budgetMs: number) => Promise<void>> = [];
    const drainAuthEmailDeliveries = vi.fn(async () => false);
    const pendingAuthEmailDeliveries = vi.fn(() => 2);
    const warn = vi.fn();
    runInNewContext(source.slice(drainStart, drainEnd), {
      lifecycle: {
        addPostHttpDrain: (hook: (budgetMs: number) => Promise<void>) => hooks.push(hook),
      },
      drainAuthEmailDeliveries,
      pendingAuthEmailDeliveries,
      console: { warn },
    });
    expect(hooks).toHaveLength(1);
    await hooks[0]?.(1_500);
    expect(drainAuthEmailDeliveries).toHaveBeenCalledWith(1_500);
    expect(warn).toHaveBeenCalledOnce();
    const message = String(warn.mock.calls[0]?.[0]);
    expect(message).toContain("1500ms");
    expect(message).toContain("2 in flight");
  });
});

describe("production access-log and bootstrap reminder wiring", () => {
  it("quiets probes and static assets only in production", async () => {
    const logStart = source.indexOf("const quietAccessLogs =");
    const logEnd = source.indexOf("\n});", logStart) + "\n});".length;
    if (logStart < 0 || logEnd <= logStart) {
      throw new Error("Request log middleware missing");
    }
    const { requestLog } = await import("./request-log.js");
    for (const [nodeEnv, expectedLines] of [
      ["production", 0],
      ["development", 2],
    ] as const) {
      const logged: string[] = [];
      const testApp = new Hono();
      runInNewContext(source.slice(logStart, logEnd), {
        app: testApp,
        env: { NODE_ENV: nodeEnv },
        requestLog,
        console: { log: (line: string) => logged.push(line) },
      });
      testApp.get("/health", (c) => c.json({ ok: true }));
      const res = await testApp.request("/health");
      expect(res.status).toBe(200);
      expect(logged).toHaveLength(expectedLines);
    }
  });

  it("stops the bootstrap reminder on server shutdown", () => {
    expect(source).toContain("lifecycle.onShutdown(() => stopBootstrapNoticeReminder());");
  });

  it("supplies a read-only user existence check for the bootstrap reminder", async () => {
    const bootStart = source.indexOf("lifecycle.beforeListen(async () => {");
    const bootEnd = source.indexOf("\n});", bootStart) + "\n});".length;
    if (bootStart < 0 || bootEnd <= bootStart) {
      throw new Error("Bootstrap token before-listen hook missing");
    }
    let checkUsers: (() => Promise<boolean>) | undefined;
    const prisma = {
      user: { findFirst: vi.fn(async () => null) },
    };
    const issueBootstrapTokenIfNeeded = vi.fn(
      async (deps: { hasUsers: () => Promise<boolean> }) => {
        checkUsers = deps.hasUsers;
        return true;
      },
    );
    const syncPasswordPepper = vi.fn(async () => undefined);
    const passwordPepper = "test-pepper";
    await runInNewContext(
      `const lifecycle={beforeListen:async(hook)=>{await hook();}};
       (async () => {\n${source.slice(bootStart, bootEnd)}\n})()`,
      {
        ADMIN_EMAILS: new Set(["admin@example.test"]),
        FORCE_SSO: false,
        prisma,
        issueBootstrapTokenIfNeeded,
        syncPasswordPepper,
        passwordPepper,
        console: { log: vi.fn(), warn: vi.fn() },
      },
    );
    expect(checkUsers).toBeDefined();
    await expect(checkUsers?.()).resolves.toBe(false);
    expect(prisma.user.findFirst).toHaveBeenCalledExactlyOnceWith({ select: { id: true } });
    // The pepper sync moved into the same hook so it also waits for Postgres.
    expect(syncPasswordPepper).toHaveBeenCalledExactlyOnceWith(prisma, passwordPepper);
  });
});
