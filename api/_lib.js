// Shared helpers for the API routes. Each file in api/ is a Vercel serverless
// function; server.js reuses the same handlers for local development.
// (Underscore-prefixed files in api/ are not exposed as routes.)
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const QUEUE_BASE = "https://queue.fal.run";
const FAL_TIMEOUT_MS = 30_000;

// Vercel rejects request bodies over ~4.5 MB before they reach a function, so
// the client is told to stay under that. The local server enforces its own cap.
const ON_VERCEL = !!process.env.VERCEL;
const LOCAL_MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_BODY_BYTES = ON_VERCEL ? 4_200_000 : LOCAL_MAX_BODY_BYTES;

const PASSWORD_MIN_LENGTH = 12;
const SESSION_COOKIE = "cf_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Headers sent with every response. vercel.json mirrors this list for the
// static files Vercel serves itself; tests/lib.test.js keeps them in sync.
const SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: https:",
    "connect-src 'self' https://fal.media https://*.fal.media",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; "),
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
};

// ---------- configuration ----------

// Minimal .env reader for local development (the file is never deployed).
function readDotEnv() {
  const values = {};
  let text;
  try {
    text = fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8");
  } catch {
    return values;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    values[match[1]] = match[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return values;
}

const DOTENV = readDotEnv();

function setting(name) {
  const value = process.env[name] ?? DOTENV[name];
  return value && String(value).trim() ? String(value).trim() : null;
}

// Mutable so server.js can mark a loopback-only server as trusted, and so the
// tests can swap values in.
const config = {
  // fal.ai key shared by everyone the server lets in.
  serverKey: setting("FAL_KEY"),
  // Password visitors must enter before the shared key is used for them.
  appPassword: setting("APP_PASSWORD"),
  // True only for the local dev server bound to a loopback address.
  trustedLocal: false,
};

// How the shared key may be used:
//   none     - no FAL_KEY configured; visitors bring their own key
//   password - FAL_KEY usable after signing in with APP_PASSWORD
//   open     - FAL_KEY usable by anyone who can reach the server (loopback only)
//   locked   - FAL_KEY set but nothing protects it, so it is not used
function serverKeyMode() {
  if (!config.serverKey) return "none";
  if (config.appPassword) {
    return config.appPassword.length >= PASSWORD_MIN_LENGTH ? "password" : "locked";
  }
  return config.trustedLocal ? "open" : "locked";
}

// ---------- errors & responses ----------

class HttpError extends Error {
  constructor(status, message, { code, headers } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

function json(res, status, body, extraHeaders = {}) {
  if (res.headersSent) return;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

// ---------- request checks ----------

// Only the managed proxy is trusted to report the original protocol.
function usesHttps(req) {
  return !!req.socket?.encrypted || (ON_VERCEL && req.headers["x-forwarded-proto"] === "https");
}

// Browsers attach cookies (and can reach a localhost server) on requests made
// by other sites. Requiring a same-origin request with a JSON content type
// means another site cannot spend the key through a visitor's browser.
function assertSameOrigin(req) {
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin") {
    throw new HttpError(403, "Cross-site requests are not allowed.", { code: "cross_site" });
  }
  const origin = req.headers.origin;
  if (origin) {
    const scheme = usesHttps(req) ? "https:" : "http:";
    const hosts = [req.headers.host];
    if (ON_VERCEL) hosts.push(req.headers["x-forwarded-host"]);
    if (!hosts.some((host) => host && origin === `${scheme}//${host}`)) {
      throw new HttpError(403, "Cross-site requests are not allowed.", { code: "cross_site" });
    }
  }
}

function assertJsonContentType(req) {
  const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") {
    throw new HttpError(415, "Content-Type must be application/json.");
  }
}

// Vercel pre-parses JSON bodies into req.body; the local server hands us the raw stream.
async function readJsonBody(req) {
  assertJsonContentType(req);
  let body;
  let preParsed;
  try {
    preParsed = req.body; // on Vercel this getter throws when the JSON is malformed
  } catch {
    throw new HttpError(400, "Request body is not valid JSON.");
  }
  if (preParsed !== undefined) {
    body = preParsed;
    if (Buffer.isBuffer(body)) body = body.toString("utf8");
    if (typeof body === "string") body = parseJson(body);
  } else {
    // On overflow the rest of the upload is discarded rather than the socket
    // being cut, so the sender still receives the 413 instead of a reset.
    const tooLarge = () => {
      req.resume();
      return new HttpError(413, "Request body too large.", { code: "too_large" });
    };
    if (Number(req.headers["content-length"]) > LOCAL_MAX_BODY_BYTES) throw tooLarge();
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > LOCAL_MAX_BODY_BYTES) throw tooLarge();
      chunks.push(chunk);
    }
    body = parseJson(Buffer.concat(chunks).toString("utf8"));
  }
  if (!isPlainObject(body)) throw new HttpError(400, "Request body must be a JSON object.");
  return body;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Request body is not valid JSON.");
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Vercel sets x-real-ip / x-forwarded-for itself; anywhere else those headers
// are client-controlled, so only the socket address is trusted.
function clientIp(req) {
  if (ON_VERCEL) {
    const forwarded =
      req.headers["x-real-ip"] || String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (forwarded) return String(forwarded);
  }
  return req.socket?.remoteAddress || "unknown";
}

// ---------- rate limiting ----------

// Fixed-window counter held in memory. On serverless hosts each instance has
// its own counters, so this slows abuse down rather than strictly capping it.
function createRateLimiter({ limit, windowMs, maxKeys = 5000 }) {
  const windows = new Map();
  return {
    take(key, now = Date.now()) {
      let entry = windows.get(key);
      if (!entry || entry.resetAt <= now) {
        if (windows.size >= maxKeys) {
          for (const [k, v] of windows) if (v.resetAt <= now) windows.delete(k);
          if (windows.size >= maxKeys) windows.clear();
        }
        entry = { count: 0, resetAt: now + windowMs };
        windows.set(key, entry);
      }
      entry.count += 1;
      return {
        ok: entry.count <= limit,
        retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    },
    reset(key) {
      windows.delete(key);
    },
  };
}

function enforceRateLimit(limiter, key, message) {
  const { ok, retryAfterSec } = limiter.take(key);
  if (!ok) {
    throw new HttpError(429, message, {
      code: "rate_limited",
      headers: { "Retry-After": String(retryAfterSec) },
    });
  }
}

// ---------- password sessions ----------

function safeEqual(a, b) {
  const digest = (value) => crypto.createHash("sha256").update(String(value)).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

// Derived from both secrets, so changing either one signs everybody out.
function sessionSecret() {
  return crypto
    .createHmac("sha256", config.appPassword)
    .update(`cinefable-session-v1\0${config.serverKey}`)
    .digest();
}

function signSession(payload) {
  return crypto.createHmac("sha256", sessionSecret()).update(payload).digest("base64url");
}

function issueSession(now = Date.now()) {
  const payload = `v1.${now + SESSION_TTL_MS}`;
  return `${payload}.${signSession(payload)}`;
}

function verifySession(token, now = Date.now()) {
  if (serverKeyMode() !== "password" || typeof token !== "string") return false;
  const match = token.match(/^(v1\.(\d{1,16}))\.([A-Za-z0-9_-]{43})$/);
  if (!match) return false;
  if (Number(match[2]) <= now) return false;
  return safeEqual(match[3], signSession(match[1]));
}

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    cookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return cookies;
}

function hasSession(req) {
  return verifySession(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
}

function sessionCookie(req, token) {
  const attrs = [
    `${SESSION_COOKIE}=${token || ""}`,
    "Path=/api",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${token ? Math.floor(SESSION_TTL_MS / 1000) : 0}`,
  ];
  if (usesHttps(req)) attrs.push("Secure");
  return attrs.join("; ");
}

// ---------- choosing the fal key ----------

const USER_KEY_PATTERN = /^[\x21-\x7e]{8,512}$/;

// Returns { key, source } or throws a 401 explaining what the visitor must do.
// A visitor's own key always wins, so they bill their own fal account.
function resolveKey(req) {
  const userKey = req.headers["x-fal-key"];
  if (userKey !== undefined) {
    if (typeof userKey !== "string" || !USER_KEY_PATTERN.test(userKey)) {
      throw new HttpError(400, "That API key doesn't look valid.", { code: "key_invalid" });
    }
    return { key: userKey, source: "user" };
  }
  const mode = serverKeyMode();
  if (mode === "open" || (mode === "password" && hasSession(req))) {
    return { key: config.serverKey, source: "server" };
  }
  if (mode === "password") {
    throw new HttpError(401, "Enter the access password, or add your own fal.ai API key.", {
      code: "password_required",
    });
  }
  throw new HttpError(401, "Add your fal.ai API key in the app settings.", { code: "key_required" });
}

// ---------- input validation ----------

// Only allow proxying to the two model families this app uses. Field names and
// limits follow fal's published schemas for these endpoints.
const IMAGE_ASPECTS = [
  "auto", "21:9", "16:9", "3:2", "4:3", "5:4", "1:1", "4:5", "3:4", "2:3", "9:16", "4:1", "1:4", "8:1", "1:8",
];
const DATA_IMAGE_PATTERN = /^data:image\/(?:png|jpeg|webp|bmp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;

function isHttpsUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function bad(message) {
  return new HttpError(400, message, { code: "invalid_input" });
}

const rules = {
  string: ({ min = 0, max }) => (name, value) => {
    if (typeof value !== "string") throw bad(`${name} must be text.`);
    if (value.length < min) throw bad(`${name} is too short (min ${min} characters).`);
    if (value.length > max) throw bad(`${name} is too long (max ${max} characters).`);
    return value;
  },
  integer: ({ min, max }) => (name, value) => {
    if (!Number.isInteger(value) || value < min || value > max) {
      throw bad(`${name} must be a whole number from ${min} to ${max}.`);
    }
    return value;
  },
  oneOf: (allowed) => (name, value) => {
    if (!allowed.includes(value)) throw bad(`${name} must be one of: ${allowed.join(", ")}.`);
    return value;
  },
  // The server never fetches these itself; they are passed to fal as-is.
  imageRef: () => (name, value) => {
    if (isHttpsUrl(value)) return value;
    if (typeof value === "string" && DATA_IMAGE_PATTERN.test(value)) return value;
    throw bad(`${name} must be an https:// URL or a base64 image.`);
  },
  imageRefList: ({ max }) => (name, value) => {
    if (!Array.isArray(value) || value.length < 1 || value.length > max) {
      throw bad(`${name} must list 1 to ${max} images.`);
    }
    return value.map((item, i) => rules.imageRef()(`${name}[${i}]`, item));
  },
};

const SEED = rules.integer({ min: 0, max: 2_147_483_647 });

// Never fetch caller-supplied URLs here. The browser checks the dimensions
// of its actual first frame, and fal validates remote files when fetching.
const checkImageRef = rules.imageRef();
function checkFirstFrame(name, value) {
  checkImageRef(name, value);
  if (value.startsWith("data:")) {
    if (value.startsWith("data:image/gif;")) throw bad("Use a JPEG, PNG, WebP or BMP first frame.");
    const encoded = value.slice(value.indexOf(",") + 1);
    if (Buffer.byteLength(encoded, "base64") > 10_000_000) throw bad("First frames must be 10 MB or smaller.");
  }
  return value;
}

const NANO_BANANA_INPUT = {
  prompt: { required: true, check: rules.string({ min: 3, max: 50_000 }) },
  num_images: { check: rules.integer({ min: 1, max: 4 }) },
  aspect_ratio: { check: rules.oneOf(IMAGE_ASPECTS) },
  resolution: { check: rules.oneOf(["1K", "2K", "4K"]) },
  output_format: { check: rules.oneOf(["png", "jpeg", "webp"]) },
  seed: { check: SEED },
};

const ENDPOINTS = {
  "fal-ai/nano-banana-pro": NANO_BANANA_INPUT,
  "fal-ai/nano-banana-pro/edit": {
    ...NANO_BANANA_INPUT,
    image_urls: { required: true, check: rules.imageRefList({ max: 14 }) },
  },
  "alibaba/happy-horse/image-to-video": {
    image_url: { required: true, check: checkFirstFrame },
    prompt: { check: rules.string({ max: 2500 }) },
    resolution: { check: rules.oneOf(["720p", "1080p"]) },
    duration: { check: rules.integer({ min: 3, max: 15 }) },
    seed: { check: SEED },
  },
};

function assertEndpoint(endpoint) {
  if (typeof endpoint !== "string" || !Object.hasOwn(ENDPOINTS, endpoint)) {
    throw bad("That model endpoint is not allowed.");
  }
  return endpoint;
}

// Returns a copy holding only known, validated fields; anything else is refused
// so the proxy cannot be used to send arbitrary parameters on the shared key.
function validateInput(endpoint, input) {
  const spec = ENDPOINTS[assertEndpoint(endpoint)];
  if (!isPlainObject(input)) throw bad("input must be an object.");
  for (const name of Object.keys(input)) {
    if (!Object.hasOwn(spec, name)) throw bad(`Unknown input field: ${name.slice(0, 40)}`);
  }
  const clean = {};
  for (const [name, rule] of Object.entries(spec)) {
    const value = input[name];
    if (value === undefined || value === null || value === "") {
      if (rule.required) throw bad(`${name} is required.`);
      continue;
    }
    clean[name] = rule.check(name, value);
  }
  return clean;
}

function assertRequestId(requestId) {
  if (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) {
    throw bad("requestId is not valid.");
  }
  return requestId;
}

// ---------- talking to fal ----------

// Queue status/result URLs use only the app's first two path segments
// (e.g. fal-ai/nano-banana-pro/edit -> fal-ai/nano-banana-pro).
function appBase(endpoint) {
  return endpoint.split("/").slice(0, 2).join("/");
}

function requestUrl(endpoint, requestId) {
  return `${QUEUE_BASE}/${appBase(endpoint)}/requests/${encodeURIComponent(requestId)}`;
}

async function falFetch(url, key, options = {}) {
  let resp;
  let text;
  try {
    resp = await fetch(url, {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(FAL_TIMEOUT_MS),
      headers: {
        Authorization: `Key ${key}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(options.headers || {}),
      },
    });
    text = await resp.text();
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw new HttpError(timedOut ? 504 : 502, timedOut ? "fal.ai took too long to respond." : "Could not reach fal.ai.", {
      code: "upstream_unreachable",
    });
  }
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: resp.status, data };
}

// Pulls a readable message out of fal's error shapes: { detail: "..." },
// { detail: [{ msg }] }, { error: "..." } or { message: "..." }.
function falErrorMessage(data, status) {
  const detail = data?.detail ?? data?.error ?? data?.message;
  let message = null;
  if (typeof detail === "string") {
    message = detail;
  } else if (Array.isArray(detail)) {
    message = detail
      .map((d) => (typeof d === "string" ? d : d?.msg || d?.message))
      .filter((m) => typeof m === "string" && m)
      .join("; ");
  } else if (isPlainObject(detail)) {
    message = detail.msg || detail.message;
  }
  if (typeof message !== "string" || !message.trim()) {
    return `fal.ai returned an error (HTTP ${status}).`;
  }
  return message.trim().slice(0, 500);
}

// Turns a failed fal response into the error our client sees. A rejected
// shared key is reported as a server problem, without fal's details.
function upstreamError(status, data, source) {
  if (status === 401 || status === 403) {
    return source === "server"
      ? new HttpError(502, "The server's fal.ai key was rejected. Ask the site owner to check it.", {
          code: "server_key_rejected",
        })
      : new HttpError(401, "fal.ai rejected your API key. Check it in the app settings.", {
          code: "key_rejected",
        });
  }
  if (status === 429) {
    return new HttpError(429, "fal.ai is rate limiting this key. Try again shortly.", { code: "rate_limited" });
  }
  if (status >= 500) {
    return new HttpError(502, "fal.ai is having trouble right now. Try again shortly.", { code: "upstream_error" });
  }
  return new HttpError(status === 404 ? 404 : 422, falErrorMessage(data, status), { code: "upstream_rejected" });
}

// ---------- route wrapper ----------

// Wraps per-method handlers with the method guard, cross-site check and error
// handling shared by every API route.
function route(handlers) {
  return async (req, res) => {
    try {
      const handler = Object.hasOwn(handlers, req.method) ? handlers[req.method] : null;
      if (!handler) {
        throw new HttpError(405, "Method not allowed.", { headers: { Allow: Object.keys(handlers).join(", ") } });
      }
      if (req.method !== "GET" && req.method !== "HEAD") assertSameOrigin(req);
      await handler(req, res);
    } catch (err) {
      if (err instanceof HttpError) {
        return json(res, err.status, { error: err.message, code: err.code }, err.headers);
      }
      console.error("[api] unexpected error:", err);
      json(res, 500, { error: "Internal server error." });
    }
  };
}

module.exports = {
  QUEUE_BASE,
  MAX_BODY_BYTES,
  PASSWORD_MIN_LENGTH,
  SECURITY_HEADERS,
  SESSION_COOKIE,
  ENDPOINTS,
  HttpError,
  setting,
  config,
  serverKeyMode,
  json,
  assertSameOrigin,
  readJsonBody,
  isPlainObject,
  isHttpsUrl,
  clientIp,
  createRateLimiter,
  enforceRateLimit,
  safeEqual,
  issueSession,
  verifySession,
  hasSession,
  sessionCookie,
  resolveKey,
  assertEndpoint,
  validateInput,
  assertRequestId,
  requestUrl,
  falFetch,
  falErrorMessage,
  upstreamError,
  route,
};
