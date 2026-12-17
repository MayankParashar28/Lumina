const { Router } = require("express");
const mongoose = require("mongoose"); // ✅ Import mongoose
const Notification = require("../models/Notification");
const router = Router();
const jwt = require("jsonwebtoken");
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");
const { sendVerificationEmail, sendFollowEmail } = require("../services/emailService");
const { notifyByEmail, baseUrl: emailBaseUrl } = require("../services/notifyEmail");
const { hashPassword } = require("../services/password");
const passport = require("passport");
const { googleEnabled } = require("../services/passport");
const logger = require("../services/logger"); // Structured Logging
const { wantsJson } = require("../utils/http");
// Shared rate-limit counters across instances (Redis when enabled, else memory).
const { makeRateLimitStore } = require("../services/redis");

// Express 4 does not catch a rejected promise returned by a route handler: the
// rejection surfaces as an unhandled rejection and no response is ever written,
// so the browser just spins until the platform's proxy gives up. Wrapping the
// handler hands the error to the global error middleware instead, which renders
// the error page.
const asyncRoute = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

// Rate limit for authentication
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // Limit each IP to 10 requests per window
  message: "Too many login attempts from this IP, please try again after 15 minutes",
  standardHeaders: true,
  legacyHeaders: false,
  store: makeRateLimitStore("rl:auth:"),
});

// Rate limit for sending emails (Forgot Password)
const emailLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5, // Limit each IP to 5 requests per window
  message: "Too many emails sent from this IP, please try again after an hour",
  standardHeaders: true,
  legacyHeaders: false,
  store: makeRateLimitStore("rl:email:"),
});

// Rate limit for verification tokens (Verify Email, Reset Password)
const verifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // Limit each IP to 10 requests per window
  message: "Too many verification attempts, please try again later",
  standardHeaders: true,
  legacyHeaders: false,
  store: makeRateLimitStore("rl:verify:"),
});




const User = require("../models/user");
const Blog = require("../models/blog");
const Comment = require("../models/comment");
const redirectIfAuthenticated = require("../middleware/redirectIfAuthenticated");

// 🍪 One definition for the auth cookie, so every sign-in path (password, Google,
// email verification) agrees. `sameSite: "lax"` is deliberate: "strict" drops the
// cookie on inbound links from email or social, which makes users look logged out.
// maxAge matches the 7-day JWT lifetime rather than expiring the cookie first.
const AUTH_COOKIE = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax",
  path: "/",
  maxAge: 7 * 86400 * 1000,
};
// ... (imports are handled, just updating the relevant chunks below)

