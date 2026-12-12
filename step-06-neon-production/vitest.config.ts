import path from "node:path";
import {
  cloudflareTest,
  readD1Migrations,
} from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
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
      include: ["test/index.spec.ts"],
    },
    plugins: [
      cloudflareTest({
        wrangler: {
          configPath: "./wrangler.jsonc",
        },
        miniflare: {
          compatibilityDate: "2026-08-22",
          bindings: {
            BETTER_AUTH_SECRET:
              "test-secret-key-with-at-least-32-characters-0001",
            BETTER_AUTH_URL: "http://localhost",
            DATABASE_URL: "",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
  };
});
