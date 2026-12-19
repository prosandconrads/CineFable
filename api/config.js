// Tells the page how it may reach fal: whether a shared key exists, whether
// this visitor is signed in to use it, and how large a request body may be.
"use strict";

const { route, json, serverKeyMode, hasSession, MAX_BODY_BYTES } = require("./_lib.js");

module.exports = route({
  GET: (req, res) => {
    json(res, 200, {
      serverKey: serverKeyMode(),
      authed: hasSession(req),
      maxBodyBytes: MAX_BODY_BYTES,
    });
  },
});
