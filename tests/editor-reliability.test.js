// What happens to a writer's post when something goes wrong, and to covers
// and pictures from elsewhere.
//
//   - a publish that fails sends the writer back to the editor (never a bare
//     error page), and the "saved" cookie that lets the editor drop its local
//     copy is only sent once the post is stored
//   - covers are always stored on our Cloudinary: outside links are copied,
//     never hotlinked, and a failed copy is a message, not a broken post
//   - the image generator's "busy" placeholder is recognised and refused
//   - server autosave keeps one draft per new post, and publishing turns that
//     draft into the post
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { Writable } = require("node:stream");
const zlib = require("node:zlib");

const { cloudinary } = require("../config/cloudConfig");
const coverImages = require("../services/coverImages");
const { bootApp, authCookie, csrfFor } = require("./helpers/app");

let ctx;
const imported = [];   // URLs Cloudinary was asked to fetch
const streamed = [];   // buffers uploaded directly
let importFails = false;

// ── tiny images ─────────────────────────────────────────────────────────────

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}
function jpegHeader(width, height) {
  // SOI, an APP0 segment, then SOF0 with the size.
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.alloc(16)]);
}

function imageResponse(buf, { status = 200, type = "image/png", headers = {} } = {}) {
  return new Response(buf, { status, headers: { "content-type": type, ...headers } });
}

const LONG_BODY = `<p>${"Words that make a proper story for the readers of this site. ".repeat(10)}</p>`;
const OWN_COVER = "https://res.cloudinary.com/demo/image/upload/v1/lumina_uploads/own.jpg";

let seq = 0;
const makeUser = () =>
  ctx.User.create({
    fullName: `Writer ${++seq}`,
    email: `writer${seq}-${Date.now()}@example.com`,
    password: "password123",
    isVerified: true,
  });

const formPost = async (path, user, fields = {}) => {
  const { token, cookie } = await csrfFor(request, ctx.app);
  return request(ctx.app)
    .post(path)
    .set("Cookie", `${cookie}; ${authCookie(user)}`)
    .type("form")
    .send({ _csrf: token, ...fields });
};
const jsonPost = async (path, user, data) => {
  const { token, cookie } = await csrfFor(request, ctx.app);
  const req = request(ctx.app).post(path).set("x-csrf-token", token).set("Accept", "application/json");
  req.set("Cookie", user ? `${cookie}; ${authCookie(user)}` : cookie);
  return req.send(data);
};
const savedCookie = (res) =>
  (res.headers["set-cookie"] || []).find((c) => c.startsWith("lumina_saved="));
test.before(async () => {
  cloudinary.uploader.upload = async (url, opts) => {
    imported.push({ url, opts });
    if (importFails) throw new Error("Resource not found");
    return { secure_url: `https://res.cloudinary.com/demo/image/upload/v1/${opts.folder}/copy${imported.length}.jpg` };
  };
  cloudinary.uploader.upload_stream = (opts, cb) => {
    const chunks = [];
    const w = new Writable({ write(c, _e, next) { chunks.push(c); next(); } });
    w.on("finish", () => {
      streamed.push(Buffer.concat(chunks));
      cb(null, { secure_url: `https://res.cloudinary.com/demo/image/upload/v1/${opts.folder}/gen${streamed.length}.png`, public_id: "x" });
    });
    return w;
  };
  ctx = await bootApp();
});

test.after(async () => {
  coverImages._setFetch(null);
  if (ctx) await ctx.stop();
});

// ── image checks ────────────────────────────────────────────────────────────

test("image sizes are read from PNG, JPEG, GIF and WebP headers", () => {
  assert.deepEqual(coverImages.imageSize(png(1200, 600)), { width: 1200, height: 600 });
  assert.deepEqual(coverImages.imageSize(jpegHeader(1200, 600)), { width: 1200, height: 600 });
  const gif = Buffer.concat([Buffer.from("GIF89a"), Buffer.from([0xb0, 0x04, 0x58, 0x02]), Buffer.alloc(20)]);
  assert.deepEqual(coverImages.imageSize(gif), { width: 1200, height: 600 });
  const vp8x = Buffer.alloc(32);
  vp8x.write("RIFF", 0); vp8x.write("WEBP", 8); vp8x.write("VP8X", 12);
  vp8x.writeUIntLE(1199, 24, 3); vp8x.writeUIntLE(599, 27, 3);
  assert.deepEqual(coverImages.imageSize(vp8x), { width: 1200, height: 600 });
  assert.equal(coverImages.imageSize(Buffer.from("<html>busy</html>".padEnd(40))), null);
});

