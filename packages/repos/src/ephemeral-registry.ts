import { RepoError } from "./errors";
import { normalizePackageName } from "./package-names";
import {
  asRecord,
  asString,
  cleanSubdirectory,
  escapeGoModulePath,
  fetchJson,
  goModuleRepository,
  normalizeRepositoryUrl,
  parseCratesCrate,
  parseNpmManifest,
  parsePypiProject,
  type RegistryLookupDeps,
} from "./registry-lookup";
import { parseRemoteUrl } from "./remote-url";

/**
 * Source resolution for ephemeral (unindexed) dependency queries. Separate
 * from `package-names.ts`, whose `ECOSYSTEMS` mirror the stored Prisma enum:
 * an ephemeral query never creates a Package row, so it can name ecosystems
 * the catalog does not store.
 *
 * Outbound HTTP goes only to the fixed registry hosts below (never a
 * caller-named host), through `fetchJson`: 5 s timeout, no redirects, 10 MB
 * cap, our User-Agent. Names are validated before they reach a URL. An
 * archive URL a registry hands back is only kept when it is on a fixed
 * archive host ({@link ARCHIVE_HOSTS}).
 */

const EPHEMERAL_ECOSYSTEMS = [
  "npm",
  "pypi",
  "cargo",
  "go",
  "git",
  "rubygems",
  "packagist",
  "hex",
  "pub",
  "jsr",
  "maven",
  "nuget",
] as const;
export type EphemeralEcosystem = (typeof EPHEMERAL_ECOSYSTEMS)[number];

const RUBYGEMS_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const HEX_NAME = /^[a-z][a-z0-9_]{0,99}$/;
const PUB_NAME = /^[a-z_][a-z0-9_]{0,63}$/;
const JSR_NAME = /^@[a-z0-9][a-z0-9-]{0,99}\/[a-z0-9][a-z0-9-]{0,99}$/;
const MAVEN_PART = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,199}$/;
const NUGET_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,99}$/;

function isPackagistAlnum(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39);
}

/**
 * One Packagist name segment, in a single linear pass (no regex, so no
 * backtracking on adversarial input): `[a-z0-9]` runs joined by one `_`, `.`
 * or `-` separator, plus `--` in the package segment. No leading, trailing or
 * other consecutive separators.
 */
function isPackagistSegment(segment: string, allowDoubleDash: boolean): boolean {
  if (segment.length === 0) return false;
  let separatorRun = "";
  for (let index = 0; index < segment.length; index += 1) {
    if (isPackagistAlnum(segment.charCodeAt(index))) {
      separatorRun = "";
      continue;
    }
    const char = segment[index];
    if (char !== "_" && char !== "." && char !== "-") return false;
    if (index === 0) return false;
    if (separatorRun === "") separatorRun = char;
    else if (allowDoubleDash && separatorRun === "-" && char === "-") separatorRun = "--";
    else return false;
  }
  return separatorRun === "";
}

/** `vendor/package`, lowercase, at most 200 characters, validated in linear time. */
function isPackagistName(name: string): boolean {
  if (name.length > 200) return false;
  const segments = name.split("/");
  if (segments.length !== 2) return false;
  const [vendor = "", pkg = ""] = segments;
  return isPackagistSegment(vendor, false) && isPackagistSegment(pkg, true);
}

