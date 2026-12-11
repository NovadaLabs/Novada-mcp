/**
 * stub-upstream-recording.mjs — preloaded (NODE_OPTIONS=--import) into the
 * claude-surface e2e child server. Every axios request the server makes is
 * appended as one JSON line to $UPSTREAM_LOG (url, User-Agent, proxy, agent
 * class) and answered from fixtures — nothing leaves the machine. Test support only.
 */
import axios from "axios";
import { appendFileSync } from "node:fs";

const LOG = process.env.UPSTREAM_LOG;
const WORDS = "Plain fixture article text for the reader test with enough words to count as real content here. ";
const PAGE = `<!doctype html><html><head><title>Fixture page</title></head><body><main><h1>Fixture page</h1><p>${WORDS.repeat(20)}</p></main></body></html>`;

function answer(url, auth) {
  // A key the wallet API rejects (F1 e2e): gateway verdict is cached valid, the wallet says 401.
  if (/\/v1\/wallet\//.test(url) && /surfaceRejectedKey/.test(auth)) return { status: 401, data: { code: 401, msg: "unauthorized" } };
  if (/\/v1\/wallet\/balance$/.test(url)) return { status: 200, data: { code: 0, msg: "ok", data: { balance: 12.5, currency: "$" } } };
  if (/\/v1\/wallet\/usage_record$/.test(url)) return { status: 200, data: { code: 0, msg: "ok", data: { count: 0, list: [] } } };
  if (/novada\.com/.test(url)) return { status: 200, data: { code: 0, data: {} } }; // key probe etc.
  if (url.startsWith("https://static.example.com/")) return { status: 200, data: PAGE, headers: { "content-type": "text/html" } };
  if (url.startsWith("https://denied.example.com/")) return { status: 403, data: "<html><body>Forbidden</body></html>", headers: { "content-type": "text/html" } };
  return { status: 404, data: "not found", headers: { "content-type": "text/html" } };
}

axios.defaults.adapter = async (config) => {
  const url = String(config.url);
  const h = config.headers;
  const ua = h && typeof h.get === "function" ? h.get("User-Agent") : h?.["User-Agent"];
  if (LOG) {
    appendFileSync(LOG, JSON.stringify({
      url,
      ua: ua ?? null,
      proxy: config.proxy === undefined ? null : config.proxy,
      httpsAgent: config.httpsAgent ? config.httpsAgent.constructor.name : null,
    }) + "\n");
  }
  const auth = String((h && typeof h.get === "function" ? h.get("Authorization") : h?.Authorization) ?? "");
  const a = answer(url, auth);
  const response = { status: a.status, statusText: String(a.status), headers: a.headers ?? { "content-type": "application/json" }, config, request: {}, data: a.data };
  const ok = config.validateStatus ? config.validateStatus(a.status) : a.status < 300;
  if (!ok) throw new axios.AxiosError(`Request failed with status code ${a.status}`, "ERR_BAD_RESPONSE", config, {}, response);
  return response;
};
