"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { SERVER_KEY, USER_KEY, PASSWORD, configure, startServer, call, post, mockFal, signIn } = require("./helpers.js");

const IMAGE = "fal-ai/nano-banana-pro";
const EDIT = "fal-ai/nano-banana-pro/edit";
const REQUEST_ID = "764cabcf-b745-4b3e-ae38-1200304cf45b";
const SUBMIT_BODY = { endpoint: IMAGE, input: { prompt: "a neon street market", num_images: 1 } };

let server;
let fal;

test.beforeEach(async () => {
  configure({ serverKey: SERVER_KEY, appPassword: PASSWORD });
  server = await startServer();
  fal = mockFal(() => ({ status: 200, body: { request_id: REQUEST_ID } }));
});

test.afterEach(async () => {
  fal.restore();
  await server.close();
});

// ---------- who may use which key ----------

test("config reports the key mode without revealing the key", async () => {
  const res = await call(server.port, { path: "/api/config" });
  assert.equal(res.status, 200);
  assert.equal(res.json.serverKey, "password");
  assert.equal(res.json.authed, false);
  assert.ok(res.json.maxBodyBytes > 0);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.ok(!res.text.includes(SERVER_KEY));
});

test("an unprotected shared key is never used for anonymous visitors", async () => {
  configure({ serverKey: SERVER_KEY }); // public host, no password
  const res = await post(server.port, "/api/submit", SUBMIT_BODY);
  assert.equal(res.status, 401);
  assert.equal(res.json.code, "key_required");
  assert.equal(fal.calls.length, 0);
});

test("a password-protected shared key needs a session", async () => {
  const anonymous = await post(server.port, "/api/submit", SUBMIT_BODY);
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.json.code, "password_required");
  assert.equal(fal.calls.length, 0);

  const forged = await post(server.port, "/api/submit", SUBMIT_BODY, { Cookie: "cf_session=v1.99999999999999.AAAA" });
  assert.equal(forged.status, 401);
  assert.equal(fal.calls.length, 0);
});

test("signing in sets a locked-down cookie that unlocks the shared key", async () => {
  const wrong = await post(server.port, "/api/session", { password: "not the password" });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers["set-cookie"], undefined);

  const ok = await post(server.port, "/api/session", { password: PASSWORD });
  assert.equal(ok.status, 200);
  const cookie = ok.headers["set-cookie"][0];
  assert.match(cookie, /^cf_session=v1\./);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Path=\/api/);
  assert.ok(!ok.text.includes(PASSWORD));

  const session = cookie.split(";")[0];
  const config = await call(server.port, { path: "/api/config", headers: { Cookie: session } });
  assert.equal(config.json.authed, true);

  const submit = await post(server.port, "/api/submit", SUBMIT_BODY, { Cookie: session });
  assert.equal(submit.status, 200);
  assert.deepEqual(submit.json, { requestId: REQUEST_ID });
  assert.equal(fal.calls[0].headers.Authorization, `Key ${SERVER_KEY}`);
});

test("signing out clears the cookie", async () => {
  const res = await call(server.port, { method: "DELETE", path: "/api/session" });
  assert.equal(res.status, 200);
  assert.match(res.headers["set-cookie"][0], /^cf_session=;.*Max-Age=0/);
});

test("a visitor's own key is used instead of the shared key", async () => {
  const session = await signIn(server.port);
  const res = await post(server.port, "/api/submit", SUBMIT_BODY, { Cookie: session, "x-fal-key": USER_KEY });
  assert.equal(res.status, 200);
  assert.equal(fal.calls[0].headers.Authorization, `Key ${USER_KEY}`);
});

test("a malformed key header is refused", async () => {
  const res = await post(server.port, "/api/submit", SUBMIT_BODY, { "x-fal-key": "has spaces in it" });
  assert.equal(res.status, 400);
  assert.equal(fal.calls.length, 0);
});

test("a loopback dev server uses the key from .env directly", async () => {
  configure({ serverKey: SERVER_KEY, trustedLocal: true });
  const res = await post(server.port, "/api/submit", SUBMIT_BODY);
  assert.equal(res.status, 200);
  assert.equal(fal.calls[0].headers.Authorization, `Key ${SERVER_KEY}`);
});

// ---------- cross-site protection ----------

