import { Client } from "pg";
import { extractSqlOperation, withTraceSpan } from "./observability";
import type {
  DatabaseBindingName,
  TenantContext,
  TenantTier,
} from "./tenant";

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

export type DbTransport = "hyperdrive" | "local_dev_direct" | "unconfigured";

export interface ResolvedDbConnection {
  connectionString: string | undefined;
  transport: DbTransport;
}

export interface TenantRouterConnections {
  shared: ResolvedDbConnection;
  enterprise: ResolvedDbConnection;
}

export interface TenantRoutingInfo {
  tier: TenantTier;
  databaseBindingName: DatabaseBindingName;
}

export interface TenantDbContext {
  tenant: TenantContext;
  connections?: TenantRouterConnections;
  connectionString?: string;
  mode?: TransactionMode;
}

export type TenantTransactionRunner = <T>(
  tenant: TenantContext,
  fn: (tx: SqlExecutor) => Promise<T>,
  mode?: TransactionMode,
) => Promise<T>;

export type TenantRoutingLookup = (
  orgId: string,
) => Promise<TenantRoutingInfo>;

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

function resolveSingleConnection(
  localUrl: string | undefined,
  hyperdrive: Hyperdrive | undefined,
): ResolvedDbConnection {
  const trimmedLocal = localUrl?.trim();
  if (trimmedLocal && trimmedLocal.length > 0) {
    return {
      connectionString: trimmedLocal,
      transport: "local_dev_direct",
    };
  }

  const trimmedHyperdrive = hyperdrive?.connectionString?.trim();
  if (trimmedHyperdrive && trimmedHyperdrive.length > 0) {
    return {
      connectionString: trimmedHyperdrive,
      transport: "hyperdrive",
    };
  }

  return {
    connectionString: undefined,
    transport: "unconfigured",
  };
}

export function resolveTenantDbConnections(workerEnv: {
  HYPERDRIVE_SHARED?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  DATABASE_SHARED_URL?: string;
  DATABASE_ENTERPRISE_URL?: string;
}): TenantRouterConnections {
  return {
    shared: resolveSingleConnection(
      workerEnv.DATABASE_SHARED_URL,
      workerEnv.HYPERDRIVE_SHARED,
    ),
    enterprise: resolveSingleConnection(
      workerEnv.DATABASE_ENTERPRISE_URL,
      workerEnv.HYPERDRIVE_ENTERPRISE,
    ),
  };
}

export function selectConnectionForTenant(
  tenant: Pick<TenantContext, "tier" | "databaseBindingName">,
  connections: TenantRouterConnections,
): string | undefined {
  if (
    tenant.tier === "enterprise" ||
    tenant.databaseBindingName === "HYPERDRIVE_ENTERPRISE"
  ) {
    return connections.enterprise.connectionString;
  }
  return connections.shared.connectionString;
}

function isTransientConnectError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  if (
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "EPIPE" ||
    code === "ECONNREFUSED"
  ) {
    return true;
  }
  return /ECONNRESET|ETIMEDOUT|timeout expired|Connection terminated unexpectedly/i.test(
    error.message,
  );
}

async function connectAndBeginWithRetry(
  connectionString: string,
): Promise<Client> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const client = new Client({
      connectionString,
      connectionTimeoutMillis: 25_000,
    });
    client.on("error", () => {});
    try {
      await client.connect();
      await client.query("BEGIN");
      return client;
    } catch (error) {
      lastError = error;
      try {
        await client.end();
      } catch {
      }
      if (!isTransientConnectError(error) || attempt === 3) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
    }
  }
  throw lastError;
}

