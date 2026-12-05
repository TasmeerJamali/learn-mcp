/**
 * forTenant, the Worker's only door to Postgres (src/db.ts), tested on its own
 * as stockroom_app, the role the Worker's HYPERDRIVE binding connects as.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { DatabaseError, forTenant, forTenantAt, hyperdriveConnectionString, InputError } from "../src/db";
import { appUrl, seedCompany, withDb } from "./db-helpers";

const ORG = "db-door-company";
beforeAll(async () => {
  await seedCompany(ORG);
});

describe("forTenant", () => {
  it("goes through the HYPERDRIVE binding, as stockroom_app", async () => {
    expect(hyperdriveConnectionString()).toBe((env as unknown as { HYPERDRIVE: { connectionString: string } }).HYPERDRIVE.connectionString);
    const [who] = await forTenant({ orgId: ORG }, (query) => query<{ role: string }>("SELECT current_user AS role"), { readOnly: true });
    expect(who?.role).toBe("stockroom_app");
    expect(() => hyperdriveConnectionString({})).toThrow(/HYPERDRIVE/);
  });

  it("sets the company for the transaction only, from the context it is given", async () => {
    const rows = await forTenantAt(appUrl(), { orgId: ORG }, (query) =>
      query<{ tenant: string; customers: number }>("SELECT current_setting('app.tenant_id', true) AS tenant, (SELECT count(*)::int FROM customers) AS customers"),
    );
    expect(rows[0]).toEqual({ tenant: ORG, customers: 18 });
  });

  it("never sends a company id that isn't one to Postgres", async () => {
    await expect(forTenantAt(appUrl(), { orgId: "x'; DROP TABLE orders; --" }, (query) => query("SELECT 1"))).rejects.toThrow(/company id/);
    await expect(forTenantAt(appUrl(), { orgId: "" }, (query) => query("SELECT 1"))).rejects.toThrow(/company id/);
  });

  it("read-only calls run in a READ ONLY transaction: Postgres itself refuses a write", async () => {
    await expect(
      forTenantAt(appUrl(), { orgId: ORG }, (query) => query("INSERT INTO categories (org_id, name) VALUES ($1, 'Sneaky')", [ORG]), { readOnly: true }),
    ).rejects.toThrow(DatabaseError);
    expect(await withDb(async (db) => (await db.query("SELECT count(*)::int AS n FROM categories WHERE name = 'Sneaky'")).rows[0].n)).toBe(0);
  });

  it("an input mistake found mid-transaction rolls everything back and reaches the tool as itself", async () => {
    const outcome = await forTenantAt(appUrl(), { orgId: ORG }, async (query) => {
      await query("INSERT INTO categories (org_id, name) VALUES ($1, 'Half Done')", [ORG]);
      throw new InputError("No such customer.");
    }).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(InputError);
    expect(await withDb(async (db) => (await db.query("SELECT count(*)::int AS n FROM categories WHERE name = 'Half Done'")).rows[0].n)).toBe(0);
  });

  it("stops a slow query after 3 seconds and says the database may be waking up", async () => {
    const outcome = await forTenantAt(appUrl(), { orgId: ORG }, (query) => query("SELECT pg_sleep(5)")).catch((error: unknown) => error as Error);
    expect(outcome).toBeInstanceOf(DatabaseError);
    expect((outcome as Error).message).toContain("didn't answer in time");
  }, 15_000);

  it("survives the connection dropping mid-call: the error is handled, not an unhandled crash", async () => {
    const outcome = await forTenantAt(appUrl(), { orgId: ORG }, (query) => query("SELECT pg_terminate_backend(pg_backend_pid())")).then(
      () => "no error",
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(DatabaseError);
  });

  it("says the database couldn't be reached, without the address or password, when it is down", async () => {
    const down = appUrl().replace(/:(\d+)\//, ":1/");
    const outcome = await forTenantAt(down, { orgId: ORG }, (query) => query("SELECT 1")).catch((error: unknown) => error as Error);
    expect(outcome).toBeInstanceOf(DatabaseError);
    expect((outcome as Error).message).toContain("couldn't be reached");
    expect((outcome as Error).message).not.toContain("127.0.0.1");
  });

  it("closes every connection it opens", async () => {
    const pids = await Promise.all(
      Array.from({ length: 5 }, () => forTenantAt(appUrl(), { orgId: ORG }, async (query) => (await query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))[0]!.pid)),
    );
    let open = pids.length;
    for (let attempt = 0; attempt < 40 && open > 0; attempt += 1) {
      open = await withDb(async (db) => (await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ANY($1::int[])", [pids])).rows[0].n);
      if (open) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(open).toBe(0);
  });
});