test("requests from other sites are refused", async () => {
  const session = await signIn(server.port);
  const crossSite = await post(server.port, "/api/submit", SUBMIT_BODY, { Cookie: session, "Sec-Fetch-Site": "cross-site" });
  assert.equal(crossSite.status, 403);

  const wrongOrigin = await post(server.port, "/api/submit", SUBMIT_BODY, { Cookie: session, Origin: "https://evil.example" });
  assert.equal(wrongOrigin.status, 403);

  const wrongScheme = await post(server.port, "/api/submit", SUBMIT_BODY, {
    Cookie: session,
    Origin: `https://localhost:${server.port}`,
    "X-Forwarded-Proto": "https",
  });
  assert.equal(wrongScheme.status, 403);

  const forwardedHost = await post(server.port, "/api/submit", SUBMIT_BODY, {
    Cookie: session,
    Origin: "http://other.example",
    "X-Forwarded-Host": "other.example",
  });
  assert.equal(forwardedHost.status, 403);

  // A "simple" form-style POST skips the browser's CORS preflight, so it must not be accepted.
  const formPost = await post(server.port, "/api/submit", JSON.stringify(SUBMIT_BODY), {
    Cookie: session,
    "Content-Type": "text/plain",
  });
  assert.equal(formPost.status, 415);

  assert.equal(fal.calls.length, 0);

  const sameOrigin = await post(server.port, "/api/submit", SUBMIT_BODY, {
    Cookie: session,
    Origin: `http://localhost:${server.port}`,
    "Sec-Fetch-Site": "same-origin",
  });
  assert.equal(sameOrigin.status, 200);
});

// ---------- submit ----------

test("submit forwards only validated input to the right endpoint", async () => {
  const input = {
    prompt: "make it night",
    image_urls: ["https://v3.fal.media/files/a.png"],
    aspect_ratio: "auto",
    seed: "",
  };
  const res = await post(server.port, "/api/submit", { endpoint: EDIT, input }, { "x-fal-key": USER_KEY });
  assert.equal(res.status, 200);
  assert.equal(fal.calls[0].url, `https://queue.fal.run/${EDIT}`);
  assert.equal(fal.calls[0].method, "POST");
  assert.deepEqual(JSON.parse(fal.calls[0].body), {
    prompt: "make it night",
    image_urls: ["https://v3.fal.media/files/a.png"],
    aspect_ratio: "auto",
  });
});

test("submit rejects bad requests before contacting fal", async () => {
  const headers = { "x-fal-key": USER_KEY };
  const cases = [
    { endpoint: "fal-ai/flux/dev", input: { prompt: "hello" } },
    { endpoint: IMAGE, input: { prompt: "hello", num_images: 400 } },
    { endpoint: IMAGE, input: { prompt: "hello", webhook_url: "https://evil.example" } },
    { endpoint: IMAGE },
  ];
  for (const body of cases) {
    const res = await post(server.port, "/api/submit", body, headers);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(typeof res.json.error, "string");
  }
  const notJson = await post(server.port, "/api/submit", "{nope", headers);
  assert.equal(notJson.status, 400);
  const notObject = await post(server.port, "/api/submit", "[1,2]", headers);
  assert.equal(notObject.status, 400);
  const wrongMethod = await call(server.port, { path: "/api/submit" });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.allow, "POST");
  assert.equal(fal.calls.length, 0);
});

test("a rejected key is reported without leaking fal's response for the shared key", async () => {
  fal.restore();
  fal = mockFal(() => ({ status: 401, body: { detail: "Invalid key id 1234" } }));

  const own = await post(server.port, "/api/submit", SUBMIT_BODY, { "x-fal-key": USER_KEY });
  assert.equal(own.status, 401);
  assert.equal(own.json.code, "key_rejected");

  const session = await signIn(server.port);
  const shared = await post(server.port, "/api/submit", SUBMIT_BODY, { Cookie: session });
  assert.equal(shared.status, 502);
  assert.equal(shared.json.code, "server_key_rejected");
  assert.ok(!shared.text.includes("1234"));
});

test("fal validation errors and outages become readable messages", async () => {
  fal.restore();
  fal = mockFal(() => ({ status: 422, body: { detail: [{ loc: ["body", "prompt"], msg: "prompt too short" }] } }));
  const invalid = await post(server.port, "/api/submit", SUBMIT_BODY, { "x-fal-key": USER_KEY });
  assert.equal(invalid.status, 422);
  assert.equal(invalid.json.error, "prompt too short");

  fal.restore();
  fal = mockFal(() => ({ status: 503, body: "<html>bad gateway</html>" }));
  const outage = await post(server.port, "/api/submit", SUBMIT_BODY, { "x-fal-key": USER_KEY });
  assert.equal(outage.status, 502);
  assert.ok(!outage.text.includes("<html>"));

  fal.restore();
  fal = mockFal(() => {
    throw new TypeError("fetch failed");
  });
  const down = await post(server.port, "/api/submit", SUBMIT_BODY, { "x-fal-key": USER_KEY });
  assert.equal(down.status, 502);
  assert.equal(down.json.code, "upstream_unreachable");
});