test("only a picture of the size asked for counts as a generated cover", () => {
  assert.equal(coverImages.looksLikeRequestedCover({ width: 1200, height: 600 }), true);
  assert.equal(coverImages.looksLikeRequestedCover({ width: 1216, height: 608 }), true);
  for (const placeholder of [{ width: 1024, height: 1024 }, { width: 512, height: 512 }, { width: 800, height: 600 }, { width: 400, height: 200 }, null]) {
    assert.equal(coverImages.looksLikeRequestedCover(placeholder), false, JSON.stringify(placeholder));
  }
});

test("outside links must be public https addresses", () => {
  assert.equal(coverImages.checkPublicUrl("https://upload.wikimedia.org/a/b.jpg"), "https://upload.wikimedia.org/a/b.jpg");
  for (const bad of ["http://upload.wikimedia.org/a.jpg", "https://127.0.0.1/a.jpg", "https://localhost/a.jpg",
    "https://[::1]/a.jpg", "https://user:pw@example.com/a.jpg", "https://printer.local/a.jpg", "ftp://x.org/a", "not a url"]) {
    assert.throws(() => coverImages.checkPublicUrl(bad), (e) => e.status === 400 && !!e.publicMessage, bad);
  }
});

// ── generated covers ────────────────────────────────────────────────────────

test("a generated cover is checked, then stored on our Cloudinary", async () => {
  const before = streamed.length;
  coverImages._setFetch(async () => imageResponse(png(1200, 600)));
  const user = await makeUser();
  const res = await jsonPost("/blog/cover/generate", user, { title: "Mountains at dawn", tone: "Inspirational" });
  assert.equal(res.status, 200, res.text);
  assert.match(res.body.url, /^https:\/\/res\.cloudinary\.com\/demo\/image\/upload\//);
  assert.equal(streamed.length, before + 1);
});

test("the generator's busy placeholder is refused with a retry time, never stored", async () => {
  const user = await makeUser();
  const before = streamed.length;
  const answers = [
    () => imageResponse(png(1024, 1024)),                                    // "Free limit reached" picture
    () => imageResponse(png(10, 10), { status: 429, headers: { "retry-after": "60" } }),
    () => imageResponse(Buffer.from("{\"error\":\"queue full\"}"), { type: "application/json" }),
    () => { throw new Error("socket hang up"); },
  ];
  for (const answer of answers) {
    coverImages._setFetch(async () => answer());
    const res = await jsonPost("/blog/cover/generate", user, { title: "Mountains at dawn" });
    assert.equal(res.status, 503, res.text);
    assert.match(res.body.error, /busy/);
    assert.ok(res.body.retryAfter >= 15);
    assert.ok(res.headers["retry-after"]);
  }
  assert.equal(streamed.length, before, "nothing was stored");
});

test("cover generation and image import need a signed-in writer", async () => {
  for (const path of ["/blog/cover/generate", "/blog/import-image"]) {
    const res = await jsonPost(path, null, { title: "x", url: "https://example.com/a.jpg" });
    assert.equal(res.status, 401, path);
  }
});

// ── importing pictures ──────────────────────────────────────────────────────

test("a picture from another site is copied to our Cloudinary", async () => {
  const user = await makeUser();
  const res = await jsonPost("/blog/import-image", user, { url: "https://upload.wikimedia.org/wikipedia/commons/a/a9/Example.jpg" });
  assert.equal(res.status, 200, res.text);
  assert.match(res.body.url, /^https:\/\/res\.cloudinary\.com\/demo\//);
  assert.equal(imported.at(-1).url, "https://upload.wikimedia.org/wikipedia/commons/a/a9/Example.jpg");

  const n = imported.length;
  const own = await jsonPost("/blog/import-image", user, { url: OWN_COVER });
  assert.equal(own.body.url, OWN_COVER, "already ours: kept as is");
  assert.equal(imported.length, n, "and not copied again");
});

test("a picture that can't be copied, or a bad link, is a message for the writer", async () => {
  const user = await makeUser();
  importFails = true;
  try {
    const res = await jsonPost("/blog/import-image", user, { url: "https://example.com/not-a-picture" });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /couldn't copy that image/i);
  } finally {
    importFails = false;
  }
  const bad = await jsonPost("/blog/import-image", user, { url: "http://169.254.169.254/latest/meta-data" });
  assert.equal(bad.status, 400);
});

// ── server autosave ─────────────────────────────────────────────────────────

test("autosave makes one draft and keeps updating it", async () => {
  const user = await makeUser();
  const first = await jsonPost("/blog/autosave-draft", user, { title: "", body: "<p>Three whole words</p>" });
  assert.equal(first.status, 200, first.text);
  const id = first.body.id;
  const second = await jsonPost("/blog/autosave-draft", user, {
    draftId: id, title: "A working title", body: "<p>More words now<script>alert(1)</script></p>",
    aiCoverURL: "https://elsewhere.example/hotlink.jpg", tags: "travel, food",
  });
  assert.equal(second.body.id, id);
  const drafts = await ctx.Blog.find({ createdBy: user._id });
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].status, "draft");
  assert.equal(drafts[0].title, "A working title");
  assert.doesNotMatch(drafts[0].body, /script/);
  assert.equal(drafts[0].coverImageURL, "", "outside covers are never stored by autosave");

  const empty = await jsonPost("/blog/autosave-draft", user, { title: " ", body: "<p></p>" });
  assert.equal(empty.status, 400);
});

