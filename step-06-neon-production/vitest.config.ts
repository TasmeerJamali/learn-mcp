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

// The tests run against a real Postgres that this test run owns, with the same
// three roles as a Neon branch: a superuser (Neon keeps that one to itself),
// neondb_owner (runs the migrations; here without BYPASSRLS, so the seed and
// migration scripts are tested under forced row-level security) and
// stockroom_app (created by migration 0005; the Worker connects as it, through
// its HYPERDRIVE binding). test/global-setup.ts starts the server, creates the
// roles and the database, applies db/migrations/ and stops it at the end.
const testDatabase = {
  port: await freePort(),
  database: "stockroom_test",
  passwords: {
    postgres: randomBytes(18).toString("base64url"),
    neondb_owner: randomBytes(18).toString("base64url"),
    stockroom_app: randomBytes(18).toString("base64url"),
  },
};
process.env.STOCKROOM_TEST_DATABASE = JSON.stringify(testDatabase);
const urlFor = (role: keyof typeof testDatabase.passwords) => {
  const url = new URL(`postgres://127.0.0.1:${testDatabase.port}/${testDatabase.database}`);
  url.username = role;
  url.password = testDatabase.passwords[role];
  return url.href;
};
// Wrangler reads the local stand-in for Hyperdrive from this variable, as `wrangler dev` does from .env.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = urlFor("stockroom_app");

// Runs the tests inside the Workers runtime (Miniflare), with the same wrangler
// config the Worker deploys with. Each test file gets its own empty D1;
// test/apply-migrations.ts creates Better Auth's tables before the tests run.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        hyperdrives: { HYPERDRIVE: urlFor("stockroom_app") },
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
          // Test-only settings. The real URL is a wrangler var and the real secret a
          // Wrangler secret; the tests get fresh random ones and their own Postgres each
          // run, so no secret or connection string is ever written into the repository.
          BETTER_AUTH_URL: "http://localhost",
          BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"),
          // Only the tests get these: the Worker itself knows nothing but HYPERDRIVE.
          TEST_SUPERUSER_URL: urlFor("postgres"),
          TEST_OWNER_URL: urlFor("neondb_owner"),
          TEST_APP_URL: urlFor("stockroom_app"),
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
