// Connecting an agent by signing in (services/oauthServer.js, routes/oauth.js),
// the way Claude on the web does it: the official MCP client discovers the
// OAuth server from /mcp's 401, registers, sends the "browser" to approve, and
// trades the code for tokens. The browser here is fetch with a cookie jar.
//
//   - the whole flow works, and the agent only gets the tools it was allowed
//   - a signed-out writer is sent to sign in and brought back
//   - the consent link is useless in another browser, Cancel tells the app no
//   - a code works once, refresh tokens rotate, Disconnect ends it all
//   - publish can't be granted without a verified email
//   - apps can't register unsafe return addresses
const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { UnauthorizedError } = require("@modelcontextprotocol/sdk/client/auth.js");

const { bootApp, authCookie } = require("./helpers/app");

let ctx, server, base, AgentToken;
const CALLBACK = "http://localhost:9/callback";

// The issuer in the metadata must be the address the client really talks to,
// so pick the port first and give it to the app as BASE_URL.
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

test.before(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  process.env.BASE_URL = base;
  ctx = await bootApp();
  AgentToken = require("../models/agentToken");
  await new Promise((resolve) => { server = ctx.app.listen(port, "127.0.0.1", resolve); });
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (ctx) await ctx.stop();
});

let seq = 0;
const makeUser = (extra = {}) =>
  ctx.User.create({
    fullName: `Oauth Writer ${++seq}`, email: `oauth${seq}-${Date.now()}@example.com`,
    password: "password123", isVerified: true, ...extra,
  });

// ── a browser: fetch, no automatic redirects, and a cookie jar ──────────────

function browser(user) {
  const jar = new Map();
  if (user) {
    const [k, v] = authCookie(user).split("=");
    jar.set(k, v);
  }
  return {
    jar,
    async go(url, { method = "GET", form } = {}) {
      const res = await fetch(new URL(url, base), {
        method,
        redirect: "manual",
        headers: {
          Accept: "text/html",
          Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
          ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        body: form ? new URLSearchParams(form).toString() : undefined,
      });
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(";");
        const i = pair.indexOf("=");
        const k = pair.slice(0, i), v = pair.slice(i + 1);
        if (v === "" || /Expires=Thu, 01 Jan 1970/i.test(c)) jar.delete(k); else jar.set(k, v);
      }
      return { status: res.status, location: res.headers.get("location"), csp: res.headers.get("content-security-policy"), text: await res.text() };
    },
  };
}

const field = (html, name) => (html.match(new RegExp(`name="${name}"[^>]*value="([^"]*)"`)) || [])[1];

// ── an agent: the SDK's OAuth client, as Claude would run it ────────────────

function agent(name = "Test Agent", callback = CALLBACK, authentication = "none") {
  const state = { client: undefined, tokens: undefined, verifier: undefined, authUrl: null };
  const provider = {
    get redirectUrl() { return callback; },
    get clientMetadata() {
      return {
        client_name: name,
        redirect_uris: [callback],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: authentication,
      };
    },
    state: () => "st-" + Math.random().toString(36).slice(2),
    clientInformation: () => state.client,
    saveClientInformation: (c) => { state.client = c; },
    tokens: () => state.tokens,
    saveTokens: (t) => { state.tokens = t; },
    redirectToAuthorization: (url) => { state.authUrl = url; },
    saveCodeVerifier: (v) => { state.verifier = v; },
    codeVerifier: () => state.verifier,
  };
  const transport = () => new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider });
  return {
    state,
    provider,
    async connect() {
      const client = new Client({ name: "oauth-test", version: "1.0.0" });
      const t = transport();
      await client.connect(t);
      return client;
    },
    // Starts the flow; returns the transport to finish it with.
    async start() {
      const client = new Client({ name: "oauth-test", version: "1.0.0" });
      const t = transport();
      await assert.rejects(client.connect(t), UnauthorizedError);
      assert.ok(state.authUrl, "the client was sent to authorize");
      return t;
    },
  };
}

// Approve on the consent page; returns the redirect back to the app.
async function approve(b, authUrl, scopes = ["drafts"]) {
  const toConsent = await b.go(authUrl);
  assert.equal(toConsent.status, 302);
  assert.match(toConsent.location, /^\/oauth\/consent\?request=/);
  const page = await b.go(toConsent.location);
  assert.equal(page.status, 200, page.text.slice(0, 300));
  const form = { _csrf: field(page.text, "_csrf"), request: field(page.text, "request"), decision: "allow" };
  const body = new URLSearchParams(form);
  for (const s of scopes) body.append("scopes", s);
  const back = await b.go("/oauth/consent", { method: "POST", form: body });
  assert.equal(back.status, 302);
  return { page, back: new URL(back.location) };
}