// view other user profile
router.get("/profile/:userId", async (req, res) => {
  try {
    const { userId } = req.params;

    // A writer who does not exist (a wrong link, or a deleted account whose
    // posts are still up) gets a real 404, so search engines drop the URL
    // instead of following a redirect to the home page.
    const notFound = () => res.status(404).render("404", {
      title: "Writer not found | Lumina",
      metaDescription: "This writer's page does not exist or has been removed.",
      noIndex: true,
    });

    if (!userId.match(/^[0-9a-fA-F]{24}$/)) return notFound();

    // Whose page is it? Decided before the posts are fetched, because a visitor
    // must only see published posts: drafts, private and scheduled posts were
    // listed here for anyone to read the titles of.
    let isOwnProfile = false;
    if (req.cookies.token) {
      try {
        const decoded = jwt.verify(req.cookies.token, process.env.JWT_SECRET);
        if (decoded._id.toString() === userId) {
          isOwnProfile = true;
        }
      } catch (err) {
        logger.error("❌ Token Verification Failed:", err);
      }
    }

    // ⚡ The writer and their posts are fetched together: the posts query needs
    // only the id from the URL, not the user document.
    const postFilter = isOwnProfile ? { createdBy: userId } : { createdBy: userId, status: "published" };
    const [user, blogs] = await Promise.all([
      User.findById(userId).select("-password -salt -verificationToken -resetPasswordToken"),
      Blog.find(postFilter).select("-body").sort({ createdAt: -1 }).lean(),
    ]);
    if (!user) return notFound();

    // Calculate Stats. `likes` is a Number on the blog schema, not an array —
    // reading .length here produced NaN, which the view rendered as "0 Likes".
    const totalLikes = blogs.reduce((acc, blog) => acc + (blog.likes || 0), 0);

    // Count comments on these blogs
    const blogIds = blogs.map(b => b._id);
    const totalComments = await Comment.countDocuments({ blogId: { $in: blogIds } }); // Comments received on their blogs

    // ✅ Pass `isOwnProfile` to EJS
    if (isOwnProfile) {
      return res.render("profile", {
        user,
        blogs,
        isAuthenticated: !!req.user,
        isOwnProfile,
        blogCount: blogs.length,
        totalLikes,
        totalComments,
        bookmarks: user.bookmarks, // Private profile needs bookmarks
        searchQuery: ""
      });
    } else {
      // What search engines and link previews see for a writer's page.
      const origin = (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
      const pageUrl = `${origin}/user/profile/${user._id}`;
      const absolute = (u) => (!u ? undefined : /^https?:\/\//i.test(u) ? u : `${origin}${u.startsWith("/") ? "" : "/"}${u}`);
      const bio = String(user.bio || "").replace(/\s+/g, " ").trim();
      const countText = blogs.length === 1 ? "1 story" : `${blogs.length} stories`;
      const metaDescription = (bio ? `${bio} · ` : "") + `Read ${countText} by ${user.fullName} on Lumina.`;
      const sameAs = [user.website, ...Object.values((user.socials && user.socials.toObject ? user.socials.toObject() : user.socials) || {})]
        .filter((u) => typeof u === "string" && /^https?:\/\//i.test(u));
      const jsonLd = {
        "@context": "https://schema.org",
        "@type": "ProfilePage",
        url: pageUrl,
        dateCreated: user.createdAt ? new Date(user.createdAt).toISOString() : undefined,
        mainEntity: {
          "@type": "Person",
          name: user.fullName,
          url: pageUrl,
          image: absolute(user.profilePic),
          description: bio || undefined,
          sameAs: sameAs.length ? sameAs : undefined,
          interactionStatistic: [
            { "@type": "InteractionCounter", interactionType: "https://schema.org/FollowAction", userInteractionCount: (user.followers || []).length },
            { "@type": "InteractionCounter", interactionType: "https://schema.org/WriteAction", userInteractionCount: blogs.length },
          ],
        },
        hasPart: blogs.slice(0, 10).map((b) => ({
          "@type": "BlogPosting",
          headline: b.title,
          url: `${origin}/blog/${b.slug || b._id}`,
          datePublished: b.createdAt ? new Date(b.createdAt).toISOString() : undefined,
        })),
      };

      return res.render("visitprofile", {
        title: `${user.fullName} - Lumina`,
        metaDescription: metaDescription.length > 160 ? metaDescription.slice(0, 157).replace(/\s+\S*$/, "") + "..." : metaDescription,
        metaAuthor: user.fullName,
        ogType: "profile",
        // A writer with nothing published yet is an empty page to a search
        // engine; keep it out of results until there is something to read.
        noIndex: blogs.length === 0,
        ogImage: absolute(user.profilePic),
        jsonLd,
        user,
        blogs,
        isOwnProfile,
        blogCount: blogs.length,
        totalLikes,
        totalComments,
        loggedInUser: req.user, // Pass the logged-in user explicitly
        searchQuery: ""
      });
    }

  } catch (error) {
    logger.error("❌ Error fetching profile:", error);
    req.flash("error", "Something went wrong while fetching the profile.");
    return res.redirect("/");
  }
});

// check bookmark status (for UI button)
router.get("/check-bookmark/:blogId", async (req, res) => {
  if (!req.user) return res.json({ isBookmarked: false });

  try {
    // req.user is the reader's full record already; no second lookup.
    const isBookmarked = (req.user.bookmarks || []).some((id) => String(id) === req.params.blogId);
    res.json({ isBookmarked });
  } catch (error) {
    logger.error("❌ Error checking bookmark:", error);
    res.status(500).json({ isBookmarked: false });
  }
});

// 🔖 Toggle Bookmark Route
router.post("/bookmark/:blogId", async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const { blogId } = req.params;
    // ⚡ Decided from req.user, which is already loaded (and dropped from the user
    // cache by the write below), so a click costs one round trip, not two.
    const isBookmarked = (req.user.bookmarks || []).some((id) => String(id) === blogId);

    if (isBookmarked) {
      // Remove
      await User.findByIdAndUpdate(req.user._id, { $pull: { bookmarks: blogId } });
    } else {
      // Add
      await User.findByIdAndUpdate(req.user._id, { $addToSet: { bookmarks: blogId } });
    }

    return res.json({ success: true, isBookmarked: !isBookmarked });

  } catch (error) {
    logger.error("Bookmark Error:", error);
    return res.status(500).json({ error: "Server Error" });
  }
});

// 🔖 View Bookmarks Page
router.get("/bookmarks", async (req, res) => {
  if (!req.user) return res.redirect("/user/signin");

  try {
    const user = await User.findById(req.user._id).populate({
      path: "bookmarks",
      populate: { path: "createdBy", select: "fullName" } // Populate author of bookmarked blogs
    });

    // If a blog was deleted, it might be null in the array (if not handled by middleware). 
    // Filter out nulls just in case.
    const bookmarks = user.bookmarks.filter(b => b !== null);

    res.render("bookmarks", {
      user: req.user,
      bookmarks,
      currentPage: 'bookmarks' // for nav highlighting if needed
    });
  } catch (error) {
    logger.error("Error fetching bookmarks:", error);
    res.redirect("/");
  }
});

// 🕘 Recently Read (reading history)
router.get("/reading-history", async (req, res) => {
  if (!req.user) return res.redirect("/user/signin");

  try {
    const user = await User.findById(req.user._id).populate({
      path: "readingHistory.blogId",
      select: "-body",
      populate: { path: "createdBy", select: "fullName profilePic" }
    });

    // Newest first, drop entries whose blog was deleted, and de-duplicate by blog.
    const seen = new Set();
    const history = (user.readingHistory || [])
      .filter(h => h.blogId)
      .sort((a, b) => new Date(b.viewedAt) - new Date(a.viewedAt))
      .filter(h => {
        const id = h.blogId._id.toString();
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });

    res.render("reading-history", {
      user: req.user,
      history,
      moment: require("moment"),
      title: "Recently Read - Lumina"
    });
  } catch (error) {
    logger.error("Error fetching reading history:", error);
    res.redirect("/");
  }
});

// 📊 Author analytics dashboard
// 🔓 Your progress: every feature that unlocks, what it needs, and how close you are.
router.get("/unlocks", (req, res) => {
  if (!req.user) return res.redirect("/user/signin");
  const { FEATURES } = require("../services/unlockRules");
  const u = req.unlocks;
  const features = FEATURES.filter((f) => f.kind === "earned").map((f) => {
    const c = u.check(f.key);
    return { key: f.key, label: f.label, pitch: f.pitch, href: f.href, unlocked: u.has(f.key), fresh: u.isNew(f.key), needs: c.needs };
  });
  features.sort((a, b) => Number(a.unlocked) - Number(b.unlocked));
  return res.render("unlocks", { title: "Your progress - Lumina", features, checklist: u.checklist, searchQuery: "" });
});

router.get("/analytics", require("../services/unlocks").requireFeature("analytics"), async (req, res) => {
  if (!req.user) return res.redirect("/user/signin");

  try {
    const userId = new mongoose.Types.ObjectId(req.user._id);

    // Last 6 months, oldest → newest
    const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 5);
    sixMonthsAgo.setDate(1);
    sixMonthsAgo.setHours(0, 0, 0, 0);

    // ⚡ Two rounds instead of five serial reads: everything that needs only the
    // author goes first, then the two comment queries that need the post ids.
    // The follower count comes from req.user, which is already loaded.
    const [blogs, blogMonthly] = await Promise.all([
      Blog.find({ createdBy: userId })
        .select("title slug views likes createdAt status")
        .lean(),
      Blog.aggregate([
        { $match: { createdBy: userId, createdAt: { $gte: sixMonthsAgo } } },
        { $group: { _id: { $month: "$createdAt" }, posts: { $sum: 1 }, likes: { $sum: "$likes" } } }
      ]),
    ]);
    const blogIds = blogs.map(b => b._id);

    const totalViews = blogs.reduce((s, b) => s + (b.views || 0), 0);
    const totalLikes = blogs.reduce((s, b) => s + (b.likes || 0), 0);
    const [totalComments, commentMonthly] = blogIds.length
      ? await Promise.all([
          Comment.countDocuments({ blogId: { $in: blogIds } }),
          Comment.aggregate([
            { $match: { blogId: { $in: blogIds }, createdAt: { $gte: sixMonthsAgo } } },
            { $group: { _id: { $month: "$createdAt" }, comments: { $sum: 1 } } }
          ]),
        ])
      : [0, []];
    const followers = (req.user.followers || []).length;

    const topPosts = [...blogs]
      .sort((a, b) => (b.views || 0) - (a.views || 0))
      .slice(0, 5);

    const labels = [], posts = [], likes = [], comments = [];
    for (let i = 0; i < 6; i++) {
      const d = new Date();
      d.setMonth(d.getMonth() - (5 - i));
      const m = d.getMonth() + 1;
      labels.push(monthNames[d.getMonth()]);
      const bs = blogMonthly.find(x => x._id === m);
      const cs = commentMonthly.find(x => x._id === m);
      posts.push(bs ? bs.posts : 0);
      likes.push(bs ? bs.likes : 0);
      comments.push(cs ? cs.comments : 0);
    }

    res.render("analytics", {
      user: req.user,
      totals: { posts: blogs.length, totalViews, totalLikes, totalComments, followers },
      topPosts,
      monthly: { labels, posts, likes, comments },
      moment: require("moment"),
      title: "Analytics - Lumina"
    });
  } catch (error) {
    logger.error("Error loading analytics:", error);
    res.redirect("/user/profile");
  }
});

