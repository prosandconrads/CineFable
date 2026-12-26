"use strict";

// The Vercel adapter sees TLS terminated at the managed proxy. Node's test
// runner isolates this file so local-server tests never trust those headers.
process.env.VERCEL = "1";
const test = require("node:test");
const assert = require("node:assert/strict");
const { SERVER_KEY, PASSWORD, configure, startServer, call, post } = require("./helpers.js");

test("Vercel accepts the public HTTPS origin and protects its session cookie", async (t) => {
  configure({ serverKey: SERVER_KEY, appPassword: PASSWORD });
  const server = await startServer();
  t.after(() => server.close());
  const headers = {
    "X-Forwarded-Host": "app.example",
    "X-Forwarded-Proto": "https",
    Origin: "https://app.example",
  };
  const config = await call(server.port, { path: "/api/config", headers });
  assert.equal(config.json.maxBodyBytes, 4_200_000);
  const session = await post(server.port, "/api/session", { password: PASSWORD }, headers);
  assert.equal(session.status, 200);
  assert.match(session.headers["set-cookie"][0], /; Secure\b/);
  const rejected = await post(server.port, "/api/session", { password: PASSWORD }, {
    ...headers, Origin: "http://app.example",
  });
  assert.equal(rejected.status, 403);
});
