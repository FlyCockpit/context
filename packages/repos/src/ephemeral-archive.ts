import { chmod, lstat, mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { crc32, gunzip, inflateRaw } from "node:zlib";
import { type HostResolver, resolvePublicAddress } from "./address-policy";
import type { ArchiveKind } from "./ephemeral-registry";
import { RepoError } from "./errors";
import { USER_AGENT } from "./registry-lookup";

/**
 * Source-archive download and extraction for ephemeral queries, in pure Node
 * (`node:zlib` plus a ustar/PAX tar and a zip central-directory reader): no
 * dependency, no `tar`/`unzip` process. Archives are untrusted input, so:
 *
 * - only regular files and directories are written; a symlink, hardlink,
 *   device or FIFO entry rejects the whole archive, as does an absolute path,
 *   a `..` segment, a `.git` segment, an encrypted or zip64 entry;
 * - the download, the extracted total, the entry count and the
 *   decompression ratio are capped before anything is written;
 * - a common top-level directory (`package/`, `name-1.2.3/`) is stripped;
 * - files are written 0444 and directories end 0555.
 */

interface ArchiveLimits {
  maxDownloadBytes: number;
  maxExtractedBytes: number;
  maxEntries: number;
  maxRatio: number;
}

export const ARCHIVE_LIMITS: Readonly<ArchiveLimits> = {
  maxDownloadBytes: 50 * 1024 * 1024,
  maxExtractedBytes: 100 * 1024 * 1024,
  maxEntries: 20_000,
  maxRatio: 100,
};

const DOWNLOAD_TIMEOUT_MS = 60_000;
/** Below this, a high ratio is a tiny archive, not a bomb. */
const RATIO_FLOOR_BYTES = 1024 * 1024;
/** Tar headers and padding on top of the file bytes. */
const TAR_OVERHEAD_BYTES = 32 * 1024 * 1024;

const gunzipAsync = promisify(gunzip);
const inflateRawAsync = promisify(inflateRaw);

function invalid(message: string): RepoError {
  return new RepoError("EPHEMERAL_ARCHIVE_INVALID", message);
}

function tooLarge(message: string): RepoError {
  return new RepoError("EPHEMERAL_TOO_LARGE", message);
}

export interface DownloadArchiveOptions {
  /** Test seam: replaces the pinned `node:https` request. The address check still runs first. */
  fetch?: typeof fetch;
  /** Test seam: the DNS resolver behind the address check. */
  resolver?: HostResolver;
  signal?: AbortSignal;
  maxBytes?: number;
}

function downloadNotFound(): RepoError {
  return new RepoError("EPHEMERAL_SOURCE_NOT_FOUND", "The source archive does not exist.");
}

function downloadFailed(status: number | string): RepoError {
  return new RepoError("GIT_FAILED", `The source archive download failed (${status}).`);
}

function checkStatus(status: number): void {
  if (status >= 300 && status < 400) {
    throw new RepoError(
      "GIT_FAILED",
      "The source archive download redirected; redirects are refused.",
    );
  }
  if (status === 404 || status === 410) throw downloadNotFound();
  if (status < 200 || status >= 300) throw downloadFailed(status);
}

function checkContentLength(header: string | null | undefined, maxBytes: number): void {
  if (Number(header ?? "0") > maxBytes) {
    throw tooLarge("The source archive is larger than the download cap.");
  }
}

/**
 * GET `url` over `node:https`, connecting only to `address` (already checked
 * by {@link resolvePublicAddress}): the socket's DNS lookup is pinned to it,
 * so a rebinding answer between the check and the connect cannot redirect the
 * request. TLS still verifies the certificate against the URL's host name
 * (SNI + `rejectUnauthorized`). Redirects are refused, the body is capped at
 * `maxBytes`.
 */
function pinnedGet(
  url: URL,
  address: string,
  signal: AbortSignal,
  maxBytes: number,
): Promise<Buffer> {
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  const family = isIP(address) === 6 ? 6 : 4;
  const lookup: NonNullable<RequestOptions["lookup"]> = (_hostname, options, callback) => {
    if (options.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      request.destroy();
      reject(error);
    };
    const request = httpsRequest(
      {
        protocol: "https:",
        host,
        port: url.port === "" ? 443 : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { "user-agent": USER_AGENT, "accept-encoding": "identity" },
        lookup,
        servername: isIP(host) === 0 ? host : undefined,
        rejectUnauthorized: true,
        agent: false,
        signal,
      },
      (response) => {
        try {
          checkStatus(response.statusCode ?? 0);
          checkContentLength(response.headers["content-length"], maxBytes);
        } catch (error) {
          response.resume();
          fail(error);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        response.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            response.destroy();
            fail(tooLarge("The source archive is larger than the download cap."));
            return;
          }
          chunks.push(chunk);
        });
        response.on("error", fail);
        response.on("end", () => {
          if (settled) return;
          settled = true;
          resolve(Buffer.concat(chunks));
        });
      },
    );
    request.on("error", fail);
    request.end();
  });
}