// ✨ Vibe match — embeddings-based discovery of authors & posts tuned to your taste
router.get("/vibe", async (req, res) => {
  if (!req.user) return res.redirect("/user/signin");

  try {
    const { cosineSimilarity } = require("../services/ai");
    const { vectorSearchBlogs } = require("../services/vectorSearch"); // Phase-2: Atlas kNN (falls back to cosine)
    const meId = String(req.user._id);

    // 1. Gather the signals that describe this reader's taste:
    //    posts they bookmarked, liked, or recently read.
    const me = await User.findById(meId)
      .select("bookmarks readingHistory following")
      .lean();

    const tasteIds = new Set();
    (me.bookmarks || []).forEach(id => tasteIds.add(String(id)));
    (me.readingHistory || []).forEach(h => h.blogId && tasteIds.add(String(h.blogId)));
    const likedPosts = await Blog.find({ likedBy: meId }).select("_id").lean();
    likedPosts.forEach(b => tasteIds.add(String(b._id)));

    // 2. Average their embeddings into a single "taste vector".
    const tasteBlogs = await Blog.find({ _id: { $in: [...tasteIds] } })
      .select("+embedding")
      .lean();
    const vectors = tasteBlogs
      .map(b => b.embedding)
      .filter(v => Array.isArray(v) && v.length);

    let tasteVector = null;
    if (vectors.length) {
      const dim = vectors[0].length;
      tasteVector = new Array(dim).fill(0);
      for (const v of vectors) {
        if (v.length !== dim) continue;
        for (let i = 0; i < dim; i++) tasteVector[i] += v[i];
      }
      for (let i = 0; i < dim; i++) tasteVector[i] /= vectors.length;
    }

    // Nothing to profile yet → gentle empty state (handled in the view).
    if (!tasteVector) {
      return res.render("vibe", {
        user: req.user,
        hasTaste: false,
        signalCount: 0,
        authors: [],
        posts: [],
        title: "Your Vibe - Lumina",
      });
    }

    // 3. Score candidate posts against the taste vector.
    const followingSet = new Set((me.following || []).map(String));
    let scored = [];

    // Preferred: native Atlas Vector Search (scales with content size). Over-fetch
    // so there's enough to rank authors, then drop the reader's own posts.
    const viaVector = await vectorSearchBlogs(tasteVector, { limit: 60, excludeIds: [...tasteIds] });
    if (viaVector) {
      scored = viaVector.filter(
        (b) => b.createdBy && String(b.createdBy._id) !== meId && b.score > 0
      );
    } else {
      // Fallback: in-memory cosine over all candidate embeddings.
      const candidates = await Blog.find({
        status: "published",
        createdBy: { $ne: req.user._id },
        _id: { $nin: [...tasteIds] }, // don't recommend what they've already engaged with
      })
        .select("+embedding title slug coverImageURL createdAt readTime createdBy")
        .populate("createdBy", "fullName profilePic")
        .lean();

      for (const b of candidates) {
        if (!Array.isArray(b.embedding) || !b.embedding.length) continue;
        if (!b.createdBy) continue;
        const score = cosineSimilarity(tasteVector, b.embedding);
        if (!score || score <= 0) continue;
        const { embedding, ...clean } = b;
        scored.push({ ...clean, score });
      }
    }

    // Aggregate per author: best match (0.6) + average match (0.4).
    const authorAgg = new Map(); // authorId → { author, sum, count, best }
    for (const b of scored) {
      const aId = String(b.createdBy._id);
      const entry = authorAgg.get(aId) || { author: b.createdBy, sum: 0, count: 0, best: 0 };
      entry.sum += b.score;
      entry.count += 1;
      entry.best = Math.max(entry.best, b.score);
      authorAgg.set(aId, entry);
    }

    // 4. Top posts tuned to the reader.
    const posts = scored
      .sort((a, b) => b.score - a.score)
      .slice(0, 8)
      .map(p => ({ ...p, match: Math.round(p.score * 100) }));

    // 5. Authors ranked by how closely their body of work matches the vibe.
    const authors = [...authorAgg.values()]
      .map(e => ({
        author: e.author,
        match: Math.round(((e.best * 0.6) + ((e.sum / e.count) * 0.4)) * 100),
        posts: e.count,
        isFollowing: followingSet.has(String(e.author._id)),
      }))
      .sort((a, b) => b.match - a.match)
      .slice(0, 6);

    res.render("vibe", {
      user: req.user,
      hasTaste: true,
      signalCount: vectors.length,
      authors,
      posts,
      title: "Your Vibe - Lumina",
    });
  } catch (error) {
    logger.error("Error computing vibe match:", error);
    res.redirect("/");
  }
});

// Profile Edit - GET Form
router.get("/edit", async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.redirect("/user/signin");

    // Check cooldown before rendering form
    const now = new Date();
    const cooldownPeriod = 24 * 60 * 60 * 1000;

    if (user.lastProfileEdit) {
      const timeSinceLastEdit = now - new Date(user.lastProfileEdit);
      if (timeSinceLastEdit < cooldownPeriod) {
        const remainingHours = Math.ceil((cooldownPeriod - timeSinceLastEdit) / (1000 * 60 * 60));
        // Use flash message for toaster
        req.flash("error", `You can update your profile in ${remainingHours} hours.`);
        return res.redirect("/user/profile");
      }
    }

    res.render("editprofile", { user });
  } catch (err) {
    logger.error("Error in logout/profile fetch:", err);
    res.redirect("/user/profile");
  }
});

const { storage, cloudinary, upload } = require("../config/cloudConfig");
// upload is pre-configured with 5MB limit and MIME type validation

// ... (existing code) ...

