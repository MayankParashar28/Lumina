// 🤖 Lumina's MCP server: POST /mcp (Streamable HTTP, stateless).
//
// An AI agent (Claude, Cursor, any MCP client) connects with a token the writer
// made on /user/agents, sent as "Authorization: Bearer lum_...". Each request
// builds a small server holding only the tools that token's scopes allow, so
// an agent never even sees a tool it can't use.
//
// Mounted in index.js above the session/CSRF layers, like /api: the bearer
// token is the only credential, and no cookie is read or set.
const express = require("express");
const rateLimit = require("express-rate-limit");
const { z } = require("zod");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const agentTokens = require("../services/agentTokens");
const { resourceMetadataUrl } = require("../services/oauthServer");
const posts = require("../services/agentPosts");
const logger = require("../services/logger");
const { makeRateLimitStore } = require("../services/redis");
const { version } = require("../package.json");

const router = express.Router();

const INSTRUCTIONS = `Lumina is a blogging site. These tools act for one writer, the owner of the token.
Write posts as drafts with create_draft (Markdown is fine), then improve them with update_draft.
Add pictures with add_image_from_url (it copies them to Lumina) and a cover with coverImageUrl or generate_cover.
To publish, a draft needs a title, a category, at least one tag, a cover and ${50}+ words.
If publish_draft isn't listed, this token can't publish: tell the writer the draft is ready at its editUrl.
Lumina allows one post every 10 minutes. Published posts show that an AI agent was involved.
list_comments shows what readers said on the writer's posts. reply_to_comment posts a public reply in the writer's name,
so draft the reply for the writer to approve unless they asked you to answer directly.`;

// ── auth ────────────────────────────────────────────────────────────────────

async function requireToken(req, res, next) {
  const auth = await agentTokens.authenticate(req.get("authorization"));
  if (!auth) {
    // resource_metadata tells an OAuth-capable app where to start signing in
    // (services/oauthServer.js); a pasted token works without any of that.
    const hasToken = /^Bearer\s+\S/i.test(String(req.get("authorization") || ""));
    res.set(
      "WWW-Authenticate",
      `Bearer realm="lumina"${hasToken ? ', error="invalid_token"' : ""}, resource_metadata="${resourceMetadataUrl()}"`
    );
    return res.status(401).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Sign in to Lumina to connect, or use a token made at /user/agents." },
      id: null,
    });
  }
  req.agent = auth;
  return next();
}

// Per token: enough for an agent working through a long post, not for a flood.
const tokenLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  keyGenerator: (req) => String(req.agent.token._id),
  store: makeRateLimitStore("rl:mcp:"),
  handler: (req, res) =>
    res.status(429).json({ jsonrpc: "2.0", error: { code: -32002, message: "Too many requests. Slow down and try again in a minute." }, id: null }),
});

// ── tools ───────────────────────────────────────────────────────────────────

const json = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const failure = (message) => ({ isError: true, content: [{ type: "text", text: message }] });

