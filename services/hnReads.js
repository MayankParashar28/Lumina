// 📰 HN Reads: finds the blog posts Hacker News readers discuss and recommend,
// and has Gemini write a short card for each from the HN discussion.
//
// The idea comes from Karpathy's HackerTube: let many independent readers vote
// over a long time. Two signals are used:
//   - evergreen: the same article posted to HN in several different years
//     (shipped in data/hn-reads-seed.json, measured once from HN's archive)
//   - discussed now: a blog post with a busy HN thread in the last few days
//     (checked every few hours from HN's public search API, no key needed)
//
// Gemini reads the most-discussed comments, not the article, and its card is
// kept only if it calls the link an essay, deep dive, tutorial or interactive
// piece. Quotes must appear word for word in the comment they cite, or they
// are dropped. Lumina links out to the original and never copies it.
//
// Runs inside the web process: an hourly sweep (index.js) labels a few posts
// at a time, so the Gemini quota is never spent in a burst. HN_READS=off turns
// the whole thing off; HN_READS_PER_HOUR sets how many posts Gemini reads in a
// sweep (default 6, about 144 a day: the light Gemini key is shared with
// moderation and tags, so the catch-up must not use up its daily quota).
const fs = require("fs");
const path = require("path");
const HnRead = require("../models/hnRead");
const llm = require("./llm");
const logger = require("./logger");
const pageCache = require("./pageCache");

const ALGOLIA = "https://hn.algolia.com/api/v1";
const SEED_FILE = path.join(__dirname, "..", "data", "hn-reads-seed.json");
const CLAIM_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const DISCOVER_EVERY_MS = 3 * 60 * 60 * 1000;
const COMMENT_CHARS = 14000;

const enabled = () => String(process.env.HN_READS || "").toLowerCase() !== "off";
const perSweep = () => Math.max(0, Math.min(100, parseInt(process.env.HN_READS_PER_HOUR, 10) || 6));

// ── seams for tests ─────────────────────────────────────────────────────────

let fetchImpl = (...args) => fetch(...args);
let generate = (...args) => llm.generate(...args);
let now = () => Date.now();

// ── links ───────────────────────────────────────────────────────────────────

function siteOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; }
}

function urlKey(url) {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (/^utm_|^ref$|^source$/i.test(k)) u.searchParams.delete(k);
    const q = u.searchParams.toString();
    return (u.hostname.replace(/^www\./, "") + u.pathname.replace(/\/+$/, "") + (q ? "?" + q : "")).toLowerCase();
  } catch {
    return String(url || "").toLowerCase();
  }
}

// Sites whose links are news, code, video or social posts rather than blog
// posts. Gemini makes the final call; this only keeps obvious misses from
// costing a Gemini request.
const NOT_BLOGS = new Set(`
nytimes.com techcrunch.com bloomberg.com arstechnica.com reuters.com theguardian.com bbc.com bbc.co.uk
theverge.com wsj.com washingtonpost.com npr.org wired.com nature.com cnbc.com economist.com theatlantic.com
spectrum.ieee.org theregister.com theregister.co.uk businessinsider.com newyorker.com forbes.com vice.com
latimes.com axios.com science.org zdnet.com cbc.ca tomshardware.com ft.com qz.com apnews.com cnn.com
theintercept.com scientificamerican.com gizmodo.com slate.com propublica.org vox.com engadget.com
bleepingcomputer.com 9to5mac.com thenextweb.com phys.org nbcnews.com venturebeat.com macrumors.com
electrek.co fastcompany.com technologyreview.com fortune.com independent.co.uk time.com usatoday.com
telegraph.co.uk huffpost.com politico.com newscientist.com sciencedaily.com aljazeera.com dw.com
theglobeandmail.com marketwatch.com cnet.com 404media.co techspot.com startribune.com
github.com gist.github.com gitlab.com twitter.com x.com youtube.com youtu.be vimeo.com reddit.com
old.reddit.com en.wikipedia.org arxiv.org docs.google.com drive.google.com stackoverflow.com facebook.com
linkedin.com instagram.com tiktok.com bsky.app mastodon.social threads.net news.ycombinator.com
apps.apple.com play.google.com amazon.com web.archive.org archive.org archive.is archive.ph imgur.com
huggingface.co npmjs.com pypi.org crates.io bugs.chromium.org bugzilla.mozilla.org
`.split(/\s+/).filter(Boolean));

