const dotenv = require("dotenv");
dotenv.config();

const express = require("express");
const compression = require("compression"); // 🚀 Performance
const logger = require("./services/logger"); // 📝 Structured Logger
const cookieParser = require("cookie-parser");
const app = express();
const path = require("path");
const session = require("express-session");
const MongoStore = require("connect-mongo");
const svgCaptcha = require("svg-captcha");
const mongoose = require("mongoose");
const moment = require("moment");
const flash = require("./utils/flash");
const { csrfSync } = require("csrf-sync"); // Maintained, CommonJS, session-based CSRF (Vercel/serverless-safe)
const { optimizeImage } = require("./services/imageHelper");
const aiRoute = require("./routes/ai");
const socketio = require("socket.io");
const helmet = require("helmet");
const passport = require("passport"); // ✅ Required since we use passport.initialize()
require("./services/passport"); // ✅ Import the strategy configuration


const checkForAuthenticationCookie = require("./middleware/authentication");

const Blog = require("./models/blog");
const Comment = require("./models/comment");
const User = require("./models/user");
const Notification = require("./models/Notification");

const userRoute = require("./routes/user");
const blogRoute = require("./routes/blog");
const notificationsRoute = require("./routes/notifications");
const staticRoute = require("./routes/static");
const highlightsRoute = require("./routes/highlights");
const adminRoute = require("./routes/admin"); // 🛡️ Import Admin Route

// MongoDB Connection
// In production there's no sensible local fallback — failing fast beats silently
// pointing at a localhost database that isn't there. (The old `if (!URI)` check
// below the fallback could never fire.)
if (!process.env.MONGODB_URL && process.env.NODE_ENV === "production") {
  throw new Error("❌ MONGODB_URL is not defined. Please set it.");
}
const URI = process.env.MONGODB_URL || "mongodb://localhost:27017/blogiFy";


// In tests, the test suite manages its own in-memory MongoDB connection.
if (process.env.NODE_ENV !== "test") {
  mongoose
    .connect(URI, {
      // 🧱 Phase-2 scaling: a bounded connection pool, reused across requests
      // (and across serverless invocations on a warm instance), so we don't open
      // a fresh connection per request or storm Atlas on cold starts.
      maxPoolSize: Number(process.env.MONGO_POOL_SIZE) || 10,
      minPoolSize: 0,
      maxIdleTimeMS: 60000,
      serverSelectionTimeoutMS: 10000,
      socketTimeoutMS: 45000,
    })
    .then(() => logger.info("✅ MongoDB connected successfully."))
    .catch((error) => logger.error("❌ Error connecting to MongoDB:", error.message));
}

// Optional MongoClient ping check (non-blocking)
const { MongoClient, ServerApiVersion } = require("mongodb");
const testClient = new MongoClient(URI, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  }
});

async function pingMongoDB() {
  try {
    await testClient.connect();
    await testClient.db("admin").command({ ping: 1 });
    logger.info("✅ Pinged your MongoDB deployment successfully.");
  } catch (err) {
    logger.error("❌ MongoDB ping failed:", err.message);
  } finally {
    await testClient.close();
  }
}

// Diagnostic only — skip in production (avoids a second DB connection on every
// serverless cold start) and in tests.
if (process.env.NODE_ENV !== "test" && process.env.NODE_ENV !== "production") pingMongoDB();

const port = process.env.PORT || 8000;

// View Engine Setup
app.set("view engine", "ejs");
app.set("views", path.resolve("./views"));

// Trust Proxy for Render/Heroku
app.set("trust proxy", 1);

// Middleware
app.use(compression()); // 🚀 Enable Gzip/Brotli Compression

// 🧱 Phase-5: time every request (rate / latency / errors) for Prometheus.
const metrics = require("./services/metrics");
app.use(metrics.httpMetricsMiddleware);

// 🩺 Shallow health check for the load balancer / keep-alive ping (fast).
app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok", uptime: process.uptime() });
});

// 🩺 Deep health check — verifies Mongo + Redis so monitoring can alert on outages.
app.get("/healthz", async (req, res) => {
  const mongo = mongoose.connection.readyState === 1 ? "up" : "down";
  const redisSvcLocal = require("./services/redis");
  let redis = "disabled";
  if (redisSvcLocal.isDegraded()) {
    // Reachable-or-not, we've stopped relying on it and are serving from the
    // in-process fallbacks. That's healthy-but-reduced, not an outage.
    redis = "degraded";
  } else if (redisSvcLocal.enabled) {
    try { await redisSvcLocal.client.ping(); redis = "up"; } catch (_) { redis = "down"; }
  }
  const ok = mongo === "up" && redis !== "down";
  res.status(ok ? 200 : 503).json({ status: ok ? "ok" : "degraded", mongo, redis, uptime: process.uptime() });
});

// 📈 Prometheus metrics. Guard with METRICS_TOKEN (Bearer) when set so it isn't public.
app.get("/metrics", async (req, res) => {
  if (process.env.METRICS_TOKEN && req.get("authorization") !== `Bearer ${process.env.METRICS_TOKEN}`) {
    return res.status(401).end();
  }
  try {
    res.set("Content-Type", metrics.register.contentType);
    res.end(await metrics.register.metrics());
  } catch (e) {
    res.status(500).end(e.message);
  }
});

// 🔐 Per-request CSP nonce for inline <script> blocks. This lets us drop
// 'unsafe-inline' and 'unsafe-eval' from script-src (so injected <script>
// tags can't execute). Must run before helmet so the directive can read it.
const crypto = require("crypto");
app.use((req, res, next) => {
  res.locals.cspNonce = crypto.randomBytes(16).toString("base64");
  next();
});

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: [
        "'self'",
        (req, res) => `'nonce-${res.locals.cspNonce}'`,
        "https://cdn.jsdelivr.net",
        "https://cdnjs.cloudflare.com",
        "https://kit.fontawesome.com",
        "https://www.googletagmanager.com",
        "https://analytics.ahrefs.com",
        "https://cdn.quilljs.com",
        "https://unpkg.com"
      ],
      scriptSrcAttr: ["'none'"], // inline event handlers fully removed (delegated via /javascript/app.js)
      styleSrc: [
        "'self'",
        "'unsafe-inline'",
        "https://fonts.googleapis.com",
        "https://cdnjs.cloudflare.com",
        "https://cdn.jsdelivr.net",
        "https://maxcdn.bootstrapcdn.com",
        "https://kit.fontawesome.com",
        "https://cdn.quilljs.com",
        "https://unpkg.com"
      ],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net", "https://ka-f.fontawesome.com", "https://r2cdn.perplexity.ai"],
      imgSrc: ["'self'", "data:", "https:", "https://api.dicebear.com"],
      // Videos in posts are uploaded to Cloudinary (POST /blog/editor-video);
      // blob: lets the editor preview a file before it finishes uploading.
      mediaSrc: ["'self'", "https://res.cloudinary.com", "blob:"],
      // The only frames a post may contain: YouTube (privacy-enhanced domain)
      // and Vimeo players. utils/sanitize.js enforces the same two hosts.
      frameSrc: ["'self'", "https://www.youtube-nocookie.com", "https://player.vimeo.com"],
      connectSrc: [
        "'self'",
        "wss:",
        "ws:",
        "https://ka-f.fontawesome.com",
        "https://cdn.jsdelivr.net",
        "https://cdnjs.cloudflare.com",
        "https://unpkg.com",
        "https://analytics.ahrefs.com",
        "https://www.google-analytics.com",
        "https://region1.google-analytics.com",
        // Allow the real-time host (HTTP polling + WebSocket) when configured.
        ...(process.env.SOCKET_URL ? [process.env.SOCKET_URL, process.env.SOCKET_URL.replace(/^http/, "ws")] : [])
      ],
    },
  },
}));
app.use(cookieParser());

