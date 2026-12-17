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

const CARD_FIELDS = "url title site hnId points comments yearsShared firstPostedAt topic summary whyRead verdict quotes labels";
const DAY_MS = 24 * 60 * 60 * 1000;

// A letter badge per site, coloured from its name, so the list has some
// colour without loading anything from the sites themselves.
function badgeFor(site) {
  const s = String(site || "").replace(/^(blog|www|m)\./, "");
  const letter = (s.match(/[a-z0-9]/i) || ["?"])[0].toUpperCase();
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return { letter, tone: h % 8 }; // .read-badge--0 ... --7 in reads.css
}

// How the HN comments Gemini read split up, as whole percentages.
function pulseOf(labels) {
  const l = labels || {};
  const parts = {
    positive: (l.recommend || 0) + (l.praise || 0),
    neutral: (l.neutral || 0) + (l.joke || 0),
    critical: l.criticism || 0,
  };
  const total = parts.positive + parts.neutral + parts.critical;
  if (!total) return null;
  const pct = (n) => Math.round((n / total) * 100);
  const positive = pct(parts.positive);
  const critical = pct(parts.critical);
  return { positive, critical, neutral: Math.max(0, 100 - positive - critical) };
}

// The pick of the day turns over among the 30 most re-shared classics, the
// same one for everyone all day.
async function frontExtras() {
  const day = Math.floor(Date.now() / DAY_MS);
  const [classics, week, total, sites] = await Promise.all([
    HnRead.find({ status: "ready", yearsShared: { $gte: 3 } })
      .sort({ yearsShared: -1, comments: -1, _id: 1 })
      .limit(30)
      .select(CARD_FIELDS)
      .lean(),
    HnRead.find({ status: "ready", firstPostedAt: { $gte: new Date(Date.now() - WEEK_MS) } })
      .sort({ comments: -1, _id: 1 })
      .limit(3)
      .select(CARD_FIELDS)
      .lean(),
    HnRead.countDocuments({ status: "ready" }),
    HnRead.distinct("site", { status: "ready" }),
  ]);
  const featured = classics.length ? classics[day % classics.length] : null;
  // A second classic lends its best quote to the quote tile: a different
  // one from the featured read, turning over on its own rhythm.
  const quoted = classics.filter((c) => c !== featured && c.quotes && c.quotes.length);
  const from = quoted.length ? quoted[(day * 7 + 3) % quoted.length] : null;
  return {
    featured,
    quote: from ? { ...from.quotes[0], read: { title: from.title, url: from.url, site: from.site } } : null,
    week,
    stats: { total, sites: sites.length, classics: classics.length },
  };
}

// Published takes by Lumina writers on these reads, grouped by read.
//
// One query for the whole page, not one per tile. Only published posts by
// writers in good standing count; a draft, a deleted post or a banned writer's
// post drops off on the next render. Most liked first, then newest.
const TAKES_SHOWN = 5;
async function takesFor(readIds, me) {
  const out = new Map();
  if (!readIds.length) return out;
  const [posts, mine] = await Promise.all([
    Blog.find({ basedOnRead: { $in: readIds }, status: "published" })
      .sort({ likes: -1, createdAt: -1 })
      .limit(500)
      .select("title slug createdBy likes createdAt basedOnRead")
      .populate("createdBy", "fullName profilePic status")
      .lean(),
    me
      ? Blog.find({ basedOnRead: { $in: readIds }, createdBy: me, status: { $in: ["draft", "published", "private", "scheduled"] } })
          .select("_id basedOnRead")
          .lean()
      : [],
  ]);
  for (const p of posts) {
    const w = p.createdBy;
    if (!w || (w.status && w.status !== "active")) continue;
    const key = String(p.basedOnRead);
    if (!out.has(key)) out.set(key, { count: 0, list: [], writers: [], mine: null });
    const t = out.get(key);
    t.count += 1;
    if (t.list.length < TAKES_SHOWN) {
      t.list.push({ title: p.title, href: `/blog/${p.slug || p._id}`, writer: w.fullName || "A Lumina writer" });
    }
    if (t.writers.length < 3 && !t.writers.some((x) => String(x._id) === String(w._id))) {
      t.writers.push({ _id: w._id, name: w.fullName || "", pic: w.profilePic || "/images/default-avatar.png" });
    }
  }
  for (const m of mine) {
    const key = String(m.basedOnRead);
    if (!out.has(key)) out.set(key, { count: 0, list: [], writers: [], mine: null });
    out.get(key).mine = String(m._id);
  }
  return out;
}

