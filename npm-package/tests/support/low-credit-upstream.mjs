/**
 * Preloaded (NODE_OPTIONS=--import) into the local server started by low-credit-notice-stdio.test.ts.
 * Answers the scraper API and the Capture balance with live shapes and synthetic values, and appends
 * the path of every request to $UPSTREAM_LOG. Any other host is refused, so nothing leaves the machine.
 */
import axios from "axios";
import { appendFileSync } from "node:fs";

axios.defaults.adapter = async (config) => {
  const { hostname, pathname } = new URL(String(config.url));
  appendFileSync(process.env.UPSTREAM_LOG, `${pathname}\n`);
  const reply = (data) => ({ status: 200, statusText: "OK", headers: { "content-type": "application/json" }, config, request: {}, data });
  if (pathname === "/v1/capture/get_balance") return reply({ code: 0, msg: "success", data: 6.4 });
  if (hostname === "scraper.novada.com") {
    const failed = String(config.data).includes("no-balance");
    if (failed) return reply({ code: 11004, msg: "Insufficient balance", data: null });
    const json = [{ spider_code: 200, rest: { organic_results: [{ title: "Example", url: "https://example.com/a", description: "Example text" }] } }];
    return reply({ code: 0, msg: "success", data: { code: 200, msg: "success", data: { json, task_id: "t1" } } });
  }
  throw new Error(`stub: ${hostname} refused`);
};