// 🧹 Scanners probe every site for WordPress and leaked config files
// (/xmlrpc.php, /wp-login.php, /.env, /.git/config). Lumina has none of these,
// so answer 404 here, before sessions and CSRF, instead of logging each probe
// as a form-token error.
const PROBE_RE = /(\.php\d?$|^\/wp-|^\/\.(env|git|aws|ssh|svn|hg|DS_Store)(\/|$)|^\/(cgi-bin|phpmyadmin)(\/|$))/i;
app.use((req, res, next) => {
  if (PROBE_RE.test(req.path)) return res.status(404).type("text/plain").send("Not found");
  next();
});

// 🌐 Embeds + public API: used from OTHER sites, so they opt out of helmet's
// same-origin resource policy, and sit above the auth/session layers because
// they never need to know who is asking (and must not set cookies).
app.use("/embed", express.static(path.resolve("./public/embed"), {
  maxAge: "1h",
  setHeaders: (res) => {
    res.set("Cross-Origin-Resource-Policy", "cross-origin");
    res.set("Access-Control-Allow-Origin", "*");
  },
}));
app.use("/api", require("./routes/publicApi"));
// 🤖 MCP server for AI agents (routes/mcp.js). Bearer-token auth only, so it
// sits here too: no session, cookie or CSRF layer applies to it.
// The connector address is often pasted with the full stop from the sentence
// around it ("https://llumina.online/mcp."). That went on to the CSRF check and
// failed. 308 keeps the method and body, so the app's POST lands on /mcp.
app.all(/^\/mcp\.+\/?$/, (req, res) => res.redirect(308, "/mcp"));
app.use("/mcp", require("./routes/mcp"));
// 🔑 OAuth for /mcp (services/oauthServer.js): /.well-known metadata,
// /register, /authorize, /token and /revoke, so apps that only take a URL
// (Claude on the web) can connect. The consent page is /oauth below.
app.use(require("./services/oauthServer").buildRouter());

// 📱 PWA: the service worker and manifest must be revalidated, not cached for a
// year like other static files, or a new service worker would never reach
// installed copies of the app.
app.get(["/sw.js", "/manifest.webmanifest"], (req, res, next) => {
  res.set("Cache-Control", "no-cache");
  if (req.path === "/sw.js") res.set("Service-Worker-Allowed", "/");
  next();
});

// 🚀 Static assets, served BEFORE anything that touches the database.
//
// This used to sit below checkForAuthenticationCookie, which does a
// `User.findById` on every request that carries an auth cookie -- so for a
// signed-in reader every stylesheet, script and image on the page cost one
// round trip to Atlas as well. A post page pulls ~19 assets, so one page view
// was ~19 redundant user lookups. None of them needs to know who is asking.
//
// It is also above the session, CSRF, flash and passport layers for the same
// reason: a file on disk needs none of them.
// The icon set (scripts/build-icons.js): content-hashed file names, so they
// never change under the same URL and browsers need not ask again.
app.use("/icons", express.static(path.resolve("./public/icons"), {
  maxAge: "1y",
  immutable: true,
  etag: false,
  index: false,
}));
app.locals.iconsCss = (() => {
  try {
    return require("./public/icons/manifest.json").css;
  } catch (e) {
    logger.warn("⚠️ public/icons/manifest.json is missing; run npm run build:icons");
    return null;
  }
})();

app.use(express.static(path.resolve("./public"), {
  maxAge: '1y',
  etag: false
}));

// 📦 Front-end libraries, served from node_modules instead of four CDNs.
//
// Every page used to open connections to cdn.jsdelivr.net, cdnjs.cloudflare.com,
// unpkg.com and fonts.googleapis.com/fonts.gstatic.com before it could draw:
// each one a DNS lookup and a TLS handshake (on a phone, 100-300ms apiece), and
// the Bootstrap, icon and font stylesheets blocked the first paint until they
// arrived. Served from here they share the page's own connection.
//
// The version is part of the URL (app.locals.vendor), so a year-long immutable
// cache is safe: upgrading a package changes every URL that points at it.
const VENDOR = (() => {
  // Read from the folder, not require("pkg/package.json"): packages with an
  // "exports" map (chart.js) refuse that subpath.
  const dirOf = (pkg) => path.join(__dirname, "node_modules", pkg);
  const v = (pkg) => JSON.parse(require("fs").readFileSync(path.join(dirOf(pkg), "package.json"), "utf8")).version;
  const mounts = {
    bootstrap: ["bootstrap", "dist"],
    // Full Font Awesome, only as a fallback if the cut-down set is missing.
    fontawesome: ["@fortawesome/fontawesome-free", ""],
    lenis: ["@studio-freight/lenis", "dist"],
    quill: ["quill", "dist"],
    chartjs: ["chart.js", "dist"],
    hljs: ["@highlightjs/cdn-assets", ""],
    inter: ["@fontsource-variable/inter", "files"],
  };
  const urls = {};
  for (const [key, [pkg, sub]] of Object.entries(mounts)) {
    try {
      const base = `/vendor/${key}@${v(pkg)}`;
      const dir = path.join(dirOf(pkg), sub);
      app.use(base, express.static(dir, { maxAge: "1y", immutable: true, etag: false, index: false }));
      urls[key] = base;
    } catch (e) {
      logger.warn(`⚠️ Could not mount ${pkg}: ${e.message}`);
    }
  }
  return urls;
})();
app.locals.vendor = VENDOR;

// Serve DOMPurify from node_modules instead of a CDN. The blog page sanitises and
// injects the article body with it, so a blocked/unreachable CDN meant the post
// body never rendered at all. Local + versioned also removes the need for an SRI
// hash on a third-party script. (Up here, with the other static files, so it
// never waits on the signed-in user lookup below.)
app.use(
  "/vendor/dompurify",
  express.static(path.join(__dirname, "node_modules", "dompurify", "dist"), { maxAge: "1y" })
);

app.use(checkForAuthenticationCookie("token"));

// 📈 Reading signals (read time + scroll depth) for the ML features. Needs to
// know the signed-in reader, but not a session — see routes/signals.js.
app.use("/signals", require("./routes/signals"));

