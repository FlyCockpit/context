import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cockpit-context/env/shared", () => ({ env: { DATABASE_POOL_MAX: 3 } }));
vi.mock("@cockpit-context/db", async () => {
  const { createMockContext } = await vi.importActual<{
    createMockContext: () => { db: typeof prisma };
  }>("../../test-utils/src/index");
  return { default: createMockContext().db };
});
const { default: prisma } = await import("@cockpit-context/db");
const db = vi.mocked(prisma, { deep: true });
const {
  revokeCredentialsAfterPasswordChange,
  revokeCredentialsAfterPasswordReset,
  revokeResetLinksAfterPasswordChange,
  passwordChangeRevocationTarget,
} = await import("./credential-revocation");
beforeEach(() => {
  vi.clearAllMocks();
  db.$executeRaw.mockResolvedValue(1);
  db.$transaction.mockImplementation(async (work: unknown) =>
    typeof work === "function" ? work(db) : Promise.all(work as Promise<unknown>[]),
  );
  for (const write of [
    db.mcpAgentToken.updateMany,
    db.mcpGrant.updateMany,
    db.oauthAccessToken.deleteMany,
    db.oauthRefreshToken.deleteMany,
    db.oauthConsent.deleteMany,
    db.session.deleteMany,
    db.verification.deleteMany,
  ])
    write.mockResolvedValue({ count: 1 });
});

describe("credential revocation writes", () => {
  it("deletes every session in both reset sweeps, keeping only the issued token on change", async () => {
    await revokeCredentialsAfterPasswordReset("u");
    expect(db.session.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { userId: "u" } });
    db.session.deleteMany.mockClear();
    await revokeCredentialsAfterPasswordChange({ userId: "u", keepSessionToken: "new-token" });
    expect(db.session.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { userId: "u", token: { not: "new-token" } },
    });
  });

  it("keeps a change's link delete inside the setup lock, bounded by the lock-acquisition fence", async () => {
    const fence = new Date("2026-01-02T03:04:05Z");
    const lockModule = await import("./password-write-lock");
    const spy = vi.spyOn(lockModule, "passwordWriteLockAcquiredAt").mockReturnValue(fence);
    await revokeResetLinksAfterPasswordChange("u");
    spy.mockRestore();
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.$executeRaw).toHaveBeenCalledWith(
      expect.arrayContaining([expect.stringContaining("pg_advisory_xact_lock")]),
      "set-password-link:u",
    );
    expect(db.verification.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        value: "u",
        identifier: { startsWith: "reset-password:" },
        createdAt: { lte: fence },
      },
    });
  });

  it("deletes every link unfenced for a change outside a password write", async () => {
    await revokeResetLinksAfterPasswordChange("u");
    expect(db.verification.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { value: "u", identifier: { startsWith: "reset-password:" } },
    });
  });

  it("retries a failed link sweep independently of the credential sweep", async () => {
    db.verification.deleteMany
      .mockRejectedValueOnce(new Error("locked"))
      .mockResolvedValueOnce({ count: 1 });
    await expect(
      revokeCredentialsAfterPasswordChange({ userId: "u", keepSessionToken: "new-token" }),
    ).resolves.toBeUndefined();
    expect(db.verification.deleteMany).toHaveBeenCalledTimes(2);
    // Both phases ran: sessions were swept for the issued token as well.
    expect(db.session.deleteMany).toHaveBeenCalledWith({
      where: { userId: "u", token: { not: "new-token" } },
    });
  });

  it("exhausts the link budget, still sweeps credentials, then rethrows the link failure", async () => {
    db.verification.deleteMany.mockRejectedValue(new Error("down"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      revokeCredentialsAfterPasswordChange({ userId: "u", keepSessionToken: "new-token" }),
    ).rejects.toThrow("down");
    expect(db.verification.deleteMany).toHaveBeenCalledTimes(3);
    expect(db.session.deleteMany).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it("propagates the credential sweep's failure after both phases ran", async () => {
    db.session.deleteMany.mockRejectedValue(new Error("down"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      revokeCredentialsAfterPasswordChange({ userId: "u", keepSessionToken: "new-token" }),
    ).rejects.toThrow("down");
    // The independent link sweep still completed first; the session sweep
    // spent its own retry budget (3 attempts) before giving up.
    expect(db.$executeRaw).toHaveBeenCalled();
    expect(db.session.deleteMany).toHaveBeenCalledTimes(3);
    log.mockRestore();
  });

  it("rethrows a loud sanitized after-sweep failure", async () => {
    db.mcpAgentToken.updateMany.mockRejectedValue(new RangeError("private details"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      revokeCredentialsAfterPasswordChange({ userId: "u", keepSessionToken: "new-token" }),
    ).rejects.toBeInstanceOf(RangeError);
    // The link sweep finished; the credential sweep's transaction dies at its
    // first (token) write on every attempt, so the session delete is unreached.
    expect(db.$executeRaw).toHaveBeenCalled();
    expect(db.session.deleteMany).not.toHaveBeenCalled();
    log.mockRestore();
  });
});

describe("passwordChangeRevocationTarget", () => {
  const valid = {
    path: "/change-password",
    body: { revokeOtherSessions: true },
    returned: { user: { id: "u" }, token: "new-token" },
  };

  it("sweeps sessions and keeps the issued token when the change asked for it", () => {
    expect(passwordChangeRevocationTarget(valid)).toEqual({
      userId: "u",
      keepSessionToken: "new-token",
    });
  });

  it("revokes only links for a change that keeps other sessions", () => {
    expect(
      passwordChangeRevocationTarget({ ...valid, body: { revokeOtherSessions: false } }),
    ).toEqual({ userId: "u" });
    expect(passwordChangeRevocationTarget({ ...valid, body: {} })).toEqual({ userId: "u" });
  });

  it("keeps returning null for a failed change or a missing user", () => {
    for (const returned of [null, undefined, {}, { user: { id: "u" }, token: "" }, { token: "t" }])
      expect(passwordChangeRevocationTarget({ ...valid, returned })).toBeNull();
  });

  it("requires an issued token even when the change signs out other sessions", () => {
    for (const returned of [{ user: { id: "u" } }, { user: { id: "u" }, token: "" }])
      expect(passwordChangeRevocationTarget({ ...valid, returned })).toBeNull();
    expect(
      passwordChangeRevocationTarget({
        ...valid,
        body: { revokeOtherSessions: false },
        returned: { user: { id: "u" } },
      }),
    ).toEqual({ userId: "u" });
  });

  it("ignores other paths", () => {
    expect(passwordChangeRevocationTarget({ path: "/reset-password" })).toBeNull();
    expect(passwordChangeRevocationTarget({ path: "/change-password" })).toBeNull();
  });
});
