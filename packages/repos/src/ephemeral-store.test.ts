import { mkdir, mkdtemp, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  dataDir: "",
  allowlist: [] as string[],
  addresses: ["140.82.112.3"],
  bigClone: false,
  /** `ls-tree -r -l -z` output; null: one small blob. */
  lsTree: null as string | null,
  /** Bytes the fake fetch writes into .git (sparse). */
  packBytes: 1024,
  /** Make fetch hang until aborted (watchdog test). */
  fetchHangs: false,
  /** Delay before fetch returns, to overlap concurrent acquires. */
  fetchDelayMs: 0,
  fetchFails: false,
  /** Extra sparse bytes `checkout` writes (cache-byte pressure without disk). */
  checkoutBytes: 0,
  fetchesInFlight: 0,
  maxFetchesInFlight: 0,
}));
vi.mock("./config", () => ({
  dataDir: () => state.dataDir,
  gitHostAllowlist: () => state.allowlist,
}));
vi.mock("./known-hosts", () => ({ trustedHostKeys: vi.fn() }));
vi.mock("./ssh-keys", () => ({ loadSshPrivateKey: vi.fn() }));
vi.mock("./address-policy", async (importOriginal) => {
  const original = await importOriginal<typeof import("./address-policy")>();
  return {
    ...original,
    resolvePublicAddress: (
      host: string,
      _resolver: unknown,
      options: Parameters<typeof original.resolvePublicAddress>[2],
    ) => original.resolvePublicAddress(host, async () => state.addresses, options),
  };
});

// Archive downloads go through the injected-fetch seam (the stubbed global
// fetch), still behind the mocked address check, never a real socket.
vi.mock("./ephemeral-archive", async (importOriginal) => {
  const original = await importOriginal<typeof import("./ephemeral-archive")>();
  return {
    ...original,
    downloadArchive: (url: string, options: Parameters<typeof original.downloadArchive>[1]) =>
      original.downloadArchive(url, { ...options, fetch: (...args) => globalThis.fetch(...args) }),
  };
});

const SHA = "a".repeat(40);
const runGit = vi.hoisted(() => vi.fn());
vi.mock("./git-exec", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./git-exec")>()),
  runGit,
}));

const { acquireEphemeralSource, clearEphemeralCache, sweepEphemeralDir } = await import(
  "./ephemeral-store"
);
const { ephemeralRoot } = await import("./paths");
const { lockDownTree } = await import("./ephemeral-archive");

type GitOptions = {
  cwd?: string;
  network?: { config: readonly string[] };
  signal?: AbortSignal;
  maxOutputBytes?: number;
};

function abortError() {
  return Object.assign(new Error("git fetch was aborted."), { code: "GIT_FAILED" });
}

/**
 * A fake git: `init` makes `.git/`, `fetch` writes a pack, `ls-tree` lists
 * the fetched tree, `checkout` writes the working tree.
 */
async function fakeGit(args: readonly string[], options: GitOptions = {}) {
  const command = args[0];
  if (command === "init") {
    await mkdir(path.join(args.at(-1) ?? "", ".git"), { recursive: true });
  } else if (command === "fetch") {
    state.fetchesInFlight += 1;
    state.maxFetchesInFlight = Math.max(state.maxFetchesInFlight, state.fetchesInFlight);
    try {
      const pack = path.join(options.cwd ?? "", ".git", "objects", "pack", "pack-1.pack");
      await mkdir(path.dirname(pack), { recursive: true });
      await writeFile(pack, "");
      await truncate(pack, state.packBytes);
      if (state.fetchHangs) {
        await new Promise<never>((_resolve, reject) => {
          const signal = options.signal;
          if (signal?.aborted) reject(abortError());
          signal?.addEventListener("abort", () => reject(abortError()), { once: true });
        });
      }
      if (state.fetchDelayMs > 0) await new Promise((r) => setTimeout(r, state.fetchDelayMs));
      if (state.fetchFails) {
        throw Object.assign(new Error("git fetch failed: network"), { code: "GIT_FAILED" });
      }
    } finally {
      state.fetchesInFlight -= 1;
    }
  } else if (command === "ls-tree") {
    return {
      stdout: state.lsTree ?? `100644 blob ${"d".repeat(40)}      11\tsrc/index.ts\0`,
      stderr: "",
      exitCode: 0,
    };
  } else if (command === "checkout") {
    const target = options.cwd ?? "";
    await mkdir(path.join(target, "src"), { recursive: true });
    await writeFile(path.join(target, "src", "index.ts"), "export {};\n");
    if (state.checkoutBytes > 0) {
      await writeFile(path.join(target, "pad.bin"), "");
      await truncate(path.join(target, "pad.bin"), state.checkoutBytes);
    }
    if (state.bigClone) {
      await writeFile(path.join(target, "big.bin"), "");
      await truncate(path.join(target, "big.bin"), 101 * 1024 * 1024);
    }
  } else if (command === "rev-parse") {
    return { stdout: `${SHA}\n`, stderr: "", exitCode: 0 };
  } else if (command === "ls-remote") {
    return { stdout: `${"b".repeat(40)}\trefs/tags/v1.2.3\n`, stderr: "", exitCode: 0 };
  }
  return { stdout: "", stderr: "", exitCode: 0 };
}

