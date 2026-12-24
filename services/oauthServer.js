// Lumina's OAuth 2.1 authorization server lets MCP clients send the writer
// to Lumina for consent without asking them to copy a token.
//
// The protocol work (metadata documents, client registration, PKCE checks,
// token request parsing, error formats) is the MCP SDK's mcpAuthRouter. This
// file is the provider it calls: where clients, sign-in requests and tokens
// live. The flow:
//
//   1. The app finds us: /mcp answers 401 with a pointer to
//      /.well-known/oauth-protected-resource/mcp, which names this server.
//   2. It registers itself at /register (models/oauthClient.js).
//   3. It sends the writer's browser to /authorize. authorize() below records
//      the request and forwards to /oauth/consent (routes/oauth.js), where the
//      writer signs in if needed and approves or cancels.
//   4. The app trades the one-time code at /token for an access token (1 hour)
//      and a refresh token (60 days, rotated on every use). Both live on one
//      agentToken document of kind "oauth", so the connection shows on
//      /user/agents and one Revoke ends it.
const crypto = require("crypto");
const express = require("express");
const { mcpAuthRouter } = require("@modelcontextprotocol/sdk/server/auth/router.js");
const {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
} = require("@modelcontextprotocol/sdk/server/auth/errors.js");

const AgentToken = require("../models/agentToken");
const OAuthClient = require("../models/oauthClient");
const OAuthRequest = require("../models/oauthRequest");
const agentTokens = require("./agentTokens");
const logger = require("./logger");

const ACCESS_TTL = 60 * 60 * 1000; // 1 hour
const REFRESH_TTL = 60 * 24 * 60 * 60 * 1000; // 60 days
const CONSENT_TTL = 15 * 60 * 1000; // time to decide on /oauth/consent
const CODE_TTL = 5 * 60 * 1000; // time to trade the code
const MAX_GRANTS_PER_USER = 10;

const hash = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const random = () => crypto.randomBytes(32).toString("base64url");

const siteUrl = () =>
  (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || "https://llumina.online").replace(/\/+$/, "");

const mcpResourceUrl = () => `${siteUrl()}/mcp`;

function checkResource(resource) {
  if (resource && resource.href !== mcpResourceUrl() && resource.href !== `${mcpResourceUrl()}/`) {
    throw new InvalidTargetError("This authorization server issues tokens for Lumina's MCP endpoint.");
  }
}

const browserCookie = (requestId) => `lumina_oauth_${requestId.slice(0, 12)}`;
const cookieOptions = () => ({
  httpOnly: true,
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
  path: "/oauth",
  maxAge: CONSENT_TTL,
});

// ── redirect URIs ───────────────────────────────────────────────────────────

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const CURSOR_CALLBACK = "cursor://anysphere.cursor-mcp/oauth/callback";

// Accept HTTPS, loopback HTTP, and Cursor's exact native callback.
function redirectUriProblem(raw) {
  if (raw === CURSOR_CALLBACK) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return "is not a valid URL";
  }
  if (u.hash) return "must not have a fragment";
  if (u.username || u.password) return "must not contain credentials";
  if (u.protocol === "https:") return null;
  if (u.protocol === "http:" && LOOPBACK.has(u.hostname)) return null;
  return "must use https, http to localhost, or Cursor's registered callback";
}

function redirectFormTarget(redirectUri) {
  return redirectUri === CURSOR_CALLBACK ? "cursor:" : new URL(redirectUri).origin;
}

// ── clients ─────────────────────────────────────────────────────────────────

const clientsStore = {
  async getClient(clientId) {
    if (typeof clientId !== "string" || clientId.length > 200) return undefined;
    const doc = await OAuthClient.findOne({ clientId }).lean();
    if (!doc) return undefined;
    // Keep active clients from expiring; at most one write a day.
    if (!doc.touchedAt || Date.now() - new Date(doc.touchedAt).getTime() > 24 * 60 * 60 * 1000) {
      OAuthClient.updateOne({ _id: doc._id }, { $set: { touchedAt: new Date() } }).catch(() => {});
    }
    return doc.info;
  },

  async registerClient(info) {
    const uris = Array.isArray(info.redirect_uris) ? info.redirect_uris : [];
    if (!uris.length || uris.length > 10) {
      throw new InvalidClientMetadataError("Give between 1 and 10 redirect_uris.");
    }
    for (const uri of uris) {
      const problem = redirectUriProblem(uri);
      if (problem) throw new InvalidClientMetadataError(`redirect_uri ${problem}: ${String(uri).slice(0, 200)}`);
    }
    const clean = { ...info };
    if (clean.client_name) clean.client_name = String(clean.client_name).trim().slice(0, 80);
    await OAuthClient.create({ clientId: clean.client_id, info: clean });
    return clean;
  },
};

