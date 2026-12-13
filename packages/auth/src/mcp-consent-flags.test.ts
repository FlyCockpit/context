vi.mock("@cockpit-context/env/shared", () => ({ env: { DATABASE_POOL_MAX: 10 } }));

import { createHash } from "node:crypto";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import type { MockInstance } from "vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cockpit-context/db", async () => {
  const { createMockContext } = await vi.importActual<{
    createMockContext: () => { db: typeof prisma };
  }>("../../test-utils/src/index");
  const db = createMockContext().db;
  vi.mocked(db.$transaction).mockImplementation(async (run: unknown) => {
    if (typeof run !== "function") throw new Error("Expected interactive transaction");
    return run(db);
  });
  vi.mocked(db.session.findFirst).mockResolvedValue({
    id: "s1",
    userId: "u",
    token: "session-token",
    createdAt: new Date(),
    updatedAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
    ipAddress: null,
    userAgent: null,
    impersonatedBy: null,
  });
  return { default: db };
});

const { default: prisma } = await import("@cockpit-context/db");
const { resolveMcpPlugins } = await import("./mcp-plugins");
const {
  consentAccepts,
  consentFlagsOf,
  consentIssuedCode,
  consentScopesOf,
  recordConsentedMcpGrantFlags,
} = await import("./mcp-consent-flags");

const db = prisma as unknown as {
  mcpGrant: { findUnique: MockInstance; createMany: MockInstance; updateMany: MockInstance };
  oauthClient: { findUnique: MockInstance };
  session: { findFirst: MockInstance };
};

describe("consentFlagsOf", () => {
  it("defaults to propose on, auto-approve off", () => {
    expect(consentFlagsOf({ accept: true })).toEqual({ allowPropose: true, autoApprove: false });
  });

  it("forces auto-approve off without propose", () => {
    expect(consentFlagsOf({ allowPropose: false, autoApprove: true })).toEqual({
      allowPropose: false,
      autoApprove: false,
    });
    expect(consentFlagsOf({ allowPropose: true, autoApprove: true })).toEqual({
      allowPropose: true,
      autoApprove: true,
    });
  });

  it("refuses a non-boolean flag", () => {
    expect(consentFlagsOf({ allowPropose: "yes" })).toBeNull();
    expect(consentFlagsOf({ autoApprove: 1 })).toBeNull();
  });
});

describe("consent outcome predicates", () => {
  it("accepts only a literal true", () => {
    expect(consentAccepts({ accept: true })).toBe(true);
    expect(consentAccepts({ accept: "true" })).toBe(false);
    expect(consentAccepts(null)).toBe(false);
  });

  it("recognizes an issued code, not an error redirect", () => {
    expect(
      consentIssuedCode({ redirect: true, url: "http://localhost:1/cb?code=abc&state=s" }),
    ).toBe(true);
    expect(
      consentIssuedCode({ redirect: true, url: "http://localhost:1/cb?error=access_denied" }),
    ).toBe(false);
    expect(consentIssuedCode({ redirect: false, url: "http://localhost:1/cb?code=a" })).toBe(false);
  });
});

