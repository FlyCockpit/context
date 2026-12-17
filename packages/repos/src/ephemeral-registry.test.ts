import { describe, expect, it, vi } from "vitest";

vi.mock("./config", () => ({ gitHostAllowlist: () => [] }));

import {
  parseEphemeralGitUrl,
  parseEphemeralIdentifier,
  resolveEphemeralPackage,
  safeArchiveUrl,
} from "./ephemeral-registry";

type Routes = Record<string, unknown>;

/** A fetch that answers JSON for known URLs and 404 for everything else. */
function fakeFetch(routes: Routes) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    expect(init?.redirect).toBe("error");
    const url = String(input);
    if (!(url in routes)) return new Response("missing", { status: 404 });
    return new Response(JSON.stringify(routes[url]), { status: 200 });
  });
}

describe("parseEphemeralIdentifier", () => {
  it.each([
    ["npm:@TanStack/React-Query", "npm:@tanstack/react-query"],
    ["pypi:Requests_Toolbelt", "pypi:requests-toolbelt"],
    ["rubygems:rails", "rubygems:rails"],
    ["packagist:Laravel/Framework", "packagist:laravel/framework"],
    ["hex:phoenix", "hex:phoenix"],
    ["pub:http", "pub:http"],
    ["jsr:@std/path", "jsr:@std/path"],
    ["maven:com.google.guava:guava", "maven:com.google.guava:guava"],
    ["nuget:Newtonsoft.Json", "nuget:newtonsoft.json"],
    ["git:owner/repo", "git:owner/repo"],
  ])("normalizes %s", (raw, expected) => {
    expect(parseEphemeralIdentifier(raw)?.identifier).toBe(expected);
  });

  it.each([
    "npm:../etc",
    "packagist:../x",
    "maven:a:b:c",
    "maven:..:x",
    "hex:Bad-Name",
    "jsr:std/path",
    "unknown:x",
    "git:../../x",
    "nuget:..",
    "rubygems:a?b",
  ])("refuses %s", (raw) => {
    expect(parseEphemeralIdentifier(raw)).toBeNull();
  });
});

describe("parseEphemeralIdentifier (packagist)", () => {
  it.each(["packagist:symfony/polyfill-php80", "packagist:a.b_c-d/e--f", "packagist:0/0"])(
    "accepts %s",
    (raw) => {
      expect(parseEphemeralIdentifier(raw)?.identifier).toBe(raw);
    },
  );

  it.each([
    "packagist:a--b/c",
    "packagist:a/b---c",
    "packagist:a/b..c",
    "packagist:a/b__c",
    "packagist:a/b.-c",
    "packagist:-a/b",
    "packagist:a/b-",
    "packagist:a/b/c",
    "packagist:a",
    "packagist:/b",
    `packagist:a/${"b".repeat(199)}`,
  ])("refuses %s", (raw) => {
    expect(parseEphemeralIdentifier(raw)).toBeNull();
  });

  it.each([
    ["alternating runs", `${"a".repeat(98)}/${"a-".repeat(50)}!`],
    ["a near-match with a bad tail", `${"0".repeat(99)}/${"0".repeat(99)}_`],
    ["separator soup", `a/${"a.a_a-".repeat(33)}--`],
    ["no slash", "a".repeat(200)],
  ])("validates adversarial input in linear time (%s)", (_label, name) => {
    const started = performance.now();
    for (let i = 0; i < 100; i += 1) parseEphemeralIdentifier(`packagist:${name}`);
    expect((performance.now() - started) / 100).toBeLessThan(5);
  });
});

describe("parseEphemeralGitUrl", () => {
  it("accepts public https and labels it", () => {
    expect(parseEphemeralGitUrl("https://github.com/Owner/Repo.git")).toMatchObject({
      label: "git:github.com/Owner/Repo",
    });
  });

  it.each([
    "git@github.com:o/r.git",
    "ssh://git@github.com/o/r",
    "http://github.com/o/r",
    "file:///etc",
    "https://user:pass@github.com/o/r",
    "https://127.0.0.1/o/r",
  ])("refuses %s", (raw) => {
    expect(() => parseEphemeralGitUrl(raw)).toThrow(
      expect.objectContaining({
        code: expect.stringMatching(/INVALID_REMOTE_URL|PRIVATE_ADDRESS/),
      }),
    );
  });
});

