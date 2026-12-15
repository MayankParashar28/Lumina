// Server autosave for a new post.
//
// The editor already keeps a copy in this browser (public/javascript/app.js),
// but that copy lives only here: a cleared browser, another device or a
// private window loses it. This saves the post to the writer's Drafts a few
// seconds after they stop typing (POST /blog/autosave-draft). The first save
// creates the draft and its id goes into the hidden draftId field, so later
// saves update it, and Publish or Save Draft turns that same draft into the
// post instead of making a second one.
//
// Posts that already exist autosave through version history (revisions.js).
(function () {
  "use strict";

  var form = document.getElementById("publishForm");
  var idField = form && form.querySelector('input[name="draftId"]');
  if (!form || !idField || !window.fetch) return;

  var DELAY = 4000;      // after the last keystroke
  var MAX_WAIT = 30000;  // while typing without a pause
  var status = document.querySelector("[data-autosave-status]");
  var timer = null;
  var firstChange = 0;
  var inFlight = null;
  var again = false;
  var lastSent = "";
  var stopped = false;

  function csrf() {
    var meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") : "";
  }

  function value(name) {
    var f = form.querySelector('[name="' + name + '"]');
    return f ? String(f.value || "") : "";
  }

  function payload() {
    var body = value("body");
    if (window.quill && window.quill.root) body = window.quill.root.innerHTML;
    return {
      draftId: idField.value || undefined,
      title: value("title"),
      body: body,
      aiCoverURL: value("aiCoverURL"),
      category: value("category"),
      tags: value("tags"),
      metaDescription: value("metaDescription"),
    };
  }

  function worthSaving(p) {
    var words = String(p.body || "").replace(/<[^>]*>/g, " ").trim().split(/\s+/).filter(Boolean).length;
    return p.title.trim().length > 0 || words >= 3;
  }

  function show(text) {
    if (!status || !text) return;
    status.textContent = text;
    status.classList.remove("is-saving");
    status.classList.add("is-saved");
  }

  function setId(id) {
    if (idField.value === id) return;
    idField.value = id;
    // So the browser copy (app.js) records the id too.
    idField.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function save(opts) {
    clearTimeout(timer);
    timer = null;
    firstChange = 0;
    if (stopped) return Promise.resolve();
    var p = payload();
    if (!worthSaving(p)) return Promise.resolve();
    var snapshot = JSON.stringify(p);
    if (snapshot === lastSent) return Promise.resolve();
    if (inFlight) { again = true; return inFlight; }

    inFlight = fetch("/blog/autosave-draft", {
      method: "POST",
      credentials: "same-origin",
      keepalive: !!(opts && opts.keepalive) && snapshot.length < 60000,
      headers: { "Content-Type": "application/json", Accept: "application/json", "x-csrf-token": csrf() },
      body: snapshot,
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 404 && p.draftId) {
          // Published or deleted elsewhere: the next save starts a new draft.
          setId("");
          lastSent = "";
          again = true;
          return;
        }
        if (res.status === 401) { stopped = true; return; }
        if (!res.ok || !data.id) return; // the browser copy still has it
        lastSent = JSON.stringify(Object.assign({}, p, { draftId: data.id }));
        setId(data.id);
        show("Saved to Drafts");
      });
    }).catch(function () { /* offline: the browser copy still has it */ })
      .then(function () {
        inFlight = null;
        if (again) { again = false; schedule(); }
      });
    return inFlight;
  }

  function schedule() {
    if (stopped) return;
    var now = Date.now();
    if (!firstChange) firstChange = now;
    clearTimeout(timer);
    var wait = Math.min(DELAY, Math.max(0, MAX_WAIT - (now - firstChange)));
    timer = setTimeout(save, wait);
  }

  form.addEventListener("input", function (e) {
    if (e.target === idField) return;
    schedule();
  });
  form.addEventListener("change", schedule);
  if (window.quill && window.quill.on) {
    window.quill.on("text-change", function (delta, old, source) {
      if (source === "user") schedule();
    });
  }

  // Leaving the page: send what's pending.
  function flush() { if (timer) save({ keepalive: true }); }
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") flush();
  });

  // The form itself takes over once it is sent.
  form.addEventListener("submit", function () { clearTimeout(timer); timer = null; });

  window.LuminaDraftAutosave = {
    saveNow: save,
    // Publish is on its way: no more saves from this page.
    stop: function () { stopped = true; clearTimeout(timer); timer = null; },
  };
})();