// 🧱 Phase-3 scaling: anonymous GETs to public pages (landing + a published blog)
// can be served cookie-less and cached by a CDN. Mark them so the session/CSRF/
// flash/passport layers below are skipped (no Set-Cookie), and tag the response
// cacheable. Logged-in or interactive requests are untouched (and carry a cookie,
// so a CDN rule bypasses cache for them). See docs/SCALING.md.
// Post pages eligible for the anonymous page cache. Two shapes: the canonical
// slug ("my-post-a1b2c3") and the legacy ObjectId permalink, which is still
// served (as a 301) and so is still worth caching.
//
// This has to be decided from the path alone, before any database lookup, which
// is why slugs carry a six-hex suffix: it is what separates a post from its
// sibling routes under /blog (drafts, add-new, search, featured, trending,
// preview). Without the suffix requirement this pattern would match /blog/drafts
// and cache an anonymous visitor's redirect-to-login as if it were a post.
const PUBLIC_BLOG_RE = /^\/blog\/(?:[a-f\d]{24}|[a-z\d]+(?:-[a-z\d]+)*-[a-f\d]{6})$/i;

// The other pages that are the same HTML for every anonymous visitor.
//
// These render no user data at all, yet each one was costing a full EJS render
// on every hit -- measured at 516-806ms from production for /mission, a page
// with no database query in it. The feeds do query Mongo, which is more reason
// to cache them, not less.
// Deliberately not /rss.xml or /sitemap.xml. They do query Mongo, but the page
// cache has no way to know a post was just published, so a new post would stay
// out of the feed for a minute -- and nothing here is on a reader's critical
// path anyway, since those two URLs are fetched by crawlers, not people.
const PUBLIC_STATIC_PATHS = new Set([
  "/about",
  "/mission",
  "/privacy",
  "/terms",
  "/topics",
  "/reads",
]);
// ⚡ Also the same for every signed-out visitor: a writer's public profile and a
// topic's first page. They query Mongo on every hit (two to three round trips)
// and change only when a post does -- which busts the cache -- or within the
// 60 second TTL otherwise.
const PUBLIC_PAGE_RE = /^\/(?:user\/profile\/[a-f\d]{24}|topics\/[a-z\d]+(?:-[a-z\d]+)*)$/i;
const AUTH_FORM_RE = /^\/user\/(signin|signup|forgot-password|reset-password)(\/|$)/;
app.use((req, res, next) => {
  // No query string, deliberately.
  //
  // The cache key below is the path with the query stripped, so /?category=tech
  // and / share one entry although they render different HTML — whichever was
  // requested first would be served to both for the rest of the TTL. The same
  // applies to /blog/<slug>?published=1, which renders the author's share panel
  // and must never be stored as the page every reader gets.
  //
  // Keying on the full URL instead would cache a page per query string, which
  // hands anyone with a URL bar an easy way to fill a bounded in-memory map.
  // Caching only the bare path keeps the hot path — the landing page and a post
  // read straight from a link — and simply does not cache the rest.
  const hasQuery = req.originalUrl.indexOf("?") !== -1;
  // The one exception: the signed-out landing page reads nothing from the query
  // string (the route renders the same page for "/?category=x" as for "/"), so
  // links carrying ?category=, ?utm_source= and the like can share the "/" entry.
  const landing = req.path === "/";

  if (req.method === "GET" && !req.user && (!hasQuery || landing) &&
      (landing || PUBLIC_BLOG_RE.test(req.path) || PUBLIC_STATIC_PATHS.has(req.path) ||
       PUBLIC_PAGE_RE.test(req.path))) {
    req.publicCache = true;
    // Browsers: keep a copy, but ask the server before every reuse.
    //
    // This used to be `public, s-maxage=60, stale-while-revalidate=300`, aimed
    // at a CDN. Browsers ignore s-maxage, but Safari and Firefox do honour
    // stale-while-revalidate: they showed their stored copy of the signed-out
    // page at once and fetched the fresh one in the background. Signing in
    // redirects to "/", so the reader landed on the page they had just left,
    // still saying "Sign In" -- and only after clicking it again (which
    // bounces straight back to "/", fresh this time) did they look signed in.
    // `no-cache` makes the browser revalidate with the ETag instead: a 304
    // when nothing changed, the signed-in page when it did.
    res.set("Cache-Control", "public, no-cache");
    // An edge cache in front of the app (Cloudflare reads this header and
    // does not pass it on to the browser) may still keep the page briefly.
    res.set("CDN-Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  } else if (req.method === "GET" && !req.user && AUTH_FORM_RE.test(req.path)) {
    // The sign-in and sign-up forms carry a CSRF token bound to this visitor's
    // session. A copy restored from the browser cache (back button, a
    // reopened tab) holds a token for a session that may be gone, and the
    // submit then fails with "Session expired". Always fetch them fresh.
    res.set("Cache-Control", "no-store");
  } else if (req.method === "GET" && req.user) {
    // Say out loud that a signed-in response is nobody else's.
    //
    // It used to send no Cache-Control at all, which is only safe for as long
    // as every cache in front of the app guesses conservatively. A CDN told to
    // "cache everything" would happily store one reader's page -- their name in
    // the nav, their like state, their CSRF token -- and hand it to the next
    // person. This is what makes an edge cache rule safe to turn on.
    // `private` is the directive that matters: it bars every shared cache,
    // which is the whole point. Not `no-store` -- that also bars the browser's
    // back/forward cache, so returning to a page you just left would re-fetch
    // it, making the signed-in experience slower in the name of safety it did
    // not need. `no-cache` keeps the entry and revalidates before reuse.
    res.set("Cache-Control", "private, no-cache");
  }
  next();
});

// 👁️ Count the read HERE, above the page cache.
//
// The cache below answers an anonymous hit without ever running the blog route,
// so counting inside that route missed the most common read on the site. This
// runs first, for cached and uncached reads alike, signed in or not.
//
// Not awaited: a view count must never add latency to a page read, least of all
// on the cache fast path whose entire purpose is to answer in under a
// millisecond. countView never rejects.
const { countView } = require("./services/viewCounter");
const BLOG_READ_RE = /^\/blog\/([a-f\d]{24}|[a-z\d]+(?:-[a-z\d]+)*-[a-f\d]{6})$/i;
app.use((req, res, next) => {
  if (req.method === "GET") {
    const match = BLOG_READ_RE.exec(req.path);
    if (match) countView(req, match[1]);
  }
  next();
});

// ⚡ In-process HTML micro-cache for those anonymous public pages — serves repeat
// hits from memory (<1ms) instead of re-querying Mongo and re-rendering EJS.
const pageCache = require("./services/pageCache");
app.use((req, res, next) => {
  if (!req.publicCache || !pageCache.enabled()) return next();
  // Capture the full path HERE (app level). Inside a mounted router req.path becomes
  // relative, so we must key get + set off the same captured value.
  const key = req.originalUrl.split("?")[0];
  const hit = pageCache.get(key);
  if (hit) {
    res.set("Content-Type", hit.type);
    res.set("X-Cache", "HIT");
    // 🔐 The cached HTML still carries the nonce from the render that produced
    // it, but helmet has already written a CSP header containing *this*
    // request's fresh nonce. Left alone the two disagree and the browser blocks
    // every inline <script> in the page — including the one on /blog/:id that
    // injects the article body, so the post would render empty. Re-point the
    // header at the nonce that's actually in the markup we're about to send.
    if (hit.nonce && res.locals.cspNonce) {
      const csp = res.get("Content-Security-Policy");
      if (csp) {
        res.set(
          "Content-Security-Policy",
          csp.split(`'nonce-${res.locals.cspNonce}'`).join(`'nonce-${hit.nonce}'`)
        );
      }
      res.locals.cspNonce = hit.nonce;
    }
    return res.send(hit.body);
  }
  res.set("X-Cache", "MISS");
  const origSend = res.send.bind(res);
  const renderNonce = res.locals.cspNonce;
  res.send = (body) => {
    try {
      if (res.statusCode === 200 && typeof body === "string") {
        pageCache.set(key, body, res.get("Content-Type") || "text/html; charset=utf-8", renderNonce);
      }
    } catch (_) {}
    return origSend(body);
  };
  next();
});

// Body size.
//
// The default is 100kb, which is plenty for a login form and nowhere near
// enough for a blog editor: a long article's HTML passes it on its own, and the
// preview POST also carries a cover image the author picked but has not
// uploaded yet, as a data URL. Past the limit the request did not fail
// politely — it reached the error handler and came back as a 500, so previewing
// a long post simply did not work.
//
// 3mb leaves room for a post plus a cover under the 5MB upload cap, without
// inviting someone to post a video as a form field.
const BODY_LIMIT = process.env.BODY_LIMIT || "3mb";
app.use(express.urlencoded({ extended: true, limit: BODY_LIMIT }));
app.use(express.json({ limit: BODY_LIMIT }));

app.use((req, res, next) => {
  res.locals.user = req.user || null;
  // Real-time (Socket.io) config. `socketUrl` points the client at a persistent
  // real-time host when set; otherwise same-origin. `realtimeEnabled` is false on
  // Vercel (serverless can't hold WebSockets) unless a SOCKET_URL is given, so the
  // client doesn't even try to connect there — no failed requests, no console noise.
  res.locals.socketUrl = process.env.SOCKET_URL || "";
  res.locals.realtimeEnabled = !!process.env.SOCKET_URL || process.env.VERCEL !== "1";
  res.locals.path = req.path;
  // Last-resort origin for canonical/og tags when neither BASE_URL nor
  // RENDER_EXTERNAL_URL is set: the host this request actually arrived on,
  // which is never wrong, unlike a hardcoded domain. `trust proxy` is on, so
  // req.protocol is the client-facing scheme behind Render's proxy.
  res.locals.requestOrigin = `${req.protocol}://${req.get("host")}`;
  // Lets the account menu mark the page the reader is on.
  res.locals.currentPath = req.path;
  // Auth pages are a form and nothing else, so they skip two libraries they can
  // never use: Socket.io (its init in partials/nav requires a logged-in user, and
  // these routes are only reachable while anonymous) and Lenis smooth-scroll (the
  // form is a single viewport). That drops ~14KB of JS and two third-party
  // connections from the sign-in path without changing a pixel.
  res.locals.leanChrome = /^\/user\/(signin|signup|forgot-password|reset-password|reset-sent|verify-sent)/.test(req.path);
  res.locals.canonicalPath = req.path; // 🔍 SEO: Canonical URL for all pages
  // Hide the "Continue with Google" button when the strategy isn't configured.
  res.locals.googleAuthEnabled = require("./services/passport").googleEnabled;
  app.locals.optimizeImage = optimizeImage;

  // 🔍 SEO: Set default title & meta based on route patterns
  const seoDefaults = {
    '/': { title: 'Lumina - The Voice of the Bold', metaDescription: 'Discover fresh perspectives and trending stories on technology, creativity, and innovation. Join the vibrant community of bold thinkers and creators today!...' },
    '/user/signin': { title: 'Sign In - Lumina', metaDescription: 'Sign in to your Lumina account to read, write, and share your unique stories with the world. Join our growing community of passionate creators today!...', noIndex: true },
    '/user/signup': { title: 'Sign Up - Lumina', metaDescription: 'Create your free Lumina account and start publishing your stories to a global audience. Experience a minimalist platform designed for focused writing!...', noIndex: true },
    '/user/forgot-password': { title: 'Forgot Password - Lumina', metaDescription: 'Reset your Lumina account password securely to regain access to your profile, saved stories, and personalized reading recommendations from our platform!...', noIndex: true },
    '/user/profile': { title: 'My Profile - Lumina', metaDescription: 'Manage your Lumina profile, view your published stories, track your reading activity, and connect with other writers in our vibrant creative community!...', noIndex: true },
    '/user/edit-profile': { title: 'Edit Profile - Lumina', metaDescription: 'Update your Lumina profile settings, bio, and social links to customize how you present your stories and connect with our passionate reading community!...', noIndex: true },
    '/user/bookmarks': { title: 'My Bookmarks - Lumina', metaDescription: 'Access your saved reading list on Lumina. Revisit your favorite stories, essays, and articles collected from our diverse community of brilliant writers!...', noIndex: true },
    '/blog/add-new': { title: 'New Story - Lumina', metaDescription: 'Write and publish a new story on Lumina. Our distraction-free editor helps you focus on your ideas and share your unique perspective with the world!...', noIndex: true },
    '/blog/drafts': { title: 'My Drafts - Lumina', metaDescription: 'Continue working on your unpublished drafts. Refine your ideas, preview your formatting, and prepare your next great story for publication on Lumina!...', noIndex: true },
    '/about': { title: 'About - Lumina', metaDescription: 'Learn about Lumina — the minimalist blogging platform where ideas come to life. Discover our mission to empower creators and foster meaningful conversations!...', },
    '/privacy': { title: 'Privacy Policy - Lumina', metaDescription: 'Read how Lumina protects your data and respects your privacy. Understand our commitment to securing your personal information and writing content securely!...', },
    '/terms': { title: 'Terms of Service - Lumina', metaDescription: 'Review the terms and conditions for using the Lumina platform. Learn about our community guidelines and policies for publishing and interacting safely!...', },
    '/notifications': { title: 'Notifications - Lumina', metaDescription: 'Stay updated with your latest interactions on Lumina. Track comments, likes, and follows from the community on your published stories and insightful replies!...', noIndex: true },
    '/admin': { title: 'Admin Dashboard - Lumina', metaDescription: 'Access the Lumina admin control panel to manage users, review platform analytics, and oversee content moderation for a safe community experience online!...', noIndex: true },
    '/admin/moderation': { title: 'Moderation Logs - Lumina Admin', metaDescription: 'Review flagged content and moderation actions on Lumina. Help maintain a positive, safe, and welcoming environment for all readers and passionate writers!...', noIndex: true },
  };

  const defaults = seoDefaults[req.path];
  if (defaults) {
    if (!res.locals.title) res.locals.title = defaults.title;
    if (!res.locals.metaDescription) res.locals.metaDescription = defaults.metaDescription;
    if (defaults.noIndex) res.locals.noIndex = true;
  }

  next();
});



// Add session store error handling
if (!process.env.SESSION_SECRET) {
  throw new Error("❌ SESSION_SECRET is not defined in .env. Please add it to secure sessions.");
}

// 🧱 Phase-1 scaling: shared Redis layer (sessions, cache, rate-limit, sockets).
const redisSvc = require("./services/redis");

// Mongo-backed sessions: always available, and the fallback when Redis isn't.
// Built on demand so the healthy Redis path doesn't open a second connection.
const makeMongoSessionStore = () => {
  const store = MongoStore.create({
    mongoUrl: URI,
    ttl: 24 * 60 * 60,
    crypto: {
      secret: process.env.SESSION_SECRET
    },
    autoRemove: 'native',
    touchAfter: 24 * 3600
  });
  store.on('error', function (error) {
    logger.error('Session Store Error:', error);
  });
  return store;
};

let sessionStore;
if (redisSvc.enabled) {
  // Redis sessions: fast, shared across instances, and takes session load off Mongo.
  // connect-redis v7 (CommonJS) exposes the store as the `.default` export.
  const RedisStore = require("connect-redis").default || require("connect-redis").RedisStore;
  const redisSessionStore = new RedisStore({ client: redisSvc.client, prefix: "sess:", ttl: 24 * 60 * 60 });

  // ...but it must not be a single point of failure. When the managed Redis
  // stopped answering (request quota exhausted), connect-redis never called back
  // and every session-bearing route hung. Wrap it so those calls time out and
  // retry against Mongo instead.
  const { FallbackSessionStore } = require("./services/sessionStore");
  sessionStore = new FallbackSessionStore({
    primary: redisSessionStore,
    fallback: makeMongoSessionStore,
    isPrimaryUsable: redisSvc.isUsable,
    onPrimaryError: (err) => redisSvc.noteFailure(err, "session-store"),
  });
  logger.info("✅ Sessions stored in Redis (falling back to Mongo if it stops answering).");
} else {
  sessionStore = makeMongoSessionStore();
  logger.info("✅ Sessions stored in MongoDB.");
}

// Session Configuration — skipped for public-cacheable requests so they set no cookie.
const sessionMiddleware = session({
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false, // 🔒 Fixed: Don't create sessions for anonymous visitors
  // Reads are served from memory after the first one (services/sessionReadCache.js);
  // writes still go straight to the store.
  store: require("./services/sessionReadCache").wrapSessionStore(sessionStore),
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production", // 🔒 Only require HTTPS in production so local HTTP dev works
    sameSite: "lax",
  }
});
app.use((req, res, next) => (req.publicCache ? next() : sessionMiddleware(req, res, next)));

