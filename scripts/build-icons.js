#!/usr/bin/env node
// Builds a small Font Awesome: only the icons this site uses.
//
// The full set is about 100KB of CSS plus a 150KB font that every page waited
// for, while the site uses around a hundred icons. This script:
//   1. scans the views, browser scripts, CSS and server code for icon names
//      ("fa-...") and for icons drawn from CSS by code point ("\f06e");
//   2. keeps every Font Awesome rule except the icon rules nobody uses;
//   3. cuts the three fonts (solid, regular, brands) down to those icons.
//
// Output goes to public/icons/ with content-hashed names, so browsers can keep
// each file for a year. Run it after adding an icon:
//
//   npm run build:icons
//
// tests/icons.test.js fails if a page uses an icon this build left out.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT = path.join(__dirname, "..");
const FA = path.join(ROOT, "node_modules/@fortawesome/fontawesome-free");
const OUT = path.join(ROOT, "public/icons");

// Where icon names can appear. Server code is included because some pages get
// their icon names from routes and services.
const SCAN_DIRS = ["views", "public/javascript", "public/css", "routes", "services", "models", "config", "middleware", "utils"];
const SCAN_FILES = ["index.js"];
const SCAN_EXT = /\.(ejs|js|css|json|html)$/;

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (p === OUT) continue; // our own output
      walk(p, out);
    } else if (SCAN_EXT.test(e.name)) out.push(p);
  }
  return out;
}

function sourceFiles() {
  const files = SCAN_DIRS.flatMap((d) => walk(path.join(ROOT, d)));
  for (const f of SCAN_FILES) files.push(path.join(ROOT, f));
  return files.filter((f) => fs.existsSync(f));
}

// Every "fa-name" token, and every "\fxxx" code point written in our own CSS.
function usedIcons() {
  const names = new Set();
  const codepoints = new Set();
  for (const file of sourceFiles()) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/\bfa-([a-z0-9]+(?:-[a-z0-9]+)*)/g)) names.add(m[1]);
    if (file.endsWith(".css")) {
      for (const m of text.matchAll(/content:\s*["']\\(f[0-9a-f]{3})["']/gi)) codepoints.add(parseInt(m[1], 16));
    }
  }
  return { names, codepoints };
}

// Splits a stylesheet into its top-level blocks ("selector { ... }"), keeping
// at-rules with nested blocks (@keyframes, @media) whole.
function topLevelBlocks(css) {
  const blocks = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        blocks.push(css.slice(start, i + 1).trim());
        start = i + 1;
      }
    }
  }
  return blocks.filter(Boolean);
}

const ICON_SELECTOR = /^\.fa-([a-z0-9]+(?:-[a-z0-9]+)*)::?before$/;

// Parses a CSS escape such as "\f06e" or "\30 " into a code point.
function codepointOf(body) {
  const m = body.match(/content:\s*"\\([0-9a-f]+)\s*"/i);
  return m ? parseInt(m[1], 16) : null;
}

function buildCss(names) {
  const css = fs.readFileSync(path.join(FA, "css/all.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const kept = [];
  const codepoints = new Set();
  const keptNames = new Set();

  for (const block of topLevelBlocks(css)) {
    const brace = block.indexOf("{");
    const selectors = block.slice(0, brace).split(",").map((s) => s.trim());
    const body = block.slice(brace);

    // The v4 compatibility font only serves the old v4 shims, which this site
    // does not load.
    if (selectors[0] === "@font-face" && /v4compatibility/.test(body)) continue;

    const iconNames = selectors.map((s) => (s.match(ICON_SELECTOR) || [])[1]);
    if (iconNames.every(Boolean)) {
      const used = selectors.filter((s, i) => names.has(iconNames[i]));
      if (!used.length) continue;
      used.forEach((s) => keptNames.add(s.match(ICON_SELECTOR)[1]));
      const cp = codepointOf(body);
      if (cp != null) codepoints.add(cp);
      kept.push(`${used.join(",")}${body}`);
      continue;
    }
    kept.push(block);
  }
  return { css: kept.join("\n"), codepoints, keptNames };
}

function minify(css) {
  return css
    .replace(/\s+/g, " ")
    .replace(/\s*([{}:;,>])\s*/g, "$1")
    .replace(/;}/g, "}")
    .trim();
}

const hash = (buf) => crypto.createHash("sha256").update(buf).digest("hex").slice(0, 10);

async function main() {
  const subsetFont = require("subset-font");
  const { names, codepoints: cssCodepoints } = usedIcons();
  const built = buildCss(names);
  const codepoints = new Set([...built.codepoints, ...cssCodepoints]);
  const text = [...codepoints].map((cp) => String.fromCodePoint(cp)).join("");

  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  let css = built.css;
  const sizes = {};
  for (const font of ["fa-solid-900", "fa-regular-400", "fa-brands-400"]) {
    const original = fs.readFileSync(path.join(FA, `webfonts/${font}.woff2`));
    const small = await subsetFont(original, text, { targetFormat: "woff2" });
    const name = `${font}.${hash(small)}.woff2`;
    fs.writeFileSync(path.join(OUT, name), small);
    sizes[font] = [original.length, small.length];
    // Every browser that runs this site reads woff2; the .ttf fallback goes.
    css = css.replace(
      new RegExp(`url\\("\\.\\./webfonts/${font}\\.woff2"\\) format\\("woff2"\\), url\\("\\.\\./webfonts/${font}\\.ttf"\\) format\\("truetype"\\)`, "g"),
      `url("${name}") format("woff2")`
    );
  }

  const header = `/* Font Awesome Free ${require(path.join(FA, "package.json")).version}, cut to the ${built.keptNames.size} icons this site uses by scripts/build-icons.js. License: https://fontawesome.com/license/free (Icons: CC BY 4.0, Fonts: SIL OFL 1.1, Code: MIT) */\n`;
  const finalCss = header + minify(css);
  const cssName = `fa.${hash(finalCss)}.css`;
  fs.writeFileSync(path.join(OUT, cssName), finalCss);
  fs.writeFileSync(
    path.join(OUT, "manifest.json"),
    JSON.stringify({ css: `/icons/${cssName}`, icons: [...built.keptNames].sort() }, null, 2) + "\n"
  );

  console.log(`icons kept: ${built.keptNames.size}, glyphs: ${codepoints.size}`);
  console.log(`css: ${fs.statSync(path.join(FA, "css/all.min.css")).size} -> ${Buffer.byteLength(finalCss)} bytes`);
  for (const [font, [a, b]] of Object.entries(sizes)) console.log(`${font}: ${a} -> ${b} bytes`);
}

module.exports = { usedIcons, buildCss };

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
