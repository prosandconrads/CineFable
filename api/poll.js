// Poll a job: returns { status, ... } and includes the result when completed.
const { QUEUE_BASE, ALLOWED_ENDPOINTS, json, readJsonBody, falKey, falFetch, appBase, route } = require("./_lib.js");

module.exports = route("POST", true, async (req, res) => {
  const { endpoint, requestId } = await readJsonBody(req);
  if (!ALLOWED_ENDPOINTS.test(endpoint)) {
    return json(res, 400, { error: `Endpoint not allowed: ${endpoint}` });
  }
  const key = falKey(req);
  const base = `${QUEUE_BASE}/${appBase(endpoint)}/requests/${encodeURIComponent(requestId)}`;
  const statusResp = await falFetch(`${base}/status`, key);
  if (statusResp.status !== 200) return json(res, statusResp.status, statusResp.data);
  if (statusResp.data.status === "COMPLETED") {
    const resultResp = await falFetch(base, key);
    return json(res, resultResp.status, { status: "COMPLETED", result: resultResp.data });
  }
  json(res, 200, statusResp.data);
});