// CSRF Protection — session-based; token comes from the _csrf form field, the
// x-csrf-token header, or the _csrf query param. The query param is needed for
// multipart/form-data posts (new/edit blog): their body isn't parsed until multer
// runs inside the route, which is AFTER this global CSRF check, so the token is
// passed on the action URL instead.
const { generateToken, csrfSynchronisedProtection } = csrfSync({
  getTokenFromRequest: (req) =>
    (req.body && req.body._csrf) ||
    (req.query && req.query._csrf) ||
    req.headers["x-csrf-token"] ||
    req.headers["csrf-token"],
});
const csrfProtection = csrfSynchronisedProtection;

// RFC 8058 one-click unsubscribe: the mail provider POSTs this URL itself, from
// its own servers, with no cookie and no page to have read a CSRF token from.
// Exempting it is not a hole — the authorisation is the HMAC in the path, which
// cannot be forged or guessed, and the request carries no session for a CSRF
// attack to ride on in the first place.
const ONE_CLICK_UNSUBSCRIBE_RE = /^\/user\/unsubscribe\/[a-z-]+\/[a-f\d]{24}\/[a-f\d]{32}$/i;

app.use((req, res, next) => {
  // Skip CSRF for public-cacheable requests (no session) and the AI exemption.
  if (req.publicCache || req.path === "/ai/generate-comment-suggestions") {
    return next();
  }
  if (req.method === "POST" && ONE_CLICK_UNSUBSCRIBE_RE.test(req.path)) {
    return next();
  }
  csrfProtection(req, res, next);
});

