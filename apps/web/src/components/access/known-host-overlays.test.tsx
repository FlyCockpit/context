import { describe, expect, it } from "vitest";

import { isHostRefusal } from "./known-host-overlays";

describe("isHostRefusal", () => {
  it("keeps refusals about the host under the host field, and the rest inline and retryable", () => {
    expect(isHostRefusal("HOST_KEY_WEAK_RSA")).toBe(true);
    expect(isHostRefusal("HOST_UNRESOLVABLE")).toBe(true);
    expect(isHostRefusal("PRIVATE_ADDRESS")).toBe(true);
    expect(isHostRefusal("INVALID_HOST")).toBe(true);
    // A host that did not answer, a rate limit or a network failure may work on retry.
    expect(isHostRefusal("HOST_SCAN_FAILED")).toBe(false);
    expect(isHostRefusal(null)).toBe(false);
  });
});
