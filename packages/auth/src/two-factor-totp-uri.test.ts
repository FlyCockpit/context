import { APIError } from "better-auth/api";
import { describe, expect, it, vi } from "vitest";
import {
  formatTwoFactorTotpUri,
  resolveTwoFactorIssuer,
  resolveTwoFactorLogoUrl,
  rewriteTwoFactorTotpResponse,
} from "./two-factor-totp-uri";

describe("resolveTwoFactorIssuer", () => {
  it("defaults to the product display name when unset or blank", () => {
    expect(resolveTwoFactorIssuer(undefined)).toBe("Cockpit Context");
    expect(resolveTwoFactorIssuer(null)).toBe("Cockpit Context");
    expect(resolveTwoFactorIssuer("")).toBe("Cockpit Context");
    expect(resolveTwoFactorIssuer("   ")).toBe("Cockpit Context");
  });

  it("uses the configured display name and normalizes whitespace", () => {
    expect(resolveTwoFactorIssuer("Acme Context")).toBe("Acme Context");
    expect(resolveTwoFactorIssuer("  Acme   Context  ")).toBe("Acme Context");
    expect(resolveTwoFactorIssuer("Café & Co. (Prod)")).toBe("Café & Co. (Prod)");
  });

  it("strips colons and ASCII control characters and falls back when nothing remains", () => {
    expect(resolveTwoFactorIssuer("Acme: Context")).toBe("Acme Context");
    expect(resolveTwoFactorIssuer("Acme:Context")).toBe("Acme Context");
    expect(resolveTwoFactorIssuer("Acme\tContext\nLabs\u0000\u007f")).toBe("Acme Context Labs");
    expect(resolveTwoFactorIssuer(":::")).toBe("Cockpit Context");
    expect(resolveTwoFactorIssuer(":::", "Backup: Name")).toBe("Backup Name");
  });
});

describe("resolveTwoFactorLogoUrl", () => {
  it("resolves /pwa-512x512.png on the canonical HTTP(S) origin", () => {
    expect(resolveTwoFactorLogoUrl("https://context.example.com")).toBe(
      "https://context.example.com/pwa-512x512.png",
    );
    expect(resolveTwoFactorLogoUrl("https://context.example.com/nested/path?x=1#y")).toBe(
      "https://context.example.com/pwa-512x512.png",
    );
    expect(resolveTwoFactorLogoUrl("https://context.example.com:443/")).toBe(
      "https://context.example.com/pwa-512x512.png",
    );
    expect(resolveTwoFactorLogoUrl("http://localhost:3000")).toBe(
      "http://localhost:3000/pwa-512x512.png",
    );
    expect(resolveTwoFactorLogoUrl("https://context.example.com:8443")).toBe(
      "https://context.example.com:8443/pwa-512x512.png",
    );
  });

  it("returns null for missing, malformed, or non-HTTP(S) origins", () => {
    expect(resolveTwoFactorLogoUrl(undefined)).toBeNull();
    expect(resolveTwoFactorLogoUrl("")).toBeNull();
    expect(resolveTwoFactorLogoUrl("   ")).toBeNull();
    expect(resolveTwoFactorLogoUrl("not-a-url")).toBeNull();
    expect(resolveTwoFactorLogoUrl("javascript:alert(1)")).toBeNull();
    expect(resolveTwoFactorLogoUrl("data:image/png;base64,AAAA")).toBeNull();
  });
});

