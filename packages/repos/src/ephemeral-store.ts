import { createHash, randomBytes } from "node:crypto";
import { readdir, rename, stat } from "node:fs/promises";
import path from "node:path";

import { downloadArchive, extractArchive, lockDownTree, unlockTree } from "./ephemeral-archive";
import {
  type EphemeralResolution,
  parseEphemeralGitUrl,
  parseEphemeralIdentifier,
  resolveEphemeralPackage,
} from "./ephemeral-registry";
import { isRepoError, RepoError } from "./errors";
import {
  GIT_NO_NETWORK_CONFIG,
  GitCommandError,
  type GitNetwork,
  type GitResult,
  type RunGitOptions,
  runGit,
} from "./git-exec";
import { withLock } from "./locks";
import { withGitNetwork } from "./network";
import { fetchNpmGitHead } from "./npm-registry";
import { ephemeralRoot, makeEphemeralStagingDir, removeInsideDataDir } from "./paths";
import { parseRemoteUrl } from "./remote-url";
import { isSafeRefName, versionTagCandidates } from "./resolve";
import { measureDirectory } from "./storage";

/**
 * Ephemeral sources for unindexed dependency queries (docs/product.md): a
 * package or public repository no Package row names is fetched into a
 * read-only directory under `<dataDir>/ephemeral/`, outside `repos/` and
 * `checkouts/` (so storage accounting and pruning never see it), explored, and
 * removed after a short TTL.
 *
 * - git: `init` + a shallow `fetch` of one commit-ish (no tags, no
 *   submodules), through the connect-time address check with the operator's
 *   internal-host allowlist OFF, symlinks checked out as plain files, fsck on
 *   transfer, bounded pack memory, and the file and ssh transports refused.
 *   A watchdog kills git once staging outgrows the transfer cap; the fetched
 *   tree's entry count and blob bytes are summed from `ls-tree` and refused
 *   past the source caps BEFORE `checkout` writes a file. `.git/` is removed
 *   afterwards.
 * - archive: a registry's own source tarball/zip, used when no public git
 *   URL works (./ephemeral-archive.ts).
 * - cache: one entry per (source, version/ref), single-flight under a lock,
 *   refcounted (a held entry is never pruned), at most 16 entries and
 *   500 MiB. A miss reserves a slot and the source cap globally before any
 *   work; idle entries are evicted least-recently-used first, and taken out
 *   of the cache synchronously before their directories are deleted.
 */

export interface AcquireEphemeralSourceInput {
  identifier?: string;
  gitUrl?: string;
  version?: string;
  ref?: string;
  ttlMs: number;
  signal?: AbortSignal;
}

export interface AcquiredEphemeralSource {
  /** Normalized identifier label stored on Conversation.packageIdentifier. */
  packageIdentifier: string;
  /** Read-only root directory under `<dataDir>/ephemeral/` (stripped of `.git/`). */
  dir: string;
  /** Monorepo subdirectory relative to `dir`, if any. */
  subdirectory: string | null;
  /** Resolved 40-char commit SHA or archive SHA-256 prefix. */
  commitSha: string;
  /** Human-readable provenance, e.g. `ephemeral:tag:v1.2.3`, `ephemeral:ref:main`, `ephemeral:tarball:1.2.3`. */
  resolvedFrom: string;
  /** Decrements refcount and schedules TTL prune (or prunes immediately when ttlMs === 0). */
  release: () => Promise<void>;
}

const MAX_SOURCE_BYTES = 100 * 1024 * 1024;
const MAX_SOURCE_ENTRIES = 50_000;
const MAX_CACHE_ENTRIES = 16;
const MAX_CACHE_BYTES = 500 * 1024 * 1024;
/** Staging while git transfers objects (only `.git/` exists yet). */
const MAX_TRANSFER_BYTES = 128 * 1024 * 1024;
/** Staging once checked out: the transferred objects plus the working tree. */
const MAX_CLONE_BYTES = MAX_TRANSFER_BYTES + MAX_SOURCE_BYTES;
/** How often the staging directory is measured while git runs. */
const WATCHDOG_INTERVAL_MS = 250;
/**
 * `ls-tree` output cap. A listing past it has far more (or far longer) paths
 * than {@link MAX_SOURCE_ENTRIES} admits, so it is reported as too large.
 */
