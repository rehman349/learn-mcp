import { Client } from "pg";
import { extractSqlOperation, withTraceSpan } from "./observability";
import type { TenantContext } from "./tenant";

export interface SqlQueryResult<T extends Record<string, unknown>> {
  rows: T[];
  rowCount?: number;
}

export interface SqlExecutor {
  query<T extends Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<SqlQueryResult<T>>;
}

export type TransactionMode = "read_only" | "read_write";

export type TenantTransactionRunner = <T>(
  tenant: TenantContext,
  fn: (tx: SqlExecutor) => Promise<T>,
  mode?: TransactionMode,
) => Promise<T>;

export class DatabaseConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseConfigError";
  }
}

export class ResourceNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResourceNotFoundError";
  }
}

export class ToolValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolValidationError";
  }
}

let testTenantRunnerOverride: TenantTransactionRunner | null = null;

export function setTestTenantRunner(runner: TenantTransactionRunner | null): void {
  testTenantRunnerOverride = runner;
}

export function resolveDatabaseUrl(workerEnv: {
  DATABASE_URL?: string;
}): string | undefined {
  const trimmed = workerEnv.DATABASE_URL?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function resolveTenantRunner(workerEnv: {
  DATABASE_URL?: string;
}): TenantTransactionRunner {
  if (testTenantRunnerOverride) {
    return testTenantRunnerOverride;
  }

  const connectionString = resolveDatabaseUrl(workerEnv);
  return async <T>(
    tenant: TenantContext,
    fn: (tx: SqlExecutor) => Promise<T>,
    mode: TransactionMode = "read_only",
  ): Promise<T> => {
    if (!connectionString) {
      throw new DatabaseConfigError(
        "DATABASE_URL is not configured on this Worker.",
      );
    }

    const client = new Client({ connectionString });
    await client.connect();
    try {
      await client.query(
        mode === "read_only"
          ? "BEGIN TRANSACTION READ ONLY"
          : "BEGIN TRANSACTION READ WRITE",
      );
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        tenant.orgId,
      ]);

      const tx: SqlExecutor = {
        async query<R extends Record<string, unknown>>(
          sql: string,
          params: readonly unknown[] = [],
        ): Promise<SqlQueryResult<R>> {
          return withTraceSpan(
            { orgId: tenant.orgId, userId: tenant.userId },
            "db.neon.query",
            {
              operation: extractSqlOperation(sql),
              mode,
              paramCount: params.length,
            },
            async () => {
              const res = await client.query<R>(sql, [...params]);
              return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
            },
          );
        },
      };

      const result = await fn(tx);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      await client.end().catch(() => {});
    }
  };
}
