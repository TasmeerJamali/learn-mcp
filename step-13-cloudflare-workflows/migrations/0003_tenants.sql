-- D1 0003: which isolation tier each company is on, and where its data lives.
--
-- A company with no row here is on the shared tier: the shared Neon database,
-- reached through the HYPERDRIVE binding, with row-level security keeping the
-- companies apart. An enterprise company on the dedicated tier gets its own
-- Neon database and its own Hyperdrive config, named here by binding. The
-- binding must exist in wrangler.jsonc; the router refuses one that doesn't.
-- Set by an operator (`npm run tenant:set-tier`), never by a tool.
CREATE TABLE "tenants" (
  "organizationId" TEXT NOT NULL PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier" TEXT NOT NULL CHECK ("tier" IN ('shared', 'dedicated')),
  "databaseBinding" TEXT NOT NULL CHECK ("databaseBinding" GLOB 'HYPERDRIVE*'),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
