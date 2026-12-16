// The MCP server for AI agents (routes/mcp.js), driven by the official MCP
// client over real HTTP, as Claude or Cursor would.
//
//   - no token, a made-up token or a revoked one: refused
//   - a token only sees the tools its scopes allow
//   - drafts written by an agent go through the same sanitiser and moderator
//   - publishing has the same checks as the editor, and labels the post
//   - the writer's "Connect an agent" page makes and revokes tokens
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");

const { cloudinary } = require("../config/cloudConfig");
const { bootApp, authCookie, csrfFor } = require("./helpers/app");

let ctx, server, base, agentTokens;
const COVER = "https://res.cloudinary.com/demo/image/upload/v1/lumina_uploads/cover.jpg";
const LONG = "The tide came in slowly over the flats while the gulls argued about the last of the light. ".repeat(8);

test.before(async () => {
  cloudinary.uploader.upload = async (url, opts) => ({
    secure_url: `https://res.cloudinary.com/demo/image/upload/v1/${opts.folder}/copied.jpg`,
  });
  ctx = await bootApp();
  agentTokens = require("../services/agentTokens");
  await new Promise((resolve) => { server = ctx.app.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (ctx) await ctx.stop();
});

let seq = 0;
const makeUser = (extra = {}) =>
  ctx.User.create({
    fullName: `Agent Owner ${++seq}`, email: `owner${seq}-${Date.now()}@example.com`,
    password: "password123", isVerified: true, ...extra,
  });

async function connect(token) {
  const client = new Client({ name: "lumina-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}
const call = async (client, name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content[0].text;
  return { error: !!res.isError, text, data: res.isError ? null : JSON.parse(text) };
};

// ── access ──────────────────────────────────────────────────────────────────

test("no token, a made-up token or a revoked token is refused", async () => {
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } };
  const none = await request(ctx.app).post("/mcp").set("Accept", "application/json, text/event-stream").send(init);
  assert.equal(none.status, 401);
  assert.match(none.headers["www-authenticate"], /Bearer/);

  const fake = await request(ctx.app).post("/mcp").set("Authorization", `Bearer lum_${"a".repeat(43)}`)
    .set("Accept", "application/json, text/event-stream").send(init);
  assert.equal(fake.status, 401);

  const user = await makeUser();
  const { token, doc } = await agentTokens.createToken(user._id, { name: "Soon gone", scopes: ["read"] });
  const ok = await request(ctx.app).post("/mcp").set("Authorization", `Bearer ${token}`)
    .set("Accept", "application/json, text/event-stream").send(init);
  assert.equal(ok.status, 200, ok.text);
  await agentTokens.revokeToken(user._id, doc._id);
  const gone = await request(ctx.app).post("/mcp").set("Authorization", `Bearer ${token}`)
    .set("Accept", "application/json, text/event-stream").send(init);
  assert.equal(gone.status, 401);
});

test("only the token's hash is stored", async () => {
  const user = await makeUser();
  const { token, doc } = await agentTokens.createToken(user._id, { name: "Hash check" });
  assert.match(token, /^lum_[A-Za-z0-9_-]{43}$/);
  const stored = await require("../models/agentToken").findById(doc._id).lean();
  assert.notEqual(stored.tokenHash, token);
  assert.equal(stored.tokenHash, agentTokens._hash(token));
  assert.ok(!JSON.stringify(stored).includes(token.slice(10)), "the secret part is nowhere in the record");
});

test("scopes build on each other, and decide which tools an agent sees", async () => {
  assert.deepEqual(agentTokens.normaliseScopes(["publish"]), ["read", "drafts", "publish"]);
  assert.deepEqual(agentTokens.normaliseScopes([]), ["read"]);
  const user = await makeUser();
  const names = async (scopes) => {
    const { token } = await agentTokens.createToken(user._id, { name: scopes.join("+"), scopes });
    const client = await connect(token);
    const { tools } = await client.listTools();
    await client.close();
    return tools.map((t) => t.name).sort();
  };
  const read = await names(["read"]);
  assert.ok(read.includes("search_posts") && read.includes("list_drafts"));
  assert.ok(!read.includes("create_draft") && !read.includes("publish_draft"));
  const drafts = await names(["drafts"]);
  assert.ok(drafts.includes("create_draft") && drafts.includes("generate_cover"));
  assert.ok(!drafts.includes("publish_draft"));
  assert.ok((await names(["publish"])).includes("publish_draft"));
  assert.ok(read.includes("list_comments") && !read.includes("reply_to_comment"));
  assert.ok(!drafts.includes("reply_to_comment"), "a public reply is not a draft");
  assert.ok((await names(["publish"])).includes("reply_to_comment"));
});

// ── drafts ──────────────────────────────────────────────────────────────────

test("an agent writes a draft in Markdown; it is sanitised and nothing goes live", async () => {
  const user = await makeUser();
  const { token } = await agentTokens.createToken(user._id, { name: "Claude", scopes: ["drafts"] });
  const client = await connect(token);

  const made = await call(client, "create_draft", {
    title: "Low tide notes",
    content: "## The flats\n\nThe **tide** came in.\n\n<script>alert(1)</script>\n\n- gulls\n- light",
    category: "travel",
    tags: ["Travel", "photography"],
    coverImageUrl: "https://upload.wikimedia.org/a/b.jpg",
  });
  assert.equal(made.error, false, made.text);
  assert.equal(made.data.status, "draft");
  assert.equal(made.data.category, "Travel");
  assert.equal(made.data.coverImageUrl, "https://res.cloudinary.com/demo/image/upload/v1/lumina_uploads/copied.jpg");
  const stored = await ctx.Blog.findById(made.data.id).lean();
  assert.match(stored.body, /<h2[^>]*>The flats<\/h2>/);
  assert.match(stored.body, /<strong>tide<\/strong>/);
  assert.doesNotMatch(stored.body, /script/);
  assert.equal(stored.viaAgent, true);
  assert.equal(stored.agentName, "Claude");

  const appended = await call(client, "update_draft", { id: made.data.id, content: "One more line.", mode: "append" });
  assert.equal(appended.error, false, appended.text);
  const read = await call(client, "read_draft", { id: made.data.id });
  assert.match(read.data.text, /## The flats/);
  assert.match(read.data.text, /One more line\./);

  const listed = await call(client, "list_drafts");
  assert.deepEqual(listed.data.map((d) => d.id), [made.data.id]);

  const bad = await call(client, "create_draft", { title: "x", content: "y", category: "Cooking" });
  assert.equal(bad.error, true);
  assert.match(bad.text, /Unknown category "Cooking"/);

  const rude = await call(client, "create_draft", { title: "Rant", content: "This is bullshit." });
  assert.equal(rude.error, true);
  assert.match(rude.text, /moderation refused/);
  assert.equal(await ctx.Blog.countDocuments({ createdBy: user._id }), 1, "nothing saved for the refused ones");
  await client.close();
});

test("an agent can't touch someone else's drafts or a live post", async () => {
  const owner = await makeUser();
  const other = await makeUser();
  const theirs = await ctx.Blog.create({ title: "Theirs", body: "<p>x</p>", createdBy: other._id, status: "draft" });
  const live = await ctx.Blog.create({ title: "Live", body: "<p>x</p>", createdBy: owner._id, status: "published" });
  const { token } = await agentTokens.createToken(owner._id, { name: "Nosy", scopes: ["publish"] });
  const client = await connect(token);
  for (const [tool, args] of [
    ["read_draft", { id: String(theirs._id) }],
    ["update_draft", { id: String(theirs._id), title: "Mine now" }],
    ["update_draft", { id: String(live._id), title: "Rewritten" }],
    ["publish_draft", { id: String(theirs._id) }],
  ]) {
    const res = await call(client, tool, args);
    assert.equal(res.error, true, `${tool} ${JSON.stringify(args)}`);
  }
  assert.equal((await ctx.Blog.findById(theirs._id)).title, "Theirs");
  assert.equal((await ctx.Blog.findById(live._id)).title, "Live");
  await client.close();
});

// ── publishing ──────────────────────────────────────────────────────────────

test("publishing has the editor's checks, labels the post, and respects the 10-minute gap", async () => {
  const user = await makeUser();
  const { token } = await agentTokens.createToken(user._id, { name: "Publisher", scopes: ["publish"] });
  const client = await connect(token);

  const draft = await call(client, "create_draft", { title: "Too thin", content: "Short." });
  const early = await call(client, "publish_draft", { id: draft.data.id });
  assert.equal(early.error, true);
  assert.match(early.text, /a category/);
  assert.match(early.text, /at least one tag/);
  assert.match(early.text, /a cover image/);
  assert.match(early.text, /more words/);

  await call(client, "update_draft", { id: draft.data.id, title: "Evening on the flats", content: LONG, category: "Travel", tags: ["travel"], coverImageUrl: COVER });
  const done = await call(client, "publish_draft", { id: draft.data.id });
  assert.equal(done.error, false, done.text);
  assert.equal(done.data.status, "published");
  assert.match(done.data.url, /\/blog\/evening-on-the-flats-/);
  const post = await ctx.Blog.findById(draft.data.id).lean();
  assert.equal(post.viaAgent, true);
  assert.equal(post.agentName, "Publisher");

  const page = await request(ctx.app).get(`/blog/${post.slug}`);
  assert.match(page.text, /Written with the help of an AI agent \(Publisher\)/);

  const second = await call(client, "create_draft", { title: "Another", content: LONG, category: "Travel", tags: ["travel"], coverImageUrl: COVER });
  const tooSoon = await call(client, "publish_draft", { id: second.data.id });
  assert.equal(tooSoon.error, true);
  assert.match(tooSoon.text, /one post every 10 minutes/);
  assert.equal((await ctx.Blog.findById(second.data.id)).status, "draft", "kept as a draft");
  await client.close();
});

test("read tools: search, read, profile and stats", async () => {
  const user = await makeUser();
  await ctx.Blog.create({ title: "Harbour lights at dusk", body: "<h2>Dusk</h2><p>Boats.</p>", createdBy: user._id, status: "published", tags: ["harbour"], views: 7 });
  const { token } = await agentTokens.createToken(user._id, { name: "Reader", scopes: ["read"] });
  const client = await connect(token);
  const found = await call(client, "search_posts", { query: "harbour lights" });
  assert.equal(found.data[0].title, "Harbour lights at dusk");
  const post = await call(client, "read_post", { id: found.data[0].id });
  assert.match(post.data.text, /## Dusk/);
  const me = await call(client, "get_my_profile");
  assert.equal(me.data.publishedPosts, 1);
  const stats = await call(client, "get_my_stats");
  assert.equal(stats.data[0].views, 7);
  await client.close();
});

// ── comments ────────────────────────────────────────────────────────────────

test("comments: list what readers said, reply in the writer's name, only on their own posts", async () => {
  const Comment = require("../models/comment");
  const writer = await makeUser();
  const reader = await makeUser();
  const post = await ctx.Blog.create({ title: "Tides", body: `<p>${LONG}</p>`, category: "Travel", status: "published", createdBy: writer._id });
  const other = await ctx.Blog.create({ title: "Not yours", body: `<p>${LONG}</p>`, category: "Travel", status: "published", createdBy: reader._id });
  const asked = await Comment.create({ content: "Where was this taken?", blogId: post._id, createdBy: reader._id });
  const elsewhere = await Comment.create({ content: "On someone else's post", blogId: other._id, createdBy: writer._id });

  const { token } = await agentTokens.createToken(writer._id, { name: "Replier", scopes: ["publish"] });
  const client = await connect(token);

  const list = await call(client, "list_comments", { unansweredOnly: true });
  assert.equal(list.data.comments.length, 1);
  assert.equal(list.data.comments[0].id, String(asked._id));
  assert.equal(list.data.comments[0].from, reader.fullName);
  assert.equal(list.data.comments[0].post.title, "Tides");

  const sent = await call(client, "reply_to_comment", { commentId: String(asked._id), content: "Northumberland, at low tide." });
  assert.equal(sent.error, false, sent.text);
  const reply = await Comment.findById(sent.data.replyId).lean();
  assert.equal(String(reply.parentId), String(asked._id));
  assert.equal(String(reply.createdBy), String(writer._id));
  assert.equal(reply.viaAgent, true);
  assert.ok(await ctx.Notification.exists({ userId: reader._id, type: "reply" }), "the reader is told");

  // Answered now, and the post page labels it.
  assert.equal((await call(client, "list_comments", { unansweredOnly: true })).data.comments.length, 0);
  const slug = (await ctx.Blog.findById(post._id).lean()).slug;
  const page = await request(ctx.app).get(`/blog/${slug}`).set("Cookie", authCookie(reader));
  assert.match(page.text, /via AI agent/);

  // Not on other people's posts, and not abuse.
  const notMine = await call(client, "reply_to_comment", { commentId: String(elsewhere._id), content: "hi" });
  assert.equal(notMine.error, true);
  assert.match(notMine.text, /No comment with that id on your posts/);
  const threat = await call(client, "reply_to_comment", { commentId: String(asked._id), content: "I will find you." });
  assert.equal(threat.error, true);
  assert.match(threat.text, /Reply not posted/);
  await client.close();
});

// ── the writer's page ───────────────────────────────────────────────────────

test("the Connect an agent page makes a token once, lists it, and revokes it", async () => {
  const user = await makeUser({ isVerified: false });
  const cookie = authCookie(user);
  const page = await request(ctx.app).get("/user/agents").set("Cookie", cookie);
  assert.equal(page.status, 200);
  assert.match(page.text, /Connect an agent/);
  assert.match(page.text, /Verify your email to allow this/);

  const { token: csrf, cookie: csrfCookie } = await csrfFor(request, ctx.app);
  const made = await request(ctx.app).post("/user/agents").set("Cookie", `${csrfCookie}; ${cookie}`).type("form")
    .send({ _csrf: csrf, name: "Laptop Claude", scopes: ["read", "drafts", "publish"] });
  assert.equal(made.status, 200);
  assert.equal(made.headers["cache-control"], "no-store");
  const shown = (made.text.match(/lum_[A-Za-z0-9_-]{43}/) || [])[0];
  assert.ok(shown, "the token is shown once");
  assert.match(made.text, /claude mcp add --transport http lumina http:\/\/127\.0\.0\.1:\d+\/mcp|claude mcp add --transport http lumina \S+\/mcp/);
  const doc = await require("../models/agentToken").findOne({ user: user._id }).lean();
  assert.deepEqual(doc.scopes, ["read", "drafts"], "no publishing without a verified email");

  const again = await request(ctx.app).get("/user/agents").set("Cookie", cookie);
  assert.doesNotMatch(again.text, new RegExp(shown), "never shown again");
  assert.match(again.text, /Laptop Claude/);

  const { token: csrf2, cookie: c2 } = await csrfFor(request, ctx.app);
  const revoked = await request(ctx.app).post(`/user/agents/${doc._id}/revoke`).set("Cookie", `${c2}; ${cookie}`).type("form").send({ _csrf: csrf2 });
  assert.equal(revoked.status, 302);
  assert.ok((await require("../models/agentToken").findById(doc._id)).revokedAt);
  assert.equal(await agentTokens.authenticate(`Bearer ${shown}`), null);
});
