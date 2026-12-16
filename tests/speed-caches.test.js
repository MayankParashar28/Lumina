// The in-memory caches that took round trips off every signed-in request:
// sessions (services/sessionReadCache.js) and the reader's own record
// (services/userCache.js). Both must never serve something older than the
// database, so most of this is about writes reaching them.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const { bootApp, authCookie, csrfFor } = require("./helpers/app");
const { SessionReadCache } = require("../services/sessionReadCache");
const userCache = require("../services/userCache");

// ---------------------------------------------------------------- sessions

// A stand-in for connect-mongo: counts calls, keeps lastModified like it does.
function fakeStore({ touchAfter = 24 * 3600 } = {}) {
  const data = new Map();
  const calls = { get: 0, set: 0, touch: 0, touchWrites: 0, destroy: 0 };
  return {
    calls,
    data,
    options: { touchAfter },
    get(sid, cb) {
      calls.get++;
      const d = data.get(sid);
      setImmediate(() => cb(null, d ? { ...JSON.parse(d.json), lastModified: d.lastModified } : null));
    },
    set(sid, sess, cb) {
      calls.set++;
      const { lastModified, ...rest } = sess;
      data.set(sid, { json: JSON.stringify(rest), lastModified: new Date() });
      setImmediate(() => cb(null));
    },
    touch(sid, sess, cb) {
      calls.touch++;
      const last = sess.lastModified ? sess.lastModified.getTime() : 0;
      if (last && Date.now() - last < touchAfter * 1000) return setImmediate(() => cb(null));
      calls.touchWrites++;
      setImmediate(() => cb(null));
    },
    destroy(sid, cb) {
      calls.destroy++;
      data.delete(sid);
      setImmediate(() => cb(null));
    },
  };
}

const p = (fn) => new Promise((resolve, reject) => fn((err, v) => (err ? reject(err) : resolve(v))));
const cookie = () => ({ originalMaxAge: null, expires: null, httpOnly: true, path: "/" });

test("a session is read from the database once, then from memory", async () => {
  const inner = fakeStore();
  const cache = new SessionReadCache(inner);
  await p((cb) => inner.set("s1", { cookie: cookie(), csrfToken: "abc" }, cb));

  const first = await p((cb) => cache.get("s1", cb));
  const second = await p((cb) => cache.get("s1", cb));
  assert.equal(first.csrfToken, "abc");
  assert.equal(second.csrfToken, "abc");
  assert.equal(inner.calls.get, 1);

  // Each read gets its own object: express-session mutates what it is handed.
  second.csrfToken = "changed";
  assert.equal((await p((cb) => cache.get("s1", cb))).csrfToken, "abc");
});

test("a write is what later reads see, and destroy forgets the session", async () => {
  const inner = fakeStore();
  const cache = new SessionReadCache(inner);
  await p((cb) => cache.set("s1", { cookie: cookie(), flash: { success: ["Saved"] } }, cb));
  assert.deepEqual((await p((cb) => cache.get("s1", cb))).flash, { success: ["Saved"] });
  assert.equal(inner.calls.get, 0, "served from the copy the write left behind");

  await p((cb) => cache.destroy("s1", cb));
  assert.equal(await p((cb) => cache.get("s1", cb)), null);
  assert.equal(inner.calls.get, 1, "after destroy the database is asked again");
});

test("the daily touch still skips the database when the session is fresh", async () => {
  const inner = fakeStore();
  const cache = new SessionReadCache(inner);
  await p((cb) => cache.set("s1", { cookie: cookie() }, cb));
  const sess = await p((cb) => cache.get("s1", cb));
  assert.ok(sess.lastModified instanceof Date, "lastModified comes back as a Date, not a string");
  await p((cb) => cache.touch("s1", sess, cb));
  assert.equal(inner.calls.touchWrites, 0);
});

test("an expired or old copy is not served", async () => {
  let now = Date.now();
  const inner = fakeStore();
  const cache = new SessionReadCache(inner, { ttlMs: 1000, now: () => now });
  await p((cb) => cache.set("s1", { cookie: { ...cookie(), expires: new Date(now + 500).toISOString() } }, cb));
  now += 600; // past the cookie's expiry, inside the TTL
  await p((cb) => cache.get("s1", cb));
  assert.equal(inner.calls.get, 1, "an expired session goes back to the store");

  await p((cb) => cache.set("s2", { cookie: cookie() }, cb));
  now += 1500; // past the TTL
  await p((cb) => cache.get("s2", cb));
  assert.equal(inner.calls.get, 2);
});

