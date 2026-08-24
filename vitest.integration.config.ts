import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/integration/**/*.test.ts"],
    // Suites share one local PostgreSQL cluster and create cluster-global test
    // roles. File-level serialization avoids lock/role contention while each
    // suite still exercises intentional transaction concurrency internally.
    fileParallelism: false,
    hookTimeout: 15_000,
    testTimeout: 15_000,
    restoreMocks: true,
  },
});
