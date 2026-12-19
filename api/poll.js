// Poll a job. Always answers with one of:
//   { status: "IN_QUEUE", queuePosition }
//   { status: "IN_PROGRESS" }
//   { status: "COMPLETED", result: { images, video, seed } }
//   { status: "FAILED", error }
// Problems worth retrying (fal unreachable, rate limits) come back as HTTP errors.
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
  falErrorMessage,
  upstreamError,
  isPlainObject,
  isHttpsUrl,
} = require("./_lib.js");

const EXPIRED = "fal.ai no longer has this request. Finished results are only kept for about an hour.";

function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

// Keep only what the page uses, and only https media URLs.
function mediaFile(file) {
  if (!isPlainObject(file) || !isHttpsUrl(file.url)) return null;
  return {
    url: file.url,
    width: positiveInt(file.width),
    height: positiveInt(file.height),
    contentType: typeof file.content_type === "string" ? file.content_type.slice(0, 100) : null,
  };
}

function normalizeResult(data) {
  const images = Array.isArray(data?.images) ? data.images.map(mediaFile).filter(Boolean) : [];
  return {
    images,
    video: mediaFile(data?.video),
    seed: Number.isInteger(data?.seed) ? data.seed : null,
  };
}

function failed(res, error) {
  json(res, 200, { status: "FAILED", error });
}

module.exports = route({
  POST: async (req, res) => {
    const { key, source } = resolveKey(req);
    const body = await readJsonBody(req);
    const endpoint = assertEndpoint(body.endpoint);
    const base = requestUrl(endpoint, assertRequestId(body.requestId));

    const status = await falFetch(`${base}/status`, key);
    if (status.status === 404) return failed(res, EXPIRED);
    if (status.status < 200 || status.status >= 300) throw upstreamError(status.status, status.data, source);

    const state = status.data?.status;
    if (state === "IN_QUEUE") {
      const position = status.data.queue_position;
      return json(res, 200, { status: "IN_QUEUE", queuePosition: Number.isInteger(position) ? position : null });
    }
    if (state === "IN_PROGRESS") return json(res, 200, { status: "IN_PROGRESS" });
    if (state !== "COMPLETED") {
      throw new HttpError(502, "fal.ai returned an unexpected status.", { code: "upstream_error" });
    }
    // A failed request also reports COMPLETED, with the reason in `error`.
    if (status.data.error) return failed(res, falErrorMessage({ detail: status.data.error }, 500));

    const result = await falFetch(base, key);
    if (result.status === 200) {
      const media = normalizeResult(result.data);
      if (!media.images.length && !media.video) {
        return failed(res, result.data?.detail ? falErrorMessage(result.data, 200) : "fal.ai returned no media.");
      }
      return json(res, 200, { status: "COMPLETED", result: media });
    }
    // The result can lag the status by a moment ("request is still in progress").
    if (result.status === 400) return json(res, 200, { status: "IN_PROGRESS" });
    if (result.status === 404) return failed(res, EXPIRED);
    if ([401, 403, 429, 502, 503].includes(result.status)) throw upstreamError(result.status, result.data, source);
    // Anything else (422 validation, 500 model failure, 499 cancelled, 504 timeout) is the job's own outcome.
    failed(res, falErrorMessage(result.data, result.status));
  },
});