// Profile Edit - POST Update
router.post("/edit-profile", upload.single("profilePic"), async (req, res) => {
  try {
    if (!req.user || !req.user._id) {
      // If coming from a form submit, returning JSON might be handled by client JS, 
      // but if it's a standard submit, we should ideally redirect or render. 
      // Keeping JSON for consistency with previous logic, but client needs to handle it.
      return res.status(401).json({ error: "Unauthorized access!" });
    }

    let { fullName, email, bio, website, socials = {} } = req.body;
    fullName = String(fullName || "").trim();
    email = String(email || "").toLowerCase().trim();
    bio = String(bio || "").trim();
    website = String(website || "").trim();
    const user = await User.findById(req.user._id);

    if (!user) {
      return res.status(404).json({ error: "User not found!" });
    }

    // Check cooldown
    const now = new Date();
    const cooldownPeriod = 24 * 60 * 60 * 1000; // 24 hours

    if (user.lastProfileEdit) {
      const timeSinceLastEdit = now - new Date(user.lastProfileEdit);
      if (timeSinceLastEdit < cooldownPeriod) {
        const remainingHours = Math.ceil((cooldownPeriod - timeSinceLastEdit) / (1000 * 60 * 60));
        return res.status(403).json({ error: `You can update your profile in ${remainingHours} hours.` });
      }
    }

    // Validate inputs
    if (!fullName || !fullName.trim()) {
      return res.status(400).json({ error: "Full name cannot be empty." });
    }

    // Update fields
    user.fullName = fullName;
    // 🔒 Fixed: Email uniqueness check before allowing change
    if (email && email.trim() !== user.email) {
      const existingUser = await User.findOne({ email: email.trim() });
      if (existingUser) {
        return res.status(400).json({ error: "This email is already in use by another account." });
      }
      user.email = email;
    }

    // Store bio raw; EJS (<%= %>) escapes on output, so no manual entity-encoding here
    user.bio = bio || "";
    // Links are shown as <a href> on the public profile, so only real web
    // addresses are kept: "javascript:" or "data:" links would run or show
    // whatever the writer put in them. A bare "example.com" gets https://.
    const webUrl = (v) => {
      let u = String(v || "").trim().slice(0, 300);
      if (!u) return "";
      if (!/^[a-z][a-z\d+.-]*:/i.test(u)) u = `https://${u.replace(/^\/+/, "")}`;
      try {
        const parsed = new URL(u);
        return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
      } catch (_) {
        return null;
      }
    };
    const cleanSocials = {};
    for (const key of ["linkedin", "twitter", "github", "instagram"]) {
      cleanSocials[key] = webUrl(socials && socials[key]);
    }
    const cleanWebsite = webUrl(website);
    if (cleanWebsite === null || Object.values(cleanSocials).includes(null)) {
      return res.status(400).json({ error: "Links must be web addresses starting with https://" });
    }
    user.website = cleanWebsite;

    // Socials - parse if it comes as string or object (depends on body parser extended true/false)
    // EJS form sends socials[linkedin], express.urlencoded({extended: true}) parses it as object.

    // Handling socials manually to be safe or assuming extended:true is set in app.js
    user.socials = cleanSocials;

    // ✅ Update Profile Pic if uploaded
    if (req.file) {
      logger.debug("📸 Debug req.file:", req.file);

      let finalUrl = req.file.path;

      // Fix for strange relative paths (fallback to secure_url or manual construction)
      if (!finalUrl || !finalUrl.startsWith('http')) {
        logger.warn("⚠️ req.file.path is invalid or relative, attempting fallbacks...");

        if (req.file.secure_url) {
          finalUrl = req.file.secure_url;
        } else if (req.file.filename) {
          // Manually construct the URL using the public ID (filename)
          finalUrl = cloudinary.url(req.file.filename, {
            secure: true,
            transformation: [{ width: 300, crop: "fill" }] // Optional: force a transformation or keep raw
          });
          // Remove transformation from base URL if we want raw access, 
          // but optimizeImage adds them anyway. Let's just get the base securely.
          finalUrl = cloudinary.url(req.file.filename, { secure: true });
        }
      }

      logger.info("📸 Final Saved URL:", finalUrl);
      user.profilePic = finalUrl;
    }

    user.lastProfileEdit = new Date(); // Update timestamp

    await user.save();

    // Return success
    return res.status(200).json({ success: "Profile updated successfully!" });

  } catch (error) {
    logger.error("Profile Edit Error:", error);
    return res.status(500).json({ error: "Something went wrong!" });
  }
});
//profile
router.get("/profile", async (req, res) => {
  if (!req.cookies.token) {
    req.flash("error", "Authentication failed. Please sign in.");
    return res.redirect("/user/signin");
  }

  try {
    const decoded = jwt.verify(req.cookies.token, process.env.JWT_SECRET);
    // ⚡ The reader, their monthly stats and their posts all need only the id in
    // the token, so the three go out together. One after another they were
    // three serial round trips (four with the bookmarks populate).
    const userId = new mongoose.Types.ObjectId(decoded._id);
    const [user, blogStats, userBlogs] = await Promise.all([
      User.findById(decoded._id).populate("bookmarks").select("-password -salt -verificationToken -resetPasswordToken"),
      // Fetch blog count, total likes, and monthly activity in one query
      Blog.aggregate([
        { $match: { createdBy: userId } },
        {
          $group: {
            _id: { $month: "$createdAt" },
            blogs: { $sum: 1 },
            totalLikes: { $sum: "$likes" }
          }
        },
        { $sort: { "_id": 1 } }
      ]),
      // Fetch full blog details for display
      Blog.find({ createdBy: userId }).select("-body").sort({ createdAt: -1 }).lean(),
    ]);
    if (!user) {
      req.flash("error", "User account not found.");
      return res.redirect("/user/signin");
    }

    // Initialize default values for all 12 months
    const activityData = Array.from({ length: 12 }, () => ({ blogs: 0, totalLikes: 0, comments: 0 }));

    // Populate activityData with fetched values
    blogStats.forEach(entry => {
      activityData[entry._id - 1].blogs = entry.blogs;
      activityData[entry._id - 1].totalLikes = entry.totalLikes;
    });

    const blogIds = userBlogs.map(blog => blog._id);
    const blogCount = userBlogs.length;

    // Fetch total comments and monthly comment activity
    const commentStats = await Comment.aggregate([
      { $match: { blogId: { $in: blogIds } } },
      {
        $group: {
          _id: { $month: "$createdAt" },
          totalComments: { $sum: 1 }
        }
      },
      { $sort: { "_id": 1 } }
    ]);

    // Add comment data to activityData
    commentStats.forEach(entry => {
      activityData[entry._id - 1].comments = entry.totalComments;
    });

    // Count total comments
    const totalComments = commentStats.reduce((sum, entry) => sum + entry.totalComments, 0);

    // ✅ Pass Data to EJS
    res.render("profile", {
      user,
      blogCount,
      totalLikes: activityData.reduce((sum, entry) => sum + entry.totalLikes, 0), // Summing up likes
      totalComments,
      monthlyActivity: activityData, // Send to frontend for D3.js
      bookmarks: user.bookmarks,
      blogs: userBlogs, // Pass written blogs to view
      searchQuery: ""
    });

  } catch (error) {
    logger.error("❌ Error verifying token:", error);
    req.flash("error", "An error occurred while loading your profile.");
    return res.redirect("/");
  }
});

// Follow a user
// 🤝 Following someone, in one place.
//
// Used both by POST /follow/:userId and by the "Follow" a signed-out reader
// clicks under a post, which completes after they sign in. Idempotent: an
// $addToSet, so replaying it is harmless.
async function followAndNotify({ followerId, targetId, io }) {
  if (String(followerId) === String(targetId)) return false;

  const follower = await User.findById(followerId).select("fullName bio").lean();
  if (!follower) return false;

  // Atomic: only adds when not already there, so a replayed intent or a double
  // press can't double-count, and we never read the whole followers array.
  const added = await User.updateOne(
    { _id: targetId, followers: { $ne: followerId } },
    { $addToSet: { followers: followerId } }
  );
  if (added.matchedCount === 0) {
    // Either already following (repair `following` just in case) or no such user.
    const exists = await User.exists({ _id: targetId });
    if (!exists) return null;
    await User.updateOne({ _id: followerId }, { $addToSet: { following: targetId } });
    return false;
  }
  await User.updateOne({ _id: followerId }, { $addToSet: { following: targetId } });

  await Notification.create({
    userId: targetId,
    senderId: followerId,
    type: "follow",
    message: `${follower.fullName} started following you.`,
    createdAt: new Date(),
    read: false,
  });

  if (io) {
    io.to(`user:${targetId}`).emit("new_notification", {
      message: `${follower.fullName} started following you.`,
    });
  }

  notifyByEmail({
    kind: "follow",
    recipientId: targetId,
    senderId: followerId,
    build: (unsubscribeUrl) => ({
      followerName: follower.fullName,
      followerBio: follower.bio,
      url: `${emailBaseUrl()}/user/profile/${followerId}`,
      unsubscribeUrl,
    }),
    send: sendFollowEmail,
  });

  return true;
}

// 🎯 "Follow" pressed by a reader who is not signed in.
//
// Without this the click is simply thrown away: they are sent to sign in, land
// on the home page, and the thing they actually wanted never happens. The
// intent rides along in a short-lived cookie rather than the session, because
// the Google callback regenerates the session and would lose it.
const FOLLOW_INTENT = "follow_intent";
const OBJECT_ID = /^[a-f\d]{24}$/i;

function rememberFollowIntent(req, res) {
  const target = String(req.query.follow || "");
  if (!OBJECT_ID.test(target)) return;

  // Only a path on this site. "//evil.com" is a protocol-relative URL that a
  // browser treats as absolute, so one leading slash is not enough of a check.
  const safeNext = localPath(req.query.next) || "";

  res.cookie(FOLLOW_INTENT, JSON.stringify({ a: target, n: safeNext }), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 30 * 60 * 1000,
  });
}

// 🔑 "Sign in, then come back": /oauth/consent sets this when someone who
// isn't signed in opens it (an agent asked to connect to their account).
// Only consent pages are accepted, so it can't become an open redirect.
const RETURN_TO = "lumina_return";
const RETURN_TO_RE = /^\/oauth\/consent\?request=[A-Za-z0-9_-]{1,100}$/;
function takeReturnTo(req, res) {
  const raw = req.cookies ? req.cookies[RETURN_TO] : null;
  if (!raw) return null;
  res.clearCookie(RETURN_TO, { path: "/" });
  return RETURN_TO_RE.test(String(raw)) ? String(raw) : null;
}

