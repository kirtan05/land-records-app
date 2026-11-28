import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

/**
 * Tests run against real D1 inside workerd, not a mock. The behaviour most
 * likely to break here — the atomic claim's conditional UPDATE ... RETURNING,
 * and UNIQUE violation messages on idempotent enqueue — is exactly what a
 * mock would fake into passing.
 */
export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            AUTH_PEPPER: "test-pepper-not-a-real-secret",
            ADMIN_TOKEN: "test-admin-token",
            R2_ACCESS_KEY_ID: "test-access-key",
            R2_SECRET_ACCESS_KEY: "test-secret-key",
            R2_ACCOUNT_ID: "test-account",
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/setup.ts"] },
  };
});
