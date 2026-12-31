import * as fc from "fast-check";
import type { MockInstance } from "vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cockpit-context/env/server", () => ({ env: {} }));
vi.mock("@cockpit-context/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});

const { default: prisma } = await import("@cockpit-context/db");
const { closeMatches, findOwnedPackage, levenshtein, listDependencies } = await import(
  "./dependencies"
);

const db = prisma as unknown as {
  package: { findFirst: MockInstance; findMany: MockInstance };
};

describe("listDependencies", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lists only the owner's packages, bounded, with recent checked-out versions", async () => {
    db.package.findMany.mockResolvedValue([
      {
        identifier: "npm:react",
        displayName: "React",
        ecosystem: "NPM",
        defaultRef: null,
        Repository: {
          defaultBranch: "main",
          Checkouts: [{ sha: "a".repeat(40), resolvedFrom: "tag:v19.0.0", lastUsedAt: null }],
        },
      },
    ]);
    const result = await listDependencies("user-a");
    const args = db.package.findMany.mock.calls[0]?.[0];
    expect(args.where).toEqual({ ownerId: "user-a" });
    expect(args.take).toBeGreaterThan(0);
    expect(result.dependencies).toEqual([
      {
        identifier: "npm:react",
        display_name: "React",
        ecosystem: "npm",
        default_ref: "main",
        checked_out_versions: [
          { resolved_from: "tag:v19.0.0", sha: "a".repeat(40), last_used_at: null },
        ],
      },
    ]);
  });
});