beforeAll(async () => {
  state.dataDir = await mkdtemp(path.join(tmpdir(), "cockpit-context-ephemeral-"));
});
afterAll(async () => {
  await rm(state.dataDir, { recursive: true, force: true });
});
beforeEach(() => {
  vi.clearAllMocks();
  runGit.mockImplementation(fakeGit);
  state.allowlist = [];
  state.addresses = ["140.82.112.3"];
  state.bigClone = false;
  state.lsTree = null;
  state.packBytes = 1024;
  state.fetchHangs = false;
  state.fetchDelayMs = 0;
  state.fetchFails = false;
  state.checkoutBytes = 0;
  state.fetchesInFlight = 0;
  state.maxFetchesInFlight = 0;
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await clearEphemeralCache();
});

function calls(command: string) {
  return runGit.mock.calls.filter(([args]) => args[0] === command);
}

describe("acquireEphemeralSource (git)", () => {
  it("fetches shallowly with hardened flags, strips .git and locks the tree read-only", async () => {
    const source = await acquireEphemeralSource({
      gitUrl: "https://github.com/owner/repo",
      ttlMs: 0,
    });
    expect(source).toMatchObject({
      packageIdentifier: "git:github.com/owner/repo",
      commitSha: SHA,
      resolvedFrom: "ephemeral:default-branch",
      subdirectory: null,
    });
    expect(source.dir.startsWith(`${ephemeralRoot()}${path.sep}`)).toBe(true);

    expect(calls("clone")).toHaveLength(0);
    const [[args, options]] = calls("fetch") as [[string[], GitOptions]];
    expect(args).toEqual(
      expect.arrayContaining(["--depth=1", "--no-tags", "--no-recurse-submodules", "HEAD"]),
    );
    expect(options.network?.config).toEqual(
      expect.arrayContaining([
        "http.curloptResolve=github.com:443:140.82.112.3",
        "core.hooksPath=/dev/null",
        "core.symlinks=false",
        "transfer.fsckObjects=true",
        "protocol.file.allow=never",
        "protocol.ssh.allow=never",
        "pack.windowMemory=64m",
        "core.packedGitLimit=128m",
        "fetch.unpackLimit=1",
      ]),
    );
    // The tree is measured from the fetched objects, then checked out.
    const order = runGit.mock.calls.map(([callArgs]) => callArgs[0]);
    expect(order.indexOf("ls-tree")).toBeGreaterThan(order.indexOf("fetch"));
    expect(order.indexOf("checkout")).toBeGreaterThan(order.indexOf("ls-tree"));
    // Later -c values win over GIT_HARDENING_CONFIG's core.symlinks=true.
    const config = options.network?.config ?? [];
    expect(config.lastIndexOf("core.symlinks=false")).toBeGreaterThan(-1);

    expect(await readdir(source.dir)).toEqual(["src"]);
    expect((await stat(source.dir)).mode & 0o777).toBe(0o555);
    expect((await stat(path.join(source.dir, "src", "index.ts"))).mode & 0o777).toBe(0o444);

    await source.release();
    await expect(stat(source.dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("resolves a version to a tag through ls-remote", async () => {
    const source = await acquireEphemeralSource({
      identifier: "git:owner/repo",
      version: "1.2.3",
      ttlMs: 0,
    });
    expect(source.resolvedFrom).toBe("ephemeral:tag:v1.2.3");
    expect(calls("fetch")[0]?.[0]).toEqual(expect.arrayContaining(["refs/tags/v1.2.3"]));
    await source.release();
  });

  it("fetches a full commit SHA ref directly", async () => {
    const source = await acquireEphemeralSource({
      gitUrl: "https://github.com/owner/repo",
      ref: "c".repeat(40),
      ttlMs: 0,
    });
    expect(source.resolvedFrom).toBe("ephemeral:commit");
    expect(calls("fetch")[0]?.[0]).toEqual(expect.arrayContaining(["--depth=1", "c".repeat(40)]));
    await source.release();
  });

  it("refuses an allowlisted internal host (the allowlist never applies)", async () => {
    state.allowlist = ["git.internal.example"];
    state.addresses = ["10.0.0.5"];
    await expect(
      acquireEphemeralSource({ gitUrl: "https://git.internal.example/a/b", ttlMs: 0 }),
    ).rejects.toMatchObject({ code: "PRIVATE_ADDRESS" });
    expect(runGit).not.toHaveBeenCalled();
  });

  it("refuses ssh URLs and version+ref together", async () => {
    await expect(
      acquireEphemeralSource({ gitUrl: "git@github.com:o/r.git", ttlMs: 0 }),
    ).rejects.toMatchObject({ code: "INVALID_REMOTE_URL" });
    await expect(
      acquireEphemeralSource({ identifier: "git:o/r", version: "1", ref: "main", ttlMs: 0 }),
    ).rejects.toMatchObject({ code: "INVALID_REF" });
  });

  it("refuses a source over 100 MiB and leaves nothing behind", async () => {
    state.bigClone = true;
    await expect(
      acquireEphemeralSource({ gitUrl: "https://github.com/owner/big", ttlMs: 0 }),
    ).rejects.toMatchObject({ code: "EPHEMERAL_TOO_LARGE" });
    expect(await readdir(ephemeralRoot())).toEqual([]);
  });

  it("refuses an oversized tree from ls-tree before checking anything out", async () => {
    state.lsTree = [
      `100644 blob ${"d".repeat(40)} ${60 * 1024 * 1024}\ta.bin\0`,
      `100644 blob ${"e".repeat(40)} ${60 * 1024 * 1024}\tb.bin\0`,
    ].join("");
    await expect(
      acquireEphemeralSource({ gitUrl: "https://github.com/owner/huge", ttlMs: 0 }),
    ).rejects.toMatchObject({ code: "EPHEMERAL_TOO_LARGE" });
    expect(calls("ls-tree")).toHaveLength(1);
    expect(calls("checkout")).toHaveLength(0);
    expect(await readdir(ephemeralRoot())).toEqual([]);
  });

  it("refuses a tree with too many entries before checking anything out", async () => {
    state.lsTree = Array.from(
      { length: 50_001 },
      (_, i) => `100644 blob ${"d".repeat(40)}       1\tf${i}\0`,
    ).join("");
    await expect(
      acquireEphemeralSource({ gitUrl: "https://github.com/owner/many", ttlMs: 0 }),
    ).rejects.toMatchObject({ code: "EPHEMERAL_TOO_LARGE" });
    expect(calls("checkout")).toHaveLength(0);
  });

  it("counts gitlinks as entries but not bytes", async () => {
    state.lsTree = `160000 commit ${"d".repeat(40)}       -\tvendor/sub\x00100644 blob ${"e".repeat(40)}       3\ta\0`;
    const source = await acquireEphemeralSource({
      gitUrl: "https://github.com/owner/sub",
      ttlMs: 0,
    });
    expect(calls("checkout")).toHaveLength(1);
    await source.release();
  });

  it("kills a fetch whose objects outgrow the transfer cap while it runs", async () => {
    state.packBytes = 200 * 1024 * 1024;
    state.fetchHangs = true;
    const started = Date.now();
    await expect(
      acquireEphemeralSource({ gitUrl: "https://github.com/owner/bomb", ttlMs: 0 }),
    ).rejects.toMatchObject({ code: "EPHEMERAL_TOO_LARGE" });
    expect(Date.now() - started).toBeLessThan(5_000);
    const [[, options]] = calls("fetch") as [[string[], GitOptions]];
    expect(options.signal?.aborted).toBe(true);
    expect(calls("ls-tree")).toHaveLength(0);
    expect(calls("checkout")).toHaveLength(0);
    expect(await readdir(ephemeralRoot())).toEqual([]);
  });
});

describe("ephemeral cache", () => {
  it("dedupes concurrent acquires and prunes only when the last holder releases", async () => {
    const input = { gitUrl: "https://github.com/owner/cached", ttlMs: 0 };
    const [a, b] = await Promise.all([
      acquireEphemeralSource(input),
      acquireEphemeralSource(input),
    ]);
    expect(calls("fetch")).toHaveLength(1);
    expect(a.dir).toBe(b.dir);
    await a.release();
    await a.release();
    expect((await stat(b.dir)).isDirectory()).toBe(true);
    await b.release();
    await expect(stat(b.dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps a released entry for its TTL and reuses it", async () => {
    const input = { gitUrl: "https://github.com/owner/ttl", ttlMs: 60_000 };
    const first = await acquireEphemeralSource(input);
    await first.release();
    const second = await acquireEphemeralSource({ ...input, ttlMs: 30 });
    expect(second.dir).toBe(first.dir);
    expect(calls("fetch")).toHaveLength(1);
    await second.release();
    await vi.waitFor(() => expect(stat(second.dir)).rejects.toMatchObject({ code: "ENOENT" }));
  });

  it("never lets concurrent misses for distinct keys overshoot the entry or byte cap", async () => {
    state.fetchDelayMs = 50;
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        acquireEphemeralSource({ gitUrl: `https://github.com/owner/distinct-${i}`, ttlMs: 60_000 }),
      ),
    );
    const held = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const refused = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    // 500 MiB / 100 MiB per in-flight reservation.
    expect(state.maxFetchesInFlight).toBeLessThanOrEqual(5);
    expect(held.length).toBeGreaterThan(0);
    expect(held.length).toBeLessThanOrEqual(16);
    for (const reason of refused) expect(reason).toMatchObject({ code: "REPOSITORY_BUSY" });
    for (const source of held) expect((await stat(source.dir)).isDirectory()).toBe(true);
    await Promise.all(held.map((source) => source.release()));
  });

  it("holds at most 16 entries and refuses a 17th while all are held", async () => {
    const held = [];
    for (let i = 0; i < 16; i += 1) {
      held.push(
        await acquireEphemeralSource({ gitUrl: `https://github.com/owner/held-${i}`, ttlMs: 0 }),
      );
    }
    await expect(
      acquireEphemeralSource({ gitUrl: "https://github.com/owner/held-16", ttlMs: 0 }),
    ).rejects.toMatchObject({ code: "REPOSITORY_BUSY" });
    expect(calls("fetch")).toHaveLength(16);
    await Promise.all(held.map((source) => source.release()));
  });

  it("returns the reservation when a fetch fails", async () => {
    state.fetchFails = true;
    for (let i = 0; i < 20; i += 1) {
      await expect(
        acquireEphemeralSource({ gitUrl: `https://github.com/owner/fail-${i}`, ttlMs: 0 }),
      ).rejects.toBeTruthy();
    }
    state.fetchFails = false;
    const held = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        acquireEphemeralSource({ gitUrl: `https://github.com/owner/after-${i}`, ttlMs: 0 }),
      ),
    );
    expect(held).toHaveLength(5);
    await Promise.all(held.map((source) => source.release()));
  });

  it("never hands out an entry an eviction is deleting", async () => {
    // Fill the cache with 16 idle entries; the oldest is the eviction victim.
    const idle = [];
    for (let i = 0; i < 16; i += 1) {
      const source = await acquireEphemeralSource({
        gitUrl: `https://github.com/owner/idle-${i}`,
        ttlMs: 60_000,
      });
      await source.release();
      idle.push(source);
      await new Promise((r) => setTimeout(r, 2));
    }
    const victimInput = { gitUrl: "https://github.com/owner/idle-0", ttlMs: 60_000 };
    // A hit on the victim races a miss that must evict it.
    const [hit, miss] = await Promise.all([
      acquireEphemeralSource(victimInput),
      acquireEphemeralSource({ gitUrl: "https://github.com/owner/newcomer", ttlMs: 60_000 }),
    ]);
    expect((await stat(hit.dir)).isDirectory()).toBe(true);
    expect((await stat(miss.dir)).isDirectory()).toBe(true);
    expect(await readdir(path.join(hit.dir, "src"))).toEqual(["index.ts"]);
    // The directory stays while it is held, even when more misses need room.
    const more = await acquireEphemeralSource({
      gitUrl: "https://github.com/owner/another",
      ttlMs: 60_000,
    });
    expect((await stat(hit.dir)).isDirectory()).toBe(true);
    const entries = (await readdir(ephemeralRoot())).filter((name) => !name.startsWith("."));
    expect(entries.length).toBeLessThanOrEqual(16);
    await Promise.all([hit.release(), miss.release(), more.release()]);
  });

  it("detaches every victim of one eviction before deleting any of them", async () => {
    // 10 idle entries of ~45 MiB: a 100 MiB reservation must evict the two oldest.
    state.checkoutBytes = 45 * 1024 * 1024;
    for (let i = 0; i < 10; i += 1) {
      const source = await acquireEphemeralSource({
        gitUrl: `https://github.com/owner/heavy-${i}`,
        ttlMs: 60_000,
      });
      await source.release();
      await new Promise((r) => setTimeout(r, 2));
    }
    state.checkoutBytes = 0;
    const [miss, secondVictim] = await Promise.all([
      acquireEphemeralSource({ gitUrl: "https://github.com/owner/heavy-new", ttlMs: 60_000 }),
      acquireEphemeralSource({ gitUrl: "https://github.com/owner/heavy-1", ttlMs: 60_000 }),
    ]);
    // Whichever won, the handed-out directory is whole and stays while held.
    await new Promise((r) => setTimeout(r, 50));
    for (const source of [miss, secondVictim]) {
      expect(await readdir(path.join(source.dir, "src"))).toEqual(["index.ts"]);
    }
    await Promise.all([miss.release(), secondVictim.release()]);
  });
});

describe("archive fallback", () => {
  it("extracts the registry tarball when no git repository is known", async () => {
    const header = Buffer.alloc(512);
    header.write("package/index.js", 0);
    header.write("00000000003\0", 124);
    header.write("0", 156);
    header.write("ustar\0", 257);
    const body = Buffer.alloc(512);
    body.write("x=1");
    const tarball = gzipSync(Buffer.concat([header, body, Buffer.alloc(1024)]));
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://registry.npmjs.org/nogit/latest") {
        return Response.json({
          name: "nogit",
          version: "1.0.0",
          dist: { tarball: "https://registry.npmjs.org/nogit/-/nogit-1.0.0.tgz" },
        });
      }
      if (url === "https://registry.npmjs.org/nogit/-/nogit-1.0.0.tgz")
        return new Response(tarball);
      return new Response("", { status: 404 });
    });
    vi.stubGlobal("fetch", fetch);
    const source = await acquireEphemeralSource({ identifier: "npm:nogit", ttlMs: 0 });
    expect(source.resolvedFrom).toBe("ephemeral:tarball:1.0.0");
    expect(source.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(await readdir(source.dir)).toEqual(["index.js"]);
    expect(runGit).not.toHaveBeenCalled();
    await source.release();
  });
});

