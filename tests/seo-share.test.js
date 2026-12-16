// Link previews, structured data and page weight on a post page.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const request = require("supertest");

const { bootApp } = require("./helpers/app");
const { shareImage, excerpt } = require("../services/imageHelper");

let ctx, author;

test.before(async () => {
  ctx = await bootApp();
  author = await ctx.User.create({
    fullName: "Grace Hopper",
    email: "grace@seo.test",
    password: "a-long-enough-password",
    isVerified: true,
  });
});

test.after(async () => {
  if (ctx) await ctx.stop();
});

const makePost = (over = {}) =>
  ctx.Blog.create({
    title: "Compilers </script><b>for</b> everyone",
    body: "<p>" + "Compilers turn readable programs into machine code. ".repeat(20) + "</p>",
    category: "Tech",
    tags: ["compilers", "history"],
    status: "published",
    createdBy: author._id,
    coverImageURL: "https://res.cloudinary.com/demo/image/upload/v1/lumina_uploads/cover.jpg",
    ...over,
  });

const meta = (html, prop) => {
  const m = html.match(new RegExp(`<meta (?:property|name)="${prop}" content="([^"]*)"`));
  return m && m[1];
};

async function page(post) {
  const res = await request(ctx.app).get(`/blog/${post.slug}`);
  assert.equal(res.status, 200);
  return res.text;
}

test("a post is shared as an article, with its date, author, section and tags", async () => {
  const post = await makePost();
  const html = await page(post);

  assert.equal(meta(html, "og:type"), "article");
  assert.equal(meta(html, "article:published_time"), post.createdAt.toISOString());
  assert.ok(meta(html, "article:modified_time"));
  assert.equal(meta(html, "article:author"), "Grace Hopper");
  assert.equal(meta(html, "article:section"), "Tech");
  assert.equal((html.match(/property="article:tag"/g) || []).length, 2);
});

test("a Cloudinary cover is cut to 1200x630 for previews, and the size is stated", async () => {
  const html = await page(await makePost());
  const img = meta(html, "og:image");
  assert.match(img, /\/upload\/c_fill,g_auto,w_1200,h_630,f_jpg,q_auto\/v1\//);
  assert.equal(meta(html, "twitter:image"), img);
  assert.equal(meta(html, "og:image:width"), "1200");
  assert.equal(meta(html, "og:image:height"), "630");
});

test("a cover from elsewhere is passed through and no size is claimed", async () => {
  const html = await page(await makePost({ coverImageURL: "https://gen.pollinations.ai/image/cat" }));
  assert.equal(meta(html, "og:image"), "https://gen.pollinations.ai/image/cat");
  assert.equal(meta(html, "og:image:width"), null);
});

test("the post carries BlogPosting structured data that a title cannot break out of", async () => {
  const post = await makePost();
  const html = await page(post);
  const blocks = [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)];
  assert.equal(blocks.length, 1);
  assert.ok(!blocks[0][1].includes("<"), "no raw < inside the JSON-LD block");

  const data = JSON.parse(blocks[0][1]);
  assert.equal(data["@type"], "BlogPosting");
  assert.equal(data.headline, post.title);
  assert.equal(data.author.name, "Grace Hopper");
  assert.match(data.author.url, new RegExp(`/user/profile/${author._id}$`));
  assert.equal(data.datePublished, post.createdAt.toISOString());
  assert.match(data.mainEntityOfPage["@id"], new RegExp(`/blog/${post.slug}$`));
  assert.equal(data.keywords, "compilers, history");
});

test("the meta description ends on a whole word", async () => {
  const html = await page(await makePost());
  const d = meta(html, "description");
  assert.ok(d.length <= 160, `too long: ${d.length}`);
  assert.match(d, /[a-z]\.\.\.$/i);
  assert.ok("Compilers turn readable programs into machine code. ".repeat(20).includes(d.slice(0, -3)));

  assert.equal(excerpt("short and sweet"), "short and sweet");
  assert.equal(excerpt("alpha beta gamma delta", 14), "alpha beta...");
});

test("the home page uses the real 1200-wide default picture, not the 700px PNG", async () => {
  const res = await request(ctx.app).get("/");
  assert.equal(res.status, 200);
  assert.match(meta(res.text, "og:image"), /\/images\/default-cover\.jpg$/);
  assert.equal(meta(res.text, "og:image:width"), "1200");
  assert.equal(meta(res.text, "og:image:height"), "669");
  assert.equal(meta(res.text, "og:type"), "website");
  assert.doesNotMatch(res.text, /application\/ld\+json/);
});

test("a post page loads socket.io once and the minified DOMPurify", async () => {
  const html = await page(await makePost());
  assert.ok((html.match(/socket\.io\.min\.js/g) || []).length <= 1);
  assert.match(html, /\/vendor\/dompurify\/purify\.min\.js/);
  assert.doesNotMatch(html, /\/vendor\/dompurify\/purify\.js/);

  const min = await request(ctx.app).get("/vendor/dompurify/purify.min.js");
  assert.equal(min.status, 200);
});

test("robots.txt blocks only the private profile page, not public author pages", () => {
  const robots = fs.readFileSync(path.join(__dirname, "..", "public", "robots.txt"), "utf8");
  assert.match(robots, /^Disallow: \/user\/profile\$$/m);
  assert.doesNotMatch(robots, /^Disallow: \/user\/profile\s*$/m);
});

test("shareImage leaves empty values alone", () => {
  assert.equal(shareImage(""), null);
  assert.equal(shareImage(undefined), null);
});
