const mongoose = require("mongoose");
const { Router } = require("express");
const path = require("path");
const moment = require("moment"); // Ensure moment is imported
const User = require("../models/user");
const Comment = require("../models/comment");
const Blog = require("../models/blog");
const HnRead = require("../models/hnRead");
const marked = require("marked");
const { error } = require("console");
const Notification = require("../models/Notification");
const moderateContent = require("../utils/moderator"); // Hybrid Moderation
const { response } = require("express");

const dotenv = require("dotenv");
dotenv.config();

const axios = require("axios"); // Import Axios for GIPHY Proxy

const { generateEmbedding, cosineSimilarity, EMBEDDING_MODEL_ID } = require("../services/ai"); // Import AI Service
const { vectorSearchBlogs } = require("../services/vectorSearch"); // Phase-2: Atlas kNN (falls back to cosine)
const { enqueue } = require("../services/queue"); // Phase-4: background jobs (falls back to inline)
const { sendCommentEmail } = require("../services/emailService");
const { notifyByEmail, baseUrl: emailBaseUrl } = require("../services/notifyEmail");
const pageCache = require("../services/pageCache"); // micro-cache for anon public pages
const logger = require("../services/logger"); // Structured Logging
const rateLimit = require("express-rate-limit");

const { wantsJson } = require("../utils/http");
const { sanitizePostBody } = require("../utils/sanitize");
const { cleanTags } = require("../services/ml/tagger");
const { hybridSearch } = require("../services/ml/search");
const { assessComment, logDecision } = require("../services/ml/moderation");
const { bust: bustUnlocks } = require("../services/unlocks");
const { isObjectIdParam, isSlugParam } = require("../utils/slug");
const { buildSlug } = require("../utils/slug");
const coverImages = require("../services/coverImages");

// The editor keeps a copy of the post in localStorage until the server says
// the post is safely stored. It used to drop that copy the moment Publish was
// pressed, so a publish that failed lost the post. Now the copy goes only when
// a response carries this cookie, naming the editor whose copy is done with.
const SAVED_COOKIE = "lumina_saved";
function markEditorSaved(res, key) {
  res.cookie(SAVED_COOKIE, key, {
    maxAge: 10 * 60 * 1000,
    httpOnly: false, // read by public/javascript/app.js
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
  });
}

// The Cloudinary URL of an uploaded cover file.
function uploadedCoverUrl(file) {
  let url = file.path;
  if (!url || !url.startsWith("http")) {
    if (file.secure_url) url = file.secure_url;
    else if (file.filename) url = cloudinary.url(file.filename, { secure: true });
  }
  return url;
}

// The cover to store for a cover field. Unchanged and already-ours links are
// kept; anything else is copied to our Cloudinary or refused with a message
// for the writer. Never hotlinked: an outside link can change or vanish, and
// that is how a generator's "busy" notice got saved as a cover.
async function resolveCoverUrl(raw, current) {
  const url = String(raw || "").trim();
  if (!url) return "";
  if (current && url === current) return current;
  if (coverImages.isOwnImage(url)) return url;
  return coverImages.importImage(url);
}

const router = Router();

// 💬 @mentions: notify people mentioned in a comment. Matches @name against the
// thread's participants (blog author + commenters) by first name or full name,
// so it works without a dedicated username field.
async function notifyMentions(content, blog, author, req, commentId) {
  try {
    const handles = [...new Set((String(content).match(/@([a-zA-Z0-9_]+)/g) || [])
      .map(m => m.slice(1).toLowerCase()))];
    if (handles.length === 0) return;

    const commenterIds = await Comment.distinct("createdBy", { blogId: blog._id });
    const ids = [...new Set([blog.createdBy.toString(), ...commenterIds.map(String)])];
    const participants = await User.find({ _id: { $in: ids } }).select("fullName").lean();

    const io = req.app.get("io");
    for (const p of participants) {
      if (p._id.toString() === author._id.toString()) continue; // don't notify yourself
      // Same normalisation as the autocomplete's handle: letters, digits and
      // underscores only, so "Mary-Jane O'Neil" is @MaryJaneONeil (or @MaryJane).
      const norm = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9_]/g, "");
      const full = norm(p.fullName);
      const first = norm((p.fullName || "").split(/\s+/)[0]);
      if (!handles.some(h => h === full || h === first)) continue;

      await Notification.create({
        userId: p._id,
        senderId: author._id,
        type: "mention",
        message: `${author.fullName} mentioned you in a comment.`,
        blogId: blog._id,
        // Straight to the comment, not just the post.
        targetUrl: `/blog/${blog._id}${commentId ? `#comment-${commentId}` : ""}`,
        read: false,
        createdAt: new Date(),
      });
      if (io) io.to(`user:${p._id}`).emit("new_notification", { message: `${author.fullName} mentioned you in a comment.` });
    }
  } catch (err) {
    logger.error("⚠️ Mention notification error:", err.message);
  }
}

// Rate Limiters
// Rate-limit counters live in Redis when enabled, so limits hold across all app
// instances (memory stores reset per-process and let bursts through at scale).
const { makeRateLimitStore } = require("../services/redis");

const blogLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5, // Limit each IP to 5 blogs per hour
  standardHeaders: true,
  legacyHeaders: false,
  store: makeRateLimitStore("rl:blog:"),
  // Back to the editor with a message, not a plain-text page: the post is
  // still in the editor's local copy, and autosave keeps it in Drafts.
  handler: (req, res) => {
    req.flash("error", "You've posted a lot in the last hour. Your post is kept in Drafts; publish it a little later.");
    return res.redirect("/blog/add-new");
  },
});

const commentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30, // Limit each IP to 30 comments
  message: "Too many comments from this IP, please try again after 15 minutes",
  standardHeaders: true,
  legacyHeaders: false,
  store: makeRateLimitStore("rl:comment:"),
});

const { storage, cloudinary, upload, videoUpload } = require("../config/cloudConfig");
// upload is pre-configured with 5MB limit and MIME type validation

// 👁️ Preview Blog
// Draft data is submitted via POST, stashed in the session, then rendered via a
// GET redirect. This way the preview works whether it opens in a new tab or
// navigates in place, and a stray GET /blog/preview no longer collides with the
// /blog/:id route (which would throw "Invalid Blog ID").
function renderPreview(req, res, data) {
  const mockBlog = {
    _id: "preview-id",
    title: data.title || "[Untitled Story]",
    body: data.body || "<p>Start writing your story...</p>",
    coverImageURL: data.aiCoverURL || data.coverImage || "",
    createdBy: req.user,
    createdAt: new Date(),
    views: 0,
    tags: [],
    category: "Preview",
    readTime: 1,
    likes: 0,
    likedBy: [],
    comments: []
  };

  return res.render("blog", {
    title: mockBlog.title,
    metaDescription: "Preview Mode",
    ogImage: mockBlog.coverImageURL,
    user: req.user || null,
    blog: mockBlog,
    comments: [],
    isAuthenticated: !!req.user,
    searchQuery: "",
    moment: require("moment"),
    createdByName: req.user ? req.user.fullName : "Author",
    createdByProfilePic: req.user ? req.user.profilePic : "https://api.dicebear.com/7.x/initials/svg?seed=Author",
    formattedDate: "Just now",
    isBookmarked: false,
    relatedBlogs: [],
    isPreview: true,
    authorCard: null,
    previewReturnTo: (data.from === "edit" && data.editId) ? `/blog/edit/${data.editId}` : "/blog/add-new"
  });
}

router.post("/preview", (req, res) => {
  try {
    const { title, body, aiCoverURL, coverImage, from, editId } = req.body;
    // The preview renders this body into the blog template, so it goes through
    // the same allowlist a stored post does.
    req.session.previewData = { title, body: sanitizePostBody(body || ""), aiCoverURL, coverImage, from, editId };
    // Persist the session BEFORE redirecting — the store is async, and the
    // browser follows the 303 immediately, so without this the GET can arrive
    // before the write lands and see no preview data.
    req.session.save((err) => {
      if (err) {
        logger.error("Preview session save error:", err);
        req.flash("error", "Generating preview failed. Please try again.");
        return res.redirect("back");
      }
      return res.redirect(303, "/blog/preview");
    });
  } catch (err) {
    logger.error("Preview Error:", err);
    req.flash("error", "Generating preview failed. Please try again.");
    return res.redirect("back");
  }
});

router.get("/preview", (req, res) => {
  try {
    const data = req.session.previewData;
    if (!data) {
      req.flash("error", "No preview to show — write your story, then hit Preview.");
      return res.redirect("/blog/add-new");
    }
    return renderPreview(req, res, data);
  } catch (err) {
    logger.error("Preview Error:", err);
    return res.redirect("/blog/add-new");
  }
});

// 📝 Create a Blog (GET Form)
// One post per 10 minutes per writer (admins exempt). Drafts don't count.
const PUBLISH_COOLDOWN = 10 * 60 * 1000;
router.get("/add-new", async (req, res) => {
  try {
    if (!req.user) return res.redirect("/user/signin");

    // The publish cooldown lives on POST /. Writing and saving drafts are
    // never limited, so the editor always opens: this used to bounce the
    // writer to the home page, which is also where a publish that hit the
    // cooldown ended up, taking the post with it. Say when they can publish.
    const lastPost = await Blog.findOne({ createdBy: req.user._id, status: { $ne: "draft" } })
      .sort({ createdAt: -1 })
      .select("createdAt");
    if (lastPost && req.user.role !== "ADMIN") {
      const wait = PUBLISH_COOLDOWN - (Date.now() - new Date(lastPost.createdAt).getTime());
      if (wait > 0 && !(res.locals.error_msg && res.locals.error_msg.length)) {
        res.locals.error_msg = [
          `You can publish again in ${Math.ceil(wait / 60000)} min. Keep writing; drafts save any time.`,
        ];
      }
    }

    return res.render("addBlog", {
      user: req.user || null,
      searchQuery: req.query.search || "",
    });
  } catch (err) {
    logger.error("Error rendering addBlog:", err);
    res.redirect("/");
  }
});

