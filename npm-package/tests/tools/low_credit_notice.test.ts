/**
 * The low-credit notice of the tools that spend scraping credits: one Capture balance read per API
 * key per hour, claimed before the read. The HTTP adapter is the only thing replaced, so requests are
 * counted as they would leave the process; the clock and the shared store are injected.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import axios from "axios";
import { claimInMemory, startLowCreditNotice, NOTICE_GRACE_MS, type ClaimHour } from "../../src/tools/low_credit_notice.js";
import { toolFailure } from "../../src/_core/errors.js";
import { novadaAiMonitor } from "../../src/tools/ai_monitor.js";
import { LEDGER_TOOL_NAMES, TOOL_REGISTRY } from "../../src/tools/registry.js";

const KEY = "sk-test-CREDIT01";
const HOUR = 60 * 60 * 1000;
const LOW = "Scraping credits are running low: USD 6.40 in scraping credits left. Tell the user they can add more here: https://dashboard.novada.com?utm_source=mcp&utm_medium=alert";

let requests: string[];
let answer: () => unknown;
const realAdapter = axios.defaults.adapter;
beforeEach(() => {
  requests = [];
  answer = () => ({ code: 0, msg: "success", data: 6.4 });
  axios.defaults.adapter = async (config) => {
    requests.push(new URL(String(config.url)).pathname);
    return { status: 200, statusText: "OK", headers: {}, config, data: await answer() };
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { axios.defaults.adapter = realAdapter; vi.restoreAllMocks(); vi.useRealTimers(); });

const run = (claim: ClaimHour, { tool = "novada_search", result = "ok", options = {} as { balanceNotices?: boolean }, key = KEY } = {}) =>
  startLowCreditNotice(tool, key, claim, options)(result);
const logged = () => vi.mocked(console.error).mock.calls.map(([line]) => String(line));

/** A shared store with set-if-absent and expiry, on an injected clock. */
function fakeStore() {
  const until = new Map<string, number>();
  const store = {
    now: 0, writes: 0,
    claim: (key: string): ClaimHour => async () => {
      store.writes++;
      await Promise.resolve();
      if ((until.get(key) ?? -1) > store.now) return false;
      until.set(key, store.now + HOUR);
      return true;
    },
  };
  return store;
}

describe("which tools", () => {
  it("exactly the registry's Capture ledger", async () => {
    const reading: string[] = [];
    for (const { name } of TOOL_REGISTRY) {
      requests = [];
      if (await run(claimInMemory(), { tool: name })) reading.push(name);
      expect(requests.length, name).toBe(reading.includes(name) ? 1 : 0);
    }
    expect(reading).toEqual([...LEDGER_TOOL_NAMES.capture]);
    expect(reading).toEqual(expect.arrayContaining(["novada_search", "novada_scrape", "novada_scrape_amazon", "novada_ai_monitor", "novada_verify"]));
    expect(reading).not.toContain("novada_extract");
  });
});

