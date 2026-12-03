import type { MockInstance } from "vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cockpit-context/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});
vi.mock("./config", () => ({ dataDir: () => "/unused", gitHostAllowlist: () => [] }));

const { default: prisma } = await import("@cockpit-context/db");
const { fingerprintOf, isWeakRsaKey } = await import("./openssh");
const { rsaPublicBlob } = await import("./test-support/rsa-keys");
const knownHosts = await import("./known-hosts");

const db = prisma as unknown as {
  knownHost: { findMany: MockInstance; upsert: MockInstance; deleteMany: MockInstance };
};

const ED = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const scanned = { keyType: "ssh-ed25519" as const, publicKey: ED, fingerprint: fingerprintOf(ED) };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("PINNED_HOST_KEYS", () => {
  it("every pinned key's fingerprint matches its blob and type", () => {
    for (const [host, keys] of Object.entries(knownHosts.PINNED_HOST_KEYS)) {
      expect(keys.map((key) => key.keyType).sort(), host).toEqual(
        ["ecdsa-sha2-nistp256", "ssh-ed25519", "ssh-rsa"].sort(),
      );
      for (const key of keys)
        expect(fingerprintOf(key.publicKey), `${host} ${key.keyType}`).toBe(key.fingerprint);
    }
  });

  it("pins no RSA host key under the 2048-bit minimum", () => {
    for (const [host, keys] of Object.entries(knownHosts.PINNED_HOST_KEYS)) {
      for (const key of keys) expect(isWeakRsaKey(key.keyType, key.publicKey), host).toBe(false);
    }
  });

  it("applies to port 22 only", () => {
    expect(knownHosts.pinnedHostKeys("GitHub.com", 22)).toHaveLength(3);
    expect(knownHosts.pinnedHostKeys("github.com", 443)).toEqual([]);
    expect(knownHosts.pinnedHostKeys("git.example.com", 22)).toEqual([]);
  });
});

describe("trustedHostKeys", () => {
  it("merges pinned keys with the owner's confirmed keys for that host and port", async () => {
    db.knownHost.findMany.mockResolvedValue([{ keyType: "ssh-ed25519", publicKey: "AAAA" }]);
    const keys = await knownHosts.trustedHostKeys({
      ownerId: "user-1",
      host: "GitLab.com",
      port: 22,
    });
    expect(keys).toEqual({ keys: expect.any(Array), weakSkipped: 0 });
    expect(keys.keys).toHaveLength(4);
    expect(db.knownHost.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ownerId: "user-1", host: "gitlab.com", port: 22 },
        take: 100,
      }),
    );
  });
});

