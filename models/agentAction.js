// One thing an agent did through /mcp, so the writer can see it on the
// "Connect an agent" page. Kept for 90 days.
const { Schema, model } = require("mongoose");

const agentActionSchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: "user", required: true },
  token: { type: Schema.Types.ObjectId, ref: "agentToken", required: true },
  tool: { type: String, required: true },
  ok: { type: Boolean, default: true },
  // A short, safe description: a post title or id, never content.
  detail: { type: String, default: "", maxlength: 200 },
  blog: { type: Schema.Types.ObjectId, ref: "blog", default: null },
  at: { type: Date, default: Date.now },
});

agentActionSchema.index({ user: 1, at: -1 });
agentActionSchema.index({ at: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

module.exports = model("agentAction", agentActionSchema);
