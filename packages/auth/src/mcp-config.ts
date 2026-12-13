import { DEFAULT_LOCALE, type Locale } from "@cockpit-context/config/locales";

/**
 * Pure MCP OAuth configuration (docs/mcp.md), ported from
 * ws-model-proxy's `mcp-config.ts`. Each tool requires an explicit capability.
 *
 * Everything is derived from `BETTER_AUTH_URL` and named constants, never
 * new env vars: one canonical MCP resource (`<origin>/mcp`), the issuer
 * (`<origin>/api/auth`), and fixed token lifetimes. The derivations take
 * explicit inputs so tests can compute them for any origin.
 */

/** Resource-bound MCP access JWT lifetime: 10 minutes. */
export const MCP_ACCESS_TOKEN_LIFETIME_SECONDS = 10 * 60;

/** Rolling refresh-token inactivity lifetime: 72 hours. */
export const MCP_REFRESH_INACTIVITY_LIFETIME_SECONDS = 72 * 60 * 60;

/** Cached refresh-response retry window: 30 seconds. */
export const MCP_REFRESH_RETRY_WINDOW_SECONDS = 30;

/** Client ID Metadata Documents, pinned to the MCP 2026-07-28 profile. */
export const MCP_METADATA_PROFILE = "mcp-2026-07-28";

/** Existing OAuth clients can still use the original non-admin scope. */
export const MCP_LEGACY_SCOPE = "mcp";
export const MCP_DEFAULT_SCOPES = ["mcp:read", "mcp:propose"] as const;
export const MCP_ADMIN_SCOPE = "mcp:admin";
export const MCP_TOOL_SCOPES = [...MCP_DEFAULT_SCOPES, MCP_ADMIN_SCOPE] as const;
export type McpScope = (typeof MCP_TOOL_SCOPES)[number];

export const MCP_SCOPES = [...MCP_TOOL_SCOPES, MCP_LEGACY_SCOPE, "offline_access"] as const;

/** Admin must be requested at client registration and explicitly approved by an admin. */
export const MCP_CLIENT_REGISTRATION_DEFAULT_SCOPES = [
  MCP_LEGACY_SCOPE,
  ...MCP_DEFAULT_SCOPES,
  "offline_access",
] as const;

/** OAuth issuer / authorization-server base: `<origin>/api/auth`. */
export function canonicalMcpIssuer(baseUrl: string): string {
  return new URL("/api/auth", baseUrl).toString();
}

/** RFC 8707 resource identifier for this MCP server: `<origin>/mcp`. */
export function canonicalMcpResource(baseUrl: string): string {
  return new URL("/mcp", baseUrl).toString();
}

/** Locale-prefixed MCP login route (`/$lang/mcp-login`). */
export function mcpLoginPagePath(locale: Locale = DEFAULT_LOCALE): string {
  return `/${locale}/mcp-login`;
}

/** Locale-prefixed MCP consent route (`/$lang/mcp-consent`). */
export function mcpConsentPagePath(locale: Locale = DEFAULT_LOCALE): string {
  return `/${locale}/mcp-consent`;
}

/**
 * Split/deduplicate an OAuth `scope` claim (space-separated string or list).
 * Splits on the ASCII space only and never trims tokens into validity: a
 * string with leading/trailing whitespace grants nothing.
 */
export function parseMcpScopes(scope: string | readonly string[] | null | undefined): string[] {
  if (typeof scope === "string") {
    if (scope !== scope.trim()) return [];
    return [...new Set(scope.split(" ").filter((entry) => entry.length > 0))];
  }
  return [...new Set(scope ?? [])];
}

/** Interpret only the supported MCP scopes. The legacy scope never expands to admin. */
export function mcpToolScopes(scopes: readonly string[]): McpScope[] {
  const legacy = scopes.includes(MCP_LEGACY_SCOPE);
  return MCP_TOOL_SCOPES.filter(
    (scope) => scopes.includes(scope) || (legacy && scope !== MCP_ADMIN_SCOPE),
  );
}