// Returns where to send them next, or null to use the caller's own default.
// A path on this site, or null. "//evil.com" and "/\\evil.com" both start with
// one slash but browsers read them as another site (backslash counts as a
// slash), so the second character may be neither. Control characters are out
// too: browsers drop tabs and newlines, which turns "/\t/evil.com" into
// "//evil.com".
function localPath(value) {
  const p = String(value || "");
  if (!p.startsWith("/") || p[1] === "/" || p[1] === "\\") return null;
  if (/[\u0000-\u001f\u007f]/.test(p)) return null;
  return p;
}

// Never throws: a failed follow must not break a successful sign-in.
async function applyFollowIntent(req, res, userId) {
  const raw = req.cookies ? req.cookies[FOLLOW_INTENT] : null;
  if (!raw) return null;
  res.clearCookie(FOLLOW_INTENT);

  try {
    const { a, n } = JSON.parse(raw);
    if (!OBJECT_ID.test(String(a))) return null;
    await followAndNotify({ followerId: userId, targetId: a, io: req.app.get("io") });
    return localPath(n);
  } catch (err) {
    logger.error("⚠️ Follow intent failed:", err.message);
    return null;
  }
}

// Follow / unfollow toggle.
//
// The buttons call this with fetch and update themselves instantly, so it
// answers JSON to them; a plain form post (no JavaScript) still gets the old
// flash + redirect. Both directions are single atomic updates on just the
// fields involved — no loading two whole user documents first.
const FOLLOW_BURST_LIMIT = Number(process.env.FOLLOW_BURST_LIMIT) || 60;

router.post("/follow/:userId", async (req, res) => {
  const json = wantsJson(req);
  const reply = (status, body, flashType, flashMsg) => {
    if (json) return res.status(status).json(body);
    if (flashMsg) req.flash(flashType, flashMsg);
    return res.redirect("back");
  };

  try {
    if (!req.user) {
      return reply(401, { success: false, message: "Please sign in to follow." },
        "error", "You must be logged in to follow!");
    }

    const targetId = req.params.userId;
    const meId = req.user._id;
    if (!OBJECT_ID.test(String(targetId))) {
      return reply(404, { success: false, message: "User not found." }, "error", "User not found!");
    }
    if (String(targetId) === String(meId)) {
      return reply(400, { success: false, message: "You can't follow yourself." },
        "error", "You can't follow yourself.");
    }

    // Unfollow if currently following. The filter makes this a no-op (and
    // modifiedCount 0) when they weren't, so a double-press can't double-toggle.
    const unfollowed = await User.updateOne(
      { _id: meId, following: targetId },
      { $pull: { following: targetId } }
    );

    let following;
    if (unfollowed.modifiedCount > 0) {
      await Promise.all([
        User.updateOne({ _id: targetId }, { $pull: { followers: meId } }),
        Notification.deleteOne({ userId: targetId, senderId: meId, type: "follow" }),
      ]);
      following = false;
    } else {
      // Follow-bots follow hundreds of accounts an hour; people don't.
      const { followsLastHour } = require("../services/ml/moderation");
      if ((await followsLastHour(meId)) >= FOLLOW_BURST_LIMIT) {
        return reply(429, { success: false, message: "You're following people very fast. Take a break and try again later." },
          "error", "You're following people very fast. Take a break and try again later.");
      }
      const ok = await followAndNotify({ followerId: meId, targetId, io: req.app.get("io") });
      if (ok === null) {
        return reply(404, { success: false, message: "User not found." }, "error", "User not found!");
      }
      following = true;
    }
    // Follower/following counts changed for both people.
    const { bust } = require("../services/unlocks");
    bust(meId);
    bust(targetId);

    const [target] = await User.aggregate([
      { $match: { _id: new mongoose.Types.ObjectId(String(targetId)) } },
      { $project: { fullName: 1, followerCount: { $size: { $ifNull: ["$followers", []] } } } },
    ]);
    const name = target ? target.fullName : "this author";

    return reply(
      200,
      { success: true, following, followerCount: target ? target.followerCount : 0 },
      "success",
      following ? `You are now following ${name}!` : `You have unfollowed ${name}.`
    );
  } catch (err) {
    logger.error("❌ Follow Error:", err);
    return reply(500, { success: false, message: "Something went wrong. Please try again." },
      "error", "Something went wrong. Please try again!");
  }
});

// Note: no authLimiter here. It belongs on the POST only — sharing it with the
// GET let a handful of page views (or a reload) lock a visitor out of the form.
router.get("/signin", redirectIfAuthenticated, (req, res) => {
  rememberFollowIntent(req, res);
  return res.render("signin", {
    title: "Sign In - Lumina",
    metaDescription: "Welcome back to Lumina. Log in to continue your journey and explore new stories, connect with writers, and share your own unique perspectives today!..."
  });
});

router.post("/signin", authLimiter, async (req, res) => {
  let { email, password, captcha } = req.body;

  // Prevent NoSQL Injection
  email = String(email);
  password = String(password);

  try {
    // Verify CAPTCHA first
    if (!req.session.captcha) {
      return res.status(400).render("signin", { error: "CAPTCHA expired. Please try again." });
    }

    if (!captcha || captcha.toLowerCase() !== req.session.captcha.toLowerCase()) {
      return res.status(400).render("signin", { error: "Incorrect CAPTCHA. Please try again." });
    }

    // Clear the captcha from session after verification
    req.session.captcha = null;

    // Check verification status
    const user = await User.findOne({ email });
    if (!user) {
      return res.status(401).render("signin", { error: "Invalid Email or Password" });
    }

    if (!user.isVerified) {
      // 🔄 Auto-Resend Verification Logic
      const verificationToken = crypto.randomBytes(32).toString("hex");
      user.verificationToken = verificationToken;
      user.verificationTokenExpires = Date.now() + 24 * 60 * 60 * 1000;
      await user.save();

      try {
        await sendVerificationEmail(email, verificationToken);
        return res.render("verify-sent", { email, title: "Check Your Inbox - Lumina" });
      } catch (error) {
        logger.error("Email Error:", error);
        return res.render("signin", { error: "Please verify your email. (Could not resend email)" });
      }
    }

    // Proceed with authentication
    // Note: matchPasswordAndGenerateToken verifies password too, so we don't need to do it twice
    // But since we already fetched user, we can optimization logic if needed. 
    // For now, sticking to existing method call for simplicity, or we can use the user object we just fetched.

    // Actually, matchPasswordAndGenerateToken does a findOne again. 
    // Let's optimize slightly by checking password here manually if we wanted, 
    // but sticking to the existing function call is safer to avoid breaking changes.
    const token = await User.matchPasswordAndGenerateToken(email, password);

    // 🛡️ Security: Regenerate Session ID to prevent fixation attacks
    req.session.regenerate(async (err) => {
      if (err) logger.error("Session Regeneration Error:", err);

      // Store new session data if needed (e.g., user info slightly)
      // For now, we rely on JWT, but this rotates the connect.sid

      res.cookie("token", token, AUTH_COOKIE);

      // If they arrived here from a "Follow" under a post, do the thing they
      // actually came to do and put them back where they were.
      const signedIn = jwt.decode(token) || {};
      const back = await applyFollowIntent(req, res, signedIn._id);
      return res.redirect(back || takeReturnTo(req, res) || "/");
    });
  } catch (error) {
    logger.error("❌ Error during sign-in:", error);
    return res.status(401).render("signin", { error: "Invalid Email or Password" });
  }
});

