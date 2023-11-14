import { APIError } from "better-auth/api";
import { revokeUserCredentials } from "./oauth-revocation.js";
import { deleteResetLinks, withCredentialSetupLock } from "./password-reset-links.js";
import { passwordWriteLockAcquiredAt } from "./password-write-lock.js";

/** Revoke sessions and credentials before the password reset writes. */
export async function revokeCredentialsBeforePasswordReset(ctx: {
  path?: string;
  body?: { token?: unknown };
  query?: { token?: unknown };
  context: {
    internalAdapter: {
      findVerificationValue: (id: string) => Promise<{ value: string; expiresAt: Date } | null>;
    };
  };
}): Promise<void> {
  if (ctx.path !== "/reset-password") return;
  const token = ctx.body?.token || ctx.query?.token;
  if (typeof token !== "string" || !token) return;
  let userId: string | undefined;
  try {
    const row = await ctx.context.internalAdapter.findVerificationValue(`reset-password:${token}`);
    if (row && !(row.expiresAt < new Date())) {
      userId = row.value;
      await revokeUserCredentials(row.value, { revokeSessions: true });
    }
  } catch (error) {
    console.error(
      "SECURITY password-reset preflight failed",
      userId ?? "unknown",
      error instanceof Error ? error.name : typeof error,
    );
    throw new APIError("SERVICE_UNAVAILABLE", {
      message:
        "We couldn't finish securing your account. Nothing was changed — try the link again.",
    });
  }
}

export function revokeCredentialsAfterPasswordReset(userId: string): Promise<void> {
  return revokeUserCredentials(userId, { revokeSessions: true });
}

/**
 * Deletes every reset link minted at or before the fence, under the user's
 * credential-setup lock. The fence is read once, here: the timestamp the
 * caller's password-write lock was granted. Later retries reuse it, so a
 * link requested after the change began always survives, whatever the
 * retries do. Outside a password write (direct `api.changePassword`
 * callers) there is no fence and every link of the user is deleted.
 */
export async function revokeResetLinksAfterPasswordChange(userId: string): Promise<void> {
  const createdAtLte = passwordWriteLockAcquiredAt();
  for (let attempt = 1; ; attempt += 1) {
    try {
      await withCredentialSetupLock(userId, (tx) => deleteResetLinks(tx, userId, { createdAtLte }));
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
    }
  }
}

/**
 * A finished password change's cleanup: its reset links always, and — only
 * when the change asked to sign out other devices — the sessions and
 * standing credentials too. Both phases are independent: each gets its own
 * retry budget, both are attempted even if the other exhausted its retries,
 * and the first error is rethrown after both ran.
 */
export async function revokeCredentialsAfterPasswordChange(
  target: PasswordChangeRevocationTarget,
): Promise<void> {
  let failure: unknown;
  try {
    await revokeResetLinksAfterPasswordChange(target.userId);
  } catch (error) {
    failure = error;
  }
  if (target.keepSessionToken !== undefined) {
    try {
      await revokeUserCredentials(target.userId, {
        revokeSessions: true,
        keepSessionToken: target.keepSessionToken,
      });
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
}

/**
 * Who a finished password change revokes, and the session it keeps. Any
 * *successful* `/change-password` qualifies: its reset links are dead
 * regardless of what the change does to other sessions. `keepSessionToken`
 * is the session the change issued — present exactly when the change asked
 * to sign out other sessions (`revokeOtherSessions: true`, which the web
 * settings form always sends), and that sweep keeps only this session.
 */
export type PasswordChangeRevocationTarget = {
  userId: string;
  keepSessionToken?: string;
};

const CHANGE_PASSWORD_PATH = "/change-password";

/**
 * The user whose reset links (and, with `revokeOtherSessions`, other
 * sessions and MCP credentials) a finished Better-Auth request should
 * revoke, with the session token the change issued to keep, or `null`.
 * Only a *successful* `/change-password` qualifies: a change that keeps
 * other sessions alive is the user saying the old password did not leak,
 * so only its stale links go.
 *
 * `returned` is the endpoint's result as an after-hook sees it: the JSON body
 * (`{ token, user }`) on success, an `APIError` on failure — which has no
 * `user`, so a rejected change never revokes anything. A success with
 * `revokeOtherSessions` always carries the new session's token.
 */
export function passwordChangeRevocationTarget(ctx: {
  path?: string;
  body?: unknown;
  returned?: unknown;
}): PasswordChangeRevocationTarget | null {
  if (ctx.path !== CHANGE_PASSWORD_PATH) return null;
  if (!isRecord(ctx.returned) || !isRecord(ctx.returned.user)) return null;
  const id = ctx.returned.user.id;
  if (typeof id !== "string" || id.length === 0) return null;
  if (!isRecord(ctx.body) || ctx.body.revokeOtherSessions !== true) return { userId: id };
  const token = ctx.returned.token;
  if (typeof token !== "string" || token.length === 0) return null;
  return { userId: id, keepSessionToken: token };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
