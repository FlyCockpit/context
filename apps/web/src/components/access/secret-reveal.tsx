import { Button } from "@cockpit-context/ui/components/button";
import { CodeSnippet } from "@cockpit-context/ui/components/code-snippet";
import { CopyField } from "@cockpit-context/ui/components/copy-field";
import { DialogFooter } from "@cockpit-context/ui/components/dialog";
import { toast } from "@cockpit-context/ui/components/sileo";
import { Eye, EyeOff, TriangleAlert } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";

const SECRET_MASK = "••••••••";

/** A masked copy control, with the warning and Done action for one-time token setup. */
export function SecretReveal({
  value,
  secretPart,
  multiline = false,
  label,
  onCopied,
  onDone,
  children,
}: {
  value: string;
  /** Verbatim credential inside an otherwise visible command or config. */
  secretPart?: string;
  multiline?: boolean;
  label: string;
  onCopied?: () => void;
  onDone?: () => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation(["dashboard", "common", "errors"]);
  const [visible, setVisible] = useState(false);
  const masked = secretPart
    ? value.replaceAll(secretPart, SECRET_MASK)
    : value.replace(/[^\n]+/g, SECRET_MASK);
  const toggleLabel = visible
    ? t("common:actions.hideSecret", { label })
    : t("common:actions.showSecret", { label });
  const copyProps = {
    className: "min-w-0 flex-1",
    displayValue: visible ? value : masked,
    copyLabel: t("common:actions.copySecret", { label }),
    onCopied: onCopied ?? (() => toast.success(t("common:actions.copied"))),
    onCopyError: () => toast.error(t("errors:couldNotCopySecret")),
  };
  const field = (
    <div className="flex min-w-0 items-start gap-2">
      {multiline ? (
        <CodeSnippet code={value} wrap {...copyProps} />
      ) : (
        <CopyField value={value} {...copyProps} />
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="min-h-[44px] min-w-[44px] shrink-0"
        aria-label={toggleLabel}
        title={toggleLabel}
        onClick={() => setVisible(!visible)}
      >
        {visible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
      </Button>
    </div>
  );
  if (!onDone) return field;

  return (
    <div className="flex min-w-0 flex-col gap-4" data-secret-reveal>
      <div
        role="status"
        className="flex min-w-0 items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
      >
        <TriangleAlert
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300"
        />
        <div className="min-w-0 space-y-1">
          <p className="font-medium">{t("dashboard:access.secret.title")}</p>
          <p className="text-pretty text-muted-foreground">
            {t("dashboard:access.secret.description")}
          </p>
        </div>
      </div>
      {field}
      {children}
      {/* Sticky in the dialog body: "Done" never scrolls out of view. */}
      <DialogFooter className="mt-0">
        <Button type="button" size="touch" onClick={onDone}>
          {t("dashboard:access.secret.done")}
        </Button>
      </DialogFooter>
    </div>
  );
}
