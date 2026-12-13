/**
 * Better Auth owns the signed OAuth transaction. This plugin checks the scope
 * selection and records the approved scopes and proposal flags on the exact
 * grant before the authorization code is returned. A write failure withholds
 * the code and clears remembered consent so a retry shows the approval page.
 */
import { getOAuthProviderState } from "@better-auth/oauth-provider";
import prisma from "@cockpit-context/db";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { z } from "zod";
import {
  MCP_ADMIN_SCOPE,
  MCP_TOOL_SCOPES,
  type McpScope,
  mcpToolScopes,
  parseMcpScopes,
} from "./mcp-config";
import { checkMcpAdminTokenResponse, deriveMcpConsentReferenceId } from "./mcp-grant";
import {
  hasLiveMcpAdminAuthority,
  hasLiveSession,
  withUserCredentialTransaction,
} from "./oauth-revocation";

/** Better-Auth's consent endpoint path (router-relative). */
export const MCP_CONSENT_ENDPOINT_PATH = "/oauth2/consent";

export type McpGrantFlags = { allowPropose: boolean; autoApprove: boolean };

/** The three allowed states: query-only, propose, and auto-approve. */
export function normalizeMcpFlags(allowPropose: boolean, autoApprove: boolean): McpGrantFlags {
  return { allowPropose, autoApprove: allowPropose && autoApprove };
}

/** Proposal flag defaults within the scope the person approved. */
export const DEFAULT_MCP_GRANT_FLAGS: McpGrantFlags = { allowPropose: true, autoApprove: false };

