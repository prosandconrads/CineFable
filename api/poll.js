// Poll a job. Always answers with one of:
//   { status: "IN_QUEUE", queuePosition }
//   { status: "IN_PROGRESS" }
//   { status: "COMPLETED", result: { images, video, seed } }
//   { status: "CANCELLED" }
//   { status: "UNAVAILABLE", error } (retain the request for a manual retry)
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

function unavailable(res) {
  // 404 may mean that the active fal account changed, not that a job failed.
  json(res, 200, {
    status: "UNAVAILABLE",
    error: "fal.ai couldn't find this job. Check the original API key or shared access and retry. The queue result may have expired.",
  });
}

function unexpectedResult() {
  return new HttpError(502, "Couldn't read the job result from fal.ai.", { code: "upstream_error" });
}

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
    if (status.status === 404) return unavailable(res);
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
    if (status.data.error_type === "client_cancelled") return json(res, 200, { status: "CANCELLED" });
    if (typeof status.data.error === "string" && status.data.error.trim()) {
      return failed(res, falErrorMessage({ detail: status.data.error }, 500));
    }

    const { status: code, data } = await falFetch(base, key);
    if (code === 404) return unavailable(res);
    if ([401, 403, 429, 502, 503].includes(code)) throw upstreamError(code, data, source);
    // HTML, empty replies and unexpected JSON may be transient gateway errors.
    // A terminal failure here would make the browser discard the request ID.
    if (!isPlainObject(data)) throw unexpectedResult();
    if (code === 200) {
      const media = normalizeResult(data);
      const expected = endpoint === "alibaba/happy-horse/image-to-video" ? media.video : media.images.length;
      if (!expected) throw unexpectedResult();
      return json(res, 200, { status: "COMPLETED", result: media });
    }
    // The result can lag the status by a moment ("request is still in progress").
    if (code === 400 && typeof data.detail === "string" && /still in progress/i.test(data.detail)) {
      return json(res, 200, { status: "IN_PROGRESS" });
    }
    const errorType = data.error_type || data.type;
    if (code === 499 && errorType === "client_cancelled") return json(res, 200, { status: "CANCELLED" });
    const validationError = code === 422 && Array.isArray(data.detail) &&
      data.detail.some((entry) => typeof entry?.msg === "string" && entry.msg.trim());
    const requestError = [499, 500, 504].includes(code) && typeof errorType === "string" && errorType.trim();
    const hasMessage = typeof data.detail === "string" && data.detail.trim();
    if (validationError || (hasMessage && (code === 422 || requestError))) return failed(res, falErrorMessage(data, code));
    throw unexpectedResult();
  },
});
