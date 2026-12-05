/**
 * Sign-in for the notes server. Better Auth is the OAuth server that Claude and
 * ChatGPT send people to when they add the connector; users, sessions,
 * companies, memberships and OAuth clients live in Cloudflare D1.
 *
 * This file has no relative imports on purpose: scripts/generate-auth-migration.ts
 * imports it in Node to write the D1 schema, so the Worker and its database
 * schema always come from the same plugin list.
 */
import { cimd } from "@better-auth/cimd";
import { classifyHost } from "@better-auth/core/utils/host";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { adminAc, memberAc } from "better-auth/plugins/organization/access";
import { acceptInvitations } from "./members";

/** Where Better Auth's own endpoints live (sign-in, OAuth, JWKS, companies). */
export const AUTH_BASE_PATH = "/api/auth";
/** The protected MCP endpoint. */
export const MCP_PATH = "/mcp";
/** Pages this Worker serves during sign-in (see pages.ts). */
export const SIGN_IN_PAGE = "/sign-in";
export const SELECT_COMPANY_PAGE = "/select-company";
export const CONSENT_PAGE = "/consent";

/** The access token claim that carries the company chosen when connecting. */
export const ORG_CLAIM = "org_id";

/** The two roles a member of a company can have. */
export const ROLES = ["admin", "member"] as const;
export type Role = (typeof ROLES)[number];

export interface AuthConfig {
  /** D1 in the Worker; an in-memory node:sqlite database when generating the migration. */
  database: BetterAuthOptions["database"];
  /** The Worker's public origin, for example https://learn-mcp-step-04.<subdomain>.workers.dev. */
  baseURL: string;
  /** Signs cookies and encrypts the token-signing keys. From BETTER_AUTH_SECRET, never from code. */
  secret: string;
  /** How client metadata documents are fetched. Tests pass their own. */
  fetchClientMetadata?: ClientMetadataResourceFetch;
}

/** Throws at startup if a required setting is missing, instead of running with a weak default. */
export function readAuthSettings(env: { BETTER_AUTH_URL?: string; BETTER_AUTH_SECRET?: string }): { baseURL: string; secret: string } {
  const baseURL = env.BETTER_AUTH_URL?.trim();
  if (!baseURL) throw new Error("BETTER_AUTH_URL is not set. Put the Worker's public URL in wrangler.jsonc vars (or .dev.vars locally).");
  const url = new URL(baseURL);
  if (url.pathname !== "/" || url.search || url.hash) throw new Error("BETTER_AUTH_URL must be an origin only, like https://name.subdomain.workers.dev");
  const secret = env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET is missing or shorter than 32 characters. Set it with `wrangler secret put BETTER_AUTH_SECRET` (or .dev.vars locally).");
  }
  return { baseURL: url.origin, secret };
}

