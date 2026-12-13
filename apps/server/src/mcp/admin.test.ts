import { mintMcpAgentToken } from "@cockpit-context/db/mcp-agent-token";
import { betterAuth } from "better-auth";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";

vi.mock("@cockpit-context/env/server", async () => {
  const { cockpitContextRateBudgetEnvDefaults } = await import("@cockpit-context/env/rate-budgets");
  return { env: cockpitContextRateBudgetEnvDefaults(), ADMIN_EMAILS: new Set<string>() };
});
vi.mock("@cockpit-context/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  const db = mockDeep<typeof prisma>();
  db.$transaction.mockImplementation((work: unknown) => {
    if (typeof work !== "function") throw new Error("Expected an interactive transaction");
    return work(db);
  });
  return { default: db };
});
vi.mock("@cockpit-context/jobs", async (original) => ({
  ...(await original<typeof import("@cockpit-context/jobs")>()),
  enqueueJob: vi.fn(async () => ({ id: "job-1", created: true })),
}));
vi.mock("@cockpit-context/repos", async (original) => {
  const actual = await original<typeof import("@cockpit-context/repos")>();
  return {
    ...actual,
    validateRemoteUrl: vi.fn(async (url: string) => actual.parseRemoteUrl(url)),
    deleteRepository: vi.fn(async (...args: Parameters<typeof actual.deleteRepository>) => {
      await args[1]?.authorize?.();
      return { freedBytes: 123n };
    }),
  };
});
vi.mock("@cockpit-context/runs/answer-reuse", () => ({ invalidateAnswersForPackage: vi.fn() }));

const { default: prisma } = await import("@cockpit-context/db");
// The mock returns the projected rows used by the tested queries, not every model column.
const db = prisma as unknown as {
  mcpAgentToken: { findUnique: MockInstance };
  sshKey: { findMany: MockInstance; findFirst: MockInstance };
  package: {
    create: MockInstance;
    findFirst: MockInstance;
    updateMany: MockInstance;
    deleteMany: MockInstance;
  };
  packageProposal: { findFirst: MockInstance; updateMany: MockInstance };
  agentRun: { findMany: MockInstance };
  backgroundJob: { findMany: MockInstance };
  usageLedger: { groupBy: MockInstance };
};
const { enqueueJob } = await import("@cockpit-context/jobs");
const { deleteRepository, validateRemoteUrl } = await import("@cockpit-context/repos");
const { createMcpRequestHandler } = await import("./auth");
const { resolveAgentToken, resolveOauthClaims } = await import("./credentials");
const { createMcpTransport } = await import("./handler");
const { bindMcpToolDispatch } = await import("./tool-dispatch");
const { adminTools } = await import("./tools/admin");

const origin = "http://localhost:3001";
const secret = "scoped-mcp-fixture-secret-used-only-in-tests";
const apiToken = mintMcpAgentToken(secret);
const authInstance = betterAuth({
  baseURL: origin,
  secret,
  logger: { disabled: true },
}) as unknown as Parameters<typeof createMcpRequestHandler>[0]["authInstance"];
const userId = "owner-1";
const now = new Date();
const admin = {
  role: "admin",
  banned: false,
  emailVerified: true,
  twoFactorEnabled: true,
  createdAt: now,
};
const gitUrl = "git@github.com:example/scoped-tool.git";
const key = {
  id: "key-1",
  name: "Test source",
  fingerprint: "SHA256:test",
  createdAt: now,
  publicKey: "ssh-ed25519 public-fixture",
  ciphertext: "private-test-marker",
  authTag: "private-test-marker",
};

function credential(scopes: string[], user = admin) {
  const row = {
    id: "token-1",
    userId,
    name: "Agent",
    ...apiToken,
    scopes,
    allowPropose: true,
    autoApprove: false,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: now,
    User: user,
  };
  db.mcpAgentToken.findUnique.mockResolvedValue(row);
}

function resultOf(body: string) {
  const data = body.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(data ? data.slice(5) : body);
}

