// 📰 HN Reads: the blog posts Hacker News readers discuss and recommend.
//
//   GET  /reads                    the list (?view=best|week|evergreen, ?topic=, ?page=)
//   POST /reads/:id/take           start a draft responding to one read
//
// Cards are written by services/hnReads.js. Lumina links to the original and
// never copies it.
const express = require("express");
const HnRead = require("../models/hnRead");
const Blog = require("../models/blog");
const logger = require("../services/logger");
const { sanitizePostBody } = require("../utils/sanitize");
const { isObjectIdParam } = require("../utils/slug");

const router = express.Router();
const PAGE_SIZE = 20;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const VIEWS = {
  best: { label: "Most discussed", sort: { comments: -1, _id: 1 } },
  week: { label: "This week", sort: { comments: -1, _id: 1 } },
  evergreen: { label: "Evergreen", sort: { yearsShared: -1, comments: -1, _id: 1 } },
};

// A read's topic -> the editor's category, for "Write your take".
const CATEGORY_FOR = {
  Programming: "Technology",
  AI: "Technology",
  "Security & Privacy": "Technology",
  Hardware: "Technology",
  Design: "Art",
  "Startups & Business": "Business",
  "Career & Life": "Lifestyle",
  Science: "Science",
  "Society & Policy": "Politics",
};

const esc = (s) => String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const topicSlug = (t) => t.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const TOPIC_BY_SLUG = new Map(HnRead.TOPICS.map((t) => [topicSlug(t), t]));

router.get("/", async (req, res) => {
  try {
    const view = VIEWS[req.query.view] ? req.query.view : "best";
    const topic = TOPIC_BY_SLUG.get(String(req.query.topic || "")) || null;
    const page = Math.max(1, Math.min(50, parseInt(req.query.page, 10) || 1));

    const filter = { status: "ready" };
    if (topic) filter.topic = topic;
    if (view === "week") filter.firstPostedAt = { $gte: new Date(Date.now() - WEEK_MS) };
    if (view === "evergreen") filter.yearsShared = { $gte: 3 };

    const [reads, total, counts] = await Promise.all([
      HnRead.find(filter)
        .sort(VIEWS[view].sort)
        .skip((page - 1) * PAGE_SIZE)
        .limit(PAGE_SIZE)
        .select("url title site hnId points comments yearsShared firstPostedAt topic summary whyRead verdict quotes")
        .lean(),
      HnRead.countDocuments(filter),
      HnRead.aggregate([{ $match: { status: "ready" } }, { $group: { _id: "$topic", n: { $sum: 1 } } }]),
    ]);
    const byTopic = new Map(counts.map((c) => [c._id, c.n]));
    const topics = HnRead.TOPICS.filter((t) => byTopic.get(t)).map((t) => ({ name: t, slug: topicSlug(t), n: byTopic.get(t) }));

    const link = (o) => {
      const q = new URLSearchParams();
      const v = o.view !== undefined ? o.view : view;
      const t = o.topic !== undefined ? o.topic : topic && topicSlug(topic);
      if (v && v !== "best") q.set("view", v);
      if (t) q.set("topic", t);
      if (o.page && o.page > 1) q.set("page", String(o.page));
      const s = q.toString();
      return "/reads" + (s ? "?" + s : "");
    };

    res.render("reads", {
      title: topic ? `${topic} reads from Hacker News - Lumina` : "Reads: the blog posts Hacker News recommends - Lumina",
      metaDescription:
        "The blog posts Hacker News readers discuss and recommend, with a short summary and why people recommend each one. Read the original, then write your take on Lumina.",
      canonicalPath: "/reads",
      // Only the plain list is worth indexing; filtered and paged copies are not.
      noIndex: req.originalUrl !== "/reads",
      reads,
      total,
      page,
      hasMore: page * PAGE_SIZE < total,
      view,
      views: Object.entries(VIEWS).map(([key, v]) => ({ key, label: v.label })),
      topic,
      topics,
      link,
      searchQuery: "",
      path: "/reads",
    });
  } catch (err) {
    logger.error("❌ Reads page error:", err);
    res.status(500).render("error", { message: "Could not load reads." });
  }
});

// Start a draft that responds to a read: the editor opens with the title and
// a link to the original and to the HN thread, and nothing else.
router.post("/:id/take", async (req, res, next) => {
  if (!req.user) return res.redirect("/user/signin");
  if (!isObjectIdParam(String(req.params.id || ""))) return next();
  try {
    const read = await HnRead.findOne({ _id: req.params.id, status: "ready" }).lean();
    if (!read) return next();

    const title = `My take on "${read.title}"`.slice(0, 200);
    // A double click, or coming back to it later: reuse the draft already made.
    const existing = await Blog.findOne({ createdBy: req.user._id, status: "draft", title }).select("_id").lean();
    if (existing) return res.redirect(`/blog/edit/${existing._id}`);

    const body = sanitizePostBody(
      `<blockquote><p>Responding to <a href="${esc(read.url)}">${esc(read.title)}</a> (${esc(read.site)}), ` +
        `discussed on <a href="https://news.ycombinator.com/item?id=${encodeURIComponent(read.hnId)}">Hacker News</a>.</p></blockquote><p></p>`
    );
    const draft = await Blog.create({
      title,
      body,
      category: CATEGORY_FOR[read.topic],
      tags: [],
      createdBy: req.user._id,
      status: "draft",
      embedding: [],
    });
    return res.redirect(`/blog/edit/${draft._id}`);
  } catch (err) {
    logger.error("❌ Reads take error:", err);
    req.flash && req.flash("error", "Could not start the draft. Please try again.");
    return res.redirect("/reads");
  }
});

module.exports = router;
module.exports._test = { topicSlug, CATEGORY_FOR };
