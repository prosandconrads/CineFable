const { json, route, SERVER_KEY } = require("./_lib.js");

module.exports = route("GET", false, (req, res) => {
  json(res, 200, { hasServerKey: !!SERVER_KEY });
});
