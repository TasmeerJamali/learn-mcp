import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The tests need a real Postgres 17 with pgvector that the test run can create
// databases in: TEST_POSTGRES_URL, a superuser connection string, from the
// environment or the git-ignored .env. For example, with Docker:
//   docker run -d -p 55432:5432 -e POSTGRES_PASSWORD=<random> pgvector/pgvector:pg17
// Each run makes its own two tenant databases (shared and dedicated, random
// names) and the same roles as a Neon branch (neondb_owner without BYPASSRLS,
// and stockroom_app with a new random password), and drops the databases at
// the end; test/global-setup.ts does it. A mock couldn't catch a wrong SQL
// statement, and only a real pgvector can rank vectors.
if (!process.env.TEST_POSTGRES_URL && existsSync(path.join(import.meta.dirname, ".env"))) process.loadEnvFile(path.join(import.meta.dirname, ".env"));
const server = process.env.TEST_POSTGRES_URL;
if (!server) throw new Error("Set TEST_POSTGRES_URL to a Postgres 17 with pgvector (see the comment at the top of vitest.config.ts).");

const run = randomBytes(4).toString("hex");
const testDatabase = {
  server,
  databases: { shared: `stockroom_test_${run}`, enterprise: `stockroom_enterprise_test_${run}` },
  passwords: {
    neondb_owner: randomBytes(18).toString("base64url"),
    stockroom_app: randomBytes(18).toString("base64url"),
  },
};
process.env.STOCKROOM_TEST_DATABASE = JSON.stringify(testDatabase);
type Role = "postgres" | keyof typeof testDatabase.passwords;
type Database = keyof typeof testDatabase.databases;
const urlFor = (role: Role, database: Database = "shared") => {
  const url = new URL(server);
  url.pathname = `/${testDatabase.databases[database]}`;
  if (role !== "postgres") {
    url.username = role;
    url.password = testDatabase.passwords[role];
  }
  return url.href;
};
// Wrangler reads the local stand-ins for Hyperdrive from these variables, as `wrangler dev` does from .env.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = urlFor("stockroom_app");
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = urlFor("stockroom_app", "enterprise");

// Runs the tests inside the Workers runtime (Miniflare), with the same wrangler
// config the Worker deploys with. Each test file gets its own empty D1 and KV;
// test/apply-migrations.ts creates Better Auth's tables before the tests run.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      // No remote resources: the AI binding is never called (EMBEDDER=test below), so tests need no network or login.
      remoteBindings: false,
      miniflare: {
        hyperdrives: { HYPERDRIVE: urlFor("stockroom_app"), HYPERDRIVE_ENTERPRISE: urlFor("stockroom_app", "enterprise") },
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
          // The deterministic test embedder instead of bge-m3 on Workers AI.
          EMBEDDER: "test",
          // Test-only settings. The real URL is a wrangler var and the real secret a
          // Wrangler secret; the tests get fresh random ones each run, so no secret or
          // connection string is ever written into the repository.
          BETTER_AUTH_URL: "http://localhost",
          BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"),
          // Only the tests get these: the Worker itself knows nothing but its Hyperdrive bindings.
          TEST_SUPERUSER_URL: urlFor("postgres"),
          TEST_OWNER_URL: urlFor("neondb_owner"),
          TEST_APP_URL: urlFor("stockroom_app"),
          TEST_ENTERPRISE_SUPERUSER_URL: urlFor("postgres", "enterprise"),
          TEST_ENTERPRISE_OWNER_URL: urlFor("neondb_owner", "enterprise"),
          TEST_ENTERPRISE_APP_URL: urlFor("stockroom_app", "enterprise"),
        },
      },
    })),
  ],
  test: {
    // The widget tests run in Chromium, not in the Workers runtime: npm run test:widgets.
    exclude: ["**/node_modules/**", "test/widgets-browser/**"],
    globalSetup: ["./test/global-setup.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
    // Signing up, connecting and querying Postgres take longer than the default 5 s on a cold start.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
