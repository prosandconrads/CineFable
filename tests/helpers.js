// Test support: runs the real local server on a free port, makes raw HTTP calls
// to it (so headers like Host and Origin can be set freely), and replaces the
// outgoing fetch to fal with a scripted stand-in.
"use strict";

const http = require("node:http");
const https = require("node:https");

const lib = require("../api/_lib.js");
const { createServer } = require("../server.js");

const SERVER_KEY = "server-key-0123456789";
const USER_KEY = "user-key-abcdefghij";
const PASSWORD = "correct horse battery staple";

function configure({ serverKey = null, appPassword = null, trustedLocal = false } = {}) {
  Object.assign(lib.config, { serverKey, appPassword, trustedLocal });
}

async function startServer(options) {
  const server = createServer(options);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

function call(port, { method = "GET", path = "/", headers = {}, body, ca } = {}) {
  return new Promise((resolve, reject) => {
    let payload = null;
    if (body !== undefined) {
      payload = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    }
    const merged = {
      Host: `localhost:${port}`,
      ...(payload !== null && {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      }),
      ...headers,
    };
    // Passing a header as undefined removes a default (e.g. Content-Length).
    for (const name of Object.keys(merged)) if (merged[name] === undefined) delete merged[name];
    const transport = ca ? https : http;
    const req = transport.request(
      { host: "127.0.0.1", port, method, path, headers: merged, ca },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    req.end(payload ?? undefined);
  });
}

const post = (port, path, body, headers) => call(port, { method: "POST", path, body, headers });

// handler(url, options) returns { status, body } for each request the API makes to fal.
function mockFal(handler) {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, options = {}) => {
    const entry = {
      url: String(url),
      method: options.method || "GET",
      headers: options.headers || {},
      body: options.body,
    };
    calls.push(entry);
    const { status = 200, body = {} } = await handler(entry);
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };
  return {
    calls,
    restore() {
      global.fetch = original;
    },
  };
}

// Signs in and returns the Cookie header value to send on later calls.
async function signIn(port) {
  const res = await post(port, "/api/session", { password: PASSWORD });
  if (res.status !== 200) throw new Error(`sign-in failed: ${res.status} ${res.text}`);
  return res.headers["set-cookie"][0].split(";")[0];
}

module.exports = { lib, SERVER_KEY, USER_KEY, PASSWORD, configure, startServer, call, post, mockFal, signIn };
