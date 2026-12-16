// A short-lived copy of each signed-in user's record, for the auth middleware.
//
// Every signed-in request started with `User.findById` -- one round trip to
// Atlas before the route could do anything, on every page and every button
// click. The record barely changes between two clicks.
//
// Kept honest by hooks in models/user.js: any save, update or delete that goes
// through Mongoose drops the copy (or the whole cache, for writes that do not
// name one user). The app runs as one instance, so no other process can change
// a user behind this cache's back. Set USER_CACHE=off if that ever stops being
// true.
//
// What is stored is a plain object; each request gets its own hydrated document,
// so one request changing req.user can never leak into another.
const { BSON } = require("mongoose").mongo;

const TTL_MS = 60 * 1000;
const MAX = 5000;

const map = new Map(); // id -> { bin, at }   (BSON keeps ObjectIds and Dates exact)
let generation = 0; // bumped by clear(), so a read that raced a write is not stored

const enabled = () => process.env.USER_CACHE !== "off";

function get(id) {
  if (!enabled()) return null;
  const entry = map.get(String(id));
  if (!entry) return null;
  if (Date.now() - entry.at > TTL_MS) {
    map.delete(String(id));
    return null;
  }
  return BSON.deserialize(entry.bin);
}

function set(id, obj, gen) {
  if (!enabled() || !obj) return;
  if (gen !== undefined && gen !== generation) return; // a write happened meanwhile
  const key = String(id);
  map.delete(key);
  map.set(key, { bin: BSON.serialize(obj), at: Date.now() });
  while (map.size > MAX) map.delete(map.keys().next().value);
}

function drop(id) {
  generation++;
  if (id === undefined || id === null) return;
  map.delete(String(id));
}

function clear() {
  generation++;
  map.clear();
}

const currentGeneration = () => generation;

module.exports = { get, set, drop, clear, currentGeneration, enabled, TTL_MS };
