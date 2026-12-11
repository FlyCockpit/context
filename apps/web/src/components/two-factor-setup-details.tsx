import { toast } from "@cockpit-context/ui/components/sileo";
import { useTranslation } from "react-i18next";

import { SecretReveal } from "@/components/access/secret-reveal";
import { LazyQRCode } from "@/components/lazy-qr-code";

function secretFromTotpURI(totpURI: string) {
  if (!URL.canParse(totpURI)) return "";
  return new URL(totpURI).searchParams.get("secret") || "";
}

export function TwoFactorSetupDetails({
  totpURI,
  backupCodes,
  qrPrompt,
  manualPrompt,
  backupCodesLabel,
}: {
  totpURI: string;
  backupCodes: string[];
  qrPrompt: string;
  manualPrompt: string;
  backupCodesLabel: string;
}) {
  const { t } = useTranslation("auth");
  const secret = secretFromTotpURI(totpURI);

  return (
    <>
      {totpURI && URL.canParse(totpURI) ? (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">{qrPrompt}</p>
          <div className="flex justify-center rounded bg-white p-4">
            <LazyQRCode
              value={totpURI}
              size={180}
              className="aspect-square h-auto w-45 max-w-full"
            />
          </div>
        </div>
      ) : null}
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">{manualPrompt}</p>
        {secret ? (
          <SecretReveal
            value={secret}
            label={t("auth:twoFactor.setupKeyActionLabel")}
            onCopied={() => toast.success(t("auth:twoFactor.secretCopied"))}
          />
        ) : null}
      </div>

      {backupCodes.length > 0 ? (
        <div className="space-y-2">
          <p className="text-sm font-medium">{backupCodesLabel}</p>
          <SecretReveal
            value={backupCodes.join("\n")}
            multiline
            label={t("auth:twoFactor.backupCodesActionLabel")}
            onCopied={() => toast.success(t("auth:twoFactor.backupCodesCopied"))}
          />
        </div>
      ) : null}
    </>
  );
}