// 🔹 Google Authentication Routes
// Both routes 404 rather than throwing "Unknown authentication strategy" when
// GOOGLE_CLIENT_ID/SECRET aren't configured and the strategy was never registered.
const requireGoogle = (req, res, next) => {
  if (!googleEnabled) {
    req.flash("error", "Google sign-in isn't configured on this server.");
    return res.redirect("/user/signin");
  }
  next();
};

router.get(
  "/auth/google",
  requireGoogle,
  passport.authenticate("google", { scope: ["profile", "email"] })
);

router.get(
  "/auth/google/callback",
  requireGoogle,
  (req, res, next) => {
    passport.authenticate("google", (err, user, info) => {
      if (err) {
        console.error("🔥 Google Auth Strategy Error:", err);
        return res.redirect("/user/signin");
      }
      if (!user) {
        return res.redirect("/user/signin");
      }
      req.logIn(user, (loginErr) => {
        if (loginErr) {
          console.error("🔥 Google req.logIn Error:", loginErr);
          return res.redirect("/user/signin");
        }

        const payload = {
          _id: user._id,
          email: user.email,
          profilePic: user.profilePic,
          role: user.role,
        };
        const jwtToken = jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '7d' });

        const setCookieAndRedirect = async () => {
          res.cookie("token", jwtToken, AUTH_COOKIE);
          const back = await applyFollowIntent(req, res, user._id);
          return res.redirect(back || takeReturnTo(req, res) || "/");
        };

        if (req.session && typeof req.session.regenerate === "function") {
          req.session.regenerate((regErr) => {
            if (regErr) console.error("Session Regeneration Error:", regErr);
            setCookieAndRedirect();
          });
        } else {
          setCookieAndRedirect();
        }
      });
    })(req, res, next);
  }
);

router.get("/signup", redirectIfAuthenticated, (req, res) => {
  rememberFollowIntent(req, res);
  return res.render("signup", {
    title: "Join Lumina - Start Writing",
    metaDescription: "Create an account on Lumina to share your stories, connect with the world, and join a vibrant community of passionate tech enthusiasts and creators!..."
  });
});

const PendingUser = require("../models/pendingUser");

// ... (existing imports)

router.post("/signup", authLimiter, asyncRoute(async (req, res) => {
  let { fullName, email, password } = req.body;

  // Prevent NoSQL Injection
  fullName = String(fullName);
  email = String(email);
  password = String(password);

  // Check if fully verified user already exists
  const existingUser = await User.findOne({ email });
  if (existingUser) {
    return res.render("signup", { error: "User already exists." });
  }

  // Check if pending user exists
  const pendingUser = await PendingUser.findOne({ email });
  if (pendingUser) {
    // Resend verification logic for pending user
    const verificationToken = crypto.randomBytes(32).toString("hex");
    pendingUser.verificationToken = verificationToken;
    pendingUser.verificationTokenExpires = Date.now() + 24 * 60 * 60 * 1000;
    await pendingUser.save();

    try {
      await sendVerificationEmail(email, verificationToken);
      return res.render("verify-sent", { email, title: "Check Your Inbox - Lumina" });
    } catch (error) {
      logger.error("Email Error:", error);
      return res.render("signup", { error: "Error sending verification email." });
    }
  }

  // 🔒 Security: Validate Password Strength
  if (password.length < 8) {
    return res.render("signup", { error: "Password must be at least 8 characters long." });
  }

  // 🔒 Security: Validate Email Format
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) {
    return res.render("signup", { error: "Please enter a valid email address." });
  }

  // Generate a random avatar for the user
  const avatarUrl = `https://api.dicebear.com/8.x/bottts/svg?seed=${encodeURIComponent(email)}`;

  // Generate verification token
  const verificationToken = crypto.randomBytes(32).toString("hex");

  // PendingUser has no pre-save hook, so hash here with the same scrypt helper the
  // User model uses. The verify step moves these fields across untouched
  // (_skipHash), so both collections must share one hash format.
  const { salt, hash: hashedPassword } = await hashPassword(password);

  await PendingUser.create({
    fullName,
    email,
    password: hashedPassword, // Store hashed
    salt,
    profilePic: avatarUrl,
    verificationToken,
    verificationTokenExpires: Date.now() + 24 * 60 * 60 * 1000, // 24 hours
  });

  // Send verification email
  try {
    await sendVerificationEmail(email, verificationToken);
    return res.render("verify-sent", { email, title: "Check Your Inbox - Lumina" });
  } catch (error) {
    logger.error("Email Error:", error);
    return res.render("signup", { error: "Error sending verification email." });
  }
}));

// Verify Email Route
router.get("/verify/:token", verifyLimiter, async (req, res) => {
  try {
    // 1. Check PendingUser first
    const pendingUser = await PendingUser.findOne({
      verificationToken: req.params.token,
      verificationTokenExpires: { $gt: Date.now() },
    });

    if (!pendingUser) {
      return res.render("signin", { error: "Invalid or expired verification token." });
    }

    // 2. Move to Real User Collection
    // 2. Move to Real User Collection
    const newUser = new User({
      fullName: pendingUser.fullName,
      email: pendingUser.email,
      password: pendingUser.password, // Already hashed
      salt: pendingUser.salt,
      profilePic: pendingUser.profilePic,
      isVerified: true,
      role: "USER"
    });

    // Skip hashing because it's already hashed in PendingUser
    newUser._skipHash = true;
    await newUser.save();

    // 3. Delete from Pending
    await PendingUser.deleteOne({ _id: pendingUser._id });

    // 4. Auto-login: Generate Token
    const payload = {
      _id: newUser._id,
      email: newUser.email,
      profilePic: newUser.profilePic,
      role: newUser.role,
    };
    const token = jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '7d' }); // 🔒 Fixed: Added expiry

    res.cookie("token", token, AUTH_COOKIE);

    const back = await applyFollowIntent(req, res, newUser._id);
    return res.redirect(back || takeReturnTo(req, res) || "/");
  } catch (error) {
    logger.error("Verification Error:", error);
    return res.render("signin", { error: "Something went wrong during verification." });
  }
});

router.get("/forgot-password", (req, res) => {
  res.render("forgot-password");
});

router.post("/forgot-password", emailLimiter, async (req, res) => {
  const email = String(req.body.email || "").toLowerCase().trim();
  try {
    const user = await User.findOne({ email });

    // 🔒 Always answer the same way, whether or not the address has an account.
    // Telling the caller "no account found" turns this form into a way to check
    // which email addresses are registered.
    if (user) {
      const token = crypto.randomBytes(32).toString("hex");
      user.resetPasswordToken = token;
      user.resetPasswordExpires = Date.now() + 3600000; // 1 hour
      await user.save();

      const baseUrl = process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://${req.headers.host}`;
      const resetLink = `${baseUrl}/user/reset-password/${token}`;
      await require("../services/emailService").sendResetPasswordEmail(email, resetLink);
    } else {
      logger.info("Password reset requested for an address with no account.");
    }

    return res.render("reset-sent", { email });

  } catch (error) {
    logger.error("Forgot Password Error:", error);
    // Still don't reveal whether the address exists — the generic page is safe
    // either way, and the failure is recorded in the logs above.
    return res.render("reset-sent", { email });
  }
});

