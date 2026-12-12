import path from "node:path";
import {
  cloudflareTest,
  readD1Migrations,
} from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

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
      testTimeout: 25_000,
      include: ["tests/capstone/inventory-capstone.spec.ts"],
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
            ENVIRONMENT: "production",
            RELEASE_VERSION: "1.0.0",
            BETTER_AUTH_SECRET:
              "test-secret-key-with-at-least-32-characters-0021",
            CONFIRMATION_HMAC_SECRET:
              "test-confirmation-hmac-secret-at-least-32-chars-21",
            BETTER_AUTH_URL: "http://localhost",
            DATABASE_URL:
              "postgresql://placeholder:placeholder@127.0.0.1:5432/neondb",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
  };
});
