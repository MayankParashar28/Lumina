// One-time messages kept in the session until they are read: the same
// req.flash() that connect-flash gave us, without its call to util.isArray,
// which current Node versions warn about (DEP0044).
//
//   req.flash("info", "Saved")       queue a message, returns the count
//   req.flash("info", "Hi %s", name) formatted with util.format
//   req.flash("info", ["a", "b"])    queue several
//   req.flash("info")                read and clear one type (always an array)
//   req.flash()                      read and clear all, as { type: [...] }
const { format } = require("util");

function flashMessage(type, msg, ...rest) {
  if (this.session === undefined) throw new Error("req.flash() requires sessions");
  const msgs = (this.session.flash = this.session.flash || {});
  if (type && msg) {
    const list = (msgs[type] = msgs[type] || []);
    if (rest.length) return list.push(format(msg, ...rest));
    if (Array.isArray(msg)) {
      list.push(...msg);
      return list.length;
    }
    return list.push(msg);
  }
  if (type) {
    const arr = msgs[type];
    delete msgs[type];
    return arr || [];
  }
  this.session.flash = {};
  return msgs;
}

module.exports = function flash() {
  return function (req, res, next) {
    if (!req.flash) req.flash = flashMessage;
    next();
  };
};
