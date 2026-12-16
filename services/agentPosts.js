// What an agent can do with a writer's posts, for routes/mcp.js.
//
// Every write goes through the same rules as the editor: the sanitiser, the
// moderator, tag clean-up, covers stored on our Cloudinary, and for publishing
// the cover/category/tag/50-word checks, the 10-minute gap between posts and
// the hourly limit. Nothing here trusts the agent more than the website trusts
// a person.
//
// Errors meant for the agent are AgentError, with a message that says what to
// do next. Anything else is a bug and is reported as a plain failure.
const { marked } = require("marked");
const Blog = require("../models/blog");
const User = require("../models/user");
const { sanitizePostBody } = require("../utils/sanitize");
const { cleanTags } = require("./ml/tagger");
const { getTaxonomy } = require("./taxonomy");
const moderateContent = require("../utils/moderator");
const coverImages = require("./coverImages");
const { enqueue } = require("./queue");
const pageCache = require("./pageCache");
const { bust: bustUnlocks } = require("./unlocks");
const { buildSlug, isObjectIdParam } = require("../utils/slug");

class AgentError extends Error {}

// The editor's category list (views/addBlog.ejs).
const CATEGORIES = [
  "Technology", "Health", "Education", "Business", "Lifestyle", "Travel", "Food", "Finance",
  "Science", "Art", "Sports", "Music", "Gaming", "Politics", "History",
];
const PUBLISH_COOLDOWN_MS = 10 * 60 * 1000;
const PUBLISH_PER_HOUR = 5;
const MIN_WORDS = 50;
const MAX_BODY = 400000;

const siteUrl = () =>
  (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || "https://llumina.online").replace(/\/+$/, "");
const postUrl = (b) => `${siteUrl()}/blog/${b.slug || b._id}`;
const editUrl = (b) => `${siteUrl()}/blog/edit/${b._id}`;

const wordsIn = (html) => String(html || "").replace(/<[^>]*>/g, " ").split(/\s+/).filter(Boolean).length;

// HTML -> readable text with Markdown-ish headings and lists, for agents.
function htmlToText(html) {
  return String(html || "")
    .replace(/<figure[^>]*class="[^"]*lx-embed[^"]*"[^>]*>[\s\S]*?<\/figure>/gi, "\n[video]\n")
    .replace(/<img[^>]*?alt="([^"]*)"[^>]*>/gi, (m, alt) => `\n[image${alt ? `: ${alt}` : ""}]\n`)
    .replace(/<img[^>]*>/gi, "\n[image]\n")
    .replace(/<h1[^>]*>/gi, "\n# ").replace(/<h2[^>]*>/gi, "\n## ").replace(/<h3[^>]*>/gi, "\n### ")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|h1|h2|h3|li|blockquote|pre|figure|tr|table)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

// Markdown (default) or HTML from the agent -> stored HTML.
function toBody(content, format) {
  const raw = String(content == null ? "" : content);
  if (raw.length > MAX_BODY) throw new AgentError(`The post is too long (over ${MAX_BODY} characters).`);
  const html = format === "html" ? raw : marked.parse(raw, { async: false, gfm: true });
  return sanitizePostBody(html).trim();
}

function pickCategory(raw) {
  if (raw == null || raw === "") return undefined;
  const hit = CATEGORIES.find((c) => c.toLowerCase() === String(raw).trim().toLowerCase());
  if (!hit) throw new AgentError(`Unknown category "${raw}". Use one of: ${CATEGORIES.join(", ")}.`);
  return hit;
}

async function pickTags(raw) {
  if (raw == null) return undefined;
  const list = Array.isArray(raw) ? raw : String(raw).split(",");
  return cleanTags(list.map(String), { vocabulary: (await getTaxonomy()).tags }).slice(0, 8);
}

async function moderate(user, parts) {
  const res = await moderateContent(parts.filter(Boolean).join(" "), { userId: user._id });
  if (!res.safe) throw new AgentError(`Lumina's moderation refused this: ${res.reason}. Change the text and try again.`);
}

async function coverFrom(url) {
  try {
    return await coverImages.importImage(url);
  } catch (err) {
    if (err.publicMessage) throw new AgentError(`Cover image: ${err.publicMessage}`);
    throw err;
  }
}

