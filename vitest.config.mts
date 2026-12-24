import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

/**
 * Tests for the payroll rules, run against a REAL Postgres: filing takes a
 * Postgres advisory lock and relies on Postgres transactions, which no fake can
 * stand in for.
 *
 * The database is TEST_DATABASE_URL (default: the throwaway one in
 * src/test/README.md, on port 54329), never DATABASE_URL — src/test/global-setup.ts
 * DROPS its schema on every run. src/lib/prisma.ts reads DATABASE_URL when it
 * first loads, so the value is set here, before any import runs.
 */

// Keep in step with src/test/db-url.ts (global setup reads that one).
const testDb =
  process.env.TEST_DATABASE_URL ??
  "postgresql://test:test@localhost:54329/fw_test";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    globalSetup: ["src/test/global-setup.ts"],
    setupFiles: ["src/test/setup.ts"],
    env: { DATABASE_URL: testDb, TEST_DATABASE_URL: testDb },
    // One database for the whole run, wiped between tests.
    fileParallelism: false,
    testTimeout: 30_000,
    // It imports "next/server" the way only a bundler can follow, so Vite has
    // to read it. For the tests that use the real one: src/proxy.test.ts.
    server: { deps: { inline: ["next-auth"] } },
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
});