// 📄 View Drafts
router.get("/drafts", async (req, res) => {
  if (!req.user) return res.redirect("/user/signin");

  try {
    const drafts = await Blog.find({
      createdBy: req.user._id,
      status: { $in: ["draft", "scheduled"] }
    }).select("-body").sort({ createdAt: -1 }).lean();

    res.render("drafts", {
      user: req.user,
      blogs: drafts,
      path: "/blog/drafts"
    });
  } catch (err) {
    logger.error("Error fetching drafts:", err);
    res.redirect("/");
  }
});

// 🔍 Semantic search — ranks posts by meaning (query embedding × post embeddings),
// with a text-search fallback. Must be defined BEFORE the "/:id" route.
// 🔎 Search: meaning + keywords + title, fused (services/ml/search.js).
router.get("/search", async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 200);
  try {
    if (!q) {
      return res.render("search", { user: req.user, query: "", results: [], mode: null, moment });
    }
    const { results, mode } = await hybridSearch(q, { limit: 20 });
    return res.render("search", { user: req.user, query: q, results, mode, moment });
  } catch (err) {
    logger.error("❌ Search error:", err);
    return res.render("search", { user: req.user, query: q, results: [], mode: null, moment });
  }
});

// Live results while typing (nav search box and the search page).
const liveSearchLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  store: makeRateLimitStore("rl:live-search:"),
  handler: (req, res) => res.status(429).json({ results: [] }),
});

router.get("/api/search", liveSearchLimiter, async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 200);
  if (q.length < 2) return res.json({ results: [] });
  try {
    // Meaning only once there's enough to mean something; while the first
    // word is still being typed, titles and keywords are what helps.
    const { results, mode } = await hybridSearch(q, { limit: 6, useMeaning: q.length >= 4 });
    const { optimizeImage } = require("../services/imageHelper");
    res.set("Cache-Control", "private, max-age=60");
    return res.json({
      mode,
      results: results.map((b) => ({
        title: b.title,
        url: `/blog/${b.slug || b._id}`,
        author: b.createdBy ? b.createdBy.fullName : null,
        image: b.coverImageURL ? optimizeImage(b.coverImageURL, { width: 96, height: 96, crop: "fill" }) : null,
        readTime: b.readTime || null,
        matchedBy: b.matchedBy,
      })),
    });
  } catch (err) {
    logger.error("❌ Live search error:", err);
    return res.status(500).json({ results: [] });
  }
});

// 🗂️ Browse shortcuts → the canonical filtered feed on "/".
//
// These four used to render "home" directly with only { user, blogs }, which threw
// because that template needs the taxonomy/featured/trending locals the "/" handler
// builds — so /blog/category/:c and /blog/tag/:t returned 500. On top of that,
// /featured and /trending were declared *after* "/:id" below, so the id route
// matched first and answered "Invalid Blog ID" (400). Nothing in the UI links here
// (it uses /?category= and /?tag= already), but redirecting keeps any external or
// bookmarked links working instead of leaving them broken.
//
// They must stay ABOVE "/:id" or "/featured" and "/trending" get captured as ids.
router.get("/featured", (req, res) => res.redirect(301, "/?category=featured"));
router.get("/trending", (req, res) => res.redirect(301, "/?category=trending"));
router.get("/category/:category", (req, res) =>
  res.redirect(301, `/?category=${encodeURIComponent(req.params.category)}`));
router.get("/tag/:tag", (req, res) =>
  res.redirect(301, `/?tag=${encodeURIComponent(req.params.tag)}`));

//  show blog
// A post is addressed by its slug ("my-post-title-a1b2c3"). Every ObjectId URL
// ever shared still resolves, via a 301 to the canonical slug below.
router.get("/:idOrSlug", async (req, res) => {
  const param = req.params.idOrSlug;
  const byId = isObjectIdParam(param);

  // Neither an ObjectId nor a well-formed slug: nothing can match, so answer 404
  // without touching the database. (This used to be a 400 "Invalid Blog ID",
  // which described an id the visitor never typed.)
  if (!byId && !isSlugParam(param)) {
    return res.status(404).render("404");
  }

  try {
    // Legacy ObjectId permalink: send it to the canonical URL before doing any
    // of the real work, so the view counter is incremented once (at the
    // destination) rather than once per hop.
    //
    // `status` is selected because a private post must not redirect: the slug
    // contains the title, so a 301 would disclose it in the Location header to
    // exactly the visitors the access check below is meant to hide it from.
    // Those fall through and are handled at the ObjectId URL as before.
    if (byId) {
      const existing = await Blog.findById(param).select("slug status").lean();
      // Published only: drafts and scheduled posts are hidden like private
      // ones now, and their slug carries the title too.
      if (existing && existing.slug && existing.status === "published") {
        return res.redirect(301, `/blog/${existing.slug}`);
      }
    }

    // The view was already counted by the middleware in index.js, which sits
    // above the page cache and so sees the anonymous reads that never reach
    // this route. This is a plain read.
    //
    // One consequence worth knowing: the number rendered here does not include
    // the reader's own view, because the count is incremented without being
    // awaited. Nobody can tell, and it is a far smaller error than counting
    // every crawler and every refresh, which is what it replaced.
    const blog = await Blog.findOne(
      byId ? { _id: param } : { slug: param }
    );

    if (!blog) {
      return res.status(404).render("error", { message: "Blog not found." });
    }

    // ⚡ Everything else needs only the post's id and its author's id, which are
    // both known now. The author's name, the comments and the author card are
    // fetched together, instead of the comments waiting for the author.
    const authorRef = blog.createdBy; // an ObjectId until the populate lands
    const commentsP = Comment.find({ blogId: blog._id })
      .populate("createdBy", "fullName profilePic")
      .lean()
      .exec(); // a real promise: a Mongoose query run twice throws
    const authorP = authorRef
      ? Promise.all([
          User.findById(authorRef).select("fullName profilePic bio followers").lean(),
          Blog.find({
            createdBy: authorRef,
            status: "published",
            _id: { $ne: blog._id },
          })
            .sort({ createdAt: -1 })
            .limit(3)
            .select("title slug coverImageURL createdAt")
            .lean(),
        ])
      : null;
    // A take on an HN Read: the read it answers, and a few other writers'
    // takes on it, for the box under the title.
    const readP = blog.basedOnRead
      ? Promise.all([
          HnRead.findOne({ _id: blog.basedOnRead, status: "ready" }).select("title url site hnId").lean(),
          Blog.find({ basedOnRead: blog.basedOnRead, status: "published", _id: { $ne: blog._id } })
            .sort({ likes: -1, createdAt: -1 })
            .limit(3)
            .select("title slug createdBy")
            .populate("createdBy", "fullName status")
            .lean(),
        ])
      : null;
    if (readP) readP.catch(() => {});
    // Keep an unawaited rejection from crashing the process; the awaits below
    // still see the error.
    commentsP.catch(() => {});
    if (authorP) authorP.catch(() => {});
    await blog.populate("createdBy", "fullName profilePic");

    // Everything downstream was written against req.params.id, which is now
    // usually a slug. Resolve it once.
    const blogId = blog._id.toString();

    // 🔒 Only published posts are public. Drafts and scheduled posts used to
    // open for anyone holding the link (only "private" was checked); now all
    // three are for their author and admins, and look missing to everyone else.
    if (blog.status !== "published") {
      let isAllowed = false;
      if (req.user) {
        if (req.user.role === "ADMIN") isAllowed = true;
        if (blog.createdBy && blog.createdBy._id.toString() === req.user._id.toString()) isAllowed = true;
      }

      if (!isAllowed) {
        return res.status(404).render("404"); // Hide existence from others
      }
    }

    // Legacy code removal:
    // blog.views += 1;
    // await blog.save();

    // Fetch comments (All comments for this blog)
    const allComments = await commentsP;

    // 🧵 Build Thread Tree
    const commentMap = {};
    const comments = []; // Top-level roots

    // Initialize Map
    allComments.forEach(c => {
      c.children = [];
      commentMap[c._id.toString()] = c;
    });

    // Link Children to Parents
    allComments.forEach(c => {
      if (c.parentId) {
        const parent = commentMap[c.parentId.toString()];
        if (parent) {
          parent.children.push(c);
        }
      } else {
        comments.push(c); // Is Root
      }
    });

    // ⚡ Sort: Author > Pinned > Newest
    const authorId = blog.createdBy ? blog.createdBy._id.toString() : null;

    // Recursive Sort Function
    const sortComments = (list) => {
      list.sort((a, b) => {
        // 1. Author (Always First)
        if (authorId) {
          const aIsAuthor = a.createdBy && a.createdBy._id.toString() === authorId;
          const bIsAuthor = b.createdBy && b.createdBy._id.toString() === authorId;

          if (aIsAuthor && !bIsAuthor) return -1;
          if (!aIsAuthor && bIsAuthor) return 1;
        }

        // 2. Pinned
        if (a.isPinned && !b.isPinned) return -1;
        if (!a.isPinned && b.isPinned) return 1;

        // 3. Newest First
        return new Date(b.createdAt) - new Date(a.createdAt);
      });

      // Recursively sort children
      list.forEach(c => {
        if (c.children.length > 0) sortComments(c.children);
      });
    };

    sortComments(comments);

    // Check if bookmarked & Track History
    //
    // req.user is already the reader's full record (middleware/authentication.js),
    // so this used to fetch the same document a second time, then save all of it
    // back -- two serial round trips before the page could render. The bookmark
    // check now reads what is already loaded, and the history is written in one
    // atomic update that the page does not wait for.
    let isBookmarked = false;
    if (req.user) {
      isBookmarked = (req.user.bookmarks || []).some((id) => String(id) === blogId);

      const viewedId = blog._id;
      User.updateOne({ _id: req.user._id }, [
        {
          $set: {
            readingHistory: {
              $slice: [
                {
                  $concatArrays: [
                    {
                      $filter: {
                        input: { $ifNull: ["$readingHistory", []] },
                        cond: { $ne: ["$$this.blogId", viewedId] },
                      },
                    },
                    [{ _id: new mongoose.Types.ObjectId(), blogId: viewedId, viewedAt: "$$NOW" }],
                  ],
                },
                -20,
              ],
            },
          },
        },
      ]).catch((histError) => logger.error("⚠️ Failed to track history:", histError));
    }

    // SEO: the author's own meta description wins; fall back to the opening of
    // the body, which is what every post got before the field existed.
    const plainText = blog.body.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
    const { shareImage, excerpt } = require("../services/imageHelper");
    const metaDescription = blog.metaDescription || excerpt(plainText);

    // The canonical URL is the slug form. index.js defaults canonicalPath to
    // req.path, which is already this value; setting it explicitly is what keeps
    // it right if the post is ever reached by some other path.
    const canonicalPath = `/blog/${blog.slug || blogId}`;

    // An absolute URL for the share panel, which exists to be copied and pasted
    // somewhere else — a relative path is useless there. Computed here rather
    // than in the view because BASE_URL is a const scoped inside
    // partials/header.ejs: EJS compiles an include as its own function, so that
    // name is not visible to views/blog.ejs.
    const shareOrigin = (
      process.env.BASE_URL ||
      process.env.RENDER_EXTERNAL_URL ||
      `${req.protocol}://${req.get("host")}`
    ).replace(/\/+$/, "");

    // 👤 The author card under the post.
    //
    // The Follow button used to live next to the byline and render only for a
    // signed-in reader, which is most of why 2,500 views produced four follows:
    // almost nobody could see it, and those who could were asked to commit
    // before they had read a word. The decision to follow happens at the end.
    let authorCard = null;
    if (blog.createdBy) {
      const [profile, more] = await authorP;

      if (profile) {
        authorCard = {
          _id: profile._id,
          fullName: profile.fullName,
          profilePic: profile.profilePic,
          bio: profile.bio || "",
          followerCount: (profile.followers || []).length,
          morePosts: more,
          isFollowing: !!(
            req.user &&
            profile.followers &&
            profile.followers.some((f) => String(f) === String(req.user._id))
          ),
          isSelf: !!(req.user && String(req.user._id) === String(profile._id)),
        };
      }
    }

    let takeOf = null;
    if (readP) {
      const [read, others] = await readP.catch(() => [null, []]);
      if (read) {
        takeOf = {
          title: read.title,
          url: read.url,
          site: read.site,
          hnUrl: `https://news.ycombinator.com/item?id=${encodeURIComponent(read.hnId)}`,
          others: others
            .filter((o) => o.createdBy && (!o.createdBy.status || o.createdBy.status === "active"))
            .map((o) => ({ title: o.title, href: `/blog/${o.slug || o._id}`, writer: o.createdBy.fullName || "A Lumina writer" })),
        };
      }
    }

    return res.render("blog", {
      takeOf,
      title: blog.title,
      metaDescription: metaDescription,
      canonicalPath,
      authorCard,
      // Set by the publish redirect; views/blog.ejs shows the share panel once.
      justPublished: req.query.published === "1",
      shareUrl: `${shareOrigin}${canonicalPath}`,
      ...(() => {
        // Link previews and search results. og:type "article" plus the article
        // tags tell Facebook, LinkedIn and Slack this is a post with an author and
        // a date; the JSON-LD tells Google the same, which is what makes a post
        // eligible for the article result with a picture and date.
        const img = shareImage(blog.coverImageURL);
        const url = `${shareOrigin}${canonicalPath}`;
        const published = blog.createdAt ? new Date(blog.createdAt).toISOString() : undefined;
        const modified = blog.updatedAt ? new Date(blog.updatedAt).toISOString() : published;
        const authorName = blog.createdBy ? blog.createdBy.fullName : undefined;
        return {
          ogType: "article",
          ogImage: img && img.url,
          ogImageWidth: img && img.width,
          ogImageHeight: img && img.height,
          metaAuthor: authorName,
          articleMeta: {
            published,
            modified,
            section: blog.category || undefined,
            tags: (blog.tags || []).filter(Boolean).slice(0, 6),
          },
          jsonLd: {
            "@context": "https://schema.org",
            "@type": "BlogPosting",
            headline: String(blog.title || "").slice(0, 110),
            description: metaDescription,
            image: img ? [img.url] : undefined,
            datePublished: published,
            dateModified: modified,
            author: authorName
              ? { "@type": "Person", name: authorName, url: `${shareOrigin}/user/profile/${blog.createdBy._id}` }
              : undefined,
            publisher: {
              "@type": "Organization",
              name: "Lumina",
              logo: { "@type": "ImageObject", url: `${shareOrigin}/apple-touch-icon.png` },
            },
            mainEntityOfPage: { "@type": "WebPage", "@id": url },
            articleSection: blog.category || undefined,
            keywords: (blog.tags || []).filter(Boolean).join(", ") || undefined,
          },
        };
      })(),
      user: req.user || null,
      blog,
      comments,
      isAuthenticated: !!req.user,
      searchQuery: "",
      moment,
      createdByName: blog.createdBy ? blog.createdBy.fullName : "Unknown User",
      createdByProfilePic: blog.createdBy ? blog.createdBy.profilePic : "https://api.dicebear.com/7.x/initials/svg?seed=Unknown",
      formattedDate: moment(blog.createdAt).fromNow(),
      isBookmarked,
      relatedBlogs: [],
    });

  } catch (err) {
    logger.error("❌ Error fetching blog:", { error: err.message, stack: err.stack });
    return res.status(500).render("error", { message: "An error occurred while fetching the blog." });
  }
});

