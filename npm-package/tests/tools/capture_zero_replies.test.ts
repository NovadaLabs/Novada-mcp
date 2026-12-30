/**
 * Which replies of the two verification calls confirm a Capture balance of 0. Mocked at axios, below
 * developer_api.js, because the reply envelope (result code, `data: null`) decides here.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import axios from "axios";
import { novadaPlanBalanceAll } from "../../src/tools/plan_balance_all.js";

const post = vi.spyOn(axios, "post");
const EMPTY = { code: 0, msg: "success", data: { list: [], total: 0 } };
const ZERO = { code: 0, msg: "success", data: 0 };

/** First read 0; then `reread` and `logs` answer the two checks. */
async function verdict(reread: unknown, logs: unknown): Promise<string> {
  let reads = 0;
  post.mockImplementation(async (url) => ({ status: 200, data: String(url).endsWith("/capture/logs") ? logs : reads++ === 0 ? ZERO : reread }));
  const raw = await novadaPlanBalanceAll({ products: ["capture"] }, "sk-test-REPLY001");
  const { capture } = (JSON.parse(raw) as { per_product: Record<string, { exhausted?: boolean; balance_unverified?: boolean }> }).per_product;
  expect(post).toHaveBeenCalledTimes(3);
  return capture.balance_unverified ? "unverified" : capture.exhausted ? "confirmed" : "funded";
}

beforeEach(() => post.mockReset());

describe("activity check", () => {
  it.each([
    ["{}", {}, "unverified"],
    ["data: null without a code", { data: null }, "unverified"],
    ["a message without a code", { message: "service busy" }, "unverified"],
    ["an empty list without a code", { data: { list: [], total: 0 } }, "unverified"],
    ["an error code", { code: 10000, msg: "error", data: { list: [] } }, "unverified"],
    ["success, data: null", { code: 0, data: null }, "unverified"],
    ["success, no list field", { code: 0, data: { total: 0 } }, "unverified"],
    ["success, list is not a list", { code: 0, data: { list: "busy" } }, "unverified"],
    ["success, list: null, total 3", { code: 0, data: { list: null, total: 3 } }, "unverified"],
    ["success, list: [], total 3", { code: 0, data: { list: [], total: 3 } }, "unverified"],
    ["success, one capture", { code: 0, data: { list: [{ task_id: "t1" }], total: 1 } }, "unverified"],
    ["success, list: null, total 0", { code: 0, data: { list: null, total: 0 } }, "confirmed"],
    ["success, list: []", { code: 0, data: { list: [] } }, "confirmed"],
  ])("%s → %s", async (_name, logs, expected) => expect(await verdict(ZERO, logs)).toBe(expected));
});

describe("re-read", () => {
  it.each([
    ["a 0 without a code", { data: 0 }, "unverified"],
    ["success, data: null", { code: 0, data: null }, "unverified"],
    ["success, 0", ZERO, "confirmed"],
    ["success, 12.5", { code: 0, data: 12.5 }, "funded"],
  ])("%s → %s", async (_name, reread, expected) => {
    post.mockReset();
    let reads = 0;
    post.mockImplementation(async (url) => ({ status: 200, data: String(url).endsWith("/capture/logs") ? EMPTY : reads++ === 0 ? ZERO : reread }));
    const raw = await novadaPlanBalanceAll({ products: ["capture"] }, "sk-test-REPLY001");
    const { capture } = (JSON.parse(raw) as { per_product: Record<string, { exhausted?: boolean; balance_unverified?: boolean }> }).per_product;
    expect(capture.balance_unverified ? "unverified" : capture.exhausted ? "confirmed" : "funded").toBe(expected);
  });
});
