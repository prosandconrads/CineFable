// Submit a generation job to the fal queue.
const { QUEUE_BASE, ALLOWED_ENDPOINTS, json, readJsonBody, falKey, falFetch, route } = require("./_lib.js");

module.exports = route("POST", true, async (req, res) => {
  const { endpoint, input } = await readJsonBody(req);
  if (!ALLOWED_ENDPOINTS.test(endpoint)) {
    return json(res, 400, { error: `Endpoint not allowed: ${endpoint}` });
  }
  const { status, data } = await falFetch(`${QUEUE_BASE}/${endpoint}`, falKey(req), {
    method: "POST",
    body: JSON.stringify(input),
  });
  json(res, status, data);
});