function summary(b) {
  return {
    id: String(b._id),
    title: b.title,
    status: b.status,
    url: b.status === "published" ? postUrl(b) : undefined,
    editUrl: editUrl(b),
    category: b.category || null,
    tags: b.tags || [],
    coverImageUrl: b.coverImageURL || null,
    words: wordsIn(b.body),
    updatedAt: b.updatedAt,
    publishAt: b.publishAt || undefined,
  };
}

async function ownDraft(user, id) {
  if (!isObjectIdParam(String(id || ""))) throw new AgentError("That isn't a draft id. Use list_drafts to find it.");
  const b = await Blog.findOne({ _id: id, createdBy: user._id });
  if (!b) throw new AgentError("No draft of yours has that id. Use list_drafts to find it.");
  if (b.status !== "draft") {
    throw new AgentError(`That post is ${b.status}, not a draft. Agents can only change drafts; edit it at ${editUrl(b)}.`);
  }
  return b;
}

// ── reading ──────────────────────────────────────────────────────────────────

const escapeRe = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function searchPosts({ query, category, limit = 10 } = {}) {
  const n = Math.max(1, Math.min(25, Number(limit) || 10));
  const filter = { status: "published" };
  if (category) filter.category = pickCategory(category);
  const q = String(query || "").trim().slice(0, 100);
  if (q) {
    const re = new RegExp(escapeRe(q), "i");
    filter.$or = [{ title: re }, { tags: re }, { metaDescription: re }];
  }
  const posts = await Blog.find(filter)
    .sort({ createdAt: -1 })
    .limit(n)
    .populate("createdBy", "fullName")
    .select("title slug category tags createdAt views metaDescription createdBy")
    .lean();
  return posts.map((b) => ({
    id: String(b._id),
    title: b.title,
    url: postUrl(b),
    author: b.createdBy ? b.createdBy.fullName : null,
    category: b.category || null,
    tags: b.tags || [],
    summary: b.metaDescription || "",
    publishedAt: b.createdAt,
    views: b.views || 0,
  }));
}

async function readPost(user, { id }) {
  const key = String(id || "").trim();
  const byId = isObjectIdParam(key);
  const b = await Blog.findOne(byId ? { _id: key } : { slug: key }).populate("createdBy", "fullName").lean();
  const mine = b && String(b.createdBy && b.createdBy._id) === String(user._id);
  if (!b || (b.status !== "published" && !mine)) throw new AgentError("No published post has that id or slug.");
  return {
    ...summary(b),
    author: b.createdBy ? b.createdBy.fullName : null,
    metaDescription: b.metaDescription || "",
    text: htmlToText(b.body),
  };
}

async function myProfile(user) {
  const [u, published, drafts] = await Promise.all([
    User.findById(user._id).select("fullName bio followers following createdAt").lean(),
    Blog.countDocuments({ createdBy: user._id, status: "published" }),
    Blog.countDocuments({ createdBy: user._id, status: "draft" }),
  ]);
  return {
    name: u.fullName,
    bio: u.bio || "",
    profileUrl: `${siteUrl()}/user/profile/${user._id}`,
    followers: (u.followers || []).length,
    following: (u.following || []).length,
    publishedPosts: published,
    drafts,
    memberSince: u.createdAt,
  };
}

async function myStats(user, { limit = 10 } = {}) {
  const n = Math.max(1, Math.min(50, Number(limit) || 10));
  const posts = await Blog.find({ createdBy: user._id, status: "published" })
    .sort({ createdAt: -1 })
    .limit(n)
    .select("title slug views likes totalComments createdAt")
    .lean();
  return posts.map((b) => ({
    id: String(b._id),
    title: b.title,
    url: postUrl(b),
    views: b.views || 0,
    likes: b.likes || 0,
    comments: (b.totalComments || []).length,
    publishedAt: b.createdAt,
  }));
}

async function listDrafts(user, { limit = 20 } = {}) {
  const n = Math.max(1, Math.min(50, Number(limit) || 20));
  const drafts = await Blog.find({ createdBy: user._id, status: { $in: ["draft", "scheduled"] } })
    .sort({ updatedAt: -1 })
    .limit(n)
    .lean();
  return drafts.map(summary);
}