// Passport + flash need a session, so skip them for public-cacheable requests.
const passportInit = passport.initialize();
const passportSession = passport.session();
const flashMiddleware = flash();
app.use((req, res, next) => (req.publicCache ? next() : passportInit(req, res, next)));
app.use((req, res, next) => (req.publicCache ? next() : passportSession(req, res, next)));
// Public pages skip the session, so there is no flash store. A route that
// still calls req.flash there (for example to say a profile was not found)
// must not crash: before this, the TypeError was thrown again from the
// route's own error handler and the request never got an answer.
const noFlash = (type, msg) => (type === undefined ? {} : msg === undefined ? [] : 0);
app.use((req, res, next) => {
  if (!req.publicCache) return flashMiddleware(req, res, next);
  req.flash = noFlash;
  next();
});

app.use((req, res, next) => {
  if (req.publicCache) {
    // Safe, static defaults so templates render without a session/CSRF/flash.
    res.locals.success_msg = [];
    res.locals.error_msg = [];
    res.locals.error = [];
    res.locals.csrfToken = "";
  } else {
    res.locals.success_msg = req.flash("success");
    res.locals.error_msg = req.flash("error");
    res.locals.error = res.locals.error_msg; // Alias for compatibility with signin/signup
    res.locals.csrfToken = generateToken(req); // 🛡️ CSRF Token for all forms
  }
  next();
});

// 🔓 Which features this member has unlocked (services/unlocks.js): drives the
// profile menu, and route guards read req.unlocks. Signed-in requests only.
app.use(require("./services/unlocks").attach);



app.get('/user/edit-profile', (req, res) => {
  res.render('editprofile', {
    user: req.user,  // Assuming you have the user data available
    messages: req.flash()  // Pass flash messages to the EJS view
  });
});




// Taxonomy (categories/tags/trending) is read on nearly every page but changes
// rarely, so it is cached in the shared layer (Redis when enabled, else
// in-process) and every instance skips these three Mongo aggregations for 5
// minutes. It lives in services/taxonomy.js together with the feed filter
// builder, because routes/blog.js serves the same feed as JSON and the two must
// agree on what a given `?category=` means.
const { getTaxonomy, buildFeedQuery, FEED_PAGE_SIZE } = require("./services/taxonomy");
const { recommendForUser } = require("./services/ml/forYouService");