const MAX_LS_TREE_OUTPUT_BYTES = 32 * 1024 * 1024;
/** Aggregate RSS cap across git + children (also sets an inherited RLIMIT_AS ceiling on Linux). */
const MAX_GIT_MEMORY_BYTES = 512 * 1024 * 1024;
const CLONE_TIMEOUT_MS = 120_000;
const LS_REMOTE_TIMEOUT_MS = 30_000;

/**
 * Last value wins over GIT_HARDENING_CONFIG (core.symlinks, protocol.ssh).
 * Combined with `maxMemoryBytes` (OS `RLIMIT_AS` + process-group RSS cap), these
 * settings keep `fetch`/`index-pack` single-threaded and compact, and
 * `fetch.unpackLimit=1` keeps every fetched pack whole instead of exploding it
 * into loose objects (one file to measure, no inode blow-up).
 */
const EPHEMERAL_GIT_CONFIG: readonly string[] = [
  "core.hooksPath=/dev/null",
  "core.symlinks=false",
  "transfer.fsckObjects=true",
  "protocol.file.allow=never",
  "protocol.ssh.allow=never",
  "pack.windowMemory=64m",
  "pack.deltaCacheSize=16m",
  "pack.threads=1",
  "core.deltaBaseCacheLimit=16m",
  "core.bigFileThreshold=16m",
  "core.packedGitLimit=128m",
  "fetch.unpackLimit=1",
];

/** Local calls: no transport at all, plus the ephemeral settings. */
const LOCAL_NETWORK: GitNetwork = {
  config: [...GIT_NO_NETWORK_CONFIG, ...EPHEMERAL_GIT_CONFIG],
  env: {},
};

const FULL_SHA = /^[0-9a-f]{40}$/;

interface CacheEntry {
  key: string;
  dir: string;
  packageIdentifier: string;
  subdirectory: string | null;
  commitSha: string;
  resolvedFrom: string;
  bytes: number;
  refCount: number;
  lastUsed: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const cache = new Map<string, CacheEntry>();

function lockKey(key: string): string {
  return `ephemeral:${key}`;
}

interface Source {
  label: string;
  /** Cache key material: the normalized source plus the requested version/ref. */
  keyMaterial: string;
  /** Resolve git URL / archive (network for registry packages). */
  resolve: () => Promise<EphemeralResolution>;
}

function describeSource(input: AcquireEphemeralSourceInput): Source {
  if (input.version !== undefined && input.ref !== undefined) {
    throw new RepoError("INVALID_REF", "Pass either a version or a ref, not both.");
  }
  if (input.ref !== undefined && !isSafeRefName(input.ref.trim())) {
    throw new RepoError("INVALID_REF", "That ref is not a valid tag, branch or commit name.");
  }
  const parsedIdentifier = input.identifier ? parseEphemeralIdentifier(input.identifier) : null;
  const requested = `v=${input.version?.trim() ?? ""};r=${input.ref?.trim() ?? ""}`;
  if (input.gitUrl) {
    const { gitUrl, label } = parseEphemeralGitUrl(input.gitUrl);
    const name = parsedIdentifier?.name ?? gitUrl.split("/").at(-1) ?? "";
    const packageIdentifier = parsedIdentifier?.identifier ?? label;
    return {
      label: packageIdentifier,
      keyMaterial: `git=${gitUrl};${requested}`,
      resolve: async () => ({
        packageIdentifier,
        ecosystem: parsedIdentifier?.ecosystem ?? "git",
        name,
        gitUrl,
        subdirectory: null,
        version: input.version?.trim() ?? null,
        archive: null,
      }),
    };
  }
  if (!input.identifier || !parsedIdentifier) {
    throw new RepoError(
      "EPHEMERAL_SOURCE_NOT_FOUND",
      "Name a package as <ecosystem>:<name> or pass a public https:// git URL.",
    );
  }
  const identifier = parsedIdentifier.identifier;
  return {
    label: identifier,
    keyMaterial: `id=${identifier};${requested}`,
    resolve: () =>
      resolveEphemeralPackage({ identifier, version: input.version, signal: input.signal }),
  };
}

function cacheKey(material: string): string {
  return createHash("sha256").update(material).digest("hex").slice(0, 32);
}

/** A failed clone whose stderr says the ref or the repository is missing. */
function cloneMiss(error: unknown, ref: string | null): RepoError | null {
  if (!(error instanceof GitCommandError) || error.code !== "GIT_FAILED") return null;
  const stderr = error.stderr;
  if (ref && /remote branch .* not found|couldn't find remote ref|not our ref/i.test(stderr)) {
    return new RepoError("REF_NOT_FOUND", `No tag, branch or commit named ${ref}.`);
  }
  if (/repository not found|could not read username|returned error: 40[134]\b/i.test(stderr)) {
    return new RepoError(
      "EPHEMERAL_SOURCE_NOT_FOUND",
      "The git repository does not exist or is private.",
    );
  }
  return null;
}

function tooLarge(): RepoError {
  return new RepoError("EPHEMERAL_TOO_LARGE", "The source is larger than the ephemeral query cap.");
}

/** Whether `dir` holds more than `maxBytes` (or more entries than a source may). */
async function exceeds(dir: string, maxBytes: number): Promise<boolean> {
  const size = await measureDirectory(dir, { maxEntries: MAX_SOURCE_ENTRIES * 2 + 1 });
  return size.truncated || size.entries > MAX_SOURCE_ENTRIES * 2 || size.bytes > BigInt(maxBytes);
}

/**
 * Run git while a watchdog measures `staging` every {@link WATCHDOG_INTERVAL_MS}:
 * past `maxBytes` it aborts git (runGit SIGKILLs git's whole process group)
 * and the call fails EPHEMERAL_TOO_LARGE, so a hostile remote cannot fill the
 * disk before the size checks that follow a finished transfer.
 */
async function runGitWatched(
  args: readonly string[],
  options: RunGitOptions,
  staging: string,
  maxBytes: number,
): Promise<GitResult> {
  const watchdog = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, watchdog.signal])
    : watchdog.signal;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = () => {
    timer = setTimeout(() => {
      exceeds(staging, maxBytes).then(
        (over) => {
          if (stopped) return;
          if (over) watchdog.abort(tooLarge());
          else tick();
        },
        () => {
          if (!stopped) tick();
        },
      );
    }, WATCHDOG_INTERVAL_MS);
    timer.unref?.();
  };
  tick();
  try {
    return await runGit(args, { ...options, maxMemoryBytes: MAX_GIT_MEMORY_BYTES, signal });
  } catch (error) {
    if (watchdog.signal.aborted) throw tooLarge();
    throw error;
  } finally {
    stopped = true;
    clearTimeout(timer);
  }
}

