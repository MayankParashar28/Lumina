// HN Reads: finding blog posts on Hacker News, Gemini's cards, and /reads.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const request = require("supertest");

const { bootApp, authCookie, csrfFor } = require("./helpers/app");
const pageCache = require("../services/pageCache");
const feedCache = require("../services/feedCache");
const hn = require("../services/hnReads");
const HnRead = require("../models/hnRead");

process.env.BASE_URL = "https://llumina.test";

let ctx;
let seq = 0;
test.before(async () => { ctx = await bootApp(); await HnRead.syncIndexes(); });
test.after(async () => {
  hn._test.setFetch(null);
  hn._test.setGenerate(null);
  hn._test.setNow(null);
  if (ctx) await ctx.stop();
});
test.beforeEach(async () => {
  pageCache.clear();
  feedCache.clear();
  hn._test.reset();
  await HnRead.deleteMany({});
});

const makeRead = (over = {}) => {
  const n = ++seq;
  return HnRead.create({
    url: `https://blog${n}.example/post-${n}`,
    urlKey: `blog${n}.example/post-${n}`,
    title: `A Post ${n}`,
    site: `blog${n}.example`,
    hnId: String(1000 + n),
    points: 300,
    comments: 100 + n,
    yearsShared: 1,
    firstPostedAt: new Date("2020-01-01"),
    source: "seed",
    status: "ready",
    kind: "personal essay",
    topic: "Programming",
    summary: `Summary of post ${n}.`,
    whyRead: `People like post ${n}.`,
    verdict: "recommended",
    quotes: [{ text: `Quote for ${n}`, author: `user${n}`, commentId: String(5000 + n) }],
    ...over,
  });
};

const makeUser = () =>
  ctx.User.create({
    fullName: `Reads User ${++seq}`,
    email: `reads${seq}-${Math.random().toString(36).slice(2)}@mail.test`,
    password: "a-long-enough-password",
    isVerified: true,
  });

// A fake HN API: search answers with `hits`, items with `threads[id]`.
function fakeHn({ hits = [], threads = {} } = {}) {
  const calls = [];
  hn._test.setFetch(async (url) => {
    calls.push(url);
    const m = /\/items\/(\d+)/.exec(url);
    const body = m ? threads[m[1]] : { hits };
    if (!body) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => body };
  });
  return calls;
}

const thread = (points = 400) => ({
  points,
  children: [
    { id: 11, author: "alice", text: "<p>This is the best essay on caching I have read in years.</p>", children: [
      { id: 12, author: "bob", text: "Agreed, I send it to every new hire.", children: [] },
    ] },
    { id: 13, author: "carol", text: "I disagree with the second half &amp; its conclusion.", children: [] },
  ],
});

const geminiSays = (obj) => {
  const prompts = [];
  hn._test.setGenerate(async (prompt) => {
    prompts.push(prompt);
    if (obj instanceof Error) throw obj;
    return { text: JSON.stringify(typeof obj === "function" ? obj(prompts.length) : obj), model: "test-model" };
  });
  return prompts;
};

const goodLabel = {
  kind: "technical deep dive",
  is_blog_read: true,
  topic: "Programming",
  summary: "A post about caching. Commenters compare notes.",
  why_read: "It explains caching clearly.",
  verdict: "recommended",
  comment_labels: { recommend: 2, praise: 1, neutral: 0, criticism: 1, joke: 0 },
  quotes: [
    { text: "This is the best essay on caching I have read in years.", comment_id: "11" },
    { text: "An invented quote nobody wrote", comment_id: "12" },
  ],
};

// ── links ───────────────────────────────────────────────────────────────────

test("only blog-like links are kept before Gemini sees them", () => {
  const ok = (title, url) => hn.looksLikeBlogPost({ title, url });
  assert.equal(ok("Choose Boring Technology", "https://mcfunley.com/choose-boring-technology"), true);
  assert.equal(ok("My essay", "https://someone.substack.com/p/essay"), true);
  assert.equal(ok("Repo", "https://github.com/a/b"), false);
  assert.equal(ok("News", "https://www.nytimes.com/2026/01/01/x.html"), false);
  assert.equal(ok("News", "https://edition.cnn.com/x"), false, "subdomains of news sites too");
  assert.equal(ok("Show HN: My app", "https://myapp.example/post"), false);
  assert.equal(ok("Paper", "https://uni.example/paper.pdf"), false);
  assert.equal(ok("Home page", "https://product.example/"), false);
  assert.equal(ok("Gov", "https://www.ftc.gov/news/x"), false);
  assert.equal(ok("No url", undefined), false);
});

