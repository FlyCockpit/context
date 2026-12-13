import {
  MCP_ADMIN_SCOPE,
  MCP_LEGACY_SCOPE,
  type McpScope,
  mcpToolScopes,
  parseMcpScopes,
} from "@cockpit-context/auth/mcp-config";
import { isAdminRole } from "@cockpit-context/auth/roles";
import { Button } from "@cockpit-context/ui/components/button";
import { Skeleton } from "@cockpit-context/ui/components/skeleton";
import { useQuery } from "@tanstack/react-query";
import { Globe } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { McpScopeFields } from "@/components/access/flag-switches";
import { AuthCard, AuthScreen } from "@/components/auth/auth-screen";
import { ClientTile } from "@/components/mcp/client-tile";
import { useAuthSession } from "@/hooks/use-auth-session";
import { authClient } from "@/lib/auth-client";
import {
  isLoopbackHost,
  parseMcpOAuthSearch,
  resolveOauthRedirectUrl,
  signedRedirectHost,
  toMcpPublicClientInfo,
} from "@/lib/mcp-oauth-search";

/** Better Auth attaches the signed authorization query to the consent request. */
type ConsentBody = NonNullable<Parameters<typeof authClient.oauth2.consent>[0]> & {
  mcpScopes?: McpScope[];
  autoApprove?: boolean;
};

type Phase = "review" | "submitting" | "denied" | "invalid";

export function McpConsentPage({ rawSearch }: { rawSearch: string }) {
  const { t } = useTranslation(["auth"]);
  const info = parseMcpOAuthSearch(rawSearch);
  const redirectHost = signedRedirectHost(rawSearch);
  const [phase, setPhase] = useState<Phase>("review");
  const session = useAuthSession();
  // The person's choice only, never read from the URL the client built.
  const [scopes, setScopes] = useState<McpScope[]>(["mcp:read"]);
  const [autoApprove, setAutoApprove] = useState(false);
  const requested = parseMcpScopes(new URLSearchParams(rawSearch).get("scope"));
  const canAdmin =
    session.state.status === "authenticated" && isAdminRole(session.state.session.user.role);
  const available = mcpToolScopes(requested).filter(
    (scope) => scope !== MCP_ADMIN_SCOPE || canAdmin,
  );
  const selected = scopes.filter((scope) => available.includes(scope));

  const client = useQuery({
    queryKey: ["mcp-consent-client", info.clientId, rawSearch],
    enabled: info.usable,
    retry: false,
    queryFn: async () => {
      const result = await authClient.oauth2.publicClient({
        query: { client_id: info.clientId ?? "" },
      });
      if (result.error) throw result.error;
      return toMcpPublicClientInfo(result.data);
    },
  });

  const submit = async (accept: boolean) => {
    if (accept && selected.length === 0) return;
    setPhase("submitting");
    try {
      const oauthScopes = requested.filter(
        (scope) =>
          scope === "offline_access" ||
          selected.some((item) => item === scope) ||
          (scope === MCP_LEGACY_SCOPE && selected.some((item) => !requested.includes(item))),
      );
      const body: ConsentBody = accept
        ? { accept, scope: oauthScopes.join(" "), mcpScopes: selected, autoApprove }
        : { accept };
      const result = await authClient.oauth2.consent(body);
      const url = result.error ? null : resolveOauthRedirectUrl(result.data);
      if (url !== null) {
        window.location.assign(url);
        return;
      }
      setPhase(accept || result.error ? "invalid" : "denied");
    } catch {
      setPhase("invalid");
    }
  };

  if (phase === "denied") {
    return (
      <AuthCard
        title={t("auth:mcpConsent.deniedTitle")}
        description={t("auth:mcpConsent.deniedDescription")}
      >
        {null}
      </AuthCard>
    );
  }
  if (
    phase === "invalid" ||
    !info.usable ||
    redirectHost === null ||
    client.isError ||
    (client.isSuccess && client.data === null)
  ) {
    return (
      <AuthCard
        title={t("auth:mcpConsent.invalidTitle")}
        description={t("auth:mcpConsent.invalidDescription")}
      >
        {null}
      </AuthCard>
    );
  }
  if (client.isPending || phase === "submitting") {
    return (
      <AuthScreen>
        <div className="w-full max-w-md space-y-4">
          <Skeleton className="mx-auto h-8 w-48" />
          <Skeleton className="h-6 w-full" />
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
        </div>
      </AuthScreen>
    );
  }

  const clientName =
    client.data?.name ?? client.data?.clientId ?? t("auth:mcpConsent.unknownClient");
  const email = session.state.status === "authenticated" ? session.state.session.user.email : null;
  return (
    <AuthCard
      title={t("auth:mcpConsent.title")}
      description={
        email ? (
          <span className="block min-w-0 break-words">
            {t("auth:mcpConsent.signedInAs", { email })}
          </span>
        ) : (
          t("auth:mcpConsent.description")
        )
      }
    >
      <ClientTile name={clientName} caption={t("auth:mcpConsent.wantsAccess")} />
      <div className="flex min-w-0 items-start gap-2 text-sm">
        <Globe aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 space-y-0.5">
          {/* The host wraps as one unit (it breaks inside only when it is
              wider than the line), so a phone never shows "12 / 7.0.0.1". */}
          <p className="min-w-0 break-words text-muted-foreground">
            {t("auth:mcpConsent.returnsTo")}{" "}
            <span
              className="inline-block max-w-full break-all font-mono font-medium text-foreground"
              data-testid="redirect-host"
            >
              {redirectHost}
            </span>
          </p>
          {isLoopbackHost(redirectHost) ? (
            <p className="text-xs text-pretty text-muted-foreground">
              {t("auth:mcpConsent.loopbackHint")}
            </p>
          ) : null}
        </div>
      </div>
      <McpScopeFields
        available={available}
        scopes={selected}
        setScopes={setScopes}
        autoApprove={autoApprove}
        setAutoApprove={setAutoApprove}
      />
      <p className="text-xs text-pretty text-muted-foreground">
        {t("auth:mcpConsent.cannot.settings")}
      </p>
      <p className="text-xs text-pretty text-muted-foreground">{t("auth:mcpConsent.manageNote")}</p>
      <div className="space-y-2">
        <Button
          className="min-h-[44px] w-full"
          disabled={selected.length === 0}
          onClick={() => void submit(true)}
        >
          {t("auth:mcpConsent.accept")}
        </Button>
        <Button
          variant="outline"
          className="min-h-[44px] w-full"
          onClick={() => void submit(false)}
        >
          {t("auth:mcpConsent.deny")}
        </Button>
      </div>
    </AuthCard>
  );
}
