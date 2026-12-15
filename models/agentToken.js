// An access token a writer gives an AI agent (Claude, Cursor, any MCP client)
// so it can work with their Lumina account through /mcp.
//
// Only a SHA-256 of the token is stored. The token itself is shown once, when
// it is made, and can't be recovered: a lost token is revoked and replaced.
//
// Scopes, each one a superset of the one before:
//   read     read published posts, the writer's own drafts and stats
//   drafts   also create and edit drafts, add images, generate covers
//   publish  also take a draft live (off unless the writer turns it on)
const { Schema, model } = require("mongoose");

const SCOPES = ["read", "drafts", "publish"];

const agentTokenSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "user", required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    // sha256 hex of the full token
    tokenHash: { type: String, required: true, unique: true },
    // The first characters, so the writer can tell their tokens apart.
    prefix: { type: String, required: true },
    scopes: { type: [{ type: String, enum: SCOPES }], default: ["read", "drafts"] },
    lastUsedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

agentTokenSchema.methods.can = function (scope) {
  return !this.revokedAt && Array.isArray(this.scopes) && this.scopes.includes(scope);
};

module.exports = model("agentToken", agentTokenSchema);
module.exports.SCOPES = SCOPES;
