import { DurableObject } from "cloudflare:workers";

export type UsageMetricKind = "toolCalls" | "reports" | "imports";

export interface MonthlyUsageSnapshot {
  periodMonth: string;
  toolCalls: number;
  reports: number;
  imports: number;
  updatedAt: string;
}

export interface UsageCheckInput {
  kind: UsageMetricKind;
  limit: number;
  cost?: number;
  periodMonth?: string;
}

export interface UsageCheckResult {
  allowed: boolean;
  periodMonth: string;
  kind: UsageMetricKind;
  currentCount: number;
  limit: number;
  remaining: number;
  usage: MonthlyUsageSnapshot;
}

const VALID_ORG_ID_PATTERN = /^[a-zA-Z0-9_-]{2,80}$/;

export function currentBillingMonthUtc(now = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export function orgUsageObjectName(orgId: string): string {
  const trimmed = orgId.trim();
  if (!VALID_ORG_ID_PATTERN.test(trimmed)) {
    throw new Error("Invalid orgId for OrgUsage Durable Object.");
  }
  return `org:${trimmed}`;
}

export function getOrgUsageStub(
  workerEnv: Pick<Env, "ORG_USAGE">,
  orgId: string,
): DurableObjectStub<OrgUsage> {
  const objectName = orgUsageObjectName(orgId);
  const id = workerEnv.ORG_USAGE.idFromName(objectName);
  return workerEnv.ORG_USAGE.get(id);
}

export class OrgUsage extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS monthly_usage (
          period_month TEXT PRIMARY KEY,
          tool_calls INTEGER NOT NULL DEFAULT 0,
          reports INTEGER NOT NULL DEFAULT 0,
          imports INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        )
      `);
    });
  }

  private readOrInitRow(periodMonth: string): MonthlyUsageSnapshot {
    const rows = this.sql
      .exec<{
        period_month: string;
        tool_calls: number;
        reports: number;
        imports: number;
        updated_at: string;
      }>(
        `SELECT period_month, tool_calls, reports, imports, updated_at
         FROM monthly_usage
         WHERE period_month = ?
         LIMIT 1`,
        periodMonth,
      )
      .toArray();

    if (rows.length > 0) {
      const r = rows[0]!;
      return {
        periodMonth: r.period_month,
        toolCalls: Number(r.tool_calls),
        reports: Number(r.reports),
        imports: Number(r.imports),
        updatedAt: r.updated_at,
      };
    }

    const nowIso = new Date().toISOString();
    this.sql.exec(
      `INSERT OR IGNORE INTO monthly_usage (period_month, tool_calls, reports, imports, updated_at)
       VALUES (?, 0, 0, 0, ?)`,
      periodMonth,
      nowIso,
    );
    return {
      periodMonth,
      toolCalls: 0,
      reports: 0,
      imports: 0,
      updatedAt: nowIso,
    };
  }

  async resetIfNewMonth(periodMonth?: string): Promise<MonthlyUsageSnapshot> {
    const activeMonth = periodMonth?.trim() || currentBillingMonthUtc();
    return this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `DELETE FROM monthly_usage WHERE period_month <> ?`,
        activeMonth,
      );
      return this.readOrInitRow(activeMonth);
    });
  }

  async getUsage(periodMonth?: string): Promise<MonthlyUsageSnapshot> {
    const activeMonth = periodMonth?.trim() || currentBillingMonthUtc();
    return this.ctx.storage.transactionSync(() => this.readOrInitRow(activeMonth));
  }

  async checkAndIncrement(input: UsageCheckInput): Promise<UsageCheckResult> {
    const activeMonth = input.periodMonth?.trim() || currentBillingMonthUtc();
    const limit = Math.max(0, Math.floor(input.limit));
    const cost = Math.max(1, Math.floor(input.cost ?? 1));

    return this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `DELETE FROM monthly_usage WHERE period_month <> ?`,
        activeMonth,
      );
      const current = this.readOrInitRow(activeMonth);
      const currentValue =
        input.kind === "toolCalls"
          ? current.toolCalls
          : input.kind === "reports"
            ? current.reports
            : current.imports;

      if (currentValue + cost > limit) {
        return {
          allowed: false,
          periodMonth: activeMonth,
          kind: input.kind,
          currentCount: currentValue,
          limit,
          remaining: Math.max(0, limit - currentValue),
          usage: current,
        };
      }

      const nextToolCalls =
        input.kind === "toolCalls" ? current.toolCalls + cost : current.toolCalls;
      const nextReports =
        input.kind === "reports" ? current.reports + cost : current.reports;
      const nextImports =
        input.kind === "imports" ? current.imports + cost : current.imports;
      const nowIso = new Date().toISOString();

      this.sql.exec(
        `UPDATE monthly_usage
         SET tool_calls = ?, reports = ?, imports = ?, updated_at = ?
         WHERE period_month = ?`,
        nextToolCalls,
        nextReports,
        nextImports,
        nowIso,
        activeMonth,
      );

      const nextSnapshot: MonthlyUsageSnapshot = {
        periodMonth: activeMonth,
        toolCalls: nextToolCalls,
        reports: nextReports,
        imports: nextImports,
        updatedAt: nowIso,
      };
      const nextCount =
        input.kind === "toolCalls"
          ? nextToolCalls
          : input.kind === "reports"
            ? nextReports
            : nextImports;

      return {
        allowed: true,
        periodMonth: activeMonth,
        kind: input.kind,
        currentCount: nextCount,
        limit,
        remaining: Math.max(0, limit - nextCount),
        usage: nextSnapshot,
      };
    });
  }
}
