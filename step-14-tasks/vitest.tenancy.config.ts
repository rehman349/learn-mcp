import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/tenancy/live-neon-tenancy.spec.ts"],
    testTimeout: 300_000,
    hookTimeout: 180_000,
  },
});