describe("safeArchiveUrl", () => {
  it("keeps fixed archive hosts only", () => {
    expect(safeArchiveUrl("https://registry.npmjs.org/a/-/a-1.0.0.tgz", "tgz")).not.toBeNull();
    expect(safeArchiveUrl("https://evil.example/a.tgz", "tgz")).toBeNull();
    expect(safeArchiveUrl("http://registry.npmjs.org/a.tgz", "tgz")).toBeNull();
    expect(safeArchiveUrl("https://u:p@registry.npmjs.org/a.tgz", "tgz")).toBeNull();
  });
});

describe("resolveEphemeralPackage", () => {
  const cases: Array<[string, string | undefined, Routes, Record<string, unknown>]> = [
    [
      "npm:left-pad",
      "1.3.0",
      {
        "https://registry.npmjs.org/left-pad/1.3.0": {
          name: "left-pad",
          version: "1.3.0",
          repository: { url: "git+https://github.com/stevemao/left-pad.git" },
          dist: { tarball: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz" },
        },
      },
      {
        gitUrl: "https://github.com/stevemao/left-pad",
        version: "1.3.0",
        archive: { url: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz", kind: "tgz" },
      },
    ],
    [
      "pypi:requests",
      undefined,
      {
        "https://pypi.org/pypi/requests/json": {
          info: {
            name: "requests",
            version: "2.0.0",
            project_urls: { Source: "https://github.com/psf/requests" },
          },
          urls: [
            { packagetype: "bdist_wheel", url: "https://files.pythonhosted.org/x.whl" },
            { packagetype: "sdist", url: "https://files.pythonhosted.org/requests-2.0.0.tar.gz" },
          ],
        },
      },
      {
        gitUrl: "https://github.com/psf/requests",
        archive: { url: "https://files.pythonhosted.org/requests-2.0.0.tar.gz", kind: "tgz" },
      },
    ],
    [
      "cargo:serde",
      undefined,
      {
        "https://crates.io/api/v1/crates/serde": {
          crate: {
            name: "serde",
            repository: "https://github.com/serde-rs/serde",
            max_stable_version: "1.0.0",
          },
        },
      },
      {
        gitUrl: "https://github.com/serde-rs/serde",
        archive: { url: "https://static.crates.io/crates/serde/serde-1.0.0.crate", kind: "tgz" },
      },
    ],
    [
      "go:github.com/Foo/bar/sub",
      "v1.2.0",
      {},
      {
        gitUrl: "https://github.com/Foo/bar",
        subdirectory: "sub",
        archive: {
          url: "https://proxy.golang.org/github.com/!foo/bar/sub/@v/v1.2.0.zip",
          kind: "zip",
        },
      },
    ],
    [
      "rubygems:rails",
      undefined,
      {
        "https://rubygems.org/api/v1/gems/rails.json": {
          version: "7.0.0",
          source_code_uri: "https://github.com/rails/rails/tree/v7.0.0",
        },
      },
      { gitUrl: "https://github.com/rails/rails", version: "7.0.0", archive: null },
    ],
    [
      "packagist:laravel/framework",
      "v10.0.0",
      {
        "https://repo.packagist.org/p2/laravel/framework.json": {
          packages: {
            "laravel/framework": [
              { version: "v11.0.0", source: { url: "https://github.com/laravel/other.git" } },
              { version: "v10.0.0", source: { url: "https://github.com/laravel/framework.git" } },
            ],
          },
        },
      },
      { gitUrl: "https://github.com/laravel/framework" },
    ],
    [
      "hex:phoenix",
      undefined,
      {
        "https://hex.pm/api/packages/phoenix": {
          latest_stable_version: "1.7.0",
          meta: { links: { GitHub: "https://github.com/phoenixframework/phoenix" } },
        },
      },
      { gitUrl: "https://github.com/phoenixframework/phoenix", version: "1.7.0" },
    ],
    [
      "pub:http",
      undefined,
      {
        "https://pub.dev/api/packages/http": {
          latest: {
            version: "1.0.0",
            pubspec: { repository: "https://github.com/dart-lang/http" },
          },
        },
      },
      { gitUrl: "https://github.com/dart-lang/http", version: "1.0.0" },
    ],
    [
      "jsr:@std/path",
      undefined,
      {
        "https://jsr.io/api/scopes/std/packages/path": {
          latestVersion: "1.0.0",
          githubRepository: { owner: "denoland", name: "std" },
        },
      },
      { gitUrl: "https://github.com/denoland/std" },
    ],
    [
      "maven:com.google.guava:guava",
      undefined,
      {
        "https://api.deps.dev/v3/systems/MAVEN/packages/com.google.guava%3Aguava": {
          versions: [{ versionKey: { version: "33.0.0" }, isDefault: true }],
        },
        "https://api.deps.dev/v3/systems/MAVEN/packages/com.google.guava%3Aguava/versions/33.0.0": {
          links: [{ label: "SOURCE_REPO", url: "https://github.com/google/guava" }],
        },
      },
      { gitUrl: "https://github.com/google/guava", version: "33.0.0" },
    ],
    [
      "nuget:newtonsoft.json",
      "13.0.1",
      {
        "https://api.deps.dev/v3/systems/NUGET/packages/newtonsoft.json/versions/13.0.1": {
          links: [{ label: "SOURCE_REPO", url: "https://github.com/JamesNK/Newtonsoft.Json" }],
        },
      },
      { gitUrl: "https://github.com/JamesNK/Newtonsoft.Json" },
    ],
    ["git:owner/repo", undefined, {}, { gitUrl: "https://github.com/owner/repo" }],
  ];

  it.each(cases)("resolves %s", async (identifier, version, routes, expected) => {
    const fetch = fakeFetch(routes);
    const result = await resolveEphemeralPackage({ identifier, version }, { fetch });
    expect(result).toMatchObject(expected);
  });

  it("falls back to deps.dev when the registry names no repository", async () => {
    const fetch = fakeFetch({
      "https://registry.npmjs.org/nogit/latest": { name: "nogit", version: "2.0.0" },
      "https://api.deps.dev/v3/systems/NPM/packages/nogit/versions/2.0.0": {
        links: [{ label: "SOURCE_REPO", url: "git+https://github.com/o/nogit.git" }],
      },
    });
    const result = await resolveEphemeralPackage({ identifier: "npm:nogit" }, { fetch });
    expect(result.gitUrl).toBe("https://github.com/o/nogit");
  });

  it("drops archive URLs on foreign hosts", async () => {
    const fetch = fakeFetch({
      "https://registry.npmjs.org/x/latest": {
        name: "x",
        version: "1.0.0",
        repository: "github:o/x",
        dist: { tarball: "https://evil.example/x.tgz" },
      },
    });
    const result = await resolveEphemeralPackage({ identifier: "npm:x" }, { fetch });
    expect(result.archive).toBeNull();
  });

  it("reports a missing package and an invalid name as EPHEMERAL_SOURCE_NOT_FOUND", async () => {
    const fetch = fakeFetch({});
    await expect(
      resolveEphemeralPackage({ identifier: "hex:missing" }, { fetch }),
    ).rejects.toMatchObject({ code: "EPHEMERAL_SOURCE_NOT_FOUND" });
    await expect(
      resolveEphemeralPackage({ identifier: "npm:../x" }, { fetch }),
    ).rejects.toMatchObject({ code: "EPHEMERAL_SOURCE_NOT_FOUND" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refuses an invalid version before any request", async () => {
    const fetch = fakeFetch({});
    await expect(
      resolveEphemeralPackage({ identifier: "npm:x", version: "../1" }, { fetch }),
    ).rejects.toMatchObject({ code: "INVALID_REF" });
    expect(fetch).not.toHaveBeenCalled();
  });
});
