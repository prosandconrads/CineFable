// Ask fal to cancel a queued or running job. Answers with { status } being one of
// CANCELLED (removed from the queue), CANCELLATION_REQUESTED (already running;
// it may still finish), ALREADY_COMPLETED or NOT_FOUND.
"use strict";

const {
  HttpError,
  route,
  json,
  readJsonBody,
  resolveKey,
  assertEndpoint,
  assertRequestId,
  requestUrl,
  falFetch,
  upstreamError,
} = require("./_lib.js");

const OUTCOMES = {
  200: "CANCELLED",
  202: "CANCELLATION_REQUESTED",
  400: "ALREADY_COMPLETED",
  404: "NOT_FOUND",
};

module.exports = route({
  POST: async (req, res) => {
    const { key, source } = resolveKey(req);
    const body = await readJsonBody(req);
    const endpoint = assertEndpoint(body.endpoint);
    const base = requestUrl(endpoint, assertRequestId(body.requestId));

    const { status, data } = await falFetch(`${base}/cancel`, key, { method: "PUT" });
    if (!Object.hasOwn(OUTCOMES, status)) throw upstreamError(status, data, source);
    // Only a confirmed queue removal is safe for the client to forget.
    if (status === 200 && data?.status !== "OK") {
      throw new HttpError(502, "fal.ai didn't confirm cancellation.", { code: "upstream_error" });
    }
    json(res, 200, { status: OUTCOMES[status] });
  },
});