// 🤖 AI Recommendations API
router.get("/recommendations/:id", async (req, res) => {
  try {
    // 🛡️ Handle Preview Mode (No DB ID)
    if (req.params.id === "preview-id") {
      return res.json({ blogs: [] });
    }

    const currentBlog = await Blog.findById(req.params.id).select("+embedding");

    // Fallback if no embedding
    if (!currentBlog || !currentBlog.embedding || currentBlog.embedding.length === 0) {
      const fallback = await Blog.find({ _id: { $ne: req.params.id }, status: "published" })
        .select("title slug coverImageURL category createdBy readTime views createdAt")
        .populate("createdBy", "fullName profilePic")
        .limit(3)
        .lean();
      return res.json({ blogs: fallback });
    }

    // Preferred: native Atlas Vector Search (scales with content size).
    const viaVector = await vectorSearchBlogs(currentBlog.embedding, {
      limit: 3,
      excludeIds: [req.params.id],
    });
    if (viaVector) {
      return res.json({ blogs: viaVector });
    }

    // Fallback: in-memory cosine over all embeddings.
    const allBlogs = await Blog.find({
      _id: { $ne: req.params.id },
      status: "published",
      embedding: { $exists: true, $ne: [] }
    })
      .select("title slug coverImageURL category createdBy readTime +embedding createdAt")
      .populate("createdBy", "fullName profilePic")
      .lean();

    // Calculate similarities & strip out heavy vector array before sending JSON response
    const scoredBlogs = allBlogs.map(blog => {
      const score = cosineSimilarity(currentBlog.embedding, blog.embedding);
      const { embedding, ...cleanBlog } = blog;
      return { ...cleanBlog, score };
    });

    // Sort by score desc and take top 3
    scoredBlogs.sort((a, b) => b.score - a.score);
    const recommended = scoredBlogs.slice(0, 3);

    res.json({ blogs: recommended });

  } catch (error) {
    logger.error("❌ Recommendation Error:", error);
    res.status(500).json({ error: "Failed to fetch recommendations" });
  }
});

