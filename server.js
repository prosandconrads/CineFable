// CineFable — local dev server: serves public/ and routes /api/* to the same
// handler modules that run as Vercel serverless functions in production.
// Usage: FAL_KEY=your-key node server.js  (or put FAL_KEY=... in a .env file)
"use strict";

const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const path = require("node:path");

const lib = require("./api/_lib.js");

const PORT = Number(lib.setting("PORT")) || 3000;
// Loopback by default, so the key in .env is not offered to the whole network.
const HOST = lib.setting("HOST") || "127.0.0.1";
const PUBLIC_DIR = path.join(__dirname, "public");
const PUBLIC_ROOT = fs.realpathSync(PUBLIC_DIR);
const LOOPBACK_BINDS = new Set(["127.0.0.1", "::1", "localhost"]);
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

const API_ROUTES = {
  "/api/config": require("./api/config.js"),
  "/api/session": require("./api/session.js"),
  "/api/submit": require("./api/submit.js"),
  "/api/poll": require("./api/poll.js"),
  "/api/cancel": require("./api/cancel.js"),
};

// Only these file types are served; anything else in public/ is a 404.
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function send(res, status, message, headers = {}) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, {
    ...lib.SECURITY_HEADERS,
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(message);
}

// A page on another site can point its own hostname at 127.0.0.1 (DNS
// rebinding) to reach a loopback server, so only loopback names are accepted.
function hostAllowed(req) {
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${req.headers.host}`).hostname);
  } catch {
    return false;
  }
}

// Maps a URL path to a file inside public/, or null if it would escape it.
function resolveStatic(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const relative = decoded.replace(/^[/\\]+/, "") || "index.html";
  const filePath = path.resolve(PUBLIC_DIR, relative);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) return null;
  return filePath;
}

async function serveStatic(req, res, pathname) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return send(res, 405, "Method not allowed", { Allow: "GET, HEAD" });
  }
  const filePath = resolveStatic(pathname);
  const type = filePath && MIME[path.extname(filePath).toLowerCase()];
  if (!type) return send(res, 404, "Not found");
  let actual, stat;
  try {
    actual = await fs.promises.realpath(filePath);
    // A link inside public/ must never expose a server file or TLS key.
    if (!actual.startsWith(PUBLIC_ROOT + path.sep) || MIME[path.extname(actual).toLowerCase()] !== type) {
      return send(res, 404, "Not found");
    }
    stat = await fs.promises.stat(actual);
  } catch {
    return send(res, 404, "Not found");
  }
  if (!stat.isFile()) return send(res, 404, "Not found");
  res.writeHead(200, {
    ...lib.SECURITY_HEADERS,
    "Content-Type": type,
    "Content-Length": stat.size,
    "Cache-Control": "no-cache",
  });
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(actual)
    .on("error", () => res.destroy())
    .pipe(res);
}

function readTlsFile(filename) {
  const absolute = fs.realpathSync(filename);
  const relative = path.relative(PUBLIC_ROOT, absolute);
  if (!path.isAbsolute(relative) && !relative.startsWith(".." + path.sep)) {
    throw new Error("Keep TLS files outside public/.");
  }
  return fs.readFileSync(absolute);
}

function createServer({ loopbackOnly = true, certFile, keyFile } = {}) {
  // Refuse a partial TLS configuration or a network bind over plain HTTP.
  // Both personal API keys and access passwords travel over this connection.
  if ((!loopbackOnly || certFile || keyFile) && (!certFile || !keyFile)) {
    throw new Error("HTTPS requires both TLS_CERT_FILE and TLS_KEY_FILE. Use 127.0.0.1 for local HTTP.");
  }

  async function handle(req, res) {
    try {
      if (loopbackOnly && !hostAllowed(req)) return send(res, 403, "Forbidden");
      const { pathname } = new URL(req.url, "http://localhost");
      if (Object.hasOwn(API_ROUTES, pathname)) {
        await API_ROUTES[pathname](req, res);
      } else if (pathname.startsWith("/api/")) {
        lib.json(res, 404, { error: "Not found." });
      } else {
        await serveStatic(req, res, pathname);
      }
    } catch (err) {
      console.error("[server] unexpected error:", err);
      send(res, 500, "Internal server error");
    }
  }
  if (!certFile) return http.createServer(handle);
  return https.createServer({
    minVersion: "TLSv1.2",
    cert: readTlsFile(certFile),
    key: readTlsFile(keyFile),
  }, handle);
}

function start() {
  const loopbackOnly = LOOPBACK_BINDS.has(HOST);
  // Only a loopback-bound server may use FAL_KEY without a password.
  lib.config.trustedLocal = loopbackOnly;

  const certFile = lib.setting("TLS_CERT_FILE");
  const keyFile = lib.setting("TLS_KEY_FILE");
  createServer({ loopbackOnly, certFile, keyFile }).listen(PORT, HOST, () => {
    const shownHost = loopbackOnly && !certFile ? "localhost" : HOST.includes(":") ? `[${HOST}]` : HOST;
    console.log(`CineFable running at ${certFile ? "https" : "http"}://${shownHost}:${PORT}`);
    const messages = {
      none: "No FAL_KEY found — enter your key in the app settings panel.",
      open: "Using FAL_KEY from environment/.env (reachable from this machine only).",
      password: "Using FAL_KEY from environment/.env, unlocked with APP_PASSWORD.",
      locked: lib.config.appPassword
        ? `FAL_KEY is NOT in use: APP_PASSWORD must be at least ${lib.PASSWORD_MIN_LENGTH} characters.`
        : "FAL_KEY is NOT in use: the server is reachable from the network, so set APP_PASSWORD to protect it.",
    };
    console.log(messages[lib.serverKeyMode()]);
  });
}

if (require.main === module) {
  try {
    start();
  } catch (err) {
    console.error(`Could not start CineFable. ${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = { createServer, resolveStatic };
