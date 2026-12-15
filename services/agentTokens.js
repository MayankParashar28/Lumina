// Making, checking and revoking agent access tokens (models/agentToken.js).
const crypto = require("crypto");
const AgentToken = require("../models/agentToken");
const AgentAction = require("../models/agentAction");
const User = require("../models/user");
const logger = require("./logger");

const { SCOPES } = AgentToken;
const PREFIX = "lum_";
const MAX_ACTIVE_PER_USER = 10;
const TOKEN_RE = /^lum_[A-Za-z0-9_-]{43}$/;

const hash = (token) => crypto.createHash("sha256").update(token).digest("hex");

// The scopes a writer picks build on each other: publishing needs drafts,
// drafts need read.
function normaliseScopes(raw) {
  const picked = new Set((Array.isArray(raw) ? raw : [raw]).filter((s) => SCOPES.includes(s)));
  if (picked.has("publish")) picked.add("drafts");
  if (picked.has("drafts")) picked.add("read");
  picked.add("read");
  return SCOPES.filter((s) => picked.has(s));
}

async function createToken(userId, { name, scopes } = {}) {
  const cleanName = String(name || "").trim().slice(0, 60) || "My agent";
  const active = await AgentToken.countDocuments({ user: userId, revokedAt: null, kind: { $ne: "oauth" } });
  if (active >= MAX_ACTIVE_PER_USER) {
    const err = new Error(`You can have up to ${MAX_ACTIVE_PER_USER} agent tokens. Revoke one you no longer use first.`);
    err.status = 400;
    throw err;
  }
  const token = PREFIX + crypto.randomBytes(32).toString("base64url");
  const doc = await AgentToken.create({
    user: userId,
    name: cleanName,
    tokenHash: hash(token),
    prefix: token.slice(0, 10),
    scopes: normaliseScopes(scopes || ["read", "drafts"]),
  });
  return { token, doc };
}

// "Bearer lum_..." -> { token, user } or null. Never throws.
async function authenticate(header) {
  const m = /^Bearer\s+(\S+)$/i.exec(String(header || "").trim());
  if (!m || !TOKEN_RE.test(m[1])) return null;
  try {
    const doc = await AgentToken.findOne({ tokenHash: hash(m[1]), revokedAt: null });
    if (!doc) return null;
    if (doc.expiresAt && doc.expiresAt.getTime() <= Date.now()) return null;
    const user = await User.findById(doc.user).select("fullName email role isVerified profilePic");
    if (!user) return null;
    // At most one write a minute per token for "last used".
    if (!doc.lastUsedAt || Date.now() - doc.lastUsedAt.getTime() > 60 * 1000) {
      AgentToken.updateOne({ _id: doc._id }, { $set: { lastUsedAt: new Date() } }).catch(() => {});
    }
    return { token: doc, user };
  } catch (err) {
    logger.error("Agent token check failed:", err.message);
    return null;
  }
}

async function revokeToken(userId, tokenId) {
  const res = await AgentToken.updateOne(
    { _id: tokenId, user: userId, revokedAt: null },
    { $set: { revokedAt: new Date() } }
  );
  return res.modifiedCount === 1;
}

// Live tokens and connections. An OAuth connection whose refresh token has run
// out can't come back, so it is not listed.
function listTokens(userId) {
  return AgentToken.find({
    user: userId,
    revokedAt: null,
    $or: [{ refreshExpiresAt: null }, { refreshExpiresAt: { $gt: new Date() } }],
  }).sort({ createdAt: -1 }).lean();
}

function recordAction({ user, token, tool, ok = true, detail = "", blog = null }) {
  return AgentAction.create({
    user, token, tool, ok, blog,
    detail: String(detail || "").slice(0, 200),
  }).catch((err) => logger.error("Recording an agent action failed:", err.message));
}

function recentActions(userId, limit = 15) {
  return AgentAction.find({ user: userId })
    .sort({ at: -1 })
    .limit(limit)
    .populate("token", "name prefix")
    .lean();
}

module.exports = {
  SCOPES,
  createToken,
  authenticate,
  revokeToken,
  listTokens,
  recordAction,
  recentActions,
  normaliseScopes,
  PREFIX,
  _hash: hash,
};
