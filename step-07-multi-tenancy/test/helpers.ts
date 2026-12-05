/**
 * Test helpers: a tiny browser with a cookie jar, and the whole OAuth flow a
 * connector runs (authorize, sign up or in on our page, choose a company,
 * consent, token), all against the real Worker inside the Workers runtime.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import { createAuth, readAuthSettings } from "../src/auth";

export const ORIGIN = "http://localhost";
export const MCP_URL = new URL("/mcp", ORIGIN);
export const REDIRECT_URI = "http://127.0.0.1:43123/callback";
export const SCOPE = "openid profile email offline_access";

/** A random documentation-range address, so each test caller has its own rate-limit bucket. */
export const randomIp = () => `203.0.113.${1 + Math.floor(Math.random() * 254)}`;

/**
 * Sends a request straight to the Worker, with the Host header a request to this
 * URL carries and, unless the caller set one, the client IP Cloudflare would add.
 */
export function workerFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input instanceof URL ? input.href : input, init);
  request.headers.set("host", new URL(request.url).host);
  if (!request.headers.has("cf-connecting-ip")) request.headers.set("cf-connecting-ip", randomIp());
  return exports.default.fetch(request);
}

/** One person's browser: keeps cookies, sends same-origin POSTs like a page script does. */
export class Browser {
  readonly cookies = new Map<string, string>();
  /** One person, one address, like a real browser. */
  readonly ip = randomIp();

  async fetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("cf-connecting-ip", this.ip);
    if (this.cookies.size) headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    if (init.method && init.method !== "GET") headers.set("origin", ORIGIN);
    const response = await workerFetch(new URL(url, ORIGIN), { ...init, headers, redirect: "manual" });
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(";")[0] ?? "";
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (!value || /max-age=0/i.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }

  async get(path: string): Promise<{ status: number; data: any }> {
    const response = await this.fetch(path, { headers: { accept: "application/json" } });
    return { status: response.status, data: await response.json().catch(() => null) };
  }

  async post(path: string, body: unknown): Promise<{ status: number; data: any }> {
    const response = await this.fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  }
}

const base64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

