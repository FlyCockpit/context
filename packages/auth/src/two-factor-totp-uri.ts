import { DEFAULT_APP_NAME } from "@cockpit-context/env/app-name";
import { isAPIError } from "better-auth/api";

const TWO_FACTOR_LOGO_PATH = "/pwa-512x512.png";
export const TWO_FACTOR_ENABLE_PATH = "/two-factor/enable";
const TWO_FACTOR_GET_TOTP_URI_PATH = "/two-factor/get-totp-uri";
export const TWO_FACTOR_TOTP_URI_PATHS = new Set<string>([
  TWO_FACTOR_ENABLE_PATH,
  TWO_FACTOR_GET_TOTP_URI_PATH,
]);

export interface TwoFactorTotpUriOptions {
  /** Configured deployment display name (`resolveAppName()`); defaults to product name. */
  displayName?: string | null;
  /** Deployment's public web origin (`env.CORS_ORIGIN ?? env.BETTER_AUTH_URL`). */
  publicOrigin?: string | null;
}

type TwoFactorAfterHookContext = {
  context: { returned?: unknown };
  json: (body: Record<string, unknown>) => unknown;
};

/**
 * Replace colons (reserved separator in Key URI Format `issuer:account` labels)
 * and ASCII control characters with spaces, then collapse and trim whitespace.
 */
function sanitizeIssuer(value: string | null | undefined): string {
  if (!value) return "";
  let cleaned = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const ch = value[i]!;
    if (ch === ":" || code <= 0x1f || code === 0x7f) {
      cleaned += " ";
    } else {
      cleaned += ch;
    }
  }
  return cleaned.replace(/\s+/g, " ").trim();
}

/**
 * Resolve the human-readable TOTP issuer from the deployment's configured
 * display name. Never returns a slug or a value containing a colon.
 */
export function resolveTwoFactorIssuer(
  displayName?: string | null,
  fallback: string = DEFAULT_APP_NAME,
): string {
  return sanitizeIssuer(displayName) || sanitizeIssuer(fallback) || DEFAULT_APP_NAME;
}

/**
 * Build the absolute URL of the 512px PNG logo served by the web app on the
 * deployment's public origin, or `null` if no valid HTTP(S) origin is supplied.
 */
export function resolveTwoFactorLogoUrl(publicOrigin?: string | null): string | null {
  const trimmed = publicOrigin?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  return `${parsed.origin}${TWO_FACTOR_LOGO_PATH}`;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractAccountFromLabel(rawLabel: string): string {
  const literalColon = rawLabel.indexOf(":");
  if (literalColon !== -1) {
    return safeDecodeURIComponent(rawLabel.slice(literalColon + 1));
  }
  const encodedColon = rawLabel.search(/%3a/i);
  if (encodedColon !== -1) {
    return safeDecodeURIComponent(rawLabel.slice(encodedColon + 3));
  }
  return safeDecodeURIComponent(rawLabel);
}

/**
 * Single shared helper for every `otpauth://` URI emitted by this app.
 *
 * Post-processes a Better Auth `totpURI` (rather than patching Better Auth) so:
 * - the label (`<issuer>:<account>`) and `issuer=` param always come from the
 *   configured display name (never a slug, never containing a colon);
 * - query values use RFC 3986 percent-encoding (`%20`, never `+`), which every
 *   TOTP authenticator app decodes consistently;
 * - the `image=` query parameter carries the URL-encoded absolute PNG logo URL
 *   on this deployment's public origin when available.
 */
export function formatTwoFactorTotpUri(
  totpUri: string,
  options: TwoFactorTotpUriOptions = {},
): string {
  const parsed = new URL(totpUri);
  if (
    parsed.protocol !== "otpauth:" ||
    (parsed.hostname !== "totp" && parsed.hostname !== "hotp")
  ) {
    throw new TypeError(`Expected an otpauth://totp or otpauth://hotp URI, got "${totpUri}"`);
  }

  const issuer = resolveTwoFactorIssuer(options.displayName);
  const logoUrl = resolveTwoFactorLogoUrl(options.publicOrigin);

  const rawLabel = parsed.pathname.replace(/^\/+/, "");
  const account = extractAccountFromLabel(rawLabel);
  const encodedIssuer = encodeURIComponent(issuer);
  const label =
    account.length > 0 ? `${encodedIssuer}:${encodeURIComponent(account)}` : encodedIssuer;

  const params: Array<[string, string]> = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    const lower = key.toLowerCase();
    if (lower === "issuer" || lower === "image") continue;
    params.push([key, value]);
  }
  params.push(["issuer", issuer]);
  if (logoUrl) {
    params.push(["image", logoUrl]);
  }

  const query = params
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");

  return `otpauth://${parsed.hostname}/${label}?${query}`;
}

/**
 * After-hook for `/two-factor/enable` and `/two-factor/get-totp-uri`: rewrites
 * `totpURI` through {@link formatTwoFactorTotpUri} while leaving errors and
 * non-TOTP responses (e.g. `method: "otp"`) untouched.
 */
export function rewriteTwoFactorTotpResponse(
  ctx: TwoFactorAfterHookContext,
  options: TwoFactorTotpUriOptions,
): unknown {
  const returned = ctx.context.returned;
  if (!returned || typeof returned !== "object" || isAPIError(returned)) {
    return;
  }
  const record = returned as Record<string, unknown>;
  if (typeof record.totpURI !== "string" || record.totpURI.length === 0) {
    return;
  }
  return ctx.json({
    ...record,
    totpURI: formatTwoFactorTotpUri(record.totpURI, options),
  });
}
