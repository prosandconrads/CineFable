// Shared helpers for the API routes. Each file in api/ is a Vercel serverless
// function; server.js reuses the same handlers for local development.
// (Underscore-prefixed files in api/ are not exposed as routes.)
const fs = require("node:fs");
const path = require("node:path");

const QUEUE_BASE = "https://queue.fal.run";

// Only allow proxying to the two model families this app uses.
const ALLOWED_ENDPOINTS = /^(fal-ai\/nano-banana-pro(\/edit)?|alibaba\/happy-horse\/image-to-video)$/;

// FAL_KEY from the environment (a Vercel project env var in production),
// falling back to the repo-root .env file for local development.
function loadServerKey() {
  if (process.env.FAL_KEY) return process.env.FAL_KEY.trim();
  try {
    const env = fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8");
    const match = env.match(/^\s*FAL_KEY\s*=\s*(.+)\s*$/m);
    if (match) return match[1].trim().replace(/^["']|["']$/g, "");
  } catch {}
  return null;
}
const SERVER_KEY = loadServerKey();

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

// Vercel pre-parses JSON bodies into req.body; the local server hands us the raw stream.
async function readJsonBody(req) {
  if (req.body !== undefined) {
    return typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  }
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024 * 1024) {
      req.destroy();
      throw new Error("Request body too large");
    }
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function falKey(req) {
  return SERVER_KEY || req.headers["x-fal-key"] || null;
}

// Queue status/result URLs use only the app's first two path segments
// (e.g. fal-ai/nano-banana-pro/edit -> fal-ai/nano-banana-pro).
function appBase(endpoint) {
  return endpoint.split("/").slice(0, 2).join("/");
}

async function falFetch(url, key, options = {}) {
  const resp = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Key ${key}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: resp.status, data };
}

// Wraps a route handler with the method guard, key check and error handling
// shared by every API route.
function route(method, needsKey, handler) {
  return async (req, res) => {
    try {
      if (req.method !== method) {
        return json(res, 405, { error: "Method not allowed" });
      }
      if (needsKey && !falKey(req)) {
        return json(res, 401, {
          error: "No fal.ai API key. Set FAL_KEY in the server environment, or enter a key in the app settings.",
        });
      }
      await handler(req, res);
    } catch (err) {
      json(res, 500, { error: err.message });
    }
  };
}

module.exports = {
  QUEUE_BASE,
  ALLOWED_ENDPOINTS,
  SERVER_KEY,
  json,
  readJsonBody,
  falKey,
  appBase,
  falFetch,
  route,
};
