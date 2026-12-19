// Own file for the same reason as ratelimit.test.js: it exhausts a limiter.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { SERVER_KEY, USER_KEY, PASSWORD, configure, startServer, post, mockFal, signIn } = require("./helpers.js");

const REQUEST_ID = "764cabcf-b745-4b3e-ae38-1200304cf45b";
const SUBMIT_BODY = { endpoint: "fal-ai/nano-banana-pro", input: { prompt: "a neon street market" } };

test("the shared key has a spending rate cap; a visitor's own key does not", async () => {
  configure({ serverKey: SERVER_KEY, appPassword: PASSWORD });
  const server = await startServer();
  const fal = mockFal(() => ({ status: 200, body: { request_id: REQUEST_ID } }));
  try {
    const session = await signIn(server.port);
    for (let i = 0; i < 30; i++) {
      const res = await post(server.port, "/api/submit", SUBMIT_BODY, { Cookie: session });
      assert.equal(res.status, 200, `submit ${i + 1}`);
    }
    const blocked = await post(server.port, "/api/submit", SUBMIT_BODY, { Cookie: session });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.code, "rate_limited");
    assert.equal(fal.calls.length, 30);

    const ownKey = await post(server.port, "/api/submit", SUBMIT_BODY, { "x-fal-key": USER_KEY });
    assert.equal(ownKey.status, 200);
  } finally {
    fal.restore();
    await server.close();
  }
});
