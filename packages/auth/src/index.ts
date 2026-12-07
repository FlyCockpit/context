import prisma from "@cockpit-context/db";
import {
  ADMIN_EMAILS,
  env,
  FORCE_SSO,
  resolveAppName,
  SSO_ENABLED,
} from "@cockpit-context/env/server";
import {
  isEmailConfigured,
  queueEmail,
  renderResetPassword,
  renderTwoFactorOtp,
  renderVerifyEmail,
  sendEmail,
} from "@cockpit-context/mailer";
import { BASE_ERROR_CODES, type BetterAuthOptions, betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getSession } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import { admin, genericOAuth, twoFactor } from "better-auth/plugins";
import {
  afterAccountCreate,
  afterUserUpdate,
  noteVerificationWrite,
} from "./account-activation.js";
import { adminPluginAccess } from "./admin-access.js";
import {
  enforceOauthRefreshRevokeFence,
  type OauthRevokePrisma,
  pruneArchiveUndoAfterOauthRevoke,
  snapshotOauthRevokeCandidates,
  snapshotOauthTokenRequest,
} from "./archive-undo-snapshot.js";
import { classifyAuthEmailError, createAuthEmailDispatcher } from "./auth-email-delivery.js";
import { announceIfUserBanned, announceUserSessionsRevoked } from "./ban.js";
import { bannedSessionGuard } from "./banned-session-guard.js";
import { revokeBootstrapToken } from "./bootstrap-token.js";
import { resolveAuthCookieConfig } from "./cookie-config.js";
import {
  passwordChangeRevocationTarget,
  revokeCredentialsAfterPasswordChange,
  revokeCredentialsAfterPasswordReset,
  revokeCredentialsBeforePasswordReset,
} from "./credential-revocation.js";
import { createCredentialSetupAdapter } from "./credential-setup-adapter.js";
import { resolveMcpPlugins } from "./mcp-plugins.js";
import { withUserCredentialTransaction } from "./oauth-revocation.js";
import { createPasswordPepper } from "./password-pepper.js";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "./password-policy.js";
import {
  isResetLinkRedeemable,
  recordResetLinkMailed,
  resetTokenOf,
} from "./password-reset-links.js";
import {
  fencePasswordSessionAfter,
  fencePasswordSessionBefore,
  recordSignUpCredential,
  recordTwoFactorChallenge,
} from "./password-sign-in-fence.js";
import {
  confirmPasswordWriteLocked,
  guardPasswordAccountCreate,
  guardPasswordAccountUpdate,
} from "./password-write-lock.js";
import {
  hasAnyUser,
  invalidateSignupAvailabilityCache,
  isSignupOpen,
} from "./signup-availability.js";
import {
  markSignUpCreatedUser,
  neutralizeSignUpResponse,
  SIGN_UP_EMAIL_PATH,
  signupOpenForRequest,
  snapshotSignUpRequest,
} from "./signup-response.js";
import { TWO_FACTOR_ALLOW_PASSWORDLESS_ENROLLMENT } from "./two-factor-policy.js";
import {
  resolveTwoFactorIssuer,
  rewriteTwoFactorTotpResponse,
  TWO_FACTOR_ENABLE_PATH,
  TWO_FACTOR_TOTP_URI_PATHS,
} from "./two-factor-totp-uri.js";
import { createUserCreateBeforeHook } from "./user-create-hook.js";
import { cleanupBeforeUserDeletion } from "./user-deletion-hooks.js";
import { withVerificationCallback } from "./verification-callback.js";

const ssoEnabled = SSO_ENABLED;
const forceSso = FORCE_SSO;
const isCrossOrigin = !!env.CORS_ORIGIN;
const twoFactorIssuer = resolveTwoFactorIssuer(resolveAppName());
const twoFactorPublicOrigin = env.CORS_ORIGIN ?? env.BETTER_AUTH_URL;
const cookieConfig = resolveAuthCookieConfig({
  betterAuthUrl: env.BETTER_AUTH_URL,
  nodeEnv: env.NODE_ENV,
  isCrossOrigin,
});
// Email is optional (docs/product.md). Without SMTP there is no way to
// prove an address, so verification is not required (new rows are created
// verified by the user-create hook below), and the reset/verification senders
// are not registered at all — Better-Auth then refuses those endpoints instead
// of "sending" mail that can never arrive. With SMTP the
// verification flow applies unchanged.
const emailConfigured = isEmailConfigured();