/**
 * Sum the blob sizes and count the entries of FETCH_HEAD's tree without
 * materializing it, and refuse it past the source caps: a checkout writes
 * only after this passes.
 */
async function checkFetchedTree(staging: string, signal: AbortSignal | undefined): Promise<void> {
  let stdout: string;
  try {
    ({ stdout } = await runGit(["ls-tree", "-r", "-l", "-z", "--full-tree", "FETCH_HEAD"], {
      network: LOCAL_NETWORK,
      signal,
      cwd: staging,
      maxMemoryBytes: MAX_GIT_MEMORY_BYTES,
      maxOutputBytes: MAX_LS_TREE_OUTPUT_BYTES,
    }));
  } catch (error) {
    if (error instanceof GitCommandError && /more output than allowed/.test(error.message)) {
      throw tooLarge();
    }
    throw error;
  }
  let entries = 0;
  let bytes = 0;
  for (const line of stdout.split("\0")) {
    if (line === "") continue;
    entries += 1;
    if (entries > MAX_SOURCE_ENTRIES) throw tooLarge();
    // <mode> SP <type> SP <object> SP+ <size> TAB <path>; size is "-" for gitlinks.
    const meta = line.slice(0, line.indexOf("\t"));
    const fields = meta.split(" ").filter((field) => field !== "");
    const size = fields[3];
    if (fields[1] !== "blob" || size === undefined || size === "-") continue;
    if (!/^\d+$/.test(size)) throw new RepoError("GIT_FAILED", "Could not read the fetched tree.");
    bytes += Number(size);
    if (bytes > MAX_SOURCE_BYTES) throw tooLarge();
  }
}

