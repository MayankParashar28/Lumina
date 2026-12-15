// Server-side HTML sanitisation for user-authored content.
//
// views/blog.ejs also runs DOMPurify in the browser before injecting a post's
// body, but that is a rendering convenience, not a security boundary: anything
// that POSTs straight to /blog or /blog/edit/:id skips the editor entirely, and
// whatever it sends is stored verbatim and served to every reader. This module
// is the boundary — it runs on the way IN, so the database never holds markup
// we would not be willing to serve.
//
// DOMPurify + jsdom rather than sanitize-html: both are already dependencies
// (dompurify is served to the browser from node_modules, jsdom is present), so
// this adds nothing to the install, and the server allowlist below is then
// enforced by the same library the client already uses.
const createDOMPurify = require('dompurify');

// The two video players a post may frame, normalised to the one URL shape the
// editor writes (public/javascript/editor-blocks.js). Anything else -- another
// host, a javascript: URL, a YouTube URL with odd paths -- returns null.
// youtube.com/embed links (what YouTube's own "Embed" button gives) are kept
// too, and switched to the no-cookie player like every other YouTube embed.
const YOUTUBE_EMBED = /^https:\/\/(?:www\.youtube-nocookie\.com|(?:www\.|m\.)?youtube\.com)\/embed\/([A-Za-z0-9_-]{11})(?:\?[^"'<>\s]*)?$/;
const VIMEO_EMBED = /^https:\/\/player\.vimeo\.com\/video\/(\d{1,12})(?:\?[^"'<>\s]*)?$/;
function embedSrc(src) {
    const value = String(src || '').trim();
    let m = YOUTUBE_EMBED.exec(value);
    if (m) return `https://www.youtube-nocookie.com/embed/${m[1]}`;
    m = VIMEO_EMBED.exec(value);
    if (m) {
        // Unlisted Vimeo videos only play with their privacy hash.
        const h = /[?&]h=([a-f0-9]{6,20})(?:&|$)/.exec(value);
        return `https://player.vimeo.com/video/${m[1]}${h ? `?h=${h[1]}` : ''}`;
    }
    return null;
}
// Videos are only ever uploaded to Cloudinary (POST /blog/editor-video).
const isCloudinaryVideo = (src) => /^https:\/\/res\.cloudinary\.com\/[\w-]+\/video\/upload\/[^"'<>\s]+$/.test(String(src || ''));
const isCloudinaryPoster = (src) => /^https:\/\/res\.cloudinary\.com\/[\w-]+\/(?:video|image)\/upload\/[^"'<>\s]+$/.test(String(src || ''));

// jsdom costs ~100ms to load and a process that never sanitises (the worker)
// should not pay it, so the window is built on first use.
let dompurify = null;
function purifier() {
    if (dompurify) return dompurify;

    const { JSDOM } = require('jsdom');
    dompurify = createDOMPurify(new JSDOM('').window);

    // Quill writes target="_blank" on every link. Pair it with rel so the opened
    // page cannot reach back through window.opener.
    dompurify.addHook('afterSanitizeAttributes', (node) => {
        if (node.tagName === 'A' && node.hasAttribute('target')) {
            node.setAttribute('rel', 'noopener noreferrer');
        }
    });

    // Media gate: a frame or a video survives only if it points where the
    // editor itself would have put it. Checked on the element, before its
    // attributes are filtered, so a rejected one disappears whole rather than
    // leaving an empty <iframe> behind.
    dompurify.addHook('uponSanitizeElement', (node, data) => {
        const tag = data.tagName;
        const drop = () => node.parentNode && node.parentNode.removeChild(node);
        if (tag === 'iframe') {
            if (!embedSrc(node.getAttribute && node.getAttribute('src'))) drop();
        } else if (tag === 'video') {
            if (!isCloudinaryVideo(node.getAttribute && node.getAttribute('src'))) drop();
        } else if (node.classList && node.classList.contains('lx-uploading')) {
            // An upload placeholder saved mid-upload: nothing to show a reader.
            drop();
        }
    });

    // Fixed attributes, whatever was submitted. A frame gets a sandbox, a
    // referrer (YouTube refuses to play with none, and the site's policy is
    // no-referrer), and lazy loading; a video gets native controls only.
    dompurify.addHook('afterSanitizeAttributes', (node) => {
        if (node.tagName === 'IFRAME') {
            const src = embedSrc(node.getAttribute('src'));
            for (const name of Array.from(node.attributes).map((a) => a.name)) node.removeAttribute(name);
            node.setAttribute('src', src);
            node.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation allow-popups');
            node.setAttribute('allow', 'fullscreen; picture-in-picture; encrypted-media');
            node.setAttribute('allowfullscreen', '');
            node.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
            node.setAttribute('loading', 'lazy');
            node.setAttribute('title', node.getAttribute('title') || 'Embedded video');
        } else if (node.tagName === 'VIDEO') {
            node.setAttribute('controls', '');
            node.setAttribute('preload', 'metadata');
            node.setAttribute('playsinline', '');
            const poster = node.getAttribute('poster');
            if (poster && !isCloudinaryPoster(poster)) node.removeAttribute('poster');
        }
    });

    return dompurify;
}

// What the editor actually produces. Quill 1.3.6 is configured (views/addBlog.ejs,
// views/editBlog.ejs) with: header 1-3, bold/italic/underline/strike, blockquote,
// code-block, ordered/bullet list, colour/background, link, image. That maps onto
// h1-h3, strong/em/u/s, blockquote, pre, ol/ul/li, span, a, img — plus p and br,
// which it emits for every paragraph and blank line.
//
// The rest of the list is close relatives a writer can get in by pasting (h4-h6,
// tables, definition lists, figures, hr, sub/sup, inline code). They render as
// text and cannot load or run anything, so permitting them avoids mangling an
// otherwise legitimate post.
//
// Media blocks (editor-blocks.js) add figure/figcaption around images, tables,
// galleries and videos, <video> for uploads, and <iframe> for YouTube/Vimeo.
// iframe and video are allowed as TAGS here but each one is checked by the
// hooks above: a frame must be a YouTube (nocookie) or Vimeo player URL, a
// video must be a Cloudinary upload, and their attributes are rewritten to a
// fixed safe set. Anything else is removed whole.
//
// Deliberately absent: script, style, object, embed, form/input/button,
// svg, math, link, meta, base, audio, source.
const POST_ALLOWED_TAGS = [
    // Blocks
    'p', 'div', 'br', 'hr',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'blockquote', 'pre', 'figure', 'figcaption',
    'ol', 'ul', 'li', 'dl', 'dt', 'dd',
    // Inline
    'a', 'span', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'del', 'ins',
    'mark', 'small', 'sub', 'sup', 'code', 'kbd', 'samp', 'abbr', 'cite', 'q',
    // Media (iframe and video are host-checked by the hooks in purifier())
    'img', 'video', 'iframe',
    // Tables
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'col', 'colgroup',
];

// `class` and `style` are both load-bearing for Quill output and are kept on
// purpose. Quill marks code blocks with class="ql-syntax", list indentation with
// class="ql-indent-N" and alignment with class="ql-align-*"; dropping class would
// flatten every code block and indented list in the archive. Colour and highlight
// are inline styles (style="color: rgb(...)"), and DOMPurify sanitises the CSS it
// finds in a style attribute, so expression()/url(javascript:) do not survive.
//
// No attribute here can execute: every on* handler is excluded by virtue of not
// being listed, and href/src values still go through DOMPurify's URI check, which
// rejects javascript: and allows data: only on <img> (which is how Quill's image
// button embeds an upload).
//
// Residual risk, accepted knowingly: `style` still lets an author apply arbitrary
// CSS (position:fixed and the like) inside their own post page. DOMPurify has no
// property-level allowlist, the browser-side pass permits the same thing today,
// and the outcome is an author defacing their own page — not script execution or
// session theft. Narrowing it to colour/background would need a custom CSS pass.
const POST_ALLOWED_ATTR = [
    'href', 'target', 'rel', 'title',
    'src', 'alt', 'width', 'height', 'loading',
    'class', 'style', 'dir', 'lang', 'spellcheck',
    'colspan', 'rowspan', 'scope', 'start', 'reversed', 'value',
    // <video>; iframe attributes are set by the hook, not taken from input.
    'controls', 'preload', 'playsinline', 'poster',
    // Quill 2 marks bullet vs ordered items with data-list; harmless and future-proof.
    'data-list',
];

/**
 * Sanitizes HTML content.
 * @param {string} html - The raw HTML to sanitize.
 * @param {Object} [options] - Additional DOMPurify options.
 * @returns {string} - The sanitized HTML.
 */
const sanitizeHTML = (html, options = {}) => {
    if (typeof html !== 'string') return '';
    return purifier().sanitize(html, {
        ALLOWED_TAGS: options.ALLOWED_TAGS || POST_ALLOWED_TAGS,
        ALLOWED_ATTR: options.ALLOWED_ATTR || POST_ALLOWED_ATTR,
        ...options
    });
};

/**
 * Sanitizes a blog post body on its way into the database. Call this on every
 * write path that accepts post HTML; models/blog.js also applies it in a
 * pre-validate hook so a path that forgets cannot store raw markup.
 * @param {string} html - The submitted post body.
 * @returns {string} - The sanitized body.
 */
const sanitizePostBody = (html) => sanitizeHTML(html);

/**
 * Strips all HTML tags from a string.
 * @param {string} text - The text to strip tags from.
 * @returns {string} - Plain text.
 */
const stripTags = (text) => {
    if (typeof text !== 'string') return '';
    return purifier().sanitize(text, { ALLOWED_TAGS: [], ALLOWED_ATTR: [] });
};

module.exports = {
    embedSrc,
    sanitizeHTML,
    sanitizePostBody,
    stripTags,
    POST_ALLOWED_TAGS,
    POST_ALLOWED_ATTR
};
