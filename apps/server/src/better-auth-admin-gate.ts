import type { Context } from "hono";

import { requireVerifiedAdminSession } from "./admin-session-gate";

// HTTP admin-plugin allowlist: empty. This app's clients use users.* oRPC,
// and its access matrix forbids impersonation and reading other users' sessions.
// users.invite calls auth.api.createUser server-side under its creation grant;
// it never crosses this HTTP gate. Deny every path and method, including future
// plugin endpoints, without parsing a permissive update-user body.
export async function betterAuthAdminGate(c: Context) {
  const result = await requireVerifiedAdminSession(c.req.raw.headers);
  if (!result.ok) {
    return c.json(
      { error: result.error, error_description: result.errorDescription },
      result.status,
    );
  }
  return c.json(
    {
      error: "USE_ORPC_USER_MANAGEMENT",
      error_description: "Use the oRPC users procedures for user management.",
    },
    403,
  );
}
