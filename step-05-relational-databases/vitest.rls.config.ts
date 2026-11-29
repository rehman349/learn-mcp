import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/rls.integration.spec.ts"],
    testTimeout: 60_000,
  },
});
