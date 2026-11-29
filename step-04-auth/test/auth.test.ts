import { describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource, hashPassword, PBKDF2_ITERATIONS, verifyPassword } from "../src/auth";
import {
  Browser,
  companiesOf,
  connectUser,
  exchangeCode,
  MCP_URL,
  mcpClient,
  ORIGIN,
  PASSWORD,
  pkcePair,
  registerClient,
  SCOPE,
  textOf,
  uniqueEmail,
  workerFetch,
} from "./helpers";

const rpc = (method: string) =>
  workerFetch(MCP_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
  });

describe("finding where to sign in (discovery)", () => {
  it("answers /mcp without a token with 401 and a pointer to the protected-resource metadata", async () => {
    const response = await rpc("tools/list");
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("publishes protected-resource metadata naming this server's /mcp and its authorization server", async () => {
    const response = await workerFetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as { resource: string; authorization_servers: string[] };
    expect(metadata.resource).toBe(MCP_URL.href);
    expect(metadata.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
  });

  it("publishes authorization-server metadata with PKCE S256, CIMD and the registration fallback", async () => {
    const response = await workerFetch(`${ORIGIN}/.well-known/oauth-authorization-server/api/auth`);
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe(`${ORIGIN}/api/auth`);
    expect(metadata.authorization_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/authorize`);
    expect(metadata.token_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/token`);
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.registration_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/register`);
    expect(metadata.grant_types_supported).toEqual(expect.arrayContaining(["authorization_code", "refresh_token"]));
    expect(metadata.grant_types_supported).not.toContain("client_credentials");
    // Claude picks CIMD only when public clients ("none") are allowed at the token endpoint;
    // ChatGPT uses its fixed callback when the server names itself in the redirect (iss).
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
    expect(metadata.authorization_response_iss_parameter_supported).toBe(true);
  });
});

describe("connecting: the OAuth flow a connector runs", () => {
  it("signs a new user up, creates their personal company with them as admin, and issues a token for /mcp", async () => {
    const connection = await connectUser({ name: "Ayesha Khan" });

    const companies = await companiesOf(connection.userId);
    expect(companies).toEqual([expect.objectContaining({ role: "admin" })]);
    const list = await connection.browser.get("/api/auth/organization/list");
    expect(list.data.map((c: { name: string }) => c.name)).toEqual(["Ayesha Khan's company"]);

    // The token is a JWT for this server's /mcp, naming the user and the company.
    const [, payload] = connection.accessToken.split(".");
    const claims = JSON.parse(atob((payload ?? "").replace(/-/g, "+").replace(/_/g, "/")));
    expect(claims.sub).toBe(connection.userId);
    // The audience is this server's /mcp; with the openid scope Better Auth adds its
    // own userinfo endpoint too, so the same token can read the user's profile.
    expect([claims.aud].flat()).toContain(MCP_URL.href);
    expect([claims.aud].flat().every((aud: string) => aud === MCP_URL.href || aud.startsWith(`${ORIGIN}/api/auth/`))).toBe(true);
    expect(claims.azp).toBe(connection.clientId);
    expect(claims.iss).toBe(`${ORIGIN}/api/auth`);
    expect(claims.org_id).toBe(companies[0]?.organizationId);

    const client = await mcpClient(connection.accessToken);
    const saved = await client.callTool({ name: "create_note", arguments: { account: "Karachi Foods", text: "Signed in and saved." } });
    expect(saved.isError).toBeFalsy();
    await client.close();
  });

  it("signs an existing user back in and connects again", async () => {
    const email = uniqueEmail("returning");
    await connectUser({ email });
    const again = await connectUser({ email, existing: true });
    const client = await mcpClient(again.accessToken);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("list_notes");
    await client.close();
  });

  it("refuses a wrong password with a message, and issues nothing", async () => {
    const email = uniqueEmail("wrong-password");
    await connectUser({ email });
    const browser = new Browser();
    const result = await browser.post("/api/auth/sign-in/email", { email, password: "not the right password" });
    expect(result.status).toBe(401);
    expect(browser.cookies.size).toBe(0);
  });

  it("a code can't be exchanged without the PKCE verifier it was issued for", async () => {
    const browser = new Browser();
    const clientId = await registerClient();
    const { challenge } = await pkcePair();
    const authorize = new URL("/api/auth/oauth2/authorize", ORIGIN);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:43123/callback",
      scope: SCOPE,
      state: "s",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: MCP_URL.href,
    }).toString();
    const signIn = (await browser.fetch(authorize)).headers.get("location") ?? "";
    const signedUp = await browser.post("/api/auth/sign-up/email", {
      name: "PKCE Test",
      email: uniqueEmail("pkce"),
      password: PASSWORD,
      oauth_query: new URL(signIn, ORIGIN).search.slice(1),
    });
    const consent = await browser.post("/api/auth/oauth2/consent", { accept: true, oauth_query: new URL(signedUp.data.url, ORIGIN).search.slice(1) });
    const code = new URL(consent.data.url).searchParams.get("code") as string;

    const wrongVerifier = (await pkcePair()).verifier;
    const response = await workerFetch(`${ORIGIN}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "http://127.0.0.1:43123/callback",
        client_id: clientId,
        code_verifier: wrongVerifier,
        resource: MCP_URL.href,
      }),
    });
    expect(response.status).toBe(400);
    await expect(exchangeCode({ code, clientId, redirectUri: "http://127.0.0.1:43123/callback", verifier: wrongVerifier, resource: MCP_URL.href })).rejects.toThrow();
  });

  it("refuses an authorization request whose redirect URI the client didn't register", async () => {
    const clientId = await registerClient();
    const { challenge } = await pkcePair();
    const authorize = new URL("/api/auth/oauth2/authorize", ORIGIN);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://attacker.example.net/steal",
      scope: SCOPE,
      state: "s",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: MCP_URL.href,
    }).toString();
    const response = await new Browser().fetch(authorize);
    const location = response.headers.get("location") ?? "";
    expect(location.startsWith("https://attacker.example.net")).toBe(false);
  });
});