describe("findOwnedPackage", () => {
  beforeEach(() => vi.clearAllMocks());

  it("finds the owner's package by normalized identifier", async () => {
    db.package.findFirst.mockResolvedValue({ id: "pkg-1", identifier: "pypi:requests" });
    await expect(
      findOwnedPackage("user-a", "pypi:Requests", { allowPropose: true }),
    ).resolves.toEqual({
      id: "pkg-1",
      identifier: "pypi:requests",
    });
    expect(db.package.findFirst.mock.calls[0]?.[0].where).toEqual({
      ownerId: "user-a",
      identifier: "pypi:requests",
    });
  });

  it("lists close matches and mentions propose_dependency for an unknown identifier", async () => {
    db.package.findFirst.mockResolvedValue(null);
    db.package.findMany.mockResolvedValue([
      { identifier: "npm:escape-string-regexp" },
      { identifier: "pypi:requests" },
    ]);
    const error = await findOwnedPackage("user-a", "npm:escape-string-regex", {
      allowPropose: true,
    }).catch((thrown) => thrown);
    expect(error.code).toBe("PACKAGE_NOT_FOUND");
    expect(error.details).toEqual({ close_matches: ["npm:escape-string-regexp"] });
    expect(error.message).toContain("propose_dependency");
    expect(db.package.findMany.mock.calls[0]?.[0].where).toEqual({ ownerId: "user-a" });
  });

  it("does not mention propose_dependency to a connection that may not propose", async () => {
    db.package.findFirst.mockResolvedValue(null);
    db.package.findMany.mockResolvedValue([]);
    const error = await findOwnedPackage("user-a", "npm:nope", { allowPropose: false }).catch(
      (thrown) => thrown,
    );
    expect(error.message).not.toContain("propose_dependency");
    expect(error.message).toContain("Ask the user");
  });

  it("resolves a bare name owned in exactly one ecosystem (@orpc/server)", async () => {
    // The user's one owned @orpc/server: the npm probe finds it, pypi/cargo/go/git skip it.
    let call = 0;
    db.package.findFirst.mockImplementation(async (args: { where: { identifier: string } }) => {
      call += 1;
      return args.where.identifier === "npm:@orpc/server"
        ? { id: "pkg-1", identifier: "npm:@orpc/server" }
        : null;
    });
    db.package.findMany.mockResolvedValue([{ identifier: "npm:@orpc/server" }]);
    const found = await findOwnedPackage("user-a", "@orpc/server", { allowPropose: true });
    expect(found).toEqual({ id: "pkg-1", identifier: "npm:@orpc/server" });
    expect(db.package.findFirst.mock.calls.map((entry) => entry[0].where.identifier)).toEqual([
      "npm:@orpc/server",
    ]);
    db.package.findFirst.mock.calls.forEach((entry) => {
      expect(entry[0].where.ownerId).toBe("user-a");
    });
    // A resolved lookup never needs the close-matches scan.
    expect(db.package.findMany).not.toHaveBeenCalled();
    expect(call).toBeLessThanOrEqual(5);
  });

  it("refuses a bare name owned in two ecosystems and names both identifiers", async () => {
    db.package.findFirst.mockImplementation(async (args: { where: { identifier: string } }) => {
      const owned = new Set(["npm:zod", "pypi:zod"]);
      return owned.has(args.where.identifier)
        ? { id: `id-${args.where.identifier}`, identifier: args.where.identifier }
        : null;
    });
    db.package.findMany.mockResolvedValue([{ identifier: "npm:zod" }, { identifier: "pypi:zod" }]);
    const error = await findOwnedPackage("user-a", "zod", { allowPropose: true }).catch(
      (thrown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("PACKAGE_NOT_FOUND");
    expect(error.message).toContain("npm:zod");
    expect(error.message).toContain("pypi:zod");
    expect(error.message).toContain("several");
    expect(error.message).toContain("list_dependencies");
    expect(error.details).toEqual({ close_matches: ["npm:zod", "pypi:zod"] });
  });

  it("refuses a bare name with no match and mentions list_dependencies", async () => {
    db.package.findFirst.mockResolvedValue(null);
    db.package.findMany.mockResolvedValue([{ identifier: "npm:react" }]);
    const error = await findOwnedPackage("user-a", "zod", { allowPropose: true }).catch(
      (thrown) => thrown,
    );
    expect(error.code).toBe("PACKAGE_NOT_FOUND");
    expect(error.message).toContain("list_dependencies");
    expect(error.message).not.toContain("Close matches");
    db.package.findFirst.mock.calls.forEach((entry) => {
      expect(Object.keys(entry[0].where).sort()).toEqual(["identifier", "ownerId"]);
    });
  });

  it("resolves the promise: a bare name is never resolved by guessing an ecosystem — it resolves only when exactly one of the caller's own packages has that name", async () => {
    // Two owners' packages (one per owner, ≤ 5 distinct ecosystems), one bare name each.
    // Generates which of "user-a"/"user-b" hold npm:zod and/or pypi:zod (none, one, or both).
    const ownerSets = fc
      .tuple(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean())
      .map(([npmA, pypiA, npmB, pypiB]) => ({
        "user-a": [...(npmA ? ["npm:zod"] : []), ...(pypiA ? ["pypi:zod"] : [])],
        "user-b": [...(npmB ? ["npm:zod"] : []), ...(pypiB ? ["pypi:zod"] : [])],
      }));

    await fc.assert(
      fc.asyncProperty(ownerSets, fc.constantFrom("user-a", "user-b"), async (owned, caller) => {
        db.package.findFirst.mockImplementation(
          async (args: { where: { ownerId: string; identifier: string } }) =>
            (owned[args.where.ownerId as keyof typeof owned] ?? []).includes(args.where.identifier)
              ? { id: "pkg-1", identifier: args.where.identifier }
              : null,
        );
        db.package.findMany.mockResolvedValue(
          (owned[caller as keyof typeof owned] ?? []).map((identifier) => ({ identifier })),
        );

        const mine = owned[caller as keyof typeof owned] ?? [];
        const outcome = await findOwnedPackage(caller, "zod", { allowPropose: true }).then(
          (found) => ({ resolved: found }),
          (thrown: unknown) => ({ thrown }),
        );

        if (mine.length === 1) {
          expect(outcome).toEqual({ resolved: { id: "pkg-1", identifier: mine[0] } });
        } else {
          const error = "resolved" in outcome ? null : outcome.thrown;
          const code = (error as { code?: unknown } | null)?.code;
          expect(code).toBe("PACKAGE_NOT_FOUND");
          if (mine.length > 1) {
            const message = (error as { message?: unknown } | null)?.message;
            expect(typeof message).toBe("string");
            for (const identifier of mine) expect(message).toContain(identifier);
          }
        }
      }),
      { seed: 20261231, numRuns: 200 },
    );
  });
});

describe("closeMatches", () => {
  it("prefers names containing the request, then by edit distance", () => {
    const owned = ["npm:react", "npm:react-dom", "npm:preact", "pypi:requests"];
    expect(closeMatches("react", owned)).toEqual(["npm:react", "npm:react-dom", "npm:preact"]);
    expect(closeMatches("npm:reqests", ["pypi:requests", "npm:zod"])).toEqual(["pypi:requests"]);
    expect(levenshtein("kitten", "sitting")).toBe(3);
  });
});
