// Fixes from the security review: who hears live notifications, who can open
// drafts, where sign-in may send you, and what a profile link may be.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const request = require("supertest");
const { io: connect } = require("socket.io-client");

const { bootApp, authCookie, csrfFor } = require("./helpers/app");

let ctx;
let seq = 0;
test.before(async () => { ctx = await bootApp(); });
test.after(async () => { if (ctx) await ctx.stop(); });

const makeUser = (over = {}) =>
  ctx.User.create({
    fullName: `Sec User ${++seq}`,
    email: `sec${seq}-${Math.random().toString(36).slice(2)}@mail.test`,
    password: "a-long-enough-password",
    isVerified: true,
    ...over,
  });

const makePost = (author, over = {}) =>
  ctx.Blog.create({
    title: `Sec Post ${++seq}`,
    body: "<p>" + "word ".repeat(80) + "</p>",
    category: "Tech",
    tags: ["one"],
    status: "published",
    createdBy: author._id,
    coverImageURL: "/images/default-avatar.png",
    ...over,
  });

// ------------------------------------------------------------ live sockets

// Attaches the app's socket.io server to a real port for the test.
async function socketServer() {
  const io = ctx.app.get("io");
  const server = http.createServer();
  io.attach(server);
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { io, url, close: () => new Promise((ok) => server.close(ok)) };
}

const open = (url, cookie) =>
  new Promise((resolve, reject) => {
    const s = connect(url, { transports: ["websocket"], extraHeaders: cookie ? { cookie } : {}, forceNew: true });
    s.on("connect", () => resolve(s));
    s.on("connect_error", reject);
  });

const settle = () => new Promise((ok) => setTimeout(ok, 150));

test("a socket only hears its own user's notifications", async () => {
  const victim = await makeUser();
  const other = await makeUser();
  const srv = await socketServer();
  const heard = { anon: [], other: [], victim: [] };
  const sockets = [];
  try {
    const anon = await open(srv.url);
    const spy = await open(srv.url, authCookie(other));
    const owner = await open(srv.url, authCookie(victim));
    sockets.push(anon, spy, owner);
    anon.on("new_notification", (m) => heard.anon.push(m));
    spy.on("new_notification", (m) => heard.other.push(m));
    owner.on("new_notification", (m) => heard.victim.push(m));

    // The two eavesdroppers ask for the victim's room by id; the owner asks for
    // nothing in particular.
    anon.emit("register", String(victim._id));
    spy.emit("register", String(victim._id));
    owner.emit("register");
    await settle();

    srv.io.to(`user:${victim._id}`).emit("new_notification", { message: "for the victim only" });
    await settle();

    assert.deepEqual(heard.victim, [{ message: "for the victim only" }]);
    assert.deepEqual(heard.anon, [], "a visitor must not hear it");
    assert.deepEqual(heard.other, [], "another user must not hear it");
  } finally {
    sockets.forEach((s) => s.close());
    await srv.close();
  }
});

test("reactions reach only readers of that post, and not in a flood", async () => {
  const srv = await socketServer();
  const postA = "a".repeat(24);
  const postB = "b".repeat(24);
  const sockets = [];
  try {
    const sender = await open(srv.url);
    const readerA = await open(srv.url);
    const readerB = await open(srv.url);
    sockets.push(sender, readerA, readerB);
    const got = { a: 0, b: 0 };
    readerA.on("float_reaction", () => got.a++);
    readerB.on("float_reaction", () => got.b++);
    sender.emit("join_blog", postA);
    readerA.emit("join_blog", postA);
    readerB.emit("join_blog", postB);
    await settle();

    // Sent to a post the sender is not reading: dropped.
    sender.emit("float_reaction", { blogId: postB, emoji: "👍" });
    await settle();
    assert.equal(got.b, 0);

    // Twenty in a burst: one gets through.
    for (let i = 0; i < 20; i++) sender.emit("float_reaction", { blogId: postA, emoji: "👍" });
    await settle();
    assert.equal(got.a, 1);

    // A room name that is not a post id is refused.
    sender.emit("join_blog", "not-a-post");
    await settle();
    assert.ok(![...srv.io.sockets.adapter.rooms.keys()].includes("blog:not-a-post"));
  } finally {
    sockets.forEach((s) => s.close());
    await srv.close();
  }
});

// ------------------------------------------------------------ drafts

