// Noise that used to reach the production logs:
//   - scanner probes (/xmlrpc.php, /.env) were logged as CSRF token errors
//   - a signed-out visit to /notifications was logged as a warning and got JSON
//   - connect-flash called util.isArray, which Node warns about (DEP0044)
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { bootApp } = require("./helpers/app");

let ctx;
test.before(async () => { ctx = await bootApp(); });
test.after(async () => { await ctx.stop(); });

test("scanner probes get a plain 404 before sessions and CSRF", async () => {
  for (const [method, path] of [
    ["post", "/xmlrpc.php"],
    ["get", "/wp-login.php"],
    ["get", "/wp-admin/setup-config.php"],
    ["get", "/.env"],
    ["get", "/.git/config"],
  ]) {
    const res = await request(ctx.app)[method](path);
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.equal(res.text, "Not found");
    assert.equal(res.headers["set-cookie"], undefined, "no session for a probe");
  }
});

test("real pages are not caught by the probe filter", async () => {
  const res = await request(ctx.app).get("/");
  assert.equal(res.status, 200);
});

test("signed out: /notifications sends a browser to sign in, a script gets 401", async () => {
  const page = await request(ctx.app).get("/notifications").set("Accept", "text/html");
  assert.equal(page.status, 302);
  assert.equal(page.headers.location, "/user/signin");

  const api = await request(ctx.app).get("/notifications").set("Accept", "application/json");
  assert.equal(api.status, 401);
});

test("flash keeps connect-flash's behaviour without util.isArray", () => {
  const flash = require("../utils/flash");
  const req = { session: {} };
  flash()(req, {}, () => {});
  assert.equal(req.flash("info", "one"), 1);
  assert.equal(req.flash("info", ["two", "three"]), 3);
  assert.equal(req.flash("error", "Hi %s", "Mayank"), 1);
  assert.deepEqual(req.flash("info"), ["one", "two", "three"]);
  assert.deepEqual(req.flash("info"), []);
  assert.deepEqual(req.flash(), { error: ["Hi Mayank"] });
  assert.deepEqual(req.flash(), {});

  let warned = false;
  const onWarn = (w) => { if (w.code === "DEP0044") warned = true; };
  process.on("warning", onWarn);
  req.flash("x", ["a"]);
  process.removeListener("warning", onWarn);
  assert.equal(warned, false);
});