// ⚡ The "featured" and "trending" rails are identical for every reader, and the
// home route was re-querying both on every signed-in page view. Same treatment
// as the taxonomy above: one minute in the shared cache. A post becoming
// featured or overtaking another on views is not something anyone is watching
// the clock for.
const RAILS_TTL_SECONDS = 60;
async function getHomeRails() {
  const cached = await redisSvc.cache.get("home-rails");
  if (cached) return cached;
  const [featuredBlogs, trendingBlogs] = await Promise.all([
    Blog.find({ featured: true, status: "published" })
      .limit(5)
      .select("-body")
      .populate("createdBy", "fullName profilePic")
      .lean(),
    Blog.find({ status: "published" })
      .sort({ views: -1 })
      .limit(3)
      .select("-body")
      .populate("createdBy", "fullName profilePic")
      .lean(),
  ]);
  const data = { featuredBlogs, trendingBlogs };
  await redisSvc.cache.set("home-rails", data, RAILS_TTL_SECONDS);
  return data;
}

// Smart Root Route
app.get("/", async (req, res) => {
  try {
    // If user is NOT logged in, render the Landing Page (formerly /main)
    if (!req.user) {
      // 🧱 Phase-2 scaling: anonymous reads are the bulk of traffic and never need
      // read-your-writes, so route them to replica secondaries and cap the list
      // (the client loads more via /blog/api/feed) instead of fetching every post.
      // Three independent reads, so they go out together. Awaited one by one
      // this was three serial round trips, and it is the path a cold cache --
      // or a cache purge -- makes every visitor wait through.
      const [blogs, featuredBlogs, trendingBlogs] = await Promise.all([
        Blog.find({ status: "published" })
          .sort({ createdAt: -1 })
          .limit(30)
          .select("-body")
          .populate("createdBy", "fullName profilePic") // Added profilePic for consistency if needed
          .read("secondaryPreferred")
          .lean(),

        Blog.find({ featured: true, status: "published" })
          .sort({ createdAt: -1 })
          .limit(12)
          .select("-body")
          .populate("createdBy", "fullName profilePic")
          .read("secondaryPreferred")
          .lean(),

        Blog.find({ status: "published" })
          .sort({ views: -1 })
          .limit(3)
          .select("-body")
          .populate("createdBy", "fullName profilePic")
          .read("secondaryPreferred")
          .lean(),
      ]);

      return res.render("main", {
        blogs,
        featuredBlogs,
        trendingBlogs,
        searchQuery: "",
        moment,
        title: "Lumina - The Voice of the Bold",
        metaDescription: "A minimalist sanctuary where builders share insights and shape the future of tech. Join us to read, write, and explore the bleeding edge of innovation!..."
      });
    }

    // If user IS logged in, render the Home Feed (formerly /)
    // Get search and filter values from the query parameters
    const searchQuery = req.query.searchQuery || ""; // Default to empty string
    const categoryFilter = req.query.category ? req.query.category.toLowerCase() : "";
    const tagFilter = req.query.tag ? req.query.tag.toLowerCase() : "";

    // One shared builder turns the query string into { filter, sort }; see
    // services/taxonomy.js for why the category/tag match is no longer a regex.
    //
    // Resolving a real category or tag needs the vocabulary, so in that case it
    // has to be fetched before the feed query. On an unfiltered load -- the
    // common one -- nothing needs resolving, so the fetch stays down in the
    // Promise.all with the rails rather than becoming an extra serial step.
    const needsVocabulary =
      Boolean(tagFilter) ||
      Boolean(categoryFilter && !["all", "trending", "featured", "following"].includes(categoryFilter));
    const earlyTaxonomy = needsVocabulary ? await getTaxonomy() : null;

    const { filter, sort } = buildFeedQuery({
      taxonomy: earlyTaxonomy || {},
      category: categoryFilter,
      tag: tagFilter,
      search: searchQuery,
      following: req.user.following || [],
    });

    let blogs = [];

    // Taxonomy, the two shared rails and "continue reading" need nothing from
    // the feed or from each other, so they are sent first and awaited at the
    // end. Before, they waited for "For you" to finish, which waited for its own
    // four round trips.
    const distinctIds = (req.user.readingHistory && req.user.readingHistory.length > 0)
      ? [...new Set(
          [...req.user.readingHistory]
            .sort((a, b) => new Date(b.viewedAt) - new Date(a.viewedAt))
            .map(h => h.blogId.toString())
        )].slice(0, 4)
      : [];

    const sideP = Promise.all([
      earlyTaxonomy || getTaxonomy(), // ⚡ cached (5 min)
      getHomeRails(),  // ⚡ cached (1 min)
      distinctIds.length
        ? Blog.find({ _id: { $in: distinctIds }, status: "published" })
            .select("-body")
            .populate("createdBy", "fullName profilePic")
            .lean()
        : [],
      // 📈 rising topics/tags this week; ⚡ cached (1 h), never throws
      require("./services/ml/trendService").getTrends(),
    ]);
    sideP.catch(() => {}); // awaited below; this only stops an early crash

    // ✨ "For you": ranked from what this reader actually reads, finishes,
    // highlights, likes and saves (services/ml/forYou.js). Falls back to the
    // standard feed below when there's nothing to learn from yet.
    if (!searchQuery && !categoryFilter && !tagFilter) {
      const forYou = await recommendForUser(req.user, { limit: 10 });
      if (forYou && forYou.length) blogs = forYou;
    }

    // Pagination Setup
    const page = parseInt(req.query.page) || 1;
    const limit = FEED_PAGE_SIZE; // shared with /blog/api/feed
    const skip = (page - 1) * limit;

    // Fallback: If no personalization (or it failed/empty), fetch standard
    if (blogs.length === 0) {
      // There used to be a `countDocuments(filter)` here, to work out a
      // `totalPages` that was handed to the view as `res.locals.pagination`.
      // No template ever read it -- the feed is infinite-scroll, driven by
      // /blog/api/feed -- so every signed-in home render was paying for a
      // second full pass over the filter to compute a number nobody saw.
      blogs = await Blog.find(filter)
        .sort(sort)
        .skip(skip)
        .limit(limit)
        .select("-body") // 📉 Optimization: Don't load full text
        .populate("createdBy", "fullName profilePic")
        .lean(); // ⚡ Optimization: Return plain JSON
    }

    const [taxonomy, rails, recentlyReadDocs, trends] = await sideP;

    const { categories, tags, trendingTagsList } = taxonomy;
    const { featuredBlogs, trendingBlogs } = rails;

    // 🕘 "Continue reading": the user's last few distinct read blogs (newest first).
    const recentlyRead = distinctIds
      .map(id => recentlyReadDocs.find(b => b._id.toString() === id))
      .filter(Boolean);

    // Render the home page
    res.render("home", {
      user: req.user,
      blogs: blogs || [],
      featuredBlogs,
      trendingBlogs,
      recentlyRead,
      trendingTagsList, // Pass to view
      categories,
      tags,
      searchQuery,
      categoryFilter,
      tagFilter,
      followingCount: (req.user.following || []).length,
      trends,
      moment,
      title: "Home Feed - Lumina",
      metaDescription: "Discover fresh perspectives and trending stories curated just for you. Join the Lumina community to read, write, and connect with visionary creators!..."
    });

  } catch (error) {
    console.error("❌ Error fetching blogs:", error);
    res.status(500).render("error", { message: "An error occurred while fetching blogs." });
  }
});