test("drafts, scheduled and private posts open only for their author", async () => {
  const author = await makeUser();
  const reader = await makeUser();
  for (const status of ["draft", "scheduled", "private"]) {
    const post = await makePost(author, { title: `Hidden ${status} Title`, status, publishAt: new Date(Date.now() + 864e5) });

    const anon = await request(ctx.app).get(`/blog/${post.slug}`);
    assert.equal(anon.status, 404, `${status}: visitor`);
    assert.ok(!anon.text.includes(`Hidden ${status} Title`));

    const other = await request(ctx.app).get(`/blog/${post.slug}`).set("Cookie", authCookie(reader));
    assert.equal(other.status, 404, `${status}: another user`);

    const mine = await request(ctx.app).get(`/blog/${post.slug}`).set("Cookie", authCookie(author));
    assert.equal(mine.status, 200, `${status}: author`);

    // The old id-to-slug redirect put the title in the Location header.
    const byId = await request(ctx.app).get(`/blog/${post._id}`);
    assert.equal(byId.status, 404, `${status}: by id`);
    assert.ok(!String(byId.headers.location || "").includes("hidden"));
  }
});

test("no one can comment on someone else's draft", async () => {
  const author = await makeUser();
  const reader = await makeUser();
  const draft = await makePost(author, { status: "draft" });

  const { token, cookie } = await csrfFor(request, ctx.app);
  await request(ctx.app)
    .post(`/blog/comment/${draft._id}`)
    .set("Cookie", `${cookie}; ${authCookie(reader)}`)
    .set("x-csrf-token", token)
    .type("form")
    .send({ content: "Sneaky comment on a draft", _csrf: token });

  assert.equal(await ctx.Comment.countDocuments({ blogId: draft._id }), 0);
});

// ------------------------------------------------------------ sign-in redirect

test("the follow-then-come-back link only returns to this site", async () => {
  const target = await makeUser();
  for (const next of ["//evil.example", "/\\evil.example", "/\t/evil.example", "https://evil.example"]) {
    const res = await request(ctx.app).get(`/user/signin?follow=${target._id}&next=${encodeURIComponent(next)}`);
    const cookie = (res.headers["set-cookie"] || []).find((c) => c.startsWith("follow_intent="));
    if (!cookie) continue;
    const value = JSON.parse(decodeURIComponent(cookie.split(";")[0].slice("follow_intent=".length)));
    assert.equal(value.n, "", `next=${JSON.stringify(next)} must not be kept`);
  }
  const ok = await request(ctx.app).get(`/user/signin?follow=${target._id}&next=${encodeURIComponent("/blog/some-post")}`);
  const cookie = (ok.headers["set-cookie"] || []).find((c) => c.startsWith("follow_intent="));
  assert.ok(cookie, "the follow intent is remembered");
  assert.equal(JSON.parse(decodeURIComponent(cookie.split(";")[0].slice("follow_intent=".length))).n, "/blog/some-post");
});

// ------------------------------------------------------------ profile links

test("profile links must be web addresses", async () => {
  const user = await makeUser();
  const { token, cookie } = await csrfFor(request, ctx.app);
  const save = (fields) =>
    request(ctx.app).post("/user/edit-profile").set("Cookie", `${cookie}; ${authCookie(user)}`).set("x-csrf-token", token).type("form")
      .send({ fullName: user.fullName, email: user.email, _csrf: token, ...fields });

  const bad = await save({ website: "javascript:alert(1)" });
  assert.equal(bad.status, 400);
  const badSocial = await save({ "socials[github]": "data:text/html,hi" });
  assert.equal(badSocial.status, 400);

  const good = await save({ website: "example.com/me", "socials[github]": "https://github.com/someone" });
  assert.ok(good.status < 400, `saved: ${good.status} ${good.text.slice(0, 120)}`);
  const saved = await ctx.User.findById(user._id).lean();
  assert.equal(saved.website, "https://example.com/me");
  assert.equal(saved.socials.github, "https://github.com/someone");
});

test("an unsafe link saved before this check is not shown as a link", async () => {
  const user = await makeUser({ website: "javascript:alert(1)", socials: { github: "https://github.com/ok" } });
  await makePost(user);
  const res = await request(ctx.app).get(`/user/profile/${user._id}`);
  assert.ok(!res.text.includes("javascript:alert(1)"));
  assert.ok(res.text.includes('href="https://github.com/ok"'));
});
