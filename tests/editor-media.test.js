// Rich post blocks: what the sanitiser lets through, the video/image upload
// endpoints, and the CSP that lets embedded players and videos load.
//
// The editor side (public/javascript/editor-blocks.js) writes tables,
// galleries, captioned images, uploaded videos and YouTube/Vimeo players as
// plain markup. These tests pin the server's half: every one of those blocks
// survives a save, and nothing that only looks like one does.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { Writable } = require("node:stream");

const { sanitizePostBody, embedSrc } = require("../utils/sanitize");
const { cloudinary } = require("../config/cloudConfig");
const { bootApp, authCookie, csrfFor } = require("./helpers/app");

let ctx, cookie;
const uploads = [];

test.before(async () => {
  // Stand in for Cloudinary: collect what would have been sent.
  cloudinary.uploader.upload_stream = (opts, cb) => {
    const chunks = [];
    const w = new Writable({ write(chunk, _e, next) { chunks.push(chunk); next(); } });
    w.on("finish", () => {
      uploads.push(opts);
      const kind = opts.resource_type === "video" ? "video" : "image";
      const ext = kind === "video" ? "mov" : "png";
      cb(null, {
        secure_url: `https://res.cloudinary.com/demo/${kind}/upload/v1/${opts.folder}/clip.${ext}`,
        public_id: `${opts.folder}/clip`,
        bytes: Buffer.concat(chunks).length,
      });
    });
    return w;
  };

  ctx = await bootApp();
  const writer = await ctx.User.create({
    fullName: "Ida Wells", email: "ida@example.com", password: "password123", isVerified: true,
  });
  cookie = authCookie(writer);
});

test.after(async () => {
  if (ctx) await ctx.stop();
});

// ── sanitiser ───────────────────────────────────────────────────────────────

test("every editor block survives a save unchanged in substance", () => {
  const html =
    '<figure class="lx-table" contenteditable="false"><table><thead><tr><th scope="col">Plan</th></tr></thead><tbody><tr><td>Free</td></tr></tbody></table></figure>' +
    '<figure class="lx-gallery"><div class="lx-gallery-grid lx-n2"><img src="https://res.cloudinary.com/demo/image/upload/a.png" alt="A" loading="lazy"><img src="https://res.cloudinary.com/demo/image/upload/b.png" alt="B"></div><figcaption>Two</figcaption></figure>' +
    '<figure class="lx-figure lx-wide"><img src="https://res.cloudinary.com/demo/image/upload/c.png" alt="C"><figcaption>One</figcaption></figure>' +
    '<figure class="lx-video"><video src="https://res.cloudinary.com/demo/video/upload/v1/clip.mp4" poster="https://res.cloudinary.com/demo/video/upload/v1/clip.jpg" controls></video></figure>' +
    '<figure class="lx-embed"><div class="lx-embed-frame"><iframe src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"></iframe></div></figure>' +
    '<hr class="lx-divider">';
  const out = sanitizePostBody(html);

  assert.match(out, /<figure class="lx-table"><table><thead><tr><th scope="col">Plan<\/th>/);
  assert.equal((out.match(/<img /g) || []).length, 3, "gallery and figure images kept");
  assert.match(out, /<figcaption>Two<\/figcaption>/);
  assert.match(out, /class="lx-figure lx-wide"/);
  assert.match(out, /<video src="https:\/\/res\.cloudinary\.com\/demo\/video\/upload\/v1\/clip\.mp4" poster="https:\/\/res\.cloudinary\.com\/demo\/video\/upload\/v1\/clip\.jpg"/);
  assert.match(out, /<iframe src="https:\/\/www\.youtube-nocookie\.com\/embed\/dQw4w9WgXcQ"/);
  assert.match(out, /<hr class="lx-divider">/);
  assert.doesNotMatch(out, /contenteditable/, "editor-only attributes are not stored");
});

test("only YouTube and Vimeo players may be framed, and only in their canonical form", () => {
  assert.equal(embedSrc("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1"), "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ");
  assert.equal(embedSrc("https://player.vimeo.com/video/76979871?h=abc123&autoplay=1"), "https://player.vimeo.com/video/76979871?h=abc123");
  for (const bad of [
    "https://www.youtube.com.evil.example/embed/dQw4w9WgXcQ",
    "https://www.youtube-nocookie.com/embed/short",
    "https://evil.example/embed/dQw4w9WgXcQ",
    "https://www.youtube-nocookie.com.evil.example/embed/dQw4w9WgXcQ",
    "javascript:alert(1)",
    "http://player.vimeo.com/video/1",
  ]) {
    assert.equal(embedSrc(bad), null, bad);
    assert.doesNotMatch(sanitizePostBody(`<iframe src="${bad}"></iframe><p>x</p>`), /<iframe/i, bad);
  }
});

