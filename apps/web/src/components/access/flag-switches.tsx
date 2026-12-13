import { MCP_TOOL_SCOPES, type McpScope } from "@cockpit-context/auth/mcp-config";
import { Checkbox } from "@cockpit-context/ui/components/checkbox";
import { Label } from "@cockpit-context/ui/components/label";
import { Switch } from "@cockpit-context/ui/components/switch";
import { cn } from "@cockpit-context/ui/lib/utils";
import { useId } from "react";
import { useTranslation } from "react-i18next";

import { type ConnectionFlags, normalizeFlags } from "@/lib/access";

export function FlagSwitches({
  value,
  onChange,
  disabled = false,
  className,
  subject,
}: {
  value: ConnectionFlags;
  onChange: (next: ConnectionFlags) => void;
  disabled?: boolean;
  className?: string;
  subject: string;
}) {
  const { t } = useTranslation("dashboard");
  const baseId = useId();
  const flags = normalizeFlags(value);
  const rows = [
    {
      key: "allowPropose" as const,
      checked: flags.allowPropose,
      disabled,
      label: t("access.flags.allowProposeShort"),
      set: (checked: boolean) => onChange(normalizeFlags({ ...flags, allowPropose: checked })),
    },
    {
      key: "autoApprove" as const,
      checked: flags.autoApprove,
      disabled: disabled || !flags.allowPropose,
      label: t("access.flags.autoApproveShort"),
      set: (checked: boolean) => onChange(normalizeFlags({ ...flags, autoApprove: checked })),
    },
  ];

  return (
    <div className={cn("flex min-w-0 flex-wrap gap-x-5 gap-y-1", className)}>
      {rows.map((row) => {
        const id = `${baseId}-${row.key}`;
        return (
          <div key={row.key} className="flex min-h-[44px] items-center gap-2">
            <Switch
              id={id}
              checked={row.checked}
              disabled={row.disabled}
              aria-label={t("access.flags.rowLabel", { flag: row.label, name: subject })}
              onCheckedChange={(checked) => row.set(checked)}
            />
            <Label htmlFor={id} className="text-sm font-normal text-muted-foreground">
              {row.label}
            </Label>
          </div>
        );
      })}
    </div>
  );
}

export function McpScopeFields({
  available,
  scopes,
  setScopes,
  autoApprove,
  setAutoApprove,
}: {
  available: readonly McpScope[];
  scopes: readonly McpScope[];
  setScopes: (scopes: McpScope[]) => void;
  autoApprove: boolean;
  setAutoApprove: (autoApprove: boolean) => void;
}) {
  const { t } = useTranslation("dashboard");
  const id = useId();
  const canPropose = scopes.includes("mcp:propose");
  return (
    <fieldset className="min-w-0">
      <legend className="text-sm font-medium">{t("access.scopes.legend")}</legend>
      {available.map((scope) => (
        <Label key={scope} className="min-h-[44px] gap-3">
          <Checkbox
            checked={scopes.includes(scope)}
            onCheckedChange={(checked) => {
              setScopes(
                checked === true ? [...scopes, scope] : scopes.filter((item) => item !== scope),
              );
              if (scope === "mcp:propose" && checked !== true) setAutoApprove(false);
            }}
          />
          {t(`access.scopes.${scope.slice(4)}`)}
        </Label>
      ))}
      {available.includes("mcp:propose") ? (
        <Label htmlFor={id} className="min-h-[44px] gap-3">
          <Checkbox
            id={id}
            checked={canPropose && autoApprove}
            disabled={!canPropose}
            onCheckedChange={(checked) => setAutoApprove(checked === true)}
          />
          {t("access.flags.autoApproveShort")}
        </Label>
      ) : null}
    </fieldset>
  );
}

export function McpScopeSummary({ scopes }: { scopes: string[] }) {
  const { t } = useTranslation("dashboard");
  const labels = MCP_TOOL_SCOPES.filter((scope) => scopes.includes(scope)).map((scope) =>
    t(`access.scopes.${scope.slice(4)}`),
  );
  return <p className="text-sm text-muted-foreground">{labels.join(" · ")}</p>;
}