describe("trustedHostKeys with RSA keys confirmed before the 2048-bit minimum", () => {
  it("skips weak confirmed RSA keys, keeps strong ones, and counts what it skipped", async () => {
    const weak = rsaPublicBlob(1024);
    const strong = rsaPublicBlob(2048);
    db.knownHost.findMany.mockResolvedValue([
      { keyType: "ssh-rsa", publicKey: weak },
      { keyType: "ssh-rsa", publicKey: strong },
    ]);
    const result = await knownHosts.trustedHostKeys({
      ownerId: "user-1",
      host: "git.example.com",
      port: 22,
    });
    expect(result).toEqual({
      keys: [{ keyType: "ssh-rsa", publicKey: strong }],
      weakSkipped: 1,
    });
  });

  it("pages past any number of legacy weak keys to a stronger key confirmed after them", async () => {
    const weak = rsaPublicBlob(1024);
    const strong = rsaPublicBlob(2048);
    const weakPage = Array.from({ length: 100 }, (_, index) => ({
      id: `w${String(index).padStart(3, "0")}`,
      keyType: "ssh-rsa",
      publicKey: weak,
    }));
    db.knownHost.findMany
      .mockResolvedValueOnce(weakPage)
      .mockResolvedValueOnce([{ id: "x001", keyType: "ssh-rsa", publicKey: strong }]);
    const result = await knownHosts.trustedHostKeys({
      ownerId: "user-1",
      host: "git.example.com",
      port: 22,
    });
    expect(result).toEqual({ keys: [{ keyType: "ssh-rsa", publicKey: strong }], weakSkipped: 100 });
    expect(db.knownHost.findMany).toHaveBeenCalledTimes(2);
    expect(db.knownHost.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { ownerId: "user-1", host: "git.example.com", port: 22, id: { gt: "w099" } },
        orderBy: { id: "asc" },
        take: 100,
      }),
    );
  });

  it("stops reading once it has 20 usable keys", async () => {
    const strong = rsaPublicBlob(2048);
    db.knownHost.findMany.mockResolvedValueOnce(
      Array.from({ length: 100 }, (_, index) => ({
        id: `s${String(index).padStart(3, "0")}`,
        keyType: "ssh-rsa",
        publicKey: strong,
      })),
    );
    const result = await knownHosts.trustedHostKeys({
      ownerId: "user-1",
      host: "git.example.com",
      port: 22,
    });
    expect(result.keys).toHaveLength(20);
    expect(db.knownHost.findMany).toHaveBeenCalledOnce();
  });

  it("reports no usable keys when every confirmed key is weak", async () => {
    db.knownHost.findMany.mockResolvedValue([
      { keyType: "ssh-rsa", publicKey: rsaPublicBlob(1024) },
    ]);
    const result = await knownHosts.trustedHostKeys({
      ownerId: "user-1",
      host: "git.example.com",
      port: 22,
    });
    expect(result).toEqual({ keys: [], weakSkipped: 1 });
  });
});

describe("scanKnownHost", () => {
  it("returns pinned keys without connecting", async () => {
    const scan = vi.fn();
    const result = await knownHosts.scanKnownHost({ host: "github.com" }, { scan });
    expect(result.pinned).toBe(true);
    expect(scan).not.toHaveBeenCalled();
  });

  it("scans the checked address, not the name", async () => {
    const scan = vi.fn(async () => [scanned]);
    const result = await knownHosts.scanKnownHost(
      { host: "Git.Example.com", port: 2222 },
      { resolver: async () => ["140.82.112.9"], scan },
    );
    expect(scan).toHaveBeenCalledWith("140.82.112.9", 2222);
    expect(result).toEqual({ host: "git.example.com", port: 2222, pinned: false, keys: [scanned] });
  });

  it.each([
    [{ host: "localhost" }, "PRIVATE_ADDRESS"],
    [{ host: "10.0.0.1" }, "PRIVATE_ADDRESS"],
    [{ host: "0:0:0:0:0:0:0:1", port: 6379 }, "PRIVATE_ADDRESS"],
    [{ host: "[0::1]" }, "PRIVATE_ADDRESS"],
    [{ host: "0:0:0:0:0:ffff:a9fe:a9fe" }, "PRIVATE_ADDRESS"],
    [{ host: "-oProxyCommand=x" }, "INVALID_HOST"],
    [{ host: "git.example.com", port: 0 }, "INVALID_HOST"],
  ])("refuses %j", async (input, code) => {
    const scan = vi.fn();
    await expect(
      knownHosts.scanKnownHost(input, { resolver: async () => ["140.82.112.9"], scan }),
    ).rejects.toMatchObject({ code });
    expect(scan).not.toHaveBeenCalled();
  });

  it("canonicalizes an IPv6 literal before scanning it", async () => {
    const scan = vi.fn(async () => [scanned]);
    const result = await knownHosts.scanKnownHost(
      { host: "2606:4700:0:0:0:0:0:0001" },
      { resolver: async () => [], scan },
    );
    expect(result.host).toBe("2606:4700::1");
    expect(scan).toHaveBeenCalledWith("2606:4700::1", 22);
  });

  it("refuses a name that resolves privately", async () => {
    const scan = vi.fn();
    await expect(
      knownHosts.scanKnownHost(
        { host: "internal.example.com" },
        { resolver: async () => ["192.168.1.2"], scan },
      ),
    ).rejects.toMatchObject({ code: "PRIVATE_ADDRESS" });
    expect(scan).not.toHaveBeenCalled();
  });

  it("reports a host that offered no keys", async () => {
    await expect(
      knownHosts.scanKnownHost(
        { host: "git.example.com" },
        { resolver: async () => ["140.82.112.9"], scan: async () => [] },
      ),
    ).rejects.toMatchObject({ code: "HOST_SCAN_FAILED" });
  });

  it("never offers RSA host keys under 2048 bits for confirmation", async () => {
    const weakBlob = rsaPublicBlob(1024);
    const weak = {
      keyType: "ssh-rsa" as const,
      publicKey: weakBlob,
      fingerprint: fingerprintOf(weakBlob),
    };
    const result = await knownHosts.scanKnownHost(
      { host: "git.example.com" },
      { resolver: async () => ["140.82.112.9"], scan: async () => [weak, scanned] },
    );
    expect(result.keys).toEqual([scanned]);
  });

  it("explains a host that offered only weak RSA host keys", async () => {
    const weakBlob = rsaPublicBlob(1024);
    const weak = {
      keyType: "ssh-rsa" as const,
      publicKey: weakBlob,
      fingerprint: fingerprintOf(weakBlob),
    };
    await expect(
      knownHosts.scanKnownHost(
        { host: "git.example.com", port: 2222 },
        { resolver: async () => ["140.82.112.9"], scan: async () => [weak] },
      ),
    ).rejects.toMatchObject({
      code: "HOST_KEY_WEAK_RSA",
      details: { host: "git.example.com", port: 2222 },
    });
  });
});

