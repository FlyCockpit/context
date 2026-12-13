import { type Context, Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getSession = vi.fn();

vi.mock("@cockpit-context/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  const db = mockDeep<typeof import("@cockpit-context/db").default>();
  db.appSetting.findMany.mockResolvedValue([]);
  return { default: db };
});

vi.mock("@cockpit-context/auth", () => ({
  auth: {
    api: {
      get getSession() {
        return getSession;
      },
    },
  },
}));

const { default: prisma } = await import("@cockpit-context/db");
const { invalidateForceTwoFactorSettingsCache } = await import(
  "@cockpit-context/auth/server-two-factor-policy"
);
const { betterAuthAdminGate } = await import("./better-auth-admin-gate");

const db = prisma as unknown as {
  appSetting: { findMany: ReturnType<typeof vi.fn> };
};

describe("betterAuthAdminGate", () => {
  let app: Hono;
  const downstream = vi.fn((c: Context) => c.json({ ok: true }));

  beforeEach(() => {
    getSession.mockReset();
    db.appSetting.findMany.mockResolvedValue([]);
    // Force-2FA settings are TTL-cached in-process; reset between tests.
    invalidateForceTwoFactorSettingsCache();
    downstream.mockClear();
    app = new Hono();
    app.use("/api/auth/admin/*", betterAuthAdminGate);
    app.all("/api/auth/admin/*", downstream);
  });

  it("rejects unauthenticated callers with 401", async () => {
    getSession.mockResolvedValue(null);
    const res = await app.request("/api/auth/admin/set-role", { method: "POST" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: "unauthorized",
      error_description: "Authentication required",
    });
    expect(downstream).not.toHaveBeenCalled();
  });

  it("rejects non-admin callers before Better-Auth handles the route", async () => {
    getSession.mockResolvedValue({ user: { id: "u1", role: "user", emailVerified: true } });
    const res = await app.request("/api/auth/admin/impersonate-user", { method: "POST" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "access_denied",
      error_description: "Verified admin access required",
    });
    expect(downstream).not.toHaveBeenCalled();
  });

  it("rejects unverified admins", async () => {
    getSession.mockResolvedValue({
      user: { id: "a1", role: "admin", emailVerified: false, twoFactorEnabled: true },
    });
    const res = await app.request("/api/auth/admin/set-role", { method: "POST" });
    expect(res.status).toBe(403);
    expect(downstream).not.toHaveBeenCalled();
  });

  it("rejects admins without 2FA when admin 2FA is required", async () => {
    getSession.mockResolvedValue({
      user: { id: "a1", role: "admin", emailVerified: true, twoFactorEnabled: false },
    });
    db.appSetting.findMany.mockResolvedValue([{ key: "force2faInternalUsers", value: "true" }]);
    const res = await app.request("/api/auth/admin/set-user-password", { method: "POST" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "access_denied",
      error_description: "Two-factor authentication setup is required",
    });
    expect(downstream).not.toHaveBeenCalled();
  });

  // Forced admin 2FA is the absent-row default, so an established admin who
  // never enrolled is refused without anyone having written the setting.
  it("rejects an established admin without 2FA when the setting row is absent", async () => {
    getSession.mockResolvedValue({
      user: {
        id: "a1",
        role: "admin",
        emailVerified: true,
        twoFactorEnabled: false,
        createdAt: new Date("2025-01-01"),
      },
    });
    const res = await app.request("/api/auth/admin/set-role", { method: "POST" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "access_denied",
      error_description: "Two-factor authentication setup is required",
    });
    expect(downstream).not.toHaveBeenCalled();
  });

  // The gate must forward `createdAt` to the policy, or the first admin to
  // sign up is locked out before they can reach the enrollment screen.
  it("applies the empty allowlist after admitting a new admin in the enrollment grace", async () => {
    getSession.mockResolvedValue({
      user: {
        id: "a1",
        role: "admin",
        emailVerified: true,
        twoFactorEnabled: false,
        createdAt: new Date(Date.now() - 60_000),
      },
    });
    const res = await app.request("/api/auth/admin/update-user", { method: "POST" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "USE_ORPC_USER_MANAGEMENT" });
    expect(downstream).not.toHaveBeenCalled();
  });

  it("applies the empty allowlist when admin 2FA is explicitly not required", async () => {
    getSession.mockResolvedValue({
      user: { id: "a1", role: "admin", emailVerified: true, twoFactorEnabled: false },
    });
    db.appSetting.findMany.mockResolvedValue([{ key: "force2faInternalUsers", value: "false" }]);
    const res = await app.request("/api/auth/admin/update-user", { method: "POST" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "USE_ORPC_USER_MANAGEMENT" });
    expect(downstream).not.toHaveBeenCalled();
  });

  it("applies the empty allowlist to verified admins with required 2FA", async () => {
    getSession.mockResolvedValue({
      user: { id: "a1", role: "admin", emailVerified: true, twoFactorEnabled: true },
    });
    db.appSetting.findMany.mockResolvedValue([{ key: "force2faInternalUsers", value: "true" }]);
    const res = await app.request("/api/auth/admin/impersonate-user", { method: "POST" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "USE_ORPC_USER_MANAGEMENT" });
    expect(downstream).not.toHaveBeenCalled();
  });
  it.each([
    "set-role",
    "ban-user",
    "unban-user",
    "remove-user",
    "create-user",
    "set-user-password",
    "revoke-user-session",
    "revoke-user-sessions",
    "list-user-sessions",
    "list-users",
    "get-user",
    "impersonate-user",
    "stop-impersonating",
    "update-user",
    "future-endpoint",
    "update-user/",
    "UPDATE-USER",
    "/update-user",
    "update-user/extra",
  ])("blocks the parallel %s write for verified admins", async (path) => {
    getSession.mockResolvedValue({
      user: { id: "a1", role: "admin", emailVerified: true, twoFactorEnabled: true },
    });
    const res = await app.request(`/api/auth/admin/${path}`, { method: "POST" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "USE_ORPC_USER_MANAGEMENT" });
    expect(downstream).not.toHaveBeenCalled();
  });
  it.each([
    "role",
    "banned",
    "banExpires",
    "banReason",
    "emailVerified",
    "createdAt",
    "updatedAt",
    "twoFactorEnabled",
    "locale",
    "unknownKey",
    "id",
    "email",
    "name",
  ])("blocks update-user access field %s", async (field) => {
    getSession.mockResolvedValue({
      user: { id: "a1", role: "admin", emailVerified: true, twoFactorEnabled: true },
    });
    const res = await app.request("/api/auth/admin/update-user", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "b", data: { [field]: true } }),
    });
    expect(res.status).toBe(403);
    expect(downstream).not.toHaveBeenCalled();
  });
  it.each(["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"])(
    "blocks the %s method before the handler",
    async (method) => {
      getSession.mockResolvedValue({
        user: { id: "a1", role: "admin", emailVerified: true, twoFactorEnabled: true },
      });
      const res = await app.request("/api/auth/admin/update-user", { method });
      expect(res.status).toBe(403);
      expect(downstream).not.toHaveBeenCalled();
    },
  );
});
