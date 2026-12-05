/**
 * The Worker's only door to Postgres: forTenant().
 *
 * Every tool call runs as one transaction for one company:
 *   BEGIN [READ ONLY]
 *   SELECT set_config('app.tenant_id', $1, true), set_config('statement_timeout', '3s', true)
 *   ... the tool's fixed queries, each also filtering on org_id = $1 ...
 *   COMMIT
 * The company ($1) comes only from the verified token (src/identity.ts), never
 * from tool input. The final `true` in set_config keeps the setting inside this
 * transaction: a pooled connection handed to the next request carries nothing
 * over, and a query that runs without it sees no rows (the policies in
 * db/migrations/0006 fail closed).
 *
 * The connection goes through Hyperdrive (env.HYPERDRIVE), which keeps warm,
 * pooled connections to Neon near the database, signed in as stockroom_app, the
 * least-privilege role (db/migrations/0005). Hyperdrive's query cache is off for
 * this config: a cache keyed on the SQL text and parameters can't see which
 * company set_config chose, so it could hand one company another's rows.
 */
import { env } from "cloudflare:workers";
import { Client, type QueryResultRow } from "pg";
import { databaseFor } from "./router";

/** How long one statement may run (book lesson 19.17: 3 s per query). */
const STATEMENT_TIMEOUT = "3s";
/** How long to wait for a connection (5 s covers Neon waking up a suspended compute). */
const CONNECT_TIMEOUT_MS = 5_000;
/** The shape of a Better Auth company id; anything else never reaches Postgres. */
const ORG_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** The one thing a tool needs from a transaction: run a fixed query with parameters. */
export type Query = <Row extends QueryResultRow>(sql: string, params?: unknown[]) => Promise<Row[]>;

/** Who the transaction is for: the company from the verified token, and the Hyperdrive binding that serves it. */
export interface TenantContext {
  orgId: string;
  /** HYPERDRIVE for the shared tier; a dedicated company's own binding otherwise (src/router.ts). */
  database?: string;
}

export interface TransactionOptions {
  /** Reads only: Postgres itself refuses any write in the transaction. */
  readOnly?: boolean;
}

/** The database couldn't be reached, timed out or refused. The message is safe to show the model. */
export class DatabaseError extends Error {
  override name = "DatabaseError";
}

/** The connection string Hyperdrive hands this Worker (locally, the dev branch's). */
export function hyperdriveConnectionString(bindings: { HYPERDRIVE?: { connectionString?: string } } = env as never): string {
  const url = bindings.HYPERDRIVE?.connectionString;
  if (!url) throw new Error("The HYPERDRIVE binding is missing; see wrangler.jsonc and .env.example.");
  return url;
}

/** The parts of an error that are safe to log: never a message, which can quote rows or SQL. */
function loggable(error: unknown): Record<string, unknown> {
  if (error && typeof error === "object") {
    const e = error as { code?: unknown; name?: unknown; routine?: unknown };
    return { name: e.name, code: e.code, routine: e.routine };
  }
  return { name: typeof error };
}

/** What happened, the likely cause, and what to do next. */
function friendly(error: unknown, connected: boolean): DatabaseError {
  const code = (error as { code?: unknown })?.code;
  if (code === "57014") {
    return new DatabaseError("The sales database didn't answer in time. It may be waking up. Try again in a few seconds.");
  }
  if (!connected) return new DatabaseError("The sales database couldn't be reached. It may be waking up. Try again in a few seconds.");
  return new DatabaseError("The sales database returned an error, so nothing was changed. Try again in a moment.");
}

/**
 * Runs `work` as one transaction for one company, at the given connection
 * string. Tools call forTenant(), which uses Hyperdrive; tests call this
 * directly to point at a test role or a dead address.
 */
export async function forTenantAt<T>(
  connectionString: string,
  ctx: TenantContext,
  work: (query: Query) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  if (!ORG_ID_PATTERN.test(ctx.orgId)) throw new Error("forTenant needs the company id from the verified token.");
  const client = new Client({ connectionString, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  // A connection that drops while idle emits 'error' on the client; without a
  // listener that is an unhandled error event that crashes the request.
  // Once this code has closed the connection, a late "socket closed" from it is expected, not news.
  let closing = false;
  client.on("error", (error) => {
    if (!closing) console.error("postgres connection error", loggable(error));
  });

  const query: Query = async (sql, params = []) => (await client.query(sql, params)).rows;
  let connected = false;
  try {
    await client.connect();
    connected = true;
    await client.query(options.readOnly ? "BEGIN READ ONLY" : "BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('statement_timeout', $2, true)", [ctx.orgId, STATEMENT_TIMEOUT]);
    const result = await work(query);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    if (error instanceof InputError) throw error;
    console.error(connected ? "postgres transaction failed" : "postgres connect failed", loggable(error));
    throw friendly(error, connected);
  } finally {
    // Ending the connection also rolls back a transaction that didn't commit.
    closing = true;
    await client.end().catch(() => {});
  }
}

/**
 * The single helper every tool uses: one transaction, for the caller's company,
 * through the Hyperdrive config that serves that company's tier (src/router.ts).
 */
export function forTenant<T>(ctx: TenantContext, work: (query: Query) => Promise<T>, options: TransactionOptions = {}): Promise<T> {
  return forTenantAt(databaseFor({ orgId: ctx.orgId, database: ctx.database ?? "HYPERDRIVE" }), ctx, work, options);
}

/**
 * A mistake in the tool's input found inside the transaction (an unknown
 * customer, say). Throwing it rolls the transaction back, and the tool turns it
 * into an error message the model can act on.
 */
export class InputError extends Error {
  override name = "InputError";
}
