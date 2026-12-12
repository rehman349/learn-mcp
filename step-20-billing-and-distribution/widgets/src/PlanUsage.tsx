import { useState } from "react";
import { useStockroomApp } from "../shared/useStockroomApp";
import { WidgetShell } from "./shared/WidgetShell";
import { statusTone } from "./shared/theme";

interface PlanUsagePayload {
  planId: "free" | "pro" | "team";
  displayName: string;
  status: "active" | "past_due" | "canceled";
  monthlyPriceUsd: number;
  periodMonth: string;
  usage: {
    toolCalls: number;
    toolLimit: number;
    reports: number;
    reportLimit: number;
    imports: number;
    importLimit: number;
  };
  canUpgrade: boolean;
  recommendedTargetPlan: "pro" | "team";
  upgradeUrl: string;
  checkoutInWidget: false;
}

function MeterBar({
  label,
  used,
  limit,
}: {
  label: string;
  used: number;
  limit: number;
}) {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 100;
  return (
    <div style={{ marginBottom: 12 }}>
      <div className="sr-toolbar" style={{ marginBottom: 4 }}>
        <span className="sr-kpi-label">{label}</span>
        <span className="sr-mono">
          {used} / {limit} ({pct}%)
        </span>
      </div>
      <div className="sr-progress-track">
        <div
          className="sr-progress-fill"
          style={{
            width: `${pct}%`,
            background:
              pct >= 90
                ? "var(--sr-danger)"
                : pct >= 75
                  ? "var(--sr-warning)"
                  : "var(--sr-accent)",
          }}
        />
      </div>
    </div>
  );
}

export function PlanUsage() {
  const {
    app,
    data,
    toolError,
    connectionError,
    isLoadingTool,
    safeAreaInsets,
    setData,
    setToolError,
    invokeTool,
  } = useStockroomApp<PlanUsagePayload>("stockroom-plan-usage");

  const [busy, setBusy] = useState(false);

  async function handleRefresh() {
    setBusy(true);
    const res = await invokeTool<PlanUsagePayload>("get_my_plan", {});
    setBusy(false);
    if (res.ok) {
      setToolError(null);
      setData(res.data);
    } else {
      setToolError(res.message);
    }
  }

  async function handleOpenUpgrade() {
    if (!data?.upgradeUrl) {
      return;
    }
    if (app && typeof app.openLink === "function") {
      try {
        await app.openLink({ url: data.upgradeUrl });
        return;
      } catch {
      }
    }
    window.open(data.upgradeUrl, "_blank", "noopener,noreferrer");
  }

  return (
    <WidgetShell
      title="Company Plan & Monthly Usage"
      subtitle={
        data
          ? `${data.displayName} plan ($${data.monthlyPriceUsd}/mo) | Billing period: ${data.periodMonth}`
          : "Monthly company quotas enforced atomically on the server"
      }
      badge={
        data
          ? { label: data.status, tone: statusTone(data.status) }
          : undefined
      }
      error={connectionError ?? toolError}
      isLoading={isLoadingTool && !data}
      isEmpty={!isLoadingTool && !data}
      emptyState="Call get_my_plan to inspect your company's subscription and usage."
      safeAreaInsets={safeAreaInsets}
      actions={
        <div className="sr-pill-group">
          <button
            type="button"
            className="sr-btn"
            onClick={handleRefresh}
            disabled={busy}
          >
            {busy ? "Refreshing..." : "Refresh"}
          </button>
          {data?.canUpgrade ? (
            <button
              type="button"
              className="sr-btn sr-btn-primary"
              onClick={handleOpenUpgrade}
            >
              Upgrade to {data.recommendedTargetPlan === "team" ? "Team" : "Pro"} (External)
            </button>
          ) : null}
        </div>
      }
      footer={
        <>
          <span>Payment happens strictly outside the chat on Stripe Checkout</span>
          <span>Per-company monthly Durable Object counters</span>
        </>
      }
    >
      {data ? (
        <>
          <MeterBar
            label="Monthly Tool Calls"
            used={data.usage.toolCalls}
            limit={data.usage.toolLimit}
          />
          <MeterBar
            label="Monthly Sales Reports"
            used={data.usage.reports}
            limit={data.usage.reportLimit}
          />
          <MeterBar
            label="Monthly Bulk Imports"
            used={data.usage.imports}
            limit={data.usage.importLimit}
          />
          {data.canUpgrade ? (
            <div className="sr-banner sr-banner-info" style={{ marginBottom: 0 }}>
              Need higher limits? Admins or owners can call{" "}
              <span className="sr-mono">request_plan_upgrade</span> or open{" "}
              <a
                href={data.upgradeUrl}
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: "var(--sr-accent)" }}
              >
                {data.upgradeUrl}
              </a>
              .
            </div>
          ) : null}
        </>
      ) : null}
    </WidgetShell>
  );
}