test("the same article with www, a trailing slash or tracking tags is one read", () => {
  const a = hn.urlKey("https://www.Example.com/post/?utm_source=hn&ref=x");
  const b = hn.urlKey("http://example.com/post");
  assert.equal(a, b);
  assert.notEqual(hn.urlKey("https://example.com/post?id=2"), hn.urlKey("https://example.com/post?id=3"));
});

// ── Gemini's answer ─────────────────────────────────────────────────────────

test("quotes are kept only when a commenter really wrote them", () => {
  const t = { comments: [{ id: "11", author: "alice", text: "This is the best essay on caching I have read in years." }] };
  const label = hn.parseLabel(JSON.stringify(goodLabel), t);
  assert.equal(label.quotes.length, 1);
  assert.deepEqual(label.quotes[0], { text: "This is the best essay on caching I have read in years.", author: "alice", commentId: "11" });
});

test("news, launches and odd values from Gemini are never shown as reads", () => {
  const t = { comments: [] };
  const news = hn.parseLabel(JSON.stringify({ ...goodLabel, kind: "news report", is_blog_read: true }), t);
  assert.equal(news.isRead, false, "a news report is not a read even if Gemini says so");
  const odd = hn.parseLabel(JSON.stringify({ ...goodLabel, topic: "Cooking", verdict: "amazing", kind: "poem" }), t);
  assert.equal(odd.topic, "Culture");
  assert.equal(odd.verdict, "mixed");
  assert.equal(odd.kind, "other");
  assert.throws(() => hn.parseLabel("not json", t), /JSON/);
  const fenced = hn.parseLabel("```json\n" + JSON.stringify(goodLabel) + "\n```", t);
  assert.equal(fenced.isRead, true);
});

// ── seed ────────────────────────────────────────────────────────────────────

