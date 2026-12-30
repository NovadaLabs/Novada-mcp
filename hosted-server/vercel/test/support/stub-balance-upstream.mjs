/**
 * stub-balance-upstream.mjs — preloaded (NODE_OPTIONS=--import) into the balance-notice e2e
 * child server. Answers the Novada account API from the scenario named in the file
 * $BALANCE_SCENARIO_FILE (re-read on every request, so one server serves every scenario) and
 * appends one line per upstream request to $UPSTREAM_LOG: "<path> <status filter if any>".
 * The scraper API answers with one inline record, or "Insufficient balance" when the request mentions
 * "no-balance", a server error when it mentions "search-down", or a code no table knows for "unknown-code". Web
 * Unblocker (page render) refuses for the balance when the page URL contains "no-balance". Page fetches
 * themselves are answered with 403. Nothing leaves the machine: any other host is refused. Shapes are the live API's, values are
 * synthetic. The clock is FROZEN at BALANCE_NOW so two captures can be compared byte for byte.
 * Test support only.
 */
import axios from "axios";
import { appendFileSync, readFileSync } from "node:fs";
import { BALANCE_NOW_ISO, DECIMAL_SCENARIOS, SCENARIOS } from "./balance-scenarios.mjs";

const RealDate = Date;
const FROZEN = RealDate.parse(BALANCE_NOW_ISO);
globalThis.Date = class extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(FROZEN);
    else super(...args);
  }
  static now() {
    return FROZEN;
  }
};

const LOG = process.env.UPSTREAM_LOG;
const scenario = () => { const name = readFileSync(process.env.BALANCE_SCENARIO_FILE, "utf8").trim(); return SCENARIOS[name] ?? DECIMAL_SCENARIOS[name]; };
const log = (line) => { if (LOG) appendFileSync(LOG, `${line}\n`); };
/** Start times of first Capture reads whose re-read (400 ms later) has not arrived yet. */
const awaitingReread = [];

const ok = (data) => ({ status: 200, data: { code: 0, msg: "success", data } });
const STATIC_STATUS_RE = /name="status"\r\n\r\n([^\r]*)/;

/** Used traffic per day, in MB as the tool reads it (the live unit is not confirmed). */
const TRAFFIC_MB = { "/v1/residential_flow/consume_log": [2000, 500], "/v1/isp_flow/consume_log": [1010], "/v1/dc_flow/consume_log": [100], "/v1/mobile_flow/mobile_flow_use": [3000] };
/** Used and allowed traffic per sub-account, in bytes. */
const SUB_ACCOUNTS = [
  { account: "example_sub_1", password: "example_pass", status: 1, consumed_residential_flow: 2.4e9, limit_residential_flow: 10e9, consumed_isp_flow: 5e8 },
  { account: "example_sub_2", password: "example_pass", status: -3, remark: "example", consumed_dc_flow: 25e6 },
];

function answer(path, body) {
  const s = scenario();
  if (path === "/v1/capture/get_balance") {
    if (s.capture === "error") return { status: 503, data: {} };
    if (s.capture !== 0) return ok(s.capture);
    // The guard re-reads a 0 after 400 ms; a read that arrives sooner is another first read
    // (novada_account's summary reads the plans twice in parallel).
    const reread = awaitingReread.length > 0 && performance.now() - awaitingReread[0] > 380;
    if (reread) awaitingReread.shift();
    else awaitingReread.push(performance.now());
    return reread && s.captureReread === "fail" ? { status: 503, data: {} } : ok(0);
  }
  if (path === "/v1/capture/logs") {
    return s.captureLogs === "fail" ? { status: 503, data: {} } : ok({ list: s.captureLogs ?? [] });
  }
  if (path === "/v1/wallet/balance") return ok({ balance: s.wallet });
  if (path === "/v1/static_house/list") {
    const status = STATIC_STATUS_RE.exec(body)?.[1];
    return ok(status === "1" ? { list: s.static, page: 1, limit: 200, total: s.static.length } : { list: null, page: 1, limit: 1, total: 0 });
  }
  if (TRAFFIC_MB[path]) return ok({ list: TRAFFIC_MB[path].map((traffic_mb, i) => ({ day: `2026-06-0${i + 1}`, traffic_mb })) });
  if (path === "/v1/proxy_account/list") return ok({ list: SUB_ACCOUNTS, total: SUB_ACCOUNTS.length });
  const flow = { "/v1/residential_flow/balance": "residential", "/v1/isp_flow/balance": "isp", "/v1/dc_flow/balance": "datacenter", "/v1/mobile_flow/mobile_flow_balance": "mobile" }[path];
  if (flow) {
    const v = s[flow];
    if (v === "not_provisioned") return { status: 200, data: { code: 11009, msg: "Failed to obtain user information" } };
    if (v === "error") return { status: 503, data: {} };
    return ok(v);
  }
  return ok({ list: [] });
}

function scrape(body) {
  if (body.includes("no-balance")) return { status: 200, data: { code: 11004, msg: "Insufficient balance", data: null } };
  if (body.includes("search-down")) return { status: 200, data: { code: 500, msg: "server error", data: null } };
  if (body.includes("unknown-code")) return { status: 200, data: { code: 99999, msg: "something new", data: null } };
  const json = [{ spider_code: 200, rest: { organic_results: [{ title: "Example", url: "https://example.com/a", description: "Example text" }] } }];
  return ok({ code: 200, msg: "success", data: { json, task_id: "t1" } });
}

axios.defaults.adapter = async (config) => {
  const url = new URL(String(config.url));
  if (url.hostname === "blocked.example.com") return Promise.reject(new axios.AxiosError("Request failed with status code 403", "ERR_BAD_REQUEST", config, {}, { status: 403, statusText: "", headers: {}, config, data: "Forbidden" }));
  if (!/(^|\.)novada\.com$/.test(url.hostname)) throw new Error(`stub: ${url.hostname} refused — tests run offline`);
  const body = config.data ? Buffer.from(config.data).toString("utf8") : "";
  const status = url.pathname === "/v1/static_house/list" ? ` status=${STATIC_STATUS_RE.exec(body)?.[1]}` : "";
  log(url.pathname + status);
  const a = ["scraper.novada.com", "webunlocker.novada.com"].includes(url.hostname) ? scrape(body) : answer(url.pathname, body);
  return { status: a.status, statusText: String(a.status), headers: { "content-type": "application/json" }, config, request: {}, data: a.data };
};

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return realFetch(input, init);
  log(`fetch ${url.pathname}`);
  return new Response(JSON.stringify({ code: 0, msg: "success", data: { list: [{ account: "example_user", password: "example_pass" }] } }), { status: 200, headers: { "content-type": "application/json" } });
};
