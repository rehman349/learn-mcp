import { Client } from "pg";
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

export type TransactionMode = "read_only" | "read_write";

export interface TenantDbContext {
  caller: VerifiedCaller;
  connectionString?: string;
  mode?: TransactionMode;
}

export type TenantTransactionRunner = <T>(
  caller: VerifiedCaller,
  fn: (tx: SqlExecutor) => Promise<T>,
  mode?: TransactionMode,
) => Promise<T>;

export type DbTransport = "hyperdrive" | "local_dev_direct" | "unconfigured";

export interface ResolvedDbConnection {
  connectionString: string | undefined;
  transport: DbTransport;
}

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

export function resolveDbConnection(workerEnv: {
  HYPERDRIVE?: Hyperdrive;
  DATABASE_URL?: string;
}): ResolvedDbConnection {
  const localUrl = workerEnv.DATABASE_URL?.trim();
  if (localUrl && localUrl.length > 0) {
    return {
      connectionString: localUrl,
      transport: "local_dev_direct",
    };
  }

  const hyperdriveUrl = workerEnv.HYPERDRIVE?.connectionString?.trim();
  if (hyperdriveUrl && hyperdriveUrl.length > 0) {
    return {
      connectionString: hyperdriveUrl,
      transport: "hyperdrive",
    };
  }

  return {
    connectionString: undefined,
    transport: "unconfigured",
  };
}

export async function forTenant<T>(
  ctx: TenantDbContext,
  fn: (tx: SqlExecutor) => Promise<T>,
): Promise<T> {
  const connectionString = ctx.connectionString?.trim();
  if (!connectionString) {
    throw new DatabaseConfigError(
      "Database connection is not configured for the sales database.",
    );
  }
  if (!ctx.caller.orgId || !ctx.caller.userId) {
    throw new Error(
      "Verified caller identity with orgId and userId is required for tenant queries.",
    );
  }

  const client = new Client({ connectionString });
  await client.connect();

  try {
    await client.query("BEGIN");
    if (ctx.mode !== "read_write") {
      await client.query("SET LOCAL TRANSACTION READ ONLY");
    }
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      ctx.caller.orgId,
    ]);
    await client.query("SELECT set_config('app.user_id', $1, true)", [
      ctx.caller.userId,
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
      try {
        await client.query("ROLLBACK");
      } catch {
      }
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
  return (caller, fn, mode = "read_only") =>
    forTenant({ caller, connectionString, mode }, fn);
}