// ---------- poll ----------

function pollWith(statusResponse, resultResponse) {
  fal.restore();
  fal = mockFal(({ url }) => (url.endsWith("/status") ? statusResponse : resultResponse));
  return post(server.port, "/api/poll", { endpoint: EDIT, requestId: REQUEST_ID }, { "x-fal-key": USER_KEY });
}

test("poll reports queue position using the two-segment app path", async () => {
  const res = await pollWith({ status: 202, body: { status: "IN_QUEUE", queue_position: 3 } });
  assert.deepEqual(res.json, { status: "IN_QUEUE", queuePosition: 3 });
  assert.equal(fal.calls.length, 1);
  assert.equal(fal.calls[0].url, `https://queue.fal.run/fal-ai/nano-banana-pro/requests/${REQUEST_ID}/status`);

  const running = await pollWith({ status: 202, body: { status: "IN_PROGRESS", logs: [] } });
  assert.deepEqual(running.json, { status: "IN_PROGRESS" });
});

test("poll returns only safe media fields when a job completes", async () => {
  const res = await pollWith(
    { status: 200, body: { status: "COMPLETED" } },
    {
      status: 200,
      body: {
        images: [
          { url: "https://v3.fal.media/files/a.png", width: 1024, height: 576, content_type: "image/png", file_name: "a.png" },
          { url: "javascript:alert(1)" },
          { url: "http://insecure.example/b.png" },
        ],
        description: "ignored",
      },
    }
  );
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, {
    status: "COMPLETED",
    result: {
      images: [{ url: "https://v3.fal.media/files/a.png", width: 1024, height: 576, contentType: "image/png" }],
      video: null,
      seed: null,
    },
  });
});

test("poll turns failed jobs into FAILED with fal's reason", async () => {
  const validation = await pollWith(
    { status: 200, body: { status: "COMPLETED" } },
    { status: 422, body: { detail: [{ loc: ["body", "image_url"], msg: "Image too small" }] } }
  );
  assert.deepEqual(validation.json, { status: "FAILED", error: "Image too small" });

  const crashed = await pollWith(
    { status: 200, body: { status: "COMPLETED" } },
    { status: 500, body: { detail: "Runner disconnected", error_type: "runner_disconnected" } }
  );
  assert.deepEqual(crashed.json, { status: "FAILED", error: "Runner disconnected" });

  const flagged = await pollWith({ status: 200, body: { status: "COMPLETED", error: "Out of memory", error_type: "internal_error" } });
  assert.deepEqual(flagged.json, { status: "FAILED", error: "Out of memory" });
  assert.equal(fal.calls.length, 1, "no result fetch when the status already carries the error");

  const timeout = await pollWith(
    { status: 200, body: { status: "COMPLETED" } },
    { status: 504, body: { detail: "Request timed out", error_type: "request_timeout" } }
  );
  assert.deepEqual(timeout.json, { status: "FAILED", error: "Request timed out" });
});

test("poll keeps missing jobs available for a manual retry with the original account", async () => {
  const missing = { status: 404, body: { status: "NOT_FOUND" } };
  const statusMissing = await pollWith(missing);
  const resultMissing = await pollWith({ status: 200, body: { status: "COMPLETED" } }, missing);
  for (const res of [statusMissing, resultMissing]) {
    assert.equal(res.json.status, "UNAVAILABLE");
    assert.match(res.json.error, /original API key/);
    assert.match(res.json.error, /may have expired/);
  }
});

test("poll only reports cancellation when fal confirms it", async () => {
  const inStatus = await pollWith({ status: 200, body: {
    status: "COMPLETED", error: "Cancelled", error_type: "client_cancelled",
  } });
  assert.deepEqual(inStatus.json, { status: "CANCELLED" });
  assert.equal(fal.calls.length, 1);
  const completed = { status: 200, body: { status: "COMPLETED" } };
  const inResult = await pollWith(completed, { status: 499, body: { detail: "Cancelled", type: "client_cancelled" } });
  assert.deepEqual(inResult.json, { status: "CANCELLED" });
  const disconnected = await pollWith(completed, {
    status: 499, body: { detail: "Disconnected", error_type: "client_disconnected" },
  });
  assert.deepEqual(disconnected.json, { status: "FAILED", error: "Disconnected" });
});

