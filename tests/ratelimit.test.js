// Kept in its own file (node --test gives each file its own process) because
// exhausting the limiters would otherwise affect the other API tests.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { SERVER_KEY, PASSWORD, configure, startServer, post } = require("./helpers.js");

test("password guessing is cut off after a few wrong attempts", async () => {
  configure({ serverKey: SERVER_KEY, appPassword: PASSWORD });
  const server = await startServer();
  try {
    for (let i = 0; i < 5; i++) {
      const res = await post(server.port, "/api/session", { password: `guess-${i}` });
      assert.equal(res.status, 401);
    }
    const blocked = await post(server.port, "/api/session", { password: "guess-6" });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers["retry-after"]) > 0);

    // Even the right password is refused until the window passes.
    const stillBlocked = await post(server.port, "/api/session", { password: PASSWORD });
    assert.equal(stillBlocked.status, 429);
  } finally {
    await server.close();
  }
});