function buildServer({ user, token }) {
  const server = new McpServer({ name: "lumina", version }, { instructions: INSTRUCTIONS });
  const agent = { name: token.name };

  // Runs a tool, records it for the writer, and turns AgentError into a
  // message the agent can act on.
  const tool = (name, scope, description, shape, run, describe, hints = {}) => {
    if (!token.can(scope)) return;
    const annotations = {
      readOnlyHint: scope === "read",
      destructiveHint: scope === "publish",
      openWorldHint: false,
      ...hints,
    };
    server.registerTool(name, { description, inputSchema: shape, annotations }, async (args) => {
      try {
        const out = await run(args || {});
        if (scope !== "read") {
          agentTokens.recordAction({
            user: user._id, token: token._id, tool: name,
            detail: describe ? describe(args, out) : "",
            blog: out && (out.id || (out.draft && out.draft.id)) || null,
          });
        }
        return json(out);
      } catch (err) {
        const known = err instanceof posts.AgentError;
        if (!known) logger.error(`MCP tool ${name} failed:`, err);
        if (scope !== "read") {
          agentTokens.recordAction({ user: user._id, token: token._id, tool: name, ok: false, detail: known ? err.message : "error" });
        }
        return failure(known ? err.message : "Something went wrong on Lumina's side. Try again in a moment.");
      }
    });
  };

  const id = z.string().describe("The post or draft id");
  const content = z.string().describe("The post body. Markdown by default.");
  const format = z.enum(["markdown", "html"]).optional().describe("How content is written (default markdown)");
  const category = z.string().optional().describe(`One of: ${posts.CATEGORIES.join(", ")}`);
  const tags = z.array(z.string()).max(8).optional().describe("Up to 8 tags, e.g. [\"travel\", \"photography\"]");
  const cover = z.string().url().optional().describe("An https link to a picture; it is copied to Lumina");
  const titleOf = (a, out) => (out && (out.title || (out.draft && out.draft.title))) || a.title || "";

  // read
  tool("search_posts", "read", "Search published posts on Lumina by words in the title, tags or summary.",
    { query: z.string().optional(), category, limit: z.number().int().min(1).max(25).optional() },
    (a) => posts.searchPosts(a));
  tool("read_post", "read", "Read a published post (or one of your own) as text, by id or slug.",
    { id: z.string().describe("Post id or slug") }, (a) => posts.readPost(user, a));
  tool("get_my_profile", "read", "The writer's name, bio, follower count and how many posts and drafts they have.",
    {}, () => posts.myProfile(user));
  tool("get_my_stats", "read", "Views, likes and comments on the writer's latest published posts.",
    { limit: z.number().int().min(1).max(50).optional() }, (a) => posts.myStats(user, a));
  tool("list_drafts", "read", "The writer's drafts and scheduled posts, newest first.",
    { limit: z.number().int().min(1).max(50).optional() }, (a) => posts.listDrafts(user, a));
  tool("read_draft", "read", "Read one of the writer's drafts, as text and HTML.",
    { id }, (a) => posts.readDraft(user, a));
  tool("list_comments", "read", "Readers' comments on the writer's published posts, newest first, with whether the writer has answered each one.",
    { postId: z.string().optional().describe("Only this post (id or slug)"),
      unansweredOnly: z.boolean().optional().describe("Only comments the writer hasn't replied to"),
      limit: z.number().int().min(1).max(50).optional() },
    (a) => posts.listComments(user, a));

  // drafts
  tool("create_draft", "drafts", "Create a new draft. It is not published.",
    { title: z.string().min(1).max(200), content, format, category, tags,
      metaDescription: z.string().max(300).optional().describe("One-sentence summary for search results"),
      coverImageUrl: cover },
    (a) => posts.createDraft(user, agent, a), titleOf, { openWorldHint: true });
  tool("update_draft", "drafts", "Change a draft. Only the fields given change; mode \"append\" adds content at the end instead of replacing it.",
    { id, title: z.string().max(200).optional(), content: content.optional(), format,
      mode: z.enum(["replace", "append"]).optional(), category, tags,
      metaDescription: z.string().max(300).optional(), coverImageUrl: cover },
    (a) => posts.updateDraft(user, agent, a), titleOf, { destructiveHint: true, openWorldHint: true });
  tool("add_image_from_url", "drafts", "Copy a picture from a link to Lumina. With draftId it is added at the end of that draft; otherwise the stored URL is returned.",
    { url: z.string().url(), draftId: z.string().optional(), alt: z.string().max(200).optional(), caption: z.string().max(300).optional() },
    (a) => posts.addImageFromUrl(user, agent, a), (a, out) => (out && out.draft ? out.draft.title : "image"),
    { openWorldHint: true });
  tool("generate_cover", "drafts", "Generate a cover picture from the draft's title and set it as the draft's cover. Can take up to a minute.",
    { draftId: z.string(), tone: z.enum(["Professional", "Casual", "Funny", "Inspirational", "Technical"]).optional() },
    (a) => posts.generateCover(user, agent, a), titleOf, { destructiveHint: true, openWorldHint: true });

  // publish
  tool("publish_draft", "publish", "Publish a draft now, or schedule it with publishAt. Needs a title, category, tag, cover and 50+ words.",
    { id, publishAt: z.string().optional().describe("ISO date and time to schedule, e.g. 2026-12-20T09:00:00Z") },
    (a) => posts.publishDraft(user, agent, a), titleOf);
  tool("reply_to_comment", "publish", "Reply publicly, in the writer's name, to a reader's comment on one of their posts. Readers see it was written with an AI agent. Plain text, up to 2000 characters.",
    { commentId: z.string().describe("A comment id from list_comments"), content: z.string().min(1).max(2000) },
    (a) => posts.replyToComment(user, agent, a), (a, out) => `on "${(out && out.post) || "a post"}"`);

  return server;
}

// ── transport ───────────────────────────────────────────────────────────────

// Browser clients use an explicit bearer header. Never allow cookies here.
router.use("/", (req, res, next) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Expose-Headers", "WWW-Authenticate");
  res.set("Cross-Origin-Resource-Policy", "cross-origin");
  next();
});

router.options("/", (req, res) => {
  res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Authorization, Content-Type, MCP-Protocol-Version");
  res.set("Allow", "POST, OPTIONS");
  res.sendStatus(204);
});

router.use(express.json({ limit: "2mb" }));

router.post("/", requireToken, tokenLimiter, async (req, res) => {
  const server = buildServer(req.agent);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    logger.error("MCP request failed:", err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  }
});

// Some clients probe with GET before they initialize with POST. Give them
// the same OAuth challenge, then decline the optional stream after sign-in.
function methodNotAllowed(req, res) {
  res.set("Allow", "POST, OPTIONS");
  res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Use POST." }, id: null });
}

router.get("/", requireToken, tokenLimiter, methodNotAllowed);
router.all("/", methodNotAllowed);

module.exports = router;
