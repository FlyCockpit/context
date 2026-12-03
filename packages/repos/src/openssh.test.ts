import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  encodeEd25519,
  fingerprintOf,
  isWeakRsaKey,
  isWeakRsaKeyLine,
  MIN_RSA_BITS,
  OPENSSH_PRIVATE_KEY_ARMOR,
  parsePublicKey,
  parsePublicKeyLine,
  rsaModulusBits,
} from "./openssh";
import { rsaPublicBlob } from "./test-support/rsa-keys";

const exec = promisify(execFile);
const hasSshKeygen = await exec("ssh-keygen", ["-?"]).then(
  () => true,
  (error: { stderr?: string }) => /usage/i.test(error.stderr ?? ""),
);

const GITHUB_ED25519 = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "cockpit-context-openssh-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function generate() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  return encodeEd25519(
    Buffer.from(jwk.d ?? "", "base64url"),
    Buffer.from(jwk.x ?? "", "base64url"),
    "cockpit-context",
  );
}

describe("fingerprintOf", () => {
  it("matches GitHub's published ed25519 fingerprint", () => {
    expect(fingerprintOf(GITHUB_ED25519)).toBe(
      "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU",
    );
  });
});

describe("parsePublicKey", () => {
  it("accepts a supported key whose blob carries the same type", () => {
    expect(parsePublicKey("ssh-ed25519", GITHUB_ED25519)?.keyType).toBe("ssh-ed25519");
    expect(parsePublicKeyLine(`ssh-ed25519 ${GITHUB_ED25519} comment`)?.publicKey).toBe(
      GITHUB_ED25519,
    );
  });

  it("rejects relabeled, unsupported or non-canonical keys", () => {
    expect(parsePublicKey("ssh-rsa", GITHUB_ED25519)).toBeNull();
    expect(parsePublicKey("ssh-dss", GITHUB_ED25519)).toBeNull();
    expect(parsePublicKey("ssh-ed25519", `${GITHUB_ED25519}==`)).toBeNull();
    expect(parsePublicKey("ssh-ed25519", "not base64!")).toBeNull();
  });
});

describe("RSA modulus size", () => {
  it.each([1024, 2047, 2048, 3072])("reads a %i-bit modulus", (bits) => {
    expect(rsaModulusBits(rsaPublicBlob(bits))).toBe(bits);
  });

  it("refuses RSA under 2048 bits and nothing else", () => {
    expect(MIN_RSA_BITS).toBe(2048);
    const weak = rsaPublicBlob(1024);
    const edge = rsaPublicBlob(2047);
    const ok = rsaPublicBlob(2048);
    expect(isWeakRsaKey("ssh-rsa", weak)).toBe(true);
    expect(isWeakRsaKey("ssh-rsa", edge)).toBe(true);
    expect(isWeakRsaKey("ssh-rsa", ok)).toBe(false);
    expect(isWeakRsaKey("ssh-ed25519", GITHUB_ED25519)).toBe(false);
    expect(isWeakRsaKeyLine(`ssh-rsa ${weak} cockpit-context`)).toBe(true);
    expect(isWeakRsaKeyLine(`ssh-rsa ${ok} cockpit-context`)).toBe(false);
    expect(isWeakRsaKeyLine(`ssh-ed25519 ${GITHUB_ED25519} cockpit-context`)).toBe(false);
  });

  it("refuses malformed RSA blobs: bad mpints, a bad exponent, truncation or trailing bytes", () => {
    const field = (body: Buffer) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(body.length);
      return Buffer.concat([length, body]);
    };
    const modulus = Buffer.concat([Buffer.from([0]), Buffer.alloc(256, 0xc3)]); // 2048 bits, sign-padded
    const blob = (...parts: Buffer[]) =>
      Buffer.concat([field(Buffer.from("ssh-rsa")), ...parts]).toString("base64");
    const e65537 = field(Buffer.from([1, 0, 1]));
    expect(rsaModulusBits(blob(e65537, field(modulus)))).toBe(2048);
    const bad = [
      blob(field(Buffer.alloc(0)), field(modulus)), // empty exponent
      blob(field(Buffer.from([0x81])), field(modulus)), // negative exponent
      blob(field(Buffer.from([2])), field(modulus)), // even exponent
      blob(field(Buffer.from([1])), field(modulus)), // exponent 1
      blob(e65537, field(Buffer.alloc(256, 0xc3))), // negative modulus (no sign pad)
      blob(e65537, field(Buffer.alloc(0))), // empty modulus
      blob(e65537, field(Buffer.alloc(8, 0))), // zero modulus
      blob(e65537, field(Buffer.concat([Buffer.alloc(3), modulus]))), // redundant zero padding
      blob(e65537, field(Buffer.concat([Buffer.from([0]), Buffer.alloc(256, 0x43)]))), // pad, no high bit
      blob(field(Buffer.from([0, 1, 0, 1])), field(modulus)), // redundant exponent padding
      blob(e65537, field(modulus), Buffer.from([0])), // trailing byte
      blob(e65537, field(modulus).subarray(0, 100)), // truncated
      blob(e65537, Buffer.from([0xff, 0xff, 0xff, 0xff, 1, 2, 3])), // 0xffffffff length
    ];
    for (const value of bad) {
      expect(rsaModulusBits(value)).toBeNull();
      expect(isWeakRsaKey("ssh-rsa", value)).toBe(true);
    }
  });

  it("treats a malformed RSA blob as weak and a non-RSA blob as not RSA", () => {
    expect(rsaModulusBits(GITHUB_ED25519)).toBeNull();
    expect(rsaModulusBits("AAAAB3NzaC1yc2EAAAAD")).toBeNull();
    expect(isWeakRsaKey("ssh-rsa", "AAAAB3NzaC1yc2EAAAAD")).toBe(true);
    expect(isWeakRsaKeyLine("")).toBe(false);
  });
});

describe("encodeEd25519", () => {
  it("produces a public line whose fingerprint matches its blob", () => {
    const key = generate();
    expect(key.privateKey.startsWith(`${OPENSSH_PRIVATE_KEY_ARMOR.begin}\n`)).toBe(true);
    const parsed = parsePublicKeyLine(key.publicKeyLine);
    expect(parsed).toEqual(key.publicKey);
  });

  it.skipIf(!hasSshKeygen)(
    "writes a private key ssh-keygen accepts and derives the same public key from",
    async () => {
      const key = generate();
      const file = path.join(dir, "id_ed25519");
      await writeFile(file, key.privateKey, { mode: 0o600 });
      const { stdout } = await exec("ssh-keygen", ["-y", "-f", file]);
      expect(stdout.trim()).toBe(key.publicKeyLine);
      const { stdout: fp } = await exec("ssh-keygen", ["-l", "-E", "sha256", "-f", file]);
      expect(fp).toContain(key.publicKey.fingerprint);
    },
  );
});
