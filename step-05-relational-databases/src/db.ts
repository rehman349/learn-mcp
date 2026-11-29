import { Client } from "@neondatabase/serverless";
import type { VerifiedCaller } from "./tenant";

export interface SqlQueryResult<T extends Record<string, unknown>> {
  rows: T[];
}

export interface SqlExecutor {
  query<T extends Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<SqlQueryResult<T>>;
}

export type TenantTransactionRunner = <T>(
  caller: VerifiedCaller,
  fn: (tx: SqlExecutor) => Promise<T>,
) => Promise<T>;

export class DatabaseConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseConfigError";
  }
}

export async function forTenant<T>(
  connectionString: string | undefined,
  caller: VerifiedCaller,
  fn: (tx: SqlExecutor) => Promise<T>,
): Promise<T> {
  if (!connectionString || connectionString.trim().length === 0) {
    throw new DatabaseConfigError(
      "DATABASE_URL is not configured for the sales database.",
    );
  }
  if (!caller.orgId || !caller.userId) {
    throw new Error(
      "Verified caller identity with orgId and userId is required for tenant queries.",
    );
  }

  const client = new Client({ connectionString: connectionString.trim() });
  await client.connect();

  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL TRANSACTION READ ONLY");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      caller.orgId,
    ]);
    await client.query("SELECT set_config('app.user_id', $1, true)", [
      caller.userId,
    ]);

    const tx: SqlExecutor = {
      async query<R extends Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ): Promise<SqlQueryResult<R>> {
        const result = await client.query<R>(
          sql,
          params ? [...params] : undefined,
        );
        return { rows: result.rows };
      },
    };

    try {
      const output = await fn(tx);
      await client.query("COMMIT");
      return output;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    await client.end();
  }
}

let testTenantRunnerOverride: TenantTransactionRunner | null = null;

export function setTestTenantRunner(
  runner: TenantTransactionRunner | null,
): void {
  testTenantRunnerOverride = runner;
}

export function resolveTenantRunner(
  connectionString: string | undefined,
): TenantTransactionRunner {
  if (testTenantRunnerOverride) {
    return testTenantRunnerOverride;
  }
  return (caller, fn) => forTenant(connectionString, caller, fn);
}
