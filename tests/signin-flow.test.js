// Signing in must land on a signed-in page on the first try.
//
// The bug this guards: the signed-out landing page was sent with
// `stale-while-revalidate=300`, so Safari and Firefox showed their stored copy
// of it straight after the sign-in redirect to "/" -- the reader still saw
// "Sign In" and had to click it again before the page caught up.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

// A known captcha, so the form can be filled in like a person would.
const svgCaptcha = require("svg-captcha");
svgCaptcha.create = () => ({ text: "ABCDE", data: "<svg></svg>" });

const { bootApp } = require("./helpers/app");

let ctx;

test.before(async () => {
  ctx = await bootApp();
  await ctx.User.create({
    fullName: "Katherine Johnson",
    email: "katherine@example.com",
    password: "password123",
    isVerified: true,
  });
});

test.after(async () => {
  if (ctx) await ctx.stop();
});

test("the signed-out landing page may not be shown from the browser cache without asking", async () => {
  const res = await request(ctx.app).get("/");
  const cc = res.headers["cache-control"] || "";

  assert.equal(res.status, 200);
  assert.match(cc, /\bno-cache\b/, "browsers must revalidate before reusing it");
  assert.doesNotMatch(cc, /stale-while-revalidate/, "browsers would show the stale signed-out page after sign-in");
  assert.doesNotMatch(cc, /max-age=[1-9]/, "no freshness window for the browser either");
});

test("the sign-in and sign-up forms are never stored", async () => {
  for (const path of ["/user/signin", "/user/signup"]) {
    const res = await request(ctx.app).get(path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers["cache-control"], "no-store", `${path}: a restored copy carries a dead CSRF token`);
  }
});

test("one submit of the sign-in form lands on a signed-in home page", async () => {
  const agent = request.agent(ctx.app);

  // The visitor first sees the anonymous home page (this is what was cached).
  const before = await agent.get("/");
  assert.equal(before.status, 200);

  const form = await agent.get("/user/signin");
  const csrf = (form.text.match(/name="_csrf"[^>]*value="([^"]+)"/) || [])[1];
  assert.ok(csrf, "form has a CSRF token");
  await agent.get("/captcha").expect(200);

  const submit = await agent
    .post("/user/signin")
    .type("form")
    .send({ _csrf: csrf, email: "katherine@example.com", password: "password123", captcha: "abcde" });
  assert.equal(submit.status, 302);
  assert.equal(submit.headers.location, "/");
  assert.ok(
    (submit.headers["set-cookie"] || []).some((c) => c.startsWith("token=")),
    "the auth cookie is set by the first submit"
  );

  const after = await agent.get("/");
  assert.equal(after.status, 200);
  assert.equal(after.headers["cache-control"], "private, no-cache");
  assert.notEqual(after.headers["x-cache"], "HIT", "never the cached anonymous page");
  assert.notEqual(after.headers.etag, before.headers.etag, "a different page from the signed-out one");
  assert.match(after.text, /\/user\/logout/, "the signed-in navigation is shown");
});
