/**
 * npm run db:app-password: gives stockroom_app (the role the Worker connects
 * as) a new random password on the branch in OWNER_DATABASE_URL, and writes the
 * role's own connection string to standard output, for piping only:
 *
 *   npm run --silent db:app-password | <whatever needs it>
 *
 * It refuses to print to a terminal, so the password never lands on a screen
 * or in a terminal's history. Running it again rotates the password; whatever
 * used the old one (Hyperdrive, .env) must be updated with the new string.
 */
import { randomBytes } from "node:crypto";
import { APP_ROLE } from "../src/role-check.ts";
import { withOwner } from "./db.ts";

if (process.stdout.isTTY) {
  console.error("This prints a connection string with a password. Pipe it somewhere instead of showing it on screen.");
  process.exit(1);
}

await withOwner(async (db, url) => {
  const password = randomBytes(24).toString("base64url");
  // ALTER ROLE can't take a parameter, so the server quotes the value itself (format %L).
  const { rows: [statement] } = await db.query<{ sql: string }>("SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', $1::text, $2::text) AS sql", [APP_ROLE, password]);
  await db.query(statement!.sql);
  const app = new URL(url);
  app.username = APP_ROLE;
  app.password = password;
  app.hostname = app.hostname.replace("-pooler.", "."); // Hyperdrive pools by itself: use the direct address
  process.stdout.write(app.href);
});
