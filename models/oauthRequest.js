// One OAuth sign-in in progress: made when an app sends the writer to
// /authorize, approved (or not) on /oauth/consent, and then traded once for
// tokens at /token. It removes itself after `expiresAt`: 15 minutes to decide,
// then 5 minutes to use the code.
const { Schema, model } = require("mongoose");

const oauthRequestSchema = new Schema({
  // Random id carried in the consent page URL.
  requestId: { type: String, required: true, unique: true },
  // The browser that started it (sha256 of a cookie), so a consent link sent
  // to someone else is useless to them.
  browserHash: { type: String, required: true },
  clientId: { type: String, required: true },
  redirectUri: { type: String, required: true },
  codeChallenge: { type: String, required: true },
  state: { type: String, default: undefined },
  scopes: { type: [String], default: [] },
  resource: { type: String, default: undefined },

  // Set when the writer approves.
  user: { type: Schema.Types.ObjectId, ref: "user", default: null },
  grantedScopes: { type: [String], default: [] },
  codeHash: { type: String, default: undefined },

  expiresAt: { type: Date, required: true },
});

oauthRequestSchema.index({ codeHash: 1 }, { unique: true, sparse: true });
oauthRequestSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = model("oauthRequest", oauthRequestSchema);