test("autosave can't touch someone else's post, or a post that's already live", async () => {
  const owner = await makeUser();
  const other = await makeUser();
  const mine = await jsonPost("/blog/autosave-draft", owner, { title: "Mine", body: "<p>x</p>" });
  const res = await jsonPost("/blog/autosave-draft", other, { draftId: mine.body.id, title: "Taken", body: "<p>y</p>" });
  assert.equal(res.status, 404);
  assert.equal((await ctx.Blog.findById(mine.body.id)).title, "Mine");

  const live = await ctx.Blog.create({ title: "Live", body: "<p>z</p>", createdBy: owner._id, status: "published" });
  const again = await jsonPost("/blog/autosave-draft", owner, { draftId: String(live._id), title: "Overwritten", body: "<p>q</p>" });
  assert.equal(again.status, 404);
  assert.equal((await ctx.Blog.findById(live._id)).title, "Live");
});

// ── publishing (POST /blog is limited to 5 an hour per address: 5 below) ────

test("1. a cover that can't be copied sends the writer back to the editor, post not saved", async () => {
  const user = await makeUser();
  importFails = true;
  let res;
  try {
    res = await formPost("/blog", user, {
      title: "Wikimedia cover", body: LONG_BODY, category: "Travel", tags: "travel",
      aiCoverURL: "https://upload.wikimedia.org/x/broken.jpg", action: "publish",
    });
  } finally {
    importFails = false;
  }
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, "/blog/add-new");
  assert.equal(savedCookie(res), undefined, "the editor keeps its copy");
  assert.equal(await ctx.Blog.countDocuments({ createdBy: user._id }), 0);
});