// ── tokens ──────────────────────────────────────────────────────────────────

function tokenResponse(accessToken, refreshToken, scopes) {
  return {
    access_token: accessToken,
    token_type: "bearer",
    expires_in: Math.floor(ACCESS_TTL / 1000),
    refresh_token: refreshToken,
    scope: scopes.join(" "),
  };
}

const clientLabel = (client) => String(client.client_name || "").trim().slice(0, 60) || "Connected app";

async function issueGrant(client, userId, scopes) {
  // Connecting the same app again replaces its old connection...
  await AgentToken.updateMany(
    { user: userId, kind: "oauth", client: client.client_id, revokedAt: null },
    { $set: { revokedAt: new Date() } }
  );
  // ...and a writer has at most MAX_GRANTS_PER_USER live ones; the oldest go.
  const live = await AgentToken.find({ user: userId, kind: "oauth", revokedAt: null })
    .sort({ createdAt: -1 })
    .select("_id")
    .lean();
  const extra = live.slice(MAX_GRANTS_PER_USER - 1).map((t) => t._id);
  if (extra.length) await AgentToken.updateMany({ _id: { $in: extra } }, { $set: { revokedAt: new Date() } });

  const accessToken = agentTokens.PREFIX + random();
  const refreshToken = "lumr_" + random();
  const now = Date.now();
  await AgentToken.create({
    user: userId,
    name: clientLabel(client),
    kind: "oauth",
    client: client.client_id,
    tokenHash: hash(accessToken),
    prefix: accessToken.slice(0, 10),
    refreshHash: hash(refreshToken),
    scopes,
    expiresAt: new Date(now + ACCESS_TTL),
    refreshExpiresAt: new Date(now + REFRESH_TTL),
  });
  return tokenResponse(accessToken, refreshToken, scopes);
}

// ── the provider mcpAuthRouter calls ───────────────────────────────────────

const provider = {
  clientsStore,

  // Called from GET/POST /authorize once the SDK has checked the client,
  // redirect_uri and PKCE parameters.
  async authorize(client, params, res) {
    checkResource(params.resource);
    const requestId = random();
    const browser = random();
    await OAuthRequest.create({
      requestId,
      browserHash: hash(browser),
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scopes: (params.scopes || []).slice(0, 10).map((s) => String(s).slice(0, 40)),
      resource: params.resource ? params.resource.href : undefined,
      expiresAt: new Date(Date.now() + CONSENT_TTL),
    });
    res.cookie(browserCookie(requestId), browser, cookieOptions());
    res.redirect(`/oauth/consent?request=${encodeURIComponent(requestId)}`);
  },

  async challengeForAuthorizationCode(client, code) {
    const doc = await OAuthRequest.findOne({
      codeHash: hash(code),
      clientId: client.client_id,
      expiresAt: { $gt: new Date() },
    }).lean();
    if (!doc) throw new InvalidGrantError("The code is not valid or has expired. Try connecting again.");
    return doc.codeChallenge;
  },

  async exchangeAuthorizationCode(client, code, _verifier, redirectUri, resource) {
    checkResource(resource);
    // Single use: the code is gone the moment it is read.
    const doc = await OAuthRequest.findOneAndDelete({ codeHash: hash(code), clientId: client.client_id });
    if (!doc || !doc.user || doc.expiresAt.getTime() <= Date.now()) {
      throw new InvalidGrantError("The code is not valid or has expired. Try connecting again.");
    }
    if (redirectUri && redirectUri !== doc.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the one used to ask for the code.");
    }
    return issueGrant(client, doc.user, agentTokens.normaliseScopes(doc.grantedScopes));
  },

  async exchangeRefreshToken(client, refreshToken, scopes, resource) {
    checkResource(resource);
    const now = new Date();
    const current = await AgentToken.findOne({
      refreshHash: hash(refreshToken),
      client: client.client_id,
      kind: "oauth",
      revokedAt: null,
      refreshExpiresAt: { $gt: now },
    });
    if (!current) throw new InvalidGrantError("The refresh token is not valid. Connect again.");

    let granted = current.scopes;
    if (Array.isArray(scopes) && scopes.length) {
      const extra = scopes.filter((s) => !granted.includes(s));
      if (extra.length) throw new InvalidScopeError(`Not granted: ${extra.join(" ")}`);
      granted = agentTokens.normaliseScopes(scopes);
    }

    const accessToken = agentTokens.PREFIX + random();
    const nextRefresh = "lumr_" + random();
    // Matching on the old refresh hash makes the swap atomic: if the same
    // refresh token is used twice at once, only one call gets new tokens.
    const swapped = await AgentToken.findOneAndUpdate(
      { _id: current._id, refreshHash: current.refreshHash, revokedAt: null },
      {
        $set: {
          tokenHash: hash(accessToken),
          prefix: accessToken.slice(0, 10),
          refreshHash: hash(nextRefresh),
          scopes: granted,
          expiresAt: new Date(now.getTime() + ACCESS_TTL),
          refreshExpiresAt: new Date(now.getTime() + REFRESH_TTL),
        },
      },
      { new: true }
    );
    if (!swapped) throw new InvalidGrantError("The refresh token is not valid. Connect again.");
    return tokenResponse(accessToken, nextRefresh, granted);
  },

  async verifyAccessToken(token) {
    const auth = await agentTokens.authenticate(`Bearer ${token}`);
    if (!auth) throw new InvalidTokenError("The access token is not valid or has expired.");
    return {
      token,
      clientId: auth.token.client || "manual",
      scopes: auth.token.scopes,
      expiresAt: auth.token.expiresAt ? Math.floor(auth.token.expiresAt.getTime() / 1000) : undefined,
    };
  },

  async revokeToken(client, { token }) {
    const h = hash(token);
    await AgentToken.updateOne(
      { client: client.client_id, kind: "oauth", revokedAt: null, $or: [{ tokenHash: h }, { refreshHash: h }] },
      { $set: { revokedAt: new Date() } }
    );
  },
};

