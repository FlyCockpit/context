import { buttonVariants } from "@cockpit-context/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@cockpit-context/ui/components/card";
import { Skeleton } from "@cockpit-context/ui/components/skeleton";
import { cn } from "@cockpit-context/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, DollarSign, HardDrive, ListChecks, Settings, Users } from "lucide-react";
import type { ComponentType } from "react";
import { useTranslation } from "react-i18next";

import { InlineRetry } from "@/components/inline-retry";
import { costCertainty, formatTokens, formatUsdMicros } from "@/lib/conversations";
import { formatBytes } from "@/lib/packages";
import { orpc } from "@/utils/orpc";

type Figure = { value: string; caption: string; detail?: string };

type OverviewCard = {
  to: "/$lang/admin/users" | "/$lang/admin/storage" | "/$lang/admin/jobs" | "/$lang/admin/settings";
  label: string;
  hint: string;
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" }>;
  figure: Figure | null;
  attention?: boolean;
};

/** How often the open overview refreshes its figures. */
const OVERVIEW_REFRESH_MS = 60_000;

/**
 * The admin overview's section cards, each with one live figure
 * (`adminOverview.stats`): active users, storage used, failed jobs and
 * whether sign-up is open. A failed job count above zero turns its card to the
 * warning tone and its action to "Review". While the figures load each card
 * shows a skeleton the size of its number; if they fail the cards keep their
 * links and one inline retry sits above them.
 */
export function AdminOverviewCards({ lang }: { lang: string }) {
  const { t, i18n } = useTranslation(["admin", "common"]);
  // Live figures: refetched on every visit (other admin pages change them
  // without knowing about this query) and every minute while it is open.
  const stats = useQuery({
    ...orpc.adminOverview.stats.queryOptions(),
    staleTime: 0,
    refetchInterval: OVERVIEW_REFRESH_MS,
  });
  const data = stats.data;
  const number = new Intl.NumberFormat(i18n.language);

  const cards: OverviewCard[] = [
    {
      to: "/$lang/admin/users",
      label: t("admin:nav.users"),
      hint: t("admin:overview.hint.users"),
      icon: Users,
      figure: data
        ? {
            value: number.format(data.users.active),
            caption: t("admin:overview.stats.activeUsers", { count: data.users.active }),
            detail:
              data.users.archived > 0
                ? t("admin:overview.stats.archivedUsers", {
                    count: data.users.archived,
                    formatted: number.format(data.users.archived),
                  })
                : undefined,
          }
        : null,
    },
    {
      to: "/$lang/admin/storage",
      label: t("admin:nav.storage"),
      hint: t("admin:overview.hint.storage"),
      icon: HardDrive,
      figure: data
        ? {
            value: formatBytes(data.storage.totalBytes, i18n.language),
            caption: t("admin:overview.stats.storageOfCap", {
              cap: formatBytes(data.storage.capBytes, i18n.language),
            }),
          }
        : null,
    },
    {
      to: "/$lang/admin/jobs",
      label: t("admin:nav.jobs"),
      hint: t("admin:overview.hint.jobs"),
      icon: ListChecks,
      figure: data
        ? {
            value: number.format(data.jobs.failed),
            caption: t("admin:overview.stats.failedJobs", { count: data.jobs.failed }),
          }
        : null,
      attention: (data?.jobs.failed ?? 0) > 0,
    },
    {
      to: "/$lang/admin/settings",
      label: t("admin:nav.settings"),
      hint: t("admin:overview.hint.settings"),
      icon: Settings,
      figure: data
        ? {
            value: data.settings.signupOpen
              ? t("admin:overview.stats.signupOpen")
              : t("admin:overview.stats.signupClosed"),
            caption: t("admin:overview.stats.signup"),
          }
        : null,
    },
  ];

  return (
    <>
      {stats.isError && (
        <InlineRetry
          message={t("admin:overview.stats.loadFailed")}
          onRetry={() => void stats.refetch()}
          className="flex-row flex-wrap justify-start py-0 text-left"
        />
      )}
      {data && data.weakRsaKeys.sshKeys + data.weakRsaKeys.knownHosts > 0 && (
        <div
          role="status"
          className="flex gap-3 rounded-lg bg-state-warning-bg p-4 text-sm text-state-warning"
        >
          <AlertTriangle aria-hidden="true" className="size-5 shrink-0" />
          <p>
            {t("admin:overview.weakRsa.notice", {
              sshKeys: t("admin:overview.weakRsa.sshKeys", { count: data.weakRsaKeys.sshKeys }),
              knownHosts: t("admin:overview.weakRsa.knownHosts", {
                count: data.weakRsaKeys.knownHosts,
              }),
            })}
          </p>
        </div>
      )}
      <AdminSpendCard spend={data?.spend ?? null} pending={stats.isPending} />
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {cards.map((card) => (
          <Card
            key={card.to}
            className={cn(card.attention && "bg-state-warning-bg ring-state-warning/50")}
          >
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <card.icon aria-hidden="true" className="size-4" />
                {card.label}
              </CardTitle>
            </CardHeader>
            <CardContent className="flex flex-1 flex-col gap-3">
              <FigureBlock
                figure={card.figure}
                pending={stats.isPending}
                attention={card.attention}
              />
              <p className="text-sm text-muted-foreground">{card.hint}</p>
              <Link
                to={card.to}
                params={{ lang }}
                className={cn(
                  buttonVariants({
                    variant: card.attention ? "default" : "secondary",
                    size: "touch",
                  }),
                  "mt-auto self-start",
                )}
              >
                {card.attention ? t("admin:overview.review") : t("common:actions.manage")}
              </Link>
            </CardContent>
          </Card>
        ))}
      </section>
    </>
  );
}