async function cloneInto(
  resolution: EphemeralResolution & { gitUrl: string },
  input: AcquireEphemeralSourceInput,
  staging: string,
): Promise<{ commitSha: string; resolvedFrom: string }> {
  const remote = parseRemoteUrl(resolution.gitUrl);
  if (remote.kind !== "https") {
    throw new RepoError("INVALID_REMOTE_URL", "Only public https:// git URLs are supported.");
  }
  const { signal } = input;
  const ref = input.ref?.trim() ?? null;
  const version = input.version?.trim() ?? null;
  return withGitNetwork(
    { remote, ownerId: null, sshKeyId: null, signal },
    async (connect) => {
      const network: GitNetwork = {
        config: [...connect.config, ...EPHEMERAL_GIT_CONFIG],
        env: connect.env,
      };
      const local = { network: LOCAL_NETWORK, signal, cwd: staging };
      /**
       * Fetch one commit-ish (branch, tag, SHA or HEAD) shallowly into an
       * empty repository, check its tree against the caps, and only then
       * check it out. Never a `git clone`: that would write the working tree
       * before anything could be measured.
       */
      const fetchAndCheckout = async (what: string) => {
        await runGit(["init", "--quiet", staging], {
          network: LOCAL_NETWORK,
          signal,
          maxMemoryBytes: MAX_GIT_MEMORY_BYTES,
        });
        await runGitWatched(
          [
            "fetch",
            "--depth=1",
            "--no-tags",
            "--no-recurse-submodules",
            "--",
            remote.remoteUrl,
            what,
          ],
          { network, signal, timeoutMs: CLONE_TIMEOUT_MS, cwd: staging },
          staging,
          MAX_TRANSFER_BYTES,
        );
        await checkFetchedTree(staging, signal);
        await runGitWatched(
          ["checkout", "--quiet", "--detach", "--force", "FETCH_HEAD"],
          local,
          staging,
          MAX_CLONE_BYTES,
        );
      };

      let resolvedFrom: string;
      try {
        if (ref && FULL_SHA.test(ref.toLowerCase())) {
          await fetchAndCheckout(ref.toLowerCase());
          resolvedFrom = "ephemeral:commit";
        } else if (ref) {
          await fetchAndCheckout(ref);
          resolvedFrom = `ephemeral:ref:${ref}`;
        } else if (version) {
          const { stdout } = await runGit(
            ["ls-remote", "--tags", "--refs", "--", remote.remoteUrl],
            {
              network,
              signal,
              timeoutMs: LS_REMOTE_TIMEOUT_MS,
              maxMemoryBytes: MAX_GIT_MEMORY_BYTES,
            },
          );
          const tags = new Set(
            stdout
              .split("\n")
              .map((line) => line.split("\t")[1]?.trim() ?? "")
              .filter((name) => name.startsWith("refs/tags/"))
              .map((name) => name.slice("refs/tags/".length)),
          );
          const tag = versionTagCandidates(
            { ecosystem: "GIT", name: resolution.name, tagPattern: null, defaultRef: null },
            version,
          ).find((candidate) => tags.has(candidate));
          if (tag) {
            await fetchAndCheckout(`refs/tags/${tag}`);
            resolvedFrom = `ephemeral:tag:${tag}`;
          } else {
            const gitHead =
              resolution.ecosystem === "npm"
                ? await fetchNpmGitHead(resolution.name, version)
                : null;
            if (!gitHead) {
              throw new RepoError("VERSION_NOT_FOUND", `No tag matches version ${version}.`);
            }
            await fetchAndCheckout(gitHead);
            resolvedFrom = `ephemeral:npm-gitHead:${version}`;
          }
        } else {
          await fetchAndCheckout("HEAD");
          resolvedFrom = "ephemeral:default-branch";
        }
      } catch (error) {
        throw cloneMiss(error, ref) ?? error;
      }
      const { stdout } = await runGit(["rev-parse", "--verify", "HEAD^{commit}"], {
        ...local,
        maxMemoryBytes: MAX_GIT_MEMORY_BYTES,
      });
      const commitSha = stdout.trim();
      if (!FULL_SHA.test(commitSha)) throw new RepoError("GIT_FAILED", "Could not read HEAD.");
      return { commitSha, resolvedFrom };
    },
    { allowInternalAllowlist: false },
  );
}

