"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { lib, SERVER_KEY, PASSWORD, configure } = require("./helpers.js");

const IMAGE = "fal-ai/nano-banana-pro";
const EDIT = "fal-ai/nano-banana-pro/edit";
const VIDEO = "alibaba/happy-horse/image-to-video";
const PNG = "data:image/png;base64,iVBORw0KGgo=";

test("vercel.json sends the same security headers as the API", () => {
  const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "vercel.json"), "utf8"));
  const rule = vercel.headers.find((h) => h.source === "/(.*)");
  const fromVercel = Object.fromEntries(rule.headers.map((h) => [h.key, h.value]));
  assert.deepEqual(fromVercel, lib.SECURITY_HEADERS);
});

test("the shared key is only usable when something protects it", () => {
  configure({});
  assert.equal(lib.serverKeyMode(), "none");

  configure({ serverKey: SERVER_KEY });
  assert.equal(lib.serverKeyMode(), "locked", "public host, no password");

  configure({ serverKey: SERVER_KEY, trustedLocal: true });
  assert.equal(lib.serverKeyMode(), "open", "loopback-only dev server");

  configure({ serverKey: SERVER_KEY, appPassword: PASSWORD });
  assert.equal(lib.serverKeyMode(), "password");

  configure({ serverKey: SERVER_KEY, appPassword: "short", trustedLocal: true });
  assert.equal(lib.serverKeyMode(), "locked", "a weak password does not unlock the key");
});

test("session tokens verify, expire, and cannot be forged", () => {
  configure({ serverKey: SERVER_KEY, appPassword: PASSWORD });
  const now = Date.now();
  const token = lib.issueSession(now);

  assert.equal(lib.verifySession(token, now), true);
  assert.equal(lib.verifySession(token, now + 8 * 24 * 60 * 60 * 1000), false, "expired");
  assert.equal(lib.verifySession(undefined), false);
  assert.equal(lib.verifySession("garbage"), false);

  const [version, expiry, signature] = token.split(".");
  const later = `${version}.${Number(expiry) + 1000}.${signature}`;
  assert.equal(lib.verifySession(later, now), false, "expiry is covered by the signature");

  configure({ serverKey: SERVER_KEY, appPassword: `${PASSWORD}!` });
  assert.equal(lib.verifySession(token, now), false, "changing the password signs everyone out");

  configure({ serverKey: SERVER_KEY });
  assert.equal(lib.verifySession(token, now), false, "no password, no sessions");
});

test("rate limiter blocks past the limit and recovers after the window", () => {
  const limiter = lib.createRateLimiter({ limit: 2, windowMs: 1000 });
  assert.equal(limiter.take("a", 0).ok, true);
  assert.equal(limiter.take("a", 10).ok, true);
  const blocked = limiter.take("a", 20);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.retryAfterSec, 1);
  assert.equal(limiter.take("b", 20).ok, true, "other keys are unaffected");
  assert.equal(limiter.take("a", 1001).ok, true, "window rolled over");
  limiter.take("a", 1002);
  limiter.reset("a");
  assert.equal(limiter.take("a", 1003).ok, true);
});

test("validateInput keeps valid fields and drops empty optional ones", () => {
  const clean = lib.validateInput(IMAGE, {
    prompt: "a neon street market",
    num_images: 2,
    aspect_ratio: "16:9",
    resolution: "2K",
    output_format: "png",
    seed: null,
  });
  assert.deepEqual(clean, {
    prompt: "a neon street market",
    num_images: 2,
    aspect_ratio: "16:9",
    resolution: "2K",
    output_format: "png",
  });

  const video = lib.validateInput(VIDEO, { image_url: "https://v3.fal.media/files/a.png", duration: 5, seed: 7 });
  assert.deepEqual(video, { image_url: "https://v3.fal.media/files/a.png", duration: 5, seed: 7 });

  const edit = lib.validateInput(EDIT, { prompt: "make it night", image_urls: [PNG, "https://fal.media/x.png"] });
  assert.equal(edit.image_urls.length, 2);
});