//bookmark a blog
router.post("/bookmark/:blogId", async (req, res) => {
  const mongoose = require("mongoose");
  if (!mongoose.Types.ObjectId.isValid(req.params.blogId)) {
    return res.status(400).json({ success: false, message: "Invalid Blog ID." });
  }
  if (!req.user) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }

  try {
    const blogId = req.params.blogId;
    // One atomic update instead of loading and re-saving the whole user.
    // Try removing first; if nothing was removed, it wasn't bookmarked — add it.
    const removed = await User.updateOne(
      { _id: req.user._id, bookmarks: blogId },
      { $pull: { bookmarks: blogId } }
    );
    if (removed.modifiedCount > 0) return res.json({ success: true, bookmarked: false });

    const added = await User.updateOne({ _id: req.user._id }, { $addToSet: { bookmarks: blogId } });
    if (added.matchedCount === 0) return res.status(404).json({ success: false, message: "User not found" });
    return res.json({ success: true, bookmarked: true });
  } catch (error) {
    logger.error("❌ Bookmarking Error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// Like or Dislike a Blog Post
router.post("/like/:blogId", async (req, res) => {
  const mongoose = require("mongoose");
  if (!mongoose.Types.ObjectId.isValid(req.params.blogId)) {
    return res.status(400).json({ success: false, message: "Invalid Blog ID." });
  }
  if (!req.user) {
    if (req.headers.accept && req.headers.accept.includes("text/html")) {
      return res.redirect("/login");
    }
    return res.status(401).json({ success: false, message: "Please log in to like a blog." });
  }

  try {
    const blogId = req.params.blogId;
    const userId = req.user._id.toString();
    const opts = { new: true, projection: { likes: 1, createdBy: 1 } };
    const likedBy = { $ifNull: ["$likedBy", []] };

    // Atomic toggle on just likedBy/likes — no loading and re-saving the whole
    // post (body, tags, …), and two quick clicks can't overwrite each other.
    // `likes` is recomputed from likedBy so the count can't drift.
    let blog = await Blog.findOneAndUpdate(
      { _id: blogId, likedBy: { $ne: userId } },
      [
        { $set: { likedBy: { $concatArrays: [likedBy, [userId]] } } },
        { $set: { likes: { $size: "$likedBy" } } },
      ],
      opts
    ).lean();
    const isNewLike = !!blog;

    if (!blog) {
      blog = await Blog.findOneAndUpdate(
        { _id: blogId, likedBy: userId },
        [
          { $set: { likedBy: { $filter: { input: likedBy, cond: { $ne: ["$$this", userId] } } } } },
          { $set: { likes: { $size: "$likedBy" } } },
        ],
        opts
      ).lean();
    }
    if (!blog) return res.status(404).json({ success: false, message: "Blog not found" });

    // Answer first — the button is waiting on this — then notify the author.
    res.json({ success: true, liked: isNewLike, likes: blog.likes });

    if (isNewLike && blog.createdBy && blog.createdBy.toString() !== userId) {
      const authorId = blog.createdBy.toString();
      const message = `${req.user.fullName} liked your blog.`;
      Notification.create({
        userId: authorId,
        senderId: userId,
        message,
        type: "like",
        blogId: blog._id, // Deep Link Support
        targetUrl: `/blog/${blog._id}`, // 🎯 Deep Link
        read: false,
        createdAt: new Date(),
      })
        .then(() => {
          const io = req.app.get("io");
          if (io) io.to(`user:${authorId}`).emit("new_notification", { message });
        })
        .catch((err) => logger.error("⚠️ Like notification failed:", err.message));
    }
  } catch (error) {
    logger.error("❌ Error in liking blog:", error);
    if (!res.headersSent) res.status(500).json({ success: false, message: "Server error" });
  }
});

// Comment on a Blog
router.post("/comment/:blogId", commentLimiter, async (req, res) => {
  const COMMENT_COOLDOWN = 5 * 60 * 1000; // 5 minutes in milliseconds
  try {
    // 🔒 Require authentication before touching req.user
    if (!req.user) {
      if (wantsJson(req)) {
        return res.status(401).json({ error: "Please sign in to comment." });
      }
      req.flash("error", "Please sign in to comment.");
      return res.redirect("/user/signin");
    }

    // 🛡️ Moderation Check
    const moderation = await moderateContent(req.body.content, { userId: req.user._id, ip: req.ip });
    if (!moderation.safe) {
      if (wantsJson(req)) {
        return res.status(400).json({ error: `Comment Rejected: ${moderation.reason}` });
      }
      // Standard Form Fallback
      req.flash("error", `Comment Rejected: ${moderation.reason}`);
      return res.redirect("back");
    }

    // 🛡️ Spam / hostility risk from content + recent behaviour (services/ml/risk.js).
    const risk = await assessComment(req.user, req.body.content);
    if (risk.level === "block") {
      logDecision({ user: req.user, content: req.body.content, risk, action: "BLOCKED", ip: req.ip });
      const msg = `Comment not posted: it looks like spam or abuse (${risk.reasons.slice(0, 2).join(", ").toLowerCase()}).`;
      if (wantsJson(req)) return res.status(400).json({ error: msg });
      req.flash("error", msg);
      return res.redirect("back");
    }

    const blog = await Blog.findById(req.params.blogId);
    // Comments only on posts others can see. A draft or private post is
    // closed to everyone but its author (and admins).
    const ownsPost = blog && (String(blog.createdBy) === String(req.user._id) || req.user.role === "ADMIN");
    if (!blog || (blog.status !== "published" && !ownsPost)) {
      req.flash("error", "Blog not found.");
      return res.redirect("back");
    }

    const userId = req.user._id;

    // ✅ Check last comment time of this user
    const lastComment = await Comment.findOne({ createdBy: userId })
      .sort({ createdAt: -1 }) // Get the latest comment
      .select("createdAt");

    if (lastComment && req.user.role !== "ADMIN") {
      const timeSinceLastComment = new Date() - new Date(lastComment.createdAt);
      if (timeSinceLastComment < COMMENT_COOLDOWN) {
        req.flash("error", `Please wait ${Math.ceil((COMMENT_COOLDOWN - timeSinceLastComment) / 60000)}m before commenting again.`);
        return res.redirect(`/blog/${req.params.blogId}`);
      }
    }

    // ✅ Create the comment
    const comment = await Comment.create({
      content: req.body.content,
      blogId: req.params.blogId,
      createdBy: userId,
      createdAt: new Date(),
    });

    // Posted, but borderline: put it in front of a moderator.
    if (risk.level === "review") {
      logDecision({ user: req.user, content: req.body.content, risk, action: "FLAGGED", ip: req.ip, commentId: comment._id, blogId: blog._id });
    }

    // 💬 Notify anyone @mentioned in the comment
    notifyMentions(req.body.content, blog, req.user, req, comment._id);

    // ✅ Send Notification (if not the owner commenting)
    // ✅ Send Notification (Async/Non-blocking)
    if (blog.createdBy.toString() !== userId.toString()) {
      // We don't await this so the user response isn't delayed
      Notification.create({
        userId: blog.createdBy,
        senderId: userId,
        message: `${req.user.fullName} commented ${comment.content ? `: "${comment.content}"` : ""} on your blog.`,
        type: "comment",
        blogId: blog._id, // Deep Link Support
        targetUrl: `/blog/${blog._id}#comment-${comment._id}`, // 🎯 Deep Link
        read: false,
        createdAt: new Date(),
      }).then(() => {
        const io = req.app.get("io");
        if (io) {
          io.to(`user:${blog.createdBy}`).emit("new_notification", {
            message: `${req.user.fullName} commented on your blog.`
          });
        }
        }).catch(err => logger.error("⚠️ Notification Error:", err));

      // ...and by email, so the author hears about it without having to come
      // back and look. Not awaited, for the same reason the notification above
      // is not: the commenter is waiting on a redirect.
      notifyByEmail({
        kind: "comment",
        recipientId: blog.createdBy,
        senderId: userId,
        build: (unsubscribeUrl) => ({
          kind: "comment",
          senderName: req.user.fullName,
          postTitle: blog.title,
          comment: comment.content,
          url: `${emailBaseUrl()}/blog/${blog.slug || blog._id}#comment-${comment._id}`,
          unsubscribeUrl,
        }),
        send: sendCommentEmail,
      });
    }

    // 🔴 Real-time Update: Emit new root comment
    const io = req.app.get("io");
    if (io) {
      const populatedComment = await Comment.findById(comment._id).populate("createdBy", "fullName profilePic");

      // A new comment changes the blog page — drop its cached copy (both paths).
      pageCache.bustBlog(req.params.blogId, blog.slug);

      // Render the partial to a string
      res.render("partials/comment-thread", {
        comment: populatedComment,
        user: req.user,
        blog: blog,
        moment: require("moment")
      }, (err, html) => {
        if (!err) {
          io.to(`blog:${req.params.blogId}`).emit("new_comment", {
            html: html,
            parentId: null,
            commentId: comment._id
          });
        } else {
          logger.error("❌ EJS Render Error:", err);
        }
      });
    }

    req.flash("success", "Comment added successfully!");
    return res.redirect(`/blog/${req.params.blogId}`);
  } catch (error) {
    logger.error("❌ Error adding comment:", { error: error.message, stack: error.stack });
    req.flash("error", "Something went wrong. Try again.");
    return res.redirect("back");
  }
});

// 🗑️ Delete a Comment
router.post("/comment/delete/:commentId", async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const comment = await Comment.findById(req.params.commentId).populate("blogId");
    if (!comment) {
      req.flash("error", "Comment not found.");
      return res.redirect("back");
    }

    // Check Authorization: User must be Comment Author OR Blog Owner.
    // blogId/createdBy can be missing if the parent blog or the author's account
    // was deleted — dereferencing them unguarded threw a 500 here.
    const me = req.user._id.toString();
    const isAuthor = !!comment.createdBy && comment.createdBy.toString() === me;
    const isBlogOwner = !!(comment.blogId && comment.blogId.createdBy)
      && comment.blogId.createdBy.toString() === me;

    if (!isAuthor && !isBlogOwner && req.user.role !== "ADMIN") {
      req.flash("error", "Unauthorized to delete this comment.");
      return res.redirect("back");
    }

    // 🧠 Smart Delete: Soft delete if replies exist, Hard delete if leaf node
    const hasChildren = await Comment.exists({ parentId: req.params.commentId });

    if (hasChildren) {
      // Soft Delete: Preserve thread structure
      await Comment.findByIdAndUpdate(req.params.commentId, {
        content: "[This comment was deleted]",
        isDeleted: true
      });
      req.flash("success", "Comment deleted (thread preserved).");
    } else {
      // Hard Delete: Clean up DB
      await Comment.findByIdAndDelete(req.params.commentId);
      req.flash("success", "Comment deleted.");
    }

    return comment.blogId
      ? res.redirect(`/blog/${comment.blogId._id}`)
      : res.redirect("/");

  } catch (error) {
    logger.error("❌ Error deleting comment:", error);
    req.flash("error", "Server error.");
    return res.redirect("back");
  }
});

// 💬 Reply to Comment (Threaded)
router.post("/comment/:commentId/reply", async (req, res) => {
  try {
    if (!req.user) return res.status(401).send("Unauthorized");

    const parentComment = await Comment.findById(req.params.commentId).populate("blogId");
    if (!parentComment) return res.status(404).send("Parent comment not found");

    // 🛡️ Moderation Check
    const moderation = await moderateContent(req.body.content, { userId: req.user._id, ip: req.ip });
    if (!moderation.safe) {
      return res.status(400).json({ error: `Reply Rejected: ${moderation.reason}` });
    }

    const risk = await assessComment(req.user, req.body.content);
    if (risk.level === "block") {
      logDecision({ user: req.user, content: req.body.content, risk, action: "BLOCKED", ip: req.ip });
      return res.status(400).json({
        error: `Reply not posted: it looks like spam or abuse (${risk.reasons.slice(0, 2).join(", ").toLowerCase()}).`,
      });
    }

    // ✅ Threaded Reply: Create new Document
    const reply = await Comment.create({
      content: req.body.content,
      blogId: parentComment.blogId._id,
      createdBy: req.user._id,
      parentId: parentComment._id,
      depth: (parentComment.depth || 1) + 1,
      createdAt: new Date()
    });

    if (risk.level === "review") {
      logDecision({ user: req.user, content: req.body.content, risk, action: "FLAGGED", ip: req.ip, commentId: reply._id, blogId: parentComment.blogId._id });
    }

    // 💬 Notify anyone @mentioned in the reply
    notifyMentions(req.body.content, parentComment.blogId, req.user, req, reply._id);

    // Notify Parent Author
    if (parentComment.createdBy.toString() !== req.user._id.toString()) {
      await Notification.create({
        userId: parentComment.createdBy,
        senderId: req.user._id,
        message: `${req.user.fullName} replied: "${req.body.content}"`,
        type: "reply",
        blogId: parentComment.blogId._id, // Deep Link Support
        targetUrl: `/blog/${parentComment.blogId._id}#comment-${reply._id}`, // 🎯 Deep Link
        read: false,
      });

      const io = req.app.get("io");
      if (io) {
        io.to(`user:${parentComment.createdBy.toString()}`).emit("new_notification", {
          message: `${req.user.fullName} replied: "${req.body.content}"`
        });
      }

      notifyByEmail({
        kind: "comment",
        recipientId: parentComment.createdBy,
        senderId: req.user._id,
        build: (unsubscribeUrl) => ({
          kind: "reply",
          senderName: req.user.fullName,
          postTitle: parentComment.blogId.title,
          comment: reply.content,
          url: `${emailBaseUrl()}/blog/${parentComment.blogId.slug || parentComment.blogId._id}#comment-${reply._id}`,
          unsubscribeUrl,
        }),
        send: sendCommentEmail,
      });
    }

    // 🚀 UNIFIED RENDER: Generate HTML for both Socket & AJAX
    const populatedReply = await Comment.findById(reply._id).populate("createdBy", "fullName profilePic");

    // Render the partial to a string
    res.render("partials/comment-thread", {
      comment: populatedReply,
      user: req.user,
      blog: parentComment.blogId,
      moment: require("moment")
    }, (err, html) => {
      if (err) {
        console.error("❌ EJS Render Error:", err);
        return res.status(500).json({ success: false, error: "Render Error" });
      }

      // 🔴 1. Real-time Update (Everyone else)
      const io = req.app.get("io");
      if (io) {
        io.to(`blog:${parentComment.blogId._id}`).emit("new_comment", {
          html: html,
          parentId: parentComment._id,
          commentId: reply._id
        });
      }

      // 🟢 2. AJAX Response (The sender)
      if (wantsJson(req)) {
        return res.json({ success: true, reply: populatedReply, html: html });
      }

      // 🔵 3. Fallback Redirect (No-JS)
      req.flash("success", "Reply posted.");
      return res.redirect(`/blog/${parentComment.blogId._id}`);
    });



  } catch (error) {
    logger.error("❌ Error replying:", error);
    if (wantsJson(req)) {
      return res.status(500).json({ success: false, error: "Server Error" });
    }
    res.status(500).send("Server Error");
  }
});

// 📌 Toggle Pin Comment
router.post("/comment/:commentId/pin", async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ success: false, message: "Unauthorized" });

    const comment = await Comment.findById(req.params.commentId).populate("blogId");
    if (!comment) return res.status(404).json({ success: false, message: "Comment not found" });

    // Auth: Only Blog Author can pin
    if (!comment.blogId || !comment.blogId.createdBy) {
      return res.status(404).json({ success: false, message: "Blog not found" });
    }
    if (comment.blogId.createdBy.toString() !== req.user._id.toString()) {
      return res.status(403).json({ success: false, message: "Only author can pin" });
    }

    // Toggle logic
    const wasPinned = comment.isPinned;

    // Optional: Unpin all others if you want only 1 pinned comment? 
    // Let's stick to simple toggle for now, allowing multiple pins is fine, or UI will sort them.
    // If we want Single Pin behavior:
    if (!wasPinned) {
      await Comment.updateMany({ blogId: comment.blogId._id }, { isPinned: false });
    }

    comment.isPinned = !wasPinned;
    await comment.save();

    return res.json({ success: true, isPinned: comment.isPinned });
  } catch (error) {
    logger.error("❌ Pin Error:", error);
    res.status(500).json({ success: false });
  }
});

