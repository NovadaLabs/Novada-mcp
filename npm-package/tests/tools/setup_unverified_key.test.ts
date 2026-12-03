/**
 * 2026-12-03: when the account API cannot be reached (timeout / network /
 * 5xx / rate limit), novada_setup must NOT claim the key works. Before this
 * fix any non-auth error was treated as "transient -> ready", so a FAKE key
 * was reported as working after a 60 s wait.
 * Mirror cases pin the neighbours: a definite auth failure stays
 * present_but_invalid, a successful read stays ready.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/tools/wallet_balance.js", () => ({ novadaWalletBalance: vi.fn() }));
vi.mock("../../src/tools/plan_balance_all.js", () => ({
  novadaPlanBalanceAll: vi.fn().mockResolvedValue(
    JSON.stringify({ status: "ok", per_product: { capture: { status: "ok", balance: { balance: 1 } } } }),
  ),
}));

import { novadaWalletBalance } from "../../src/tools/wallet_balance.js";
import { novadaPlanBalanceAll } from "../../src/tools/plan_balance_all.js";
import { makeNovadaError, NovadaErrorCode } from "../../src/_core/errors.js";
const { novadaSetup } = await import("../../src/tools/setup.js");
const wallet = vi.mocked(novadaWalletBalance);
const plans = vi.mocked(novadaPlanBalanceAll);

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NOVADA_API_KEY = "fake0000000000000000000000000000";
});

const CASES: Array<[string, unknown]> = [
  ["timeout", makeNovadaError(NovadaErrorCode.API_DOWN, "Developer-api request failed: timeout of 30000ms exceeded")],
  ["socket hang up", makeNovadaError(NovadaErrorCode.API_DOWN, "Developer-api request failed: socket hang up")],
  ["HTTP 503", makeNovadaError(NovadaErrorCode.API_DOWN, "Developer-api returned HTTP 503. Treat as transient - retry after 30s.")],
  ["rate limited", makeNovadaError(NovadaErrorCode.RATE_LIMITED, "Developer-api rate limit hit. Back off 30s before retrying.")],
  ["plain Error", new Error("ECONNRESET")],
];

describe("novada_setup key state when the account API is unreachable", () => {
  for (const [label, err] of CASES) {
    it(`${label} -> unverified, never ready`, async () => {
      wallet.mockRejectedValue(err);
      const out = await novadaSetup({} as never);
      expect(out).toContain("key_state: unverified");
      expect(out).not.toContain("key_state: ready");
      expect(out).not.toContain("your API key works");
      expect(out).not.toMatch(/Key is valid/);
      expect(plans).not.toHaveBeenCalled(); // no second slow call on an unverified key
    });
  }

  it("definite auth failure still -> present_but_invalid (mirror)", async () => {
    wallet.mockRejectedValue(makeNovadaError(NovadaErrorCode.INVALID_API_KEY, "Developer-api auth failure (code=401)"));
    const out = await novadaSetup({} as never);
    expect(out).toContain("key_state: present_but_invalid");
  });

  it("successful read still -> ready (mirror)", async () => {
    wallet.mockResolvedValue(JSON.stringify({ status: "ok", data: { balance: 3 } }));
    const out = await novadaSetup({} as never);
    expect(out).toContain("key_state: ready");
  });
});
