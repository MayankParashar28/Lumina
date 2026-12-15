/**
 * Rich blocks for the post editor (Quill 1.3.6): tables, image galleries,
 * captioned images, uploaded videos, YouTube/Vimeo embeds and dividers, plus
 * the "/" insert menu and markdown shortcuts.
 *
 * Every block is a Quill BlockEmbed whose whole state is its value (a plain
 * object). The stored HTML is ordinary markup -- <figure class="lx-table">
 * around a <table>, <figure class="lx-gallery"> around <img>s, and so on -- so
 * a post reads fine with no JavaScript, and the server sanitiser
 * (utils/sanitize.js) only has to know a few tags. Blocks are edited through a
 * small floating panel, never in place, so nothing editor-only ever reaches
 * the saved HTML.
 *
 * This file registers the blots as soon as it loads. It must come after
 * quill.js and before `new Quill(...)`, which is how addBlog/editBlog load it.
 *
 * Usage:  LuminaEditorBlocks.attach(quill)
 */
(function () {
  "use strict";

  var Quill = window.Quill;
  if (!Quill) return;

  var Delta = Quill.import("delta");
  var BlockEmbed = Quill.import("blots/block/embed");

  var IMAGE_MAX = 5 * 1024 * 1024; // matches multer in config/cloudConfig.js
  var VIDEO_MAX = 50 * 1024 * 1024;
  var IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
  var VIDEO_TYPES = ["video/mp4", "video/webm", "video/quicktime"];
  var GALLERY_MAX = 12;
  var TABLE_MAX_ROWS = 100;
  var TABLE_MAX_COLS = 12;

  // ── small helpers ──────────────────────────────────────────────────────────

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === "text") node.textContent = v;
      else if (k === "className") node.className = v;
      else node.setAttribute(k, v === true ? "" : v);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }

  function oneLine(text, max) {
    return String(text == null ? "" : text).replace(/\s+/g, " ").trim().slice(0, max);
  }

  // Only https URLs and same-site paths go into a block. The server checks
  // again; this just keeps the editor from rendering something it would lose.
  function safeUrl(url) {
    url = String(url || "").trim();
    return /^https:\/\//i.test(url) || /^\/(?!\/)/.test(url) ? url : "";
  }

  function toast(message, type) {
    if (window.showToast) window.showToast(message, type || "info");
  }

  function csrfToken() {
    var meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") : "";
  }

  function caption(node, text) {
    if (text) node.appendChild(el("figcaption", { text: text }));
  }

  function captionOf(node) {
    var c = node.querySelector("figcaption");
    return c ? oneLine(c.textContent, 300) : "";
  }

  // ── video links ────────────────────────────────────────────────────────────

  // YouTube watch/short/share/embed links and Vimeo page/player links. Returns
  // { provider, id, h } or null. Kept in step with embedSrc() in
  // utils/sanitize.js, which decides what a reader is finally served.
  function parseVideoUrl(raw) {
    var url;
    try { url = new URL(String(raw || "").trim()); } catch (_) { return null; }
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    var host = url.hostname.replace(/^(www\.|m\.)/, "");
    var path = url.pathname;
    var m;
    if (host === "youtube.com" || host === "youtube-nocookie.com") {
      var id = url.searchParams.get("v");
      if (!id && (m = /^\/(?:embed|shorts|live)\/([A-Za-z0-9_-]{11})/.exec(path))) id = m[1];
      return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? { provider: "youtube", id: id } : null;
    }
    if (host === "youtu.be") {
      m = /^\/([A-Za-z0-9_-]{11})/.exec(path);
      return m ? { provider: "youtube", id: m[1] } : null;
    }
    if (host === "vimeo.com" || host === "player.vimeo.com") {
      m = /^\/(?:video\/)?(\d{1,12})(?:\/([a-f0-9]{6,20}))?/.exec(path);
      if (!m) return null;
      var h = url.searchParams.get("h") || m[2] || "";
      return { provider: "vimeo", id: m[1], h: /^[a-f0-9]{6,20}$/.test(h) ? h : "" };
    }
    return null;
  }

  function embedUrl(v) {
    if (!v) return "";
    if (v.provider === "youtube") return "https://www.youtube-nocookie.com/embed/" + v.id;
    if (v.provider === "vimeo") return "https://player.vimeo.com/video/" + v.id + (v.h ? "?h=" + v.h : "");
    return "";
  }

  // ── blots ──────────────────────────────────────────────────────────────────

  // Shared shape: a <figure> whose class names the block. contenteditable=false
  // stops the browser from putting the caret inside it; the server strips the
  // attribute, so it never reaches a reader.
  function figureBlot(blotName, className, build, read) {
    var Blot = function () { return Reflect.construct(BlockEmbed, arguments, Blot); };
    Object.setPrototypeOf(Blot.prototype, BlockEmbed.prototype);
    Object.setPrototypeOf(Blot, BlockEmbed);
    Blot.create = function (value) {
      var node = BlockEmbed.create.call(this, value);
      node.setAttribute("contenteditable", "false");
      build(node, value || {});
      return node;
    };
    Blot.value = function (node) { return read(node); };
    Blot.blotName = blotName;
    Blot.tagName = "FIGURE";
    Blot.className = className;
    return Blot;
  }

  // Table: { head: bool, rows: [[text]] }. Cells are plain text.
  function normTable(v) {
    var rows = Array.isArray(v && v.rows) ? v.rows.slice(0, TABLE_MAX_ROWS) : [];
    var cols = Math.min(TABLE_MAX_COLS, Math.max(1, rows.reduce(function (n, r) {
      return Math.max(n, Array.isArray(r) ? r.length : 0);
    }, 0)));
    rows = rows.map(function (r) {
      var out = [];
      for (var c = 0; c < cols; c++) out.push(oneLine(Array.isArray(r) ? r[c] : "", 500));
      return out;
    });
    if (!rows.length) rows = [new Array(cols).fill("")];
    return { head: !!(v && v.head), rows: rows };
  }

  function readTable(table) {
    var rows = Array.prototype.slice.call(table.rows || [], 0, TABLE_MAX_ROWS).map(function (tr) {
      var cells = [];
      Array.prototype.forEach.call(tr.cells, function (cell) {
        // A merged cell is spread back out so the grid stays rectangular.
        var span = Math.min(TABLE_MAX_COLS, parseInt(cell.getAttribute("colspan"), 10) || 1);
        cells.push(cell.textContent);
        for (var i = 1; i < span; i++) cells.push("");
      });
      return cells;
    }).filter(function (r) { return r.length; });
    var first = table.rows && table.rows[0];
    var head = !!first && (first.parentNode.tagName === "THEAD" ||
      (first.cells.length > 0 && Array.prototype.every.call(first.cells, function (c) { return c.tagName === "TH"; })));
    return normTable({ head: head, rows: rows });
  }

  var TableBlot = figureBlot("lx-table", "lx-table", function (node, value) {
    var data = normTable(value);
    var table = el("table");
    var body = el("tbody");
    data.rows.forEach(function (r, i) {
      var isHead = data.head && i === 0;
      var tr = el("tr", {}, r.map(function (text) {
        return el(isHead ? "th" : "td", { text: text, scope: isHead ? "col" : null });
      }));
      if (isHead) table.appendChild(el("thead", {}, [tr]));
      else body.appendChild(tr);
    });
    table.appendChild(body);
    node.appendChild(table);
  }, function (node) {
    var t = node.querySelector("table");
    return t ? readTable(t) : null;
  });

  // Captioned image: { src, alt, caption, size: "normal" | "wide" }.
  var FigureBlot = figureBlot("lx-figure", "lx-figure", function (node, v) {
    var src = safeUrl(v.src);
    if (v.size === "wide") node.classList.add("lx-wide");
    node.appendChild(el("img", { src: src, alt: oneLine(v.alt, 200), loading: "lazy" }));
    caption(node, oneLine(v.caption, 300));
  }, function (node) {
    var img = node.querySelector("img");
    if (!img || !safeUrl(img.getAttribute("src"))) return null;
    return {
      src: img.getAttribute("src"),
      alt: img.getAttribute("alt") || "",
      caption: captionOf(node),
      size: node.classList.contains("lx-wide") ? "wide" : "normal"
    };
  });

  // Gallery: { images: [{ src, alt }], caption }. 2-12 images in a grid.
  var GalleryBlot = figureBlot("lx-gallery", "lx-gallery", function (node, v) {
    var images = (Array.isArray(v.images) ? v.images : []).filter(function (i) {
      return i && safeUrl(i.src);
    }).slice(0, GALLERY_MAX);
    var grid = el("div", { className: "lx-gallery-grid lx-n" + Math.min(images.length, 3) }, images.map(function (i) {
      return el("img", { src: safeUrl(i.src), alt: oneLine(i.alt, 200), loading: "lazy" });
    }));
    node.appendChild(grid);
    caption(node, oneLine(v.caption, 300));
  }, function (node) {
    var images = Array.prototype.map.call(node.querySelectorAll("img"), function (img) {
      return { src: img.getAttribute("src") || "", alt: img.getAttribute("alt") || "" };
    }).filter(function (i) { return safeUrl(i.src); });
    return images.length ? { images: images, caption: captionOf(node) } : null;
  });

  // Uploaded video: { src, poster, caption }.
  var VideoBlot = figureBlot("lx-video", "lx-video", function (node, v) {
    node.appendChild(el("video", {
      src: safeUrl(v.src), poster: safeUrl(v.poster) || null,
      controls: true, preload: "metadata", playsinline: true
    }));
    caption(node, oneLine(v.caption, 300));
  }, function (node) {
    var video = node.querySelector("video");
    if (!video || !safeUrl(video.getAttribute("src"))) return null;
    return { src: video.getAttribute("src"), poster: video.getAttribute("poster") || "", caption: captionOf(node) };
  });

  // YouTube / Vimeo: { provider, id, h, caption }. The iframe src is always
  // rebuilt from the id, never copied from the input.
  var EmbedBlot = figureBlot("lx-embed", "lx-embed", function (node, v) {
    var src = embedUrl(v);
    node.appendChild(el("div", { className: "lx-embed-frame" }, [
      el("iframe", {
        src: src, title: v.provider === "vimeo" ? "Vimeo video" : "YouTube video",
        allow: "fullscreen; picture-in-picture; encrypted-media", allowfullscreen: true,
        loading: "lazy", referrerpolicy: "strict-origin-when-cross-origin",
        sandbox: "allow-scripts allow-same-origin allow-presentation allow-popups"
      })
    ]));
    caption(node, oneLine(v.caption, 300));
  }, function (node) {
    var frame = node.querySelector("iframe");
    var v = frame && parseVideoUrl(frame.getAttribute("src"));
    if (!v) return null;
    v.caption = captionOf(node);
    return v;
  });

  // Upload in progress: { id, label }. Never meant to be saved; the server drops
  // it if a post is published mid-upload. The label shown is updated directly in
  // the DOM, and value() reads the data- attribute, so progress ticks are not
  // edits.
  var UploadingBlot = figureBlot("lx-uploading", "lx-uploading", function (node, v) {
    node.setAttribute("data-upload-id", String(v.id || ""));
    node.setAttribute("data-label", oneLine(v.label, 80));
    node.appendChild(el("span", { className: "lx-uploading-label", text: oneLine(v.label, 80) }));
  }, function (node) {
    return { id: node.getAttribute("data-upload-id") || "", label: node.getAttribute("data-label") || "" };
  });

  // Divider: <hr>. Registered on the HR tag, so a pasted <hr> becomes one too.
  var DividerBlot = function () { return Reflect.construct(BlockEmbed, arguments, DividerBlot); };
  Object.setPrototypeOf(DividerBlot.prototype, BlockEmbed.prototype);
  Object.setPrototypeOf(DividerBlot, BlockEmbed);
  DividerBlot.blotName = "lx-divider";
  DividerBlot.tagName = "HR";
  DividerBlot.className = "lx-divider";

  // Order matters for one case only: a pasted <figure> with no lx- class is
  // looked up by tag, and Parchment keeps the FIRST blot registered for a tag
  // that several share. That must be the captioned image, whose value()
  // returns null when there is no <img>, so any other figure's contents are
  // pasted as they are. (Registered last, the upload placeholder took it.)
  [FigureBlot, TableBlot, GalleryBlot, VideoBlot, EmbedBlot, UploadingBlot, DividerBlot].forEach(function (B) {
    Quill.register(B, true);
  });

  // ── uploads ────────────────────────────────────────────────────────────────

  // XHR rather than fetch: a 40MB video takes a while, and fetch cannot report
  // upload progress.
  function upload(endpoint, field, file, onProgress) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      var form = new FormData();
      form.append(field, file);
      xhr.open("POST", endpoint);
      xhr.setRequestHeader("x-csrf-token", csrfToken());
      xhr.withCredentials = true;
      xhr.responseType = "json";
      if (onProgress && xhr.upload) {
        xhr.upload.onprogress = function (e) {
          if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
        };
      }
      xhr.onload = function () {
        var data = xhr.response || {};
        if (xhr.status >= 200 && xhr.status < 300 && data.url) resolve(data);
        else reject(new Error(data.error || "Upload failed (HTTP " + xhr.status + ")."));
      };
      xhr.onerror = function () { reject(new Error("Upload failed. Check your connection and try again.")); };
      xhr.send(form);
    });
  }

  function problemWith(file, kind) {
    var types = kind === "video" ? VIDEO_TYPES : IMAGE_TYPES;
    var max = kind === "video" ? VIDEO_MAX : IMAGE_MAX;
    if (!file || types.indexOf(file.type) === -1) {
      return kind === "video"
        ? "Videos can be MP4, WebM or MOV."
        : "Only JPEG, PNG, WEBP and GIF images can be added.";
    }
    if (file.size > max) {
      return (file.name || "That file") + " is " + Math.ceil(file.size / 1048576) + "MB. The limit is " +
        Math.round(max / 1048576) + "MB.";
    }
    return null;
  }

  var uploadSeq = 0;
  var pending = 0;

  function cursorIndex(quill) {
    var range = quill.getSelection(true);
    return range ? range.index : Math.max(0, quill.getLength() - 1);
  }

  function placeholderNode(quill, id) {
    return quill.root.querySelector('figure.lx-uploading[data-upload-id="' + id + '"]');
  }

  function startPlaceholder(quill, at, label) {
    var id = "u" + Date.now().toString(36) + (uploadSeq++);
    quill.insertEmbed(at, "lx-uploading", { id: id, label: label }, "user");
    quill.setSelection(at + 1, 0, "silent");
    pending++;
    return id;
  }

  function setLabel(quill, id, label) {
    var node = placeholderNode(quill, id);
    var span = node && node.querySelector(".lx-uploading-label");
    if (span) span.textContent = label;
  }

  // Swap the placeholder (wherever it has moved to while uploading) for the
  // finished block, or remove it if there is nothing to show.
  function settle(quill, id, name, value) {
    pending = Math.max(0, pending - 1);
    var node = placeholderNode(quill, id);
    var blot = node && Quill.find(node);
    if (!blot) return;
    var at = quill.getIndex(blot);
    var change = new Delta().retain(at).delete(1);
    if (name) {
      var insert = {};
      insert[name] = value;
      change = change.insert(insert);
    }
    quill.updateContents(change, "user");
  }

  function insertImages(quill, files, at) {
    files = Array.prototype.slice.call(files || []);
    var ok = files.filter(function (f) {
      var p = problemWith(f, "image");
      if (p) toast(p, "error");
      return !p;
    });
    if (!ok.length) return Promise.resolve();
    var index = at != null ? at : cursorIndex(quill);
    return Promise.all(ok.map(function (file, i) {
      var id = startPlaceholder(quill, index + i, "Uploading image…");
      return upload("/blog/editor-image", "image", file, function (pct) {
        setLabel(quill, id, "Uploading image… " + pct + "%");
      }).then(function (data) {
        settle(quill, id, "lx-figure", { src: data.url, alt: "", caption: "", size: "normal" });
      }, function (err) {
        settle(quill, id, null);
        toast(err.message, "error");
      });
    }));
  }

  function insertGallery(quill, files, at) {
    files = Array.prototype.slice.call(files || []).filter(function (f) {
      var p = problemWith(f, "image");
      if (p) toast(p, "error");
      return !p;
    });
    if (!files.length) return Promise.resolve();
    if (files.length > GALLERY_MAX) {
      toast("A gallery holds up to " + GALLERY_MAX + " images; using the first " + GALLERY_MAX + ".", "info");
      files = files.slice(0, GALLERY_MAX);
    }
    var index = at != null ? at : cursorIndex(quill);
    var id = startPlaceholder(quill, index, "Uploading " + files.length + " images…");
    var done = 0;
    return Promise.all(files.map(function (file) {
      return upload("/blog/editor-image", "image", file).then(function (data) {
        done++;
        setLabel(quill, id, "Uploading images… " + done + " of " + files.length);
        return { src: data.url, alt: "" };
      }, function (err) {
        toast(err.message, "error");
        return null;
      });
    })).then(function (results) {
      var images = results.filter(Boolean);
      if (images.length > 1) settle(quill, id, "lx-gallery", { images: images, caption: "" });
      else if (images.length === 1) settle(quill, id, "lx-figure", { src: images[0].src, alt: "", caption: "", size: "normal" });
      else settle(quill, id, null);
    });
  }

  function insertVideo(quill, file, at) {
    var p = problemWith(file, "video");
    if (p) { toast(p, "error"); return Promise.resolve(); }
    var index = at != null ? at : cursorIndex(quill);
    var id = startPlaceholder(quill, index, "Uploading video…");
    return upload("/blog/editor-video", "video", file, function (pct) {
      setLabel(quill, id, pct < 100 ? "Uploading video… " + pct + "%" : "Processing video…");
    }).then(function (data) {
      settle(quill, id, "lx-video", { src: data.url, poster: data.poster || "", caption: "" });
    }, function (err) {
      settle(quill, id, null);
      toast(err.message, "error");
    });
  }

  // Pictures from other sites are copied to our storage first (the server
  // asks Cloudinary to fetch them), so a post never depends on someone else's
  // server staying up or allowing hotlinks.
  function postJson(url, data) {
    return fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json", "x-csrf-token": csrfToken() },
      body: JSON.stringify(data)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) {
          var err = new Error(body.error || (res.status === 401
            ? "Your session ended. Sign in again in another tab, then retry."
            : "That didn't work (HTTP " + res.status + "). Try again."));
          err.status = res.status;
          err.retryAfter = body.retryAfter;
          throw err;
        }
        return body;
      });
    }, function () {
      throw new Error("Couldn't reach Lumina. Check your connection and try again.");
    });
  }

  function isOwnImage(src) {
    return /^https:\/\/res\.cloudinary\.com\/[\w-]+\/image\/upload\//.test(String(src || ""));
  }

  function importImage(url) {
    if (isOwnImage(url)) return Promise.resolve(url);
    return postJson("/blog/import-image", { url: url }).then(function (d) { return d.url; });
  }

  function insertImageFromLink(quill, url, at, alt) {
    var index = at != null ? at : cursorIndex(quill);
    var id = startPlaceholder(quill, index, "Copying image…");
    return importImage(url).then(function (src) {
      settle(quill, id, "lx-figure", { src: src, alt: alt || "", caption: "", size: "normal" });
    }, function (err) {
      settle(quill, id, null);
      toast(err.message, "error");
    });
  }

  function insertBlock(quill, name, value, at) {
    var index = at != null ? at : cursorIndex(quill);
    quill.insertEmbed(index, name, value, "user");
    quill.setSelection(index + 1, 0, "user");
  }

  function pickFiles(accept, multiple, then) {
    var input = el("input", { type: "file", accept: accept, multiple: multiple || null });
    input.style.display = "none";
    document.body.appendChild(input);
    input.addEventListener("change", function () {
      var files = Array.prototype.slice.call(input.files || []);
      input.remove();
      if (files.length) then(files);
    });
    input.click();
  }

  // ── modal ──────────────────────────────────────────────────────────────────

  function openModal(opts) {
    var previous = document.activeElement;
    var overlay = el("div", { className: "lx-modal-backdrop" });
    var titleId = "lx-modal-title-" + (uploadSeq++);
    var box = el("div", { className: "lx-modal", role: "dialog", "aria-modal": "true", "aria-labelledby": titleId, "data-lenis-prevent": true });
    var head = el("div", { className: "lx-modal-head" }, [
      el("h2", { id: titleId, text: opts.title })
    ]);
    var footer = el("div", { className: "lx-modal-actions" });
    box.appendChild(head);
    box.appendChild(opts.body);
    box.appendChild(footer);
    overlay.appendChild(box);

    function close() {
      overlay.remove();
      document.removeEventListener("keydown", onKey, true);
      // If an action already put the caret somewhere (an inserted block), leave
      // it there. Otherwise return to the editor at its saved caret; focusing
      // the contenteditable element directly would jump to the top.
      var active = document.activeElement;
      if (active && active !== document.body && document.contains(active)) return;
      if (opts.quill) opts.quill.focus();
      else if (previous && previous.focus) previous.focus();
    }
    function onKey(e) {
      if (e.key === "Escape") { e.preventDefault(); close(); }
      if (e.key === "Tab") {
        // Keep focus inside the dialog.
        var f = box.querySelectorAll("button, input, select, textarea, [tabindex]:not([tabindex='-1'])");
        if (!f.length) return;
        var first = f[0], last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    }
    (opts.actions || []).forEach(function (a) {
      var b = el("button", { type: "button", className: a.primary ? "lx-btn lx-btn-primary" : "lx-btn", text: a.label });
      b.addEventListener("click", function () { if (!a.onClick || a.onClick() !== false) close(); });
      footer.appendChild(b);
    });
    overlay.addEventListener("mousedown", function (e) { if (e.target === overlay) close(); });
    document.addEventListener("keydown", onKey, true);
    document.body.appendChild(overlay);
    var focusTarget = box.querySelector("input, textarea, button");
    if (focusTarget) focusTarget.focus();
    return close;
  }

  // ── table editor ───────────────────────────────────────────────────────────

  function openTableEditor(quill, initial, onSave) {
    var data = normTable(initial || { head: true, rows: [["", "", ""], ["", "", ""], ["", "", ""]] });
    var rows = data.rows.map(function (r) { return r.slice(); });
    var headBox = el("input", { type: "checkbox", id: "lx-table-head" });
    headBox.checked = data.head;
    var grid = el("div", { className: "lx-table-grid" });
    var count = el("span", { className: "lx-table-count" });

    function cols() { return rows[0] ? rows[0].length : 0; }

    function render(focusRow, focusCol) {
      grid.innerHTML = "";
      var table = el("table", { className: headBox.checked ? "lx-has-head" : "" });
      // Column controls.
      var ctl = el("tr", { className: "lx-col-controls" }, [el("td")]);
      for (var c = 0; c < cols(); c++) {
        ctl.appendChild(el("td", {}, [iconButton("Remove column " + (c + 1), "fa-xmark", removeCol.bind(null, c), cols() <= 1)]));
      }
      table.appendChild(ctl);
      rows.forEach(function (r, ri) {
        var tr = el("tr", {}, [el("td", { className: "lx-row-controls" }, [
          iconButton("Remove row " + (ri + 1), "fa-xmark", removeRow.bind(null, ri), rows.length <= 1)
        ])]);
        r.forEach(function (text, ci) {
          var input = el("input", {
            type: "text", value: text, maxlength: "500",
            "aria-label": "Row " + (ri + 1) + ", column " + (ci + 1),
            "data-r": String(ri), "data-c": String(ci)
          });
          input.addEventListener("input", function () { rows[ri][ci] = input.value; });
          input.addEventListener("keydown", function (e) {
            if (e.key === "Enter") {
              // Enter moves down a row, adding one at the bottom: how people
              // fill a spreadsheet.
              e.preventDefault();
              if (ri === rows.length - 1) addRow();
              focusCell(ri + 1, ci);
            }
          });
          input.addEventListener("paste", function (e) { pasteGrid(e, ri, ci); });
          tr.appendChild(el("td", {}, [input]));
        });
        table.appendChild(tr);
      });
      grid.appendChild(table);
      count.textContent = rows.length + " × " + cols();
      if (focusRow != null) focusCell(focusRow, focusCol);
    }

    function focusCell(r, c) {
      var input = grid.querySelector('input[data-r="' + r + '"][data-c="' + c + '"]');
      if (input) input.focus();
    }

    function iconButton(label, icon, onClick, disabled) {
      var b = el("button", { type: "button", className: "lx-icon-btn", "aria-label": label, title: label, disabled: disabled || null });
      b.appendChild(el("i", { className: "fas " + icon, "aria-hidden": "true" }));
      b.addEventListener("click", onClick);
      return b;
    }

    function addRow() {
      if (rows.length >= TABLE_MAX_ROWS) return toast("Tables are limited to " + TABLE_MAX_ROWS + " rows.", "info");
      rows.push(new Array(cols()).fill(""));
      render();
    }
    function addCol() {
      if (cols() >= TABLE_MAX_COLS) return toast("Tables are limited to " + TABLE_MAX_COLS + " columns.", "info");
      rows.forEach(function (r) { r.push(""); });
      render(0, cols() - 1);
    }
    function removeRow(i) { if (rows.length > 1) { rows.splice(i, 1); render(); } }
    function removeCol(i) { if (cols() > 1) { rows.forEach(function (r) { r.splice(i, 1); }); render(); } }

    // Pasting cells copied from a spreadsheet (tab-separated) fills the grid
    // from this cell outwards, growing it as needed.
    function pasteGrid(e, r0, c0) {
      var text = (e.clipboardData && e.clipboardData.getData("text/plain")) || "";
      if (text.indexOf("\t") === -1 && text.indexOf("\n") === -1) return;
      e.preventDefault();
      var lines = text.replace(/\r/g, "").replace(/\n$/, "").split("\n").map(function (l) { return l.split("\t"); });
      lines.forEach(function (cells, dr) {
        var r = r0 + dr;
        if (r >= TABLE_MAX_ROWS) return;
        while (rows.length <= r) rows.push(new Array(cols()).fill(""));
        cells.forEach(function (cell, dc) {
          var c = c0 + dc;
          if (c >= TABLE_MAX_COLS) return;
          while (cols() <= c) rows.forEach(function (row) { row.push(""); });
          rows[r][c] = oneLine(cell, 500);
        });
      });
      render(r0, c0);
    }

    headBox.addEventListener("change", function () { render(); });

    var addRowBtn = el("button", { type: "button", className: "lx-btn", text: "+ Row" });
    var addColBtn = el("button", { type: "button", className: "lx-btn", text: "+ Column" });
    addRowBtn.addEventListener("click", function () { addRow(); focusCell(rows.length - 1, 0); });
    addColBtn.addEventListener("click", addCol);

    var body = el("div", { className: "lx-modal-body" }, [
      el("div", { className: "lx-table-tools" }, [
        addRowBtn, addColBtn,
        el("label", { className: "lx-check", for: "lx-table-head" }, [headBox, document.createTextNode(" First row is a header")]),
        count
      ]),
      grid,
      el("p", { className: "lx-hint", text: "Tip: paste cells copied from Excel or Google Sheets into any box. Enter moves down a row." })
    ]);
    render();

    openModal({
      quill: quill,
      title: initial ? "Edit table" : "Insert table",
      body: body,
      actions: [
        { label: "Cancel" },
        {
          label: initial ? "Save table" : "Insert table", primary: true, onClick: function () {
            onSave(normTable({ head: headBox.checked, rows: rows }));
          }
        }
      ]
    });
    focusCell(0, 0);
  }

  // ── link dialog ────────────────────────────────────────────────────────────
  // Asks for one link and hands it to opts.submit, which returns a promise.
  // The dialog stays open, with the error under the field, until it resolves.
  function askForLink(opts) {
    var input = el("input", { type: "url", id: "lx-link-url", placeholder: opts.placeholder || "https://", autocomplete: "off" });
    var status = el("p", { className: "lx-hint", "aria-live": "polite", text: opts.hint || "" });
    var busy = false;
    var close;
    var go = function () {
      if (busy) return false;
      var value = input.value.trim();
      if (!/^https?:\/\//i.test(value)) {
        status.textContent = "Paste the full link, starting with https://.";
        status.classList.add("lx-error");
        input.focus();
        return false;
      }
      busy = true;
      status.classList.remove("lx-error");
      status.textContent = opts.working || "Working…";
      input.disabled = true;
      Promise.resolve(opts.submit(value)).then(function () {
        close();
      }, function (err) {
        busy = false;
        input.disabled = false;
        status.textContent = err.message;
        status.classList.add("lx-error");
        input.focus();
      });
      return false;
    };
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); go(); }
    });
    close = openModal({
      quill: opts.quill,
      title: opts.title,
      body: el("div", { className: "lx-modal-body" }, [
        el("label", { for: "lx-link-url", className: "lx-label", text: opts.label || "Link" }), input, status
      ]),
      actions: [{ label: "Cancel" }, { label: opts.action || "Add", primary: true, onClick: go }]
    });
    return close;
  }

  function openImageLinkDialog(quill, at) {
    askForLink({
      quill: quill,
      title: "Add an image from a link",
      label: "Image link",
      placeholder: "https://upload.wikimedia.org/…/photo.jpg",
      hint: "Paste a link to the picture itself. It's copied to Lumina, so it keeps working.",
      working: "Copying the image…",
      action: "Add image",
      submit: function (url) {
        return importImage(url).then(function (src) {
          insertBlock(quill, "lx-figure", { src: src, alt: "", caption: "", size: "normal" }, at);
        });
      }
    });
  }

  // ── embed link dialog ──────────────────────────────────────────────────────

  function openEmbedDialog(quill, at) {
    var input = el("input", { type: "url", id: "lx-embed-url", placeholder: "https://www.youtube.com/watch?v=…", autocomplete: "off" });
    var status = el("p", { className: "lx-hint", "aria-live": "polite", text: "Paste a YouTube or Vimeo link." });
    input.addEventListener("input", function () {
      var v = parseVideoUrl(input.value);
      status.textContent = !input.value ? "Paste a YouTube or Vimeo link."
        : v ? (v.provider === "youtube" ? "YouTube video found." : "Vimeo video found.")
          : "That doesn't look like a YouTube or Vimeo video link.";
      status.classList.toggle("lx-error", !!input.value && !v);
    });
    var insert = function () {
      var v = parseVideoUrl(input.value);
      if (!v) { status.textContent = "That doesn't look like a YouTube or Vimeo video link."; status.classList.add("lx-error"); input.focus(); return false; }
      v.caption = "";
      insertBlock(quill, "lx-embed", v, at);
    };
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); if (insert() !== false) close(); }
    });
    var close = openModal({
      quill: quill,
      title: "Embed a video",
      body: el("div", { className: "lx-modal-body" }, [
        el("label", { for: "lx-embed-url", className: "lx-label", text: "Video link" }), input, status
      ]),
      actions: [{ label: "Cancel" }, { label: "Embed", primary: true, onClick: insert }]
    });
  }

  // ── block panel (click a block to edit it) ─────────────────────────────────

  var BLOCK_SELECTOR = "figure.lx-table, figure.lx-figure, figure.lx-gallery, figure.lx-video, figure.lx-embed, hr.lx-divider, .ql-editor > p > img";

  function attachPanel(quill) {
    var panel = el("div", { className: "lx-panel", role: "toolbar", "aria-label": "Block options", hidden: true });
    var outline = el("div", { className: "lx-outline", hidden: true });
    document.body.appendChild(outline);
    document.body.appendChild(panel);
    var current = null;

    function hide() {
      panel.hidden = true;
      outline.hidden = true;
      current = null;
    }

    function place() {
      if (!current || !current.isConnected) return hide();
      var r = current.getBoundingClientRect();
      outline.style.top = (r.top + window.scrollY - 4) + "px";
      outline.style.left = (r.left + window.scrollX - 4) + "px";
      outline.style.width = (r.width + 8) + "px";
      outline.style.height = (r.height + 8) + "px";
      var pw = panel.offsetWidth;
      var left = Math.max(8, Math.min(r.left + window.scrollX + (r.width - pw) / 2, window.scrollX + document.documentElement.clientWidth - pw - 8));
      var top = r.top + window.scrollY - panel.offsetHeight - 10;
      if (top < window.scrollY + 8) top = r.bottom + window.scrollY + 10;
      panel.style.left = left + "px";
      panel.style.top = top + "px";
    }

    function blotInfo(node) {
      var blot = Quill.find(node.tagName === "IMG" ? node : node, false);
      if (!blot) return null;
      return { blot: blot, index: quill.getIndex(blot), name: blot.statics.blotName, value: blot.statics.value(blot.domNode) };
    }

    function replaceWith(info, name, value) {
      var insert = {};
      insert[name] = value;
      quill.updateContents(new Delta().retain(info.index).delete(1).insert(insert), "user");
      hide();
    }

    function remove(info) {
      quill.updateContents(new Delta().retain(info.index).delete(1), "user");
      quill.setSelection(info.index, 0, "user");
      hide();
    }

    function button(label, icon, onClick, opts) {
      var b = el("button", { type: "button", className: "lx-panel-btn" + (opts && opts.active ? " is-active" : ""), "aria-label": label, title: label, "aria-pressed": opts && "active" in opts ? String(!!opts.active) : null });
      b.appendChild(el("i", { className: "fas " + icon, "aria-hidden": "true" }));
      if (opts && opts.text) b.appendChild(el("span", { text: opts.text }));
      b.addEventListener("mousedown", function (e) { e.preventDefault(); });
      b.addEventListener("click", onClick);
      return b;
    }

    function textField(label, value, onCommit) {
      var input = el("input", { type: "text", value: value || "", placeholder: label, "aria-label": label, maxlength: "300" });
      // Enter and the blur that follows it would both commit; only the first
      // change counts, since the block it describes is replaced by it.
      var last = value || "";
      function commit() {
        if (input.value === last) return;
        last = input.value;
        onCommit(input.value);
      }
      input.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { e.preventDefault(); commit(); quill.focus(); }
        if (e.key === "Escape") { e.preventDefault(); hide(); quill.focus(); }
      });
      input.addEventListener("change", commit);
      return input;
    }

    function show(node) {
      var info = blotInfo(node);
      if (!info) return hide();
      current = node;
      panel.innerHTML = "";
      var v = info.value || {};

      if (info.name === "image") {
        // A plain image from before captions existed: offer to upgrade it.
        panel.appendChild(button("Add a caption", "fa-closed-captioning", function () {
          replaceWith(info, "lx-figure", { src: node.getAttribute("src"), alt: node.getAttribute("alt") || "", caption: "", size: "normal" });
        }, { text: "Caption" }));
      }
      if (info.name === "lx-figure") {
        panel.appendChild(textField("Caption", v.caption, function (text) { v.caption = text; replaceWith(info, "lx-figure", v); }));
        panel.appendChild(textField("Alt text (describes the image)", v.alt, function (text) { v.alt = text; replaceWith(info, "lx-figure", v); }));
        panel.appendChild(button("Normal width", "fa-compress", function () { v.size = "normal"; replaceWith(info, "lx-figure", v); }, { active: v.size !== "wide" }));
        panel.appendChild(button("Wide", "fa-expand", function () { v.size = "wide"; replaceWith(info, "lx-figure", v); }, { active: v.size === "wide" }));
      }
      if (info.name === "lx-gallery") {
        panel.appendChild(textField("Gallery caption", v.caption, function (text) { v.caption = text; replaceWith(info, "lx-gallery", v); }));
        panel.appendChild(button("Add images", "fa-plus", function () {
          pickFiles(IMAGE_TYPES.join(","), true, function (files) {
            var room = GALLERY_MAX - v.images.length;
            if (room <= 0) return toast("A gallery holds up to " + GALLERY_MAX + " images.", "info");
            var at = info.index;
            hide();
            // Upload the new images, then rebuild the gallery with them added.
            Promise.all(files.slice(0, room).map(function (f) {
              var p = problemWith(f, "image");
              if (p) { toast(p, "error"); return null; }
              return upload("/blog/editor-image", "image", f).then(function (d) { return { src: d.url, alt: "" }; }, function (err) { toast(err.message, "error"); return null; });
            })).then(function (added) {
              added = added.filter(Boolean);
              if (!added.length) return;
              var blot = Quill.find(node);
              var index = blot ? quill.getIndex(blot) : at;
              replaceWith({ index: index }, "lx-gallery", { images: v.images.concat(added), caption: v.caption });
            });
            toast("Uploading " + Math.min(files.length, room) + " image(s)…", "info");
          });
        }, { text: "Images" }));
      }
      if (info.name === "lx-video" || info.name === "lx-embed") {
        panel.appendChild(textField("Caption", v.caption, function (text) { v.caption = text; replaceWith(info, info.name, v); }));
      }
      if (info.name === "lx-table") {
        panel.appendChild(button("Edit table", "fa-table", function () {
          hide();
          openTableEditor(quill, v, function (data) { replaceWith(info, "lx-table", data); });
        }, { text: "Edit table" }));
      }
      panel.appendChild(button("Remove", "fa-trash", function () { remove(info); }));

      panel.hidden = false;
      outline.hidden = false;
      place();
    }

    quill.root.addEventListener("click", function (e) {
      var node = e.target.closest && e.target.closest(BLOCK_SELECTOR);
      if (node && quill.root.contains(node)) show(node);
      else hide();
    });
    quill.root.addEventListener("dblclick", function (e) {
      var node = e.target.closest && e.target.closest("figure.lx-table");
      if (!node) return;
      var info = blotInfo(node);
      if (info) { hide(); openTableEditor(quill, info.value, function (data) { replaceWith(info, "lx-table", data); }); }
    });
    document.addEventListener("mousedown", function (e) {
      if (!panel.hidden && !panel.contains(e.target) && !quill.root.contains(e.target)) hide();
    });
    quill.on("text-change", function () { if (current && !current.isConnected) hide(); else place(); });
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, { passive: true });
  }

  // ── "/" insert menu ────────────────────────────────────────────────────────

  function lineFormat(fmt) {
    return function (quill, at) {
      quill.formatLine(at, 1, fmt, "user");
      quill.setSelection(at, 0, "user");
    };
  }

  var ITEMS = [
    { label: "Heading", hint: "Large section title", icon: "fa-heading", words: "heading title h2", run: lineFormat({ header: 2 }) },
    { label: "Subheading", hint: "Smaller title", icon: "fa-heading", words: "subheading h3", run: lineFormat({ header: 3 }) },
    { label: "Bulleted list", hint: "Simple list", icon: "fa-list-ul", words: "bullet list ul", run: lineFormat({ list: "bullet" }) },
    { label: "Numbered list", hint: "1, 2, 3", icon: "fa-list-ol", words: "numbered ordered list ol", run: lineFormat({ list: "ordered" }) },
    { label: "Quote", hint: "Pull out a quote", icon: "fa-quote-left", words: "quote blockquote", run: lineFormat({ blockquote: true }) },
    { label: "Code block", hint: "Monospaced, highlighted", icon: "fa-code", words: "code snippet pre", run: lineFormat({ "code-block": true }) },
    { label: "Image", hint: "Upload one or more", icon: "fa-image", words: "image photo picture upload", run: function (q, at) { pickFiles(IMAGE_TYPES.join(","), true, function (f) { insertImages(q, f, at); }); } },
    { label: "Image from link", hint: "Copy a picture from another site", icon: "fa-link", words: "image link url web paste copy wikimedia", run: function (q, at) { openImageLinkDialog(q, at); } },
    { label: "Gallery", hint: "2–12 images in a grid", icon: "fa-images", words: "gallery grid images photos", run: function (q, at) { pickFiles(IMAGE_TYPES.join(","), true, function (f) { insertGallery(q, f, at); }); } },
    { label: "Video", hint: "Upload MP4, WebM or MOV (50MB)", icon: "fa-film", words: "video upload mp4 mov movie clip", run: function (q, at) { pickFiles(VIDEO_TYPES.join(","), false, function (f) { insertVideo(q, f[0], at); }); } },
    { label: "YouTube or Vimeo", hint: "Embed by link", icon: "fa-play", words: "youtube vimeo embed video link", run: function (q, at) { openEmbedDialog(q, at); } },
    { label: "Table", hint: "Rows and columns", icon: "fa-table", words: "table grid rows columns spreadsheet", run: function (q, at) { openTableEditor(q, null, function (d) { insertBlock(q, "lx-table", d, at); }); } },
    { label: "Divider", hint: "Separate sections", icon: "fa-minus", words: "divider line hr separator break", run: function (q, at) { insertBlock(q, "lx-divider", true, at); } }
  ];

  function attachMenu(quill) {
    var menu = el("div", { className: "lx-menu", role: "listbox", "aria-label": "Insert block", hidden: true, "data-lenis-prevent": true });
    document.body.appendChild(menu);
    var state = null; // { lineStart, typed, items, active, fromButton }

    function close() {
      menu.hidden = true;
      state = null;
    }

    function choose(item) {
      if (!state) return;
      var at = state.lineStart;
      var typed = state.typed;
      close();
      if (typed) quill.deleteText(at, typed, "user");
      quill.setSelection(at, 0, "silent");
      item.run(quill, at);
    }

    function draw() {
      menu.innerHTML = "";
      if (!state.items.length) {
        menu.appendChild(el("div", { className: "lx-menu-empty", text: "No matching block" }));
        return;
      }
      state.items.forEach(function (item, i) {
        var opt = el("div", { className: "lx-menu-item" + (i === state.active ? " is-active" : ""), role: "option", "aria-selected": String(i === state.active), id: "lx-opt-" + i }, [
          el("i", { className: "fas " + item.icon, "aria-hidden": "true" }),
          el("span", { className: "lx-menu-text" }, [
            el("span", { className: "lx-menu-label", text: item.label }),
            el("span", { className: "lx-menu-hint", text: item.hint })
          ])
        ]);
        opt.addEventListener("mousedown", function (e) { e.preventDefault(); choose(item); });
        menu.appendChild(opt);
      });
      var active = menu.children[state.active];
      if (active && active.scrollIntoView) active.scrollIntoView({ block: "nearest" });
    }

    function position(index) {
      var b = quill.getBounds(index);
      var box = quill.container.getBoundingClientRect();
      var vw = document.documentElement.clientWidth;
      var width = Math.min(300, vw - 16);
      menu.style.width = width + "px";
      var left = Math.min(Math.max(8, box.left + b.left), vw - width - 8);
      var below = box.top + b.bottom + 6;
      var height = Math.min(menu.scrollHeight || 320, 320);
      var top = below + height > window.innerHeight && box.top + b.top - height - 6 > 0
        ? box.top + b.top - height - 6 : below;
      menu.style.left = (left + window.scrollX) + "px";
      menu.style.top = (top + window.scrollY) + "px";
    }

    function open(lineStart, query, typed, fromButton) {
      var q = query.toLowerCase().trim();
      var items = ITEMS.filter(function (it) {
        return !q || it.label.toLowerCase().indexOf(q) !== -1 || it.words.indexOf(q) !== -1;
      });
      var keep = state && state.lineStart === lineStart ? Math.min(state.active, Math.max(0, items.length - 1)) : 0;
      state = { lineStart: lineStart, typed: typed, items: items, active: keep, fromButton: fromButton };
      menu.hidden = false;
      draw();
      position(lineStart + typed);
    }

    // Typing "/" at the start of an empty line opens it; what follows filters.
    quill.on("text-change", function (delta, old, source) {
      if (source !== "user") return;
      var sel = quill.getSelection();
      if (!sel || sel.length) return close();
      var found = quill.getLine(sel.index);
      var line = found[0], offset = found[1];
      if (!line || line.statics.blotName !== "block") return close();
      var start = sel.index - offset;
      var text = quill.getText(start, line.length() - 1);
      var m = /^\/([a-z0-9 ]{0,24})$/i.exec(text);
      if (m && offset === text.length) open(start, m[1], text.length, false);
      else if (state && !state.fromButton) close();
    });
    quill.on("selection-change", function (range) {
      if (!range && state) setTimeout(function () { if (!menu.matches(":hover")) close(); }, 150);
    });

    document.addEventListener("keydown", function (e) {
      if (!state || menu.hidden) return;
      var key = e.key;
      if (key === "ArrowDown" || key === "ArrowUp") {
        if (!state.items.length) return;
        state.active = (state.active + (key === "ArrowDown" ? 1 : -1) + state.items.length) % state.items.length;
        draw();
      } else if (key === "Enter" || key === "Tab") {
        if (!state.items.length) { close(); return; }
        choose(state.items[state.active]);
      } else if (key === "Escape") {
        close();
      } else {
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);

    window.addEventListener("resize", close);
    document.addEventListener("mousedown", function (e) {
      if (state && !menu.contains(e.target)) close();
    });

    // The toolbar "+" button opens the full menu at the cursor.
    return function openFromButton() {
      var sel = quill.getSelection(true) || { index: Math.max(0, quill.getLength() - 1) };
      var found = quill.getLine(sel.index);
      var line = found[0];
      var at = sel.index;
      // On a line that already has text, blocks go on a fresh line below it.
      if (line && line.length() > 1) {
        at = sel.index - found[1] + line.length();
        quill.insertText(at - 1, "\n", "user");
        quill.setSelection(at, 0, "silent");
      }
      open(at, "", 0, true);
    };
  }

  // ── markdown shortcuts ─────────────────────────────────────────────────────

  function attachShortcuts(quill) {
    var kb = quill.keyboard;
    // Quill tries bindings in the order they were added and stops at the first
    // that handles the key; these must run before its own Enter handler.
    function first(keyCode) {
      var list = kb.bindings[keyCode];
      if (list && list.length) list.unshift(list.pop());
    }

    kb.addBinding({ key: " ", collapsed: true, format: { "code-block": false, list: false }, prefix: /^(#{1,3}|>|```)$/ }, function (range, context) {
      var text = context.prefix;
      if (context.offset !== text.length) return true; // only at the start of a line
      var start = range.index - text.length;
      var fmt = text === ">" ? { blockquote: true } : text === "```" ? { "code-block": true } : { header: text.length };
      quill.deleteText(start, text.length, "user");
      quill.formatLine(start, 1, fmt, "user");
      quill.setSelection(start, 0, "silent");
      return false;
    });
    first(32);

    kb.addBinding({ key: 13, collapsed: true, format: { "code-block": false }, prefix: /^(---|\*\*\*|```)$/, suffix: /^$/ }, function (range, context) {
      var text = context.prefix;
      if (context.offset !== text.length) return true; // only a line of just this
      var start = range.index - text.length;
      quill.deleteText(start, text.length, "user");
      if (text === "```") {
        quill.formatLine(start, 1, { "code-block": true }, "user");
        quill.setSelection(start, 0, "silent");
      } else {
        quill.insertEmbed(start, "lx-divider", true, "user");
        quill.setSelection(start + 1, 0, "silent");
      }
      return false;
    });
    first(13);
  }

  // ── paste: video links become players, files go up ─────────────────────────

  function attachPaste(quill) {
    quill.root.addEventListener("paste", function (e) {
      var data = e.clipboardData;
      if (!data) return;
      var files = Array.prototype.slice.call(data.files || []);
      var videos = files.filter(function (f) { return VIDEO_TYPES.indexOf(f.type) !== -1; });
      if (videos.length) {
        e.preventDefault();
        e.stopImmediatePropagation();
        insertVideo(quill, videos[0]);
        return;
      }
      // A bare YouTube/Vimeo link pasted on an empty line becomes a player,
      // the way Medium, Ghost and Substack behave. Inside a sentence it stays
      // a link.
      var text = (data.getData("text/plain") || "").trim();
      if (!text || /\s/.test(text)) return;
      var v = parseVideoUrl(text);
      if (!v) return;
      var sel = quill.getSelection(true);
      if (!sel) return;
      var line = quill.getLine(sel.index)[0];
      if (!line || line.statics.blotName !== "block" || line.length() > 1) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      v.caption = "";
      insertBlock(quill, "lx-embed", v, sel.index);
    }, true);

    quill.root.addEventListener("drop", function (e) {
      var files = e.dataTransfer && Array.prototype.slice.call(e.dataTransfer.files || []);
      var videos = (files || []).filter(function (f) { return VIDEO_TYPES.indexOf(f.type) !== -1; });
      if (!videos.length) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      insertVideo(quill, videos[0]);
    }, true);

    // Tables pasted from Google Sheets, Excel, Word or a web page arrive as
    // <table> markup; keep them as a table block instead of a run of text.
    quill.clipboard.addMatcher("TABLE", function (node, delta) {
      var data = readTable(node);
      if (!data.rows.length || (data.rows.length === 1 && data.rows[0].join("") === "")) return delta;
      return new Delta().insert({ "lx-table": data });
    });

    // A pasted YouTube or Vimeo player (<iframe src=".../embed/...">), from a
    // site's "Embed" code or another post, becomes a video block. Anything
    // else in an iframe can't be published, so it is left out here rather than
    // shown in the editor and silently dropped at Publish.
    quill.clipboard.addMatcher("IFRAME", function (node) {
      var v = parseVideoUrl(node.getAttribute("src") || "");
      if (!v) {
        if (userPasting()) toast("Only YouTube and Vimeo players can be embedded, so that embed was left out.", "info");
        return new Delta();
      }
      v.caption = "";
      return new Delta().insert({ "lx-embed": v });
    });

    // Pictures pasted from another site are copied to Lumina in the
    // background, with an "uploading" placeholder meanwhile. Only on a real
    // paste: posts being loaded into the editor are left as they are.
    var pastedAt = 0;
    quill.root.addEventListener("paste", function () { pastedAt = Date.now(); }, true);
    function userPasting() { return Date.now() - pastedAt < 1500; }
    quill.clipboard.addMatcher("IMG", function (node, delta) {
      var src = node.getAttribute("src") || "";
      if (!userPasting() || !/^https?:\/\//i.test(src) || isOwnImage(src)) return delta;
      var id = "u" + Date.now().toString(36) + (uploadSeq++);
      var alt = node.getAttribute("alt") || "";
      pending++;
      setTimeout(function () {
        importImage(src).then(function (url) {
          settle(quill, id, "lx-figure", { src: url, alt: alt, caption: "", size: "normal" });
        }, function (err) {
          settle(quill, id, null);
          toast("A pasted image couldn't be copied: " + err.message, "error");
        });
      }, 0);
      return new Delta().insert({ "lx-uploading": { id: id, label: "Copying image…" } });
    });
  }

  // ── toolbar ────────────────────────────────────────────────────────────────

  function attachToolbar(quill, openMenu) {
    var toolbar = quill.getModule("toolbar");
    if (!toolbar) return;
    var buttons = {
      "lx-table": { icon: "fa-table", label: "Insert table", run: function () { openTableEditor(quill, null, function (d) { insertBlock(quill, "lx-table", d); }); } },
      "lx-video": { icon: "fa-film", label: "Add a video (upload or YouTube/Vimeo link)", run: function () { videoChooser(quill); } },
      "lx-insert": { icon: "fa-plus", label: "Insert a block (or type / on a new line)", run: openMenu }
    };
    Object.keys(buttons).forEach(function (name) {
      var cfg = buttons[name];
      toolbar.addHandler(name, cfg.run);
      var btn = toolbar.container.querySelector(".ql-" + name);
      // Quill only wires a toolbar button at startup if a handler or a format
      // of that name already exists. "lx-table"/"lx-video" match block names;
      // "lx-insert" matches nothing, so Quill skipped it. Wire those here.
      var wired = (toolbar.controls || []).some(function (c) { return c[0] === name; });
      if (btn && !wired) {
        btn.addEventListener("click", function (e) { e.preventDefault(); cfg.run(); });
      }
      if (btn) {
        btn.innerHTML = '<i class="fas ' + cfg.icon + '" aria-hidden="true"></i>';
        btn.setAttribute("aria-label", cfg.label);
        btn.setAttribute("title", cfg.label);
      }
    });
  }

  function videoChooser(quill) {
    var at = cursorIndex(quill);
    var uploadBtn = el("button", { type: "button", className: "lx-choice" }, [
      el("i", { className: "fas fa-upload", "aria-hidden": "true" }),
      el("span", {}, [el("strong", { text: "Upload a video" }), el("small", { text: "MP4, WebM or MOV, up to 50MB" })])
    ]);
    var linkBtn = el("button", { type: "button", className: "lx-choice" }, [
      el("i", { className: "fas fa-link", "aria-hidden": "true" }),
      el("span", {}, [el("strong", { text: "YouTube or Vimeo link" }), el("small", { text: "Plays right in the post" })])
    ]);
    var close = openModal({
      quill: quill,
      title: "Add a video",
      body: el("div", { className: "lx-modal-body lx-choices" }, [uploadBtn, linkBtn]),
      actions: [{ label: "Cancel" }]
    });
    uploadBtn.addEventListener("click", function () {
      close();
      pickFiles(VIDEO_TYPES.join(","), false, function (f) { insertVideo(quill, f[0], at); });
    });
    linkBtn.addEventListener("click", function () { close(); openEmbedDialog(quill, at); });
  }

  // ── public ─────────────────────────────────────────────────────────────────

  function attach(quill) {
    if (!quill || quill.__luminaBlocks) return;
    quill.__luminaBlocks = true;
    var openMenu = attachMenu(quill);
    attachPanel(quill);
    attachShortcuts(quill);
    attachPaste(quill);
    attachToolbar(quill, openMenu);

    // Publishing mid-upload would save a placeholder (the server drops it, so
    // the image would simply be missing). Ask first.
    var form = quill.root.closest("form") || document.getElementById("publishForm");
    if (form) {
      form.addEventListener("submit", function (e) {
        if (pending > 0 && !window.confirm("An upload is still in progress. Publish without it?")) {
          e.preventDefault();
          e.stopImmediatePropagation();
        }
      }, true);
    }
  }

  window.LuminaEditorBlocks = {
    attach: attach,
    insertImages: insertImages,
    insertGallery: insertGallery,
    insertVideo: insertVideo,
    parseVideoUrl: parseVideoUrl,
    importImage: importImage,
    isOwnImage: isOwnImage,
    askForLink: askForLink,
    postJson: postJson,
    pendingUploads: function () { return pending; }
  };
})();
