import path from "node:path";
import {
  cloudflareTest,
  readD1Migrations,
} from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_SHARED ??=
  "postgresql://placeholder:placeholder@127.0.0.1:5432/neondb";

export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, "migrations");
  const migrations = await readD1Migrations(migrationsPath);

  return {
    resolve: {
      alias: {
        "pg-protocol": path.resolve(
          import.meta.dirname,
          "node_modules/pg-protocol/dist/index.js",
        ),
      },
    },
    test: {
      maxWorkers: 2,
      testTimeout: 30_000,
      hookTimeout: 30_000,
      include: [
        "tests/tenancy/helpers.spec.ts",
        "tests/tenancy/mcp-isolation.spec.ts",
        "tests/widgets/mcp-apps.spec.ts",
        "tests/skills/skills-over-mcp.spec.ts",
        "tests/durable-objects/user-state.spec.ts",
        "tests/queues/bulk-import.spec.ts",
        "tests/workflows/sales-report.spec.ts",
        "tests/events/mcp-events.spec.ts",
        "tests/security/security-hardening.spec.ts",
        "tests/observability/mcp-integration-observability.spec.ts",
        "tests/observability/env-isolation.spec.ts",
        "tests/dashboard/generative-ui.spec.ts",
        "tests/billing/billing-security.spec.ts",
      ],
    },
    plugins: [
      cloudflareTest({
        remoteBindings: false,
        wrangler: {
          configPath: "./wrangler.jsonc",
        },
        miniflare: {
          compatibilityDate: "2026-08-22",
          bindings: {
            BETTER_AUTH_SECRET:
              "test-secret-key-with-at-least-32-characters-0011",
            CONFIRMATION_HMAC_SECRET:
              "test-confirmation-hmac-secret-at-least-32-chars-99",
            STRIPE_SECRET_KEY: "sk_test_stockroom_placeholder",
            STRIPE_WEBHOOK_SECRET:
              "whsec_test_stockroom_webhook_signing_secret_32_bytes",
            STRIPE_PRICE_PRO: "price_stockroom_pro_test",
            STRIPE_PRICE_TEAM: "price_stockroom_team_test",
            BETTER_AUTH_URL: "http://localhost",
            EMBEDDER_MODE: "test",
            DATABASE_SHARED_URL:
              "postgresql://placeholder:placeholder@127.0.0.1:5432/neondb",
            DATABASE_ENTERPRISE_URL:
              "postgresql://placeholder:placeholder@127.0.0.1:5432/stockroom_enterprise",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
  };
});