test("the seed file loads once, with its labelled cards ready to show", async () => {
  const file = path.join(os.tmpdir(), `seed-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify([
    { u: "https://a.example/one", t: "One", s: "a.example", h: "1", p: 500, c: 300, y: 5, d: 1300000000 },
    { u: "https://b.example/two", t: "Two", s: "b.example", h: "2", p: 400, c: 200, y: 1, d: 1700000000,
      L: { kind: "personal essay", blog: true, topic: "AI", summary: "S", why: "W", verdict: "recommended", labels: { recommend: 1 }, quotes: [] } },
    { u: "https://c.example/three", t: "Three", s: "c.example", h: "3", p: 400, c: 200, y: 1, d: 1700000000,
      L: { kind: "product launch", blog: false, topic: "AI", summary: "S", why: "W", verdict: "mixed" } },
  ]));
  try {
    assert.equal(await hn.seedIfNeeded(file), 3);
    assert.equal(await hn.seedIfNeeded(file), 0, "a second boot does nothing");
    const byTitle = Object.fromEntries((await HnRead.find().lean()).map((r) => [r.title, r]));
    assert.equal(byTitle.One.status, "pending");
    assert.equal(byTitle.One.yearsShared, 5);
    assert.equal(byTitle.Two.status, "ready");
    assert.equal(byTitle.Two.topic, "AI");
    assert.equal(byTitle.Three.status, "skipped");
  } finally {
    fs.unlinkSync(file);
  }
});

test("the real seed file is valid", async () => {
  const rows = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "hn-reads-seed.json"), "utf8"));
  assert.ok(rows.length > 1000);
  const docs = hn._test.seedDocs(rows);
  const keys = new Set(docs.map((d) => d.urlKey));
  assert.equal(keys.size, docs.length, "no article twice");
  for (const d of docs) {
    assert.match(d.url, /^https?:\/\//);
    assert.match(d.hnId, /^\d+$/);
    assert.ok(d.title);
  }
  assert.ok(docs.filter((d) => d.status === "ready").length >= 30, "the trial's cards come ready");
});

// ── finding new posts ───────────────────────────────────────────────────────

test("the HN check adds new blog posts once and skips everything else", async () => {
  const t = Math.floor(Date.now() / 1000);
  const hits = [
    { objectID: "901", title: "Why I left the cloud", url: "https://someone.example/leaving-the-cloud", points: 600, num_comments: 400, created_at_i: t },
    { objectID: "902", title: "A repo", url: "https://github.com/a/b", points: 900, num_comments: 300, created_at_i: t },
    { objectID: "903", title: "Show HN: thing", url: "https://thing.example/x", points: 500, num_comments: 100, created_at_i: t },
    { objectID: "904", title: "Ask HN: no link", points: 500, num_comments: 100, created_at_i: t },
  ];
  const calls = fakeHn({ hits });
  assert.equal(await hn.discoverRecent(), 1);
  assert.match(calls[0], /numericFilters=created_at_i/);
  hits[0].points = 800;
  assert.equal(await hn.discoverRecent(), 0, "already known");
  const all = await HnRead.find().lean();
  assert.equal(all.length, 1);
  assert.equal(all[0].status, "pending");
  assert.equal(all[0].source, "daily");
  assert.equal(all[0].points, 800, "numbers keep up with HN");
});

// ── labelling ───────────────────────────────────────────────────────────────

test("Gemini's card is saved, invented quotes dropped, and fresh posts go first", async () => {
  const old = await makeRead({ status: "pending", source: "seed", yearsShared: 9, hnId: "200" });
  const fresh = await makeRead({ status: "pending", source: "daily", hnId: "201", firstPostedAt: new Date() });
  fakeHn({ threads: { 200: thread(), 201: thread(900) } });
  const prompts = geminiSays(goodLabel);

  const out = await hn.labelPending({ limit: 1 });
  assert.deepEqual(out, { ready: 1, skipped: 0, failed: 0 });
  assert.match(prompts[0], /best essay on caching/, "Gemini sees the comments");
  assert.match(prompts[0], new RegExp(fresh.title));

  const r = await HnRead.findById(fresh._id).lean();
  assert.equal(r.status, "ready");
  assert.equal(r.summary, goodLabel.summary);
  assert.equal(r.quotes.length, 1);
  assert.equal(r.quotes[0].author, "alice");
  assert.equal(r.points, 900);
  assert.equal(r.model, "test-model");
  assert.equal((await HnRead.findById(old._id).lean()).status, "pending");
});

test("announcements are skipped, and a busy Gemini stops the sweep until next hour", async () => {
  const a = await makeRead({ status: "pending", hnId: "300", comments: 50 });
  const b = await makeRead({ status: "pending", hnId: "301", comments: 40 });
  fakeHn({ threads: { 300: thread(), 301: thread() } });

  geminiSays({ ...goodLabel, kind: "company announcement", is_blog_read: false });
  assert.deepEqual(await hn.labelPending({ limit: 1 }), { ready: 0, skipped: 1, failed: 0 });
  assert.equal((await HnRead.findById(a._id).lean()).status, "skipped");

  const busy = Object.assign(new Error("503 high demand"), { retryable: true });
  geminiSays(busy);
  assert.deepEqual(await hn.labelPending({ limit: 5 }), { ready: 0, skipped: 0, failed: 1 });
  let rb = await HnRead.findById(b._id).lean();
  assert.equal(rb.status, "pending", "tried again next sweep");
  assert.equal(rb.attempts, 1);

  await hn.labelPending({ limit: 1 });
  await hn.labelPending({ limit: 1 });
  rb = await HnRead.findById(b._id).lean();
  assert.equal(rb.status, "failed", "gives up after three tries");
  assert.match(rb.lastError, /503/);
});

test("without a Gemini key nothing is used up", async () => {
  const a = await makeRead({ status: "pending", hnId: "400" });
  fakeHn({ threads: { 400: thread() } });
  geminiSays(Object.assign(new Error("AI is not configured"), { code: "NOT_CONFIGURED" }));
  await hn.labelPending({ limit: 3 });
  const r = await HnRead.findById(a._id).lean();
  assert.equal(r.status, "pending");
  assert.equal(r.attempts, 0);
});

test("a stuck claim is picked up again after ten minutes", async () => {
  const a = await makeRead({ status: "working", hnId: "500", claimedAt: new Date(Date.now() - 11 * 60 * 1000), attempts: 1 });
  const b = await makeRead({ status: "working", hnId: "501", claimedAt: new Date(), attempts: 1 });
  fakeHn({ threads: { 500: thread(), 501: thread() } });
  geminiSays(goodLabel);
  await hn.labelPending({ limit: 5 });
  assert.equal((await HnRead.findById(a._id).lean()).status, "ready");
  assert.equal((await HnRead.findById(b._id).lean()).status, "working", "still owned by another worker");
});

test("HN_READS=off turns the sweep off", async () => {
  process.env.HN_READS = "off";
  try {
    assert.equal(await hn.sweep(), null);
    assert.equal(await HnRead.countDocuments(), 0);
  } finally {
    delete process.env.HN_READS;
  }
});

// ── the page ────────────────────────────────────────────────────────────────

test("/reads shows ready cards only, with links out and quotes", async () => {
  const shown = await makeRead({ title: "Shown Post" });
  await makeRead({ title: "Skipped Launch", status: "skipped" });
  await makeRead({ title: "Pending Post", status: "pending" });

  const res = await request(ctx.app).get("/reads");
  assert.equal(res.status, 200);
  assert.match(res.text, /Shown Post/);
  assert.doesNotMatch(res.text, /Skipped Launch|Pending Post/);
  assert.match(res.text, new RegExp(`href="${shown.url}" target="_blank" rel="noopener nofollow"`));
  assert.match(res.text, new RegExp(`news\\.ycombinator\\.com/item\\?id=${shown.hnId}`));
  assert.match(res.text, /Quote for \d+/);
  assert.match(res.text, /href="\/reads"[^>]*class="nav-link-custom/);
  assert.doesNotMatch(res.text, /name="robots" content="noindex/, "the plain list is indexed");
});

test("/reads filters by list and topic, and filtered copies are not indexed", async () => {
  await makeRead({ title: "Old Classic", yearsShared: 8, topic: "Career & Life", comments: 10 });
  await makeRead({ title: "New Hit", firstPostedAt: new Date(), topic: "AI", comments: 900 });

  const best = await request(ctx.app).get("/reads");
  const list = best.text.slice(best.text.indexOf('class="reads-list"'));
  assert.ok(list.indexOf("New Hit") < list.indexOf("Old Classic"), "most discussed first");

  const ever = await request(ctx.app).get("/reads?view=evergreen");
  assert.match(ever.text, /Old Classic/);
  assert.doesNotMatch(ever.text, /New Hit/);
  assert.match(ever.text, /Shared in 8 different years/);
  assert.match(ever.text, /name="robots" content="noindex/);

  const week = await request(ctx.app).get("/reads?view=week");
  assert.match(week.text, /New Hit/);
  assert.doesNotMatch(week.text, /Old Classic/);

  const topic = await request(ctx.app).get("/reads?topic=career-and-life");
  assert.match(topic.text, /Old Classic/);
  assert.doesNotMatch(topic.text, /New Hit/);

  const junk = await request(ctx.app).get("/reads?topic=%3Cscript%3E&view=%22x&page=-4");
  assert.equal(junk.status, 200);
  assert.match(junk.text, /Old Classic/);
});

test("the front of /reads has a classic of the day, this week's busiest and the numbers", async () => {
  const classic = await makeRead({ title: "Evergreen Essay", site: "blog.example.org", yearsShared: 9,
    labels: { recommend: 6, praise: 3, neutral: 2, criticism: 1, joke: 0 } });
  await makeRead({ title: "Fresh One", firstPostedAt: new Date(), comments: 50 });
  await makeRead({ title: "Fresh Two", firstPostedAt: new Date(), comments: 500 });
  await makeRead({ title: "Hidden Fresh", firstPostedAt: new Date(), status: "skipped" });

  const res = await request(ctx.app).get("/reads");
  const feature = res.text.slice(res.text.indexOf("reads-feature"), res.text.indexOf("bento-stat--posts"));
  assert.match(feature, /Classic of the day/);
  assert.match(feature, /Evergreen Essay/);
  assert.match(feature, /Shared in 9 different years/);
  assert.match(feature, /aria-label="Reader comments: 75% positive, 17% neutral, 8% critical"/);
  assert.match(feature, /class="read-badge read-badge--\d"[^>]*>E</, "letter badge from the site, skipping blog.");

  const week = res.text.slice(res.text.indexOf('class="bento-tile read-mini"'), res.text.indexOf('class="reads-browse"'));
  assert.ok(week.indexOf("Fresh Two") !== -1 && week.indexOf("Fresh Two") < week.indexOf("Fresh One"), "busiest first");
  assert.doesNotMatch(week, /Hidden Fresh|Evergreen Essay/);

  assert.match(res.text, /<strong>3<\/strong>\s*<span>posts worth reading<\/span>/);
  assert.match(res.text, /<strong>1<\/strong>\s*<span>classics shared for years<\/span>/);

  // Filtered or paged lists are just the list.
  for (const url of ["/reads?view=evergreen", "/reads?topic=programming", "/reads?page=2"]) {
    const r = await request(ctx.app).get(url);
    assert.doesNotMatch(r.text, /Classic of the day|Discussed this week|posts worth reading/, url);
  }
  assert.ok(classic);
  assert.match(res.text, /class="bento"/);
});

test("the pulse and badge helpers", () => {
  const { pulseOf, badgeFor } = require("../routes/reads")._test;
  assert.equal(pulseOf({}), null);
  assert.equal(pulseOf(undefined), null);
  assert.deepEqual(pulseOf({ recommend: 1, praise: 1, neutral: 1, criticism: 0, joke: 1 }), { positive: 50, critical: 0, neutral: 50 });
  const p = pulseOf({ recommend: 1, neutral: 1, criticism: 1 });
  assert.equal(p.positive + p.neutral + p.critical, 100);
  assert.equal(badgeFor("www.example.com").letter, "E");
  assert.equal(badgeFor("blog.cloudflare.com").letter, "C");
  assert.equal(badgeFor("").letter, "?");
  assert.deepEqual(badgeFor("a.example"), badgeFor("a.example"), "same site, same colour");
  assert.ok(badgeFor("a.example").tone >= 0 && badgeFor("a.example").tone < 8);
});

test("titles and summaries from HN are escaped", async () => {
  await makeRead({ title: "<img src=x onerror=alert(1)>", summary: "<script>alert(2)</script>" });
  const res = await request(ctx.app).get("/reads");
  assert.doesNotMatch(res.text, /<img src=x onerror/);
  assert.doesNotMatch(res.text, /<script>alert\(2\)/);
  assert.match(res.text, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test("the sitemap lists /reads", async () => {
  const res = await request(ctx.app).get("/sitemap.xml");
  assert.match(res.text, /<loc>https:\/\/llumina\.test\/reads<\/loc>/);
});

// ── write your take ─────────────────────────────────────────────────────────

test("Write your take opens a draft linking the original, once", async () => {
  const read = await makeRead({ title: "Choose Boring Technology", topic: "Programming" });
  const user = await makeUser();

  const page = await request(ctx.app).get("/reads").set("Cookie", authCookie(user));
  assert.match(page.text, new RegExp(`action="/reads/${read._id}/take"`));

  const { token, cookie } = await csrfFor(request, ctx.app);
  const post = () =>
    request(ctx.app)
      .post(`/reads/${read._id}/take`)
      .set("Cookie", `${cookie}; ${authCookie(user)}`)
      .set("x-csrf-token", token);

  const res = await post();
  assert.equal(res.status, 302);
  const m = /^\/blog\/edit\/([a-f\d]{24})$/.exec(res.headers.location);
  assert.ok(m, res.headers.location);
  const draft = await ctx.Blog.findById(m[1]).lean();
  assert.equal(draft.status, "draft");
  assert.equal(String(draft.createdBy), String(user._id));
  assert.equal(draft.title, 'My take on "Choose Boring Technology"');
  assert.equal(draft.category, "Technology");
  assert.ok(draft.body.includes(`href="${read.url}"`), draft.body);
  assert.ok(draft.body.includes(`news.ycombinator.com/item?id=${read.hnId}`));

  const again = await post();
  assert.equal(again.headers.location, res.headers.location, "a second click reuses the draft");
  assert.equal(await ctx.Blog.countDocuments({ createdBy: user._id }), 1);
});

test("Write your take needs a signed-in writer, a CSRF token and a shown read", async () => {
  const read = await makeRead();
  const hidden = await makeRead({ status: "skipped" });
  const user = await makeUser();

  const anon = await request(ctx.app).get("/reads");
  assert.match(anon.text, /href="\/user\/signin"[^>]*>\s*<i[^>]*><\/i> Write your take/);

  const noToken = await request(ctx.app).post(`/reads/${read._id}/take`).set("Cookie", authCookie(user));
  assert.equal(noToken.status, 403);

  const { token, cookie } = await csrfFor(request, ctx.app);
  const skipped = await request(ctx.app)
    .post(`/reads/${hidden._id}/take`)
    .set("Cookie", `${cookie}; ${authCookie(user)}`)
    .set("x-csrf-token", token);
  assert.equal(skipped.status, 404);

  const bad = await request(ctx.app)
    .post(`/reads/not-an-id/take`)
    .set("Cookie", `${cookie}; ${authCookie(user)}`)
    .set("x-csrf-token", token);
  assert.equal(bad.status, 404);
  assert.equal(await ctx.Blog.countDocuments({ createdBy: user._id }), 0);
});

// ── Takes by Lumina writers on a read ───────────────────────────────────────

const makeTake = (read, user, over = {}) =>
  ctx.Blog.create({
    title: `Take ${++seq} on ${read.title}`,
    body: "<p>What I think about it, in some detail.</p>",
    createdBy: user._id,
    status: "published",
    basedOnRead: read._id,
    embedding: [],
    ...over,
  });

test("a read shows the published takes on it, and only those", async () => {
  const read = await makeRead({ title: "Taken Read" });
  const plain = await makeRead({ title: "Untaken Read" });
  const a = await makeUser();
  const b = await makeUser();
  const banned = await makeUser();
  await ctx.User.updateOne({ _id: banned._id }, { $set: { status: "banned" } });

  await makeTake(read, a, { title: "Alpha take", likes: 1 });
  await makeTake(read, b, { title: "Beta take", likes: 9 });
  await makeTake(read, a, { title: "Draft take", status: "draft" });
  await makeTake(read, banned, { title: "Banned take" });
  await makeTake(plain, a, { title: "Private take", status: "private" });

  const res = await request(ctx.app).get("/reads");
  assert.equal(res.status, 200);
  const tile = res.text.slice(res.text.indexOf("Taken Read"));
  const block = tile.slice(tile.indexOf('class="read-takes"'), tile.indexOf("</details>"));
  assert.match(block, /2 Lumina writers wrote about this/);
  assert.ok(block.indexOf("Beta take") !== -1 && block.indexOf("Beta take") < block.indexOf("Alpha take"), "most liked first");
  assert.doesNotMatch(res.text, /Draft take|Banned take|Private take/);
  assert.match(tile, /href="\/user\/signin"[^>]*>\s*<i[^>]*><\/i> Add your take/);

  const untaken = res.text.slice(res.text.indexOf("Untaken Read"));
  assert.ok(untaken.indexOf("read-takes") === -1 || untaken.indexOf("read-takes") > untaken.indexOf("</li>"), "no takes block on a read nobody wrote about");
  assert.match(untaken, /Write your take/);
});

test("a writer's own take turns the button into Edit your take", async () => {
  const read = await makeRead({ title: "Mine Read" });
  const user = await makeUser();
  const take = await makeTake(read, user, { status: "draft" });

  const res = await request(ctx.app).get("/reads").set("Cookie", authCookie(user));
  assert.match(res.text, new RegExp(`href="/blog/edit/${take._id}"[^>]*>\\s*<i[^>]*></i> Edit your take`));
  assert.doesNotMatch(res.text, new RegExp(`action="/reads/${read._id}/take"`));

  // Published or not, Write your take opens the same post: one take per writer.
  await ctx.Blog.updateOne({ _id: take._id }, { $set: { status: "published" } });
  const { token, cookie } = await csrfFor(request, ctx.app);
  const again = await request(ctx.app)
    .post(`/reads/${read._id}/take`)
    .set("Cookie", `${cookie}; ${authCookie(user)}`)
    .set("x-csrf-token", token);
  assert.equal(again.headers.location, `/blog/edit/${take._id}`);
  assert.equal(await ctx.Blog.countDocuments({ createdBy: user._id }), 1);
});

test("new takes are linked to their read, and an older draft is linked and reused", async () => {
  const read = await makeRead({ title: "Linked Read" });
  const user = await makeUser();
  const { token, cookie } = await csrfFor(request, ctx.app);
  const post = (id) =>
    request(ctx.app).post(`/reads/${id}/take`).set("Cookie", `${cookie}; ${authCookie(user)}`).set("x-csrf-token", token);

  const res = await post(read._id);
  const draft = await ctx.Blog.findById(res.headers.location.split("/").pop()).lean();
  assert.equal(String(draft.basedOnRead), String(read._id));

  const old = await makeRead({ title: "Older Read" });
  const legacy = await ctx.Blog.create({
    title: 'My take on "Older Read"', body: "<p>x</p>", createdBy: user._id, status: "draft", embedding: [],
  });
  const reused = await post(old._id);
  assert.equal(reused.headers.location, `/blog/edit/${legacy._id}`);
  assert.equal(String((await ctx.Blog.findById(legacy._id).lean()).basedOnRead), String(old._id));
});

test("takes written before the link existed are linked once, from the link in their opening quote", async () => {
  const read = await makeRead({ title: "Back Read", url: "https://back.example/a?x=1&y=2", urlKey: "back.example/a?x=1&y=2" });
  const user = await makeUser();
  const old = await ctx.Blog.create({
    title: 'My take on "Back Read" (edited)',
    body: '<blockquote><p>Responding to <a href="https://back.example/a?x=1&amp;y=2">Back Read</a> (back.example)</p></blockquote><p>Mine.</p>',
    createdBy: user._id, status: "published", embedding: [],
  });
  const other = await ctx.Blog.create({
    title: 'My take on "Something else"', body: "<p>No link here.</p>", createdBy: user._id, status: "draft", embedding: [],
  });
  assert.equal(await hn.linkOldTakes(), 1);
  assert.equal(String((await ctx.Blog.findById(old._id).lean()).basedOnRead), String(read._id));
  assert.equal((await ctx.Blog.findById(other._id).lean()).basedOnRead, undefined);
  assert.equal(await hn.linkOldTakes(), 0, "nothing left to link");
});

test("a take's page names the read it answers and lists other takes", async () => {
  const read = await makeRead({ title: "Answered Read", site: "answered.example" });
  const a = await makeUser();
  const b = await makeUser();
  const mine = await makeTake(read, a, { title: "My Answer" });
  await makeTake(read, b, { title: "Their Answer" });
  await makeTake(read, b, { title: "Their Draft", status: "draft" });

  const res = await request(ctx.app).get(`/blog/${mine.slug}`);
  assert.equal(res.status, 200);
  const box = res.text.slice(res.text.indexOf('class="take-of"'), res.text.indexOf("</aside>", res.text.indexOf('class="take-of"')));
  assert.match(box, /Answered Read/);
  assert.match(box, new RegExp(`href="${read.url}"`));
  assert.match(box, /news\.ycombinator\.com\/item\?id=/);
  assert.match(box, /Their Answer/);
  assert.doesNotMatch(box, /My Answer|Their Draft/);

  // A read taken off the list: the post stays, the box goes.
  await HnRead.updateOne({ _id: read._id }, { $set: { status: "skipped" } });
  pageCache.clear(); // anonymous pages are cached for a minute
  const after = await request(ctx.app).get(`/blog/${mine.slug}`);
  assert.doesNotMatch(after.text, /class="take-of"/);
});

test("/reads names Hacker News at the top and in the note, not on every card", async () => {
  for (let i = 0; i < 4; i++) await makeRead({ yearsShared: 4 });
  const res = await request(ctx.app).get("/reads");
  const main = res.text.slice(res.text.indexOf('class="bento"'), res.text.indexOf("</main>") > 0 ? res.text.indexOf("</main>") : undefined);
  const visible = main.replace(/<[^>]+>/g, " ");
  const n = (visible.match(/Hacker News|\bHN\b/g) || []).length;
  assert.ok(n <= 2, `Hacker News is named ${n} times`);
});

test("a post changing clears the cached /reads page", () => {
  pageCache.set("/reads", "x", "text/html", "n");
  pageCache.bustBlog("abc");
  assert.equal(pageCache.get("/reads"), null);
});
