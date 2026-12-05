/**
 * npm run tenant:set-tier -- --org <companyId> --tier dedicated --binding HYPERDRIVE_ENTERPRISE [--local]
 * npm run tenant:set-tier -- --org <companyId> --tier shared [--local]
 *
 * An operator's tool, never a tool the model can call: moves a company between
 * the shared tier and a dedicated database by writing its row in the tenants
 * table (D1). The next request from that company goes to the new database.
 *
 * Before moving a company to a dedicated database, give that database its data
 * (`npm run db:migrate-all`, then the seed or a copy of its rows): the router
 * only changes where queries go, it doesn't move rows.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const arg = (name: string) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
};

const org = arg("org");
const tier = arg("tier");
const binding = tier === "shared" ? "HYPERDRIVE" : arg("binding");
const local = process.argv.includes("--local");

if (!org || !/^[A-Za-z0-9_-]{1,64}$/.test(org)) throw new Error("--org must be a company id (letters, digits, - and _).");
if (tier !== "shared" && tier !== "dedicated") throw new Error("--tier must be shared or dedicated.");
if (!binding || !/^HYPERDRIVE(?:_[A-Z0-9]+)*$/.test(binding)) throw new Error("--binding must be a Hyperdrive binding name, like HYPERDRIVE_ENTERPRISE.");
const config = readFileSync(path.join(import.meta.dirname, "..", "wrangler.jsonc"), "utf8");
if (!config.includes(`"binding": "${binding}"`)) throw new Error(`wrangler.jsonc has no Hyperdrive binding ${binding}; add it and deploy first.`);

// The values were checked above against strict patterns, so they can go into the SQL text.
const sql =
  `INSERT INTO "tenants" ("organizationId", "tier", "databaseBinding") VALUES ('${org}', '${tier}', '${binding}') ` +
  `ON CONFLICT ("organizationId") DO UPDATE SET "tier" = excluded."tier", "databaseBinding" = excluded."databaseBinding", ` +
  `"updatedAt" = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
const wrangler = path.join(import.meta.dirname, "..", "node_modules", "wrangler", "wrangler-dist", "cli.js");
execFileSync(process.execPath, [wrangler, "d1", "execute", "learn-mcp-step-08-auth", local ? "--local" : "--remote", "--command", sql], { stdio: "inherit" });
console.log(`${org} is now on the ${tier} tier, through ${binding}.`);