function looksLikeBlogPost({ title, url }) {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  if (/^(show|launch|ask|tell) hn\b/i.test(title || "")) return false;
  const site = siteOf(url);
  if (!site || NOT_BLOGS.has(site) || /\.(gov|mil)(\.[a-z]{2})?$/.test(site)) return false;
  for (const d of NOT_BLOGS) if (site.endsWith("." + d)) return false;
  let p;
  try { p = new URL(url).pathname; } catch { return false; }
  if (/\.pdf$/i.test(p)) return false;
  if (p === "/" || p === "") return false; // a home page, usually a product
  return true;
}

// ── HN ──────────────────────────────────────────────────────────────────────

async function getJson(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  t.unref && t.unref();
  try {
    const r = await fetchImpl(url, { signal: ctl.signal, headers: { accept: "application/json" } });
    if (!r.ok) throw new Error(`HN answered ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

const decode = (s) => String(s || "")
  .replace(/<p>/g, "\n").replace(/<[^>]+>/g, "")
  .replace(/&#x27;/g, "'").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&#x2F;/g, "/")
  .replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&")
  .trim();

const countReplies = (n) => (n.children || []).reduce((a, c) => a + 1 + countReplies(c), 0);

// The most-discussed top-level comments with their first replies, cut to a
// size Gemini reads quickly.
async function loadThread(hnId) {
  const j = await getJson(`${ALGOLIA}/items/${encodeURIComponent(hnId)}`);
  const tops = (j.children || [])
    .filter((c) => c.text)
    .map((c) => ({ c, n: countReplies(c) }))
    .sort((a, b) => b.n - a.n)
    .slice(0, 15);
  const comments = [];
  let len = 0;
  for (const { c } of tops) {
    comments.push({ id: String(c.id), author: c.author, text: decode(c.text).slice(0, 1200) });
    len += comments[comments.length - 1].text.length;
    for (const r of (c.children || []).filter((x) => x.text).slice(0, 2)) {
      comments.push({ id: String(r.id), author: r.author, text: decode(r.text).slice(0, 600), replyTo: String(c.id) });
      len += comments[comments.length - 1].text.length;
    }
    if (len > COMMENT_CHARS) break;
  }
  return { points: j.points || 0, comments, total: countReplies(j) };
}

// Blog posts with a busy HN thread in the last few days.
async function discoverRecent({ days = 3, minPoints = 150 } = {}) {
  const since = Math.floor(now() / 1000) - days * 86400;
  const q = new URLSearchParams({
    tags: "story",
    hitsPerPage: "200",
    numericFilters: `created_at_i>${since},points>=${minPoints}`,
  });
  const j = await getJson(`${ALGOLIA}/search?${q}`);
  let added = 0;
  for (const h of j.hits || []) {
    if (!looksLikeBlogPost({ title: h.title, url: h.url })) continue;
    const res = await HnRead.updateOne(
      { urlKey: urlKey(h.url) },
      {
        $setOnInsert: {
          url: h.url,
          title: String(h.title || "").slice(0, 300),
          site: siteOf(h.url),
          hnId: String(h.objectID),
          firstPostedAt: new Date(h.created_at_i * 1000),
          source: "daily",
          status: "pending",
        },
        $max: { points: h.points || 0, comments: h.num_comments || 0 },
      },
      { upsert: true }
    );
    if (res.upsertedCount) added++;
  }
  return added;
}

// ── Gemini ──────────────────────────────────────────────────────────────────

function buildPrompt(read, thread) {
  return `You help a blogging site pick the best blog posts discussed on Hacker News. You see a post's title, address and the most-discussed Hacker News comments about it. You have NOT read the post itself: describe it only from what the title and commenters say, and never invent facts.

Reply with JSON only:
{"kind": one of ${JSON.stringify(HnRead.KINDS)},
 "is_blog_read": true if it is an essay, deep dive, tutorial or interactive piece a reader would value reading. False for news, product launches and company announcements. An essay on a company's blog counts; its product announcements do not.
 "topic": one of ${JSON.stringify(HnRead.TOPICS)},
 "summary": two plain sentences on what the post is about,
 "why_read": one sentence on why people recommend it, or what they argue about,
 "verdict": one of ${JSON.stringify(HnRead.VERDICTS)},
 "comment_labels": {"recommend": n, "praise": n, "neutral": n, "criticism": n, "joke": n} counting the comments you were given,
 "quotes": up to 2 short quotes (at most 25 words, copied word for word from one comment) that would make someone want to read it: [{"text": "...", "comment_id": "..."}]}

Title: ${read.title}
Address: ${read.url}
Hacker News points: ${thread.points || read.points}, comments: ${thread.total || read.comments}

Comments:
${thread.comments.map((c) => `[${c.id}]${c.replyTo ? ` (reply to ${c.replyTo})` : ""} ${c.text}`).join("\n\n")}`;
}

const squash = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const clip = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);

// Gemini's JSON -> the fields stored, with anything out of range dropped.
function parseLabel(text, thread) {
  let j;
  try {
    j = JSON.parse(String(text).replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    throw new Error("Gemini did not answer with JSON");
  }
  const byId = new Map(thread.comments.map((c) => [String(c.id), c]));
  const quotes = [];
  for (const q of Array.isArray(j.quotes) ? j.quotes : []) {
    const c = byId.get(String(q && q.comment_id));
    const t = clip(q && q.text, 300);
    const words = t.split(" ").length;
    if (!c || !t || words > 40 || !squash(c.text).includes(squash(t))) continue;
    quotes.push({ text: t, author: c.author || "", commentId: String(c.id) });
    if (quotes.length === 2) break;
  }
  const n = (v) => Math.max(0, Math.min(100, parseInt(v, 10) || 0));
  const l = j.comment_labels || {};
  const pick = (v, list) => (list.includes(v) ? v : undefined);
  const kind = pick(j.kind, HnRead.KINDS) || "other";
  const isRead = j.is_blog_read === true && !["company announcement", "product launch", "news report"].includes(kind);
  return {
    kind,
    isRead,
    topic: pick(j.topic, HnRead.TOPICS) || "Culture",
    summary: clip(j.summary, 600),
    whyRead: clip(j.why_read, 400),
    verdict: pick(j.verdict, HnRead.VERDICTS) || "mixed",
    labels: { recommend: n(l.recommend), praise: n(l.praise), neutral: n(l.neutral), criticism: n(l.criticism), joke: n(l.joke) },
    quotes,
  };
}

async function labelOne(read) {
  const thread = await loadThread(read.hnId);
  if (!thread.comments.length) {
    return HnRead.updateOne({ _id: read._id }, { status: "skipped", lastError: "no comments", labelledAt: new Date(now()) });
  }
  const { text, model } = await generate(buildPrompt(read, thread), {
    json: true,
    light: true,
    temperature: 0.2,
    timeoutMs: 45000,
    purpose: "hn-reads",
  });
  const label = parseLabel(text, thread);
  const ok = label.isRead && label.summary;
  delete label.isRead;
  await HnRead.updateOne(
    { _id: read._id },
    {
      ...label,
      status: ok ? "ready" : "skipped",
      points: Math.max(read.points || 0, thread.points || 0),
      comments: Math.max(read.comments || 0, thread.total || 0),
      model,
      labelledAt: new Date(now()),
      $unset: { claimedAt: 1, lastError: 1 },
    }
  );
  return ok;
}

// Claim one post atomically, so two workers never pay for the same one.
// Fresh HN posts go first; then the seed, best evergreen first.
async function claimNext() {
  const stale = new Date(now() - CLAIM_TIMEOUT_MS);
  const open = { $or: [{ status: "pending" }, { status: "working", claimedAt: { $lt: stale } }] };
  const update = { $set: { status: "working", claimedAt: new Date(now()) }, $inc: { attempts: 1 } };
  return (
    (await HnRead.findOneAndUpdate({ ...open, source: "daily" }, update, { sort: { firstPostedAt: -1 }, new: true }).lean()) ||
    (await HnRead.findOneAndUpdate(open, update, { sort: { yearsShared: -1, comments: -1 }, new: true }).lean())
  );
}

async function labelPending({ limit = perSweep() } = {}) {
  const out = { ready: 0, skipped: 0, failed: 0 };
  for (let i = 0; i < limit; i++) {
    const read = await claimNext();
    if (!read) break;
    try {
      (await labelOne(read)) ? out.ready++ : out.skipped++;
    } catch (err) {
      const msg = String(err.message || err).slice(0, 300);
      if (err.code === "NOT_CONFIGURED") {
        await HnRead.updateOne({ _id: read._id }, { status: "pending", $inc: { attempts: -1 }, $unset: { claimedAt: 1 } });
        break;
      }
      const give = read.attempts >= MAX_ATTEMPTS;
      await HnRead.updateOne({ _id: read._id }, { status: give ? "failed" : "pending", lastError: msg, $unset: { claimedAt: 1 } });
      out.failed++;
      // A busy or rate-limited model: stop for this hour rather than burn the rest.
      if (err.retryable || /HN answered 429/.test(msg)) break;
    }
  }
  if (out.ready) pageCache.bust("/reads");
  return out;
}

// ── seed ────────────────────────────────────────────────────────────────────

function seedDocs(rows) {
  return rows.map((r) => {
    const doc = {
      url: r.u,
      urlKey: urlKey(r.u),
      title: String(r.t || "").slice(0, 300),
      site: r.s || siteOf(r.u),
      hnId: String(r.h),
      points: r.p || 0,
      comments: r.c || 0,
      yearsShared: r.y || 1,
      firstPostedAt: r.d ? new Date(r.d * 1000) : undefined,
      source: "seed",
      status: "pending",
    };
    if (r.L) {
      const L = r.L;
      Object.assign(doc, {
        status: L.blog ? "ready" : "skipped",
        kind: HnRead.KINDS.includes(L.kind) ? L.kind : "other",
        topic: HnRead.TOPICS.includes(L.topic) ? L.topic : "Culture",
        summary: L.summary || "",
        whyRead: L.why || "",
        verdict: HnRead.VERDICTS.includes(L.verdict) ? L.verdict : "mixed",
        labels: L.labels || {},
        quotes: (L.quotes || []).slice(0, 2),
        model: "seed",
        labelledAt: new Date(now()),
      });
    }
    return doc;
  });
}

async function seedIfNeeded(file = SEED_FILE) {
  if (await HnRead.exists({ source: "seed" })) return 0;
  if (!fs.existsSync(file)) return 0;
  const docs = seedDocs(JSON.parse(fs.readFileSync(file, "utf8")));
  try {
    const res = await HnRead.insertMany(docs, { ordered: false });
    return res.length;
  } catch (err) {
    // Duplicates (another worker seeded at the same moment) are fine.
    if (err.code === 11000 || (err.writeErrors && err.writeErrors.every((e) => e.code === 11000))) {
      return (err.insertedDocs || []).length;
    }
    throw err;
  }
}

// ── the hourly sweep ────────────────────────────────────────────────────────

// Takes started before posts were linked to their read carry only a link in
// the opening quote that "Write your take" writes. Link those once per process;
// after that every new take is linked when its draft is made.
const TAKE_LINK_RE = /Responding to <a [^>]*href="([^"]+)"/;
let takesLinked = false;
async function linkOldTakes() {
  const Blog = require("../models/blog");
  const posts = await Blog.find({ basedOnRead: { $exists: false }, title: /^My take on "/ })
    .select("_id body")
    .limit(2000)
    .lean();
  let linked = 0;
  for (const p of posts) {
    const m = TAKE_LINK_RE.exec(p.body || "");
    if (!m) continue;
    const url = decode(m[1]);
    const read = await HnRead.findOne({ $or: [{ url }, { urlKey: urlKey(url) }] }).select("_id").lean();
    if (!read) continue;
    await Blog.updateOne({ _id: p._id, basedOnRead: { $exists: false } }, { $set: { basedOnRead: read._id } });
    linked += 1;
  }
  if (linked) {
    pageCache.bust("/reads");
    logger.info(`HN Reads: linked ${linked} earlier takes to their reads`);
  }
  return linked;
}

let running = false;
let lastDiscover = 0;

async function sweep() {
  if (!enabled() || running) return null;
  running = true;
  try {
    const seeded = await seedIfNeeded();
    if (!takesLinked) {
      takesLinked = true;
      await linkOldTakes().catch((err) => logger.warn(`HN Reads: could not link earlier takes (${err.message})`));
    }
    let found = 0;
    if (now() - lastDiscover > DISCOVER_EVERY_MS) {
      lastDiscover = now();
      found = await discoverRecent().catch((err) => {
        logger.warn(`HN Reads: could not check HN (${err.message})`);
        return 0;
      });
    }
    const labelled = llm.enabled() ? await labelPending() : { ready: 0, skipped: 0, failed: 0 };
    if (seeded || found || labelled.ready || labelled.skipped || labelled.failed) {
      logger.info(`HN Reads: seeded ${seeded}, found ${found}, ready ${labelled.ready}, skipped ${labelled.skipped}, failed ${labelled.failed}`);
    }
    return { seeded, found, ...labelled };
  } finally {
    running = false;
  }
}

module.exports = {
  enabled,
  sweep,
  seedIfNeeded,
  discoverRecent,
  labelPending,
  linkOldTakes,
  loadThread,
  parseLabel,
  buildPrompt,
  looksLikeBlogPost,
  urlKey,
  siteOf,
  _test: {
    setFetch(fn) { fetchImpl = fn || ((...a) => fetch(...a)); },
    setGenerate(fn) { generate = fn || ((...a) => llm.generate(...a)); },
    setNow(fn) { now = fn || (() => Date.now()); },
    reset() { running = false; lastDiscover = 0; takesLinked = false; },
    seedDocs,
  },
};
