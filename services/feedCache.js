// Saved copies of the RSS feed and the sitemap.
//
// Both are built from every published post, take one or two database trips,
// and are fetched mostly by crawlers and feed readers that poll. A copy is kept
// for five minutes and thrown away as soon as any post is written (see the hooks
// in models/blog.js), so a new post shows up straight away.
//
// Keyed by the full URL, because the links inside depend on the site address.
const TTL = 5 * 60 * 1000;
const store = new Map(); // key -> { body, exp }

const enabled = () => process.env.FEED_CACHE !== "off";

function get(key) {
  if (!enabled()) return null;
  const hit = store.get(key);
  if (hit && hit.exp > Date.now()) return hit.body;
  if (hit) store.delete(key);
  return null;
}

// `gen` is the generation read before the database query started. If a post was
// written while the query ran, the result may already be out of date: skip it.
let generation = 0;
function set(key, body, gen) {
  if (!enabled() || gen !== generation) return;
  if (store.size > 50) store.clear();
  store.set(key, { body, exp: Date.now() + TTL });
}

function clear() { generation++; store.clear(); }
const currentGeneration = () => generation;

module.exports = { get, set, clear, currentGeneration };