describe("denying on the consent page", () => {
  it("sends the browser back to the client with access_denied and no code", async () => {
    const browser = new Browser();
    const clientId = await registerClient();
    const { challenge } = await pkcePair();
    const authorize = new URL("/api/auth/oauth2/authorize", ORIGIN);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:43123/callback",
      scope: SCOPE,
      state: "deny-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: MCP_URL.href,
    }).toString();
    const signIn = (await browser.fetch(authorize)).headers.get("location") ?? "";
    const signedUp = await browser.post("/api/auth/sign-up/email", {
      name: "Denier",
      email: uniqueEmail("deny"),
      password: PASSWORD,
      oauth_query: new URL(signIn, ORIGIN).search.slice(1),
    });
    const denied = await browser.post("/api/auth/oauth2/consent", { accept: false, oauth_query: new URL(signedUp.data.url, ORIGIN).search.slice(1) });
    expect(denied.status).toBe(200);
    const back = new URL(denied.data.url);
    expect(back.origin + back.pathname).toBe("http://127.0.0.1:43123/callback");
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("deny-state");
    expect(back.searchParams.get("code")).toBeNull();
  });
});

describe("tokens on /mcp", () => {
  it("rejects a token whose signature was tampered with", async () => {
    const { accessToken } = await connectUser();
    const [header, payload, signature] = accessToken.split(".");
    const forged = `${header}.${payload}.${(signature ?? "").slice(0, -4)}AAAA`;
    const response = await workerFetch(MCP_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${forged}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(401);
  });

  it("rejects a token issued for a different resource", async () => {
    // Our own authorization server, asked for a token for another resource, must not
    // produce one that /mcp accepts.
    const outcome = await connectUser({ resource: "https://other.example.com/mcp" }).then(
      async (connection) => {
        const response = await workerFetch(MCP_URL, {
          method: "POST",
          headers: { authorization: `Bearer ${connection.accessToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
        return response.status;
      },
      () => "refused at sign-in",
    );
    expect([401, "refused at sign-in"]).toContain(outcome);
  });

  it("refreshes an access token with the refresh token, keeping the same company", async () => {
    const connection = await connectUser();
    const response = await workerFetch(`${ORIGIN}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: connection.refreshToken as string,
        client_id: connection.clientId,
        resource: MCP_URL.href,
      }),
    });
    const data = (await response.json()) as { access_token: string };
    expect(response.status, JSON.stringify(data)).toBe(200);
    const oldClaims = JSON.parse(atob((connection.accessToken.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/")));
    const newClaims = JSON.parse(atob((data.access_token.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/")));
    expect(newClaims.org_id).toBe(oldClaims.org_id);
    const client = await mcpClient(data.access_token);
    expect(textOf(await client.callTool({ name: "list_notes", arguments: {} }))).toContain("No notes");
    await client.close();
  });
});

describe("Client ID Metadata Documents (CIMD)", () => {
  it("connects a client whose id is the URL of its metadata document, fetched without following redirects", async () => {
    const clientId = "https://client.example.com/oauth/metadata.json";
    const redirectUri = "https://client.example.com/callback";
    const document = {
      client_id: clientId,
      client_name: "Example CIMD client",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
    const realFetch = globalThis.fetch;
    const seen: Array<{ url: string; redirect: string | undefined }> = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== clientId) return realFetch(input, init);
      seen.push({ url, redirect: init?.redirect });
      return new Response(JSON.stringify(document), { headers: { "content-type": "application/json", "cache-control": "max-age=300" } });
    });
    try {
      const connection = await connectUser({ clientId, redirectUri });
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((s) => s.redirect === "manual")).toBe(true);
      const client = await mcpClient(connection.accessToken);
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
      await client.close();
    } finally {
      spy.mockRestore();
    }
  });

  it("the metadata fetcher refuses anything but a public HTTPS host name", async () => {
    const refused = [
      "http://client.example.com/metadata.json",
      "https://127.0.0.1/metadata.json",
      "https://[::1]/metadata.json",
      "https://10.0.0.8/metadata.json",
      "https://169.254.169.254/latest/meta-data",
      "https://localhost/metadata.json",
      "https://tenant.localhost/metadata.json",
      "https://printer.local/metadata.json",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://intranet/metadata.json",
      "https://user:pass@client.example.com/metadata.json",
      "https://client.example.com:8443/metadata.json",
    ];
    for (const url of refused) {
      await expect(Promise.resolve().then(() => fetchClientMetadataResource(url)), url).rejects.toThrow();
    }
    await expect(Promise.resolve().then(() => fetchClientMetadataResource("https://client.example.com/m.json", { method: "POST" }))).rejects.toThrow();
  });
});

describe("passwords", () => {
  it("hashes with salted PBKDF2-SHA256 and verifies only the right password", async () => {
    const hash = await hashPassword(PASSWORD);
    expect(hash).toMatch(new RegExp(`^pbkdf2-sha256\\$${PBKDF2_ITERATIONS}\\$[0-9a-f]{32}\\$[0-9a-f]{64}$`));
    expect(await hashPassword(PASSWORD)).not.toBe(hash);
    expect(await verifyPassword({ hash, password: PASSWORD })).toBe(true);
    expect(await verifyPassword({ hash, password: `${PASSWORD}!` })).toBe(false);
  });

  it("refuses stored hashes it didn't write: other schemes, extra parts, more iterations than allowed", async () => {
    const hash = await hashPassword(PASSWORD);
    const [, , salt, digest] = hash.split("$");
    for (const bad of [
      `scrypt$${PBKDF2_ITERATIONS}$${salt}$${digest}`,
      `${hash}$extra`,
      `pbkdf2-sha256$${PBKDF2_ITERATIONS + 1}$${salt}$${digest}`,
      `pbkdf2-sha256$0$${salt}$${digest}`,
      `pbkdf2-sha256$${PBKDF2_ITERATIONS}$zz$${digest}`,
      "",
    ]) {
      expect(await verifyPassword({ hash: bad, password: PASSWORD }), bad).toBe(false);
    }
  });

});

describe("the sign-in pages", () => {
  it("serves /sign-in, /select-company and /consent with a strict content security policy and no framing", async () => {
    for (const path of ["/sign-in", "/select-company", "/consent"]) {
      const response = await workerFetch(`${ORIGIN}${path}`);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
    }
    const script = await workerFetch(`${ORIGIN}/auth.js`);
    expect(script.headers.get("content-type")).toContain("javascript");
    expect(await script.text()).toContain("oauth_query");
  });
});

describe("CORS: what other websites may read", () => {
  const preflight = (path: string) =>
    workerFetch(`${ORIGIN}${path}`, {
      method: "OPTIONS",
      headers: { origin: "http://localhost:6274", "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" },
    });

  it("answers a browser's preflight for /mcp without a token, allowing the Authorization header", async () => {
    const response = await preflight("/mcp");
    expect(response.status).toBeLessThan(300);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("authorization");
  });

  it("lets a browser client read the 401 challenge on /mcp", async () => {
    const response = await rpc("tools/list");
    expect(response.status).toBe(401);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });

  it("opens discovery, token and registration to any origin, without cookies", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server/api/auth", "/api/auth/jwks"]) {
      const response = await workerFetch(`${ORIGIN}${path}`, { headers: { origin: "http://localhost:6274" } });
      expect(response.headers.get("access-control-allow-origin"), path).toBe("*");
      expect(response.headers.get("access-control-allow-credentials"), path).toBeNull();
    }
    for (const path of ["/api/auth/oauth2/token", "/api/auth/oauth2/register"]) {
      const response = await preflight(path);
      expect(response.status, path).toBe(204);
      expect(response.headers.get("access-control-allow-origin"), path).toBe("*");
    }
  });

  it("gives no CORS headers to anything that uses the sign-in cookie, or to the pages", async () => {
    const { browser } = await connectUser();
    for (const path of ["/api/auth/get-session", "/api/auth/organization/list"]) {
      const response = await browser.fetch(path, { headers: { origin: "https://evil.example.net" } });
      expect(response.headers.get("access-control-allow-origin"), path).toBeNull();
    }
    for (const path of ["/sign-in", "/consent"]) {
      expect((await workerFetch(`${ORIGIN}${path}`)).headers.get("access-control-allow-origin"), path).toBeNull();
    }
  });
});