function FigureBlock({
  figure,
  pending,
  attention,
}: {
  figure: Figure | null;
  pending: boolean;
  attention?: boolean;
}) {
  if (pending) {
    return (
      <div className="space-y-1" aria-hidden="true">
        <Skeleton className="h-8 w-24" />
        <Skeleton className="h-5 w-32" />
      </div>
    );
  }
  // Errored: no figure, but keep the card's height steady.
  if (!figure) {
    return (
      <div className="space-y-1">
        <p aria-hidden="true" className="text-2xl font-semibold text-muted-foreground">
          –
        </p>
        <div className="h-5" />
      </div>
    );
  }
  return (
    <div className="space-y-1">
      <p className="flex items-center gap-2 text-2xl font-semibold tabular-nums break-words">
        {attention && (
          <AlertTriangle aria-hidden="true" className="size-5 shrink-0 text-state-warning" />
        )}
        {figure.value}
      </p>
      <p className="text-sm text-muted-foreground">
        {figure.caption}
        {figure.detail && <span> · {figure.detail}</span>}
      </p>
    </div>
  );
}

type AdminSpendData = NonNullable<
  Awaited<ReturnType<typeof orpc.adminOverview.stats.call>>["spend"]
>;
type AdminSpendWindowData = AdminSpendData["monthUtc"];

/**
 * Instance-wide spend overview (CTX-06, docs/product.md). Shows UTC calendar
 * totals across all runs — questions and checkout overview summaries — without
 * any per-user breakdown.
 */
function AdminSpendCard({ spend, pending }: { spend: AdminSpendData | null; pending: boolean }) {
  const { t, i18n } = useTranslation(["admin"]);
  const number = new Intl.NumberFormat(i18n.language);

  const formatAmount = (costUsdMicros: number, unpricedCalls: number) => {
    const amount = formatUsdMicros(costUsdMicros, i18n.language);
    const certainty = costCertainty(costUsdMicros, unpricedCalls);
    if (certainty === "priced") return amount;
    if (certainty === "partial") return t("admin:overview.spend.partialShort", { amount });
    return t("admin:overview.spend.unknownShort");
  };

  const windows: Array<{ key: string; label: string; window: AdminSpendWindowData | null }> = [
    {
      key: "month",
      label: t("admin:overview.spend.monthUtc"),
      window: spend?.monthUtc ?? null,
    },
    {
      key: "today",
      label: t("admin:overview.spend.todayUtc"),
      window: spend?.todayUtc ?? null,
    },
    {
      key: "allTime",
      label: t("admin:overview.spend.allTime"),
      window: spend?.allTime ?? null,
    },
  ];

  return (
    <Card aria-labelledby="admin-spend-heading">
      <CardHeader>
        <CardTitle id="admin-spend-heading" className="flex items-center gap-2 text-base">
          <DollarSign aria-hidden="true" className="size-4" />
          {t("admin:overview.spend.title")}
        </CardTitle>
        <CardDescription className="text-pretty">
          {t("admin:overview.spend.description")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          {windows.map(({ key, label, window }) => (
            <div key={key} className="space-y-1">
              <p className="text-xs font-medium text-muted-foreground">{label}</p>
              {pending ? (
                <div className="space-y-1.5" aria-hidden="true">
                  <Skeleton className="h-8 w-28" />
                  <Skeleton className="h-4 w-36" />
                </div>
              ) : window ? (
                <>
                  <p className="text-2xl font-semibold tabular-nums">
                    {formatAmount(window.totalCostUsdMicros, window.unpricedCalls)}
                  </p>
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {t("admin:overview.spend.runs", {
                      count: window.runCount,
                      formatted: number.format(window.runCount),
                    })}
                    {" · "}
                    {t("admin:overview.spend.tokens", {
                      input: formatTokens(window.inputTokens, i18n.language),
                      output: formatTokens(window.outputTokens, i18n.language),
                    })}
                  </p>
                </>
              ) : (
                <p aria-hidden="true" className="text-2xl font-semibold text-muted-foreground">
                  –
                </p>
              )}
            </div>
          ))}
        </div>

        {pending ? (
          <div className="border-t pt-3" aria-hidden="true">
            <Skeleton className="h-4 w-72 max-w-full" />
          </div>
        ) : spend ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t pt-3 text-xs text-muted-foreground tabular-nums">
            <span>
              {t("admin:overview.spend.breakdownQuestions", {
                amount: formatAmount(
                  spend.monthUtc.questionsCostUsdMicros,
                  spend.monthUtc.questionsUnpricedCalls,
                ),
                questions: t("admin:overview.spend.questionsCount", {
                  count: spend.monthUtc.questionCount,
                  formatted: number.format(spend.monthUtc.questionCount),
                }),
              })}
            </span>
            <span>
              {t("admin:overview.spend.breakdownSummaries", {
                amount: formatAmount(
                  spend.monthUtc.summaryCostUsdMicros,
                  spend.monthUtc.summaryUnpricedCalls,
                ),
                runs: t("admin:overview.spend.runs", {
                  count: spend.monthUtc.summaryRunCount,
                  formatted: number.format(spend.monthUtc.summaryRunCount),
                }),
              })}
            </span>
            {spend.allTime.unpricedCalls > 0 ? (
              <span>
                {t("admin:overview.spend.unpricedCalls", {
                  count: spend.allTime.unpricedCalls,
                  formatted: number.format(spend.allTime.unpricedCalls),
                })}
              </span>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
