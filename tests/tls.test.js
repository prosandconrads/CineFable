"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { SERVER_KEY, PASSWORD, configure, startServer, call } = require("./helpers.js");

test("HTTPS protects sign-in and sets a Secure cookie on a network server", async (t) => {
  // Generate an ephemeral certificate rather than committing a private key.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cinefable-tls-"));
  const certFile = path.join(dir, "cert.pem");
  const keyFile = path.join(dir, "key.pem");
  t.after(() => {
    fs.rmSync(keyFile, { force: true });
    fs.rmSync(certFile, { force: true });
    fs.rmdirSync(dir);
  });
  const bundled = "C:/Program Files/Git/usr/bin/openssl.exe";
  const openssl = process.platform === "win32" && fs.existsSync(bundled) ? bundled : "openssl";
  const cert = spawnSync(openssl, [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", keyFile, "-out", certFile,
  ], { encoding: "utf8", windowsHide: true, timeout: 15000 });
  if (cert.error?.code === "ENOENT") return t.skip("OpenSSL unavailable for ephemeral certificate generation");
  assert.ifError(cert.error);
  assert.equal(cert.status, 0, cert.stderr);

  configure({ serverKey: SERVER_KEY, appPassword: PASSWORD });
  const server = await startServer({ loopbackOnly: false, certFile, keyFile });
  t.after(() => server.close());
  const ca = fs.readFileSync(certFile);
  const signIn = (scheme) => call(server.port, {
    ca, method: "POST", path: "/api/session", body: { password: PASSWORD },
    headers: { Origin: `${scheme}://localhost:${server.port}` },
  });
  assert.equal((await signIn("http")).status, 403);
  const signedIn = await signIn("https");
  assert.equal(signedIn.status, 200);
  const cookie = signedIn.headers["set-cookie"][0];
  assert.match(cookie, /; Secure\b/);
  const config = await call(server.port, {
    ca, path: "/api/config", headers: { Cookie: cookie.split(";")[0] },
  });
  assert.equal(config.json.authed, true);
  assert.ok(!config.text.includes(SERVER_KEY));
});
