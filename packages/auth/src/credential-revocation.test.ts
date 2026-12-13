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
  it("requires a successful change with an issued keep token before revocation", () => {
    const valid = {
      path: "/change-password",
      body: { revokeOtherSessions: true },
      returned: { user: { id: "u" }, token: "new-token" },
    };
    expect(passwordChangeRevocationTarget(valid)).toEqual({
      userId: "u",
      keepSessionToken: "new-token",
    });
    for (const returned of [null, {}, { user: { id: "u" } }, { user: { id: "u" }, token: "" }])
      expect(passwordChangeRevocationTarget({ ...valid, returned })).toBeNull();
    expect(
      passwordChangeRevocationTarget({ ...valid, body: { revokeOtherSessions: false } }),
    ).toBeNull();
  });
});
