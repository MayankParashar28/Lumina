// Cover and outside images, made safe to keep.
//
// Every picture a post shows lives on our own Cloudinary. Covers used to be
// hotlinked when a copy failed, which is how a "Free limit reached" placeholder
// from the image generator ended up saved as someone's cover, and links from
// anywhere but four hand-picked hosts were refused only at Publish.
//
//   isOwnImage(url)          already ours (Cloudinary, this account), keep as is
//   checkPublicUrl(url)      https, a public host name, no credentials
//   importImage(url)         Cloudinary fetches the picture and stores a copy
//   generateCover(opts)      the server asks the image generator, checks that
//                            it got a real picture of the size it asked for,
//                            and stores it; a placeholder is an error, never a cover
//
// Errors carry .status (an HTTP code for the route), .publicMessage (safe to
// show the writer) and, when the generator is busy, .retryAfter (seconds).
const net = require("net");
const { cloudinary } = require("../config/cloudConfig");
const logger = require("./logger");

const COVER_WIDTH = 1200;
const COVER_HEIGHT = 600;
const MAX_GENERATED_BYTES = 12 * 1024 * 1024;

function coverError(message, status, extra) {
  const err = new Error(message);
  err.publicMessage = message;
  err.status = status || 400;
  Object.assign(err, extra || {});
  return err;
}

// res.cloudinary.com/<our cloud>/image/upload/... When the cloud name isn't
// configured (tests, a fresh checkout) any Cloudinary image counts.
function isOwnImage(url) {
  let u;
  try { u = new URL(String(url || "")); } catch (_) { return false; }
  if (u.protocol !== "https:" || u.hostname !== "res.cloudinary.com") return false;
  const [cloud, kind, mode] = u.pathname.split("/").filter(Boolean);
  const own = process.env.CLOUDINARY_CLOUD_NAME;
  if (own && cloud !== own) return false;
  return kind === "image" && mode === "upload";
}

const PRIVATE_NAME = /(^|\.)(localhost|local|internal|intranet|lan|home|corp)$/i;

// The URL Cloudinary will be asked to fetch. Cloudinary does the fetching, not
// this server, but there is still no reason to pass along anything that isn't
// an ordinary public https link.
function checkPublicUrl(raw) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch (_) {
    throw coverError("That doesn't look like a link. Paste the full image address, starting with https://.");
  }
  if (u.protocol !== "https:") {
    throw coverError("Use an https:// image link.");
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (u.username || u.password || net.isIP(host) || !host.includes(".") || PRIVATE_NAME.test(host)) {
    throw coverError("That link isn't a public image address.");
  }
  if (u.href.length > 2048) throw coverError("That link is too long.");
  return u.href;
}

// Copies an outside picture onto our Cloudinary and returns the new URL.
async function importImage(raw, { folder = "lumina_uploads" } = {}) {
  if (isOwnImage(raw)) return String(raw);
  const url = checkPublicUrl(raw);
  try {
    const result = await cloudinary.uploader.upload(url, {
      folder,
      resource_type: "image",
      transformation: [{ width: 1600, crop: "limit" }, { quality: "auto" }, { fetch_format: "auto" }],
    });
    if (!result || !result.secure_url) throw new Error("no URL in the upload result");
    return result.secure_url;
  } catch (err) {
    logger.warn(`Image import failed for ${new URL(url).hostname}: ${err.message || err}`);
    throw coverError(
      "We couldn't copy that image. The site may block copying, or the link isn't a picture. Download it and upload the file instead.",
      422
    );
  }
}

// Width and height from the first bytes of a PNG, JPEG, GIF or WebP, or null.
function imageSize(buf) {
  if (!buf || buf.length < 24) return null;
  // PNG: IHDR right after the signature.
  if (buf.readUInt32BE(0) === 0x89504e47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF87a / GIF89a
  if (buf.toString("ascii", 0, 3) === "GIF") {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // WebP: RIFF....WEBP then VP8 / VP8L / VP8X
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8 " && buf.length >= 30) {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const b = buf.readUInt32LE(21);
      return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X" && buf.length >= 30) {
      return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
    }
    return null;
  }
  // JPEG: walk the segments to the first start-of-frame.
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      i += 2 + len;
    }
  }
  return null;
}