// 😍 Reaction to Comment
router.post("/comment/:commentId/react", async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ success: false, message: "Login required" });

    const { emoji } = req.body;
    // 🔒 Fixed: Validate emoji to prevent arbitrary data storage
    const ALLOWED_EMOJIS = ['❤️', '😂', '😮', '😢', '😡', '👍', '👎', '😲', '🤔', '🙌'];
    if (!emoji || !ALLOWED_EMOJIS.includes(emoji)) {
      return res.status(400).json({ success: false, message: "Invalid emoji reaction." });
    }
    const userId = req.user._id.toString();

    // Use lean() to get POJO and avoid Schema Validation on load
    // This allows us to handle the "corrupt" Array data without crashing
    let comment = await Comment.findById(req.params.commentId).lean();
    if (!comment) return res.status(404).json({ success: false });

    let reactions = comment.reactions || {};
    let isCorrupt = false;

    // Detect legacy/corrupt data (Array instead of Map/Object)
    if (Array.isArray(reactions) || typeof reactions !== 'object') {
      reactions = {};
      isCorrupt = true; // Flag to overwrite entire field to fix it
    }

    const currentEmoji = reactions[userId];
    let updateQuery = {};

    if (currentEmoji === emoji) {
      // Toggle OFF
      delete reactions[userId]; // Update local for counts
      if (isCorrupt) {
        updateQuery = { $set: { reactions: reactions } }; // Overwrite/Reset to valid object
      } else {
        updateQuery = { $unset: { [`reactions.${userId}`]: 1 } };
      }
    } else {
      // Toggle ON / Switch
      reactions[userId] = emoji; // Update local for counts
      if (isCorrupt) {
        updateQuery = { $set: { reactions: reactions } }; // Overwrite/Reset to valid object
      } else {
        updateQuery = { $set: { [`reactions.${userId}`]: emoji } };
      }
    }

    // Perform atomic update (bypasses schema validation)
    await Comment.updateOne({ _id: req.params.commentId }, updateQuery);

    // Calculate new counts
    const reactionCounts = {};
    Object.values(reactions).forEach((e) => {
      reactionCounts[e] = (reactionCounts[e] || 0) + 1;
    });

    return res.json({ success: true, reactionCounts });

  } catch (error) {
    logger.error("❌ Reaction Error:", error);
    res.status(500).json({ success: false });
  }
});

// ✏️ Edit Blog Page (GET)
router.get("/edit/:id", async (req, res) => {
  try {
    if (!req.user) return res.redirect("/user/signin");

    const blog = await Blog.findById(req.params.id);
    if (!blog) {
      req.flash("error", "Blog not found.");
      return res.redirect("/");
    }

    // Check Ownership or Admin Role
    if (blog.createdBy.toString() !== req.user._id.toString() && req.user.role !== "ADMIN") {
      req.flash("error", "Unauthorized to edit this blog.");
      return res.redirect(`/blog/${blog._id}`);
    }

    return res.render("editBlog", {
      user: req.user,
      blog: blog,
      searchQuery: req.query.search || "",
    });
  } catch (error) {
    logger.error("❌ Error fetching blog for edit:", error);
    res.redirect("/");
  }
});

// 🕘 Version history + autosave for the editor.
//
// Autosave never changes the post: it only records a version. That keeps a
// published post's live text unchanged until the author presses Update, and
// keeps the edit cooldown (which reads blog.updatedAt) out of the way.
const revisions = require("../services/revisions");
const BlogRevision = require("../models/blogRevision");

async function editableBlog(req, res) {
  if (!req.user) { res.status(401).json({ success: false, message: "Sign in to edit." }); return null; }
  if (!isObjectIdParam(req.params.id)) { res.status(404).json({ success: false }); return null; }
  const blog = await Blog.findById(req.params.id).select("title body createdBy status updatedAt").lean();
  if (!blog) { res.status(404).json({ success: false, message: "Post not found." }); return null; }
  if (String(blog.createdBy) !== String(req.user._id) && req.user.role !== "ADMIN") {
    res.status(403).json({ success: false, message: "Not your post." });
    return null;
  }
  return blog;
}

router.post("/edit/:id/autosave", async (req, res) => {
  try {
    const blog = await editableBlog(req, res);
    if (!blog) return;
    const { title, body } = req.body || {};
    if (typeof body !== "string" || typeof title !== "string") {
      return res.status(400).json({ success: false, message: "Nothing to save." });
    }
    const kind = req.body.kind === "restore" ? "restore" : "autosave";
    const { revision, unchanged } = await revisions.record({ blog, authorId: req.user._id, title, body, kind });
    res.json({ success: true, unchanged: !!unchanged, revision: revisions.summary(revision) });
  } catch (err) {
    logger.error("❌ Autosave error:", err);
    res.status(500).json({ success: false, message: "Autosave failed." });
  }
});