test("validateInput refuses anything outside the allowed shape", () => {
  const rejects = (endpoint, input, pattern) =>
    assert.throws(
      () => lib.validateInput(endpoint, input),
      (err) => err instanceof lib.HttpError && err.status === 400 && pattern.test(err.message),
      JSON.stringify(input)?.slice(0, 80)
    );

  rejects("fal-ai/flux/dev", { prompt: "hello" }, /not allowed/);
  rejects("__proto__", { prompt: "hello" }, /not allowed/);
  rejects(IMAGE, null, /must be an object/);
  rejects(IMAGE, {}, /prompt is required/);
  rejects(IMAGE, { prompt: "hello", sync_mode: true }, /Unknown input field/);
  rejects(IMAGE, { prompt: "hello", enable_safety_checker: false }, /Unknown input field/);
  rejects(IMAGE, { prompt: "hello", num_images: 50 }, /num_images/);
  rejects(IMAGE, { prompt: "hello", num_images: "2" }, /num_images/);
  rejects(IMAGE, { prompt: "hello", resolution: "8K" }, /resolution/);
  rejects(IMAGE, { prompt: "x".repeat(50_001) }, /too long/);
  rejects(EDIT, { prompt: "hello" }, /image_urls is required/);
  rejects(EDIT, { prompt: "hello", image_urls: [] }, /image_urls/);
  rejects(EDIT, { prompt: "hello", image_urls: Array(15).fill(PNG) }, /image_urls/);
  rejects(EDIT, { prompt: "hello", image_urls: ["http://169.254.169.254/latest/meta-data"] }, /https/);
  rejects(EDIT, { prompt: "hello", image_urls: ["javascript:alert(1)"] }, /https/);
  rejects(EDIT, { prompt: "hello", image_urls: ["data:text/html;base64,PHNjcmlwdD4="] }, /https/);
  rejects(VIDEO, { prompt: "pan left" }, /image_url is required/);
  rejects(VIDEO, { image_url: "https://user:secret@v3.fal.media/frame.png" }, /https/);
  rejects(VIDEO, { image_url: "data:image/gif;base64,R0lGODlh" }, /first frame/);
  rejects(VIDEO, { image_url: "data:image/jpeg;base64," + Buffer.alloc(10_000_001).toString("base64") }, /10 MB/);
  rejects(VIDEO, { image_url: PNG, duration: 60 }, /duration/);
  rejects(VIDEO, { image_url: PNG, resolution: "4K" }, /resolution/);
  rejects(VIDEO, { image_url: PNG, seed: -1 }, /seed/);
});

test("assertRequestId only accepts id-shaped strings", () => {
  assert.equal(lib.assertRequestId("764cabcf-b745-4b3e-ae38-1200304cf45b"), "764cabcf-b745-4b3e-ae38-1200304cf45b");
  for (const bad of [undefined, 42, "", "short", "../../other-app/requests/x", "a".repeat(200)]) {
    assert.throws(() => lib.assertRequestId(bad), lib.HttpError);
  }
});

test("falErrorMessage reads each of fal's error shapes", () => {
  assert.equal(lib.falErrorMessage({ detail: "Model crashed" }, 500), "Model crashed");
  assert.equal(
    lib.falErrorMessage({ detail: [{ loc: ["body", "prompt"], msg: "field required" }, { msg: "too small" }] }, 422),
    "field required; too small"
  );
  assert.equal(lib.falErrorMessage({ error: "nope" }, 400), "nope");
  assert.equal(lib.falErrorMessage(null, 503), "fal.ai returned an error (HTTP 503).");
  assert.equal(lib.falErrorMessage({ detail: [{ loc: ["x"] }] }, 422), "fal.ai returned an error (HTTP 422).");
  assert.equal(lib.falErrorMessage({ detail: "x".repeat(2000) }, 500).length, 500);
});