export function createAuth(config: AuthConfig) {
  const resource = new URL(MCP_PATH, config.baseURL).href;
  // Set right after betterAuth() returns; the callbacks below only run during requests.
  let readMemberships: ((userId: string) => Promise<Membership[]>) | undefined;
  let revokeCompanyAccess: ((userId: string, orgId: string) => Promise<void>) | undefined;

  /** The companies a user belongs to, with their role in each, read from D1 on every call. */
  async function membershipsOf(userId: string): Promise<Membership[]> {
    if (!readMemberships) throw new Error("auth is not ready");
    return readMemberships(userId);
  }

  const auth = betterAuth({
    // The name shown to people in Better Auth's own messages.
    appName: "Stockroom notes",
    // The OAuth issuer is baseURL + basePath; every OAuth URL and the token audience are built from it.
    baseURL: config.baseURL,
    basePath: AUTH_BASE_PATH,
    // Signs session cookies and encrypts the private keys that sign access tokens.
    secret: config.secret,
    // Users, sessions, companies, members, OAuth clients, signing keys and rate limits.
    database: config.database,
    // Send nothing about this server to Better Auth's usage statistics.
    telemetry: { enabled: false },

    emailAndPassword: {
      enabled: true,
      // Sign-up signs the person in, so the connector flow continues straight to consent.
      autoSignIn: true,
      // Long enough to resist guessing, short enough that hashing stays cheap.
      minPasswordLength: 12,
      maxPasswordLength: 128,
      // Better Auth's default scrypt runs as plain JavaScript in a Worker and took
      // about 90 ms of CPU on my machine, far over the 10 ms a free-plan request may
      // use. PBKDF2 from WebCrypto runs natively (about 14 ms). See NOTES.md.
      password: { hash: hashPassword, verify: verifyPassword },
    },

    // Count sign-in attempts per client IP in D1, shared by every copy of the Worker.
    rateLimit: { enabled: true, storage: "database" },
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },

    databaseHooks: {
      user: {
        create: {
          // Every new user gets a personal company and is its admin, and joins every
          // company that invited their email (invite_member) and hasn't expired.
          after: async (user): Promise<void> => {
            const name = user.name?.trim() || user.email.split("@")[0] || "My";
            await auth.api.createOrganization({
              body: { name: `${name}'s company`, slug: `personal-${user.id.toLowerCase()}`, userId: user.id },
            });
            await acceptInvitations(auth as unknown as Auth, { id: user.id, email: user.email });
          },
        },
      },
    },

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys at /api/auth/jwks.
      jwt(),

      // Companies (tenants). Only two roles exist, so no one can be made "owner".
      organization({
        roles: { admin: adminAc, member: memberAc },
        creatorRole: "admin",
        // Companies are created by the server (the personal one at sign-up), not by clients.
        allowUserToCreateOrganization: false,
        organizationHooks: {
          // Someone removed from a company loses that company's consents and refresh
          // tokens at once. (/mcp already refuses them, because it checks membership
          // on every request; this also clears what's stored.)
          afterRemoveMember: async ({ member, organization }) => {
            if (!revokeCompanyAccess) throw new Error("auth is not ready");
            await revokeCompanyAccess(member.userId, organization.id);
          },
        },
      }),

      // The OAuth 2.1 server for MCP: authorize, token, consent, discovery metadata,
      // and tokens whose audience is this server's /mcp URL.
      mcp({
        resource,
        loginPage: SIGN_IN_PAGE,
        consentPage: CONSENT_PAGE,
        scopes: ["openid", "profile", "email", "offline_access"],
        // Only the user-facing flows: no client_credentials (machine) tokens.
        grantTypes: ["authorization_code", "refresh_token"],
        // Fallback for clients that don't use Client ID Metadata Documents yet.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // A registering client that doesn't say what it is counts as a desktop
        // ("native") app only if its callback is on this computer (127.0.0.1,
        // localhost) or a custom scheme; anything else must use https.
        clientRegistrationDefaultApplicationType: "infer",
        // Signed-in users can't create, list, change or delete OAuth clients through
        // the session API; clients only come from CIMD or registration.
        clientPrivileges: () => false,
        // After sign-in, ask which company to connect when the user is in more than one.
        postLogin: {
          page: SELECT_COMPANY_PAGE,
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const memberships = await membershipsOf(user.id);
            const active = activeCompanyOf(session);
            if (isContinuation) return !memberships.some((m) => m.organizationId === active);
            return memberships.length !== 1;
          },
          // The company this connection (and its consent) belongs to.
          consentReferenceId: async ({ user, session }) => {
            const memberships = await membershipsOf(user.id);
            const active = activeCompanyOf(session);
            const chosen = memberships.find((m) => m.organizationId === active) ?? (memberships.length === 1 ? memberships[0] : undefined);
            if (!chosen) throw new APIError("FORBIDDEN", { message: "Choose one of your companies before connecting." });
            return chosen.organizationId;
          },
        },
        // Put the chosen company into the access token, signed with the rest of it.
        // Runs for every token, refreshes included: a user who has left the company
        // gets no new token for it (Better Auth doesn't check membership on refresh).
        customAccessTokenClaims: async ({ user, referenceId }) => {
          const stillMember = user && referenceId && (await membershipsOf(user.id)).some((m) => m.organizationId === referenceId);
          if (!stillMember) {
            throw new APIError("BAD_REQUEST", {
              error: "invalid_grant",
              error_description: "This connection's company is no longer one of yours. Connect again and choose a company.",
            });
          }
          return { [ORG_CLAIM]: referenceId };
        },
      }),

      // Client ID Metadata Documents: the client's id is a URL to its own metadata,
      // fetched and checked here, so nothing needs registering in advance.
      cimd({
        fetchClientMetadataResource: config.fetchClientMetadata ?? fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });

  readMemberships = async (userId) => {
    const { adapter } = await auth.$context;
    return adapter.findMany<Membership>({ model: "member", where: [{ field: "userId", value: userId }] });
  };
  revokeCompanyAccess = async (userId, orgId) => {
    const { adapter } = await auth.$context;
    const forThisCompany = [
      { field: "userId", value: userId },
      { field: "referenceId", value: orgId },
    ];
    await adapter.deleteMany({ model: "oauthRefreshToken", where: forThisCompany });
    await adapter.deleteMany({ model: "oauthConsent", where: forThisCompany });
  };
  return Object.assign(auth, { resource });
}