router.get("/reset-password/:token", verifyLimiter, async (req, res) => {
  try {
    const user = await User.findOne({
      resetPasswordToken: req.params.token,
      resetPasswordExpires: { $gt: Date.now() },
    });

    if (!user) {
      req.flash("error", "Password reset token is invalid or has expired.");
      return res.redirect("/user/forgot-password");
    }

    res.render("reset-password", { token: req.params.token });
  } catch (error) {
    logger.error("Reset Page Error:", error);
    res.redirect("/user/forgot-password");
  }
});

router.post("/reset-password/:token", verifyLimiter, async (req, res) => {
  const { password, confirmPassword } = req.body;

  if (password !== confirmPassword) {
    req.flash("error", "Passwords do not match.");
    return res.redirect(`/user/reset-password/${req.params.token}`);
  }

  if (password.length < 8) {
    req.flash("error", "Password must be at least 8 characters long.");
    return res.redirect(`/user/reset-password/${req.params.token}`);
  }

  try {
    const user = await User.findOne({
      resetPasswordToken: req.params.token,
      resetPasswordExpires: { $gt: Date.now() },
    });

    if (!user) {
      req.flash("error", "Password reset token is invalid or has expired.");
      return res.redirect("/user/forgot-password");
    }

    // Update password
    user.password = password; // Pre-save hook will hash it
    user.resetPasswordToken = undefined;
    user.resetPasswordExpires = undefined;
    await user.save();

    req.flash("success", "Password has been updated! You can now sign in.");
    return res.redirect("/user/signin");
  } catch (error) {
    logger.error("Reset Password Error:", error);
    req.flash("error", "Something went wrong.");
    return res.redirect("/user/forgot-password");
  }
});

// ⚙️ Email preferences, for someone who is logged in.
//
// A page of its own rather than a field on /user/edit, because that form sits
// behind a 24-hour cooldown: a reader who happened to change their name this
// morning would be told to come back tomorrow to stop getting email, which is
// not an acceptable answer to "please stop emailing me".
// The switches on that page, and the copy for each. One list so the page, the
// save handler and the unsubscribe confirmation cannot disagree about which
// kinds of mail exist.
const EMAIL_PREFS = [
  {
    key: "emailOnNewPost",
    kind: "new-post",
    label: "New posts from people you follow",
    help: "One email when someone you follow publishes.",
  },
  {
    key: "emailOnComment",
    kind: "comment",
    label: "Comments and replies",
    help: "When someone comments on your post or replies to you.",
  },
  {
    key: "emailOnNewsletter",
    kind: "newsletter",
    label: "Notes from people you follow",
    help: "Occasional emails a writer you follow sends to their followers (at most one a week from each).",
  },
  {
    key: "emailOnFollow",
    kind: "follow",
    label: "New followers",
    help: "When someone starts following you.",
  },
  {
    key: "emailOnWeeklyDigest",
    kind: "digest",
    label: "Your weekly summary",
    help: "Once a week, how many people read your posts. Only sent when there is something to report.",
  },
];

const prefsOf = (user) =>
  EMAIL_PREFS.map((p) => ({
    ...p,
    // Absent means on: the defaults in the schema only apply to documents
    // written since the field existed.
    enabled: !(user.notificationPreferences && user.notificationPreferences[p.key] === false),
  }));

router.get("/email-preferences", asyncRoute(async (req, res) => {
  if (!req.user || !req.user._id) return res.redirect("/user/signin");
  const user = await User.findById(req.user._id).select("notificationPreferences").lean();
  if (!user) return res.redirect("/user/signin");
  return res.render("email-preferences", { prefs: prefsOf(user) });
}));

router.post("/email-preferences", asyncRoute(async (req, res) => {
  if (!req.user || !req.user._id) return res.status(401).json({ error: "Unauthorized access!" });

  // Checkboxes submit nothing when unticked and a browser can send "on", "true"
  // or "1" when ticked, so read it as "anything but an explicit off".
  const isOn = (raw) => raw === true || raw === "true" || raw === "on" || raw === "1";

  const update = {};
  for (const p of EMAIL_PREFS) {
    if (Object.prototype.hasOwnProperty.call(req.body, p.key)) {
      update[`notificationPreferences.${p.key}`] = isOn(req.body[p.key]);
    }
  }
  // An empty body would otherwise be an updateOne with no $set, which throws.
  if (Object.keys(update).length === 0) {
    return res.status(400).json({ error: "No known preference was given." });
  }

  await User.updateOne({ _id: req.user._id }, { $set: update });

  const fresh = await User.findById(req.user._id).select("notificationPreferences").lean();
  return res.json({
    ok: true,
    // Keyed by field so the page can reconcile every switch, not just the one
    // that was clicked.
    prefs: Object.fromEntries(prefsOf(fresh).map((p) => [p.key, p.enabled])),
  });
}));

// ✉️ Newsletter: an author emails a short note to their followers.
//
// Limited to one send per NEWSLETTER_COOLDOWN_DAYS, so following someone can't
// turn into a daily mailing list. Delivery runs as a background job; the page
// shows the history with live counts.
const NEWSLETTER_COOLDOWN_DAYS = Number(process.env.NEWSLETTER_COOLDOWN_DAYS) || 7;
const Newsletter = require("../models/newsletter");

async function newsletterState(userId) {
  const me = await User.findById(userId).select("fullName email isVerified followers").lean();
  if (!me) return null;
  const [reach, history] = await Promise.all([
    User.countDocuments({
      _id: { $in: me.followers || [] },
      isVerified: true,
      email: { $exists: true, $ne: "" },
      "notificationPreferences.emailOnNewsletter": { $ne: false },
    }),
    Newsletter.find({ authorId: userId }).sort({ createdAt: -1 }).limit(20).lean(),
  ]);
  const last = history[0];
  const nextAllowedAt = last
    ? new Date(new Date(last.createdAt).getTime() + NEWSLETTER_COOLDOWN_DAYS * 864e5)
    : null;
  return {
    me,
    followerCount: (me.followers || []).length,
    reach,
    history,
    nextAllowedAt: nextAllowedAt && nextAllowedAt > new Date() ? nextAllowedAt : null,
  };
}

router.get("/newsletter", require("../services/unlocks").requireFeature("newsletter"), asyncRoute(async (req, res) => {
  if (!req.user) return res.redirect("/user/signin");
  const state = await newsletterState(req.user._id);
  if (!state) return res.redirect("/user/signin");
  return res.render("newsletter", {
    title: "Email your followers - Lumina",
    ...state,
    cooldownDays: NEWSLETTER_COOLDOWN_DAYS,
    draft: { subject: "", body: "" },
    searchQuery: "",
  });
}));