function bodyRecord(body: unknown): Record<string, unknown> {
  return body !== null && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

/** The approval's flags; null when a present flag is not a boolean. */
export function consentFlagsOf(body: unknown): McpGrantFlags | null {
  const record = bodyRecord(body);
  const allowPropose = record.allowPropose ?? DEFAULT_MCP_GRANT_FLAGS.allowPropose;
  const autoApprove = record.autoApprove ?? DEFAULT_MCP_GRANT_FLAGS.autoApprove;
  if (typeof allowPropose !== "boolean" || typeof autoApprove !== "boolean") return null;
  return normalizeMcpFlags(allowPropose, autoApprove);
}

/**
 * OAuth's scope must be a subset of the signed request. The explicit tool choices can
 * narrow it further, e.g. selecting read only for a client that requested legacy mcp.
 */
export function consentScopesOf(body: unknown, signedQuery: string): McpScope[] | null {
  const { scope, mcpScopes } = bodyRecord(body);
  const requested = parseMcpScopes(new URLSearchParams(signedQuery).get("scope"));
  const accepted = typeof scope === "string" ? parseMcpScopes(scope) : requested;
  if (accepted.some((entry) => !requested.includes(entry))) return null;
  const offered = mcpToolScopes(accepted);
  const choice = z
    .array(z.enum(MCP_TOOL_SCOPES))
    .min(1)
    .max(MCP_TOOL_SCOPES.length)
    .safeParse(mcpScopes === undefined ? offered : mcpScopes);
  if (!choice.success || choice.data.some((entry) => !offered.includes(entry))) return null;
  if (
    offered.includes(MCP_ADMIN_SCOPE) &&
    (typeof scope !== "string" || !choice.data.includes(MCP_ADMIN_SCOPE))
  )
    return null;
  return [...new Set(choice.data)];
}

/** Whether the body approves (Better-Auth treats anything but `true` as a denial). */
export function consentAccepts(body: unknown): boolean {
  return bodyRecord(body).accept === true;
}

/**
 * Whether the consent endpoint answered with a redirect carrying an
 * authorization code (and no OAuth error).
 */
export function consentIssuedCode(returned: unknown): boolean {
  const record = bodyRecord(returned);
  if (record.redirect !== true || typeof record.url !== "string") return false;
  try {
    const params = new URL(record.url).searchParams;
    return params.has("code") && !params.has("error");
  } catch {
    return false;
  }
}

async function signedQueryOf(): Promise<string | null> {
  try {
    return (await getOAuthProviderState())?.query ?? null;
  } catch {
    return null;
  }
}

function invalidFlags(): APIError {
  return new APIError("BAD_REQUEST", {
    error: "invalid_request",
    error_description: "allowPropose and autoApprove must be booleans",
  });
}

/**
 * Records the approved permissions on the exact grant generation
 * `(userId, clientId, referenceId)`. Creates the grant when absent (code
 * exchange then reuses it), updates an active one, and leaves a tombstone
 * alone (code exchange rejects it): returns null for a tombstone. Throws on a
 * storage failure: the caller then withholds the code.
 */
export async function recordConsentedMcpGrantFlags(input: {
  userId: string;
  sessionId: string;
  clientId: string;
  referenceId: string;
  clientName: string | null;
  scopes: McpScope[];
  flags: McpGrantFlags;
}): Promise<{ grantId: string } | null> {
  const key = {
    userId_clientId_referenceId: {
      userId: input.userId,
      clientId: input.clientId,
      referenceId: input.referenceId,
    },
  };
  return withUserCredentialTransaction(input.userId, async (tx) => {
    if (!(await hasLiveSession(tx, input.userId, input.sessionId))) {
      throw new APIError("UNAUTHORIZED");
    }
    if (
      input.scopes.includes(MCP_ADMIN_SCOPE) &&
      !(await hasLiveMcpAdminAuthority(tx, input.userId))
    ) {
      throw new APIError("FORBIDDEN");
    }
    const permissions = {
      scopes: input.scopes,
      ...normalizeMcpFlags(
        input.scopes.includes("mcp:propose") && input.flags.allowPropose,
        input.flags.autoApprove,
      ),
    };
    // ON CONFLICT DO NOTHING: a racing create never aborts this transaction.
    const inserted = await tx.mcpGrant.createMany({
      data: [
        {
          userId: input.userId,
          clientId: input.clientId,
          referenceId: input.referenceId,
          clientName: input.clientName,
          ...permissions,
        },
      ],
      skipDuplicates: true,
    });
    const row = await tx.mcpGrant.findUnique({
      where: key,
      select: { id: true, revokedAt: true },
    });
    if (row === null) throw new Error("MCP grant missing after upsert");
    if (row.revokedAt !== null) return null;
    if (inserted.count === 0) {
      await tx.mcpGrant.updateMany({
        where: { id: row.id, revokedAt: null },
        data: { ...permissions, ...(input.clientName ? { clientName: input.clientName } : {}) },
      });
    }
    return { grantId: row.id };
  });
}

function errorClass(error: unknown): string {
  return error instanceof Error ? (error.constructor?.name ?? "Error") : typeof error;
}

/**
 * The Better-Auth plugin carrying the consent page's permissions into the grant.
 * Composed right after `mcp()`, so the provider's own before hook has
 * verified the signed query first.
 */
export function mcpConsentFlags({ secret }: { secret: string }) {
  return {
    id: "cockpit-context-mcp-consent-flags",
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === MCP_CONSENT_ENDPOINT_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            if (!consentAccepts(ctx.body)) return;
            if (consentFlagsOf(ctx.body) === null) throw invalidFlags();
            const query = await signedQueryOf();
            const scopes = query === null ? null : consentScopesOf(ctx.body, query);
            if (scopes === null) throw new APIError("BAD_REQUEST", { error: "invalid_scope" });
            if (scopes.includes(MCP_ADMIN_SCOPE)) {
              const session = await getSessionFromCtx(ctx);
              if (!session || !(await hasLiveMcpAdminAuthority(prisma, session.user.id))) {
                throw new APIError("FORBIDDEN");
              }
            }
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => ctx.path === "/oauth2/token",
          handler: createAuthMiddleware(async (ctx) => {
            const { scope, access_token: accessToken } = bodyRecord(ctx.context.returned);
            if (typeof scope === "string" && parseMcpScopes(scope).includes(MCP_ADMIN_SCOPE)) {
              await checkMcpAdminTokenResponse(accessToken);
            }
          }),
        },
        {
          matcher: (ctx) => ctx.path === MCP_CONSENT_ENDPOINT_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            if (!consentAccepts(ctx.body) || !consentIssuedCode(ctx.context.returned)) return;
            const flags = consentFlagsOf(ctx.body);
            if (flags === null) throw invalidFlags();
            const session = await getSessionFromCtx(ctx);
            const query = await signedQueryOf();
            const clientId = query === null ? null : new URLSearchParams(query).get("client_id");
            if (!session || !clientId) {
              // The endpoint itself required both; refusing keeps the code from the browser.
              throw new APIError("BAD_REQUEST", { error: "invalid_request" });
            }
            const scopes = query === null ? null : consentScopesOf(ctx.body, query);
            if (scopes === null) throw new APIError("BAD_REQUEST", { error: "invalid_scope" });
            const referenceId = deriveMcpConsentReferenceId({
              secret,
              sessionId: session.session.id,
              clientId,
            });
            try {
              const client = await prisma.oauthClient.findUnique({
                where: { clientId },
                select: { name: true },
              });
              await recordConsentedMcpGrantFlags({
                userId: session.user.id,
                sessionId: session.session.id,
                clientId,
                referenceId,
                clientName: client?.name ?? null,
                scopes,
                flags,
              });
            } catch (error) {
              console.error("[mcp-consent] recording the grant flags failed", errorClass(error));
              try {
                await ctx.context.adapter.deleteMany({
                  model: "oauthConsent",
                  where: [
                    { field: "clientId", value: clientId },
                    { field: "userId", value: session.user.id },
                    { field: "referenceId", value: referenceId },
                  ],
                });
              } catch (forgetError) {
                console.error(
                  "[mcp-consent] forgetting the remembered consent failed",
                  errorClass(forgetError),
                );
              }
              if (
                error instanceof APIError &&
                (error.status === "UNAUTHORIZED" || error.status === "FORBIDDEN")
              )
                throw error;
              throw new APIError("INTERNAL_SERVER_ERROR", { error: "server_error" });
            }
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}
