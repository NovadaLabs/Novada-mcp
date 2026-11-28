/**
 * stub-upstream-rejecting.mjs — like stub-upstream.mjs (preloaded via
 * NODE_OPTIONS=--import; nothing leaves the machine), except that a
 * credential containing "REJECT" is explicitly refused with business code
 * 11000 (the developer-api's "invalid key" answer → INVALID_API_KEY → cached
 * `valid:false` verdict). Every other key is accepted. Test support only.
 */
import axios from "axios";

function authHeader(config) {
  const h = config.headers;
  if (!h) return "";
  return String((typeof h.get === "function" ? h.get("Authorization") : undefined) ?? h.Authorization ?? h.authorization ?? "");
}

axios.defaults.adapter = async (config) => ({
  status: 200,
  statusText: "OK",
  headers: {},
  config,
  data: authHeader(config).includes("REJECT") ? { code: 11000, msg: "invalid api key (stub)" } : { code: 0, data: {} },
});
