import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import { loggablePath, requestLog } from "./request-log.js";

describe("loggablePath", () => {
  it("drops the query string and fragment", () => {
    expect(loggablePath("https://app.example.com/api/auth/verify-email?token=abc&ok=1")).toBe(
      "/api/auth/verify-email",
    );
    expect(loggablePath("http://localhost:3000/en-US/mcp-login?sig=xyz#top")).toBe(
      "/en-US/mcp-login",
    );
  });

  it("redacts the password-reset token in the path", () => {
    expect(
      loggablePath("https://app.example.com/api/auth/reset-password/tok123?callbackURL=/x"),
    ).toBe("/api/auth/reset-password/[redacted]");
  });

  it("keeps ordinary paths", () => {
    expect(loggablePath("https://app.example.com/rpc/packages/list")).toBe("/rpc/packages/list");
    expect(loggablePath("https://app.example.com/")).toBe("/");
  });
});

describe("requestLog", () => {
  it("logs method, path, status and time without the query", async () => {
    const lines: string[] = [];
    const app = new Hono();
    app.use(
      "/*",
      requestLog((line) => lines.push(line)),
    );
    app.get("/api/auth/verify-email", (c) => c.text("ok"));

    const response = await app.request("/api/auth/verify-email?token=secret-token");

    expect(response.status).toBe(200);
    expect(lines[0]).toBe("<-- GET /api/auth/verify-email");
    expect(lines[1]).toMatch(/^--> GET \/api\/auth\/verify-email 200 \d+m?s$/);
    expect(lines.join("\n")).not.toContain("secret-token");
  });

  it("logs probes and static assets when quietProbesAndAssets is off (development)", async () => {
    const lines: string[] = [];
    const app = new Hono();
    app.use(
      "/*",
      requestLog((line) => lines.push(line), { quietProbesAndAssets: false }),
    );
    app.get("/health", (c) => c.json({ ok: true }));
    app.get("/ready", (c) => c.json({ ok: true }));
    app.get("/assets/app-123.js", (c) => c.text("console.log(1)"));

    expect((await app.request("/health")).status).toBe(200);
    expect((await app.request("/ready")).status).toBe(200);
    expect((await app.request("/assets/app-123.js")).status).toBe(200);

    expect(lines).toHaveLength(6);
    expect(lines[0]).toBe("<-- GET /health");
    expect(lines[2]).toBe("<-- GET /ready");
    expect(lines[4]).toBe("<-- GET /assets/app-123.js");
  });

  it("omits successful GET/HEAD probes and static assets in production", async () => {
    const lines: string[] = [];
    const app = new Hono();
    app.use(
      "/*",
      requestLog((line) => lines.push(line), { quietProbesAndAssets: true }),
    );
    app.get("/health", (c) => c.json({ ok: true }));
    app.get("/ready", (c) => c.json({ ok: true }));
    app.get("/assets/app-abc123.js", (c) => c.text("ok"));
    app.get("/assets/cached.css", (c) => c.body(null, 304));
    app.get("/favicon.ico", (c) => c.text("ico"));
    app.get("/manifest.webmanifest", (c) => c.text("{}"));
    app.get("/sw.js", (c) => c.text(""));
    app.get("/workbox-abc123.js", (c) => c.text(""));
    app.get("/pwa-192x192.png", (c) => c.text("png"));
    app.get("/apple-touch-icon-180x180.png", (c) => c.text("png"));
    app.get("/maskable-icon-512x512.png", (c) => c.text("png"));
    app.get("/offline.html", (c) => c.text("offline"));

    for (const [method, path] of [
      ["GET", "/health"],
      ["HEAD", "/health"],
      ["GET", "/ready"],
      ["HEAD", "/ready"],
      ["GET", "/assets/app-abc123.js"],
      ["GET", "/assets/cached.css"],
      ["GET", "/favicon.ico"],
      ["GET", "/manifest.webmanifest"],
      ["GET", "/sw.js"],
      ["GET", "/workbox-abc123.js"],
      ["GET", "/pwa-192x192.png"],
      ["GET", "/apple-touch-icon-180x180.png"],
      ["GET", "/maskable-icon-512x512.png"],
      ["GET", "/offline.html"],
    ] as const) {
      const res = await app.request(path, { method });
      expect(res.status).toBeLessThan(400);
    }

    expect(lines).toEqual([]);
  });

  it("still logs errors on quieted probe and static asset paths in production", async () => {
    const lines: string[] = [];
    const app = new Hono();
    app.use(
      "/*",
      requestLog((line) => lines.push(line), { quietProbesAndAssets: true }),
    );
    app.get("/ready", (c) => c.json({ ok: false }, 503));
    app.get("/health", () => {
      throw new Error("boom");
    });
    app.onError((_err, c) => c.text("Internal Server Error", 500));

    expect((await app.request("/ready")).status).toBe(503);
    expect((await app.request("/assets/missing.js?secret=nope")).status).toBe(404);
    expect((await app.request("/health")).status).toBe(500);

    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^--> GET \/ready 503 \d+m?s$/);
    expect(lines[1]).toMatch(/^--> GET \/assets\/missing\.js 404 \d+m?s$/);
    expect(lines[2]).toMatch(/^--> GET \/health 500 \d+m?s$/);
    expect(lines.join("\n")).not.toContain("secret=nope");
  });

  it("logs a 500 line and rethrows if a downstream handler rejects on a quieted path", async () => {
    const lines: string[] = [];
    const middleware = requestLog((line) => lines.push(line), { quietProbesAndAssets: true });
    const ctx = {
      req: { method: "GET", url: "https://app.example.com/health?probe=1" },
      res: new Response(null, { status: 200 }),
    };

    await expect(
      middleware(ctx as Parameters<typeof middleware>[0], async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^--> GET \/health 500 \d+m?s$/);
    expect(lines.join("\n")).not.toContain("probe=1");
  });

  it("still logs non-asset requests and non-GET/HEAD probe/asset methods in production", async () => {
    const lines: string[] = [];
    const app = new Hono();
    app.use(
      "/*",
      requestLog((line) => lines.push(line), { quietProbesAndAssets: true }),
    );
    app.get("/en-US/signup", (c) => c.text("signup"));
    app.post("/rpc/packages/list", (c) => c.json([]));
    app.post("/mcp", (c) => c.json({ ok: true }));
    app.get("/robots.txt", (c) => c.text("User-agent: *"));
    app.get("/api/auth/reset-password/:token", (c) => c.text("reset"));
    app.post("/health", (c) => c.json({ ok: true }));

    expect((await app.request("/en-US/signup")).status).toBe(200);
    expect((await app.request("/rpc/packages/list", { method: "POST" })).status).toBe(200);
    expect((await app.request("/mcp", { method: "POST" })).status).toBe(200);
    expect((await app.request("/robots.txt")).status).toBe(200);
    expect((await app.request("/assets/../api/auth/reset-password/tok123")).status).toBe(200);
    expect((await app.request("/health", { method: "POST" })).status).toBe(200);

    expect(lines).toHaveLength(12);
    expect(lines[0]).toBe("<-- GET /en-US/signup");
    expect(lines[2]).toBe("<-- POST /rpc/packages/list");
    expect(lines[4]).toBe("<-- POST /mcp");
    expect(lines[6]).toBe("<-- GET /robots.txt");
    expect(lines[8]).toBe("<-- GET /api/auth/reset-password/[redacted]");
    expect(lines[10]).toBe("<-- POST /health");
    expect(lines.join("\n")).not.toContain("tok123");
  });
});
