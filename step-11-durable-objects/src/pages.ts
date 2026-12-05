/**
 * The three pages a person sees while connecting Claude or ChatGPT:
 * sign in (or create an account), choose a company, and approve the connection.
 *
 * Better Auth sends the browser here with a signed copy of the OAuth request in
 * the query string. The page script (auth.js) passes that query back as
 * `oauth_query` with every call to /api/auth, so Better Auth can carry on with
 * the same, untampered request. Pages hold no data of their own: names and
 * emails are fetched by the script and inserted as text, never as HTML.
 */

/** Strict headers for every page and asset: same-origin script only, no framing (the consent page must not be clickjacked). */
const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

const PAGES = {
  "/sign-in": {
    title: "Sign in to Stockroom notes",
    body: `
      <h1>Sign in to Stockroom notes</h1>
      <p class="lead">Sign in to connect your notes to your AI assistant.</p>
      <form id="sign-in" class="card">
        <label>Email <input name="email" type="email" autocomplete="username" required maxlength="254"></label>
        <label>Password <input name="password" type="password" autocomplete="current-password" required minlength="12" maxlength="128"></label>
        <button type="submit">Sign in</button>
        <p class="switch">New here? <button type="button" class="link" data-show="sign-up">Create an account</button></p>
      </form>
      <form id="sign-up" class="card" hidden>
        <label>Your name <input name="name" autocomplete="name" required maxlength="100"></label>
        <label>Email <input name="email" type="email" autocomplete="username" required maxlength="254"></label>
        <label>Password <small>(at least 12 characters)</small> <input name="password" type="password" autocomplete="new-password" required minlength="12" maxlength="128"></label>
        <button type="submit">Create account</button>
        <p class="hint">A personal company is created for you, and you are its admin.</p>
        <p class="switch">Already have an account? <button type="button" class="link" data-show="sign-in">Sign in</button></p>
      </form>`,
  },
  "/select-company": {
    title: "Choose a company",
    body: `
      <h1>Which company is this connection for?</h1>
      <p class="lead">Your assistant will only see your notes in the company you choose. To switch later, disconnect and connect again.</p>
      <div id="companies" class="card"><p class="hint">Loading your companies…</p></div>`,
  },
  "/consent": {
    title: "Allow access to your notes?",
    body: `
      <h1>Allow <span id="client-name">this app</span> to use your notes?</h1>
      <div class="card">
        <p>Signed in as <strong id="user-email">…</strong>, in <strong id="company-name">…</strong>.</p>
        <p>It will be able to:</p>
        <ul id="scopes"><li>Read, save and delete your own notes in this company</li></ul>
        <p class="hint">It can't see other people's notes or other companies. You can disconnect it at any time from your assistant's connector settings.</p>
        <div class="actions">
          <button type="button" id="deny" class="secondary">Deny</button>
          <button type="button" id="allow">Allow</button>
        </div>
      </div>`,
  },
} as const;

export type PagePath = keyof typeof PAGES;

export function isPagePath(path: string): path is PagePath {
  return Object.hasOwn(PAGES, path);
}

export function pageResponse(path: PagePath): Response {
  const { title, body } = PAGES[path];
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="stylesheet" href="/auth.css">
<script src="/auth.js" defer></script>
</head>
<body data-page="${path.slice(1)}">
<main>
${body}
<p id="message" role="alert" hidden></p>
</main>
</body>
</html>
`;
  return new Response(html, { headers: { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" } });
}

export function assetResponse(path: string): Response | null {
  if (path === "/auth.js") return new Response(AUTH_SCRIPT, { headers: { ...SECURITY_HEADERS, "content-type": "text/javascript; charset=utf-8" } });
  if (path === "/auth.css") return new Response(AUTH_STYLES, { headers: { ...SECURITY_HEADERS, "content-type": "text/css; charset=utf-8" } });
  return null;
}

const AUTH_SCRIPT = `"use strict";
// The signed OAuth request Better Auth put in this page's address. It goes back,
// unchanged, as oauth_query with every call, so the flow continues where it left off.
const oauthQuery = location.search.slice(1);
const params = new URLSearchParams(location.search);
const page = document.body.dataset.page;

const SCOPE_TEXT = {
  openid: "Confirm who you are",
  profile: "See your name",
  email: "See your email address",
  offline_access: "Stay connected without asking you to sign in again",
};

function showMessage(text) {
  const el = document.getElementById("message");
  el.textContent = text;
  el.hidden = !text;
}

async function api(path, body) {
  const init = body === undefined
    ? { headers: { accept: "application/json" }, credentials: "same-origin" }
    : { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body), credentials: "same-origin" };
  const response = await fetch("/api/auth" + path, init);
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const reason = data && (data.message || data.error_description || data.error);
    throw new Error(reason || "Something went wrong (" + response.status + "). Please try again.");
  }
  return data;
}

// Better Auth answers { redirect: true, url } to say where the flow goes next.
function follow(data) {
  if (!data || data.redirect !== true || typeof data.url !== "string") return false;
  const next = new URL(data.url, location.origin);
  if (["javascript:", "data:", "vbscript:"].includes(next.protocol)) throw new Error("Refused an unsafe redirect.");
  location.assign(next.href);
  return true;
}

