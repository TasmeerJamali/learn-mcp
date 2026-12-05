import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Creates Better Auth's tables (migrations/0001_better_auth.sql) in this test
// file's own D1 database, the same SQL `wrangler d1 migrations apply` runs.
const testEnv = env as unknown as { AUTH_DB: D1Database; TEST_MIGRATIONS: D1Migration[] };
await applyD1Migrations(testEnv.AUTH_DB, testEnv.TEST_MIGRATIONS);