// ── consent (used by routes/oauth.js) ───────────────────────────────────────

// The pending request behind a consent page, with its client, or null when it
// is unknown, expired, already decided, or was started in another browser.
async function pendingRequest(req, requestId) {
  if (typeof requestId !== "string" || requestId.length > 100) return null;
  const doc = await OAuthRequest.findOne({ requestId, user: null, expiresAt: { $gt: new Date() } });
  if (!doc) return null;
  const browser = req.cookies ? req.cookies[browserCookie(requestId)] : null;
  if (!browser || hash(browser) !== doc.browserHash) return null;
  const client = await clientsStore.getClient(doc.clientId);
  if (!client) return null;
  return { doc, client };
}

function redirectWith(doc, params) {
  const u = new URL(doc.redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  if (doc.state !== undefined) u.searchParams.set("state", doc.state);
  u.searchParams.set("iss", new URL(siteUrl()).href); // RFC 9207: same as the metadata issuer
  return u.href;
}

async function approve(req, res, doc, user, scopes) {
  const code = random();
  doc.user = user._id;
  doc.grantedScopes = agentTokens.normaliseScopes(scopes);
  doc.codeHash = hash(code);
  doc.expiresAt = new Date(Date.now() + CODE_TTL);
  await doc.save();
  res.clearCookie(browserCookie(doc.requestId), { path: "/oauth" });
  logger.info(`OAuth: ${user._id} connected client ${doc.clientId} (${doc.grantedScopes.join(",")})`);
  return redirectWith(doc, { code });
}

async function deny(req, res, doc) {
  await OAuthRequest.deleteOne({ _id: doc._id });
  res.clearCookie(browserCookie(doc.requestId), { path: "/oauth" });
  return redirectWith(doc, { error: "access_denied", error_description: "The writer cancelled." });
}

// ── router ──────────────────────────────────────────────────────────────────

function buildRouter() {
  const base = siteUrl();
  const router = express.Router();
  const sdkRouter = mcpAuthRouter({
    provider,
    issuerUrl: new URL(base),
    resourceServerUrl: new URL(mcpResourceUrl()),
    serviceDocumentationUrl: new URL(`${base}/user/agents`),
    scopesSupported: AgentToken.SCOPES,
    resourceName: "Lumina",
    // Claude and other hosted agents call /register and /token from a few
    // shared server addresses, so these are per-address limits for everyone
    // using that agent, not for one person.
    clientRegistrationOptions: { rateLimit: { windowMs: 60 * 60 * 1000, max: 120 } },
    tokenOptions: { rateLimit: { windowMs: 15 * 60 * 1000, max: 600 } },
  });
  router.use(sdkRouter);
  // Some clients look for the resource document at the root as well.
  router.get("/.well-known/oauth-protected-resource", (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.json({
      resource: mcpResourceUrl(),
      authorization_servers: [new URL(base).href],
      scopes_supported: AgentToken.SCOPES,
      resource_name: "Lumina",
    });
  });
  return router;
}

const resourceMetadataUrl = () => `${siteUrl()}/.well-known/oauth-protected-resource/mcp`;

module.exports = {
  buildRouter,
  provider,
  pendingRequest,
  approve,
  deny,
  resourceMetadataUrl,
  redirectFormTarget,
  redirectUriProblem,
  siteUrl,
  _hash: hash,
};
