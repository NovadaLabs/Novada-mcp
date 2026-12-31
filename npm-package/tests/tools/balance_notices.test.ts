/**
 * Low / expiring / used-up balance notices: the rule table at its boundaries, and each tool that
 * shows them. Only the network edge (developer_api.js) is mocked; balances have the live API's
 * shapes (bytes + unix seconds; a bare number for Capture) with synthetic values. The date is
 * fixed; timers stay real because the Capture guard waits 400 ms between two reads.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/_core/developer_api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/_core/developer_api.js")>()),
  devApiParallel: vi.fn(),
  devApiPost: vi.fn(),
}));
vi.mock("../../src/tools/proxy_verify.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/proxy_verify.js")>()),
  verifyProxyExit: vi.fn(),
}));

import { devApiParallel, devApiPost } from "../../src/_core/developer_api.js";
import { deriveBalanceNotices, hasBalanceReading, parseCaptureBalance, trafficToHuman } from "../../src/tools/balance_notices.js";
import { novadaAccount, validateAccountParams } from "../../src/tools/account.js";
import { novadaSetup } from "../../src/tools/setup.js";
import { novadaProxy } from "../../src/tools/proxy.js";
import { verifyProxyExit } from "../../src/tools/proxy_verify.js";
import { dispatch } from "../../src/core.js";

const NOW = Date.parse("2026-06-10T12:00:00Z");
const NOW_S = NOW / 1000;
const HOUR = 3600;
const GB = 1e9; // decimal, as plans are sold
const URL = "https://dashboard.novada.com?utm_source=mcp&utm_medium=alert";
const FAR = NOW_S + 90 * 24 * HOUR;

const ok = (balance: unknown, extra: Record<string, unknown> = {}) => ({ status: "ok", balance, ...extra });
const plans = (perProduct: Record<string, unknown>) => deriveBalanceNotices({ perProduct }, NOW);
const kinds = (perProduct: Record<string, unknown>) => plans(perProduct).map((n) => `${n.product}:${n.kind}`);
const ip = (expire_time: unknown, auto_renew: unknown) => ({ ip: "192.0.2.1", status: 1, expire_time, auto_renew });
const staticIps = (list: unknown[], total = list.length) => ok({ billing_model: "per_ip_lifecycle", active_ip_count: total, raw: { list, total } });

const TRAFFIC = [
  ["residential", "Residential proxy traffic", "Residential"],
  ["isp", "Rotating ISP proxy traffic", "Rotating ISP"],
  ["datacenter", "Rotating datacenter proxy traffic", "Rotating datacenter"],
] as const;

describe.each(TRAFFIC)("%s", (product, label, plan) => {
  it.each([
    [0, "used_up"], [1, "low"], [3 * GB, null], [3 * GB + 1, null],
    // decided on the amount as displayed: 2.9 GB is low, 3.0 GB is not
    [Math.floor(2.949 * GB), "low"], [2.95 * GB - 1, "low"], [2.95 * GB, null], [3 * GB - 1, null],
  ])("%d bytes, far expiry → %s", (bytes, kind) => {
    expect(kinds({ [product]: ok({ balance: bytes, expire_time: FAR }) })).toEqual(kind ? [`${product}:${kind}`] : []);
  });

  it.each([
    [NOW_S - 1, null], [NOW_S, null], [NOW_S + 1, "expiring"], [NOW_S + 72 * HOUR, "expiring"], [NOW_S + 72 * HOUR + 1, null],
  ])("20 GB, expiry %d → %s", (expire_time, kind) => {
    expect(kinds({ [product]: ok({ balance: 20 * GB, expire_time }) })).toEqual(kind ? [`${product}:${kind}`] : []);
  });

  it("an expired plan gets no notice, whatever is left on it", () => {
    for (const balance of [0, GB]) expect(kinds({ [product]: ok({ balance, expire_time: NOW_S - 1 }) })).toEqual([]);
    expect(kinds({ [product]: ok({ balance: GB, expire_time: FAR }, { expired: true }) })).toEqual([]);
  });

  it("the texts, one notice per plan", () => {
    const [low] = plans({ [product]: ok({ balance: 1.5 * GB, expire_time: FAR }) });
    expect(low).toEqual({
      product, kind: "low", remaining: 1.5, unit: "GB", expires_at: "2026-09-08", url: URL,
      message: `${label} is running low: 1.5 GB left. Tell the user they can add more here: ${URL}`,
    });
    const both = plans({ [product]: ok({ balance: GB / 2, expire_time: NOW_S + 30 * HOUR }) });
    expect(both.map((n) => [n.kind, n.message])).toEqual([["low_and_expiring",
      `${label} is running low (500.0 MB left) and the plan expires on 2026-06-11 UTC (in about 30 hours). Tell the user the unused traffic is kept: it carries over when they buy a new ${plan} plan here: ${URL}`]]);
    expect(plans({ [product]: ok({ balance: 20 * GB, expire_time: NOW_S + 60 * HOUR }) })[0].message)
      .toBe(`The ${label} plan expires on 2026-06-13 UTC (in about 2 days) with 20.0 GB unused. Tell the user the unused traffic is kept: it carries over when they buy a new ${plan} plan here: ${URL}`);
    // the smallest amount is still something to carry over
    expect(plans({ [product]: ok({ balance: 1, expire_time: NOW_S + 60 * HOUR }) })[0].message)
      .toBe(`${label} is running low (less than 0.1 MB left) and the plan expires on 2026-06-13 UTC (in about 2 days). Tell the user the unused traffic is kept: it carries over when they buy a new ${plan} plan here: ${URL}`);
    // amount not known: nothing is said about unused traffic
    for (const raw of [{}, { balance: null }, { balance: "5" }]) {
      expect(plans({ [product]: ok({ ...raw, expire_time: NOW_S + 60 * HOUR }) }).map((n) => [n.kind, n.message])).toEqual([["expiring",
        `The ${label} plan expires on 2026-06-13 UTC (in about 2 days). Tell the user they can renew it here: ${URL}`]]);
    }
    // used up and about to expire: still one notice
    expect(plans({ [product]: ok({ balance: 0, expire_time: NOW_S + HOUR }) }).map((n) => n.message))
      .toEqual([`${label} is used up. Tell the user they can add more here: ${URL}`]);
  });
});

it.each([[1, "1 hour"], [HOUR, "1 hour"], [2 * HOUR, "2 hours"], [48 * HOUR - 1, "47 hours"], [48 * HOUR, "2 days"], [72 * HOUR, "3 days"]])(
  "%d seconds left → in about %s", (seconds, text) => {
    expect(plans({ isp: ok({ balance: 20 * GB, expire_time: NOW_S + seconds }) })[0].message).toContain(`(in about ${text})`);
  });

describe("scraping credits", () => {
  const RULES = [[0, "used_up"], [0.01, "low"], [9.99, "low"], [9.994, "low"], [9.996, null], [10, null], [10.01, null]] as const;
  it.each(RULES)("%d credits → %s", (n, kind) => {
    expect(kinds({ capture: ok(n) })).toEqual(kind ? [`capture:${kind}`] : []);
  });
  it("the texts", () => {
    expect(plans({ capture: ok(6.4) })).toEqual([{ product: "capture", kind: "low", remaining: 6.4, unit: "credits", url: URL,
      message: `Scraping credits are running low: USD 6.40 in scraping credits left. Tell the user they can add more here: ${URL}` }]);
    expect(plans({ capture: ok(0) })[0].message).toBe(`Scraping credits are used up. Tell the user they can add more here: ${URL}`);
  });
  it("a positive amount is never shown as zero", () => {
    const left = (n: { message: string }) => n.message.match(/running low: (.*) left\./)?.[1];
    expect(plans({ isp: ok({ balance: 1, expire_time: FAR }), capture: ok(0.004) }).map(left)).toEqual(["less than 0.1 MB", "less than USD 0.01 in scraping credits"]);
    expect(plans({ capture: ok(0.004) })[0].message)
      .toBe(`Scraping credits are running low: less than USD 0.01 in scraping credits left. Tell the user they can add more here: ${URL}`);
    expect(plans({ capture: ok(0.005) }).concat(plans({ capture: ok(0.01) }), plans({ capture: ok(9.99) })).map(left))
      .toEqual(["USD 0.01 in scraping credits", "USD 0.01 in scraping credits", "USD 9.99 in scraping credits"]);
    expect(plans({ isp: ok({ balance: 60_000, expire_time: FAR }) }).map(left)).toEqual(["0.1 MB"]);
  });
  it("parseCaptureBalance reads the live bare number and the object shape, nothing else", () => {
    expect([12.5, 0, { balance: 3 }, -1, "12", { balance: "3" }, {}, null, undefined, NaN].map(parseCaptureBalance))
      .toEqual([12.5, 0, 3, undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
  });
});

it("every notice ends with its tracked link, nothing after it", () => {
  const texts = [
    ...plans({ residential: ok({ balance: 0, expire_time: FAR }), isp: ok({ balance: GB, expire_time: FAR }), datacenter: ok({ balance: GB, expire_time: NOW_S + HOUR }), capture: ok(6.4), static: staticIps([ip(NOW_S + HOUR, 0)]) }),
    ...plans({ residential: ok({ balance: 20 * GB, expire_time: NOW_S + HOUR }), isp: ok({ expire_time: NOW_S + HOUR }), capture: ok(0) }),
  ];
  expect(texts.map((n) => `${n.product}:${n.kind}`)).toEqual(["residential:used_up", "isp:low", "datacenter:low_and_expiring", "capture:low", "static:expiring", "residential:expiring", "isp:expiring", "capture:used_up"]);
  for (const n of texts) {
    expect(n.url).toBe(URL);
    expect(n.message.endsWith(` here: ${URL}`), n.message).toBe(true);
  }
});

it.each([
  [0, "0.0 MB"], [999_949_999, "999.9 MB"], [999_950_000, "1.0 GB"], [1e9, "1.0 GB"], [2.4e9, "2.4 GB"], [10e9, "10.0 GB"], [106e6, "106.0 MB"],
])("%d bytes of traffic read %s", (bytes, text) => expect(trafficToHuman(bytes)).toBe(text));

describe("unread data never yields a notice", () => {
  it.each([
    ["upstream error", { residential: { status: "error", error: "HTTP 503" } }],
    ["not provisioned", { isp: { status: "error", unavailable: true, error: "code 11009" } }],
    ["no fields", { datacenter: ok({}) }],
    ["null balance", { residential: ok(null) }],
    ["string balance", { residential: ok({ balance: "0", expire_time: String(NOW_S + 1) }) }],
    ["unverified Capture", { capture: ok(0, { balance_unverified: true }) }],
    ["Capture 0 in an object (skips the zero check)", { capture: ok({ balance: 0 }) }],
    ["negative Capture (skips the zero check)", { capture: ok(-1) }],
    ["negative Capture in an object", { capture: ok({ balance: -1 }) }],
    ["mobile 0/0", { mobile: ok({ balance: 0, times: 0, total: 0, used: 0 }) }],
    ["mobile with a balance", { mobile: ok({ balance: GB, times: 1, total: 100, used: 99 }) }],
    ["mobile used up", { mobile: ok({ balance: 0, times: 1, total: 100, used: 100 }) }],
    ["static ISP without rows", { static: ok({ active_ip_count: 3, raw: { list: null, total: 0 } }) }],
  ])("%s", (_name, perProduct) => expect(plans(perProduct as Record<string, unknown>)).toEqual([]));

  it("a missing expire_time only rules out the expiry part", () => {
    expect(kinds({ residential: ok({ balance: 5 * GB }), isp: ok({ balance: GB }) })).toEqual(["isp:low"]);
  });
  it("no readings at all", () => expect(deriveBalanceNotices({}, NOW)).toEqual([]));
});

describe("static ISP", () => {
  it("an account without static IPs was read; a reply that does not say so was not", () => {
    const read = (page: unknown) => hasBalanceReading({ perProduct: { static: ok({ raw: page }) } });
    expect([{ list: null, total: 0 }, { list: [], total: 0 }, { list: null, total: 4 }, {}].map(read)).toEqual([true, true, false, false]);
  });
  it("counts the IPs inside the window whose auto-renew is off, and names the earliest date", () => {
    const list = [
      ip(NOW_S + 70 * HOUR, 0), ip(NOW_S + 50 * HOUR, 0), ip(NOW_S + 72 * HOUR, 0),
      ip(NOW_S + 10 * HOUR, 1), // renews by itself
      ip(NOW_S + 72 * HOUR + 1, 0), ip(NOW_S - 1, 0), ip(NOW_S, 0), // outside the window
      ip(NOW_S + 10 * HOUR, undefined), ip(undefined, 0), null, // not known
    ];
    expect(plans({ static: staticIps(list) })).toEqual([{ product: "static", kind: "expiring", expires_at: "2026-06-12", url: URL,
      message: `3 static ISP IPs expire within 3 days (earliest 2026-06-12 UTC). Tell the user they can renew here: ${URL}` }]);
  });
  it("one IP reads as one; a list longer than the page is a lower bound", () => {
    expect(plans({ static: staticIps([ip(NOW_S + HOUR, 0)]) })[0].message).toMatch(/^1 static ISP IP expires within 3 days/);
    expect(plans({ static: staticIps([ip(NOW_S + HOUR, 0)], 450) })[0].message).toMatch(/^At least 1 static ISP IP expires/);
  });
});

// ─── The tools ───────────────────────────────────────────────────────────────

const KEY = "sk-test-NOTICE01";
interface Account { wallet: number; capture: number; residential: unknown; isp: unknown; datacenter: unknown; mobile: unknown; static: unknown[] }
const LOW: Account = {
  wallet: 4.2, capture: 6.4,
  residential: { balance: 1.5 * GB, expire_time: FAR },
  isp: { balance: 20 * GB, expire_time: NOW_S + 60 * HOUR },
  datacenter: { balance: GB / 2, expire_time: NOW_S + 30 * HOUR },
  mobile: { balance: 0, times: 0, total: 0, used: 0 },
  static: [ip(NOW_S + 50 * HOUR, 0), ip(NOW_S + 70 * HOUR, 0)],
};
const HEALTHY: Account = { ...LOW, wallet: 120, capture: 85, static: [],
  ...Object.fromEntries(["residential", "isp", "datacenter"].map((k) => [k, { balance: 40 * GB, expire_time: FAR }])) };
const ALL = ["residential:low", "isp:expiring", "datacenter:low_and_expiring", "capture:low", "static:expiring"];

function serve(account: Account): void {
  vi.mocked(devApiParallel).mockImplementation(async (calls) =>
    calls.map((c) => ({ key: c.key, ok: true, data: (account as unknown as Record<string, unknown>)[c.key] })) as never);
  vi.mocked(devApiPost).mockImplementation(async (path: string) => {
    if (path === "/v1/wallet/balance") return { balance: account.wallet };
    if (path === "/v1/static_house/list") return { list: account.static, total: account.static.length };
    if (path === "/v1/capture/get_balance") return account.capture;
    return { list: null };
  });
}

const bullets = (text: string): string[] => text.split("\n").filter((l) => /^- .*Tell the user /.test(l));
const account = (section: string, format: string, options?: { balanceNotices?: boolean }) =>
  novadaAccount(validateAccountParams({ section, format }), KEY, options);

const savedEnv = { ...process.env };
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  vi.mocked(devApiParallel).mockReset();
  vi.mocked(devApiPost).mockReset();
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ code: 0, data: { list: [{ account: "fixture-user", password: "fixture-pass" }] } }) })));
  serve(LOW);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); process.env = { ...savedEnv }; });

describe("novada_account", () => {
  it.each([["summary", ALL], ["plans", ALL]])("%s: a card block and a JSON array, one entry per product", async (section, expected) => {
    const json = JSON.parse(await account(section, "json")) as { notices: Array<{ product: string; kind: string; message: string }> };
    expect(json.notices.map((n) => `${n.product}:${n.kind}`)).toEqual(expected);
    const card = await account(section, "card");
    expect(card.split("### Notices").length - 1).toBe(1);
    expect(bullets(card)).toEqual(json.notices.map((n) => `- ${n.message}`));
  });

  it("balance: shows the wallet only, so there is no block and no key, whatever is in it", async () => {
    for (const wallet of [0, 4.2, 120]) {
      serve({ ...LOW, wallet });
      expect(await account("balance", "card")).not.toMatch(/Notices|Tell the user/);
      expect(JSON.parse(await account("balance", "json"))).not.toHaveProperty("notices");
    }
  });

  it("a low or empty wallet yields no notice in any section or format", async () => {
    for (const wallet of [0, 0.01, 4.2]) {
      serve({ ...HEALTHY, wallet });
      for (const section of ["summary", "plans", "balance"]) {
        for (const format of ["card", "json"]) expect(await account(section, format), `${section} ${format}`).not.toMatch(/### Notices|Tell the user /);
      }
    }
  });

  it("the table and the notice show the same amount, in decimal units", async () => {
    for (const [bytes, text] of [[2.4 * GB, "2.4 GB"], [2_949_999_999, "2.9 GB"], [GB, "1.0 GB"], [999_960_000, "1.0 GB"], [999_940_000, "999.9 MB"], [512e6, "512.0 MB"]] as const) {
      serve({ ...HEALTHY, isp: { balance: bytes, expire_time: FAR } });
      for (const section of ["summary", "plans"]) {
        const card = await account(section, "card");
        expect(card).toContain(`| ISP | ✅ active | ${text} |`);
        expect(card).toContain(`Rotating ISP proxy traffic is running low: ${text} left.`);
      }
    }
  });

  it.each(["summary", "plans"])("%s: nothing to say → no block, an empty array", async (section) => {
    serve(HEALTHY);
    expect(await account(section, "card")).not.toContain("Notices");
    expect((JSON.parse(await account(section, "json")) as { notices: unknown }).notices).toEqual([]);
  });

  it.each(["summary", "plans"])("%s: switched off → no block and no key", async (section) => {
    expect(await account(section, "card", { balanceNotices: false })).not.toContain("Notices");
    expect(JSON.parse(await account(section, "json", { balanceNotices: false }))).not.toHaveProperty("notices");
  });

  it("an expired plan keeps its banner and gets no notice", async () => {
    serve({ ...HEALTHY, isp: { balance: GB, expire_time: NOW_S - HOUR } });
    const card = await account("summary", "card");
    expect(card).toContain("EXPIRED PLANS: isp");
    expect(card).not.toContain("Notices");
  });

  it("the 'temporarily unavailable' reply carries no notices", async () => {
    vi.mocked(devApiPost).mockRejectedValue(new Error("HTTP 503"));
    const json = JSON.parse(await account("balance", "json")) as Record<string, unknown>;
    expect(json.status).toBe("unavailable");
    expect(json).not.toHaveProperty("notices");
  });

  describe("nothing could be read → no notices key and no block, instead of an empty list", () => {
    const failing = () => vi.mocked(devApiParallel).mockImplementation(async (calls) => calls.map((c) => ({ key: c.key, ok: false, error: "HTTP 503" })) as never);
    const failPosts = (...paths: string[]) => {
      const served = vi.mocked(devApiPost).getMockImplementation()!;
      vi.mocked(devApiPost).mockImplementation(async (path, ...rest) => { if (paths.includes(path)) throw new Error("HTTP 503"); return served(path, ...rest); });
    };

    it("plans: every plan fails; one readable plan brings the array back", async () => {
      failing();
      failPosts("/v1/static_house/list");
      expect(JSON.parse(await account("plans", "json"))).not.toHaveProperty("notices");
      expect(await account("plans", "card")).not.toContain("Notices");
      serve({ ...LOW, static: [] });
      failing(); // the static list answers: no IPs
      expect((JSON.parse(await account("plans", "json")) as { notices: unknown }).notices).toEqual([]);
    });

    it("plans: only Mobile, or only an unverified Capture, was asked for", async () => {
      const run = async (product: string) => JSON.parse(await novadaAccount(validateAccountParams({ section: "plans", format: "json", products: [product] }), KEY)) as object;
      expect(await run("mobile")).not.toHaveProperty("notices");
      serve({ ...LOW, capture: 0 });
      failPosts("/v1/capture/logs");
      expect(await run("capture")).not.toHaveProperty("notices");
    });

    it("summary: the plans fail; the wallet alone does not bring the array back", async () => {
      failing();
      failPosts("/v1/static_house/list");
      const json = JSON.parse(await account("summary", "json")) as { wallet: { balance: number } };
      expect(json.wallet.balance).toBe(LOW.wallet);
      expect(json).not.toHaveProperty("notices");
      serve({ ...HEALTHY });
      expect((JSON.parse(await account("summary", "json")) as { notices: unknown }).notices).toEqual([]);
    });
  });

  it("summary at a confirmed Capture 0: the JSON asks once, in agent_instruction; the card, which has none, in its notice", async () => {
    const CAPTURE = "Scraping credits are used up.";
    const json = async () => JSON.parse(await account("summary", "json")) as { agent_instruction: string; notices: Array<{ product: string }> };
    serve({ ...LOW, capture: 0 });
    const funded = await json();
    expect(funded.agent_instruction).toContain("top up Capture specifically");
    expect(funded.notices.map((n) => n.product)).toEqual(["residential", "isp", "datacenter", "static"]);
    expect(funded).not.toHaveProperty("top_up_stated_for");
    expect(await account("summary", "card")).toContain(CAPTURE);
    // wallet empty: agent_instruction says nothing about Capture, so the notice stays
    serve({ ...LOW, capture: 0, wallet: 0 });
    const empty = await json();
    expect(empty.agent_instruction).not.toContain("top up Capture");
    expect(empty.notices.map((n) => n.product)).toContain("capture");
  });

  it("dispatch hands the switch on: on by default, off when the caller says so", async () => {
    const run = (ctx?: object) => dispatch("novada_account", { section: "plans", format: "json" }, KEY, ctx);
    expect(JSON.parse(await run())).toHaveProperty("notices");
    expect(JSON.parse(await run({ balanceNotices: false }))).not.toHaveProperty("notices");
  });
});

describe("novada_setup", () => {
  it("shows the block once; switched off, not at all", async () => {
    const text = await novadaSetup({}, KEY);
    expect(text.split("### Notices").length - 1).toBe(1);
    expect(bullets(text)).toHaveLength(ALL.length);
    expect(await novadaSetup({}, KEY, undefined, { balanceNotices: false })).not.toContain("Notices");
    serve(HEALTHY);
    expect(await novadaSetup({}, KEY)).not.toContain("Notices");
  });

  it.each([[4.2, "4.20"], [10, "10.00"]])("a wallet of %d: the balance line as before the notices, and no notice", async (wallet, shown) => {
    serve({ ...HEALTHY, wallet });
    const text = await novadaSetup({}, KEY);
    expect(text).toContain(`> Wallet balance: ${shown} (currency as shown in your dashboard) — enough to start testing. ·`);
    expect(text).not.toMatch(/### Notices|Tell the user /);
  });

  describe("the Capture notice comes from the read the balance line shows", () => {
    /** Capture answers per novada_setup's two reads: [first read, re-read, activity] each. */
    const twoReads = (first: { balance: number; checks: "ok" | "fail" }, second: { balance: number; checks: "ok" | "fail" }) => {
      serve(HEALTHY);
      const served = vi.mocked(devApiPost).getMockImplementation()!;
      let current = first;
      let reads = 0;
      vi.mocked(devApiParallel).mockImplementation(async (calls) => calls.map((c) => {
        if (c.key === "capture") current = reads++ === 0 ? first : second;
        return { key: c.key, ok: true, data: c.key === "capture" ? current.balance : (HEALTHY as unknown as Record<string, unknown>)[c.key] };
      }) as never);
      vi.mocked(devApiPost).mockImplementation(async (path, ...rest) => {
        if (path === "/v1/capture/get_balance" || path === "/v1/capture/logs") {
          if (current.checks === "fail") throw new Error("HTTP 503");
          return path === "/v1/capture/logs" ? { list: [], total: 0 } : current.balance;
        }
        return served(path, ...rest);
      });
    };

    it("unverified line, confirmed second read → no notice", async () => {
      twoReads({ balance: 0, checks: "fail" }, { balance: 0, checks: "ok" });
      const text = await novadaSetup({}, KEY);
      expect(text).toContain("Capture balance: read as 0 but not verified");
      expect(text).toContain("capture=exhausted"); // the second read did confirm it
      expect(text).not.toContain("Scraping credits");
    });
    it("confirmed zero line, low second read → the line speaks, no notice", async () => {
      twoReads({ balance: 0, checks: "ok" }, { balance: 6.4, checks: "ok" });
      const text = await novadaSetup({}, KEY);
      expect(text).toContain("Top up Capture at");
      expect(text).not.toContain("Scraping credits");
    });
    it("low line, funded second read → the notice matches the line", async () => {
      twoReads({ balance: 6.4, checks: "ok" }, { balance: 85, checks: "ok" });
      const text = await novadaSetup({}, KEY);
      expect(text).toContain("Capture balance: 6.40");
      expect(bullets(text)).toEqual([`- Scraping credits are running low: USD 6.40 in scraping credits left. Tell the user they can add more here: ${URL}`]);
    });
  });

  it("at 0, wallet and Capture are announced by the balance line, not as a notice", async () => {
    serve({ ...HEALTHY, wallet: 0, capture: 0, residential: { balance: 0, expire_time: FAR } });
    const text = await novadaSetup({}, KEY);
    expect(text).toContain("Wallet balance: 0.00");
    expect(text).toContain("Top up Capture at");
    expect(bullets(text)).toEqual([`- Residential proxy traffic is used up. Tell the user they can add more here: ${URL}`]);
  });
});