// ---------------------------------------------------------------- the reader's record

let ctx;

test.before(async () => {
  ctx = await bootApp();
});

test.after(async () => {
  if (ctx) await ctx.stop();
});

const makeUser = (over = {}) =>
  ctx.User.create({
    fullName: "Cache Reader",
    email: `cache-${Math.random().toString(36).slice(2)}@test.dev`,
    password: "a-long-enough-password",
    isVerified: true,
    ...over,
  });

test("a change to the reader shows on the very next page, not a minute later", async () => {
  const me = await makeUser();
  const page = () => request(ctx.app).get("/about").set("Cookie", authCookie(me));

  // A first visit writes the member's unlock state, which (rightly) drops the
  // copy; the second visit leaves one behind.
  await page();
  assert.match((await page()).text, /Cache Reader/);
  assert.ok(userCache.get(me._id), "the record is now held in memory");

  await ctx.User.updateOne({ _id: me._id }, { $set: { fullName: "Renamed Reader" } });
  assert.equal(userCache.get(me._id), null, "an update drops the copy");
  assert.match((await page()).text, /Renamed Reader/);

  const doc = await ctx.User.findById(me._id);
  doc.fullName = "Saved Reader";
  await doc.save();
  assert.match((await page()).text, /Saved Reader/);

  await ctx.User.updateMany({ _id: { $in: [me._id] } }, { $set: { fullName: "Bulk Reader" } });
  assert.match((await page()).text, /Bulk Reader/);
});

test("each request gets its own copy of the reader", async () => {
  const me = await makeUser();
  await request(ctx.app).get("/about").set("Cookie", authCookie(me));
  await request(ctx.app).get("/about").set("Cookie", authCookie(me));
  const a = userCache.get(me._id);
  a.fullName = "Tampered";
  assert.equal(userCache.get(me._id).fullName, "Cache Reader");
});

test("the bookmark button toggles on and off from the cached record", async () => {
  const me = await makeUser();
  const post = await ctx.Blog.create({
    title: "Bookmark me",
    body: "<p>" + "word ".repeat(60) + "</p>",
    category: "Tech",
    tags: ["a"],
    status: "published",
    createdBy: me._id,
    coverImageURL: "/images/default-cover.jpg",
  });
  const { token, cookie: csrfCookie } = await csrfFor(request, ctx.app);
  const click = () =>
    request(ctx.app)
      .post(`/user/bookmark/${post._id}`)
      .set("Cookie", `${csrfCookie}; ${authCookie(me)}`)
      .set("x-csrf-token", token)
      .send({});

  assert.equal((await click()).body.isBookmarked, true);
  assert.equal((await click()).body.isBookmarked, false);
  assert.equal((await click()).body.isBookmarked, true);
  const check = await request(ctx.app).get(`/user/check-bookmark/${post._id}`).set("Cookie", authCookie(me));
  assert.equal(check.body.isBookmarked, true);
});

test("reading a post adds it to history without the page waiting for it", async () => {
  const me = await makeUser();
  const post = await ctx.Blog.create({
    title: "History please",
    body: "<p>" + "word ".repeat(60) + "</p>",
    category: "Tech",
    tags: ["a"],
    status: "published",
    createdBy: me._id,
    coverImageURL: "/images/default-cover.jpg",
  });
  const res = await request(ctx.app).get(`/blog/${post.slug}`).set("Cookie", authCookie(me));
  assert.equal(res.status, 200);

  // The write is not awaited by the page, so give it a moment.
  let history = [];
  for (let i = 0; i < 20 && !history.length; i++) {
    await new Promise((r) => setTimeout(r, 50));
    history = (await ctx.User.findById(me._id).lean()).readingHistory || [];
  }
  assert.equal(history.length, 1);
  assert.equal(String(history[0].blogId), String(post._id));

  // Reading it again moves it, it does not duplicate it.
  await request(ctx.app).get(`/blog/${post.slug}`).set("Cookie", authCookie(me));
  await new Promise((r) => setTimeout(r, 200));
  history = (await ctx.User.findById(me._id).lean()).readingHistory;
  assert.equal(history.length, 1);
});