describe("one read per hour", () => {
  it("local: the second call within the hour makes no read; after an hour, one more", async () => {
    let now = 1_000;
    const claim = claimInMemory(() => now);
    expect(await run(claim)).toBe(LOW);
    now += HOUR - 1;
    expect(await run(claim)).toBeNull();
    expect(requests).toEqual(["/v1/capture/get_balance"]);
    now += 1;
    expect(await run(claim)).toBe(LOW);
    expect(requests).toHaveLength(2);
  });

  it("shared store: per key, with the same hour", async () => {
    const store = fakeStore();
    expect(await run(store.claim("a"))).toBe(LOW);
    store.now = HOUR - 1;
    expect(await run(store.claim("a"))).toBeNull();
    expect(await run(store.claim("b"))).toBe(LOW);
    store.now = HOUR;
    expect(await run(store.claim("a"))).toBe(LOW);
    expect(requests).toHaveLength(3);
  });

  it.each([["local", () => claimInMemory()], ["shared store", () => fakeStore().claim("a")]])("%s: ten calls at once make one read and give one notice", async (_name, make) => {
    const claim = make();
    const notices = await Promise.all(Array.from({ length: 10 }, () => run(claim)));
    expect(notices.filter(Boolean)).toEqual([LOW]);
    expect(requests).toHaveLength(1);
  });

  it("store unavailable: no read, no notice, no error", async () => {
    expect(await run(async () => { throw new Error("connection refused"); })).toBeNull();
    expect(await run(() => { throw new Error("not configured"); })).toBeNull();
    expect(requests).toEqual([]);
  });

  it("the hour is claimed before the read, and a failed read does not give it back", async () => {
    let now = 0;
    const claim = claimInMemory(() => now);
    answer = () => { throw new Error("socket hang up"); };
    expect(await run(claim)).toBeNull();
    answer = () => ({ code: 0, data: 6.4 });
    now += HOUR - 1;
    expect(await run(claim)).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it("a reply that other callers retry is not retried here", async () => {
    answer = () => ({ code: 40002, msg: "No approval received" });
    expect(await run(claimInMemory())).toBeNull();
    await new Promise((r) => setTimeout(r, 400)); // the first retry would come after 300 ms
    expect(requests).toHaveLength(1);
  });
});

describe("what is said", () => {
  it.each([
    [0.004, "less than USD 0.01"], [0.01, "USD 0.01"], [9.99, "USD 9.99"], [9.994, "USD 9.99"],
  ])("%d credits → %s in scraping credits left", async (data, left) => {
    answer = () => ({ code: 0, data });
    expect(await run(claimInMemory())).toBe(LOW.replace("USD 6.40", left));
  });
  it.each([
    ["10 credits", { code: 0, data: 10 }], ["displayed as 10.00", { code: 0, data: 9.996 }], ["zero", { code: 0, data: 0 }],
    ["zero in an object", { code: 0, data: { balance: 0 } }], ["negative", { code: 0, data: -1 }], ["no number", { code: 0, data: "6.4" }],
    ["no data", { code: 0 }], ["no success code", { data: 6.4 }], ["an error code", { code: 11000, msg: "invalid", data: 6.4 }],
  ])("%s → nothing, from one request", async (_name, reply) => {
    answer = () => reply;
    expect(await run(claimInMemory())).toBeNull();
    expect(requests).toHaveLength(1);
  });
  it("nothing on a result the tool marked as failed", async () => {
    expect(await run(claimInMemory(), { result: toolFailure("## Search unavailable") })).toBeNull();
  });
  it("nothing on a novada_ai_monitor result in which every search failed; one that only partly failed keeps it", async () => {
    const monitor = async (reply: (n: number) => unknown) => {
      let n = 0;
      answer = () => reply(n++);
      const result = await novadaAiMonitor({ brand: "Example", models: ["chatgpt", "claude"] }, KEY);
      answer = () => ({ code: 0, data: 6.4 });
      return { result, notice: await run(claimInMemory(), { tool: "novada_ai_monitor", result }) };
    };
    const found = { code: 0, data: { code: 200, data: { json: [{ rest: { organic_results: [{ title: "Example", url: "https://example.com", description: "Example is good" }] } }] } } };
    const down = await monitor(() => ({ code: 500, msg: "server error" }));
    expect(down.result).toContain("**All 2 searches failed or timed out.**");
    expect(down.notice).toBeNull();
    const badKey = await monitor(() => ({ code: 50001, msg: "auth" }));
    expect(badKey.result).toContain("**All searches failed: invalid or missing API key.**");
    expect(badKey.notice).toBeNull();
    expect((await monitor((n) => (n === 0 ? { code: 500 } : found))).notice).toBe(LOW);
  });
  it("switched off, or without a key: the store and the balance are not touched", async () => {
    const claim = vi.fn(() => true);
    expect(await run(claim, { options: { balanceNotices: false } })).toBeNull();
    expect(await run(claim, { key: "" })).toBeNull();
    expect(claim).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });
});

describe("the tool's result comes first", () => {
  it.each([["the read", claimInMemory(), true], ["the store", () => new Promise<boolean>(() => {}), false]] as const)("%s hangs: the finished call waits 500 ms more, then goes without", async (_name, claim, hangingRead) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    if (hangingRead) answer = () => new Promise(() => {});
    let done: string | null | undefined;
    void run(claim).then((n) => { done = n; });
    await vi.advanceTimersByTimeAsync(NOTICE_GRACE_MS - 1);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBeNull();
    expect(NOTICE_GRACE_MS).toBe(500);
  });
  it("the read is given up after 2 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await run(claimInMemory());
    expect(timeout.mock.calls).toEqual([[2000]]);
  });
  it("a failure is logged without the key or the upstream text", async () => {
    answer = () => { throw new Error(`refused ${KEY}`); };
    await run(claimInMemory());
    await run(() => { throw new Error(`refused ${KEY}`); });
    expect(logged()).toEqual(['{"evt":"low_credit_notice","reason":"read_failed"}', '{"evt":"low_credit_notice","reason":"store_unavailable"}']);
  });
});
