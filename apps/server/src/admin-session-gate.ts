import { checkAdminAuthority } from "@cockpit-context/api";
import { auth, type Session } from "@cockpit-context/auth";

type AdminSessionGateResult =
  | { ok: true; session: Session }
  | { ok: false; status: 401 | 403; error: string; errorDescription: string };

// This gate protects Better-Auth plugin endpoints whose request surface is
// reached without any oRPC context. It applies the single admin rule the oRPC
// `requireAdmin` / `requireAdminOr404` middleware apply (`checkAdminAuthority`
// in @cockpit-context/api: not banned, verified email, admin role, forced 2FA)
// and only maps the failure to this gate's response.
export async function requireVerifiedAdminSession(
  headers: Headers,
): Promise<AdminSessionGateResult> {
  let session: Session | null = null;
  try {
    // Cookies only, exactly as `sessionMiddleware` does for /rpc, and for the
    // same reason — see the long comment there. A Better-Auth plugin that adds
    // a bearer credential typically installs a before-hook that fires on ANY
    // endpoint carrying one and assigns `ctx.context.session`, which
    // `getSessionFromCtx` then short-circuits on. Without this delete such a
    // credential would authenticate as its owner here, and every surface behind
    // this gate would accept it — currently `/api/auth/admin/*`
    // (`better-auth-admin-gate.ts`) and the OpenAPI reference
    // (`api-reference-admin-gate.ts`), both of which can escalate privilege.
    //
    // These are cookie-authenticated admin-UI surfaces. Nothing legitimate
    // presents a bearer to them.
    const cookieOnly = new Headers(headers);
    cookieOnly.delete("authorization");
    session = (await auth.api.getSession({ headers: cookieOnly })) as Session | null;
  } catch {
    session = null;
  }

  if (!session?.user) {
    return {
      ok: false,
      status: 401,
      error: "unauthorized",
      errorDescription: "Authentication required",
    };
  }

  // The shared rule checks the current user’s ban, role, email and second factor.
  const authority = await checkAdminAuthority(session);
  if (!authority.ok) {
    if (authority.reason === "unauthenticated") {
      return {
        ok: false,
        status: 401,
        error: "unauthorized",
        errorDescription: "Authentication required",
      };
    }
    return {
      ok: false,
      status: 403,
      error: "access_denied",
      errorDescription:
        authority.reason === "two-factor"
          ? "Two-factor authentication setup is required"
          : "Verified admin access required",
    };
  }

  return { ok: true, session };
}
