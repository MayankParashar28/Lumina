// Writers' public pages: what visitors see, what search engines are told, and
// the saved copies of the sitemap and RSS feed.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const { bootApp, authCookie } = require("./helpers/app");
const feedCache = require("../services/feedCache");
const pageCache = require("../services/pageCache");

process.env.BASE_URL = "https://llumina.test";

let ctx;
let seq = 0;
test.before(async () => { ctx = await bootApp(); });
test.after(async () => { if (ctx) await ctx.stop(); });
test.beforeEach(() => { pageCache.clear(); feedCache.clear(); });

const makeAuthor = (over = {}) =>
  ctx.User.create({
    fullName: `Seo Author ${++seq}`,
    email: `seo${seq}-${Math.random().toString(36).slice(2)}@mail.test`,
    password: "a-long-enough-password",
    isVerified: true,
    ...over,
  });

const makePost = (author, over = {}) =>
  ctx.Blog.create({
    title: `Seo Post ${++seq}`,
    body: "<p>" + "word ".repeat(80) + "</p>",
    category: "Tech",
    tags: ["one"],
    status: "published",
    createdBy: author._id,
    coverImageURL: "/images/default-avatar.png",
    ...over,
  });

const jsonLdOf = (html) => {
  const m = html.match(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/);
  return m ? JSON.parse(m[1]) : null;
};

test("visitors see only published posts on a writer's page", async () => {
  const author = await makeAuthor();
  await makePost(author, { title: "Out In The World" });
  await makePost(author, { title: "Secret Draft Title", status: "draft" });
  await makePost(author, { title: "Private Notes Title", status: "private" });
  await makePost(author, { title: "Coming Soon Title", status: "scheduled", publishAt: new Date(Date.now() + 864e5) });

  const res = await request(ctx.app).get(`/user/profile/${author._id}`);
  assert.equal(res.status, 200);
  assert.ok(res.text.includes("Out In The World"));
  for (const hidden of ["Secret Draft Title", "Private Notes Title", "Coming Soon Title"]) {
    assert.ok(!res.text.includes(hidden), `${hidden} must not be shown to visitors`);
  }
});

test("the writer still sees all their own posts", async () => {
  const author = await makeAuthor();
  await makePost(author, { title: "Mine Published" });
  await makePost(author, { title: "Mine Draft", status: "draft" });

  const res = await request(ctx.app)
    .get(`/user/profile/${author._id}`)
    .set("Cookie", authCookie(author))
    .set("x-forwarded-proto", "https");
  assert.equal(res.status, 200);
  assert.ok(res.text.includes("Mine Published"));
  assert.ok(res.text.includes("Mine Draft"));
});

test("a writer's page tells search engines who they are", async () => {
  const author = await makeAuthor({
    bio: "Builds small fast things.",
    website: "https://example.com",
    socials: { github: "https://github.com/someone", twitter: "" },
  });
  const post = await makePost(author, { title: "Listed Post" });

  const res = await request(ctx.app).get(`/user/profile/${author._id}`);
  assert.match(res.text, new RegExp(`<title>${author.fullName} - Lumina</title>`));
  assert.match(res.text, /<meta property="og:type" content="profile">/);
  assert.match(res.text, /<meta name="description" content="Builds small fast things\. · Read 1 story by Seo Author \d+ on Lumina\.">/);
  assert.match(res.text, /<meta name="robots" content="index, follow">/);
  assert.ok(res.text.includes(`<link rel="canonical" href="https://llumina.test/user/profile/${author._id}">`));

  const ld = jsonLdOf(res.text);
  assert.equal(ld["@type"], "ProfilePage");
  assert.equal(ld.mainEntity["@type"], "Person");
  assert.equal(ld.mainEntity.name, author.fullName);
  assert.deepEqual(ld.mainEntity.sameAs, ["https://example.com", "https://github.com/someone"]);
  assert.equal(ld.hasPart[0].url, `https://llumina.test/blog/${post.slug}`);
});

test("a writer with nothing published is kept out of search results", async () => {
  const author = await makeAuthor();
  await makePost(author, { status: "draft" });
  const res = await request(ctx.app).get(`/user/profile/${author._id}`);
  assert.match(res.text, /<meta name="robots" content="noindex, nofollow">/);
});

test("the sitemap lists writers with published posts, and no one else", async () => {
  const writer = await makeAuthor();
  const drafter = await makeAuthor();
  await makePost(writer);
  await makePost(drafter, { status: "draft" });

  const res = await request(ctx.app).get("/sitemap.xml");
  assert.equal(res.status, 200);
  assert.ok(res.text.includes(`<loc>https://llumina.test/user/profile/${writer._id}</loc>`));
  assert.ok(!res.text.includes(`/user/profile/${drafter._id}`));
});

test("the sitemap and feed are saved, and a new post replaces the saved copy", async () => {
  const author = await makeAuthor();
  await makePost(author, { title: "First Feed Entry" });

  const a = await request(ctx.app).get("/rss.xml");
  await request(ctx.app).get("/sitemap.xml");
  assert.ok(a.text.includes("First Feed Entry"));
  assert.ok(feedCache.get("https://llumina.test/rss.xml"), "the feed is saved");
  assert.ok(feedCache.get("https://llumina.test/sitemap.xml"), "the sitemap is saved");

  // A view only bumps a counter: the saved copies stay.
  const post = await ctx.Blog.findOne({ title: "First Feed Entry" });
  await ctx.Blog.updateOne({ _id: post._id }, { $inc: { views: 1 } });
  assert.ok(feedCache.get("https://llumina.test/rss.xml"), "a view does not drop the feed");

  // A new post does.
  const fresh = await makePost(author, { title: "Second Feed Entry" });
  assert.equal(feedCache.get("https://llumina.test/rss.xml"), null);
  const b = await request(ctx.app).get("/rss.xml");
  const s = await request(ctx.app).get("/sitemap.xml");
  assert.ok(b.text.includes("Second Feed Entry"));
  assert.ok(s.text.includes(`/blog/${fresh.slug}`));

  // So does unpublishing one.
  await ctx.Blog.updateOne({ _id: fresh._id }, { $set: { status: "draft" } });
  const c = await request(ctx.app).get("/rss.xml");
  assert.ok(!c.text.includes("Second Feed Entry"));
});

test("a writer who does not exist gets a 404 page, not a hang", async () => {
  const ghost = "695f72b33293495c8a27ba9c";
  // Without a query string the page goes through the public cache path (no
  // session), which is where this used to hang.
  const a = await request(ctx.app).get(`/user/profile/${ghost}`).timeout(5000);
  assert.equal(a.status, 404);
  assert.match(a.text, /<meta name="robots" content="noindex, nofollow">/);
  const b = await request(ctx.app).get(`/user/profile/${ghost}?ref=x`).timeout(5000);
  assert.equal(b.status, 404);
  const c = await request(ctx.app).get(`/user/profile/not-an-id`).timeout(5000);
  assert.equal(c.status, 404);
});

test("the sitemap leaves out writers whose account was deleted", async () => {
  const gone = await makeAuthor();
  const kept = await makeAuthor();
  await makePost(gone);
  await makePost(kept);
  await ctx.User.deleteOne({ _id: gone._id });

  const res = await request(ctx.app).get("/sitemap.xml");
  assert.ok(res.text.includes(`/user/profile/${kept._id}`));
  assert.ok(!res.text.includes(`/user/profile/${gone._id}`));
});