test("2. an outside cover link is copied, never hotlinked, and the editor is told the post is stored", async () => {
  const user = await makeUser();
  const res = await formPost("/blog", user, {
    title: "Hotlinked cover", body: LONG_BODY, category: "Travel", tags: "travel",
    aiCoverURL: "https://upload.wikimedia.org/x/fine.jpg", action: "publish",
  });
  assert.equal(res.status, 302, res.text);
  assert.match(res.headers.location, /\?published=1$/);
  assert.match(savedCookie(res) || "", /^lumina_saved=new-blog;/);
  const post = await ctx.Blog.findOne({ createdBy: user._id });
  assert.match(post.coverImageURL, /^https:\/\/res\.cloudinary\.com\/demo\//);
});

test("3. a post the moderator rejects goes back to the editor with the reason", async () => {
  const user = await makeUser();
  const res = await formPost("/blog", user, {
    title: "Strong words", body: `<p>This is bullshit.</p>${LONG_BODY}`, category: "Travel", tags: "travel",
    aiCoverURL: OWN_COVER, action: "publish",
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, "/blog/add-new");
  assert.equal(savedCookie(res), undefined);
  assert.equal(await ctx.Blog.countDocuments({ createdBy: user._id }), 0);
});

test("4. publishing an autosaved draft turns that draft into the post", async () => {
  const user = await makeUser();
  // A draft saved moments ago doesn't count towards the publish cooldown.
  const saved = await jsonPost("/blog/autosave-draft", user, { title: "Early title", body: "<p>Early words here</p>" });
  const id = saved.body.id;
  const createdBefore = (await ctx.Blog.findById(id)).createdAt;

  const page = await request(ctx.app).get("/blog/add-new").set("Cookie", authCookie(user));
  assert.equal(page.status, 200, "the editor opens: drafts never trigger a cooldown");

  const res = await formPost("/blog", user, {
    draftId: id, title: "The Final Title", body: LONG_BODY, category: "Travel", tags: "travel",
    aiCoverURL: OWN_COVER, action: "publish",
  });
  assert.equal(res.status, 302, res.text);
  const posts = await ctx.Blog.find({ createdBy: user._id });
  assert.equal(posts.length, 1, "no second copy");
  assert.equal(String(posts[0]._id), id);
  assert.equal(posts[0].status, "published");
  assert.equal(posts[0].coverImageURL, OWN_COVER);
  assert.match(posts[0].slug, /^the-final-title/);
  assert.ok(posts[0].createdAt > createdBefore, "goes to the top of the feed");
  assert.match(res.headers.location, new RegExp(`^/blog/${posts[0].slug}\\?published=1$`));

  // Right after publishing the editor still opens, with when they can publish next.
  const after = await request(ctx.app).get("/blog/add-new").set("Cookie", authCookie(user));
  assert.equal(after.status, 200);
  assert.match(after.text, /You can publish again in \d+ min/);
});

test("5. publishing again too soon goes back to the editor, with the post kept", async () => {
  const user = await ctx.User.findOne({ fullName: `Writer ${seq}` });
  const res = await formPost("/blog", user, {
    title: "Second one", body: LONG_BODY, category: "Travel", tags: "travel", aiCoverURL: OWN_COVER, action: "publish",
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, "/blog/add-new");
  assert.equal(savedCookie(res), undefined);
});

test("6. over the hourly limit: back to the editor, not a plain-text page", async () => {
  const user = await makeUser();
  const res = await formPost("/blog", user, {
    title: "One too many", body: LONG_BODY, category: "Travel", tags: "travel", aiCoverURL: OWN_COVER, action: "publish",
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, "/blog/add-new");
});

// ── editing ─────────────────────────────────────────────────────────────────

test("editing keeps the current cover without copying it again, and tells the editor it's stored", async () => {
  const user = await makeUser();
  const post = await ctx.Blog.create({
    title: "Old post", body: LONG_BODY, createdBy: user._id, status: "published",
    coverImageURL: "https://legacy.example.com/hotlinked.jpg", category: "Travel", tags: ["travel"],
    updatedAt: new Date(Date.now() - 60 * 60 * 1000),
  });
  await ctx.Blog.collection.updateOne({ _id: post._id }, { $set: { updatedAt: new Date(Date.now() - 3600e3) } });
  const n = imported.length;
  const res = await formPost(`/blog/edit/${post._id}`, user, {
    title: "Old post", body: LONG_BODY, category: "Travel", tags: "travel",
    aiCoverURL: "https://legacy.example.com/hotlinked.jpg", action: "publish",
  });
  assert.equal(res.status, 302, res.text);
  assert.equal(imported.length, n, "unchanged cover: no import");
  assert.equal((await ctx.Blog.findById(post._id)).coverImageURL, "https://legacy.example.com/hotlinked.jpg");
  assert.match(savedCookie(res) || "", new RegExp(`^lumina_saved=edit-blog-${post._id};`));
});

test("the editors load the cover, autosave and draft scripts", async () => {
  const user = await makeUser();
  const page = await request(ctx.app).get("/blog/add-new").set("Cookie", authCookie(user));
  assert.match(page.text, /<input type="hidden" id="draftId" name="draftId">/);
  assert.match(page.text, /editor-cover\.js/);
  assert.match(page.text, /editor-drafts\.js/);
  assert.match(page.text, /data-action="coverFromLink"/);
});
