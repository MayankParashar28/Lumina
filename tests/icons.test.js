// The cut-down icon set (scripts/build-icons.js). If a page starts using an
// icon the build left out, it shows up blank, so this fails instead.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const request = require("supertest");

const { usedIcons, buildCss } = require("../scripts/build-icons");
const { bootApp } = require("./helpers/app");

const manifest = require("../public/icons/manifest.json");

test("every icon the site uses is in the built set (run npm run build:icons)", () => {
  const { names } = usedIcons();
  // Which of the names are real icons: the same rule the build applies.
  const { keptNames } = buildCss(names);
  const missing = [...keptNames].filter((n) => !manifest.icons.includes(n));
  assert.deepEqual(missing, [], `icons missing from public/icons: ${missing.join(", ")}`);
});

test("the built files exist", () => {
  const css = path.join(__dirname, "..", "public", manifest.css);
  assert.ok(fs.existsSync(css), manifest.css);
  const text = fs.readFileSync(css, "utf8");
  for (const m of text.matchAll(/url\("([^"]+)"\)/g)) {
    assert.ok(fs.existsSync(path.join(path.dirname(css), m[1])), m[1]);
  }
  assert.match(text, /\.fa-heart::before\{content:"\\f004"\}/);
});

test("pages load the cut-down set, cached for a year", async () => {
  const ctx = await bootApp();
  try {
    const page = await request(ctx.app).get("/about");
    assert.ok(page.text.includes(`<link rel="stylesheet" href="${manifest.css}">`));
    assert.ok(!page.text.includes("all.min.css"));

    const css = await request(ctx.app).get(manifest.css);
    assert.equal(css.status, 200);
    assert.match(css.headers["cache-control"], /max-age=31536000, immutable/);
  } finally {
    await ctx.stop();
  }
});

test("pages allow pinch-zoom; iOS-only script stops focus zoom", async () => {
  const ctx = await bootApp();
  try {
    const page = await request(ctx.app).get("/about");
    assert.ok(page.text.includes('<meta name="viewport" content="width=device-width, initial-scale=1">'));
    assert.ok(!/user-scalable=no/.test(page.text));
    assert.match(page.text, /iPad\|iPhone\|iPod[\s\S]{0,200}maximum-scale=1/);
  } finally {
    await ctx.stop();
  }
});

test("the connector address pasted with a full stop reaches /mcp", async () => {
  const ctx = await bootApp();
  try {
    for (const p of ["/mcp.", "/mcp..", "/mcp./"]) {
      const res = await request(ctx.app).post(p).send({});
      assert.equal(res.status, 308, p);
      assert.equal(res.headers.location, "/mcp");
    }
    const other = await request(ctx.app).get("/mcpx");
    assert.equal(other.status, 404);
  } finally {
    await ctx.stop();
  }
});
