import { randomBytes } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/** A free local port for this run's own Postgres. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

// The tests run against a real Postgres that this test run owns (never a mock,
// which can't catch a wrong SQL statement, and never a Neon branch someone uses).
// test/global-setup.ts starts it on this port with this password, applies
// db/migrations/ and stops it again at the end; it lives in a temporary folder.
const testDatabase = {
  port: await freePort(),
  password: randomBytes(18).toString("base64url"),
  database: "stockroom_test",
};
process.env.STOCKROOM_TEST_DATABASE = JSON.stringify(testDatabase);
const testDatabaseUrl = new URL(`postgres://127.0.0.1:${testDatabase.port}/${testDatabase.database}`);
testDatabaseUrl.username = "postgres";
testDatabaseUrl.password = testDatabase.password;

// Runs the tests inside the Workers runtime (Miniflare), with the same wrangler
// config the Worker deploys with. Each test file gets its own empty D1;
// test/apply-migrations.ts creates Better Auth's tables before the tests run.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
          // Test-only settings. The real URL is a wrangler var and the real secrets are
          // Wrangler secrets; the tests get a fresh random secret and their own Postgres
          // each run, so no secret or connection string is ever written into the repository.
          BETTER_AUTH_URL: "http://localhost",
          BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"),
          DATABASE_URL: testDatabaseUrl.href,
        },
      },
    })),
  ],
  test: {
    globalSetup: ["./test/global-setup.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
    // Signing up, connecting and querying Postgres take longer than the default 5 s on a cold start.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
