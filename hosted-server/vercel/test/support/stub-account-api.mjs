/**
 * stub-account-api.mjs — preloaded (NODE_OPTIONS=--import) into the lane-A e2e child
 * server. Two jobs:
 *   1. imports net-guard.mjs first, so nothing can leave the machine even if a code
 *      path bypasses axios (fetch / raw https are refused at net.Socket#connect);
 *   2. answers the Novada account API (axios — validateToken's POST /v1/wallet/balance
 *      key probe) locally and appends ONE JSON line per call to $ACCOUNT_API_LOG, so a
 *      test can assert the account API was — or was NOT — consulted for a given request.
 *      The logged line carries the url and a sha256 PREFIX of the presented key only,
 *      never the key itself.
 * A presented key containing "REJECT" is refused with business code 11000 (the
 * developer-api's "invalid key" answer → INVALID_API_KEY); every other key is accepted.
 * Any axios request to a non-Novada host is refused like net-guard does. Test support only.
 */
import "./net-guard.mjs";
import axios from "axios";
import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";

const LOG = process.env.ACCOUNT_API_LOG;

function authHeader(config) {
  const h = config.headers;
  if (!h) return "";
  return String((typeof h.get === "function" ? h.get("Authorization") : undefined) ?? h.Authorization ?? h.authorization ?? "");
}

axios.defaults.adapter = async (config) => {
  const url = String(config.url ?? "");
  let host = "";
  try { host = new URL(url).hostname; } catch { /* relative → treated as non-Novada */ }
  if (!/(^|\.)novada\.com$/.test(host)) {
    throw new Error(`NET_GUARD: axios request to ${host || url} refused — tests run offline`);
  }
  const auth = authHeader(config);
  const key = auth.replace(/^Bearer\s+/i, "");
  if (LOG) {
    appendFileSync(LOG, JSON.stringify({ url, keySha12: createHash("sha256").update(key).digest("hex").slice(0, 12) }) + "\n");
  }
  return {
    status: 200,
    statusText: "OK",
    headers: {},
    config,
    data: key.includes("REJECT") ? { code: 11000, msg: "invalid api key (stub)" } : { code: 0, data: {} },
  };
};
