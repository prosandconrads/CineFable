// CineFable — local dev server: serves public/ and routes /api/* to the same
// handler modules that run as Vercel serverless functions in production.
// Usage: FAL_KEY=your-key node server.js  (or put FAL_KEY=... in a .env file)
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const { SERVER_KEY, json } = require("./api/_lib.js");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const EXPORTS_DIR = path.join(__dirname, "exports"); // mp4s from the old export feature

const API_ROUTES = {
  "/api/config": require("./api/config.js"),
  "/api/submit": require("./api/submit.js"),
  "/api/poll": require("./api/poll.js"),
};

const MIME = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
};

function serveStatic(req, res, url) {
  let baseDir = PUBLIC_DIR;
  let relPath = url.pathname === "/" ? "index.html" : url.pathname;
  if (url.pathname.startsWith("/exports/")) {
    baseDir = EXPORTS_DIR;
    relPath = url.pathname.slice("/exports/".length);
  }
  let filePath = path.normalize(path.join(baseDir, relPath));
  if (!filePath.startsWith(baseDir)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end("Not found");
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    const handler = API_ROUTES[url.pathname];
    if (handler) {
      await handler(req, res);
    } else if (url.pathname.startsWith("/api/")) {
      json(res, 404, { error: "Not found" });
    } else {
      serveStatic(req, res, url);
    }
  } catch (err) {
    json(res, 500, { error: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`CineFable running at http://localhost:${PORT}`);
  console.log(SERVER_KEY ? "Using FAL_KEY from environment/.env" : "No FAL_KEY found — enter your key in the app settings panel.");
});