router.get("/edit/:id/revisions", async (req, res) => {
  try {
    const blog = await editableBlog(req, res);
    if (!blog) return;
    const list = await BlogRevision.find({ blogId: blog._id })
      .sort({ updatedAt: -1 })
      .limit(BlogRevision.MAX_REVISIONS)
      .select("kind title wordCount updatedAt")
      .lean();
    res.json({ success: true, savedAt: blog.updatedAt, revisions: list.map(revisions.summary) });
  } catch (err) {
    logger.error("❌ Revisions list error:", err);
    res.status(500).json({ success: false });
  }
});

router.get("/edit/:id/revisions/:revId", async (req, res) => {
  try {
    const blog = await editableBlog(req, res);
    if (!blog) return;
    if (!isObjectIdParam(req.params.revId)) return res.status(404).json({ success: false });
    const r = await BlogRevision.findOne({ _id: req.params.revId, blogId: blog._id }).lean();
    if (!r) return res.status(404).json({ success: false, message: "Version not found." });
    res.json({ success: true, revision: { ...revisions.summary(r), body: r.body } });
  } catch (err) {
    logger.error("❌ Revision fetch error:", err);
    res.status(500).json({ success: false });
  }
});

// ✏️ Edit Blog Action (POST)
router.post("/edit/:id", upload.single("coverImage"), async (req, res) => {
  // Set when this edit takes a draft live, so the author lands on the share
  // screen rather than silently back on the post.
  let wentLive = false;
  try {
    if (!req.user) return res.status(401).send("Unauthorized");

    const { title, body, category, tags } = req.body;
    const blog = await Blog.findById(req.params.id);

    if (!blog) return res.status(404).send("Blog not found");
    // The post as it was, for version history's "original" entry.
    const beforeEdit = { _id: blog._id, title: blog.title, body: blog.body };
    // Check Ownership or Admin Role
    if (blog.createdBy.toString() !== req.user._id.toString() && req.user.role !== "ADMIN") {
      return res.status(403).send("Unauthorized");
    }

    // Rate Limiting (Cooldown) - 2 Minutes
    // Exempt Admins
    if (req.user.role !== "ADMIN") {
      const EDIT_COOLDOWN = 2 * 60 * 1000; // 2 minutes
      const lastUpdate = new Date(blog.updatedAt).getTime();
      const timeSinceUpdate = Date.now() - lastUpdate;

      if (timeSinceUpdate < EDIT_COOLDOWN) {
        const remainingSeconds = Math.ceil((EDIT_COOLDOWN - timeSinceUpdate) / 1000);
        req.flash("error", `Please wait ${remainingSeconds} seconds before updating again.`);
        return res.redirect(`/blog/edit/${req.params.id}`);
      }
    }

    // 🧼 Sanitise first, so the word count below measures the text that will
    // actually be stored rather than whatever markup was posted.
    const cleanBody = sanitizePostBody(body || "");

    // Validation: 50 Word Minimum
    const textBody = cleanBody.replace(/<[^>]*>/g, '').trim();
    const wordCount = textBody.split(/\s+/).filter(word => word.length > 0).length;

    if (wordCount < 50) {
      req.flash("error", `Too short! Please write at least 50 words (currently ${wordCount}).`);
      return res.redirect(`/blog/edit/${req.params.id}`);
    }

    // Update Fields
    blog.title = title;
    blog.body = cleanBody;
    blog.category = category;
    // Editing the title deliberately does NOT re-slug the post: the old URL is
    // the one people have already shared. Only the description is rewritable.
    if (typeof req.body.metaDescription === "string") {
      blog.metaDescription = req.body.metaDescription;
    }

    if (tags) {
      // One canonical spelling per tag, matching the site's existing ones.
      blog.tags = cleanTags(tags.split(","), { vocabulary: (await getTaxonomy()).tags });
    }

    // Update the cover if a new file was uploaded or a different link given.
    if (req.file) {
      blog.coverImageURL = uploadedCoverUrl(req.file);
    } else if (req.body.aiCoverURL) {
      try {
        blog.coverImageURL = await resolveCoverUrl(req.body.aiCoverURL, blog.coverImageURL);
      } catch (err) {
        if (!err.publicMessage) throw err;
        req.flash("error", `Cover image: ${err.publicMessage}`);
        return res.redirect(`/blog/edit/${req.params.id}`);
      }
    }

    // ✅ Handle Status Update (Draft <-> Published)
    if (req.body.action === "draft") {
      blog.status = "draft";
    } else if (req.body.action === "publish") {
      // If transitioning from Draft -> Published, treat as new post (bump date & notify)
      if (blog.status === "draft") {
        blog.status = "published";
        blog.createdAt = new Date(); // Bump to top of feed
        // A draft going live is a publish like any other, so it gets the same
        // share prompt as POST / does.
        wentLive = true;
        // The fan-out itself is enqueued after the save below, not here: this
        // used to notify every follower before blog.save() had run, so a save
        // that failed left them with a notification pointing at a post that
        // never went live. It also did the insertMany on the request path,
        // which is the exact thing the fanout job exists to keep off it.
      } else {
        // Just ensure it's published (if it was already published, no change)
        blog.status = "published";
      }
    }

    // Generate new embedding in background (Fire-and-forget)
    // We do NOT await this, so the user gets a faster response.
    generateEmbedding(`${title} ${textBody}`).then(async (embedding) => {
      if (embedding.length > 0) {
        const { nearestTopicId } = require("../services/ml/topics");
        const topic = await nearestTopicId(embedding).catch(() => null);
        await Blog.findByIdAndUpdate(blog._id, {
          embedding,
          embeddingModel: EMBEDDING_MODEL_ID,
          ...(topic ? { topic } : {}),
        });

      }
    }).catch(err => {
      logger.error("⚠️ Background Embedding Error:", err);
    });

    // Save initial blog immediately
    await blog.save();
    markEditorSaved(res, `edit-blog-${blog._id}`);

    // Version history: what was just saved. Not awaited — history must never
    // hold up or fail a save.
    revisions
      .record({ blog: beforeEdit, authorId: req.user._id, title: blog.title, body: blog.body, kind: "saved" })
      .catch((err) => logger.error("⚠️ Saving revision failed:", err.message));

    // Edited content is cached under its page (and may show on the landing) — drop both.
    pageCache.bustBlog(blog._id.toString(), blog.slug);
    bustUnlocks(blog.createdBy); // posts/drafts changed: re-check unlocks now

    if (wentLive) {
      // Only now that the post is actually saved and live. Same job, and so the
      // same follower emails, as a post published from the editor in one go.
      enqueue("fanout", {
        authorId: req.user._id.toString(),
        blogId: blog._id.toString(),
        title,
        fromDraft: true,
      });
      return res.redirect(`/blog/${blog.slug || blog._id}?published=1`);
    }

    req.flash("success", "Blog updated successfully!");
    return res.redirect(`/blog/${blog.slug || blog._id}`);

  } catch (error) {
    logger.error("❌ Error updating blog:", error);
    req.flash("error", "Failed to update blog. Please try again.");
    return res.redirect(`/blog/edit/${req.params.id}`);
  }
});

// Publish a draft (or a scheduled post) straight from the drafts list.
//
// Before this existed the only way to take a draft live was to open the editor
// and submit the whole form again, which also meant clearing the editor's
// 2-minute edit cooldown -- so a draft saved a moment ago could not be
// published at all. This route touches nothing but the status, so it needs no
// cooldown, and it goes through the same save -> cache-bust -> fanout sequence
// as the editor's publish button so followers are notified exactly once.
router.post("/publish/:id", async (req, res) => {
  const wantJson = wantsJson(req);
  const fail = (code, message) => {
    if (wantJson) return res.status(code).json({ success: false, message });
    req.flash("error", message);
    return res.redirect("/blog/drafts");
  };
  try {
    if (!req.user) return fail(401, "Please sign in first.");
    if (!isObjectIdParam(req.params.id)) return fail(404, "Post not found.");

    const blog = await Blog.findById(req.params.id);
    if (!blog) return fail(404, "Post not found.");
    if (blog.createdBy.toString() !== req.user._id.toString() && req.user.role !== "ADMIN") {
      return fail(403, "That isn't your post.");
    }
    // Already live: nothing to do, and re-running the fan-out would email
    // followers about the same post twice.
    if (blog.status === "published") {
      if (wantJson) return res.json({ success: true, url: `/blog/${blog.slug || blog._id}` });
      return res.redirect(`/blog/${blog.slug || blog._id}`);
    }
    if (blog.status !== "draft" && blog.status !== "scheduled") {
      return fail(400, "Only a draft can be published.");
    }

    blog.status = "published";
    blog.createdAt = new Date(); // Bump to the top of the feed, as the editor does.
    blog.publishAt = undefined;  // It is live now; the scheduler has nothing left to do.
    await blog.save();

    pageCache.bustBlog(blog._id.toString(), blog.slug);
    bustUnlocks(blog.createdBy); // posts/drafts changed: re-check unlocks now

    // Only after the save: a failed write must not leave followers with a
    // notification pointing at a post that never went live.
    enqueue("fanout", {
      authorId: blog.createdBy.toString(),
      blogId: blog._id.toString(),
      title: blog.title,
      fromDraft: true,
    });

    const url = `/blog/${blog.slug || blog._id}?published=1`;
    if (wantJson) return res.json({ success: true, url });
    return res.redirect(url);
  } catch (err) {
    logger.error("\u274c Error publishing draft:", err);
    return fail(500, "Couldn't publish that draft. Please try again.");
  }
});

