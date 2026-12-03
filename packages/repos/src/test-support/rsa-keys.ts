import { generateKeyPairSync } from "node:crypto";

/**
 * Test fixtures: `ssh-rsa` public key blobs of a chosen modulus size, built
 * from a fresh Node RSA key (no ssh-keygen needed). Imported by tests only.
 */

function sshString(body: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}

/** An SSH mpint: big-endian, with a zero sign byte when the top bit is set. */
function mpint(value: Buffer): Buffer {
  const body = value[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), value]) : value;
  return sshString(body);
}

/** Base64 `ssh-rsa` blob for a new RSA key with `bits` of modulus. */
export function rsaPublicBlob(bits: number): string {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: bits });
  const jwk = publicKey.export({ format: "jwk" });
  if (!jwk.n || !jwk.e) throw new Error("RSA JWK export is missing n/e.");
  return Buffer.concat([
    sshString(Buffer.from("ssh-rsa", "latin1")),
    mpint(Buffer.from(jwk.e, "base64url")),
    mpint(Buffer.from(jwk.n, "base64url")),
  ]).toString("base64");
}

/** A PKCS#1 PEM RSA private key with `bits` of modulus, as a user might paste it. */
export function rsaPrivateKeyPem(bits: number): string {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: bits });
  return privateKey.export({ type: "pkcs1", format: "pem" }).toString();
}