describe("recordConsentedMcpGrantFlags", () => {
  const input = {
    userId: "user-a",
    sessionId: "s1",
    clientId: "client-1",
    referenceId: "ref-1",
    clientName: "Claude Code",
    scopes: ["mcp:read" as const],
    flags: { allowPropose: false, autoApprove: false },
  };

  beforeEach(() => {
    db.mcpGrant.createMany.mockReset();
    db.mcpGrant.findUnique.mockReset();
    db.mcpGrant.updateMany.mockReset();
  });

  it("creates the grant generation with the person's flags", async () => {
    db.mcpGrant.createMany.mockResolvedValue({ count: 1 });
    db.mcpGrant.findUnique.mockResolvedValue({ id: "grant-1", revokedAt: null });
    await expect(recordConsentedMcpGrantFlags(input)).resolves.toEqual({ grantId: "grant-1" });
    expect(db.mcpGrant.createMany).toHaveBeenCalledWith({
      data: [
        {
          userId: "user-a",
          clientId: "client-1",
          referenceId: "ref-1",
          clientName: "Claude Code",
          scopes: ["mcp:read"],
          allowPropose: false,
          autoApprove: false,
        },
      ],
      skipDuplicates: true,
    });
    expect(db.mcpGrant.updateMany).not.toHaveBeenCalled();
  });

  it("updates an active grant and leaves a tombstone alone", async () => {
    db.mcpGrant.createMany.mockResolvedValue({ count: 0 });
    db.mcpGrant.findUnique.mockResolvedValueOnce({ id: "grant-1", revokedAt: null });
    await recordConsentedMcpGrantFlags(input);
    expect(db.mcpGrant.updateMany).toHaveBeenCalledWith({
      where: { id: "grant-1", revokedAt: null },
      data: {
        scopes: ["mcp:read"],
        allowPropose: false,
        autoApprove: false,
        clientName: "Claude Code",
      },
    });
    db.mcpGrant.updateMany.mockReset();
    db.mcpGrant.createMany.mockResolvedValue({ count: 0 });
    db.mcpGrant.findUnique.mockResolvedValueOnce({ id: "grant-1", revokedAt: new Date() });
    await expect(recordConsentedMcpGrantFlags(input)).resolves.toBeNull();
    expect(db.mcpGrant.updateMany).not.toHaveBeenCalled();
  });
});

describe("consentScopesOf", () => {
  it("lets a person narrow the legacy scope to read-only", () => {
    expect(consentScopesOf({ scope: "mcp", mcpScopes: ["mcp:read"] }, "scope=mcp")).toEqual([
      "mcp:read",
    ]);
  });

  it("requires explicit approval of admin offered in the signed request", () => {
    const request = "scope=mcp%3Aread+mcp%3Aadmin";
    expect(consentScopesOf({}, request)).toBeNull();
    expect(consentScopesOf({ scope: "mcp:admin" }, request)).toEqual(["mcp:admin"]);
    expect(consentScopesOf({ scope: "mcp:admin" }, "scope=mcp")).toBeNull();
    expect(consentScopesOf({ scope: "mcp:read", mcpScopes: ["mcp:admin"] }, request)).toBeNull();
  });

  it("denies recording admin consent without the owner's live admin role", async () => {
    db.mcpGrant.createMany.mockClear();
    vi.mocked(prisma.user.findUnique).mockResolvedValue(null);
    await expect(
      recordConsentedMcpGrantFlags({
        userId: "user-a",
        sessionId: "s1",
        clientId: "client-1",
        referenceId: "ref-1",
        clientName: null,
        flags: { allowPropose: false, autoApprove: false },
        scopes: ["mcp:admin"],
      }),
    ).rejects.toMatchObject({ status: "FORBIDDEN" });
    expect(db.mcpGrant.createMany).not.toHaveBeenCalled();
  });
});