// Delete a Blog Post
router.post("/delete/:blogId", async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const blog = await Blog.findById(req.params.blogId);
    if (!blog) {
      return res.status(404).json({ success: false, message: "Blog not found" });
    }

    // 🔒 Fixed: Allow admins to also delete blogs
    if (blog.createdBy.toString() !== req.user._id.toString() && req.user.role !== "ADMIN") {
      return res.status(403).json({ success: false, message: "Unauthorized" });
    }

    await blog.deleteOne();
    pageCache.bustBlog(req.params.blogId, blog.slug);
    return res.redirect("/");
  } catch (error) {
    logger.error("❌ Error deleting blog:", error);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// 🖼️ Inline editor images.
//
// Without this, Quill falls back to its default behaviour and embeds a pasted or
// inserted image as a base64 data URI inside the post HTML, which is then stored
// in the `body` string. A handful of screenshots can push a document towards
// MongoDB's 16MB ceiling, and every reader re-downloads the whole payload on each
// view because it cannot be cached separately. The cover image already goes to
// Cloudinary; this gives body images the same treatment.
//
// The CSRF token arrives in the x-csrf-token header rather than the form body:
// this is multipart, and the global CSRF check runs before multer has parsed it.
// multer reports a rejected file (wrong type, over 5MB) by calling next(err),
// which lands in the global error middleware and renders an HTML error page.
// This endpoint is called by fetch and its caller parses JSON, so an HTML 500
// reaches the writer as a generic failure with no reason. Convert to JSON here.
// Sign-in is checked BEFORE multer runs. Checked after (as it used to be), an
// anonymous request had already streamed its file to Cloudinary by the time
// it was turned away -- free hosting for anyone who found the URL.
const requireUploader = (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: "Please sign in to upload." });
  next();
};

const jsonUploadErrors = (middleware, tooLarge) => (req, res, next) =>
  middleware(req, res, (err) => {
    if (!err) return next();
    const message =
      err.code === "LIMIT_FILE_SIZE" ? tooLarge : err.message || "That file could not be accepted.";
    return res.status(400).json({ error: message });
  });

const acceptEditorImage = jsonUploadErrors(upload.single("image"), "That image is larger than the 5MB limit.");

router.post("/editor-image", requireUploader, acceptEditorImage, async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No image was received." });
  }
  // The storage engine returns Cloudinary's secure URL as `path`, already
  // resized to 1200px wide and format/quality-optimised by the upload preset.
  return res.json({ url: req.file.path });
});

// 🎬 A video inside a post. Same shape as /editor-image.
//
// The URL handed back always ends in .mp4 and the poster in .jpg: Cloudinary
// converts on delivery based on the extension, so a .mov from an iPhone plays
// everywhere and the poster frame needs no second upload.
const acceptEditorVideo = jsonUploadErrors(videoUpload.single("video"), "That video is larger than the 50MB limit.");

function videoUrls(secureUrl) {
  const base = String(secureUrl || "").replace(/\.[a-z0-9]+$/i, "");
  return { url: `${base}.mp4`, poster: `${base}.jpg` };
}

router.post("/editor-video", requireUploader, acceptEditorVideo, async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No video was received." });
  }
  return res.json(videoUrls(req.file.path));
});

// 🖼️ Pictures from elsewhere, and generated covers. Both end up on our
// Cloudinary before the editor shows them, so what the writer sees while
// writing is exactly what gets published (services/coverImages.js).
const perUser = (prefix, windowMs, max, message) =>
  rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => String(req.user ? req.user._id : req.ip),
    validate: false,
    store: makeRateLimitStore(prefix),
    handler: (req, res) => res.status(429).json({ error: message }),
  });

const importLimiter = perUser("rl:img-import:", 60 * 60 * 1000, 40,
  "You've copied a lot of images this hour. Upload the file instead, or try again later.");
const coverGenLimiter = perUser("rl:cover-gen:", 60 * 60 * 1000, 15,
  "That's the limit for generated covers this hour. Upload a picture, or try again later.");
const autosaveLimiter = perUser("rl:autosave:", 60 * 60 * 1000, 240,
  "Autosave is paused for a bit. Your text is still kept in this browser.");

const coverFailure = (res, err) => {
  if (!err.publicMessage) {
    logger.error("Cover image error:", err);
    return res.status(500).json({ error: "Something went wrong with that image. Try again." });
  }
  if (err.retryAfter) res.set("Retry-After", String(err.retryAfter));
  return res.status(err.status || 400).json({ error: err.publicMessage, retryAfter: err.retryAfter });
};

// { url } -> { url } on our Cloudinary. Covers from a link or GIF search, and
// "Image from link" inside a post.
router.post("/import-image", requireUploader, importLimiter, async (req, res) => {
  try {
    const url = await coverImages.importImage(req.body && req.body.url);
    return res.json({ url });
  } catch (err) {
    return coverFailure(res, err);
  }
});

// { title, tone } -> { url } of a generated cover, already stored. When the
// generator is busy this is a 503 with retryAfter, never a placeholder image.
router.post("/cover/generate", requireUploader, coverGenLimiter, async (req, res) => {
  try {
    const { title, tone } = req.body || {};
    const url = await coverImages.generateCover({ title, tone });
    return res.json({ url });
  } catch (err) {
    return coverFailure(res, err);
  }
});

// 💾 Server autosave for a post that doesn't exist yet. The editor sends the
// form every so often; the first call makes a draft, later ones update it
// (the editor keeps the id in a hidden draftId field, which Publish sends too,
// so publishing turns this draft into the post). Existing posts autosave
// through version history instead (routes/revisions + revisions.js).
const AUTOSAVE_LIMITS = { title: 300, body: 500000, metaDescription: 500, tags: 500, category: 80 };

router.post("/autosave-draft", requireUploader, autosaveLimiter, async (req, res) => {
  try {
    const data = req.body || {};
    const text = (k) => (typeof data[k] === "string" ? data[k].slice(0, AUTOSAVE_LIMITS[k]) : "");
    const title = text("title").trim();
    const body = sanitizePostBody(text("body")).trim();
    const plain = body.replace(/<[^>]*>/g, "").trim();
    if (!title && !plain) return res.status(400).json({ error: "Nothing to save yet." });

    let draft = null;
    if (data.draftId) {
      if (!isObjectIdParam(String(data.draftId))) return res.status(404).json({ error: "Draft not found." });
      draft = await Blog.findOne({ _id: data.draftId, createdBy: req.user._id });
      // Published (or deleted) since: the editor should start a new draft.
      if (!draft || draft.status !== "draft") return res.status(404).json({ error: "Draft not found." });
    }

    const fields = {
      title: title || "Untitled draft",
      body: body || "<p></p>",
      category: text("category") || undefined,
      metaDescription: text("metaDescription"),
      tags: text("tags")
        ? cleanTags(text("tags").split(","), { vocabulary: (await getTaxonomy()).tags })
        : [],
    };
    // Only a cover that is already ours is kept here; anything else is
    // imported when the post is saved or published.
    const cover = typeof data.aiCoverURL === "string" ? data.aiCoverURL.trim() : "";
    if (!cover || coverImages.isOwnImage(cover)) fields.coverImageURL = cover;

    if (draft) {
      Object.assign(draft, fields);
      await draft.save();
    } else {
      draft = await Blog.create({ ...fields, createdBy: req.user._id, status: "draft", embedding: [] });
      bustUnlocks(req.user._id);
    }
    return res.json({ id: String(draft._id), savedAt: new Date().toISOString() });
  } catch (err) {
    logger.error("Autosave draft failed:", err);
    return res.status(500).json({ error: "Couldn't save to your drafts just now. Your text is still kept in this browser." });
  }
});