/** Validate and normalize a name for `ecosystem`, or null when it is not one. */
function normalizeEphemeralPackageName(ecosystem: EphemeralEcosystem, raw: string): string | null {
  const name = raw.trim();
  switch (ecosystem) {
    case "npm":
    case "pypi":
    case "cargo":
    case "go":
    case "git":
      return normalizePackageName(ecosystem, name);
    case "rubygems":
      return RUBYGEMS_NAME.test(name) && !name.includes("..") ? name : null;
    case "packagist": {
      const lower = name.toLowerCase();
      return isPackagistName(lower) ? lower : null;
    }
    case "hex":
      return HEX_NAME.test(name) ? name : null;
    case "pub":
      return PUB_NAME.test(name) ? name : null;
    case "jsr": {
      const lower = name.toLowerCase();
      return JSR_NAME.test(lower) ? lower : null;
    }
    case "maven": {
      const parts = name.split(":");
      if (parts.length !== 2) return null;
      return parts.every((part) => MAVEN_PART.test(part) && !part.includes(".."))
        ? parts.join(":")
        : null;
    }
    case "nuget":
      return NUGET_NAME.test(name) && !name.includes("..") ? name.toLowerCase() : null;
  }
}

function isEphemeralEcosystem(value: string): value is EphemeralEcosystem {
  return (EPHEMERAL_ECOSYSTEMS as readonly string[]).includes(value);
}

/** Split and validate `<ecosystem>:<name>`; the name may itself hold a colon (maven). */
export function parseEphemeralIdentifier(
  identifier: string,
): { ecosystem: EphemeralEcosystem; name: string; identifier: string } | null {
  const separator = identifier.indexOf(":");
  if (separator <= 0) return null;
  const ecosystem = identifier.slice(0, separator).trim().toLowerCase();
  if (!isEphemeralEcosystem(ecosystem)) return null;
  const name = normalizeEphemeralPackageName(ecosystem, identifier.slice(separator + 1));
  if (name === null) return null;
  return { ecosystem, name, identifier: `${ecosystem}:${name}` };
}

/** Hosts a registry-supplied archive URL may point at. */
const ARCHIVE_HOSTS = new Set([
  "registry.npmjs.org",
  "files.pythonhosted.org",
  "static.crates.io",
  "proxy.golang.org",
]);

export type ArchiveKind = "tgz" | "zip";

export interface EphemeralArchive {
  url: string;
  kind: ArchiveKind;
}

/** An archive URL we will download: https, a fixed host, no userinfo or port. */
export function safeArchiveUrl(raw: string | null, kind: ArchiveKind): EphemeralArchive | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (!ARCHIVE_HOSTS.has(url.hostname.toLowerCase())) return null;
  return { url: url.toString(), kind };
}

export interface EphemeralResolution {
  /** Normalized `<ecosystem>:<name>` label. */
  packageIdentifier: string;
  ecosystem: EphemeralEcosystem;
  name: string;
  /** Public `https://` repository URL, or null. */
  gitUrl: string | null;
  subdirectory: string | null;
  /** The concrete version the archive is for (requested, or the registry's latest). */
  version: string | null;
  archive: EphemeralArchive | null;
}

type Deps = RegistryLookupDeps & { signal?: AbortSignal };

const DEPS_DEV_SYSTEM: Partial<Record<EphemeralEcosystem, string>> = {
  npm: "NPM",
  pypi: "PYPI",
  cargo: "CARGO",
  go: "GO",
  maven: "MAVEN",
  nuget: "NUGET",
};

function notFound(identifier: string): RepoError {
  return new RepoError("EPHEMERAL_SOURCE_NOT_FOUND", `No public source found for ${identifier}.`);
}

function unavailable(identifier: string): RepoError {
  return new RepoError("HOST_UNRESOLVABLE", `The registry for ${identifier} is unavailable.`);
}

function assertVersion(version: string | undefined): string | null {
  if (version === undefined) return null;
  const trimmed = version.trim();
  if (!VERSION.test(trimmed))
    throw new RepoError("INVALID_REF", "That version string is not valid.");
  return trimmed;
}