describe("formatTwoFactorTotpUri", () => {
  const baseUri =
    "otpauth://totp/Better%20Auth:alice%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=Better%20Auth&algorithm=SHA1&digits=6&period=30";

  it("formats the default display name and URL-encoded logo image param", () => {
    const uri = formatTwoFactorTotpUri(baseUri, {
      publicOrigin: "https://context.example.com",
    });

    expect(uri).toBe(
      "otpauth://totp/Cockpit%20Context:alice%40example.com" +
        "?secret=JBSWY3DPEHPK3PXP&algorithm=SHA1&digits=6&period=30" +
        "&issuer=Cockpit%20Context" +
        "&image=https%3A%2F%2Fcontext.example.com%2Fpwa-512x512.png",
    );
    const parsed = new URL(uri);
    expect(parsed.searchParams.get("secret")).toBe("JBSWY3DPEHPK3PXP");
    expect(parsed.searchParams.get("issuer")).toBe("Cockpit Context");
    expect(parsed.searchParams.get("image")).toBe("https://context.example.com/pwa-512x512.png");
    expect(parsed.search).not.toContain("issuer=Cockpit+Context");
  });

  it("formats a custom display name with spaces, special chars, and sanitized colons", () => {
    const uri = formatTwoFactorTotpUri(baseUri, {
      displayName: "Acme: Context & Labs (EU)",
      publicOrigin: "https://ctx.acme.example:8443/ignored",
    });

    expect(uri).toBe(
      "otpauth://totp/Acme%20Context%20%26%20Labs%20(EU):alice%40example.com" +
        "?secret=JBSWY3DPEHPK3PXP&algorithm=SHA1&digits=6&period=30" +
        "&issuer=Acme%20Context%20%26%20Labs%20(EU)" +
        "&image=https%3A%2F%2Fctx.acme.example%3A8443%2Fpwa-512x512.png",
    );
    const parsed = new URL(uri);
    const [rawIssuer] = parsed.pathname.slice(1).split(":");
    expect(decodeURIComponent(rawIssuer!)).toBe("Acme Context & Labs (EU)");
    expect(decodeURIComponent(rawIssuer!)).not.toContain(":");
    expect(parsed.searchParams.get("issuer")).toBe("Acme Context & Labs (EU)");
    expect(parsed.searchParams.get("image")).toBe("https://ctx.acme.example:8443/pwa-512x512.png");
  });

  it("handles percent-encoded label colons, account-only labels, and colons inside account names", () => {
    const encodedSep = formatTwoFactorTotpUri(
      "otpauth://totp/Old%20App%3Aalice%40example.com?secret=ABCDEF234567&issuer=Old+App",
      { displayName: "Northwind Context", publicOrigin: "https://nw.example.com" },
    );
    expect(encodedSep).toBe(
      "otpauth://totp/Northwind%20Context:alice%40example.com" +
        "?secret=ABCDEF234567&issuer=Northwind%20Context" +
        "&image=https%3A%2F%2Fnw.example.com%2Fpwa-512x512.png",
    );

    const noPrefix = formatTwoFactorTotpUri("otpauth://totp/alice%40example.com?secret=ABCDEF", {
      displayName: "Northwind Context",
      publicOrigin: "https://nw.example.com",
    });
    expect(noPrefix).toContain("otpauth://totp/Northwind%20Context:alice%40example.com?");

    const colonInAccount = formatTwoFactorTotpUri(
      "otpauth://totp/Old:tenant%3Aalice%40example.com?secret=ABCDEF",
      { displayName: "Northwind Context", publicOrigin: "https://nw.example.com" },
    );
    expect(colonInAccount).toContain(
      "otpauth://totp/Northwind%20Context:tenant%3Aalice%40example.com?",
    );
  });

  it("replaces pre-existing issuer and image params without duplication and omits image when origin is absent", () => {
    const uri = formatTwoFactorTotpUri(
      "otpauth://totp/Spoof:alice@example.com?secret=SECRET123&issuer=Spoof&image=https%3A%2F%2Fevil.test%2Flogo.png",
      { displayName: "Acme Context", publicOrigin: undefined },
    );
    expect(uri).toBe(
      "otpauth://totp/Acme%20Context:alice%40example.com?secret=SECRET123&issuer=Acme%20Context",
    );
    expect(new URL(uri).searchParams.get("image")).toBeNull();
  });

  it("rejects non-otpauth URIs", () => {
    expect(() =>
      formatTwoFactorTotpUri("https://example.com/totp", {
        publicOrigin: "https://context.example.com",
      }),
    ).toThrow(TypeError);
  });
});

describe("rewriteTwoFactorTotpResponse", () => {
  it("rewrites totpURI while preserving sibling response fields", () => {
    const json = vi.fn((body: Record<string, unknown>) => body);
    const result = rewriteTwoFactorTotpResponse(
      {
        context: {
          returned: {
            method: "totp",
            totpURI: "otpauth://totp/Better%20Auth:alice%40example.com?secret=JBSWY3DPEHPK3PXP",
            backupCodes: ["code-1", "code-2"],
          },
        },
        json,
      },
      { displayName: "Acme Context", publicOrigin: "https://context.example.com" },
    );

    expect(json).toHaveBeenCalledOnce();
    expect(result).toEqual({
      method: "totp",
      totpURI:
        "otpauth://totp/Acme%20Context:alice%40example.com" +
        "?secret=JBSWY3DPEHPK3PXP&issuer=Acme%20Context" +
        "&image=https%3A%2F%2Fcontext.example.com%2Fpwa-512x512.png",
      backupCodes: ["code-1", "code-2"],
    });
  });

  it("leaves non-TOTP responses and API errors untouched", () => {
    const json = vi.fn();
    expect(
      rewriteTwoFactorTotpResponse(
        { context: { returned: { method: "otp", backupCodes: ["c1"] } }, json },
        { displayName: "Acme Context", publicOrigin: "https://context.example.com" },
      ),
    ).toBeUndefined();
    expect(
      rewriteTwoFactorTotpResponse(
        {
          context: { returned: new APIError("BAD_REQUEST", { message: "Invalid password" }) },
          json,
        },
        { displayName: "Acme Context", publicOrigin: "https://context.example.com" },
      ),
    ).toBeUndefined();
    expect(json).not.toHaveBeenCalled();
  });
});