/**
 * Download `url` into memory, at most `maxBytes`. The host must resolve only
 * to public addresses (the operator's internal-host allowlist never applies to
 * ephemeral sources), the connection is pinned to the checked address, and
 * redirects are refused.
 */
export async function downloadArchive(
  url: string,
  options: DownloadArchiveOptions = {},
): Promise<Buffer> {
  const maxBytes = options.maxBytes ?? ARCHIVE_LIMITS.maxDownloadBytes;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw invalid("The source archive URL is invalid.");
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    throw invalid("The source archive URL must be a plain https:// URL.");
  }
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const address = await resolvePublicAddress(parsed.hostname, options.resolver, {
    signal,
    allowlist: [],
  });
  if (!options.fetch) {
    try {
      return await pinnedGet(parsed, address, signal, maxBytes);
    } catch (error) {
      if (error instanceof RepoError) throw error;
      options.signal?.throwIfAborted();
      if (timeout.aborted) {
        throw new RepoError("GIT_TIMEOUT", "The source archive download timed out.");
      }
      throw downloadFailed((error as NodeJS.ErrnoException).code ?? "network error");
    }
  }
  const response = await options.fetch(parsed.href, {
    headers: { "user-agent": USER_AGENT },
    redirect: "manual",
    signal,
  });
  checkStatus(response.status);
  if (!response.body) throw downloadFailed(response.status);
  checkContentLength(response.headers.get("content-length"), maxBytes);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw tooLarge("The source archive is larger than the download cap.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

interface Entry {
  segments: string[];
  directory: boolean;
  data: Buffer | null;
}

/** Path segments of an archive entry name, or throw for a refused name. */
function entrySegments(name: string): string[] {
  if (name.includes("\0") || name.includes("\\")) throw invalid("Archive entry name is invalid.");
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    throw invalid("Archive entry has an absolute path.");
  }
  const segments = name.split("/").filter((segment) => segment !== "" && segment !== ".");
  for (const segment of segments) {
    if (segment === "..") throw invalid("Archive entry escapes the extraction directory.");
    if (segment.toLowerCase() === ".git") throw invalid("Archive entry is inside .git/.");
  }
  return segments;
}

function checkRatio(compressed: number, expanded: number, limits: ArchiveLimits): void {
  if (expanded > RATIO_FLOOR_BYTES && expanded > compressed * limits.maxRatio) {
    throw tooLarge("The source archive's decompression ratio exceeds the cap.");
  }
}

async function decompress(run: () => Promise<Buffer>, message: string): Promise<Buffer> {
  try {
    return await run();
  } catch (error) {
    if (
      error instanceof RangeError ||
      (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE"
    ) {
      throw tooLarge(message);
    }
    throw invalid("The source archive is not valid compressed data.");
  }
}

function tarString(block: Buffer, offset: number, length: number): string {
  const slice = block.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString("utf8");
}

function tarSize(block: Buffer): number {
  if (((block[124] ?? 0) & 0x80) !== 0) throw invalid("Tar entry uses a base-256 size.");
  const text = tarString(block, 124, 12).trim();
  if (!/^[0-7]*$/.test(text)) throw invalid("Tar entry size is invalid.");
  return text === "" ? 0 : Number.parseInt(text, 8);
}

/** Digits a PAX record length may have: 10 covers any record our caps admit. */
const PAX_MAX_LENGTH_DIGITS = 10;
const PAX_LENGTH = /^[1-9]\d{0,9}$/;

/**
 * PAX extended-header records: `<len> <key>=<value>\n`, where `<len>` counts
 * the whole record. Every record must be framed exactly: the length prefix is
 * looked for only in the next {@link PAX_MAX_LENGTH_DIGITS} + 1 bytes (so a
 * malformed header costs constant work per record, never a scan of the rest
 * of the buffer), must cover at least the prefix, the space and the newline,
 * and must end on `\n`. Anything else, including trailing unframed bytes,
 * rejects the archive.
 */
function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const window = data.subarray(offset, Math.min(offset + PAX_MAX_LENGTH_DIGITS + 1, data.length));
    const relativeSpace = window.indexOf(0x20);
    if (relativeSpace === -1) throw invalid("PAX header is malformed.");
    const space = offset + relativeSpace;
    const digits = data.subarray(offset, space).toString("ascii");
    if (!PAX_LENGTH.test(digits)) throw invalid("PAX header is malformed.");
    const length = Number(digits);
    if (length < space - offset + 2 || offset + length > data.length) {
      throw invalid("PAX header is malformed.");
    }
    if (data[offset + length - 1] !== 0x0a) throw invalid("PAX header is malformed.");
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1));
    offset += length;
  }
  return records;
}

