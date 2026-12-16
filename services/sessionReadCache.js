// An in-memory read cache in front of the session store.
//
// Sessions live in MongoDB, so every signed-in request -- every page, and every
// like, follow and bookmark click -- began with one round trip to Atlas just to
// read the session back. The app runs as a single instance, and every write to a
// session goes through express-session and therefore through this wrapper, so a
// copy kept here can never be older than the database.
//
// What is kept is the JSON text, not the object: express-session mutates the
// session it is handed, so each read gets a fresh parse.
//
// If the app is ever scaled to more than one instance, an instance could serve a
// session another instance has since changed, for up to TTL_MS. Set
// SESSION_READ_CACHE=off in that case.
const session = require("express-session");

const TTL_MS = 10 * 60 * 1000;
const MAX = 5000;

class SessionReadCache extends session.Store {
  constructor(inner, { ttlMs = TTL_MS, max = MAX, now = () => Date.now() } = {}) {
    super();
    this.inner = inner;
    this.ttlMs = ttlMs;
    this.max = max;
    this.now = now;
    this.map = new Map(); // sid -> { json, at }
    // Errors from the real store still reach express-session's listeners.
    if (typeof inner.on === "function") inner.on("error", (e) => this.emit("error", e));
  }

  _put(sid, sess) {
    if (!sess) return this.map.delete(sid);
    this.map.delete(sid); // re-insert so Map order tracks recency
    this.map.set(sid, { json: JSON.stringify(sess), at: this.now() });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }

  _fresh(entry) {
    if (!entry || this.now() - entry.at > this.ttlMs) return null;
    const sess = JSON.parse(entry.json);
    // connect-mongo tags a session with when it was last written and skips the
    // daily "touch" while that is recent; JSON turned the Date into a string,
    // which made every request touch the database again.
    if (sess && typeof sess.lastModified === "string") sess.lastModified = new Date(sess.lastModified);
    const exp = sess && sess.cookie && sess.cookie.expires;
    if (exp && new Date(exp).getTime() <= this.now()) return null;
    return sess;
  }

  get(sid, cb) {
    const hit = this._fresh(this.map.get(sid));
    if (hit) return cb(null, hit);
    this.map.delete(sid);
    this.inner.get(sid, (err, sess) => {
      if (!err && sess) this._put(sid, sess);
      cb(err, sess);
    });
  }

  set(sid, sess, cb) {
    // Drop first: if the write fails, the next read goes to the database.
    this.map.delete(sid);
    this.inner.set(sid, sess, (err) => {
      // The store has just stamped the document as written now; mirror that, so
      // the next touch knows it can skip the database.
      if (!err) this._put(sid, this._tracksTouch() ? { ...sess, lastModified: new Date(this.now()) } : sess);
      if (cb) cb(err);
    });
  }

  _tracksTouch() {
    return Boolean(this.inner.options && this.inner.options.touchAfter > 0);
  }

  touch(sid, sess, cb) {
    // Nothing to update here: a touch changes only the expiry and, at most once
    // a day, lastModified -- and if it does write, the copy is dropped below so
    // the next read fetches the new stamp.
    if (typeof this.inner.touch !== "function") return cb && cb();
    const before = sess && sess.lastModified instanceof Date ? sess.lastModified.getTime() : 0;
    const wouldWrite = !this._tracksTouch() || !before ||
      this.now() - before >= this.inner.options.touchAfter * 1000;
    if (wouldWrite) this.map.delete(sid);
    return this.inner.touch(sid, sess, cb);
  }

  destroy(sid, cb) {
    this.map.delete(sid);
    this.inner.destroy(sid, cb);
  }

  clear(cb) {
    this.map.clear();
    if (typeof this.inner.clear === "function") return this.inner.clear(cb);
    if (cb) cb();
  }

  length(cb) { return this.inner.length(cb); }
  all(cb) { return this.inner.all(cb); }
}

const wrapSessionStore = (store, opts) =>
  process.env.SESSION_READ_CACHE === "off" ? store : new SessionReadCache(store, opts);

module.exports = { SessionReadCache, wrapSessionStore };