describe("confirmKnownHost", () => {
  it("validates the key and upserts it with a server-computed fingerprint", async () => {
    db.knownHost.upsert.mockResolvedValue({ id: "h1" });
    await knownHosts.confirmKnownHost({
      ownerId: "user-1",
      host: "Git.Example.com",
      keyType: "ssh-ed25519",
      publicKey: ED,
    });
    expect(db.knownHost.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          ownerId_host_port_fingerprint: {
            ownerId: "user-1",
            host: "git.example.com",
            port: 22,
            fingerprint: scanned.fingerprint,
          },
        },
        select: knownHosts.knownHostSelect,
      }),
    );
  });

  it("refuses a relabeled or garbage key", async () => {
    await expect(
      knownHosts.confirmKnownHost({
        ownerId: "user-1",
        host: "git.example.com",
        keyType: "ssh-rsa",
        publicKey: ED,
      }),
    ).rejects.toMatchObject({ code: "INVALID_HOST" });
    expect(db.knownHost.upsert).not.toHaveBeenCalled();
  });

  it("refuses an RSA host key under 2048 bits and stores nothing", async () => {
    await expect(
      knownHosts.confirmKnownHost({
        ownerId: "user-1",
        host: "git.example.com",
        keyType: "ssh-rsa",
        publicKey: rsaPublicBlob(1024),
      }),
    ).rejects.toMatchObject({ code: "HOST_KEY_WEAK_RSA" });
    expect(db.knownHost.upsert).not.toHaveBeenCalled();
  });

  it("accepts a 2048-bit RSA host key", async () => {
    db.knownHost.upsert.mockResolvedValue({ id: "h1" });
    await knownHosts.confirmKnownHost({
      ownerId: "user-1",
      host: "git.example.com",
      keyType: "ssh-rsa",
      publicKey: rsaPublicBlob(2048),
    });
    expect(db.knownHost.upsert).toHaveBeenCalledOnce();
  });
});

describe("deleteKnownHost", () => {
  it("is owner-scoped and NOT_FOUND on a miss", async () => {
    db.knownHost.deleteMany.mockResolvedValue({ count: 0 });
    await expect(knownHosts.deleteKnownHost({ ownerId: "user-1", id: "h1" })).rejects.toMatchObject(
      {
        code: "KNOWN_HOST_NOT_FOUND",
      },
    );
    expect(db.knownHost.deleteMany).toHaveBeenCalledWith({
      where: { id: "h1", ownerId: "user-1" },
    });
  });
});
