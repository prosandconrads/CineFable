"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { lib, USER_KEY, configure, startServer, call, post, mockFal } = require("./helpers.js");
const { createServer, resolveStatic } = require("../server.js");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

let server;

test.beforeEach(async () => {
  configure({});
  server = await startServer();
});

test.afterEach(async () => {
  await server.close();
});

test("serves the app with security headers", async () => {
  const res = await call(server.port, { path: "/" });
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /^text\/html/);
  assert.match(res.text, /<title>CineFable<\/title>/);
  for (const [name, value] of Object.entries(lib.SECURITY_HEADERS)) {
    assert.equal(res.headers[name.toLowerCase()], value, name);
  }
  assert.match(res.headers["content-security-policy"], /script-src 'self'/);

  const script = await call(server.port, { path: "/app.js" });
  assert.equal(script.status, 200);
  assert.match(script.headers["content-type"], /^text\/javascript/);

  const head = await call(server.port, { method: "HEAD", path: "/style.css" });
  assert.equal(head.status, 200);
  assert.equal(head.text, "");
});

test("the page has no inline scripts or styles (the CSP would block them)", async () => {
  const { text } = await call(server.port, { path: "/" });
  assert.doesNotMatch(text, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(text, /<style[\s>]/i);
  assert.doesNotMatch(text, /\sstyle\s*=/i);
  assert.doesNotMatch(text, /\son[a-z]+\s*=/i);
});

test("only files inside public/ can be reached", async () => {
  const blocked = [
    "/../server.js",
    "/..%2fserver.js",
    "/%2e%2e/%2e%2e/package.json",
    "/..\\server.js",
    "/..%5cserver.js",
    "/%2e%2e%5c.env",
    "//../package.json",
    "/..%2f.env",
    "/index.html%00.png",
    "/%E0%A4%A",
    "/C:%5cWindows%5cwin.ini",
    "/index.html::$DATA",
    "/missing.js",
  ];
  for (const target of blocked) {
    const res = await call(server.port, { path: target });
    assert.equal(res.status, 404, target);
    assert.doesNotMatch(res.text, /FAL_KEY|"name"|require\(/, target);
  }
  assert.equal(resolveStatic("/../server.js"), null);
  assert.equal(resolveStatic("/..%2f..%2fpackage.json"), null);
  assert.equal(resolveStatic("/"), path.join(PUBLIC_DIR, "index.html"));
  assert.equal(resolveStatic("/app.js"), path.join(PUBLIC_DIR, "app.js"));
});

test("static routes only allow reads", async () => {
  const res = await post(server.port, "/index.html", {});
  assert.equal(res.status, 405);
  assert.equal(res.headers.allow, "GET, HEAD");
});

test("a loopback server ignores requests addressed to other hostnames", async () => {
  // DNS rebinding: attacker.example resolves to 127.0.0.1 and the browser sends that name as Host.
  const rebound = await call(server.port, { path: "/api/config", headers: { Host: "attacker.example" } });
  assert.equal(rebound.status, 403);

  const viaIp = await call(server.port, { path: "/api/config", headers: { Host: `127.0.0.1:${server.port}` } });
  assert.equal(viaIp.status, 200);
});

test("unknown API routes return JSON 404s", async () => {
  const res = await call(server.port, { path: "/api/nope" });
  assert.equal(res.status, 404);
  assert.equal(typeof res.json.error, "string");
});

test("network binds require HTTPS and partial TLS settings fail closed", () => {
  for (const options of [{ loopbackOnly: false }, { keyFile: "key.pem" }, { certFile: "cert.pem" }]) {
    assert.throws(() => createServer(options), /TLS_CERT_FILE and TLS_KEY_FILE/);
  }
  const publicPath = path.join(PUBLIC_DIR, "app.js");
  assert.throws(() => createServer({ certFile: publicPath, keyFile: publicPath }), /outside public/);
});

test("oversized uploads get a JSON 413 instead of exhausting memory", async () => {
  const fal = mockFal(() => ({ status: 200, body: {} }));
  try {
    const huge = Buffer.alloc(33 * 1024 * 1024, 0x61);
    const res = await post(server.port, "/api/submit", huge, { "x-fal-key": USER_KEY });
    assert.equal(res.status, 413);
    assert.equal(typeof res.json.error, "string");

    // Same outcome when the size is not declared up front (chunked upload).
    const chunked = await post(server.port, "/api/submit", huge, {
      "x-fal-key": USER_KEY,
      "Content-Length": undefined,
      "Transfer-Encoding": "chunked",
    });
    assert.equal(chunked.status, 413);
    assert.equal(fal.calls.length, 0);
  } finally {
    fal.restore();
  }
});
