import { randomBytes } from "node:crypto";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime (Miniflare), with the same wrangler
// config the Worker deploys with. Each test file gets its own empty D1 and KV;
// test/apply-migrations.ts creates Better Auth's tables before the tests run.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
          // Test-only settings. The real URL is a wrangler var and the real secret a
          // Wrangler secret; the tests get a fresh random one each run, so no secret
          // is ever written into the repository.
          BETTER_AUTH_URL: "http://localhost",
          BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"),
        },
      },
    })),
  ],
  test: {
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