router.post("/newsletter", require("../services/unlocks").requireFeature("newsletter"), asyncRoute(async (req, res) => {
  if (!req.user) return res.redirect("/user/signin");
  const subject = String(req.body.subject || "").trim().slice(0, 150);
  const body = String(req.body.body || "").trim().slice(0, 10000);
  const isTest = req.body.action === "test";

  const state = await newsletterState(req.user._id);
  if (!state) return res.redirect("/user/signin");

  const fail = (status, message) => res.status(status).render("newsletter", {
    title: "Email your followers - Lumina",
    ...state,
    cooldownDays: NEWSLETTER_COOLDOWN_DAYS,
    draft: { subject, body },
    error: [message],
    searchQuery: "",
  });

  if (!subject) return fail(400, "Add a subject line.");
  if (body.length < 20) return fail(400, "Write a little more — at least a sentence or two.");

  const baseUrl = emailBaseUrl();

  if (isTest) {
    // Exactly what followers will get, sent only to the author.
    try {
      const { sendNewsletterEmail } = require("../services/emailService");
      const { linkFor } = require("../utils/unsubscribe");
      await sendNewsletterEmail(state.me.email, {
        authorName: state.me.fullName,
        subject,
        body,
        authorUrl: `${baseUrl}/user/profile/${state.me._id}`,
        unsubscribeUrl: linkFor(state.me._id, "newsletter", baseUrl),
      });
    } catch (err) {
      logger.error("⚠️ Newsletter test send failed:", err.message);
      return fail(502, "The test email couldn't be sent. Check the mail settings and try again.");
    }
    return res.status(200).render("newsletter", {
      title: "Email your followers - Lumina",
      ...state,
      cooldownDays: NEWSLETTER_COOLDOWN_DAYS,
      draft: { subject, body },
      success_msg: [`Test sent to ${state.me.email}. Nothing went to your followers.`],
      searchQuery: "",
    });
  }

  if (!state.me.isVerified) return fail(403, "Verify your email address before emailing followers.");
  if (state.nextAllowedAt) {
    return fail(429, `You can send your next note on ${state.nextAllowedAt.toDateString()}.`);
  }
  if (state.reach === 0) {
    return fail(400, "None of your followers can receive email yet, so there's nobody to send this to.");
  }

  const note = await Newsletter.create({ authorId: state.me._id, subject, body });
  const { enqueue } = require("../services/queue");
  enqueue("newsletter", { newsletterId: String(note._id) }, { attempts: 1 });
  logger.info("✉️ Newsletter queued by %s for %d followers", String(state.me._id), state.reach);

  req.flash("success", `Sending to ${state.reach} follower${state.reach === 1 ? "" : "s"}.`);
  return res.redirect("/user/newsletter");
}));

// 📭 Unsubscribe from one kind of email.
//
// Reachable with no account session at all: whoever holds the link proves, by
// the HMAC in it, that they are the owner of that address. That is the whole
// point — the person who wants the mail to stop should never be asked to log in
// first, and the readers most likely to click this are the ones least likely to
// still remember a password.
//
// Two methods for one URL:
//   POST — RFC 8058 one-click. Gmail and Yahoo require this of bulk senders and
//          call it themselves from the "Unsubscribe" button in their own UI, so
//          it must answer plainly and never redirect or render.
//   GET  — the link in the footer, for a human. Acts immediately and offers an
//          undo, rather than asking for a confirmation the reader did not come
//          here to give.
const unsubscribeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: "Too many requests. Please try again later.",
  standardHeaders: true,
  legacyHeaders: false,
  store: makeRateLimitStore("rl:unsub:"),
});

async function applyUnsubscribe(req, enabled) {
  const { verify, KINDS } = require("../utils/unsubscribe");
  const { kind, userId, token } = req.params;

  const field = Object.prototype.hasOwnProperty.call(KINDS, kind) ? KINDS[kind] : null;
  // 24 hex chars exactly: isValid() also accepts any 12-character string, which
  // would turn a typo into a cast error instead of a clean rejection.
  if (!field || !/^[a-f\d]{24}$/i.test(String(userId)) || !verify(userId, kind, token)) {
    return { ok: false };
  }

  const result = await User.updateOne({ _id: userId }, { $set: { [field]: enabled } });
  // An unsubscribe for an account that no longer exists is still a success from
  // the reader's point of view: the mail has stopped.
  return { ok: true, found: result.matchedCount > 0 };
}

router.post("/unsubscribe/:kind/:userId/:token", unsubscribeLimiter, asyncRoute(async (req, res) => {
  const { ok } = await applyUnsubscribe(req, false);
  // text/plain, no redirect: the caller is a mail provider's robot, which reads
  // the status code and discards the body.
  if (!ok) return res.status(400).type("text/plain").send("Invalid unsubscribe link.");
  logger.info("📭 One-click unsubscribe: %s", req.params.kind);
  return res.status(200).type("text/plain").send("You have been unsubscribed.");
}));

router.get("/unsubscribe/:kind/:userId/:token", unsubscribeLimiter, asyncRoute(async (req, res) => {
  // ?resubscribe=1 is the undo on the page below. It reuses the same link and
  // the same token, so the undo needs no second secret and no login either.
  const resubscribe = req.query.resubscribe === "1";
  const { ok } = await applyUnsubscribe(req, resubscribe);

  // What this link actually switched off, in the reader's words. Falls back to
  // something true but vague rather than naming the wrong kind of mail.
  const pref = EMAIL_PREFS.find((p) => p.kind === req.params.kind);
  const what = pref ? pref.label.toLowerCase() : "these emails";

  if (!ok) {
    return res.status(400).render("unsubscribed", {
      ok: false,
      resubscribed: false,
      undoUrl: null,
      what,
    });
  }

  logger.info("📭 Unsubscribe page: %s (resubscribe=%s)", req.params.kind, resubscribe);
  const { kind, userId, token } = req.params;
  return res.render("unsubscribed", {
    ok: true,
    resubscribed: resubscribe,
    what,
    undoUrl: resubscribe
      ? null
      : `/user/unsubscribe/${encodeURIComponent(kind)}/${userId}/${token}?resubscribe=1`,
  });
}));

router.get("/logout", (req, res, next) => {
  req.logout((err) => {
    if (err) {
      return next(err);
    }
    return res.clearCookie("token").redirect("/");
  });
});

// 🤖 Connect an agent: access tokens for /mcp (routes/mcp.js).
//
// A token is shown once, in the response to the POST that made it, and never
// stored in the session or a flash message: only its hash is kept.
const agentTokens = require("../services/agentTokens");

const mcpUrl = (req) =>
  (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "") + "/mcp";

async function renderAgents(req, res, extra = {}) {
  const [tokens, actions] = await Promise.all([
    agentTokens.listTokens(req.user._id),
    agentTokens.recentActions(req.user._id),
  ]);
  res.set("Cache-Control", "no-store");
  return res.render("agents", {
    tokens,
    actions,
    mcpUrl: mcpUrl(req),
    canPublish: !!req.user.isVerified,
    newToken: null,
    error: null,
    ...extra,
  });
}

router.get("/agents", asyncRoute(async (req, res) => {
  if (!req.user || !req.user._id) return res.redirect("/user/signin");
  return renderAgents(req, res);
}));

router.post("/agents", asyncRoute(async (req, res) => {
  if (!req.user || !req.user._id) return res.redirect("/user/signin");
  let scopes = req.body.scopes || [];
  if (!Array.isArray(scopes)) scopes = [scopes];
  // Publishing straight from an agent needs a verified email, like publishing does.
  if (!req.user.isVerified) scopes = scopes.filter((s) => s !== "publish");
  try {
    const { token, doc } = await agentTokens.createToken(req.user._id, { name: req.body.name, scopes });
    return renderAgents(req, res, { newToken: { token, name: doc.name, scopes: doc.scopes } });
  } catch (err) {
    if (err.status !== 400) throw err;
    return renderAgents(req, res, { error: err.message });
  }
}));

router.post("/agents/:id/revoke", asyncRoute(async (req, res) => {
  if (!req.user || !req.user._id) return res.redirect("/user/signin");
  if (!mongoose.isValidObjectId(req.params.id)) return res.redirect("/user/agents");
  const done = await agentTokens.revokeToken(req.user._id, req.params.id);
  req.flash(done ? "success" : "error", done ? "Done. That agent can no longer reach your account." : "That was already disconnected.");
  return res.redirect("/user/agents");
}));

module.exports = router;