function busy(form, on) {
  for (const el of form.querySelectorAll("button, input")) el.disabled = on;
}

async function signInPage() {
  for (const button of document.querySelectorAll("[data-show]")) {
    button.addEventListener("click", () => {
      for (const form of document.querySelectorAll("form")) form.hidden = form.id !== button.dataset.show;
      showMessage("");
    });
  }
  for (const form of document.querySelectorAll("form")) {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      showMessage("");
      // Read the fields first: disabled inputs are left out of FormData.
      const fields = Object.fromEntries(new FormData(form));
      busy(form, true);
      try {
        const path = form.id === "sign-up" ? "/sign-up/email" : "/sign-in/email";
        const data = await api(path, { ...fields, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) });
        if (!follow(data)) showMessage("You're signed in. Go back to your assistant and connect again.");
      } catch (error) {
        showMessage(error.message);
      } finally {
        busy(form, false);
      }
    });
  }
}

async function companyPage() {
  const box = document.getElementById("companies");
  try {
    const companies = await api("/organization/list");
    box.replaceChildren();
    if (!companies.length) {
      box.textContent = "You aren't a member of any company yet.";
      return;
    }
    for (const company of companies) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "choice";
      button.textContent = company.name;
      button.addEventListener("click", async () => {
        showMessage("");
        for (const b of box.querySelectorAll("button")) b.disabled = true;
        try {
          await api("/organization/set-active", { organizationId: company.id });
          follow(await api("/oauth2/continue", { postLogin: true, oauth_query: oauthQuery }));
        } catch (error) {
          showMessage(error.message);
          for (const b of box.querySelectorAll("button")) b.disabled = false;
        }
      });
      box.append(button);
    }
  } catch (error) {
    box.replaceChildren();
    showMessage(error.message);
  }
}

async function consentPage() {
  const clientId = params.get("client_id") || "";
  const scopes = (params.get("scope") || "").split(" ").filter(Boolean);
  const list = document.getElementById("scopes");
  for (const scope of scopes) {
    const item = document.createElement("li");
    item.textContent = SCOPE_TEXT[scope] || scope;
    list.append(item);
  }
  try {
    const [client, session, companies] = await Promise.all([
      api("/oauth2/public-client?client_id=" + encodeURIComponent(clientId)).catch(() => null),
      api("/get-session"),
      api("/organization/list"),
    ]);
    if (client && client.client_name) document.getElementById("client-name").textContent = client.client_name;
    if (session && session.user) document.getElementById("user-email").textContent = session.user.email;
    const activeId = session && session.session && session.session.activeOrganizationId;
    const company = companies.find((c) => c.id === activeId) || (companies.length === 1 ? companies[0] : null);
    document.getElementById("company-name").textContent = company ? company.name : "your company";
  } catch (error) {
    showMessage(error.message);
  }
  for (const [id, accept] of [["allow", true], ["deny", false]]) {
    document.getElementById(id).addEventListener("click", async () => {
      showMessage("");
      try {
        follow(await api("/oauth2/consent", { accept, oauth_query: oauthQuery }));
      } catch (error) {
        showMessage(error.message);
      }
    });
  }
}

({ "sign-in": signInPage, "select-company": companyPage, consent: consentPage })[page]?.();
`;

const AUTH_STYLES = `:root { color-scheme: light dark; --accent: #1f6f50; --muted: #667085; --line: #d0d5dd; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
body { margin: 0; min-height: 100vh; display: grid; place-items: start center; background: Canvas; color: CanvasText; }
main { width: min(26rem, calc(100% - 2rem)); padding: 3rem 0; }
h1 { font-size: 1.4rem; line-height: 1.3; margin: 0 0 .5rem; }
.lead, .hint { color: var(--muted); }
.hint { font-size: .9rem; }
.card { display: grid; gap: .9rem; margin-top: 1.25rem; padding: 1.25rem; border: 1px solid var(--line); border-radius: .75rem; }
.card[hidden] { display: none; }
.card p { margin: 0; }
label { display: grid; gap: .35rem; font-weight: 600; font-size: .95rem; }
label small { font-weight: 400; color: var(--muted); }
input { font: inherit; padding: .6rem .7rem; border: 1px solid var(--line); border-radius: .5rem; background: Field; color: FieldText; }
input:focus-visible, button:focus-visible { outline: 3px solid color-mix(in srgb, var(--accent) 45%, transparent); outline-offset: 2px; }
button { font: inherit; font-weight: 600; padding: .65rem 1rem; border: 0; border-radius: .5rem; background: var(--accent); color: white; cursor: pointer; }
button:disabled { opacity: .6; cursor: progress; }
button.secondary { background: transparent; color: CanvasText; border: 1px solid var(--line); }
button.link { background: none; color: var(--accent); padding: 0; text-decoration: underline; }
button.choice { width: 100%; text-align: left; background: transparent; color: CanvasText; border: 1px solid var(--line); }
button.choice:hover { border-color: var(--accent); }
.switch { margin: 0; font-size: .9rem; }
.actions { display: flex; gap: .75rem; justify-content: flex-end; }
ul { margin: 0; padding-left: 1.2rem; }
#message { margin-top: 1rem; padding: .75rem 1rem; border-radius: .5rem; background: color-mix(in srgb, #d92d20 12%, transparent); }
`;
