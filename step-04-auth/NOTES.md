# Step 04 notes: Sign-in with Better Auth and D1

**Live MCP URL:** https://learn-mcp-step-04.tasmeerjamali.workers.dev/mcp

**Done when:** a person adds the `/mcp` URL in Claude and in ChatGPT, signs up or in on the server's own page, picks a company if they belong to more than one, approves, and from then on sees and changes only their own notes in that company; `list_company_members` gives an admin the member list and a member a 403.

**Defence video:** https://youtu.be/sIHuinM9GxM (unlisted, 4:55)

## What I built (rewrite in your own words before you commit)

- The step 03 notes server behind OAuth sign-in: `/mcp` answers 401 without a valid token and points to its protected-resource metadata, which is how Claude and ChatGPT find where to sign in.
- Better Auth runs in the same Worker as the OAuth server, with its data (users, sessions, companies, members, OAuth clients, signing keys) in D1. Notes stay in KV.
- Three pages: `/sign-in` (or create an account), `/select-company` (only for someone in more than one company) and `/consent`.
- Every user is in companies with a role, `admin` or `member`; signing up creates a personal company with you as admin.
- Note keys are `org:<orgId>:user:<userId>:note:<noteId>`, so each user sees only their own notes in the company they connected with.
- `list_company_members` is admin-only: a member gets a `403 Forbidden` tool error.

## How connecting works (rewrite in your own words)

