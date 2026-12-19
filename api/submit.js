// Submit a generation job to the fal queue.
"use strict";

const {
  QUEUE_BASE,
  HttpError,
  route,
  json,
  readJsonBody,
  resolveKey,
  serverKeyMode,
  clientIp,
  createRateLimiter,
  enforceRateLimit,
  assertEndpoint,
  assertRequestId,
  validateInput,
  falFetch,
  upstreamError,
} = require("./_lib.js");

// Caps how fast one address can spend the shared key.
const sharedKeyLimiter = createRateLimiter({ limit: 30, windowMs: 10 * 60 * 1000 });

module.exports = route({
  POST: async (req, res) => {
    const { key, source } = resolveKey(req);
    if (source === "server" && serverKeyMode() === "password") {
      enforceRateLimit(sharedKeyLimiter, clientIp(req), "Too many generations in a short time. Try again in a few minutes.");
    }
    const body = await readJsonBody(req);
    const endpoint = assertEndpoint(body.endpoint);
    const input = validateInput(endpoint, body.input);

    const { status, data } = await falFetch(`${QUEUE_BASE}/${endpoint}`, key, {
      method: "POST",
      body: JSON.stringify(input),
    });
    if (status < 200 || status >= 300) throw upstreamError(status, data, source);

    let requestId;
    try {
      requestId = assertRequestId(data?.request_id);
    } catch {
      throw new HttpError(502, "fal.ai returned an unexpected response.", { code: "upstream_error" });
    }
    json(res, 200, { requestId });
  },
});