describe("sweepEphemeralDir", () => {
  it("removes leftover read-only directories", async () => {
    const leftover = path.join(ephemeralRoot(), "stale-dir");
    await mkdir(path.join(leftover, "sub"), { recursive: true });
    await writeFile(path.join(leftover, "sub", "f"), "x");
    await lockDownTree(leftover);
    await sweepEphemeralDir();
    expect(await readdir(ephemeralRoot())).toEqual([]);
  });

  it("bounds memory on every ephemeral git invocation (config + OS memory cap)", async () => {
    const source = await acquireEphemeralSource({
      gitUrl: "https://github.com/owner/mem-bounded",
      ttlMs: 0,
    });
    const fetchCall = vi.mocked(runGit).mock.calls.find(([args]) => args[0] === "fetch");
    expect(fetchCall).toBeDefined();
    expect(fetchCall?.[1]?.maxMemoryBytes).toBe(512 * 1024 * 1024);
    expect(fetchCall?.[1]?.network?.config).toEqual(
      expect.arrayContaining([
        "pack.windowMemory=64m",
        "pack.deltaCacheSize=16m",
        "pack.threads=1",
        "core.deltaBaseCacheLimit=16m",
        "core.bigFileThreshold=16m",
        "core.packedGitLimit=128m",
        "fetch.unpackLimit=1",
      ]),
    );
    for (const [, opts] of vi.mocked(runGit).mock.calls) {
      expect(opts?.maxMemoryBytes).toBe(512 * 1024 * 1024);
    }
    await source.release();
  });
});