1. The client calls `/mcp` without a token and gets 401 with a link to `/.well-known/oauth-protected-resource/mcp`, which names `/api/auth` as the authorization server.
2. The client identifies itself with a Client ID Metadata Document (its id is the URL of its own description) or, as the fallback, Dynamic Client Registration.
3. The browser opens `/api/auth/oauth2/authorize` with a PKCE challenge and `resource=<server>/mcp`, and lands on `/sign-in` with a signed copy of the request, which the page sends back so it can't be changed on the way.
4. Someone in two companies picks one on `/select-company`; then they allow the connection on `/consent`, and the client gets a code.
5. The client trades the code and its PKCE verifier for a signed access token (audience: this server's `/mcp`; `sub`: the user; `org_id`: the company) and a refresh token.
6. On every `/mcp` call the token's signature, issuer, audience and expiry are checked, the role is read from D1, and only then is an MCP server built for that one caller (`createServer(caller)` in `src/index.ts`). No tool takes a user, company or role as input.

## The choices that matter (rewrite in your own words)

- **The company is chosen when connecting and travels in the token; the role doesn't.** The role is read from D1 on every request, so a promotion or a removal works on the next call. Removing a member also deletes their consents and refresh tokens for that company, and a refresh for a company you've left is refused.
- **PBKDF2 instead of scrypt for passwords.** Better Auth's default scrypt runs as plain JavaScript in a Worker and took about 90 ms of CPU on my machine; a free-plan request gets about 10 ms. PBKDF2 runs natively (about 14 ms at 100,000 rounds). OWASP suggests 600,000 rounds, about six times the CPU, so this is a trade-off to revisit on a paid plan.
- **One Better Auth instance per copy of the Worker.** Building it costs about 3 to 6 ms of CPU, too much per request. It holds settings only; a test sends 16 callers at once to a cold Worker with no hangs.
- **My own CIMD fetcher.** Better Auth's is Node-only (it pins the DNS answer). On Workers the fetcher allows https and public host names only, no IP addresses, reserved names, credentials or other ports, and never follows a redirect; Cloudflare's network can't reach private addresses anyway.
- **The step 3 change notice is gone (a tenant-isolation decision).** It went to every listener, whatever their company, which tells one company when another is active, and on Workers it never crossed requests anyway. A test fails if a broadcast comes back.
- Every Better Auth setting has a comment saying why, in `src/auth.ts`.

## Which registration Claude and ChatGPT use (checked Nov 29, 2026; write down what you actually see)

- **Claude** uses a Client ID Metadata Document when the server advertises support, and falls back to Dynamic Client Registration ([Claude docs](https://claude.com/docs/connectors/building/authentication)). Its callback is `https://claude.ai/api/mcp/auth_callback`.
  - **Seen live, Nov 30, 2026:** adding the connector, claude.ai marked both "Sign in now" and "Use Claude's published identity (CIMD)" as *Detected*; after sign-in the live D1 held one OAuth client, `https://claude.ai/oauth/mcp-oauth-client-metadata` ("Claude"), one consent and one refresh token. So Claude registered with CIMD, not DCR (`claude.png`).
- **ChatGPT** supports both and prefers CIMD unless the connector's builder picks DCR ([OpenAI docs](https://developers.openai.com/apps-sdk/build/auth)). This server sends `iss` with the code, so ChatGPT should use `https://chatgpt.com/connector_platform_oauth_redirect`. Forum threads report CIMD trouble with ChatGPT ([example](https://community.openai.com/t/cimd-is-unavailable-because-the-server-did-not-advertise-cimd-support/1378920)); if it fails, try DCR.
  - **Seen live, Nov 30, 2026:** ChatGPT registered with CIMD too: the live D1 shows a second OAuth client, `https://chatgpt.com/oauth/client.json` ("ChatGPT"), beside Claude's, for the same Stockroom user (two consents). Neither app needed the DCR fallback (`chatgpt.png`).

## Deploy and connect (prompts 3 and 7)

```bash
npx wrangler login
npx wrangler d1 create learn-mcp-step-04-auth          # paste the database_id into wrangler.jsonc
npx wrangler d1 migrations apply AUTH_DB --remote      # the schema in migrations/ (made by npm run auth:migration)
npx wrangler secret put BETTER_AUTH_SECRET             # paste a random value; make one with:
                                                       # node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
npm run deploy                                         # after setting vars.BETTER_AUTH_URL to your workers.dev URL
```

- **claude.ai:** Settings, Connectors, Add custom connector, paste the `/mcp` URL, Connect, create an account, Allow. Then: "Note that Ali at Karachi Foods wants a price list on Friday", and "list my notes".
- **Claude Desktop:** Anthropic says custom connectors follow your account into Claude Desktop ([help center](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)); check it shows up and run the same two requests.
- **ChatGPT:** the menu has moved more than once; OpenAI's [developer mode article](https://help.openai.com/en/articles/12584461-developer-mode-and-full-mcp-connectors-in-chatgpt) has the current path (Settings, Apps or Connectors, Advanced, Developer mode, then create one with the `/mcp` URL and OAuth). Check your plan allows it.
- **To show the 403:** sign up a second account in a private window, then add it to the first account's company (there's no invite screen yet):

```bash
npx wrangler d1 execute AUTH_DB --remote --command "SELECT o.id, o.name FROM organization o JOIN member m ON m.organizationId = o.id JOIN user u ON u.id = m.userId WHERE u.email = '<first account email>'"
npx wrangler d1 execute AUTH_DB --remote --command "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) SELECT lower(hex(randomblob(16))), '<company id>', id, 'member', strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM user WHERE email = '<second account email>'"
```

Connect as the second account, choose the first account's company, and ask for the members: a 403.

## Security review (prompt 8; rewrite in your own words)

- **Tokens:** signature (this server's keys), issuer, audience `/mcp`, expiry and client are checked on every call. Tests sign tokens with the server's own key and change one claim at a time: wrong audience, wrong issuer, expired, or no client are all refused (401), and a correctly signed token for a company the user isn't in gets 403. A tampered signature is refused too.
- **Storage failures:** if KV or D1 fails, every tool answers with a "try again" tool error instead of crashing, and `/mcp` answers 503 when it can't check membership (tests).
- **Memberships:** one per person per company, enforced by a unique index (`migrations/0002_member_unique.sql`), so a removed member can't keep access through a duplicate row (test).
- **Redirect URIs:** must match the registered or CIMD-listed ones exactly, https except loopback for desktop apps, PKCE S256 required; an unregistered redirect never gets a code, a wrong verifier gets 400 (tests).
- **Client registration:** CIMD fetches public https hosts only, never following redirects (12 bad URLs refused in a test); registration is rate limited per IP; signed-in users can't manage OAuth clients; no machine tokens.
- **Secrets:** `BETTER_AUTH_SECRET` only as a Wrangler secret; if it's missing, every sign-in and `/mcp` request fails with an error saying so; tests use a new random one each run, `.dev.vars` is git-ignored; the secret scan is clean.
- **CORS:** `/mcp` and the public OAuth endpoints (discovery, token, register, revoke, keys) allow any origin, because they use tokens, not cookies; everything that uses the sign-in cookie, and the pages, send no CORS headers (tests).
- **Pages:** scripts from this server only, can't be framed (no clickjacking the consent page), names and emails inserted as text, never HTML (test).
- **Accepted for now:** open client registration (rate limited; anyone can add a client row); email addresses aren't verified (no email service yet; a fake address only gets an empty company); 100,000 PBKDF2 rounds; no invite screen; SSO (optional prompt 9) not built.

## How to run it

```bash
cd step-04-auth
npm install
cp .dev.vars.example .dev.vars            # put a random secret in it
npx wrangler d1 migrations apply AUTH_DB --local
npm run typecheck
npm test                                  # Workers runtime, exit code 0
npm run dev                               # http://localhost:8787/mcp
```

## What I checked

| Check | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm test` | all pass, exit 0: discovery, the whole sign-in flow, CIMD, isolation between users and companies, the admin tool, roles and removals, CORS, pages, passwords, a cold-start burst |
| Broke the code on purpose (`.loop/mutations.txt`) | every break caught |
| MCP probe of the local server | 401 with the sign-in metadata; PKCE, DCR and CIMD advertised |
| MCP probe of the live server (Nov 30) | the same: 401 with the sign-in metadata |
| claude.ai, live (Nov 30) | signed up on the server's page, Claude saved a note with `create_note` and listed only my own note with `list_notes` (`claude.png`, `claude-save-note.png`, `claude-list-notes.png`) |
| ChatGPT developer mode, live (Nov 30) | signed in through OAuth; `create_note`, `list_notes` (my own two notes) and `list_company_members` (me, admin) all worked (`chatgpt.png`, email redacted) |
| Second AI review (Codex, review only) | its points fixed: duplicate memberships, storage errors, direct token-claim tests, one wrong sentence here |
| Real browser on the local server | sign-up, consent, back to the client, token, a note saved; a two-company user got the company page and, as a member, the 403 |
| Secret scan | clean |

## What I learned (write after testing in Claude and ChatGPT)

- What did Claude get wrong more than once?
- What was the prompt missing?
- Which check caught a real problem?