async function readDraft(user, { id }) {
  if (!isObjectIdParam(String(id || ""))) throw new AgentError("That isn't a draft id. Use list_drafts to find it.");
  const b = await Blog.findOne({ _id: id, createdBy: user._id, status: { $in: ["draft", "scheduled"] } }).lean();
  if (!b) throw new AgentError("No draft of yours has that id. Use list_drafts to find it.");
  return { ...summary(b), metaDescription: b.metaDescription || "", text: htmlToText(b.body), html: b.body };
}

// ── writing ─────────────────────────────────────────────────────────────────

async function createDraft(user, agent, input) {
  const title = String(input.title || "").trim().slice(0, 200);
  if (!title) throw new AgentError("A draft needs a title.");
  const body = toBody(input.content, input.format);
  const tags = await pickTags(input.tags);
  await moderate(user, [title, body, (tags || []).join(" ")]);
  const doc = {
    title,
    body: body || "<p></p>",
    category: pickCategory(input.category),
    tags: tags || [],
    metaDescription: String(input.metaDescription || "").slice(0, 300),
    coverImageURL: input.coverImageUrl ? await coverFrom(input.coverImageUrl) : "",
    createdBy: user._id,
    status: "draft",
    viaAgent: true,
    agentName: agent.name,
    embedding: [],
  };
  const b = await Blog.create(doc);
  bustUnlocks(user._id);
  return summary(b);
}

async function updateDraft(user, agent, input) {
  const b = await ownDraft(user, input.id);
  if (input.title != null) {
    const t = String(input.title).trim().slice(0, 200);
    if (!t) throw new AgentError("The title can't be empty.");
    b.title = t;
  }
  if (input.content != null) {
    const body = toBody(input.content, input.format);
    b.body = input.mode === "append" ? `${b.body || ""}${body}` : body || "<p></p>";
  }
  if (input.category !== undefined) b.category = pickCategory(input.category);
  if (input.tags !== undefined) b.tags = (await pickTags(input.tags)) || [];
  if (input.metaDescription != null) b.metaDescription = String(input.metaDescription).slice(0, 300);
  if (input.coverImageUrl !== undefined) b.coverImageURL = input.coverImageUrl ? await coverFrom(input.coverImageUrl) : "";
  await moderate(user, [b.title, b.body, (b.tags || []).join(" ")]);
  b.viaAgent = true;
  if (!b.agentName) b.agentName = agent.name;
  await b.save();
  return summary(b);
}

