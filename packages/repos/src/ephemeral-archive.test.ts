import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import type { RequestOptions } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./config", () => ({ gitHostAllowlist: vi.fn(() => []) }));

const httpsRequest = vi.hoisted(() => vi.fn());
vi.mock("node:https", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:https")>();
  return { ...actual, request: httpsRequest };
});

import { gitHostAllowlist } from "./config";
import { ARCHIVE_LIMITS, downloadArchive, extractArchive, unlockTree } from "./ephemeral-archive";

type TarItem = { name: string; data?: string | Buffer; type?: string };

function tarHeader(name: string, size: number, type: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100);
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  header.write(type, 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  return header;
}

function tgz(items: TarItem[]): Buffer {
  const blocks: Buffer[] = [];
  for (const item of items) {
    const data = Buffer.from(item.data ?? "");
    blocks.push(tarHeader(item.name, data.length, item.type ?? "0"));
    blocks.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

type ZipItem = { name: string; data?: string | Buffer; mode?: number; deflate?: boolean };

function zip(items: ZipItem[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const item of items) {
    const data = Buffer.from(item.data ?? "");
    const body = item.deflate ? deflateRawSync(data) : data;
    const name = Buffer.from(item.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(item.deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(item.deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((item.mode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

let dest: string;
beforeEach(async () => {
  dest = await mkdtemp(path.join(tmpdir(), "cockpit-context-archive-"));
});
afterEach(async () => {
  await unlockTree(dest);
  await rm(dest, { recursive: true, force: true });
});

describe("extractArchive (tar.gz)", () => {
  it("extracts, strips the common top-level directory and locks the tree down", async () => {
    const archive = tgz([
      { name: "package/", type: "5" },
      { name: "package/index.js", data: "module.exports = 1;\n" },
      { name: "package/lib/a.js", data: "a" },
    ]);
    await expect(extractArchive(archive, "tgz", dest)).resolves.toEqual({ files: 2, bytes: 21 });
    expect(await readFile(path.join(dest, "index.js"), "utf8")).toBe("module.exports = 1;\n");
    expect((await stat(path.join(dest, "lib/a.js"))).mode & 0o777).toBe(0o444);
    expect((await stat(path.join(dest, "lib"))).mode & 0o777).toBe(0o555);
    expect((await stat(dest)).mode & 0o777).toBe(0o555);
  });

  it("reads PAX long paths", async () => {
    const long = `pkg/${"d".repeat(120)}/file.txt`;
    const record = `path=${long}\n`;
    let length = record.length + 3;
    length = `${length} ${record}`.length;
    const pax = `${length} ${record}`;
    const archive = tgz([
      { name: "PaxHeader", type: "x", data: pax },
      { name: "truncated", data: "x" },
      { name: "pkg/other.txt", data: "y" },
    ]);
    await extractArchive(archive, "tgz", dest);
    expect(await readFile(path.join(dest, "d".repeat(120), "file.txt"), "utf8")).toBe("x");
  });

  it("counts implicit parent directories against maxEntries and enforces depth before writing", async () => {
    const nested = tgz([
      { name: "pkg/a/b/c/d/file.txt", data: "x" },
      { name: "pkg/e/f/g/h/other.txt", data: "y" },
    ]);
    // After stripping `pkg/`, there are 10 unique filesystem entries (8 implicit dirs + 2 files).
    await expect(
      extractArchive(nested, "tgz", dest, { ...ARCHIVE_LIMITS, maxEntries: 9 }),
    ).rejects.toMatchObject({ code: "EPHEMERAL_TOO_LARGE" });
    expect(await readdir(dest)).toEqual([]);

    const deepPath = `pkg/${Array.from({ length: 65 }, (_, i) => `d${i}`).join("/")}/leaf.txt`;
    const record = `path=${deepPath}\n`;
    let length = `${record.length + 4} ${record}`.length;
    length = `${length} ${record}`.length;
    const tooDeep = tgz([
      { name: "PaxHeader", type: "x", data: `${length} ${record}` },
      { name: "truncated", data: "z" },
    ]);
    await expect(extractArchive(tooDeep, "tgz", dest)).rejects.toMatchObject({
      code: "EPHEMERAL_TOO_LARGE",
    });
    expect(await readdir(dest)).toEqual([]);
  });

  it.each([
    ["a missing space", "30path=a\n"],
    ["a zero length", "0 path=a\n"],
    ["a leading-zero length", "010 path=a\n"],
    ["an over-long length prefix", `${"1".repeat(11)} path=a\n`],
    ["a non-digit length", "1x path=a\n"],
    ["a length shorter than its own prefix", "2 path=a\n"],
    ["a length past the header", "99 path=a\n"],
    ["a record without its newline", "10 path=abc"],
    ["trailing unframed bytes", "11 path=abc\ngarbage"],
  ])("rejects a PAX header with %s", async (_label, header) => {
    const archive = tgz([
      { name: "PaxHeader", type: "x", data: header },
      { name: "p/a.txt", data: "x" },
    ]);
    await expect(extractArchive(archive, "tgz", dest)).rejects.toMatchObject({
      code: "EPHEMERAL_ARCHIVE_INVALID",
    });
  });

  it("rejects a large adversarial PAX header without scanning it quadratically", async () => {
    // A long unframed run of digits (random, so it survives the ratio cap):
    // the length prefix is looked for only in the first 11 bytes.
    const header = Buffer.from(randomBytes(4 * 1024 * 1024).map((byte) => 0x30 + (byte % 10)));
    const archive = tgz([
      { name: "PaxHeader", type: "x", data: header },
      { name: "p/a.txt", data: "x" },
    ]);
    const started = performance.now();
    await expect(extractArchive(archive, "tgz", dest)).rejects.toMatchObject({
      code: "EPHEMERAL_ARCHIVE_INVALID",
    });
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("parses many well-framed PAX records in one header", async () => {
    const record = (key: string, value: string) => {
      const body = ` ${key}=${value}\n`;
      let length = body.length + 1;
      while (`${length}${body}`.length !== length) length = `${length}${body}`.length;
      return `${length}${body}`;
    };
    const records = Array.from({ length: 2_000 }, (_, i) => record(`x.k${i}`, "v")).join("");
    const archive = tgz([
      { name: "PaxHeader", type: "x", data: `${records}${record("path", "p/long.txt")}` },
      { name: "ignored", data: "z" },
      { name: "p/b.txt", data: "y" },
    ]);
    await extractArchive(archive, "tgz", dest);
    expect(await readFile(path.join(dest, "long.txt"), "utf8")).toBe("z");
  });

  it.each([
    ["a symlink", [{ name: "p/link", type: "2" }]],
    ["a hardlink", [{ name: "p/link", type: "1" }]],
    ["a device", [{ name: "p/dev", type: "3" }]],
    ["a parent segment", [{ name: "p/../../evil", data: "x" }]],
    ["an absolute path", [{ name: "/etc/evil", data: "x" }]],
    ["a .git path", [{ name: "p/.git/hooks/post-checkout", data: "x" }]],
  ] as Array<[string, TarItem[]]>)("rejects %s", async (_label, items) => {
    await expect(extractArchive(tgz(items), "tgz", dest)).rejects.toMatchObject({
      code: "EPHEMERAL_ARCHIVE_INVALID",
    });
  });

  it("enforces the byte, entry and ratio caps", async () => {
    const small = { ...ARCHIVE_LIMITS, maxExtractedBytes: 10 };
    await expect(
      extractArchive(tgz([{ name: "a", data: "x".repeat(11) }]), "tgz", dest, small),
    ).rejects.toMatchObject({ code: "EPHEMERAL_TOO_LARGE" });
    const few = { ...ARCHIVE_LIMITS, maxEntries: 1 };
    await expect(
      extractArchive(
        tgz([
          { name: "a", data: "1" },
          { name: "b", data: "2" },
        ]),
        "tgz",
        dest,
        few,
      ),
    ).rejects.toMatchObject({ code: "EPHEMERAL_TOO_LARGE" });
    const bomb = tgz([{ name: "zeros", data: Buffer.alloc(5 * 1024 * 1024) }]);
    await expect(extractArchive(bomb, "tgz", dest)).rejects.toMatchObject({
      code: "EPHEMERAL_TOO_LARGE",
    });
  });
});

describe("extractArchive (zip)", () => {
  it("extracts stored and deflated entries with the prefix stripped", async () => {
    const archive = zip([
      { name: "mod@v1.0.0/go.mod", data: "module x\n" },
      { name: "mod@v1.0.0/sub/x.go", data: "package sub\n".repeat(10), deflate: true },
    ]);
    await expect(extractArchive(archive, "zip", dest)).resolves.toMatchObject({ files: 2 });
    expect(await readFile(path.join(dest, "go.mod"), "utf8")).toBe("module x\n");
    expect(await readFile(path.join(dest, "sub/x.go"), "utf8")).toBe("package sub\n".repeat(10));
  });

  it.each([
    ["a symlink", [{ name: "p/link", data: "/etc/passwd", mode: 0o120777 }]],
    ["a parent segment", [{ name: "../evil", data: "x" }]],
    ["a .git path", [{ name: ".git/config", data: "x" }]],
  ] as Array<[string, ZipItem[]]>)("rejects %s", async (_label, items) => {
    await expect(extractArchive(zip(items), "zip", dest)).rejects.toMatchObject({
      code: "EPHEMERAL_ARCHIVE_INVALID",
    });
  });

  it("refuses a zip bomb from its declared sizes", async () => {
    const archive = zip([{ name: "zeros", data: Buffer.alloc(5 * 1024 * 1024), deflate: true }]);
    await expect(extractArchive(archive, "zip", dest)).rejects.toMatchObject({
      code: "EPHEMERAL_TOO_LARGE",
    });
  });
});

const publicResolver = vi.fn(async () => ["104.16.0.1"]);

describe("downloadArchive", () => {
  it("refuses redirects and oversized bodies", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      return new Response(Buffer.alloc(20));
    });
    await expect(
      downloadArchive("https://registry.npmjs.org/x.tgz", {
        fetch,
        resolver: publicResolver,
        maxBytes: 10,
      }),
    ).rejects.toMatchObject({
      code: "EPHEMERAL_TOO_LARGE",
    });
    expect(
      await downloadArchive("https://registry.npmjs.org/x.tgz", {
        fetch,
        resolver: publicResolver,
        maxBytes: 20,
      }),
    ).toHaveLength(20);
    expect(publicResolver).toHaveBeenCalledWith("registry.npmjs.org");
  });

  it.each([301, 302, 307, 308])("refuses a %i redirect", async (status) => {
    const fetch = vi.fn(
      async () =>
        new Response(null, { status, headers: { location: "http://169.254.169.254/latest" } }),
    );
    await expect(
      downloadArchive("https://registry.npmjs.org/x.tgz", { fetch, resolver: publicResolver }),
    ).rejects.toMatchObject({ code: "GIT_FAILED", message: expect.stringMatching(/redirect/) });
  });

  it("maps 404 to EPHEMERAL_SOURCE_NOT_FOUND", async () => {
    const fetch = vi.fn(async () => new Response("", { status: 404 }));
    await expect(
      downloadArchive("https://registry.npmjs.org/x.tgz", { fetch, resolver: publicResolver }),
    ).rejects.toMatchObject({
      code: "EPHEMERAL_SOURCE_NOT_FOUND",
    });
  });

  it.each([
    ["loopback", ["127.0.0.1"]],
    ["RFC 1918", ["10.0.0.5"]],
    ["link-local metadata", ["169.254.169.254"]],
    ["CGNAT metadata", ["100.100.100.200"]],
    ["IPv6 loopback", ["::1"]],
    ["unique-local IPv6", ["fd00::1"]],
    ["one private answer among public ones", ["104.16.0.1", "192.168.1.1"]],
  ])("refuses a host resolving to a %s address before any request", async (_label, addresses) => {
    const fetch = vi.fn(async () => new Response(Buffer.alloc(1)));
    await expect(
      downloadArchive("https://registry.npmjs.org/x.tgz", {
        fetch,
        resolver: async () => addresses,
      }),
    ).rejects.toMatchObject({ code: "PRIVATE_ADDRESS" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ignores the operator internal-host allowlist", async () => {
    vi.mocked(gitHostAllowlist).mockReturnValue(["registry.npmjs.org"]);
    const fetch = vi.fn(async () => new Response(Buffer.alloc(1)));
    await expect(
      downloadArchive("https://registry.npmjs.org/x.tgz", {
        fetch,
        resolver: async () => ["10.1.2.3"],
      }),
    ).rejects.toMatchObject({ code: "PRIVATE_ADDRESS" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses private IP literals and non-https URLs", async () => {
    const fetch = vi.fn(async () => new Response(Buffer.alloc(1)));
    await expect(
      downloadArchive("https://127.0.0.1/x.tgz", { fetch, resolver: publicResolver }),
    ).rejects.toMatchObject({ code: "PRIVATE_ADDRESS" });
    await expect(
      downloadArchive("http://registry.npmjs.org/x.tgz", { fetch, resolver: publicResolver }),
    ).rejects.toMatchObject({ code: "EPHEMERAL_ARCHIVE_INVALID" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("downloadArchive (pinned node:https)", () => {
  /** A fake `https.request` that answers `status` / `body` and records its options. */
  function answer(status: number, body: Buffer, headers: Record<string, string> = {}) {
    const seen: RequestOptions[] = [];
    httpsRequest.mockImplementation(
      (options: RequestOptions, onResponse: (response: Readable) => void) => {
        seen.push(options);
        const request = Object.assign(new EventEmitter(), {
          destroy: vi.fn(),
          end: () => {
            const response = Object.assign(Readable.from([body]), {
              statusCode: status,
              headers,
            });
            queueMicrotask(() => onResponse(response));
          },
        });
        return request;
      },
    );
    return seen;
  }

  it("connects only to the checked address, with SNI and certificate verification", async () => {
    const seen = answer(200, Buffer.from("tarball"));
    const data = await downloadArchive("https://registry.npmjs.org/x/-/x-1.0.0.tgz", {
      resolver: publicResolver,
    });
    expect(data.toString()).toBe("tarball");
    const [options] = seen;
    expect(options).toMatchObject({
      host: "registry.npmjs.org",
      servername: "registry.npmjs.org",
      rejectUnauthorized: true,
      path: "/x/-/x-1.0.0.tgz",
      agent: false,
    });
    const lookup = options?.lookup;
    if (!lookup) throw new Error("expected a pinned lookup");
    const single = await new Promise<unknown[]>((resolve) =>
      lookup("evil.example", {}, (...args: unknown[]) => resolve(args)),
    );
    expect(single).toEqual([null, "104.16.0.1", 4]);
    const all = await new Promise<unknown[]>((resolve) =>
      lookup("evil.example", { all: true }, (...args: unknown[]) => resolve(args)),
    );
    expect(all).toEqual([null, [{ address: "104.16.0.1", family: 4 }]]);
  });

  it("refuses a redirect and an oversized body", async () => {
    answer(302, Buffer.alloc(0), { location: "https://10.0.0.1/" });
    await expect(
      downloadArchive("https://registry.npmjs.org/x.tgz", { resolver: publicResolver }),
    ).rejects.toMatchObject({ code: "GIT_FAILED", message: expect.stringMatching(/redirect/) });
    answer(200, Buffer.alloc(20));
    await expect(
      downloadArchive("https://registry.npmjs.org/x.tgz", {
        resolver: publicResolver,
        maxBytes: 10,
      }),
    ).rejects.toMatchObject({ code: "EPHEMERAL_TOO_LARGE" });
    answer(200, Buffer.alloc(1), { "content-length": "999" });
    await expect(
      downloadArchive("https://registry.npmjs.org/x.tgz", {
        resolver: publicResolver,
        maxBytes: 10,
      }),
    ).rejects.toMatchObject({ code: "EPHEMERAL_TOO_LARGE" });
  });

  it("never opens a connection to a host resolving privately", async () => {
    answer(200, Buffer.alloc(1));
    await expect(
      downloadArchive("https://registry.npmjs.org/x.tgz", { resolver: async () => ["10.0.0.1"] }),
    ).rejects.toMatchObject({ code: "PRIVATE_ADDRESS" });
    expect(httpsRequest).not.toHaveBeenCalled();
  });
});