/** Registers a public client with Dynamic Client Registration, the fallback older MCP clients use. */
export async function registerClient(name = "Test MCP client", redirectUri = REDIRECT_URI): Promise<string> {
  const response = await workerFetch(`${ORIGIN}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  const data = (await response.json()) as { client_id?: string };
  expect(response.status, JSON.stringify(data)).toBeLessThan(300);
  expect(data.client_id).toBeTruthy();
  return data.client_id as string;
}

let counter = 0;
export function uniqueEmail(label: string): string {
  counter += 1;
  return `${label}-${Date.now().toString(36)}-${counter}@example.com`;
}

export const PASSWORD = "correct horse battery staple";

export interface Connection {
  accessToken: string;
  refreshToken: string | undefined;
  userId: string;
  email: string;
  browser: Browser;
  clientId: string;
}

export interface ConnectOptions {
  email?: string;
  name?: string;
  /** Sign in to an existing account instead of creating one. */
  existing?: boolean;
  /** The company to pick on the company page, when the user has more than one. */
  chooseCompany?: string;
  clientId?: string;
  redirectUri?: string;
  browser?: Browser;
  resource?: string;
}

/** Path and query of a redirect target, wherever it points. */
const queryOf = (url: string) => new URL(url, ORIGIN).search.slice(1);
const pathOf = (url: string) => new URL(url, ORIGIN).pathname;

/**
 * Runs the OAuth flow Claude or ChatGPT runs when the connector is added, and
 * returns the access token. Each step asserts what a person would see.
 */
export async function connectUser(options: ConnectOptions = {}): Promise<Connection> {
  const browser = options.browser ?? new Browser();
  const clientId = options.clientId ?? (await registerClient());
  const redirectUri = options.redirectUri ?? REDIRECT_URI;
  const email = options.email ?? uniqueEmail("user");
  const { verifier, challenge } = await pkcePair();
  const state = crypto.randomUUID();

  // 1. The client sends the browser to /authorize; without a session we land on the sign-in page.
  const authorize = new URL("/api/auth/oauth2/authorize", ORIGIN);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: options.resource ?? MCP_URL.href,
  }).toString();
  const start = await browser.fetch(authorize);
  let next = start.headers.get("location") ?? "";
  expect(start.status, `authorize answered ${start.status}: ${await start.clone().text()}`).toBe(302);

  // 2. Sign up (or in) on our page, passing the signed request back as oauth_query.
  if (pathOf(next) === "/sign-in") {
    const body = { email, password: PASSWORD, oauth_query: queryOf(next) };
    const signed = options.existing
      ? await browser.post("/api/auth/sign-in/email", body)
      : await browser.post("/api/auth/sign-up/email", { ...body, name: options.name ?? "Test User" });
    expect(signed.status, JSON.stringify(signed.data)).toBe(200);
    expect(signed.data?.redirect).toBe(true);
    next = signed.data.url;
  }

  // 3. With more than one company, choose which one this connection is for.
  if (pathOf(next) === "/select-company") {
    expect(options.chooseCompany, "the flow asked for a company but the test didn't choose one").toBeTruthy();
    const active = await browser.post("/api/auth/organization/set-active", { organizationId: options.chooseCompany });
    expect(active.status, JSON.stringify(active.data)).toBe(200);
    const resumed = await browser.post("/api/auth/oauth2/continue", { postLogin: true, oauth_query: queryOf(next) });
    expect(resumed.status, JSON.stringify(resumed.data)).toBe(200);
    next = resumed.data.url;
  }

  // 4. Approve on the consent page; the client's redirect URI gets the code.
  if (pathOf(next) === "/consent") {
    const consent = await browser.post("/api/auth/oauth2/consent", { accept: true, oauth_query: queryOf(next) });
    expect(consent.status, JSON.stringify(consent.data)).toBe(200);
    next = consent.data.url;
  }
  const callback = new URL(next, ORIGIN);
  expect(`${callback.origin}${callback.pathname}`).toBe(redirectUri);
  expect(callback.searchParams.get("state")).toBe(state);
  const code = callback.searchParams.get("code");
  expect(code, `no code in ${next}`).toBeTruthy();

  // 5. The client trades the code (and its PKCE verifier) for tokens.
  const token = await exchangeCode({ code: code as string, clientId, redirectUri, verifier, resource: options.resource ?? MCP_URL.href });
  const session = await browser.get("/api/auth/get-session");
  return { accessToken: token.access_token, refreshToken: token.refresh_token, userId: session.data.user.id, email, browser, clientId };
}

export async function exchangeCode(input: { code: string; clientId: string; redirectUri: string; verifier: string; resource: string }) {
  const response = await workerFetch(`${ORIGIN}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
      client_id: input.clientId,
      code_verifier: input.verifier,
      resource: input.resource,
    }),
  });
  const data = (await response.json()) as { access_token: string; refresh_token?: string; token_type: string; scope?: string };
  expect(response.status, JSON.stringify(data)).toBe(200);
  return data;
}

type Era = "modern" | "legacy";

/** An MCP client that sends this access token with every request. */
export async function mcpClient(accessToken: string, era: Era = "modern"): Promise<Client> {
  const client = new Client(
    { name: "step-04-tests", version: "1.0.0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
  );
  const authorizedFetch = (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input instanceof URL ? input.href : input, init);
    request.headers.set("authorization", `Bearer ${accessToken}`);
    return workerFetch(request);
  };
  await client.connect(new StreamableHTTPClientTransport(MCP_URL, { fetch: authorizedFetch }));
  return client;
}

/** The same Better Auth the Worker uses, for server-side setup a person would do through an admin screen. */
export function serverAuth() {
  return createAuth({ database: env.AUTH_DB, ...readAuthSettings(env as unknown as Record<string, string>) });
}

/** The ids of the companies a user belongs to, read straight from D1. */
export async function companiesOf(userId: string): Promise<Array<{ organizationId: string; role: string }>> {
  const { results } = await env.AUTH_DB.prepare(`SELECT "organizationId", "role" FROM "member" WHERE "userId" = ?1 ORDER BY "createdAt"`)
    .bind(userId)
    .all<{ organizationId: string; role: string }>();
  return results;
}

export function textOf(result: { content?: unknown }): string {
  const blocks = (result.content ?? []) as Array<{ type: string; text?: string }>;
  return blocks.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
}