function parseTar(tar: Buffer, limits: ArchiveLimits): Entry[] {
  const entries: Entry[] = [];
  let offset = 0;
  let total = 0;
  let pax: Map<string, string> | null = null;
  let longName: string | null = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const magic = tarString(header, 257, 6);
    if (magic !== "" && !magic.startsWith("ustar")) throw invalid("Not a ustar archive.");
    const type = String.fromCharCode(header[156] ?? 0);
    let size = tarSize(header);
    const paxSize = pax?.get("size");
    if (paxSize !== undefined) {
      if (!/^\d+$/.test(paxSize)) throw invalid("PAX size is invalid.");
      size = Number(paxSize);
    }
    const dataStart = offset + 512;
    if (dataStart + size > tar.length) throw invalid("Tar entry runs past the end of the archive.");
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (type === "x") {
      pax = paxRecords(data);
      continue;
    }
    if (type === "g") continue;
    if (type === "L") {
      longName = tarString(data, 0, data.length);
      continue;
    }
    const prefix = magic.startsWith("ustar") ? tarString(header, 345, 155) : "";
    const baseName = tarString(header, 0, 100);
    const name = pax?.get("path") ?? longName ?? (prefix ? `${prefix}/${baseName}` : baseName);
    pax = null;
    longName = null;

    if (type === "1" || type === "2" || type === "K") {
      throw invalid("Archive contains a link entry.");
    }
    const directory = type === "5";
    if (!directory && type !== "0" && type !== "\0" && type !== "7") {
      throw invalid("Archive contains a special-file entry.");
    }
    const segments = entrySegments(name);
    if (segments.length === 0) continue;
    if (entries.length + 1 > limits.maxEntries) throw tooLarge("The archive has too many entries.");
    total += directory ? 0 : size;
    if (total > limits.maxExtractedBytes) throw tooLarge("The archive expands past the size cap.");
    entries.push({ segments, directory, data: directory ? null : data });
  }
  return entries;
}

async function parseZip(zip: Buffer, limits: ArchiveLimits): Promise<Entry[]> {
  const minEocd = 22;
  let eocd = -1;
  for (let i = zip.length - minEocd; i >= Math.max(0, zip.length - minEocd - 0xffff); i -= 1) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw invalid("Zip end-of-central-directory record not found.");
  const count = zip.readUInt16LE(eocd + 10);
  const cdSize = zip.readUInt32LE(eocd + 12);
  const cdOffset = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw invalid("Zip64 archives are not supported.");
  }
  if (cdOffset + cdSize > zip.length) throw invalid("Zip central directory is out of range.");
  if (count > limits.maxEntries) throw tooLarge("The archive has too many entries.");

  const declared: Array<{
    segments: string[];
    directory: boolean;
    method: number;
    compressedSize: number;
    size: number;
    crc: number;
    localOffset: number;
  }> = [];
  let total = 0;
  let offset = cdOffset;
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > zip.length || zip.readUInt32LE(offset) !== 0x02014b50) {
      throw invalid("Zip central directory is malformed.");
    }
    const flags = zip.readUInt16LE(offset + 8);
    const method = zip.readUInt16LE(offset + 10);
    const crc = zip.readUInt32LE(offset + 16);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const size = zip.readUInt32LE(offset + 24);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const madeBy = zip.readUInt16LE(offset + 4) >> 8;
    const external = zip.readUInt32LE(offset + 38);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    offset += 46 + nameLength + extraLength + commentLength;

    if ((flags & 0x1) !== 0) throw invalid("Encrypted zip entries are not supported.");
    if (size === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw invalid("Zip64 archives are not supported.");
    }
    const mode = madeBy === 3 ? external >>> 16 : 0;
    const fileType = mode & 0o170000;
    if (fileType === 0o120000) throw invalid("Archive contains a link entry.");
    const directory = name.endsWith("/") || fileType === 0o040000;
    if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
      throw invalid("Archive contains a special-file entry.");
    }
    if (!directory && method !== 0 && method !== 8) {
      throw invalid("Zip entry uses an unsupported compression method.");
    }
    const segments = entrySegments(name);
    if (segments.length === 0) continue;
    total += directory ? 0 : size;
    if (total > limits.maxExtractedBytes) throw tooLarge("The archive expands past the size cap.");
    declared.push({ segments, directory, method, compressedSize, size, crc, localOffset });
  }
  checkRatio(zip.length, total, limits);

  const entries: Entry[] = [];
  for (const entry of declared) {
    if (entry.directory) {
      entries.push({ segments: entry.segments, directory: true, data: null });
      continue;
    }
    const local = entry.localOffset;
    if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) {
      throw invalid("Zip local header is malformed.");
    }
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    if (start + entry.compressedSize > zip.length) throw invalid("Zip entry is out of range.");
    const raw = zip.subarray(start, start + entry.compressedSize);
    const data =
      entry.method === 0
        ? raw
        : await decompress(
            () => inflateRawAsync(raw, { maxOutputLength: Math.max(1, entry.size) }),
            "A zip entry expands past its declared size.",
          );
    if (data.length !== entry.size || crc32(data) !== entry.crc) {
      throw invalid("Zip entry does not match its declared size or checksum.");
    }
    entries.push({ segments: entry.segments, directory: false, data });
  }
  return entries;
}