// 📝 Create a Blog
router.post("/", blogLimiter, upload.single("coverImage"), async (req, res) => {
  // Every way this can fail sends the writer back to the editor with a
  // message. Their text is safe: the editor keeps its local copy until a
  // response says the post was stored (markEditorSaved), and the server copy
  // made by autosave (POST /blog/autosave-draft) is updated in place below.
  const backToEditor = (message) => {
    req.flash("error", message);
    return res.redirect("/blog/add-new");
  };
  try {
    // 🔒 Auth check FIRST before any AI/processing happens
    if (!req.user) {
      return res.status(401).send("Unauthorized: Please log in first.");
    }

    const { title, body, category, tags, aiCoverURL, metaDescription } = req.body;
    const isDraft = req.body.action === "draft";

    // The server copy autosave has been keeping, if there is one. Publishing
    // or saving turns that draft into the post instead of making a second one.
    let draft = null;
    if (req.body.draftId && isObjectIdParam(String(req.body.draftId))) {
      draft = await Blog.findOne({ _id: req.body.draftId, createdBy: req.user._id, status: "draft" });
    }

    // 🛡️ Moderation Check (after auth to prevent free AI abuse)
    // We combine Title + Body + Tags to check the full context
    const fullContent = `${title} ${body} ${tags}`;
    const moderation = await moderateContent(fullContent, { userId: req.user._id, ip: req.ip });
    if (!moderation.safe) {
      return backToEditor(`This can't be posted as it is: ${moderation.reason}. Edit it and try again.`);
    }

    // Cooldown applies only to publishing/scheduling, and only published or
    // scheduled posts count: saving drafts is unlimited.
    if (req.user.role !== "ADMIN" && !isDraft) {
      const lastPost = await Blog.findOne({ createdBy: req.user._id, status: { $ne: "draft" } })
        .sort({ createdAt: -1 })
        .select("createdAt");
      const wait = lastPost ? PUBLISH_COOLDOWN - (Date.now() - new Date(lastPost.createdAt).getTime()) : 0;
      if (wait > 0) {
        return backToEditor(`You can publish again in ${Math.ceil(wait / 60000)} min. Save this as a draft for now.`);
      }
    }

    const tagArray = tags
      ? cleanTags(tags.split(","), { vocabulary: (await getTaxonomy()).tags })
      : [];
    // 🧼 Sanitise before any validation runs: a body that is nothing but a
    // <script> must read as empty, not as content.
    let finalBody = sanitizePostBody(body || "").trim();

    // Drafts are intentionally lenient: a title + some content is enough, so you
    // can save unfinished work. Cover/category/tags/length are only enforced when
    // actually publishing or scheduling.
    if (isDraft) {
      if (!title || !title.trim()) return backToEditor("Give your draft a title before saving.");
      if (!finalBody) finalBody = "<p></p>"; // body is required by the schema
    } else {
      if (!title || !category) return backToEditor("Add a title and pick a category before publishing.");
      if (tagArray.length === 0) return backToEditor("Add at least one tag so readers can find your story.");
      if (!req.file && !aiCoverURL) return backToEditor("Add a cover image before publishing.");
      if (!finalBody) return backToEditor("Your story needs some content before publishing.");

      // Validation: 50 Word Minimum
      const textBody = finalBody.replace(/<[^>]*>/g, '').trim();
      const wordCount = textBody.split(/\s+/).filter(word => word.length > 0).length;
      if (wordCount < 50) {
        return backToEditor(`Story too short! Please write at least 50 words (currently ${wordCount}).`);
      }
    }

    // 🗓️ Scheduling: a future publishAt (on a publish action) schedules the post.
    let scheduledAt = null;
    if (!isDraft && req.body.publishAt) {
      const when = new Date(req.body.publishAt);
      if (!isNaN(when) && when.getTime() > Date.now()) scheduledAt = when;
    }
    const blogStatus = isDraft ? "draft" : (scheduledAt ? "scheduled" : "published");

    let finalCoverImageURL = "";
    if (req.file) {
      finalCoverImageURL = uploadedCoverUrl(req.file);
    } else if (aiCoverURL) {
      try {
        finalCoverImageURL = await resolveCoverUrl(aiCoverURL, draft && draft.coverImageURL);
      } catch (err) {
        if (!err.publicMessage) throw err;
        return backToEditor(`Cover image: ${err.publicMessage}`);
      }
    }

    const fields = {
      title,
      body: finalBody,
      category,
      tags: tagArray,
      coverImageURL: finalCoverImageURL,
      status: blogStatus,
      publishAt: scheduledAt,
      metaDescription: metaDescription || "",
    };
    let blog;
    if (draft) {
      Object.assign(draft, fields);
      // Never public until now, so its address can follow the final title,
      // and it goes to the top of the feed like any new post.
      if (!isDraft) {
        draft.slug = buildSlug(title, draft._id);
        draft.createdAt = new Date();
      }
      blog = await draft.save();
    } else {
      blog = await Blog.create({
        ...fields,
        createdBy: req.user._id,
        createdAt: new Date(),
        embedding: [], // Will be populated in background
      });
    }
    markEditorSaved(res, "new-blog");

    // A new post changes the landing feed — drop the cached landing page.
    // Both keys: the post is reachable at its slug and at its ObjectId.
    pageCache.bustBlog(blog._id.toString(), blog.slug);
    bustUnlocks(blog.createdBy); // posts/drafts changed: re-check unlocks now

    // ⚡ Phase-4: embedding generation runs as a background job (off the request
    // path, retried, rate-limit-friendly) instead of a fire-and-forget promise.
    const fullText = `${title} ${finalBody.replace(/<[^>]*>/g, '')}`;
    enqueue("embed", { blogId: blog._id.toString(), text: fullText });

    // ✅ Notification fan-out (self + followers) runs as a background job so a
    // popular author's publish doesn't block the request on a huge insertMany.
    if (blogStatus === "published") {
      enqueue("fanout", { authorId: req.user._id.toString(), blogId: blog._id.toString(), title });
    } else if (blogStatus === "scheduled") {
      req.flash("success", `🗓️ Scheduled — this post will publish on ${scheduledAt.toLocaleString()}.`);
      return res.redirect("/blog/drafts");
    } else {
      req.flash("success", "Draft saved successfully!");
      return res.redirect("/blog/drafts");
    }

    // ?published=1 makes views/blog.ejs open the share panel once. Publishing
    // used to drop the author on their post with a toast and no prompt to share
    // it, which is the single moment they are most likely to.
    return res.redirect(`/blog/${blog.slug || blog._id}?published=1`);

  } catch (error) {
    logger.error("❌ Error creating blog:", error);
    return backToEditor("We couldn't post your story just now. Your text is still here; try again in a moment.");
  }
});

// ⚡ Local API: Get Paginated Blogs (Infinite Scroll)
const feedCache = new Map();
const CACHE_TTL = 30 * 1000; // 30 Seconds
// Bound the map. The key is page+category, so a crawler walking deep pages or
// probing categories could otherwise grow it without limit for the process's life.
const FEED_CACHE_MAX = 200;
const { getTaxonomy, buildFeedQuery, FEED_PAGE_SIZE } = require("../services/taxonomy");

// 💬 @mention autocomplete: the people a commenter can mention on this post —
// its author and everyone who has commented — which is exactly the set
// notifyMentions() matches against. `handle` is what gets inserted.
router.get("/api/mentions/:blogId", async (req, res) => {
  if (!req.user) return res.status(401).json({ people: [] });
  if (!isObjectIdParam(req.params.blogId)) return res.status(400).json({ people: [] });
  try {
    const blog = await Blog.findById(req.params.blogId).select("createdBy").lean();
    if (!blog) return res.status(404).json({ people: [] });
    const commenterIds = await Comment.distinct("createdBy", { blogId: blog._id });
    const ids = [...new Set([String(blog.createdBy), ...commenterIds.map(String)])]
      .filter((id) => id !== String(req.user._id));
    const people = await User.find({ _id: { $in: ids } })
      .select("fullName profilePic")
      .limit(200)
      .lean();
    res.json({
      people: people
        .filter((p) => p.fullName)
        .map((p) => ({
          name: p.fullName,
          handle: p.fullName.replace(/[^a-zA-Z0-9_]/g, ""),
          avatar: p.profilePic || "/images/default-user.png",
          isAuthor: String(p._id) === String(blog.createdBy),
        }))
        .filter((p) => p.handle),
    });
  } catch (err) {
    logger.error("❌ Mention list error:", err);
    res.status(500).json({ people: [] });
  }
});

router.get("/api/feed", async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const categoryFilterRaw = String(req.query.category || "all").trim();
    const tagFilterRaw = String(req.query.tag || "").trim();

    // 🛑 Check Cache First. The tag is part of the key -- it used to be ignored
    // entirely, so a tag request was served the unfiltered feed.
    // The "following" feed is different for every reader, so it is never
    // cached (the shared cache key has no user in it) and needs a sign-in.
    const isFollowingFeed = categoryFilterRaw.toLowerCase() === "following";
    if (isFollowingFeed && !req.user) {
      return res.status(401).json({ blogs: [], hasMore: false, message: "Sign in to see who you follow." });
    }
    const cacheKey = `${page}-${categoryFilterRaw}-${tagFilterRaw}`;
    const cachedData = isFollowingFeed ? null : feedCache.get(cacheKey);

    if (cachedData && (Date.now() - cachedData.timestamp < CACHE_TTL)) {
      return res.json(cachedData.data);
    }

    // Same page size as the server-rendered first page, so infinite scroll does
    // not re-request rows the server already sent.
    const limit = FEED_PAGE_SIZE;
    const skip = (page - 1) * limit;

    // Same filter builder the server-rendered feed uses, so a chip click and a
    // full page load of the same URL return the same posts in the same order.
    const taxonomy = await getTaxonomy();
    const { filter: query, sort } = buildFeedQuery({
      taxonomy,
      category: categoryFilterRaw,
      tag: tagFilterRaw,
      following: isFollowingFeed ? (req.user.following || []) : undefined,
    });

    // 🏎️ Optimized Query: Added .select() to exclude body
    const blogs = await Blog.find(query)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .select("title slug coverImageURL category views createdAt createdBy tags featured readTime")
      .populate("createdBy", "fullName profilePic");

    const { optimizeImage } = require('../services/imageHelper');

    const responseData = {
      blogs: blogs.map(blog => {
        const bObj = blog.toObject();
        // Optimize Images
        if (bObj.coverImageURL) {
          bObj.coverImageURL = optimizeImage(bObj.coverImageURL, { width: 600, crop: 'fill' });
        }
        if (bObj.createdBy && bObj.createdBy.profilePic) {
          bObj.createdBy.profilePic = optimizeImage(bObj.createdBy.profilePic, { width: 48, crop: 'fill' });
        }

        return {
          ...bObj,
          // readTime is now pre-calculated in the model
          readTime: bObj.readTime || 0 
        };
      }),
      hasMore: blogs.length === limit
    };

    // 📝 Save to Cache
    if (!isFollowingFeed) {
      if (feedCache.size >= FEED_CACHE_MAX) feedCache.clear(); // simple bound; the TTL does the real work
      feedCache.set(cacheKey, {
        data: responseData,
        timestamp: Date.now()
      });
    }

    res.json(responseData);
  } catch (error) {
    logger.error("❌ API Feed Error:", error);
    res.status(500).json({ error: "Failed to fetch feed" });
  }
});

// 🎞️ GIPHY Proxy Endpoint
router.get("/api/giphy", async (req, res) => {
  try {
    const { q } = req.query;
    const apiKey = process.env.GIPHY_API_KEY;

    if (!apiKey) {
      return res.status(500).json({ error: "GIPHY API Key missing on server" });
    }

    if (!q) {
      return res.status(400).json({ error: "Query required" });
    }

    const response = await axios.get(`https://api.giphy.com/v1/gifs/search`, {
      params: {
        api_key: apiKey,
        q: q,
        limit: 10,
        rating: 'g'
      }
    });

    res.json(response.data);
  } catch (error) {
    logger.error("❌ GIPHY Proxy Error:", error.message);
    if (error.response) {
      // Pass through GIPHY error message if available
      const giphyMsg = error.response.data?.meta?.msg || error.response.data?.message;
      return res.status(error.response.status).json({ error: giphyMsg || "GIPHY API Error" });
    }
    res.status(500).json({ error: "Failed to connect to GIPHY" });
  }
});

module.exports = router;