test("YouTube's own embed code is kept, switched to the no-cookie player", () => {
  for (const src of [
    "https://www.youtube.com/embed/dQw4w9WgXcQ",
    "https://youtube.com/embed/dQw4w9WgXcQ?si=abc&start=10",
    "https://m.youtube.com/embed/dQw4w9WgXcQ",
  ]) {
    assert.equal(embedSrc(src), "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ", src);
  }
  const out = sanitizePostBody('<iframe class="ql-video" frameborder="0" allowfullscreen="true" src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe><p>x</p>');
  assert.match(out, /<iframe[^>]+src="https:\/\/www\.youtube-nocookie\.com\/embed\/dQw4w9WgXcQ"/);
});

test("a framed player gets fixed, safe attributes whatever was submitted", () => {
  const out = sanitizePostBody(
    '<iframe src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ" srcdoc="<script>alert(1)</script>" onload="alert(1)" sandbox="allow-top-navigation allow-forms" allow="camera; microphone"></iframe>'
  );
  assert.doesNotMatch(out, /srcdoc|onload|camera|allow-top-navigation|allow-forms/);
  assert.match(out, /sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"/);
  assert.match(out, /referrerpolicy="strict-origin-when-cross-origin"/, "YouTube refuses to play without a referrer");
});

test("a video must be a Cloudinary upload, and keeps no autoplay or handlers", () => {
  assert.doesNotMatch(sanitizePostBody('<video src="https://evil.example/v.mp4"></video><p>x</p>'), /<video/);
  const out = sanitizePostBody(
    '<video src="https://res.cloudinary.com/demo/video/upload/v1/a.mp4" poster="https://evil.example/p.jpg" autoplay muted loop onplay="alert(1)"></video>'
  );
  assert.match(out, /<video src="https:\/\/res\.cloudinary\.com\/demo\/video\/upload\/v1\/a\.mp4"/);
  assert.match(out, / controls=""/);
  assert.doesNotMatch(out, /autoplay|onplay|evil\.example/);
});

test("an upload placeholder saved mid-upload is dropped", () => {
  const out = sanitizePostBody('<p>before</p><figure class="lx-uploading" data-upload-id="u1"><span>Uploading image… 40%</span></figure><p>after</p>');
  assert.equal(out, "<p>before</p><p>after</p>");
});

// ── upload endpoints ────────────────────────────────────────────────────────

test("uploads are refused before anything is sent to Cloudinary when signed out", async () => {
  const before = uploads.length;
  const { token, cookie: csrfCookie } = await csrfFor(request, ctx.app);
  for (const [path, field, type] of [["/blog/editor-video", "video", "video/mp4"], ["/blog/editor-image", "image", "image/png"]]) {
    const res = await request(ctx.app)
      .post(path)
      .set("Cookie", csrfCookie)
      .set("x-csrf-token", token)
      .attach(field, Buffer.from("data"), { filename: "f", contentType: type });
    assert.equal(res.status, 401, path);
  }
  assert.equal(uploads.length, before, "no file reached the storage engine");
});

test("a video upload returns an .mp4 and a poster frame", async () => {
  const { token, cookie: csrfCookie } = await csrfFor(request, ctx.app);
  const res = await request(ctx.app)
    .post("/blog/editor-video")
    .set("Cookie", `${csrfCookie}; ${cookie}`)
    .set("x-csrf-token", token)
    .attach("video", Buffer.alloc(2048, 1), { filename: "clip.mov", contentType: "video/quicktime" });

  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.url, "https://res.cloudinary.com/demo/video/upload/v1/lumina_videos/clip.mp4");
  assert.equal(res.body.poster, "https://res.cloudinary.com/demo/video/upload/v1/lumina_videos/clip.jpg");
  assert.equal(uploads[uploads.length - 1].resource_type, "video");
  // And what it returns is something the sanitiser will keep.
  assert.match(sanitizePostBody(`<video src="${res.body.url}" poster="${res.body.poster}"></video>`), /<video src=/);
});

test("a file that is not a video is turned away with a reason", async () => {
  const { token, cookie: csrfCookie } = await csrfFor(request, ctx.app);
  const res = await request(ctx.app)
    .post("/blog/editor-video")
    .set("Cookie", `${csrfCookie}; ${cookie}`)
    .set("x-csrf-token", token)
    .attach("video", Buffer.from("MZ"), { filename: "x.exe", contentType: "application/octet-stream" });

  assert.equal(res.status, 400);
  assert.match(res.body.error, /MP4, WebM and MOV/);
});

// ── CSP ─────────────────────────────────────────────────────────────────────

test("the page CSP lets the two players and Cloudinary video load, and nothing wider", async () => {
  const res = await request(ctx.app).get("/about");
  const csp = res.headers["content-security-policy"] || "";
  assert.match(csp, /frame-src 'self' https:\/\/www\.youtube-nocookie\.com https:\/\/player\.vimeo\.com(;|$)/);
  assert.match(csp, /media-src 'self' https:\/\/res\.cloudinary\.com blob:(;|$)/);
});