async function materialize(
  resolution: EphemeralResolution,
  input: AcquireEphemeralSourceInput,
  staging: string,
): Promise<{ commitSha: string; resolvedFrom: string }> {
  if (resolution.gitUrl) {
    try {
      const cloned = await cloneInto({ ...resolution, gitUrl: resolution.gitUrl }, input, staging);
      // Objects plus working tree, then the working tree alone (checkSize).
      if (await exceeds(staging, MAX_CLONE_BYTES)) throw tooLarge();
      await removeInsideDataDir(path.join(staging, ".git"));
      return cloned;
    } catch (error) {
      input.signal?.throwIfAborted();
      // A registry archive is a fallback for a version, never for a named ref.
      if (!resolution.archive || input.ref !== undefined) throw error;
      if (isRepoError(error) && error.code === "EPHEMERAL_TOO_LARGE") throw error;
      await unlockTree(staging);
      for (const entry of await readdir(staging)) {
        await removeInsideDataDir(path.join(staging, entry));
      }
    }
  }
  if (!resolution.archive || input.ref !== undefined) {
    throw new RepoError(
      "EPHEMERAL_SOURCE_NOT_FOUND",
      `No public git repository or source archive found for ${resolution.packageIdentifier}.`,
    );
  }
  const data = await downloadArchive(resolution.archive.url, { signal: input.signal });
  await extractArchive(data, resolution.archive.kind, staging);
  return {
    commitSha: createHash("sha256").update(data).digest("hex").slice(0, 40),
    resolvedFrom: `ephemeral:tarball:${resolution.version ?? "latest"}`,
  };
}

async function checkSize(dir: string): Promise<number> {
  const size = await measureDirectory(dir, { maxEntries: MAX_SOURCE_ENTRIES + 1 });
  if (
    size.truncated ||
    size.entries > MAX_SOURCE_ENTRIES ||
    size.bytes > BigInt(MAX_SOURCE_BYTES)
  ) {
    throw tooLarge();
  }
  return Number(size.bytes);
}

async function removeDir(dir: string): Promise<void> {
  await unlockTree(dir);
  await removeInsideDataDir(dir);
}

async function pruneEntry(entry: CacheEntry): Promise<void> {
  detach(entry);
  try {
    await removeDir(entry.dir);
  } catch (error) {
    console.warn("[repos] could not remove an ephemeral source", error);
  }
}

/**
 * Global capacity accounting, across every key (the per-key lock only
 * single-flights one source). A cache miss reserves one entry slot and the
 * largest size a source may reach BEFORE it clones, downloads or extracts
 * anything, so concurrent misses for distinct keys can never together
 * overshoot {@link MAX_CACHE_ENTRIES} / {@link MAX_CACHE_BYTES}. On insert the
 * reservation becomes the entry's actual size; on failure it is returned.
 */
let reservedEntries = 0;
let reservedBytes = 0;

function cachedBytes(): number {
  let total = 0;
  for (const entry of cache.values()) total += entry.bytes;
  return total;
}

/** Take `entry` out of the cache now (no `await`): nobody can acquire it afterwards. */
function detach(entry: CacheEntry): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
  if (cache.get(entry.key) === entry) cache.delete(entry.key);
}

interface Reservation {
  /** Idle entries evicted to make room; their directories still need removing. */
  victims: CacheEntry[];
  /** Turn the reservation into `entry` (synchronous). */
  commit: (entry: CacheEntry) => void;
  /** Return an unused reservation; a no-op after commit or a first release. */
  release: () => void;
}

/**
 * Reserve room for one more source, synchronously: pick idle (refCount 0)
 * victims, least recently used first, and take them out of the cache in the
 * same synchronous step, so no concurrent acquire can hand out a directory
 * that is about to be deleted. Throws REPOSITORY_BUSY (evicting nothing)
 * when held entries and in-flight reservations leave no room.
 */
function reserveCapacity(): Reservation {
  const idle = [...cache.values()]
    .filter((entry) => entry.refCount === 0)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  const victims: CacheEntry[] = [];
  let entries = cache.size + reservedEntries;
  let bytes = cachedBytes() + reservedBytes;
  while (entries + 1 > MAX_CACHE_ENTRIES || bytes + MAX_SOURCE_BYTES > MAX_CACHE_BYTES) {
    const victim = idle.shift();
    if (!victim) {
      throw new RepoError(
        "REPOSITORY_BUSY",
        "Too many ephemeral queries are running; retry when one finishes.",
      );
    }
    victims.push(victim);
    entries -= 1;
    bytes -= victim.bytes;
  }
  for (const victim of victims) detach(victim);
  reservedEntries += 1;
  reservedBytes += MAX_SOURCE_BYTES;
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    reservedEntries -= 1;
    reservedBytes -= MAX_SOURCE_BYTES;
  };
  return {
    victims,
    commit: (entry) => {
      release();
      cache.set(entry.key, entry);
    },
    release,
  };
}

