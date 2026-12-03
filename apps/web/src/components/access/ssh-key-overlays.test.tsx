import { describe, expect, it } from "vitest";

import { importFieldForReason } from "./ssh-key-overlays";

describe("importFieldForReason", () => {
  it("shows passphrase refusals under the passphrase and other key refusals under the key", () => {
    expect(importFieldForReason("SSH_KEY_PASSPHRASE_INVALID")).toBe("passphrase");
    expect(importFieldForReason("SSH_KEY_PASSPHRASE_REQUIRED")).toBe("passphrase");
    expect(importFieldForReason("SSH_KEY_WEAK_RSA")).toBe("privateKey");
    expect(importFieldForReason("SSH_KEY_DUPLICATE")).toBe("privateKey");
    // Not about the key (offline, rate limit, server): inline, and a retry may resend it.
    expect(importFieldForReason(null)).toBeNull();
    expect(importFieldForReason("ENCRYPTION_UNAVAILABLE")).toBeNull();
  });
});
