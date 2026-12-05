/**
 * The Worker's door to Neon Postgres: one connection per call, one READ ONLY
 * transaction, then the connection is closed.
 *
 * Why a new connection every time: a Worker can't keep a socket open between
 * requests (each request's I/O belongs to that request), so there is no pool to
 * reuse here. Step 6 puts Hyperdrive in front of Neon, which keeps warm
 * connections near the database and makes this cheap.
 *
 * Why READ ONLY: every tool in this step only reads. Running each call inside
 * `BEGIN READ ONLY` means Postgres itself refuses any write, even if a query
 * were ever changed to try one. The tools' SQL is fixed in src/sales.ts and the
 * model only ever picks a question and fills in typed parameters.
 */
import { Client, type QueryResultRow } from "pg";

/** How long one statement may run before Postgres cancels it. */
const STATEMENT_TIMEOUT = "5s";
/** How long to wait for Neon to accept the connection (a suspended compute wakes in about a second). */
const CONNECT_TIMEOUT_MS = 10_000;

/** The one thing a tool needs from a connection: run a fixed query with parameters. */
export type Query = <Row extends QueryResultRow>(sql: string, params?: unknown[]) => Promise<Row[]>;

/** The database couldn't be reached or answered with an error. The message is safe to show. */
export class DatabaseError extends Error {
  override name = "DatabaseError";
}

/**
 * Reads the connection string. It is a Wrangler secret (and .dev.vars locally);
 * a missing or malformed one is a setup mistake, so fail loudly instead of
 * connecting somewhere unexpected.
 */
export function readDatabaseUrl(env: { DATABASE_URL?: string }): string {
  const url = env.DATABASE_URL;
  if (!url || !/^postgres(?:ql)?:\/\/[^/\s]+\/\S+$/.test(url)) {
    throw new Error("DATABASE_URL is not set to a postgres:// connection string. Set it with `npx wrangler secret put DATABASE_URL` (and in .dev.vars for local runs).");
  }
  return url;
}

/**
 * The parts of a Postgres error that are safe to log: its SQLSTATE code and
 * where it happened, never the message's details, which can quote row values.
 */
function loggable(error: unknown): Record<string, unknown> {
  if (error && typeof error === "object") {
    const e = error as { code?: unknown; name?: unknown; routine?: unknown };
    return { name: e.name, code: e.code, routine: e.routine };
  }
  return { name: typeof error };
}

/**
 * Opens a connection, runs `work` inside one READ ONLY transaction with a
 * statement timeout, commits, and closes the connection whatever happens.
 */
export async function readOnly<T>(connectionString: string, work: (query: Query) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  // Without a listener, a connection that drops while idle (Neon suspending,
  // a network blip) emits 'error' on the client, which is an unhandled error
  // event that crashes the request. With one, it is logged and the pending
  // query fails normally, so the tool can say "try again".
  client.on("error", (error) => console.error("postgres connection error", loggable(error)));

  const query: Query = async (sql, params = []) => (await client.query(sql, params)).rows;
  let connected = false;
  try {
    await client.connect();
    connected = true;
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
    const result = await work(query);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    console.error(connected ? "postgres query failed" : "postgres connect failed", loggable(error));
    throw new DatabaseError(connected ? "The sales database returned an error." : "The sales database couldn't be reached.");
  } finally {
    // Closing also rolls back a transaction that didn't commit.
    await client.end().catch(() => {});
  }
}
