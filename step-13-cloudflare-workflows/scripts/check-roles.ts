/**
 * npm run db:check-roles: runs the role check (src/role-check.ts) on the branch
 * in OWNER_DATABASE_URL and exits 1 if anything could step around row-level
 * security. Run it after every migration, on every branch the Worker uses.
 */
import { checkRoles } from "../src/role-check.ts";
import { describeTarget, withOwner } from "./db.ts";

await withOwner(async (db, url) => {
  const owner = new URL(url).username;
  const result = await checkRoles(db, owner);
  console.log(`Role check on ${describeTarget(url)}`);
  console.log(`  connector role: ${result.checked.role.rolname}, superuser ${result.checked.role.rolsuper}, bypassrls ${result.checked.role.rolbypassrls}, inherits a bypass ${result.checked.role.inherits_bypass}`);
  console.log(`  tables with company rows (${result.checked.tables.length}): ${result.checked.tables.join(", ")}`);
  if (result.ok) {
    console.log("  ok: RLS enabled and forced on every one, policies test org_id = app.tenant_id, no TRUNCATE, no bypass");
  } else {
    for (const problem of result.problems) console.log(`  PROBLEM: ${problem}`);
    process.exitCode = 1;
  }
});