// Socket.io

const http = require("http"); // Import http module
const socketIo = require("socket.io");

const server = http.createServer(app); // Create HTTP server
const io = socketIo(server); // Create Socket.io server

// 🧱 Phase-1 scaling: with Redis, fan out socket events across every app instance.
// Without it, sockets only reach clients connected to the same process — fine for
// one node, broken once you run more than one. (Requires a persistent host; Vercel
// serverless cannot hold websockets at all.)
if (redisSvc.enabled) {
  // Confirm the connection actually works BEFORE wiring the adapter. The adapter
  // subscribes the moment it's installed, and a subscribe on a dead client
  // rejects deep inside the library where we can't catch it — which is how a
  // Redis outage produced unhandled rejections during boot. No sockets are
  // connected this early, so installing the adapter a tick later is harmless.
  redisSvc.client
    .ping()
    .then(() => {
      const { createAdapter } = require("@socket.io/redis-adapter");
      const { pubClient, subClient } = redisSvc.makePubSub();
      if (!pubClient || !subClient) return;
      io.adapter(createAdapter(pubClient, subClient));
      logger.info("✅ Socket.io using Redis adapter (multi-instance fan-out ready).");
    })
    .catch((e) => {
      redisSvc.noteFailure(e, "socket-adapter");
      logger.error("⚠️ Socket.io Redis adapter unavailable, using single-node fan-out:", e.message);
    });
}

app.set("io", io);

// 🧱 Phase-4 scaling: give background jobs access to Socket.io (for real-time
// notification emits), and run the in-process worker unless a separate worker is
// used (QUEUE_WORKER_INLINE=false).
require("./services/jobs").setIo(io);
if (process.env.NODE_ENV !== "test") {
  const queue = require("./services/queue");
  if (process.env.QUEUE_WORKER_INLINE !== "false") {
    queue.startWorker();
    queue.scheduleRepeatables();
  }
}


// Static fallback for socket.io client bundle (ensures /socket.io/socket.io.js never 404s on serverless)
try {
  const socketIoClientDist = path.join(__dirname, "node_modules", "socket.io", "client-dist");
  app.use("/socket.io", express.static(socketIoClientDist));
} catch (e) {
  // Ignore if path not available
}

// Who is on the other end of a socket: the same sign-in cookie as the pages.
//
// "register" used to trust the user id the browser sent, and joined that
// user's notification room. Profile URLs show every user's id, so anyone
// could listen to anyone's notifications. Now the id comes from the verified
// token only; a visitor who is not signed in can still read posts live
// (reader counts, reactions) but joins no user room.
const { validateToken } = require("./services/authentication");
const cookieLib = require("cookie");
io.use((socket, next) => {
  try {
    const cookies = cookieLib.parse(socket.request.headers.cookie || "");
    if (cookies.token) {
      const payload = validateToken(cookies.token);
      if (payload && payload._id) socket.data.userId = String(payload._id);
    }
  } catch (_) {
    // Expired or forged token: carry on as a visitor.
  }
  next();
});

const BLOG_ROOM_ID = /^[a-f\d]{24}$/i;
const REACTION_GAP_MS = 300;

// WebSocket connections
io.on("connection", (socket) => {
  // The argument is ignored: a socket can only ever join its own room.
  socket.on("register", () => {
    if (socket.data.userId) socket.join(`user:${socket.data.userId}`);
  });

  // 👀 Live co-reading: track readers per blog + broadcast the count
  const broadcastReaderCount = (blogId) => {
    const room = io.sockets.adapter.rooms.get(`blog:${blogId}`);
    io.to(`blog:${blogId}`).emit("reader_count", room ? room.size : 0);
  };

  socket.on("join_blog", (blogId) => {
    // Post ids only, and one post at a time: any string used to open a new
    // room, and a socket could sit in thousands of them.
    if (typeof blogId !== "string" || !BLOG_ROOM_ID.test(blogId)) return;
    if (socket.data.blogId && socket.data.blogId !== blogId) {
      const previous = socket.data.blogId;
      socket.leave(`blog:${previous}`);
      broadcastReaderCount(previous);
    }
    socket.join(`blog:${blogId}`);
    socket.data.blogId = blogId;
    broadcastReaderCount(blogId);
  });

  // 🎈 Floating live reactions (broadcast to everyone else reading the post)
  const FLOAT_EMOJIS = ["❤️", "🔥", "👏", "😮", "💡", "👍"];
  socket.on("float_reaction", ({ blogId, emoji } = {}) => {
    // Only to the post this socket is reading, and not faster than a person
    // can tap: this was a free way to flood every reader of any post.
    if (!blogId || blogId !== socket.data.blogId || !FLOAT_EMOJIS.includes(emoji)) return;
    const now = Date.now();
    if (now - (socket.data.lastReaction || 0) < REACTION_GAP_MS) return;
    socket.data.lastReaction = now;
    socket.to(`blog:${blogId}`).emit("float_reaction", { emoji });
  });

  socket.on("disconnect", () => {
    if (socket.data && socket.data.blogId) broadcastReaderCount(socket.data.blogId);
  });
});
module.exports = app;



// CAPTCHA Route
app.get("/captcha", (req, res) => {
  const captcha = svgCaptcha.create({
    size: 5,
    noise: 1,
    color: true,
    background: "#f0f0f0",
    width: 150,
    height: 50,
    fontSize: 50,
    charPreset: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789',
  });

  req.session.captcha = captcha.text;
  res.type("svg").send(captcha.data);
});

// CAPTCHA Verification
app.post("/verify-captcha", (req, res) => {
  if (!req.session.captcha) {
    return res.status(400).json({ error: "⚠️ CAPTCHA expired. Please reload!" });
  }

  if (req.body.captcha !== req.session.captcha) {
    return res.status(400).json({ error: "❌ CAPTCHA Incorrect. Try Again!" });
  }

  req.session.captcha = null; // Clear after success
  res.json({ success: "✅ CAPTCHA Verified Successfully!" });
});

// Routes
app.use("/", staticRoute);
app.use("/blog", blogRoute);
app.use("/user", userRoute);
app.use("/admin", adminRoute); // 🛡️ Mount Admin Route
app.use("/notifications", notificationsRoute);
app.use("/oauth", require("./routes/oauth"));
app.use("/highlights", highlightsRoute);
app.use("/topics", require("./routes/topics"));
app.use("/reads", require("./routes/reads"));
app.use("/earn", require("./routes/earn"));
app.use("/writer", require("./routes/writerTools"));
app.use("/ai", aiRoute);

// 🗓️ Scheduled publishing
const { publishDueScheduled } = require("./services/scheduler");

