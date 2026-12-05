/**
 * The role check (book lessons 19.8 and 19.10): reads, from the database
 * itself, whether anything could step around row-level security. The tests run
 * it on their own Postgres; `npm run db:check-roles` runs it on a Neon branch.
 *
 * It fails when:
 *   - the connector role can skip policies (superuser, BYPASSRLS, or a member
 *     of a role that has BYPASSRLS, such as Neon's neon_superuser);
 *   - a table holding company rows (it has an org_id column) doesn't have row
 *     level security both enabled and forced, or its policy doesn't compare
 *     org_id with app.tenant_id for reading and for writing;
 *   - the connector role or the owner may TRUNCATE a table, or the connector
 *     role may create objects in a schema or owns a table;
 *   - the connector role can run a SECURITY DEFINER function, or read a view
 *     that isn't security_invoker, or a materialized view (all of which read
 *     with someone else's rights).
 */

export interface SqlRunner {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export const APP_ROLE = "stockroom_app";
const SCHEMAS = ["public", "staging"];
const TENANT_TEST = "current_setting('app.tenant_id'::text, true)";

export interface RoleCheck {
  ok: boolean;
  problems: string[];
  /** What was checked, for the record. */
  checked: { tables: string[]; role: Record<string, unknown> };
}

export async function checkRoles(db: SqlRunner, owner: string): Promise<RoleCheck> {
  const problems: string[] = [];

  const { rows: [role] } = await db.query(
    `SELECT r.rolname, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
            EXISTS (SELECT 1 FROM pg_roles AS b WHERE (b.rolbypassrls OR b.rolsuper) AND b.oid <> r.oid AND pg_has_role(r.oid, b.oid, 'member')) AS inherits_bypass
     FROM pg_roles AS r WHERE r.rolname = $1`,
    [APP_ROLE],
  );
  if (!role) {
    problems.push(`${APP_ROLE} doesn't exist`);
    return { ok: false, problems, checked: { tables: [], role: {} } };
  }
  if (role.rolsuper) problems.push(`${APP_ROLE} is a superuser`);
  if (role.rolbypassrls) problems.push(`${APP_ROLE} has BYPASSRLS`);
  if (role.inherits_bypass) problems.push(`${APP_ROLE} is a member of a role that can skip row-level security`);
  if (role.rolcreaterole || role.rolcreatedb) problems.push(`${APP_ROLE} can create roles or databases`);

  // Every table with an org_id column holds company rows.
  const { rows: tables } = await db.query(
    `SELECT n.nspname || '.' || c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
            pg_get_userbyid(c.relowner) AS owner
     FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1::text[])
       AND EXISTS (SELECT 1 FROM pg_attribute AS a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped)
     ORDER BY 1`,
    [SCHEMAS],
  );
  const { rows: policies } = await db.query(
    `SELECT schemaname || '.' || tablename AS name, policyname, permissive, roles::text AS roles, cmd, qual, with_check
     FROM pg_policies WHERE schemaname = ANY($1::text[])`,
    [SCHEMAS],
  );
  for (const table of tables) {
    const name = String(table.name);
    if (!table.enabled) problems.push(`${name}: row-level security is not enabled`);
    if (!table.forced) problems.push(`${name}: row-level security is not forced`);
    if (table.owner === APP_ROLE) problems.push(`${name}: owned by ${APP_ROLE}, which could turn its policies off`);
    const own = policies.filter((p) => p.name === name);
    if (!own.length) problems.push(`${name}: no policy`);
    for (const p of own) {
      const using = String(p.qual ?? "");
      const check = String(p.with_check ?? "");
      if (p.permissive !== "PERMISSIVE" && p.permissive !== "RESTRICTIVE") problems.push(`${name}: policy ${p.policyname} has an unknown mode`);
      if (!(using.includes("org_id") && using.includes(TENANT_TEST))) problems.push(`${name}: policy ${p.policyname} doesn't filter reads on org_id = app.tenant_id`);
      // A missing WITH CHECK reuses USING, which is safe; one that is present must test the company too.
      if (p.with_check !== null && !(check.includes("org_id") && check.includes(TENANT_TEST))) {
        problems.push(`${name}: policy ${p.policyname} lets writes through without checking org_id = app.tenant_id`);
      }
    }
  }

  // TRUNCATE ignores row-level security: neither role may have it.
  const { rows: truncatable } = await db.query(
    `SELECT n.nspname || '.' || c.relname AS name, r.rolname AS role
     FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
     CROSS JOIN (SELECT rolname FROM pg_roles WHERE rolname IN ($2, $3)) AS r
     WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1::text[]) AND has_table_privilege(r.rolname, c.oid, 'TRUNCATE')`,
    [SCHEMAS, APP_ROLE, owner],
  );
  for (const t of truncatable) problems.push(`${t.role} may TRUNCATE ${t.name}`);

  const { rows: [schemaRights] } = await db.query(
    `SELECT bool_or(has_schema_privilege($1, s, 'CREATE')) AS can_create FROM unnest($2::text[]) AS s`,
    [APP_ROLE, SCHEMAS],
  );
  if (schemaRights?.can_create) problems.push(`${APP_ROLE} may create objects in a schema`);

  const { rows: definers } = await db.query(
    `SELECT n.nspname || '.' || p.proname AS name FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
     WHERE p.prosecdef AND n.nspname = ANY($1::text[]) AND has_function_privilege($2, p.oid, 'EXECUTE')`,
    [SCHEMAS, APP_ROLE],
  );
  for (const f of definers) problems.push(`${APP_ROLE} may run the SECURITY DEFINER function ${f.name}`);

  const { rows: views } = await db.query(
    `SELECT n.nspname || '.' || c.relname AS name, c.relkind AS kind,
            coalesce(c.reloptions::text[] @> ARRAY['security_invoker=true'] OR c.reloptions::text[] @> ARRAY['security_invoker=on'], false) AS invoker
     FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('v', 'm') AND n.nspname = ANY($1::text[]) AND has_table_privilege($2, c.oid, 'SELECT')`,
    [SCHEMAS, APP_ROLE],
  );
  for (const v of views) {
    if (v.kind === "m") problems.push(`${APP_ROLE} may read the materialized view ${v.name}`);
    else if (!v.invoker) problems.push(`${APP_ROLE} may read ${v.name}, a view that isn't security_invoker`);
  }

  return { ok: problems.length === 0, problems, checked: { tables: tables.map((t) => String(t.name)), role } };
}
