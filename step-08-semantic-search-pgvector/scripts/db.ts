/**
 * What the db:* scripts share: the owner's connection string, which lives only
 * in the git-ignored .env file (the npm scripts load it) and is never printed.
 * The Worker never sees it: it connects through Hyperdrive as stockroom_app.
 */
import pg from "pg";

/** Which database this is, without the password: user, host and database name. */
export function describeTarget(url: string): string {
  const { username, hostname, pathname } = new URL(url);
  return `${username}@${hostname}${pathname}`;
}

export function ownerUrl(): string {
  const url = process.env.OWNER_DATABASE_URL;
  if (!url) {
    throw new Error("OWNER_DATABASE_URL is not set. Put the branch owner's direct connection string in .env (see .env.example).");
  }
  return url;
}

/** Runs `work` on one owner connection, then closes it. */
export async function withOwner<T>(work: (db: pg.Client, url: string) => Promise<T>): Promise<T> {
  const url = ownerUrl();
  const db = new pg.Client({ connectionString: url });
  db.on("error", (error) => console.error("connection error:", error.message));
  await db.connect();
  try {
    return await work(db, url);
  } finally {
    await db.end();
  }
}
