import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import "../../src/index";
import type { SqlExecutor, TenantTransactionRunner } from "../../src/db";
import {
  logToolCall,
  runWithTraceContext,
  setObservabilitySink,
  withTraceSpan,
  type ObservabilityEvent,
} from "../../src/observability";
import { getCompanySettings, updateCompanySettings } from "../../src/sales";
import {
  normalizeEnvironmentName,
  tenantKvKey,
  type TenantContext,
} from "../../src/tenant";

const SAMPLE_CTX: TenantContext = {
  orgId: "org_env_iso_01",
  userId: "usr_env_iso_01",
  role: "admin",
  tier: "shared",
  databaseBindingName: "HYPERDRIVE_SHARED",
};

afterEach(() => {
  setObservabilitySink(null);
});

describe("Step 18 environment metadata and KV isolation", () => {
  it("exposes environment and releaseVersion on GET /health", async () => {
    const res = await exports.default.fetch("http://localhost/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.service).toBe("learn-mcp-step-18");
    expect(body.environment).toBe(
      env.ENVIRONMENT?.trim().toLowerCase() || "production",
    );
    expect(body.releaseVersion).toBe(env.RELEASE_VERSION?.trim() || "1.0.0");
  });

  it("includes environment and releaseVersion in structured JSON tool and span logs", async () => {
    const events: ObservabilityEvent[] = [];
    setObservabilitySink((entry) => events.push(entry));

    await runWithTraceContext(
      {
        traceId: "trc_env_metadata_01",
        orgId: SAMPLE_CTX.orgId,
        userId: SAMPLE_CTX.userId,
        environment: "staging",
        releaseVersion: "1.0.1",
      },
      async () => {
        await withTraceSpan(undefined, "env.check.span", { op: "verify" }, async () => "ok");
        logToolCall({
          tool: "get_company_settings",
          orgId: SAMPLE_CTX.orgId,
          userId: SAMPLE_CTX.userId,
          durationMs: 12,
          outcome: "ok",
          errorCode: null,
        });
      },
    );

    expect(events).toHaveLength(2);
    expect(events[0]?.environment).toBe("staging");
    expect(events[0]?.releaseVersion).toBe("1.0.1");
    expect(events[1]?.environment).toBe("staging");
    expect(events[1]?.releaseVersion).toBe("1.0.1");
  });

  it("isolates tenant KV settings keys by environment prefix", async () => {
    expect(normalizeEnvironmentName(undefined)).toBe("production");
    expect(normalizeEnvironmentName("STAGING")).toBe("staging");
    expect(tenantKvKey(SAMPLE_CTX, "staging", "settings")).toBe(
      "staging:org:org_env_iso_01:settings",
    );
    expect(tenantKvKey(SAMPLE_CTX, "production", "settings")).toBe(
      "production:org:org_env_iso_01:settings",
    );

    const backingByEnv = new Map<
      string,
      { currency: string; fiscalYearStartMonth: number; salesThreshold: number }
    >([
      ["staging", { currency: "EUR", fiscalYearStartMonth: 4, salesThreshold: 5000 }],
      ["production", { currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 25000 }],
    ]);

    const makeRunner = (envName: string): TenantTransactionRunner => {
      return async (_ctx, fn) => {
        const tx: SqlExecutor = {
          query: async <T>(sql: string, params: readonly unknown[] = []) => {
            const normalized = sql.toLowerCase();
            if (normalized.includes("insert into public.company_settings")) {
              backingByEnv.set(envName, {
                currency: String(params[1]),
                fiscalYearStartMonth: Number(params[2]),
                salesThreshold: Number(params[3]),
              });
              return { rows: [] as T[], rowCount: 1 };
            }
            const current = backingByEnv.get(envName)!;
            return {
              rows: [
                {
                  currency: current.currency,
                  fiscal_year_start_month: current.fiscalYearStartMonth,
                  sales_threshold: current.salesThreshold,
                } as unknown as T,
              ],
              rowCount: 1,
            };
          },
        };
        return fn(tx);
      };
    };

    const stagingFirst = await getCompanySettings(
      env.TENANT_SETTINGS,
      makeRunner("staging"),
      SAMPLE_CTX,
      "staging",
    );
    const prodFirst = await getCompanySettings(
      env.TENANT_SETTINGS,
      makeRunner("production"),
      SAMPLE_CTX,
      "production",
    );

    expect(stagingFirst.cacheKey).toBe("staging:org:org_env_iso_01:settings");
    expect(prodFirst.cacheKey).toBe("production:org:org_env_iso_01:settings");
    expect(stagingFirst.currency).toBe("EUR");
    expect(prodFirst.currency).toBe("USD");

    const stagingCached = await getCompanySettings(
      env.TENANT_SETTINGS,
      makeRunner("staging"),
      SAMPLE_CTX,
      "staging",
    );
    const prodCached = await getCompanySettings(
      env.TENANT_SETTINGS,
      makeRunner("production"),
      SAMPLE_CTX,
      "production",
    );

    expect(stagingCached.source).toBe("kv_cache");
    expect(stagingCached.currency).toBe("EUR");
    expect(prodCached.source).toBe("kv_cache");
    expect(prodCached.currency).toBe("USD");

    await updateCompanySettings(
      env.TENANT_SETTINGS,
      makeRunner("staging"),
      SAMPLE_CTX,
      { currency: "GBP" },
      "staging",
    );

    const stagingAfterUpdate = await getCompanySettings(
      env.TENANT_SETTINGS,
      makeRunner("staging"),
      SAMPLE_CTX,
      "staging",
    );
    const prodStillCached = await getCompanySettings(
      env.TENANT_SETTINGS,
      makeRunner("production"),
      SAMPLE_CTX,
      "production",
    );

    expect(stagingAfterUpdate.currency).toBe("GBP");
    expect(prodStillCached.source).toBe("kv_cache");
    expect(prodStillCached.currency).toBe("USD");
  });
});