async function addImageFromUrl(user, agent, { url, draftId, alt, caption }) {
  let stored;
  try {
    stored = await coverImages.importImage(url);
  } catch (err) {
    if (err.publicMessage) throw new AgentError(err.publicMessage);
    throw err;
  }
  const out = { url: stored };
  if (draftId) {
    const b = await ownDraft(user, draftId);
    const esc = (v) => String(v || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const figure = `<figure class="lx-figure"><img src="${esc(stored)}" alt="${esc(alt)}">` +
      (caption ? `<figcaption>${esc(caption)}</figcaption>` : "") + "</figure>";
    b.body = sanitizePostBody(`${b.body || ""}${figure}`);
    b.viaAgent = true;
    await b.save();
    out.draft = summary(b);
    out.note = "Added at the end of the draft.";
  } else {
    out.note = "Stored. Put it in a draft with Markdown ![alt](url) or pass it as coverImageUrl.";
  }
  return out;
}

async function generateCover(user, agent, { draftId, tone }) {
  const b = await ownDraft(user, draftId);
  let url;
  try {
    url = await coverImages.generateCover({ title: b.title, tone });
  } catch (err) {
    if (err.publicMessage) {
      throw new AgentError(err.retryAfter ? `${err.publicMessage} (retry after ${err.retryAfter}s)` : err.publicMessage);
    }
    throw err;
  }
  b.coverImageURL = url;
  b.viaAgent = true;
  await b.save();
  return { coverImageUrl: url, draft: summary(b) };
}

async function publishDraft(user, agent, { id, publishAt }) {
  const b = await ownDraft(user, id);
  const missing = [];
  if (!b.title || !b.title.trim()) missing.push("a title");
  if (!b.category) missing.push("a category");
  if (!b.tags || !b.tags.length) missing.push("at least one tag");
  if (!b.coverImageURL) missing.push("a cover image (coverImageUrl or generate_cover)");
  const words = wordsIn(b.body);
  if (words < MIN_WORDS) missing.push(`${MIN_WORDS - words} more words (it has ${words})`);
  if (missing.length) throw new AgentError(`Not ready to publish. It needs ${missing.join(", ")}.`);
  await moderate(user, [b.title, b.body, b.tags.join(" ")]);

  if (user.role !== "ADMIN") {
    const last = await Blog.findOne({ createdBy: user._id, status: { $ne: "draft" } }).sort({ createdAt: -1 }).select("createdAt");
    const wait = last ? PUBLISH_COOLDOWN_MS - (Date.now() - last.createdAt.getTime()) : 0;
    if (wait > 0) throw new AgentError(`Lumina allows one post every 10 minutes. Try again in ${Math.ceil(wait / 60000)} min; the draft is kept.`);
    const hour = await Blog.countDocuments({
      createdBy: user._id, status: { $ne: "draft" }, createdAt: { $gt: new Date(Date.now() - 3600e3) },
    });
    if (hour >= PUBLISH_PER_HOUR) throw new AgentError("That's the publishing limit for this hour. The draft is kept; try later.");
  }

  let when = null;
  if (publishAt) {
    when = new Date(publishAt);
    if (isNaN(when)) throw new AgentError("publishAt must be a date and time, e.g. 2026-12-20T09:00:00Z.");
    if (when.getTime() <= Date.now()) when = null;
  }
  b.status = when ? "scheduled" : "published";
  b.publishAt = when;
  b.slug = buildSlug(b.title, b._id);
  b.createdAt = new Date();
  b.viaAgent = true;
  b.agentName = agent.name;
  await b.save();

  pageCache.bustBlog(String(b._id), b.slug);
  bustUnlocks(user._id);
  enqueue("embed", { blogId: String(b._id), text: `${b.title} ${b.body.replace(/<[^>]*>/g, "")}` });
  if (b.status === "published") {
    enqueue("fanout", { authorId: String(user._id), blogId: String(b._id), title: b.title, fromDraft: true });
  }
  return { ...summary(b), url: when ? undefined : postUrl(b) };
}

// ── comments on the writer's own posts ─────────────────────────────────────

const AGENT_REPLIES_PER_HOUR = 20;
const MAX_REPLY = 2000;

// Readers' comments on this writer's live posts, newest first, with whether
// the writer has already answered each one.
async function listComments(user, { postId, unansweredOnly = false, limit = 20 } = {}) {
  const Comment = require("../models/comment");
  const postFilter = { createdBy: user._id, status: { $ne: "draft" } };
  if (postId) {
    const key = String(postId).trim();
    Object.assign(postFilter, isObjectIdParam(key) ? { _id: key } : { slug: key });
  }
  const posts = await Blog.find(postFilter).select("title slug").lean();
  if (postId && !posts.length) throw new AgentError("None of your published posts has that id or slug.");
  if (!posts.length) return { comments: [] };
  const byPost = new Map(posts.map((b) => [String(b._id), b]));

  const n = Math.min(Math.max(Number(limit) || 20, 1), 50);
  const found = await Comment.find({
    blogId: { $in: posts.map((b) => b._id) },
    createdBy: { $ne: user._id },
    isDeleted: { $ne: true },
  })
    .sort({ createdAt: -1 })
    .limit(unansweredOnly ? 200 : n)
    .populate("createdBy", "fullName")
    .lean();

  const answered = new Set(
    (await Comment.find({ parentId: { $in: found.map((c) => c._id) }, createdBy: user._id, isDeleted: { $ne: true } })
      .select("parentId")
      .lean()).map((r) => String(r.parentId))
  );

  const comments = found
    .map((c) => {
      const post = byPost.get(String(c.blogId));
      return {
        id: String(c._id),
        post: { id: String(post._id), title: post.title, url: postUrl(post) },
        from: c.createdBy ? c.createdBy.fullName : "Unknown reader",
        text: String(c.content || "").slice(0, 1000),
        isReply: !!c.parentId,
        answered: answered.has(String(c._id)),
        at: c.createdAt,
        url: `${postUrl(post)}#comment-${c._id}`,
      };
    })
    .filter((c) => !unansweredOnly || !c.answered)
    .slice(0, n);
  return { comments };
}

// A public reply, in the writer's name, to a comment on one of their posts.
// Same checks as a reply typed on the post page (moderation, risk scoring),
// the same notification and email to the commenter, and labelled for readers.
async function replyToComment(user, agent, { commentId, content }) {
  const Comment = require("../models/comment");
  const Notification = require("../models/Notification");
  const AgentAction = require("../models/agentAction");
  const { assessComment, logDecision } = require("./ml/moderation");

  const text = String(content || "").trim();
  if (!text) throw new AgentError("Write something to reply with.");
  if (text.length > MAX_REPLY) throw new AgentError(`Keep replies under ${MAX_REPLY} characters.`);
  if (!isObjectIdParam(String(commentId || ""))) throw new AgentError("No comment has that id.");

  const parent = await Comment.findOne({ _id: commentId, isDeleted: { $ne: true } }).populate("blogId", "title slug createdBy status");
  if (!parent || !parent.blogId || String(parent.blogId.createdBy) !== String(user._id)) {
    throw new AgentError("No comment with that id on your posts. Use list_comments to find one.");
  }

  const recent = await AgentAction.countDocuments({
    user: user._id, tool: "reply_to_comment", ok: true, at: { $gte: new Date(Date.now() - 60 * 60 * 1000) },
  });
  if (recent >= AGENT_REPLIES_PER_HOUR) {
    throw new AgentError(`An agent can post up to ${AGENT_REPLIES_PER_HOUR} replies an hour. Try again later.`);
  }

  const verdict = await moderateContent(text, { userId: user._id });
  if (!verdict.safe) throw new AgentError(`Reply not posted: ${verdict.reason}`);
  const risk = await assessComment(user, text);
  if (risk.level === "block") {
    logDecision({ user, content: text, risk, action: "BLOCKED", ip: "agent" });
    throw new AgentError(`Reply not posted: it looks like spam or abuse (${risk.reasons.slice(0, 2).join(", ").toLowerCase()}).`);
  }

  const reply = await Comment.create({
    content: text,
    blogId: parent.blogId._id,
    createdBy: user._id,
    parentId: parent._id,
    depth: (parent.depth || 1) + 1,
    viaAgent: true,
  });
  if (risk.level === "review") {
    logDecision({ user, content: text, risk, action: "FLAGGED", ip: "agent", commentId: reply._id, blogId: parent.blogId._id });
  }

  const post = parent.blogId;
  if (String(parent.createdBy) !== String(user._id)) {
    Notification.create({
      userId: parent.createdBy,
      senderId: user._id,
      message: `${user.fullName} replied: "${text.slice(0, 200)}"`,
      type: "reply",
      blogId: post._id,
      targetUrl: `/blog/${post._id}#comment-${reply._id}`,
      read: false,
    }).catch(() => {});
    try {
      const { notifyByEmail, baseUrl } = require("./notifyEmail");
      const { sendCommentEmail } = require("./emailService");
      notifyByEmail({
        kind: "comment",
        recipientId: parent.createdBy,
        senderId: user._id,
        build: (unsubscribeUrl) => ({
          kind: "reply",
          senderName: user.fullName,
          postTitle: post.title,
          comment: text,
          url: `${baseUrl()}/blog/${post.slug || post._id}#comment-${reply._id}`,
          unsubscribeUrl,
        }),
        send: sendCommentEmail,
      });
    } catch (_) { /* email is best effort, as on the post page */ }
  }
  pageCache.bustBlog(String(post._id), post.slug);

  return {
    replyId: String(reply._id),
    post: post.title,
    url: `${postUrl(post)}#comment-${reply._id}`,
    heldForReview: risk.level === "review",
  };
}

module.exports = {
  AgentError,
  CATEGORIES,
  htmlToText,
  searchPosts,
  readPost,
  myProfile,
  myStats,
  listDrafts,
  readDraft,
  createDraft,
  updateDraft,
  addImageFromUrl,
  generateCover,
  publishDraft,
  listComments,
  replyToComment,
};