// The generator answers an over-limit request with a picture of a notice
// instead of an error, at whatever size that notice is. A real result is the
// size we asked for, so anything else is treated as "busy".
function looksLikeRequestedCover(size, width = COVER_WIDTH, height = COVER_HEIGHT) {
  if (!size || !size.width || !size.height) return false;
  const ratio = size.width / size.height;
  return Math.abs(ratio - width / height) <= 0.03 && size.width >= width * 0.75;
}

const COVER_STYLE = {
  Professional: "minimalist, corporate, clean lines, high quality, business",
  Casual: "lifestyle, cozy, warm lighting, photorealistic",
  Funny: "cartoon, vibrant, colorful, playful, illustration",
  Inspirational: "majestic, sunrise, cinematic, motivational, dreamy",
  Technical: "blueprint, futuristic, tech, glowing, neon",
};

function coverPrompt(title, tone) {
  const t = String(title || "").replace(/\s+/g, " ").trim().slice(0, 200);
  return `${t}, ${COVER_STYLE[tone] || "minimalist, high quality"}, detailed, aesthetically pleasing`;
}

function busy(retryAfter) {
  const secs = Math.max(15, Math.min(300, Number(retryAfter) || 45));
  return coverError(
    `The image generator is busy right now. Try again in about ${secs} seconds, or upload a picture.`,
    503,
    { retryAfter: secs }
  );
}

function uploadBuffer(buf, folder) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder, resource_type: "image", transformation: [{ quality: "auto" }, { fetch_format: "auto" }] },
      (err, result) => (err || !result ? reject(err || new Error("empty upload result")) : resolve(result))
    );
    stream.end(buf);
  });
}

// Overridable in tests.
let fetchImpl = (...args) => fetch(...args);

async function generateCover({ title, tone, seed } = {}) {
  if (!String(title || "").trim()) throw coverError("Add a title first so the image has something to be about.");
  const s = Number.isInteger(seed) ? seed : Math.floor(Math.random() * 1e6);
  const url =
    "https://image.pollinations.ai/prompt/" + encodeURIComponent(coverPrompt(title, tone)) +
    `?width=${COVER_WIDTH}&height=${COVER_HEIGHT}&nologo=true&seed=${s}&model=flux`;
  const headers = { Accept: "image/*" };
  if (process.env.POLLINATIONS_TOKEN) headers.Authorization = `Bearer ${process.env.POLLINATIONS_TOKEN}`;

  let res;
  try {
    res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(60000) });
  } catch (err) {
    logger.warn(`Cover generator unreachable: ${err.message || err}`);
    throw busy();
  }
  if (!res.ok) {
    logger.warn(`Cover generator answered ${res.status}`);
    throw busy(res.headers.get("retry-after"));
  }
  const type = String(res.headers.get("content-type") || "");
  if (!type.startsWith("image/")) throw busy();
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_GENERATED_BYTES) throw busy();
  const size = imageSize(buf);
  if (!looksLikeRequestedCover(size)) {
    logger.warn(`Cover generator sent a ${size ? `${size.width}x${size.height}` : "unreadable"} image; treating it as a busy notice`);
    throw busy();
  }
  try {
    const result = await uploadBuffer(buf, "lumina_uploads");
    return result.secure_url;
  } catch (err) {
    logger.error(`Storing a generated cover failed: ${err.message || err}`);
    throw coverError("The cover was made but couldn't be saved. Try again.", 502);
  }
}

module.exports = {
  isOwnImage,
  checkPublicUrl,
  importImage,
  generateCover,
  imageSize,
  looksLikeRequestedCover,
  coverPrompt,
  _setFetch(fn) { fetchImpl = fn || ((...args) => fetch(...args)); },
};