router.get("/", async (req, res) => {
  try {
    const view = VIEWS[req.query.view] ? req.query.view : "best";
    const topic = TOPIC_BY_SLUG.get(String(req.query.topic || "")) || null;
    const page = Math.max(1, Math.min(50, parseInt(req.query.page, 10) || 1));

    const filter = { status: "ready" };
    if (topic) filter.topic = topic;
    if (view === "week") filter.firstPostedAt = { $gte: new Date(Date.now() - WEEK_MS) };
    if (view === "evergreen") filter.yearsShared = { $gte: 3 };

    // The front of the page (no filter, first page) also gets a pick of the
    // day, the busiest posts of the week and a few numbers.
    const front = view === "best" && !topic && page === 1;

    const [reads, total, counts, extras] = await Promise.all([
      HnRead.find(filter)
        .sort(VIEWS[view].sort)
        .skip((page - 1) * PAGE_SIZE)
        .limit(PAGE_SIZE)
        .select(CARD_FIELDS)
        .lean(),
      HnRead.countDocuments(filter),
      HnRead.aggregate([{ $match: { status: "ready" } }, { $group: { _id: "$topic", n: { $sum: 1 } } }]),
      front ? frontExtras() : null,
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

    const shown = [...reads, ...(extras ? [extras.featured, ...extras.week] : [])].filter(Boolean);
    const takes = await takesFor([...new Set(shown.map((r) => String(r._id)))], req.user && req.user._id);
    const decorate = (r) =>
      r && { ...r, badge: badgeFor(r.site), pulse: pulseOf(r.labels), takes: takes.get(String(r._id)) || null };

    res.render("reads", {
      title: topic ? `${topic} reads from Hacker News - Lumina` : "Reads: the blog posts Hacker News recommends - Lumina",
      metaDescription:
        "The blog posts Hacker News readers discuss and recommend, with a short summary and why people recommend each one. Read the original, then write your take on Lumina.",
      canonicalPath: "/reads",
      // Only the plain list is worth indexing; filtered and paged copies are not.
      noIndex: req.originalUrl !== "/reads",
      reads: reads.map(decorate),
      featured: extras ? decorate(extras.featured) : null,
      thisWeek: extras ? extras.week.map(decorate) : [],
      stats: extras ? extras.stats : null,
      quoteOfDay: extras ? extras.quote : null,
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
    // One take per writer per read: a double click, coming back later or a
    // take already published all open the writer's existing post.
    const existing = await Blog.findOne({ createdBy: req.user._id, basedOnRead: read._id }).select("_id").lean();
    if (existing) return res.redirect(`/blog/edit/${existing._id}`);
    // A draft made before posts were linked to reads: link it and reuse it.
    const legacy = await Blog.findOneAndUpdate(
      { createdBy: req.user._id, status: "draft", title, basedOnRead: { $exists: false } },
      { $set: { basedOnRead: read._id } },
      { new: true }
    ).select("_id").lean();
    if (legacy) return res.redirect(`/blog/edit/${legacy._id}`);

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
      basedOnRead: read._id,
    });
    return res.redirect(`/blog/edit/${draft._id}`);
  } catch (err) {
    logger.error("❌ Reads take error:", err);
    req.flash && req.flash("error", "Could not start the draft. Please try again.");
    return res.redirect("/reads");
  }
});

module.exports = router;
module.exports._test = { topicSlug, CATEGORY_FOR, badgeFor, pulseOf, takesFor };
