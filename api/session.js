// Sign in with the access password (POST) or sign out (DELETE). A successful
// sign-in sets an HttpOnly session cookie, so the password itself is never
// stored in the browser.
"use strict";

const {
  HttpError,
  config,
  route,
  json,
  readJsonBody,
  clientIp,
  createRateLimiter,
  enforceRateLimit,
  safeEqual,
  serverKeyMode,
  issueSession,
  sessionCookie,
} = require("./_lib.js");

const loginLimiter = createRateLimiter({ limit: 5, windowMs: 10 * 60 * 1000 });

module.exports = route({
  POST: async (req, res) => {
    if (serverKeyMode() !== "password") {
      throw new HttpError(400, "This server has no access password.", { code: "no_password" });
    }
    const ip = clientIp(req);
    enforceRateLimit(loginLimiter, ip, "Too many attempts. Try again in a few minutes.");
    const { password } = await readJsonBody(req);
    if (typeof password !== "string" || !safeEqual(password, config.appPassword)) {
      throw new HttpError(401, "Wrong password.", { code: "bad_password" });
    }
    loginLimiter.reset(ip);
    json(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, issueSession()) });
  },
  DELETE: (req, res) => {
    json(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, null) });
  },
});