function handleFor(entry: CacheEntry, ttlMs: number): AcquiredEphemeralSource {
  let released = false;
  return {
    packageIdentifier: entry.packageIdentifier,
    dir: entry.dir,
    subdirectory: entry.subdirectory,
    commitSha: entry.commitSha,
    resolvedFrom: entry.resolvedFrom,
    release: async () => {
      if (released) return;
      released = true;
      entry.refCount -= 1;
      entry.lastUsed = Date.now();
      if (entry.refCount > 0 || cache.get(entry.key) !== entry) return;
      const prune = () =>
        withLock(lockKey(entry.key), async () => {
          if (entry.refCount === 0 && cache.get(entry.key) === entry) await pruneEntry(entry);
        });
      if (ttlMs <= 0) {
        await prune();
        return;
      }
      entry.timer = setTimeout(() => {
        entry.timer = null;
        void prune().catch((error: unknown) => {
          console.warn("[repos] could not prune an ephemeral source", error);
        });
      }, ttlMs);
      entry.timer.unref();
    },
  };
}

/**
 * Fetch (or reuse) a read-only copy of an unindexed package or public
 * repository. The caller must `release()` the handle when done.
 */
export async function acquireEphemeralSource(
  input: AcquireEphemeralSourceInput,
): Promise<AcquiredEphemeralSource> {
  input.signal?.throwIfAborted();
  const source = describeSource(input);
  const key = cacheKey(source.keyMaterial);
  return withLock(
    lockKey(key),
    async () => {
      const hit = cache.get(key);
      if (hit) {
        const present = await stat(hit.dir).then(
          (s) => s.isDirectory(),
          () => false,
        );
        // An eviction may have taken it while we looked.
        if (present && cache.get(key) === hit) {
          if (hit.timer) clearTimeout(hit.timer);
          hit.timer = null;
          hit.refCount += 1;
          hit.lastUsed = Date.now();
          return handleFor(hit, input.ttlMs);
        }
        if (cache.get(key) === hit) cache.delete(key);
      }

      // Claimed before any network or disk work and released on every path.
      const reservation = reserveCapacity();
      let staging: string | null = null;
      try {
        for (const victim of reservation.victims) await pruneEntry(victim);
        const resolution = await source.resolve();
        staging = await makeEphemeralStagingDir();
        const { commitSha, resolvedFrom } = await materialize(resolution, input, staging);
        const bytes = await checkSize(staging);
        await lockDownTree(staging);
        const dir = path.join(ephemeralRoot(), `${key}-${randomBytes(4).toString("hex")}`);
        await rename(staging, dir);
        staging = dir;
        const subdirectory =
          resolution.subdirectory &&
          (await stat(path.join(dir, resolution.subdirectory)).then(
            (s) => s.isDirectory(),
            () => false,
          ))
            ? resolution.subdirectory
            : null;
        input.signal?.throwIfAborted();
        const entry: CacheEntry = {
          key,
          dir,
          packageIdentifier: resolution.packageIdentifier,
          subdirectory,
          commitSha,
          resolvedFrom,
          bytes,
          refCount: 1,
          lastUsed: Date.now(),
          timer: null,
        };
        reservation.commit(entry);
        return handleFor(entry, input.ttlMs);
      } catch (error) {
        if (staging) await removeDir(staging).catch(() => {});
        throw error;
      } finally {
        reservation.release();
      }
    },
    input.signal,
  );
}

/** Remove every ephemeral directory the cache does not hold (boot: all of them). */
export async function sweepEphemeralDir(): Promise<void> {
  let names: string[];
  try {
    names = await readdir(ephemeralRoot());
  } catch {
    return;
  }
  const held = new Set([...cache.values()].map((entry) => path.basename(entry.dir)));
  for (const name of names) {
    if (held.has(name)) continue;
    try {
      await removeDir(path.join(ephemeralRoot(), name));
    } catch (error) {
      console.warn(`[repos] could not remove ephemeral entry ${name}`, error);
    }
  }
}

/** Drop every cached source (shutdown). Held handles' later `release()` is a no-op. */
export async function clearEphemeralCache(): Promise<void> {
  const entries = [...cache.values()];
  cache.clear();
  for (const entry of entries) await pruneEntry(entry);
}