// ── the flow ────────────────────────────────────────────────────────────────

test("discovery: /mcp points to the resource document, which names this server", async () => {
  const res = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(res.status, 401);
  const www = res.headers.get("www-authenticate");
  assert.match(www, new RegExp(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`));
  assert.doesNotMatch(www, /invalid_token/, "no token is not an invalid token");

  const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(prm.resource, `${base}/mcp`);
  const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.issuer, prm.authorization_servers[0]);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.ok(as.registration_endpoint);
});

test("a GET probe can discover OAuth from a browser connector", async () => {
  const origin = "https://connector.example";
  const preflight = await fetch(`${base}/mcp`, {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type,mcp-protocol-version",
    },
  });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers"), /Authorization/i);
  assert.equal(preflight.headers.get("access-control-allow-credentials"), null);

  const probe = await fetch(`${base}/mcp`, { headers: { Origin: origin, Accept: "text/event-stream" } });
  assert.equal(probe.status, 401);
  assert.equal(probe.headers.get("access-control-allow-origin"), "*");
  assert.match(probe.headers.get("access-control-expose-headers"), /WWW-Authenticate/i);
  assert.match(probe.headers.get("www-authenticate"), /resource_metadata=/);
});

test("OAuth can use a hosted confidential client or Cursor's native callback", async () => {
  const user = await makeUser();
  for (const [name, callback, method] of [
    ["Hosted connector", "https://connector.example/oauth/callback", "client_secret_post"],
    ["Cursor", "cursor://anysphere.cursor-mcp/oauth/callback", "none"],
  ]) {
    const a = agent(name, callback, method);
    const transport = await a.start();
    const { page, back } = await approve(browser(user), a.state.authUrl);
    assert.ok(back.href.startsWith(`${callback}?`));
    if (name === "Cursor") assert.match(page.csp, /form-action[^;]* cursor:/);
    await transport.finishAuth(back.searchParams.get("code"));
    const client = await a.connect();
    const { tools } = await client.listTools();
    assert.equal(tools.find((tool) => tool.name === "search_posts").annotations.readOnlyHint, true);
    assert.equal(tools.find((tool) => tool.name === "create_draft").annotations.readOnlyHint, false);
    assert.ok(!tools.some((tool) => tool.name === "publish_draft"));
    await client.close();
  }
});

test("OAuth rejects a resource other than Lumina MCP", async () => {
  const a = agent();
  await a.start();
  const authorization = new URL(a.state.authUrl);
  authorization.searchParams.set("resource", "https://connector.example/mcp");
  const result = await browser().go(authorization);
  assert.equal(result.status, 302);
  assert.equal(new URL(result.location).searchParams.get("error"), "invalid_target");
});

test("sign in from the agent: approve, get the allowed tools, refresh, disconnect", async () => {
  const user = await makeUser();
  const a = agent("Claude");
  const transport = await a.start();

  const b = browser(user);
  const { page, back } = await approve(b, a.state.authUrl, ["drafts"]);
  assert.match(page.text, /Allow Claude to use your Lumina account\?/);
  assert.match(a.state.authUrl.searchParams.get("scope") || "", /publish/, "the client asked for everything");
  assert.doesNotMatch(page.text, /value="publish" checked/, "but Publish is never ticked for the writer");
  assert.match(page.text, /value="drafts" checked/);
  assert.match(page.text, /localhost:9/, "says where it goes back to");
  assert.match(page.csp, /form-action[^;]*http:\/\/localhost:9/, "the redirect after the form is allowed");
  assert.equal(`${back.origin}${back.pathname}`, CALLBACK);
  assert.ok(back.searchParams.get("code"));
  assert.ok(back.searchParams.get("state"));
  assert.equal(back.searchParams.get("iss"), `${base}/`);

  await transport.finishAuth(back.searchParams.get("code"));
  assert.ok(a.state.tokens.access_token.startsWith("lum_"));
  assert.ok(a.state.tokens.refresh_token.startsWith("lumr_"));
  assert.equal(a.state.tokens.scope, "read drafts");

  const client = await a.connect();
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes("create_draft"));
  assert.ok(!names.includes("publish_draft"), "publish was not allowed");
  const me = await client.callTool({ name: "get_my_profile", arguments: {} });
  assert.match(me.content[0].text, /Oauth Writer/);
  await client.close();

  // It shows on the Agents page as a connection, not a pasted token.
  const agents = await b.go("/user/agents");
  assert.match(agents.text, /Claude/);
  assert.match(agents.text, /signed in from the app/);
  assert.match(agents.text, /Disconnect/);

  // The access token runs out; the client refreshes on its own and carries on.
  const firstRefresh = a.state.tokens.refresh_token;
  await AgentToken.updateOne({ user: user._id, kind: "oauth" }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  const again = await a.connect();
  assert.ok((await again.listTools()).tools.length > 0);
  await again.close();
  assert.notEqual(a.state.tokens.refresh_token, firstRefresh, "refresh token rotated");
  assert.equal(await AgentToken.countDocuments({ user: user._id, kind: "oauth", revokedAt: null }), 1, "still one connection");

  // The old refresh token is spent.
  const reuse = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: firstRefresh, client_id: a.state.client.client_id }),
  });
  assert.equal(reuse.status, 400);
  assert.equal((await reuse.json()).error, "invalid_grant");

  // Disconnect on the Agents page: the access token stops working at once.
  const doc = await AgentToken.findOne({ user: user._id, kind: "oauth", revokedAt: null });
  const agentsPage = await b.go("/user/agents");
  const off = await b.go(`/user/agents/${doc._id}/revoke`, { method: "POST", form: { _csrf: field(agentsPage.text, "_csrf") } });
  assert.equal(off.status, 302);
  const dead = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${a.state.tokens.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(dead.status, 401);
  assert.match(dead.headers.get("www-authenticate"), /invalid_token/);
});

test("a code works once", async () => {
  const user = await makeUser();
  const a = agent();
  const transport = await a.start();
  const { back } = await approve(browser(user), a.state.authUrl);
  const code = back.searchParams.get("code");
  await transport.finishAuth(code);

  const replay = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code, code_verifier: a.state.verifier,
      redirect_uri: CALLBACK, client_id: a.state.client.client_id,
    }),
  });
  assert.equal(replay.status, 400);
  assert.equal((await replay.json()).error, "invalid_grant");
});

test("signed out: sent to sign in, and the sign-in brings them back", async () => {
  const user = await makeUser();
  const a = agent();
  await a.start();
  const b = browser(); // not signed in
  const toConsent = await b.go(a.state.authUrl);
  const consent = await b.go(toConsent.location);
  assert.equal(consent.status, 302);
  assert.equal(consent.location, "/user/signin");
  assert.equal(decodeURIComponent(b.jar.get("lumina_return")), toConsent.location);

  // Signing in happens on the real form (with a captcha); what matters here is
  // that the consent page then opens for them.
  const [k, v] = authCookie(user).split("=");
  b.jar.set(k, v);
  const page = await b.go(toConsent.location);
  assert.equal(page.status, 200);
  assert.match(page.text, /Allow Test Agent/);
});

test("the consent link is useless in another browser; Cancel tells the app no", async () => {
  const user = await makeUser();
  const a = agent();
  await a.start();
  const mine = browser(user);
  const toConsent = await mine.go(a.state.authUrl);

  const other = browser(await makeUser());
  const stolen = await other.go(toConsent.location);
  assert.equal(stolen.status, 400);
  assert.match(stolen.text, /expired or was opened in a different browser/);

  const page = await mine.go(toConsent.location);
  const no = await mine.go("/oauth/consent", {
    method: "POST",
    form: { _csrf: field(page.text, "_csrf"), request: field(page.text, "request"), decision: "deny" },
  });
  const back = new URL(no.location);
  assert.equal(back.searchParams.get("error"), "access_denied");
  assert.ok(back.searchParams.get("state"));
  assert.equal(back.searchParams.get("code"), null);
  assert.equal((await mine.go(toConsent.location)).status, 400, "and the request is gone");
});

test("publish can't be granted without a verified email", async () => {
  const user = await makeUser({ isVerified: false });
  const a = agent();
  const transport = await a.start();
  const { page, back } = await approve(browser(user), a.state.authUrl, ["drafts", "publish"]);
  assert.match(page.text, /Verify your email to allow this/);
  await transport.finishAuth(back.searchParams.get("code"));
  assert.equal(a.state.tokens.scope, "read drafts");
});

test("apps can't register unsafe return addresses", async () => {
  const register = (redirect_uris) =>
    fetch(`${base}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "x", redirect_uris, token_endpoint_auth_method: "none" }),
    });
  for (const bad of [
    ["http://evil.example/cb"], ["https://ok.example/cb#frag"], ["https://u:p@ok.example/cb"],
    ["evil://anysphere.cursor-mcp/oauth/callback"], ["cursor://anysphere.cursor-mcp/other"],
  ]) {
    const res = await register(bad);
    assert.equal(res.status, 400, bad[0]);
    assert.equal((await res.json()).error, "invalid_client_metadata");
  }
  assert.equal((await register(["https://claude.ai/api/mcp/auth_callback"])).status, 201);
});