describe("scoped catalog tools over /mcp", () => {
  let transport: ReturnType<typeof createMcpTransport>;
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    transport = createMcpTransport();
    app = new Hono().post(
      "/mcp",
      createMcpRequestHandler({
        authInstance,
        transport,
        publicOrigin: origin,
        resourceUrl: `${origin}/mcp`,
        issuerUrl: `${origin}/api/auth`,
        jwksUrl: `${origin}/api/auth/jwks`,
        resolveAgentToken: (token, time) => resolveAgentToken(token, { prisma, secret, now: time }),
        resolveOauthClaims: (claims, time) => resolveOauthClaims(claims, { prisma, now: time }),
        consumeIdentityQuota: async () => ({ ok: true }),
        onVerified: ({ authInfo, ...dispatch }) => bindMcpToolDispatch(authInfo, dispatch),
      }),
    );
  });
  afterEach(async () => {
    await transport.close();
    vi.restoreAllMocks();
  });

  async function post(method: string, params?: object) {
    const response = await app.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiToken.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return { status: response.status, body: resultOf(await response.text()) };
  }

  async function list() {
    const { body } = await post("tools/list");
    return (body.result.tools as { name: string }[]).map(({ name }) => name);
  }

  async function call(name: string, args: object = {}) {
    const { body } = await post("tools/call", { name, arguments: args });
    return body.result?.structuredContent ?? body;
  }

  it("hides and refuses every admin tool for read and proposal credentials, even for an admin owner", async () => {
    credential(["mcp:read"]);
    await expect(list()).resolves.toEqual([
      "list_dependencies",
      "query_dependency",
      "get_query_result",
    ]);
    expect(JSON.stringify(await call("propose_dependency"))).toMatch(/not found/i);
    for (const tool of adminTools) {
      expect(JSON.stringify(await call(tool.name))).toMatch(/not found/i);
    }

    credential(["mcp:propose"]);
    await expect(list()).resolves.toEqual(["propose_dependency", "get_proposal"]);
    expect(JSON.stringify(await call("list_ssh_keys"))).toMatch(/not found/i);
    expect(db.sshKey.findMany).not.toHaveBeenCalled();
  });

  it("uses the live owner role on every request, including after demotion and archive", async () => {
    credential(["mcp:read", "mcp:admin"]);
    expect(await list()).toContain("list_ssh_keys");
    credential(["mcp:read", "mcp:admin"], { ...admin, role: "user" });
    await expect(list()).resolves.toEqual([
      "list_dependencies",
      "query_dependency",
      "get_query_result",
    ]);
    expect(JSON.stringify(await call("list_ssh_keys"))).toMatch(/not found/i);
    credential(["mcp:read", "mcp:admin"], { ...admin, banned: true });
    expect((await post("tools/list")).status).toBe(403);
  });

  it("uses the shared package and refresh services with an owned SSH key and version pin", async () => {
    credential(["mcp:admin"]);
    await expect(list()).resolves.toEqual(adminTools.map(({ name }) => name));
    db.sshKey.findMany.mockResolvedValue([key]);
    db.sshKey.findFirst.mockResolvedValue(key);
    await expect(call("list_ssh_keys")).resolves.toEqual({
      items: [
        { id: key.id, name: key.name, fingerprint: key.fingerprint, createdAt: now.toISOString() },
      ],
      nextCursor: null,
    });
    expect(db.sshKey.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { AND: [{ ownerId: userId }] },
        select: { id: true, name: true, fingerprint: true, createdAt: true },
      }),
    );

    const pkg = {
      id: "package-1",
      ownerId: userId,
      ecosystem: "NPM",
      gitUrl,
      sshKeyId: key.id,
      isSnapshot: false,
      repositoryId: "repo-1",
      notes: "Initial notes",
      defaultRef: "v1.0.0",
    };
    db.package.create.mockResolvedValue(pkg);
    db.package.findFirst.mockResolvedValue(pkg);
    db.package.updateMany.mockResolvedValue({ count: 1 });
    await expect(
      call("create_package", {
        ecosystem: "npm",
        name: "scoped-tool",
        gitUrl,
        sshKeyId: key.id,
        notes: pkg.notes,
        defaultRef: pkg.defaultRef,
      }),
    ).resolves.toMatchObject({ id: pkg.id, defaultRef: "v1.0.0" });
    expect(validateRemoteUrl).toHaveBeenCalledWith(gitUrl);
    expect(db.sshKey.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { AND: [{ id: key.id }, { ownerId: userId }] },
      }),
    );
    expect(db.package.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ ownerId: userId, sshKeyId: key.id, defaultRef: "v1.0.0" }),
      }),
    );

    db.package.findFirst
      .mockResolvedValueOnce(pkg)
      .mockResolvedValueOnce({ ...pkg, notes: "New notes", defaultRef: null });
    await expect(
      call("update_package", {
        id: pkg.id,
        notes: "New notes",
        clear: ["defaultRef"],
      }),
    ).resolves.toMatchObject({ id: pkg.id, notes: "New notes", defaultRef: null });
    expect(db.package.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: pkg.id, ownerId: userId },
        data: { notes: "New notes", defaultRef: null },
      }),
    );
    await expect(call("refresh_repository", { packageId: pkg.id })).resolves.toEqual({
      queued: true,
      reason: null,
      jobId: "job-1",
    });
    expect(enqueueJob).toHaveBeenCalledWith(
      expect.anything(),
      { repositoryId: "repo-1", mode: "default" },
      expect.anything(),
    );
    await expect(call("delete_repository_cache", { id: "repo-1" })).resolves.toEqual({
      freedBytes: 123,
    });
    expect(deleteRepository).toHaveBeenCalledWith("repo-1", {
      force: false,
      lockWaitMs: expect.any(Number),
      signal: expect.any(AbortSignal),
      authorize: expect.any(Function),
    });

    db.sshKey.findFirst.mockResolvedValue({ ...key, id: "key-2" });
    await expect(call("update_package", { id: pkg.id, sshKeyId: "key-2" })).resolves.toMatchObject({
      id: pkg.id,
    });
    expect(db.package.updateMany).toHaveBeenCalledWith({
      where: { id: pkg.id, ownerId: userId },
      data: { gitUrl, sshKeyId: "key-2", isSnapshot: false, repositoryId: null },
    });
    db.package.findFirst.mockResolvedValueOnce(null);
    db.package.deleteMany.mockResolvedValue({ count: 1 });
    await expect(call("delete_package", { id: pkg.id })).resolves.toEqual({ ok: true });
    expect(db.package.deleteMany).toHaveBeenCalledWith({ where: { id: pkg.id, ownerId: userId } });

    const logs = JSON.stringify(vi.mocked(console.warn).mock.calls);
    expect(logs).toContain("mcp.catalog_write");
    expect(logs).not.toContain(apiToken.token);
    expect(logs).not.toContain("New notes");
  });

  it.each(["delete_repository_cache", "delete_package"])(
    "refuses %s when the owner is demoted during the repository lock wait",
    async (tool) => {
      credential(["mcp:admin"]);
      db.package.findFirst.mockResolvedValue({ repositoryId: "repo-1" });
      vi.mocked(deleteRepository).mockImplementationOnce(async (_id, options) => {
        credential(["mcp:admin"], { ...admin, role: "user" });
        await options?.authorize?.();
        throw new Error("the deletion must stop before removing files");
      });
      expect(await call(tool, { id: "repo-1" })).toMatchObject({
        error: { code: "NOT_FOUND" },
      });
      expect(db.package.deleteMany).not.toHaveBeenCalled();
      expect(console.warn).not.toHaveBeenCalled();
    },
  );

  it("approves and rejects only proposals in the acting user's catalog", async () => {
    credential(["mcp:admin"]);
    db.packageProposal.findFirst.mockResolvedValue({
      id: "proposal-1",
      status: "PENDING",
      identifier: "npm:scoped-tool",
      ecosystem: "NPM",
      name: "scoped-tool",
      gitUrl: "https://github.com/example/scoped-tool.git",
    });
    db.package.findFirst.mockResolvedValue(null);
    db.packageProposal.updateMany.mockResolvedValue({ count: 1 });
    db.package.create.mockResolvedValue({ id: "new-package", ecosystem: "NPM" });
    await expect(
      call("approve_proposal", { id: "proposal-1", defaultRef: "main" }),
    ).resolves.toMatchObject({
      created: true,
      packageId: "new-package",
    });
    expect(db.packageProposal.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { AND: [{ id: "proposal-1" }, { ownerId: userId }] },
      }),
    );
    expect(db.packageProposal.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "proposal-1", ownerId: userId, status: "PENDING" },
        data: expect.objectContaining({ status: "APPROVED" }),
      }),
    );

    db.packageProposal.findFirst.mockResolvedValue({
      id: "proposal-2",
      status: "PENDING",
    });
    await expect(
      call("reject_proposal", { id: "proposal-2", reason: "Already covered" }),
    ).resolves.toEqual({ ok: true });
    expect(db.packageProposal.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "proposal-2", ownerId: userId, status: "PENDING" },
        data: expect.objectContaining({ status: "REJECTED", rejectionReason: "Already covered" }),
      }),
    );
  });

  it("reports owner-scoped runs and admin sync status without raw job errors", async () => {
    credential(["mcp:admin"]);
    db.agentRun.findMany.mockResolvedValue([{ id: "run-1", createdAt: now, status: "COMPLETED" }]);
    db.backgroundJob.findMany.mockResolvedValue([
      {
        id: "job-1",
        createdAt: now,
        type: "repository.fetch",
        status: "failed",
        lastError: "raw-error-fixture",
      },
    ]);
    await expect(call("list_recent_runs")).resolves.toMatchObject({
      items: [{ id: "run-1", status: "COMPLETED" }],
    });
    expect(db.agentRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { AND: [{ ownerId: userId }] },
      }),
    );
    const jobs = await call("list_sync_jobs");
    expect(jobs).toMatchObject({ items: [{ id: "job-1", status: "failed" }] });
    expect(JSON.stringify(jobs)).not.toContain("raw-error-fixture");
    expect(db.backgroundJob.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { AND: [{ type: "repository.fetch" }] },
      }),
    );
    db.usageLedger.groupBy.mockResolvedValue([]);
    await expect(call("get_usage_summary")).resolves.toHaveProperty("allTime");
    expect(db.usageLedger.groupBy).toHaveBeenCalledTimes(3);
  });
});