/** deps.dev v3: the version's `SOURCE_REPO` link (`version` or the default one). */
async function depsDevSource(
  ecosystem: EphemeralEcosystem,
  name: string,
  version: string | null,
  deps: Deps,
): Promise<{ gitUrl: string | null; version: string | null } | null> {
  const system = DEPS_DEV_SYSTEM[ecosystem];
  if (!system) return null;
  const base = `https://api.deps.dev/v3/systems/${system}/packages/${encodeURIComponent(name)}`;
  let resolvedVersion = version;
  if (resolvedVersion === null) {
    const pkg = await fetchJson(base, deps);
    if (pkg.status !== "ok") return null;
    const versions = asRecord(pkg.body)?.versions;
    if (!Array.isArray(versions)) return null;
    const preferred =
      versions.find((entry) => asRecord(entry)?.isDefault === true) ?? versions.at(-1);
    resolvedVersion = asString(asRecord(asRecord(preferred)?.versionKey)?.version);
    if (resolvedVersion === null || !VERSION.test(resolvedVersion)) return null;
  }
  const detail = await fetchJson(`${base}/versions/${encodeURIComponent(resolvedVersion)}`, deps);
  if (detail.status !== "ok") return null;
  const links = asRecord(detail.body)?.links;
  let gitUrl: string | null = null;
  if (Array.isArray(links)) {
    for (const link of links) {
      const record = asRecord(link);
      if (record?.label !== "SOURCE_REPO") continue;
      const url = asString(record.url);
      gitUrl = url ? normalizeRepositoryUrl(url, { allowShorthand: false }) : null;
      if (gitUrl) break;
    }
  }
  return { gitUrl, version: resolvedVersion };
}

function firstRepositoryUrl(
  candidates: Array<string | null>,
  wellKnownOnly = false,
): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const url = normalizeRepositoryUrl(candidate, { wellKnownOnly });
    if (url) return url;
  }
  return null;
}

type RegistrySource = Pick<EphemeralResolution, "gitUrl" | "subdirectory" | "version" | "archive">;