interface Membership {
  organizationId: string;
  role: string;
}

export type Auth = ReturnType<typeof createAuth>;

function activeCompanyOf(session: Record<string, unknown>): string | undefined {
  const value = session.activeOrganizationId;
  return typeof value === "string" && value ? value : undefined;
}

// ---- Passwords: salted PBKDF2-SHA256 through WebCrypto ----

/**
 * PBKDF2 rounds. Each round costs CPU on every sign-in, and a free-plan Worker
 * has about 10 ms per request: 100,000 rounds took about 14 ms on my machine.
 * OWASP suggests 600,000 for PBKDF2-SHA256, which would cost about 6 times as
 * much; that trade-off is written up in NOTES.md.
 */
export const PBKDF2_ITERATIONS = 100_000;
const encoder = new TextEncoder();

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
function fromHex(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) return null;
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}

async function pbkdf2(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password.normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
}

/** Stored as pbkdf2-sha256$<iterations>$<salt hex>$<hash hex>. */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${toHex(salt)}$${toHex(hash)}`;
}

export async function verifyPassword({ hash, password }: { hash: string; password: string }): Promise<boolean> {
  const [scheme, rounds, saltHex, hashHex, ...rest] = hash.split("$");
  const iterations = Number(rounds);
  if (scheme !== "pbkdf2-sha256" || rest.length || !Number.isInteger(iterations) || iterations < 1 || iterations > PBKDF2_ITERATIONS) return false;
  const salt = fromHex(saltHex ?? "");
  const expected = fromHex(hashHex ?? "");
  if (!salt || !expected) return false;
  const actual = await pbkdf2(password, salt, iterations);
  // Compare every byte so the time taken doesn't reveal where they differ.
  let difference = actual.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) difference |= (actual[i] ?? 0) ^ (expected[i] ?? 0);
  return difference === 0;
}

// ---- Fetching client metadata documents (CIMD) from a Worker ----

/** DNS names that never belong to a public client: reserved and private-use suffixes. */
const PRIVATE_NAME_SUFFIXES = [".localhost", ".local", ".internal", ".intranet", ".lan", ".home.arpa", ".test", ".invalid", ".example", ".onion"];

/**
 * Better Auth's own fetcher is Node-only: it resolves DNS once and pins the
 * address. A Worker can't do that, but its fetch() runs on Cloudflare's network,
 * which won't connect to private or loopback addresses or to bare IPs. This
 * fetcher adds what the Worker can check: HTTPS only, GET or HEAD only, a public
 * host name (no IP literals, no reserved names, no credentials, default port),
 * and redirects returned, never followed.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.protocol !== "https:") throw new TypeError("client metadata must be fetched over HTTPS");
  if (request.method !== "GET" && request.method !== "HEAD") throw new TypeError("client metadata is fetched with GET or HEAD only");
  if (url.username || url.password) throw new TypeError("client metadata URLs can't contain credentials");
  if (url.port && url.port !== "443") throw new TypeError("client metadata must be on the default HTTPS port");
  const host = url.hostname.toLowerCase();
  const kind = classifyHost(host);
  if (kind.literal !== "fqdn") throw new TypeError("client metadata hosts must be names, not IP addresses");
  if (kind.kind !== "public" || !host.includes(".") || PRIVATE_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new TypeError("client metadata must come from a public host");
  }
  return fetch(request, { redirect: "manual" });
};