// Better-Auth emits "user input failed validation" cases (wrong password, unknown
// email, unverified email, etc.) at level=error. Those are normal end-user mistakes,
// not server faults — downgrade them to warn so production error dashboards stay
// signal-y. Anything we don't recognize keeps its original level.
const USER_INPUT_ERROR_PATTERN =
  /invalid (password|email|credentials|token|otp|two[- ]?factor)|user not found|email not verified|password is incorrect|account not found|failed to verify|already exists|too many (requests|attempts)/i;

type SendResetPassword = NonNullable<BetterAuthOptions["emailAndPassword"]>["sendResetPassword"];

const LOCALE_LOOKUP_TIMEOUT_MS = 5_000;

async function resolveUserLocaleBounded(
  userId: string,
  locale: string | null | undefined,
): Promise<string> {
  if (typeof locale === "string" && locale.length > 0) return locale;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const row = await Promise.race([
    prisma.user.findUnique({
      where: { id: userId },
      select: { locale: true },
    }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error("Auth email locale lookup timed out");
        err.name = "LocaleLookupTimeoutError";
        reject(err);
      }, LOCALE_LOOKUP_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  return row?.locale ?? "en-US";
}

const authEmailDelivery = createAuthEmailDispatcher(async (payload) => {
  if (!isEmailConfigured()) return;
  const resolvedLocale = await resolveUserLocaleBounded(payload.userId, payload.locale);
  if (payload.kind === "reset-password") {
    // `url` already points at Better-Auth's /api/auth/reset-password/:token
    // endpoint, which validates the token and redirects to the `redirectTo`
    // passed by the client (the web /$lang/reset-password page) with
    // `?token=` appended (or `?error=INVALID_TOKEN` on a bad token).
    const { subject, html } = renderResetPassword({
      url: payload.url,
      locale: resolvedLocale,
    });
    // Server-side retries happen inside sendEmail (up to 3 attempts within
    // SEND_DEADLINE_MS); failures are caught and logged by the dispatcher,
    // never surfaced to the requester.
    await sendEmail({
      to: payload.email,
      subject,
      html,
    });
    // The link went to the mailbox: spending it verifies the address, and it
    // stays spendable once the account is active. Recorded only after SMTP
    // accepted the mail.
    try {
      await recordResetLinkMailed({
        token: payload.token,
        userId: payload.userId,
        email: payload.email,
      });
    } catch (error) {
      console.error(
        `[auth] recording a mailed reset link failed (${classifyAuthEmailError(error)})`,
      );
    }
    return;
  }

  const { subject, html } = renderVerifyEmail({
    // `url` points at Better-Auth's /api/auth/verify-email endpoint, which
    // validates the token and then redirects to the `callbackURL` query
    // param — defaulting to `/` if nobody sets one. Rewrite it here (rather
    // than at each call site) so every verification email, whatever
    // triggered it, lands on the web /$lang/verify-email page with either a
    // confirmation or Better-Auth's `?error=` code.
    // CORS_ORIGIN is the web app's origin when it is served from a
    // different host than this API. Passing it makes the callback absolute
    // so the emailed link lands on the app, not on the API hostname.
    url: withVerificationCallback(payload.url, resolvedLocale, env.CORS_ORIGIN),
    locale: resolvedLocale,
  });
  await sendEmail({
    to: payload.email,
    subject,
    html,
  });
});

export const drainAuthEmailDeliveries = authEmailDelivery.drain;
export const pendingAuthEmailDeliveries = authEmailDelivery.inFlightCount;

const sendResetPassword: SendResetPassword = async ({ user, url, token }) => {
  // Deliver off the request path so password-reset requests for existing and
  // unknown accounts return the same status, body, and timing without waiting
  // on locale lookup or SMTP.
  authEmailDelivery.schedule({
    kind: "reset-password",
    userId: user.id,
    email: user.email,
    url,
    token,
    locale: "locale" in user && typeof user.locale === "string" ? user.locale : undefined,
  });
};

const emailVerification: BetterAuthOptions["emailVerification"] = {
  sendVerificationEmail: async ({ user, url }) => {
    // Deliver off the request path so free-address sign-ups and verification
    // resends never expose SMTP latency as an account-existence timing signal.
    authEmailDelivery.schedule({
      kind: "verification",
      userId: user.id,
      email: user.email,
      url,
      locale: "locale" in user && typeof user.locale === "string" ? user.locale : undefined,
    });
  },
  sendOnSignUp: true,
  // `requireEmailVerification` (on whenever this block is registered) rejects
  // a correct password on an unverified account. Without this, that rejection is a dead end: the
  // original link expires after an hour and nothing re-sends it. The login
  // form additionally links to /$lang/verify-email for the case where the
  // re-sent mail doesn't arrive either.
  sendOnSignIn: true,
};

export const passwordPepper = createPasswordPepper({
  secret: env.BETTER_AUTH_SECRET,
  previousSecret: env.BETTER_AUTH_SECRET_PREVIOUS,
});

export const auth = betterAuth({
  // Drives Better Auth's fallback TOTP issuer on `/two-factor/get-totp-uri`
  // (cookies keep their explicit `cookieConfig.cookiePrefix` and MCP/JWT
  // issuers keep `<BETTER_AUTH_URL>/api/auth`).
  appName: twoFactorIssuer,
  // Reset consumption, mailbox proof and password commit share one transaction.
  // Signup locale reads and SMTP retain Better Auth's nontransactional behavior.
  database: createCredentialSetupAdapter({ emailConfigured }),

  logger: {
    log(level, message, ...args) {
      const effective =
        level === "error" && USER_INPUT_ERROR_PATTERN.test(message) ? "warn" : level;
      if (effective === "error") console.error(`[auth] ${message}`, ...args);
      else if (effective === "warn") console.warn(`[auth] ${message}`, ...args);
      else if (effective === "info") console.info(`[auth] ${message}`, ...args);
    },
  },

  trustedOrigins: isCrossOrigin ? [env.CORS_ORIGIN!, env.BETTER_AUTH_URL] : [env.BETTER_AUTH_URL],
  user: {
    additionalFields: {
      // Surface the Prisma `User.locale` column on the typed session so the
      // web app can read `session.user.locale` (and the i18n hook can sync it
      // into i18next). Default mirrors the Prisma `@default("en-US")` so a
      // user who hasn't picked a locale reads as en-US.
      locale: {
        type: "string",
        required: false,
        defaultValue: "en-US",
        input: false, // not settable via signUp/updateUser; goes through the dedicated procedure
      },
      operationalAlerts: {
        type: "boolean",
        required: false,
        defaultValue: true,
        input: false,
      },
    },
  },
  emailAndPassword: {
    password: { hash: passwordPepper.hash, verify: passwordPepper.verify },
    enabled: !forceSso,
    requireEmailVerification: emailConfigured,
    // ./password-policy.ts: the same numbers the web's new-password forms
    // validate against and show under the field. The login form deliberately
    // does not, since an account created under an older policy must still be
    // able to authenticate.
    minPasswordLength: PASSWORD_MIN_LENGTH,
    maxPasswordLength: PASSWORD_MAX_LENGTH,
    revokeSessionsOnPasswordReset: true,
    ...(emailConfigured ? { sendResetPassword } : {}),
    onPasswordReset: async ({ user }) => {
      // Defense in depth after Better Auth commits the password and session deletion.
      let revocationFailure: { error: unknown } | undefined;
      try {
        await revokeCredentialsAfterPasswordReset(user.id);
      } catch (err) {
        console.error(
          "SECURITY password-reset after-sweep failed",
          user.id,
          err instanceof Error ? err.name : typeof err,
        );
        revocationFailure = { error: err };
      } finally {
        // Register-before-read streams admitted during the sweep must also close.
        // Still tear down existing exchanges if every revocation attempt failed.
        announceUserSessionsRevoked(user.id);
      }
      if (revocationFailure) throw revocationFailure.error;
    },
  },
  ...(emailConfigured ? { emailVerification } : {}),
  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,
  session: {
    // session:30d, refresh every 1d
    expiresIn: 60 * 60 * 24 * 30,
    updateAge: 60 * 60 * 24,
    // Session consumers must see revocations and role changes on the next request,
    // including requests carrying previously issued cache cookies.
    cookieCache: {
      enabled: false,
    },
  },
  advanced: {
    // Emit `__Host-cockpit-context.*` on HTTPS/production (Secure, Path=/, no Domain)
    // and plain `cockpit-context.*` on plain-HTTP dev/test (./cookie-config.ts).
    ...cookieConfig,
  },
  // Better-Auth ships its own rate limiter, enabled by default in production
  // only. We turn it OFF and rely on the limiters in
  // `apps/server/src/rate-limit.ts`, which cover the same routes. This is a
  // consolidation, not a removal — see docs/development.md.
  //
  // Why: the built-in limiter defaults to `storage: "memory"` and keys on
  // `${ip}|${path}`. Two problems compound in a real deployment.
  //   1. Memory storage is per-process, so the effective limit multiplies by
  //      replica count and resets on every deploy.
  //   2. Its IP resolution returns null when `X-Forwarded-For` carries more
  //      than one entry and no `trustedProxies` is configured — the normal
  //      case behind Render or any two-hop proxy. The key then degenerates to
  //      the literal string "no-trusted-ip", SHARED BY EVERY CLIENT. Its
  //      built-in rule of 3 sign-ins per 10s would then apply to the whole
  //      deployment at once: a self-inflicted outage that is also no defense,
  //      announced by a single startup warning.
  // The limiters in apps/server are in-memory too (Cockpit Context runs exactly one app
  // replica — docs/hosting.md), but key on the app's own proxy-aware
  // `resolveClientIp`, one bucket per surface, and are tunable via
  // RATE_LIMIT_* env vars. Running both would double-count
  // and make 429s impossible to attribute.
  //
  // If you re-enable this, configure `advanced.ipAddress.trustedProxies` AND
  // a `secondaryStorage` first — the defaults are not safe behind a proxy.
  rateLimit: { enabled: false },
  hooks: {
    // Sign-up answers byte-identically for a free and a registered address,
    // so it is no account-existence oracle (./signup-response.ts).
    before: createAuthMiddleware(async (ctx) => {
      // Run before plugin hooks can resolve a signed cache copy. Anonymous
      // credential/token exchanges must still work with an old browser cookie.
      // Mixed endpoints (e.g. 2FA verification) are checked when they carry a
      // session token; without one, their anonymous challenge flow continues.
      const anonymous =
        ctx.path.startsWith("/sign-in/") ||
        ctx.path.startsWith("/sign-up/") ||
        ctx.path.startsWith("/callback/") ||
        ctx.path.startsWith("/oauth2/callback/") ||
        [
          "/sign-out",
          "/reset-password",
          "/request-password-reset",
          "/send-verification-email",
          "/oauth2/token",
          "/oauth2/register",
          "/oauth2/introspect",
          "/oauth2/revoke",
        ].includes(ctx.path);
      if (ctx.request && !["GET", "HEAD", "OPTIONS"].includes(ctx.method ?? "GET") && !anonymous) {
        const token = await ctx.getSignedCookie(
          ctx.context.authCookies.sessionToken.name,
          ctx.context.secret,
        );
        if (token) {
          // No secondaryStorage is configured: findSession reads the DB row.
          // A failed lookup throws before any write or cookie renewal.
          const live = await ctx.context.internalAdapter.findSession(token);
          if (!live || live.session.expiresAt <= new Date()) {
            ctx.context.session = null;
            deleteSessionCookie(ctx);
            // Before-hook errors bypass dispatch's normal header merge in 1.7.29.
            throw new APIError(
              "UNAUTHORIZED",
              { message: "Unauthorized", code: "UNAUTHORIZED" },
              ctx.responseHeaders,
            );
          }
          ctx.context.session = live;
        }
      }

      // Compare before ban/policy plugin hooks or any recovery side effects.
      // Reuse the authoritative live session above when it was resolved.
      const expected = ["/get-session", "/sign-out"].includes(ctx.path)
        ? null
        : ctx.headers?.get("X-Expected-User");
      if (expected) {
        // The underlying resolver propagates lookup failures; the convenience
        // getSessionFromCtx helper would swallow them as anonymity.
        const session =
          ctx.context.session ??
          (await getSession()({
            ...ctx,
            headers: ctx.headers ?? ctx.request?.headers ?? new Headers(),
            method: "GET",
            asResponse: false,
            returnHeaders: false,
            returnStatus: false,
            query: {},
          }).catch(() => {
            throw new APIError("SERVICE_UNAVAILABLE", {
              code: "SESSION_UNAVAILABLE",
              message: "Session verification unavailable",
            });
          }));
        if (session?.user.id && session.user.id !== expected) {
          throw new APIError("CONFLICT", {
            code: "IDENTITY_CHANGED",
            message: "Document identity changed",
          });
        }
      }

      if (ctx.path === "/reset-password") {
        // Mirror 1.7.29's body/query token fallback and expiry comparison.
        const token = resetTokenOf(ctx);
        if (token) {
          try {
            // Judge invite activation before the pre-sweep deletes live sessions:
            // a shown link must not become redeemable because we signed its owner out.
            if (!(await isResetLinkRedeemable(token, { emailConfigured }))) {
              throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_TOKEN);
            }
            // The early sweep is independent; reset token/proof/password writes roll back together.
            await revokeCredentialsBeforePasswordReset(ctx);
          } catch (error) {
            if (error instanceof APIError) throw error;
            console.error(
              "SECURITY password-reset preflight failed",
              "unknown",
              error instanceof Error ? error.name : typeof error,
            );
            throw new APIError("SERVICE_UNAVAILABLE", {
              message:
                "We couldn't finish securing your account. Nothing was changed — try the link again.",
            });
          }
        }
      }

      if (ctx.path === SIGN_UP_EMAIL_PATH) {
        await snapshotSignUpRequest(ctx, {
          emailVerificationRequired: emailConfigured,
          isSignupOpen,
        });
      }

      if (ctx.path === "/oauth2/revoke") {
        await snapshotOauthRevokeCandidates({
          prisma: prisma as unknown as OauthRevokePrisma,
          ctx,
        });
      }

      if (ctx.path === TWO_FACTOR_ENABLE_PATH && ctx.body && typeof ctx.body === "object") {
        // Never allow callers to override the deployment's configured TOTP issuer.
        (ctx.body as Record<string, unknown>).issuer = twoFactorIssuer;
      }

      if (ctx.path === "/oauth2/token") {
        await snapshotOauthTokenRequest({
          prisma: prisma as unknown as OauthRevokePrisma,
          ctx,
        });
      }
    }),
    after: createAuthMiddleware(async (ctx) => {
      const target = passwordChangeRevocationTarget({
        path: ctx.path,
        body: ctx.body,
        returned: ctx.context.returned,
      });
      if (target) {
        try {
          await revokeCredentialsAfterPasswordChange(target);
        } catch (error) {
          console.error(
            "SECURITY change-password after-sweep failed",
            target.userId,
            error instanceof Error ? error.name : typeof error,
          );
          throw error;
        } finally {
          announceUserSessionsRevoked(target.userId);
        }
      }

      if (ctx.path === SIGN_UP_EMAIL_PATH) {
        return neutralizeSignUpResponse(ctx, { emailVerificationRequired: emailConfigured });
      }

      if (ctx.path === "/oauth2/revoke") {
        await pruneArchiveUndoAfterOauthRevoke({
          prisma: prisma as unknown as OauthRevokePrisma,
          lockAndRun: withUserCredentialTransaction,
          ctx,
        });
      }

      if (TWO_FACTOR_TOTP_URI_PATHS.has(ctx.path)) {
        return rewriteTwoFactorTotpResponse(ctx, {
          displayName: twoFactorIssuer,
          publicOrigin: twoFactorPublicOrigin,
        });
      }

      if (ctx.path === "/oauth2/token") {
        await enforceOauthRefreshRevokeFence({
          prisma: prisma as unknown as OauthRevokePrisma,
          lockAndRun: withUserCredentialTransaction,
          ctx,
        });
      }
    }),
  },
  plugins: [
    // First, so a banned user's surviving session is refused on every
    // `/api/auth/*` route (sign-out excepted) before any other plugin's
    // before hook runs (./banned-session-guard.ts).
    bannedSessionGuard(),
    admin({
      defaultRole: "user",
      // No impersonation, admin password/email resets or session listing:
      // admins cannot act as another user (docs/access-matrix.md).
      ...adminPluginAccess,
    }),
    twoFactor({
      issuer: twoFactorIssuer,
      // SSO-only users have no credential password to confirm. Better Auth
      // still requires a password whenever a credential account exists, so
      // this lets an authenticated SSO session enroll without weakening the
      // password-confirmation boundary for email/password accounts.
      allowPasswordless: TWO_FACTOR_ALLOW_PASSWORDLESS_ENROLLMENT,
      // Email OTP as a second factor — only wired when SMTP is configured.
      // TOTP + backup codes always remain available regardless.
      //
      // Caveat (documented, mitigated elsewhere): Better-Auth's send-otp
      // endpoint catches a thrown/rejected sendOTP and still returns
      // { status: true } (otp/index.ts) — it will NOT surface an SMTP failure to
      // the caller. The login challenge therefore preflights SMTP reachability
      // via `auth.verifyEmailTransport` (→ mailer `verifyTransport()`) before
      // claiming a code was sent. Since a failure here can never reach the
      // caller, the code is mailed after the response (queueEmail: bounded,
      // in memory, failures logged), so a slow relay never holds the request.
      ...(emailConfigured
        ? {
            otpOptions: {
              // Hash codes at rest rather than storing them in plaintext
              // (Better-Auth's default).
              storeOTP: "hashed" as const,
              sendOTP: async ({
                user,
                otp,
              }: {
                user: { id: string; email: string };
                otp: string;
              }) => {
                // additionalFields like `locale` aren't on the callback's typed
                // user shape — fetch the row so the code email is localized
                // (renderer falls back to en-US for missing/unsupported values).
                const row = await prisma.user.findUnique({
                  where: { id: user.id },
                  select: { locale: true },
                });
                const { subject, html } = renderTwoFactorOtp({
                  otp,
                  locale: row?.locale ?? "en-US",
                });
                queueEmail({ to: user.email, subject, html }, "two-factor code");
              },
            },
          }
        : {}),
    }),
    // MCP OAuth (docs/mcp.md): the OAuth provider, JWT signing, the
    // consent page's propose/auto-approve flags and CIMD clients. Bearer
    // credentials are accepted only on /mcp (apps/server/src/mcp/); the
    // `bearer` plugin is never installed.
    ...resolveMcpPlugins({ baseUrl: env.BETTER_AUTH_URL, secret: env.BETTER_AUTH_SECRET }),
    ...(ssoEnabled && env.SSO_CLIENT_ID && env.SSO_CLIENT_SECRET && env.SSO_ISSUER
      ? [
          genericOAuth({
            config: [
              {
                providerId: "sso",
                discoveryUrl: `${env.SSO_ISSUER}/.well-known/openid-configuration`,
                clientId: env.SSO_CLIENT_ID,
                clientSecret: env.SSO_CLIENT_SECRET,
                scopes: ["openid", "profile", "email"],
              },
            ],
          }),
        ]
      : []),
  ],
  databaseHooks: {
    account: {
      create: {
        before: async (account, context) => {
          guardPasswordAccountCreate(account, context);
          recordSignUpCredential(account, context);
        },
        after: async (account) => {
          await confirmPasswordWriteLocked({ hash: passwordPepper.hash });
          await afterAccountCreate(account);
        },
      },
      update: {
        before: async (data) => guardPasswordAccountUpdate(data),
        after: async () => confirmPasswordWriteLocked({ hash: passwordPepper.hash }),
      },
    },
    session: {
      create: {
        before: async (session, context) => fencePasswordSessionBefore(session, context),
        after: async (session, context) => fencePasswordSessionAfter(session, context),
      },
    },
    verification: {
      create: { after: async (verification) => recordTwoFactorChallenge(verification) },
    },
    user: {
      delete: {
        before: async (user) => {
          await cleanupBeforeUserDeletion(user.id);
        },
        after: async () => {
          invalidateSignupAvailabilityCache();
        },
      },
      update: {
        before: async (data, context) => noteVerificationWrite(data, context),
        after: async (user, context) => {
          await afterUserUpdate(user, context);
          invalidateSignupAvailabilityCache();
          // The admin plugin's `/admin/ban-user` and `/admin/update-user`
          // ban through here. Better-Auth runs this hook after the write
          // commits, so a listener that re-reads the user sees the ban.
          // Closes the user's open subscriptions (./ban.ts).
          // The adapter hands over null when the row vanished mid-update.
          if (user) announceIfUserBanned(user);
        },
      },
      create: {
        before: createUserCreateBeforeHook({
          emailConfigured,
          adminEmails: ADMIN_EMAILS,
          isSignupOpen: (ctx) => signupOpenForRequest(ctx, isSignupOpen),
          hasAnyUser: () => hasAnyUser({ fresh: true }),
        }),
        after: async (_user, ctx) => {
          // While sign-up is closed, the sign-up after-hook lets a 200 stand
          // only when this fired (./signup-response.ts).
          markSignUpCreatedUser(ctx);
          // An account exists now: the first-admin bootstrap is closed for
          // good, so the one-time token is spent (./bootstrap-token.ts).
          revokeBootstrapToken();
          invalidateSignupAvailabilityCache();
        },
      },
    },
  },
});

export type Session = typeof auth.$Infer.Session;