it.each([[{ balance: 0 }], [-1]])("Capture %j: no notice, no zero check, no new top-up text", async (capture) => {
  const zeroCheck = () => vi.mocked(devApiPost).mock.calls.filter(([path]) => path === "/v1/capture/get_balance");
  serve({ ...HEALTHY, capture: capture as never });
  expect(await account("summary", "card")).not.toContain("Notices");
  const setup = await novadaSetup({}, KEY);
  expect(setup).not.toContain("Notices");
  if (capture === -1) expect(setup).toContain("Capture balance: unavailable right now");
  expect(zeroCheck()).toHaveLength(0);
});

describe("novada_proxy", () => {
  const LINE = `Residential proxy traffic is running low: 1.5 GB left. Tell the user they can add more here: ${URL}`;
  const run = (args: object = {}, options?: { balanceNotices?: boolean }) => novadaProxy({ type: "residential", verify: false, ...args } as never, options);
  beforeEach(() => {
    for (const k of ["NOVADA_PROXY_USER", "NOVADA_PROXY_PASS"]) delete process.env[k];
    process.env.NOVADA_API_KEY = KEY;
    process.env.NOVADA_PROXY_ENDPOINT = "proxy.example.com:7777";
  });

  it.each(["url", "env", "curl"])("%s: one line right after the ledger line", async (format) => {
    const lines = (await run({ format })).split("\n");
    const at = lines.indexOf(LINE);
    expect(lines[at - 1]).toMatch(/^Residential flow ledger .*: active/);
    expect(lines.filter((l) => l === LINE)).toHaveLength(1);
  });

  it("nothing when the plan is healthy, the switch is off, or the ledger was not read", async () => {
    expect(await run({}, { balanceNotices: false })).not.toContain("Tell the user ");
    serve(HEALTHY);
    expect(await run()).not.toContain("Tell the user ");
    serve(LOW);
    process.env.NOVADA_PROXY_USER = "fixture-user";
    process.env.NOVADA_PROXY_PASS = "fixture-pass";
    const direct = await run();
    expect(direct).toContain("no ledger was consulted");
    expect(direct).not.toContain("Tell the user ");
  });

  it("a live check refused with 402 already says top up: no second prompt", async () => {
    const failed = (failure_class: string) => vi.mocked(verifyProxyExit).mockResolvedValue({ verified: false, failure_class, detail: "refused", latency_ms: 1 } as never);
    failed("payment_required");
    expect(await run({ verify: true })).not.toContain(LINE);
    failed("timeout");
    expect(await run({ verify: true })).toContain(LINE);
  });
});