/** Drop a top-level directory every entry shares (`package/`, `name-1.2.3/`). */
function stripCommonPrefix(entries: Entry[]): Entry[] {
  const first = entries[0]?.segments[0];
  if (first === undefined) return entries;
  const shared = entries.every(
    (entry) => entry.segments[0] === first && (entry.directory || entry.segments.length > 1),
  );
  if (!shared) return entries;
  return entries
    .map((entry) => ({ ...entry, segments: entry.segments.slice(1) }))
    .filter((entry) => entry.segments.length > 0);
}

const MAX_ENTRY_DEPTH = 64;

/**
 * Count every explicit file/directory AND every unique implicit ancestor
 * directory before creating anything on disk, rejecting excessive path depth
 * or total filesystem entries past `limits.maxEntries`.
 */
function checkEntryTreeLimits(entries: readonly Entry[], limits: ArchiveLimits): void {
  const uniquePaths = new Set<string>();
  for (const entry of entries) {
    if (entry.segments.length > MAX_ENTRY_DEPTH) {
      throw tooLarge("Archive entry path exceeds the directory depth cap.");
    }
    let current = "";
    for (const segment of entry.segments) {
      current = current === "" ? segment : `${current}/${segment}`;
      if (!uniquePaths.has(current)) {
        uniquePaths.add(current);
        if (uniquePaths.size > limits.maxEntries) {
          throw tooLarge("The archive creates more filesystem entries than allowed.");
        }
      }
    }
  }
}

/**
 * Extract `archive` into the empty directory `dest`. Returns what was
 * written. Throws EPHEMERAL_ARCHIVE_INVALID / EPHEMERAL_TOO_LARGE before any
 * file is written when a cap or rule fails.
 */
export async function extractArchive(
  archive: Buffer,
  kind: ArchiveKind,
  dest: string,
  limits: ArchiveLimits = ARCHIVE_LIMITS,
): Promise<{ files: number; bytes: number }> {
  if (archive.length > limits.maxDownloadBytes) {
    throw tooLarge("The source archive is larger than the download cap.");
  }
  let entries: Entry[];
  if (kind === "tgz") {
    const tar = await decompress(
      () =>
        gunzipAsync(archive, { maxOutputLength: limits.maxExtractedBytes + TAR_OVERHEAD_BYTES }),
      "The source archive expands past the size cap.",
    );
    checkRatio(archive.length, tar.length, limits);
    entries = parseTar(tar, limits);
  } else {
    entries = await parseZip(archive, limits);
  }
  entries = stripCommonPrefix(entries);
  checkEntryTreeLimits(entries, limits);

  const root = path.resolve(dest);
  let files = 0;
  let bytes = 0;
  for (const entry of entries) {
    const target = path.join(root, ...entry.segments);
    if (!target.startsWith(`${root}${path.sep}`)) {
      throw invalid("Archive entry escapes the extraction directory.");
    }
    if (entry.directory) {
      await mkdir(target, { recursive: true, mode: 0o700 });
      continue;
    }
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    try {
      await writeFile(target, entry.data ?? Buffer.alloc(0), { mode: 0o444, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw invalid("Archive contains a duplicate entry.");
      }
      throw error;
    }
    files += 1;
    bytes += entry.data?.length ?? 0;
  }
  await lockDownTree(root);
  return { files, bytes };
}

/**
 * Make a source tree read-only: unlink any symlink, files 0444, directories
 * 0555 (children first). Never follows a link.
 */
export async function lockDownTree(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) await unlink(full);
    else if (entry.isDirectory()) await lockDownTree(full);
    else if (entry.isFile()) await chmod(full, 0o444);
    else await unlink(full);
  }
  await chmod(dir, 0o555);
}

/** Undo {@link lockDownTree} on directories (0700, parents first) so the tree can be removed. */
export async function unlockTree(dir: string): Promise<void> {
  let stat: Awaited<ReturnType<typeof lstat>>;
  try {
    stat = await lstat(dir);
  } catch {
    return;
  }
  if (!stat.isDirectory()) return;
  await chmod(dir, 0o700);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) await unlockTree(path.join(dir, entry.name));
  }
}