// Cron endpoint (for serverless platforms like Vercel Cron). Protected by
// CRON_SECRET when set — accepts it as "Authorization: Bearer <secret>",
// an "x-cron-secret" header, or a "?secret=" query param.
app.get("/cron/publish-scheduled", async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (bearer !== secret && req.headers["x-cron-secret"] !== secret && req.query.secret !== secret) {
      return res.status(401).json({ error: "Unauthorized" });
    }
  }
  const published = await publishDueScheduled(app.get("io"));
  res.json({ published });
});

// Interval for long-lived servers. When the queue is on, the repeatable BullMQ job
// handles scheduled publishing instead (see services/queue.js), so skip the timer.
if (process.env.NODE_ENV !== "test" && !require("./services/queue").queuesEnabled) {
  setInterval(() => publishDueScheduled(app.get("io")), 60 * 1000).unref?.();

  // 📊 Weekly digests. Checked hourly rather than fired on a schedule: each
  // author is due a week after their own last one, and the watermark is claimed
  // before anything is sent, so running this often is harmless and a missed run
  // simply reports a longer week.
  const { sendDueDigests } = require("./services/digest");
  const digestSweep = () =>
    sendDueDigests().catch((err) => logger.error("⚠️ Digest sweep failed:", err.message));
  setInterval(digestSweep, 60 * 60 * 1000).unref?.();
}

// 🧭 Automatic topics: rebuilt when missing or a day old. The hourly check is
// one tiny query; the rebuild itself happens at most once a day.
if (process.env.NODE_ENV !== "test") {
  const { ensureFresh } = require("./services/ml/topics");
  const topicSweep = () =>
    ensureFresh().catch((err) => logger.error("⚠️ Topic rebuild failed:", err.message));
  setTimeout(topicSweep, 2 * 60 * 1000).unref?.(); // after boot settles
  setInterval(topicSweep, 60 * 60 * 1000).unref?.();
}

// 📰 HN Reads: every hour, check Hacker News for newly discussed blog posts
// and have Gemini write cards for a few of them (services/hnReads.js).
// HN_READS=off turns it off.
if (process.env.NODE_ENV !== "test") {
  const hnReads = require("./services/hnReads");
  const readsSweep = () =>
    hnReads.sweep().catch((err) => logger.error("⚠️ HN Reads sweep failed:", err.message));
  setTimeout(readsSweep, 3 * 60 * 1000).unref?.(); // after boot and the topic rebuild
  setInterval(readsSweep, 60 * 60 * 1000).unref?.();
}

// 🏃 Keep-Alive Ping — prevents Render free-tier from spinning down after 15 min of inactivity.
// Only runs when deployed on Render (RENDER_EXTERNAL_URL is auto-injected by the platform).
// Pings /health every 10 minutes. This is a no-op in local dev and tests.
if (process.env.NODE_ENV !== "test" && process.env.RENDER_EXTERNAL_URL) {
  const https = require("https");
  const http = require("http");
  const keepAliveUrl = `${process.env.RENDER_EXTERNAL_URL}/health`;
  const pingInterval = 10 * 60 * 1000; // 10 minutes

  const pingServer = () => {
    const client = keepAliveUrl.startsWith("https") ? https : http;
    client.get(keepAliveUrl, (res) => {
      logger.info(`🏃 Keep-alive ping → ${keepAliveUrl} [${res.statusCode}]`);
    }).on("error", (err) => {
      logger.warn(`⚠️ Keep-alive ping failed: ${err.message}`);
    });
  };

  // Wait 30s after boot before starting pings so the server is fully ready.
  setTimeout(() => {
    pingServer();
    setInterval(pingServer, pingInterval).unref?.();
  }, 30000);

  logger.info(`🏃 Keep-alive self-ping enabled → ${keepAliveUrl} (every 10 min)`);
}


// 404 Page
app.get("*", (req, res) => {
  res.status(404).render("404", {
    title: '404 - Page Not Found | Lumina',
    metaDescription: 'The page you are looking for does not exist or has been removed. Explore the homepage to find fresh perspectives and trending stories on Lumina!...',
    noIndex: true
  });
});

// Global Error Handler
app.use((err, req, res, next) => {
  // Past the body limit express throws this. It is the author's work that was
  // too big, not a server fault, and they need to be told which.
  if (err.type === "entity.too.large" || err.status === 413) {
    logger.warn("⚠️ Body too large on %s %s", req.method, req.originalUrl);
    if (req.xhr || (req.get("accept") || "").includes("application/json")) {
      return res.status(413).json({ error: "That is too large to send. Try a smaller cover image." });
    }
    return res.status(413).render("error", {
      message: "That was too large to send. If you attached a cover image, try a smaller one.",
    });
  }

  if (err.code === "EBADCSRFTOKEN" || (err.message && err.message.includes("invalid csrf token"))) {
    logger.warn(`⚠️ CSRF Token Error on ${req.method} ${req.originalUrl}`);
    return res.status(403).render("error", {
      message: "Session expired or invalid form token. Please refresh the page and try submitting again.",
      title: "Session Expired - Lumina",
      noIndex: true
    });
  }
  logger.error("🔥 Global Error:", err.stack);
  res.status(500).render("error", {
    message: "Something went wrong on our end. We are looking into it!",
    title: 'Error - Lumina',
    metaDescription: 'An error occurred while processing your request. We are looking into it! Return to the homepage to continue reading the latest innovative narratives!...',
    noIndex: true
  });
});

// 🛡️ Last-resort process guards.
//
// A rejected promise nobody handled terminates Node by default. Libraries that
// kick off un-awaited work in their constructors (rate-limit-redis loads its Lua
// scripts this way) turned a degraded dependency into a boot crash-loop that took
// the whole site offline. Log and keep serving instead — the fallbacks in
// services/redis.js mean a reduced-capability process is still a useful one.
process.on("unhandledRejection", (reason) => {
  logger.error("⚠️ Unhandled promise rejection (continuing):", reason instanceof Error ? reason : String(reason));
});

// An uncaught exception leaves unknown state, so log it properly and let the
// platform restart us rather than limping on.
process.on("uncaughtException", (err) => {
  logger.error("🔥 Uncaught exception:", err);
  if (process.env.NODE_ENV !== "test") process.exit(1);
});

// Start Server (skipped under test — supertest binds its own ephemeral port)
if (process.env.NODE_ENV !== "test") {
  const serverInstance = server.listen(port, "0.0.0.0", () => logger.info(`🚀 App listening on port ${port}`));

  // 🛑 Graceful Shutdown Logic
  const gracefulShutdown = () => {
    logger.info("🛑 Received termination signal. Shutting down gracefully...");

    serverInstance.close(() => {
      logger.info("✅ HTTP server closed.");

      mongoose.connection.close()
        .then(() => {
          logger.info("✅ MongoDB connection closed.");
          process.exit(0);
        });
    });

    // Force close after 10s if hanging
    setTimeout(() => {
      logger.error("❌ Could not close connections in time, forcefully shutting down");
      process.exit(1);
    }, 10000);
  };

  process.on('SIGTERM', gracefulShutdown);
  process.on('SIGINT', gracefulShutdown);
}