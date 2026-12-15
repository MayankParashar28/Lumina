// An app that registered itself to connect to Lumina over OAuth (Claude on the
// web registers one when a writer adds Lumina as a connector). Registration is
// open, as the MCP spec expects; a client can do nothing until a signed-in
// writer approves it on /oauth/consent.
//
// Clients nobody has used for 180 days are dropped by the TTL index; one that
// comes back simply registers again.
const { Schema, model } = require("mongoose");

const oauthClientSchema = new Schema(
  {
    clientId: { type: String, required: true, unique: true },
    // The registration exactly as the SDK hands it over and expects it back
    // (redirect_uris, client_name, token_endpoint_auth_method, client_secret...).
    info: { type: Schema.Types.Mixed, required: true },
    touchedAt: { type: Date, default: Date.now },
  },
  { timestamps: true, minimize: false }
);

oauthClientSchema.index({ touchedAt: 1 }, { expireAfterSeconds: 180 * 24 * 60 * 60 });

module.exports = model("oauthClient", oauthClientSchema);