async function resolveRegistry(
  ecosystem: Exclude<EphemeralEcosystem, "git">,
  name: string,
  version: string | null,
  label: string,
  deps: Deps,
): Promise<RegistrySource> {
  const empty: RegistrySource = { gitUrl: null, subdirectory: null, version, archive: null };
  const fetchRequired = async (url: string) => {
    const fetched = await fetchJson(url, deps);
    if (fetched.status === "not_found") throw notFound(label);
    if (fetched.status === "unavailable") throw unavailable(label);
    return fetched.body;
  };
  switch (ecosystem) {
    case "npm": {
      const body = await fetchRequired(
        `https://registry.npmjs.org/${name.replace("/", "%2f")}/${version ? encodeURIComponent(version) : "latest"}`,
      );
      const manifest = parseNpmManifest(body, name);
      const resolved = manifest?.latestVersion ?? version;
      const dist = asRecord(asRecord(body)?.dist);
      return {
        gitUrl: manifest?.gitUrl ?? null,
        subdirectory: manifest?.subdirectory ?? null,
        version: resolved,
        archive: safeArchiveUrl(asString(dist?.tarball), "tgz"),
      };
    }
    case "pypi": {
      const body = await fetchRequired(
        `https://pypi.org/pypi/${encodeURIComponent(name)}${version ? `/${encodeURIComponent(version)}` : ""}/json`,
      );
      const project = parsePypiProject(body, name);
      const urls = asRecord(body)?.urls;
      let archive: EphemeralArchive | null = null;
      if (Array.isArray(urls)) {
        for (const entry of urls) {
          const record = asRecord(entry);
          if (record?.packagetype !== "sdist") continue;
          const url = asString(record.url);
          archive = safeArchiveUrl(url, url?.endsWith(".zip") ? "zip" : "tgz");
          if (archive) break;
        }
      }
      return {
        gitUrl: project?.gitUrl ?? null,
        subdirectory: null,
        version: project?.latestVersion ?? version,
        archive,
      };
    }
    case "cargo": {
      const body = await fetchRequired(
        `https://crates.io/api/v1/crates/${encodeURIComponent(name)}`,
      );
      const crate = parseCratesCrate(body, name);
      const resolved = version ?? crate?.latestVersion ?? null;
      return {
        gitUrl: crate?.gitUrl ?? null,
        subdirectory: null,
        version: resolved,
        archive: resolved
          ? safeArchiveUrl(
              `https://static.crates.io/crates/${encodeURIComponent(name)}/${encodeURIComponent(name)}-${encodeURIComponent(resolved)}.crate`,
              "tgz",
            )
          : null,
      };
    }
    case "go": {
      const escaped = escapeGoModulePath(name);
      const fetched = await fetchJson(`https://proxy.golang.org/${escaped}/@latest`, deps);
      const latest = fetched.status === "ok" ? asRecord(fetched.body) : null;
      const fromPath = goModuleRepository(name);
      const origin = asRecord(latest?.Origin);
      const originUrl = asString(origin?.URL);
      if (!latest && !fromPath) {
        if (fetched.status === "unavailable") throw unavailable(label);
        throw notFound(label);
      }
      const resolved = version ?? asString(latest?.Version);
      return {
        gitUrl: fromPath?.gitUrl ?? (originUrl ? normalizeRepositoryUrl(originUrl) : null),
        subdirectory: fromPath
          ? fromPath.subdirectory
          : cleanSubdirectory(asString(origin?.Subdir) ?? null),
        version: resolved,
        archive:
          resolved && VERSION.test(resolved)
            ? safeArchiveUrl(
                `https://proxy.golang.org/${escaped}/@v/${escapeGoModulePath(resolved)}.zip`,
                "zip",
              )
            : null,
      };
    }
    case "rubygems": {
      const gem = asRecord(
        await fetchRequired(`https://rubygems.org/api/v1/gems/${encodeURIComponent(name)}.json`),
      );
      return {
        ...empty,
        gitUrl:
          firstRepositoryUrl([asString(gem?.source_code_uri)]) ??
          firstRepositoryUrl([asString(gem?.homepage_uri)], true),
        version: version ?? asString(gem?.version),
      };
    }
    case "packagist": {
      const body = asRecord(await fetchRequired(`https://repo.packagist.org/p2/${name}.json`));
      const releases = asRecord(body?.packages)?.[name];
      if (!Array.isArray(releases) || releases.length === 0) throw notFound(label);
      const bare = version?.replace(/^v/, "");
      const release = asRecord(
        (version
          ? releases.find((entry) => {
              const v = asString(asRecord(entry)?.version);
              return v !== null && v.replace(/^v/, "") === bare;
            })
          : releases[0]) ?? releases[0],
      );
      return {
        ...empty,
        gitUrl:
          firstRepositoryUrl([asString(asRecord(release?.source)?.url)]) ??
          firstRepositoryUrl([asString(release?.homepage)], true),
        version: version ?? asString(release?.version),
      };
    }
    case "hex": {
      const pkg = asRecord(
        await fetchRequired(`https://hex.pm/api/packages/${encodeURIComponent(name)}`),
      );
      const links = asRecord(asRecord(pkg?.meta)?.links) ?? {};
      return {
        ...empty,
        gitUrl: firstRepositoryUrl(Object.values(links).map(asString), true),
        version: version ?? asString(pkg?.latest_stable_version) ?? asString(pkg?.latest_version),
      };
    }
    case "pub": {
      const pkg = asRecord(
        await fetchRequired(`https://pub.dev/api/packages/${encodeURIComponent(name)}`),
      );
      const pubspec = asRecord(asRecord(pkg?.latest)?.pubspec);
      return {
        ...empty,
        gitUrl:
          firstRepositoryUrl([asString(pubspec?.repository)]) ??
          firstRepositoryUrl([asString(pubspec?.homepage)], true),
        version: version ?? asString(asRecord(pkg?.latest)?.version),
      };
    }
    case "jsr": {
      const [scope = "", pkgName = ""] = name.slice(1).split("/");
      const pkg = asRecord(
        await fetchRequired(
          `https://jsr.io/api/scopes/${encodeURIComponent(scope)}/packages/${encodeURIComponent(pkgName)}`,
        ),
      );
      const github = asRecord(pkg?.githubRepository);
      const owner = asString(github?.owner);
      const repo = asString(github?.name);
      return {
        ...empty,
        gitUrl:
          owner && repo ? normalizeRepositoryUrl(`https://github.com/${owner}/${repo}`) : null,
        version: version ?? asString(pkg?.latestVersion),
      };
    }
    case "maven":
    case "nuget": {
      const source = await depsDevSource(ecosystem, name, version, deps);
      if (!source) throw notFound(label);
      return { ...empty, gitUrl: source.gitUrl, version: source.version };
    }
  }
}