test("unreadable results can be retried without submitting another job", async () => {
  const completed = { status: 200, body: { status: "COMPLETED" } };
  const replies = [
    ...[200, 499, 500, 504].map((status) => ({ status, body: "<html>Bad gateway</html>" })),
    { status: 200, body: { images: [] } },
    { status: 200, body: { video: { url: "https://v3.fal.media/files/wrong-kind.mp4" } } },
    { status: 500, body: { message: "Proxy unavailable" } },
    { status: 504, body: { detail: "Gateway timeout" } },
    { status: 200, body: { images: [{ url: "https://v3.fal.media/files/recovered.png" }] } },
  ];
  fal.restore();
  fal = mockFal(({ url }) => url.endsWith("/status") ? completed : replies.shift());
  const poll = () => post(server.port, "/api/poll", { endpoint: IMAGE, requestId: REQUEST_ID }, { "x-fal-key": USER_KEY });
  const attempts = replies.length - 1;
  for (let i = 0; i < attempts; i++) {
    const res = await poll();
    assert.equal(res.status, 502);
    assert.equal(res.json.code, "upstream_error");
    assert.doesNotMatch(res.text, /<html>/);
  }

  const recovered = await poll();
  assert.equal(recovered.json.status, "COMPLETED");
  assert.equal(recovered.json.result.images[0].url, "https://v3.fal.media/files/recovered.png");
  assert.ok(fal.calls.every(({ method, url }) => method === "GET" && url.includes(REQUEST_ID)));
});

test("poll treats a lagging result as still in progress, and outages as retryable", async () => {
  const lagging = await pollWith(
    { status: 200, body: { status: "COMPLETED" } },
    { status: 400, body: { detail: "Request is still in progress" } }
  );
  assert.deepEqual(lagging.json, { status: "IN_PROGRESS" });

  const outage = await pollWith({ status: 503, body: "upstream down" });
  assert.equal(outage.status, 502);

  const limited = await pollWith({ status: 429, body: { detail: "slow down" } });
  assert.equal(limited.status, 429);
});

test("poll validates its arguments", async () => {
  const headers = { "x-fal-key": USER_KEY };
  const badId = await post(server.port, "/api/poll", { endpoint: IMAGE, requestId: "../../x/requests/y" }, headers);
  assert.equal(badId.status, 400);
  const badEndpoint = await post(server.port, "/api/poll", { endpoint: "other/app", requestId: REQUEST_ID }, headers);
  assert.equal(badEndpoint.status, 400);
  assert.equal(fal.calls.length, 0);
});

// ---------- cancel ----------

test("cancel maps fal's outcomes", async () => {
  const outcomes = [
    [200, "CANCELLED"],
    [202, "CANCELLATION_REQUESTED"],
    [400, "ALREADY_COMPLETED"],
    [404, "NOT_FOUND"],
  ];
  for (const [status, expected] of outcomes) {
    fal.restore();
    fal = mockFal(() => ({ status, body: { status: status === 200 ? "OK" : expected } }));
    const res = await post(server.port, "/api/cancel", { endpoint: EDIT, requestId: REQUEST_ID }, { "x-fal-key": USER_KEY });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { status: expected });
    assert.equal(fal.calls[0].method, "PUT");
    assert.equal(fal.calls[0].url, `https://queue.fal.run/fal-ai/nano-banana-pro/requests/${REQUEST_ID}/cancel`);
  }
});

test("cancel never assumes a blank or malformed 200 response confirms removal", async () => {
  fal.restore();
  fal = mockFal(() => ({ status: 200, body: "<html>Bad gateway</html>" }));
  const res = await post(server.port, "/api/cancel", { endpoint: EDIT, requestId: REQUEST_ID }, { "x-fal-key": USER_KEY });
  assert.equal(res.status, 502);
  assert.equal(res.json.code, "upstream_error");
});

test("cancel needs a key like every other route", async () => {
  const res = await post(server.port, "/api/cancel", { endpoint: IMAGE, requestId: REQUEST_ID });
  assert.equal(res.status, 401);
  assert.equal(fal.calls.length, 0);
});
