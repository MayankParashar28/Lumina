// The cover strip on the new-post and edit-post pages.
//
// Every cover is stored on Lumina (Cloudinary) the moment it is chosen, so a
// problem shows up here, next to the cover, instead of as an error page after
// Publish:
//
//   Add a cover image   the file uploads straight away (POST /blog/editor-image)
//   Generate            the server makes the picture and checks it is a real
//                       one before storing it (POST /blog/cover/generate); when
//                       the generator is busy the button counts down instead
//                       of showing its "limit reached" notice as your cover
//   GIF / From a link   the picture is copied over (POST /blog/import-image)
//
// #aiCoverURL then always holds a Lumina URL (or is empty), and Publish waits
// for any cover still on its way.
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var form = $("publishForm");
  var field = $("aiCoverURL");
  var fileInput = $("coverImage");
  if (!form || !field) return;

  var blocks = function () { return window.LuminaEditorBlocks || null; };
  var toast = function (msg, type) {
    if (window.showToast) window.showToast(msg, type || "info");
  };
  function csrf() {
    var meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") : "";
  }
  function postJson(url, data) {
    if (blocks() && blocks().postJson) return blocks().postJson(url, data);
    return fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json", "x-csrf-token": csrf() },
      body: JSON.stringify(data),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) {
          var err = new Error(body.error || "That didn't work (HTTP " + res.status + "). Try again.");
          err.retryAfter = body.retryAfter;
          throw err;
        }
        return body;
      });
    });
  }
  function isOwn(url) {
    return /^https:\/\/res\.cloudinary\.com\/[\w-]+\/image\/upload\//.test(String(url || ""));
  }

  // ── status line under the cover ──────────────────────────────────────────
  var container = $("coverContainer");
  var status = $("coverStatus");
  if (!status && container) {
    status = document.createElement("p");
    status.id = "coverStatus";
    status.className = "cover-status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.hidden = true;
    container.appendChild(status);
  }
  function say(text, kind) {
    if (!status) return;
    status.textContent = text || "";
    status.hidden = !text;
    status.classList.toggle("is-error", kind === "error");
    status.classList.toggle("is-working", kind === "working");
  }

  // ── showing and clearing the cover ───────────────────────────────────────
  var working = 0; // covers still on their way
  var token = 0;   // the latest pick wins if two overlap

  function show(src) {
    var preview = $("coverPreview");
    if (preview) {
      preview.src = src;
      preview.classList.remove("hidden");
    }
    var remove = $("removeCover");
    if (remove) remove.classList.remove("hidden");
    var controls = $("coverControls");
    if (controls) controls.classList.add("hidden");
    if (container) {
      container.style.border = "none";
      container.classList.add("has-cover");
    }
  }

  function clear() {
    token++;
    if (fileInput) fileInput.value = "";
    field.value = "";
    var preview = $("coverPreview");
    if (preview) {
      preview.removeAttribute("src");
      preview.classList.add("hidden");
    }
    var remove = $("removeCover");
    if (remove) remove.classList.add("hidden");
    var controls = $("coverControls");
    if (controls) controls.classList.remove("hidden");
    if (container) {
      container.style.border = "2px dashed #eee";
      container.classList.remove("has-cover");
    }
  }

  function set(url) {
    field.value = url;
    show(url);
    field.dispatchEvent(new Event("change", { bubbles: true }));
    field.dispatchEvent(new Event("input", { bubbles: true })); // autosave
  }

  // Runs one cover job: shows progress, keeps Publish waiting, and puts the
  // strip back the way it was if it fails.
  function run(label, job, opts) {
    var mine = ++token;
    var before = field.value;
    working++;
    say(label, "working");
    if (opts && opts.previewSrc) show(opts.previewSrc);
    return Promise.resolve()
      .then(job)
      .then(function (url) {
        if (mine !== token) return;
        set(url);
        if (fileInput) fileInput.value = ""; // already uploaded: don't send it again
        say("");
      }, function (err) {
        if (mine !== token) return;
        if (before && isOwn(before)) { field.value = before; show(before); } else clear();
        say((opts && opts.prefix ? opts.prefix : "") + err.message, "error");
        if (opts && opts.onError) opts.onError(err);
      })
      .then(function () {
        working = Math.max(0, working - 1);
        field.dispatchEvent(new Event("change", { bubbles: true }));
      });
  }

  // ── sources ──────────────────────────────────────────────────────────────
  var MAX_BYTES = 5 * 1024 * 1024;
  var TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

  function uploadFile(file) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      var data = new FormData();
      data.append("image", file);
      xhr.open("POST", "/blog/editor-image");
      xhr.setRequestHeader("x-csrf-token", csrf());
      xhr.withCredentials = true;
      xhr.responseType = "json";
      if (xhr.upload) {
        xhr.upload.onprogress = function (e) {
          if (e.lengthComputable) say("Uploading cover… " + Math.round((e.loaded / e.total) * 100) + "%", "working");
        };
      }
      xhr.onload = function () {
        var body = xhr.response || {};
        if (xhr.status >= 200 && xhr.status < 300 && body.url) resolve(body.url);
        else reject(new Error(body.error || "The upload didn't finish (HTTP " + xhr.status + "). Try again."));
      };
      xhr.onerror = function () { reject(new Error("The upload didn't finish. Check your connection and try again.")); };
      xhr.send(data);
    });
  }

  window.previewCover = function (input) {
    var file = input && input.files && input.files[0];
    if (!file) return;
    if (TYPES.indexOf(file.type) === -1) {
      input.value = "";
      say("Covers can be JPEG, PNG, WEBP or GIF.", "error");
      return;
    }
    if (file.size > MAX_BYTES) {
      input.value = "";
      say("That picture is " + Math.ceil(file.size / 1048576) + "MB. Covers can be up to 5MB.", "error");
      return;
    }
    var local = window.URL && URL.createObjectURL ? URL.createObjectURL(file) : "";
    return run("Uploading cover…", function () { return uploadFile(file); }, { previewSrc: local });
  };

  function importUrl(url) {
    if (isOwn(url)) return Promise.resolve(url);
    return postJson("/blog/import-image", { url: url }).then(function (d) { return d.url; });
  }

  window.coverFromLink = function () {
    var b = blocks();
    var submit = function (url) {
      return importUrl(url).then(function (stored) { token++; set(stored); say(""); });
    };
    if (b && b.askForLink) {
      b.askForLink({
        title: "Cover from a link",
        label: "Image link",
        placeholder: "https://upload.wikimedia.org/…/photo.jpg",
        hint: "Paste a link to the picture itself. It's copied to Lumina, so it keeps working.",
        working: "Copying the image…",
        action: "Use as cover",
        submit: function (url) {
          working++;
          return submit(url).then(
            function () { working = Math.max(0, working - 1); },
            function (err) { working = Math.max(0, working - 1); throw err; }
          );
        },
      });
      return;
    }
    var url = window.prompt("Paste a link to the picture");
    if (url) run("Copying the image…", function () { return importUrl(url.trim()); });
  };

  window.searchGiphy = function () {
    var title = ($("title") ? $("title").value : "").trim();
    if (!title) {
      toast("Add a title first so we can find a matching GIF.");
      return;
    }
    var btn = document.querySelector('[data-action="searchGiphy"]');
    if (btn) btn.disabled = true;
    return run("Finding a GIF…", function () {
      return fetch("/blog/api/giphy?q=" + encodeURIComponent(title + " aesthetic"), { credentials: "same-origin" })
        .then(function (res) {
          return res.json().catch(function () { return {}; }).then(function (data) {
            if (!res.ok) throw new Error(data.error || "GIF search isn't available right now.");
            var list = (data && data.data) || [];
            if (!list.length) throw new Error("No GIFs found for this title. Try another cover.");
            var pick = list[Math.floor(Math.random() * list.length)];
            say("Copying the GIF…", "working");
            return importUrl(pick.images.original.url);
          });
        });
    }).then(function () { if (btn) btn.disabled = false; });
  };

  // Generated covers. A busy generator answers 503 with retryAfter; the
  // button then counts down so nobody keeps clicking into the limit.
  var genBtn = function () { return document.querySelector('[data-action="generateCoverWithAI"]'); };
  var countdown = null;
  function holdGenerate(seconds) {
    var btn = genBtn();
    if (!btn) return;
    clearInterval(countdown);
    var idle = btn.dataset.idleHtml || btn.innerHTML;
    btn.dataset.idleHtml = idle;
    var left = Math.max(1, Math.round(seconds));
    var tick = function () {
      if (left <= 0) {
        clearInterval(countdown);
        btn.disabled = false;
        btn.innerHTML = idle;
        return;
      }
      btn.disabled = true;
      btn.textContent = "Try again in " + left + "s";
      left--;
    };
    tick();
    countdown = setInterval(tick, 1000);
  }

  window.generateCoverWithAI = function () {
    var title = ($("title") ? $("title").value : "").trim();
    if (!title) {
      toast("Add a title first so the image has something to be about.");
      return;
    }
    var tone = $("toneSelector") ? $("toneSelector").value : "Professional";
    var btn = genBtn();
    if (btn) {
      btn.dataset.idleHtml = btn.dataset.idleHtml || btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = '<i class="fas fa-spinner fa-spin" aria-hidden="true"></i> Generating…';
    }
    var held = false;
    return run("Generating a cover… this can take up to a minute.", function () {
      return postJson("/blog/cover/generate", { title: title, tone: tone }).then(function (d) { return d.url; });
    }, {
      onError: function (err) {
        if (err.retryAfter) { held = true; holdGenerate(err.retryAfter); }
      },
    }).then(function () {
      if (btn && !held) {
        btn.disabled = false;
        if (btn.dataset.idleHtml) btn.innerHTML = btn.dataset.idleHtml;
      }
    });
  };

  window.removeCoverImage = function () {
    clear();
    say("");
    field.dispatchEvent(new Event("change", { bubbles: true }));
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };

  // A restored local copy (or a draft from before this change) can hold a
  // cover link from anywhere: copy it over now, while the writer is here.
  function adopt() {
    var url = (field.value || "").trim();
    if (!url) return;
    if (isOwn(url)) { show(url); return; }
    run("Copying your cover…", function () { return importUrl(url); }, { prefix: "Your cover needs replacing: " });
  }
  form.addEventListener("autosave:restored", adopt);
  // The browser copy may have been put back before this script ran. A cover
  // the page was rendered with (an existing post's) shows already and is left
  // alone: the server keeps it as it is.
  var preview0 = $("coverPreview");
  if (field.value && preview0 && preview0.classList.contains("hidden")) adopt();

  // ── Publish waits for the cover ──────────────────────────────────────────
  function readyToSubmit() {
    if (working > 0) {
      toast("Your cover is still being saved. Publish again in a moment.", "info");
      return false;
    }
    if (fileInput && fileInput.files && fileInput.files.length && !field.value) {
      toast("Your cover didn't upload. Choose it again, or pick another.", "error");
      return false;
    }
    return true;
  }
  form.addEventListener("submit", function (e) {
    if (!readyToSubmit()) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);

  window.LuminaCover = {
    busy: function () { return working > 0; },
    readyToSubmit: readyToSubmit,
    set: set,
    clear: clear,
  };
})();