/** `git:owner/repo` (GitHub) or `git:host.tld/owner/repo[/…]`. */
function gitShorthandUrl(name: string): string | null {
  const elements = name.split("/");
  const url =
    elements.length >= 3 && (elements[0] ?? "").includes(".")
      ? `https://${name}`
      : `https://github.com/${name}`;
  return normalizeRepositoryUrl(url);
}

/**
 * A caller-named git URL: public HTTPS only. `parseRemoteUrl` refuses
 * userinfo, other schemes, query strings and private IP literals; the
 * connect-time check (`withGitNetwork`, allowlist off) refuses names that
 * resolve to private addresses.
 */
export function parseEphemeralGitUrl(raw: string): { gitUrl: string; label: string } {
  const trimmed = raw.trim();
  if (!/^https:\/\//i.test(trimmed)) {
    throw new RepoError("INVALID_REMOTE_URL", "Only public https:// git URLs are supported.", {
      reason: "unsupported_scheme",
    });
  }
  const parsed = parseRemoteUrl(trimmed);
  if (parsed.kind !== "https") {
    throw new RepoError("INVALID_REMOTE_URL", "Only public https:// git URLs are supported.", {
      reason: "unsupported_scheme",
    });
  }
  const label = parsed.remoteKey.replace(/^https:\/\//, "");
  return { gitUrl: parsed.remoteUrl, label: `git:${label}`.slice(0, 300) };
}

/**
 * Resolve an `<ecosystem>:<name>` identifier to a public git URL and/or a
 * fixed-host source archive. deps.dev is the fallback when npm, cargo, PyPI
 * or Go name no repository.
 */
export async function resolveEphemeralPackage(
  input: { identifier: string; version?: string; signal?: AbortSignal },
  deps: RegistryLookupDeps = {},
): Promise<EphemeralResolution> {
  const parsed = parseEphemeralIdentifier(input.identifier);
  if (!parsed) throw notFound(input.identifier.slice(0, 200));
  const version = assertVersion(input.version);
  const base = {
    packageIdentifier: parsed.identifier,
    ecosystem: parsed.ecosystem,
    name: parsed.name,
  };
  if (parsed.ecosystem === "git") {
    const gitUrl = gitShorthandUrl(parsed.name);
    if (!gitUrl) throw notFound(parsed.identifier);
    return { ...base, gitUrl, subdirectory: null, version, archive: null };
  }
  const fetchDeps: Deps = { ...deps, signal: input.signal };
  const resolved = await resolveRegistry(
    parsed.ecosystem,
    parsed.name,
    version,
    parsed.identifier,
    fetchDeps,
  );
  if (!resolved.gitUrl && parsed.ecosystem !== "maven" && parsed.ecosystem !== "nuget") {
    const fallback = await depsDevSource(
      parsed.ecosystem,
      parsed.name,
      resolved.version,
      fetchDeps,
    );
    if (fallback?.gitUrl) resolved.gitUrl = fallback.gitUrl;
  }
  if (!resolved.gitUrl && !resolved.archive) throw notFound(parsed.identifier);
  return { ...base, ...resolved };
}