describe("MCP OAuth consent over HTTP", () => {
  const base = "http://localhost:3000";
  const redirectUri = "http://127.0.0.1:8910/callback";

  async function consent(
    role: string,
    scope: string,
    mcpScopes: string[],
    twoFactorEnabled = true,
  ) {
    const memory: Record<string, Record<string, unknown>[]> = {
      user: [],
      session: [],
      account: [],
      verification: [],
      jwks: [],
      oauthClient: [],
      oauthResource: [],
      oauthClientResource: [],
      oauthConsent: [],
      oauthAccessToken: [],
      oauthRefreshToken: [],
    };
    const auth = betterAuth({
      baseURL: base,
      secret: "signed-consent-test-secret-with-enough-characters",
      database: memoryAdapter(memory),
      logger: { disabled: true },
      rateLimit: { enabled: false },
      emailAndPassword: {
        enabled: true,
        password: { hash: async () => "fixture-password-hash", verify: async () => true },
      },
      plugins: resolveMcpPlugins({
        baseUrl: base,
        secret: "signed-consent-test-secret-with-enough-characters",
      }),
    });
    const signUp = await auth.api.signUpEmail({
      body: { name: "Owner", email: "owner@example.test", password: "fixture-password" },
      returnHeaders: true,
    });
    const cookie = signUp.headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ");
    const post = (path: string, body: object, sessionCookie = cookie) =>
      auth.handler(
        new Request(`${base}/api/auth${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: base, cookie: sessionCookie },
          body: JSON.stringify(body),
        }),
      );

    const requested = "mcp mcp:read mcp:propose mcp:admin offline_access";
    const registration = await post(
      "/oauth2/register",
      {
        client_name: "Scope test",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: requested,
      },
      "",
    );
    expect(registration.status).toBe(201);
    const client = await registration.json();

    let grant: {
      id: string;
      revokedAt: null;
      userId: string;
      clientId: string;
      scopes: string[];
    } | null = null;
    db.mcpGrant.findUnique.mockImplementation(async () => grant);
    db.mcpGrant.createMany.mockReset().mockImplementation(async ({ data }) => {
      grant = { ...data[0], id: "grant-1", revokedAt: null };
      return { count: 1 };
    });
    vi.mocked(prisma.user.findUnique, { partial: true }).mockResolvedValue({
      role,
      banned: false,
      emailVerified: true,
      twoFactorEnabled,
      createdAt: new Date(0),
    });
    vi.mocked(prisma.appSetting.findMany).mockResolvedValue([]);

    const params = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: requested,
      resource: `${base}/mcp`,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update("v".repeat(43)).digest("base64url"),
      state: "scope-test-state",
    });
    const authorize = await auth.handler(
      new Request(`${base}/api/auth/oauth2/authorize?${params}`, {
        headers: { cookie, origin: base },
      }),
    );
    const location = authorize.headers.get("location");
    expect(location).toContain("/mcp-consent?");
    const signedQuery = new URL(location ?? "", base).search.slice(1);
    const response = await post("/oauth2/consent", {
      accept: true,
      scope,
      mcpScopes,
      oauth_query: signedQuery,
    });
    function token(params: Record<string, string>) {
      return auth.handler(
        new Request(`${base}/api/auth/oauth2/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: client.client_id,
            resource: `${base}/mcp`,
            ...params,
          }),
        }),
      );
    }
    return { response, token };
  }

  it("records an explicit administrator grant with a signed consent query", async () => {
    const { response } = await consent("admin", "mcp:admin offline_access", ["mcp:admin"]);
    expect(response.status).toBe(200);
    expect(consentIssuedCode(await response.json())).toBe(true);
    expect(db.mcpGrant.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ scopes: ["mcp:admin"], allowPropose: false })],
      }),
    );
  });

  it("refuses the same signed administrator scope when the live user is ordinary", async () => {
    const { response } = await consent("user", "mcp:admin offline_access", ["mcp:admin"]);
    expect(response.status).toBe(403);
    expect(db.mcpGrant.createMany).not.toHaveBeenCalled();
  });

  it("rechecks authority before returning a cached admin refresh response", async () => {
    const { response, token } = await consent("admin", "mcp:admin offline_access", ["mcp:admin"]);
    expect(response.status).toBe(200);
    const { url } = (await response.json()) as { url: string };
    const code = new URL(url).searchParams.get("code");
    if (!code) throw new Error("missing authorization code");
    const exchanged = await token({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: "v".repeat(43),
    });
    expect(exchanged.status).toBe(200);
    const { refresh_token } = (await exchanged.json()) as { refresh_token: string };
    const refresh = () => token({ grant_type: "refresh_token", refresh_token });
    const rotated = await refresh();
    expect(rotated.status).toBe(200);
    const issued = await rotated.json();
    const cached = await refresh();
    expect(cached.status).toBe(200);
    expect(await cached.json()).toMatchObject({ access_token: issued.access_token });

    vi.mocked(prisma.user.findUnique, { partial: true }).mockResolvedValue({
      role: "user",
      banned: false,
      emailVerified: true,
      twoFactorEnabled: true,
    });
    const replay = await refresh();
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("requires the administrator to satisfy forced two-factor enrollment", async () => {
    const { response } = await consent("admin", "mcp:admin offline_access", ["mcp:admin"], false);
    expect(response.status).toBe(403);
    expect(db.mcpGrant.createMany).not.toHaveBeenCalled();
  });

  it("records read-only consent for a client using the legacy OAuth scope", async () => {
    const { response } = await consent("user", "mcp offline_access", ["mcp:read"]);
    expect(response.status).toBe(200);
    expect(consentIssuedCode(await response.json())).toBe(true);
    expect(db.mcpGrant.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ scopes: ["mcp:read"], allowPropose: false })],
      }),
    );
  });
});