export async function forTenant<T>(
  ctx: TenantDbContext,
  fn: (tx: SqlExecutor) => Promise<T>,
): Promise<T> {
  const rawConnection =
    ctx.connectionString ??
    (ctx.connections
      ? selectConnectionForTenant(ctx.tenant, ctx.connections)
      : undefined);

  const connectionString = rawConnection?.trim();
  if (!connectionString) {
    throw new DatabaseConfigError(
      `Database connection is not configured for binding ${ctx.tenant.databaseBindingName}.`,
    );
  }
  if (!ctx.tenant.orgId || !ctx.tenant.userId) {
    throw new Error(
      "Verified tenant context with orgId and userId is required for tenant queries.",
    );
  }

  const client = await connectAndBeginWithRetry(connectionString);

  try {
    if (ctx.mode !== "read_write") {
      await client.query("SET LOCAL TRANSACTION READ ONLY");
    }
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      ctx.tenant.orgId,
    ]);
    await client.query("SELECT set_config('app.user_id', $1, true)", [
      ctx.tenant.userId,
    ]);

    const tx: SqlExecutor = {
      async query<R extends Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ): Promise<SqlQueryResult<R>> {
        return withTraceSpan(
          { orgId: ctx.tenant.orgId, userId: ctx.tenant.userId },
          "db.neon.query",
          {
            operation: extractSqlOperation(sql),
            mode: ctx.mode ?? "read_only",
            tier: ctx.tenant.tier,
            paramCount: params?.length ?? 0,
          },
          async () => {
            const result = await client.query<R>(
              sql,
              params ? [...params] : undefined,
            );
            return { rows: result.rows };
          },
        );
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
let testRoutingLookupOverride: TenantRoutingLookup | null = null;

export function setTestTenantRunner(
  runner: TenantTransactionRunner | null,
): void {
  testTenantRunnerOverride = runner;
}

export function setTestTenantRoutingLookup(
  lookup: TenantRoutingLookup | null,
): void {
  testRoutingLookupOverride = lookup;
}

export function resolveTenantRunner(
  connections: TenantRouterConnections,
): TenantTransactionRunner {
  if (testTenantRunnerOverride) {
    const override = testTenantRunnerOverride;
    return (tenant, fn, mode = "read_only") =>
      override(
        tenant,
        (rawTx) => {
          const tracedTx: SqlExecutor = {
            query<R extends Record<string, unknown>>(
              sql: string,
              params?: readonly unknown[],
            ): Promise<SqlQueryResult<R>> {
              return withTraceSpan(
                { orgId: tenant.orgId, userId: tenant.userId },
                "db.neon.query",
                {
                  operation: extractSqlOperation(sql),
                  mode,
                  tier: tenant.tier,
                  paramCount: params?.length ?? 0,
                },
                () => rawTx.query<R>(sql, params),
              );
            },
          };
          return fn(tracedTx);
        },
        mode,
      );
  }
  return (tenant, fn, mode = "read_only") =>
    forTenant({ tenant, connections, mode }, fn);
}

export async function lookupTenantRouting(
  connections: TenantRouterConnections,
  orgId: string,
  userId: string,
): Promise<TenantRoutingInfo> {
  if (testRoutingLookupOverride) {
    return testRoutingLookupOverride(orgId);
  }

  const sharedUrl = connections.shared.connectionString?.trim();
  if (!sharedUrl) {
    return {
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    };
  }

  const lookupCtx: TenantContext = {
    orgId,
    userId,
    role: "member",
    tier: "shared",
    databaseBindingName: "HYPERDRIVE_SHARED",
  };

  try {
    const row = await forTenant(
      {
        tenant: lookupCtx,
        connectionString: sharedUrl,
        mode: "read_only",
      },
      async (tx) => {
        const res = await tx.query<{
          tier: string;
          database_binding_name: string;
        }>(
          "SELECT tier, database_binding_name FROM public.tenants WHERE org_id = $1 LIMIT 1",
          [orgId],
        );
        return res.rows[0] ?? null;
      },
    );

    if (
      row &&
      row.tier === "enterprise" &&
      row.database_binding_name === "HYPERDRIVE_ENTERPRISE"
    ) {
      return {
        tier: "enterprise",
        databaseBindingName: "HYPERDRIVE_ENTERPRISE",
      };
    }
  } catch {
  }

  return {
    tier: "shared",
    databaseBindingName: "HYPERDRIVE_SHARED",
  };
}
