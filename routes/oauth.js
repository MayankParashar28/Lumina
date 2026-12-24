// /oauth/consent: the page where a writer allows (or refuses) an app that
// wants to connect to their Lumina account. The OAuth protocol endpoints
// themselves are in services/oauthServer.js; this is the part a person sees.
const express = require("express");
const router = express.Router();

const oauth = require("../services/oauthServer");
const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

const RETURN_TO = "lumina_return";
const SCOPE_NAMES = ["read", "drafts", "publish"];

function expired(res) {
  res.set("Cache-Control", "no-store");
  return res.status(400).render("error", {
    title: "Link expired - Lumina",
    message: "This connection request has expired or was opened in a different browser. Go back to the app and try connecting again.",
    noIndex: true,
  });
}

// Chrome applies the page's form-action rule to the redirect after a form is
// sent, so the app's return address has to be allowed on this page only.
function allowFormTarget(res, redirectUri) {
  const target = oauth.redirectFormTarget(redirectUri);
  const csp = res.get("Content-Security-Policy");
  if (!csp) return;
  const next = /form-action\s[^;]*/.test(csp)
    ? csp.replace(/form-action\s[^;]*/, (rule) => `${rule} ${target}`)
    : `${csp}; form-action 'self' ${target}`;
  res.set("Content-Security-Policy", next);
}

router.get("/consent", asyncRoute(async (req, res) => {
  const requestId = String(req.query.request || "");
  const pending = await oauth.pendingRequest(req, requestId);
  if (!pending) return expired(res);

  if (!req.user || !req.user._id) {
    res.cookie(RETURN_TO, `/oauth/consent?request=${requestId}`, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 15 * 60 * 1000,
    });
    req.flash("success", `Sign in to connect ${pending.client.client_name || "the app"} to your Lumina account.`);
    return res.redirect("/user/signin");
  }

  const { doc, client } = pending;
  const asked = doc.scopes.filter((s) => SCOPE_NAMES.includes(s));
  const canPublish = !!req.user.isVerified;
  res.set("Cache-Control", "no-store");
  allowFormTarget(res, doc.redirectUri);
  return res.render("oauth-consent", {
    title: "Connect an app - Lumina",
    requestId,
    appName: client.client_name || "An app",
    appSite: client.client_uri || null,
    returnHost: new URL(doc.redirectUri).host,
    // Apps usually ask for every scope there is. Write drafts starts ticked
    // unless the app asked for read only; Publish is never ticked for the
    // writer: it is the one that acts without them, so they choose it.
    checked: {
      drafts: !(asked.length === 1 && asked[0] === "read"),
      publish: false,
    },
    canPublish,
    me: req.user,
  });
}));

router.post("/consent", asyncRoute(async (req, res) => {
  const requestId = String(req.body.request || "");
  const pending = await oauth.pendingRequest(req, requestId);
  if (!pending) return expired(res);
  if (!req.user || !req.user._id) return res.redirect(`/oauth/consent?request=${encodeURIComponent(requestId)}`);

  if (req.body.decision !== "allow") {
    return res.redirect(await oauth.deny(req, res, pending.doc));
  }
  let scopes = req.body.scopes || [];
  if (!Array.isArray(scopes)) scopes = [scopes];
  scopes = scopes.filter((s) => SCOPE_NAMES.includes(s));
  if (!req.user.isVerified) scopes = scopes.filter((s) => s !== "publish");
  scopes.push("read");
  return res.redirect(await oauth.approve(req, res, pending.doc, req.user, scopes));
}));

module.exports = router;
