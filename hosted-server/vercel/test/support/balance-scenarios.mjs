/**
 * Account states for the balance-notice e2e tests. Shapes are what the live account API returns
 * (traffic plans: bytes + unix seconds; Capture: a bare number; Mobile: used/total; static ISP:
 * one row per IP); every value is synthetic. Times are relative to a fixed instant.
 */
export const BALANCE_NOW_ISO = "2026-06-10T12:00:00.000Z";
const NOW_S = Date.parse(BALANCE_NOW_ISO) / 1000;
const HOUR = 3600;
/** The unit the base was captured with; the outputs show decimal units (see DECIMAL in the e2e test). */
const GB = 1024 ** 3;
const inHours = (h) => NOW_S + h * HOUR;

const staticRow = (id, expire_time, auto_renew) => ({
  id, ip: `192.0.2.${id}`, port: "8886/8887", duration: 2592000, region: "de-fra", expire_time, released_at: 0,
  create_time: expire_time - 2592000, country: "Germany-fra", status: 1, remark: "", type: 0, auto_renew,
  account: "example_user", password: "example_pass", country_code: "de",
});

const MOBILE_NONE = { balance: 0, times: 0, total: 0, used: 0 };
const healthy = {
  wallet: 120.5,
  residential: { balance: 40 * GB, expire_time: inHours(24 * 30) },
  isp: { balance: 12 * GB, expire_time: inHours(24 * 20) },
  datacenter: { balance: 9 * GB, expire_time: inHours(24 * 15) },
  mobile: MOBILE_NONE,
  capture: 85.25,
  captureLogs: [{ task_id: "t1" }],
  static: [staticRow(11, inHours(24 * 12), 0)],
};

export const SCENARIOS = {
  healthy,
  /** Everything the notices cover, once. */
  low: {
    ...healthy,
    wallet: 4.2,
    residential: { balance: 1.5 * GB, expire_time: inHours(24 * 25) },
    isp: { balance: 20 * GB, expire_time: inHours(60) },
    datacenter: { balance: 0.5 * GB, expire_time: inHours(30) },
    capture: 6.4,
    static: [staticRow(11, inHours(50), 0), staticRow(12, inHours(70), 0), staticRow(13, inHours(40), 1), staticRow(14, inHours(24 * 9), 0)],
  },
  used_up: {
    ...healthy,
    wallet: 0,
    residential: { balance: 0, expire_time: inHours(24 * 25) },
    capture: 0,
    captureLogs: [],
  },
  expired: {
    ...healthy,
    isp: { balance: 0, expire_time: inHours(-24 * 5) },
    datacenter: { balance: 2 * GB, expire_time: inHours(-1) },
  },
  unread: { ...healthy, residential: "error", isp: "not_provisioned", datacenter: { balance: 5 * GB } },
  /** 0 read twice, but the account captured something this week. */
  capture_zero_contradicted: { ...healthy, capture: 0 },
  capture_zero_confirmed: { ...healthy, capture: 0, captureLogs: [] },
  /** 0 read, but a check that would confirm it could not run. */
  capture_zero_reread_failed: { ...healthy, capture: 0, captureReread: "fail", captureLogs: [] },
  capture_zero_activity_failed: { ...healthy, capture: 0, captureLogs: "fail" },
  capture_zero_both_failed: { ...healthy, capture: 0, captureReread: "fail", captureLogs: "fail" },
  /** Shapes the live API has not been seen to send; they do not go through the zero check. */
  capture_zero_object: { ...healthy, capture: { balance: 0 }, captureLogs: [] },
  capture_negative: { ...healthy, capture: -1, captureLogs: [] },
};

/** States that the base does not have. Plans have the sizes they are sold in (1 GB = 10^9 bytes). */
export const DECIMAL_SCENARIOS = {
  plan_10_gb: { ...healthy, residential: { balance: 10e9, expire_time: inHours(24 * 30) }, isp: { balance: 2.4e9, expire_time: inHours(24 * 20) } },
  credits_low: { ...healthy, capture: 6.4 },
  credits_zero: { ...healthy, capture: 0 },
  credits_unread: { ...healthy, capture: "error" },
};
