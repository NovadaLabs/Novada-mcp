/**
 * 2026-12-03 regression: devApiPost must finish sending its multipart body even
 * when the body has NO fields (wallet/balance, plan balances, …).
 *
 * With axios >= 1.21 an EMPTY form-data *stream* combined with maxBodyLength
 * never finishes piping: the server waits for the body, the request hangs until
 * the 30 s timeout, and novada_setup then misread the timeout as "key works".
 * Customers installing from npm get the newest axios (^1.15.0 range), so this
 * hit every fresh install while the repo lockfile hid it.
 *
 * Real local HTTP server (127.0.0.1, no external network): the server only
 * answers after it has read the whole request body, exactly like the real API.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { devApiPost } from "../../src/_core/developer_api.js";

let server: http.Server;
let base = "";
const seen: Array<{ contentType?: string; contentLength?: string; body: string }> = [];

// Proxy env isolation: the runner's own proxy settings must not route the
// local-server requests elsewhere, and NO_PROXY must not let the dead-proxy
// case bypass the blackhole and reach the real API.
const PROXY_VARS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const;
const savedProxyEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const k of PROXY_VARS) { savedProxyEnv[k] = process.env[k]; delete process.env[k]; }
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      seen.push({ contentType: req.headers["content-type"], contentLength: req.headers["content-length"], body });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ code: 0, data: { balance: 7 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  for (const k of PROXY_VARS) {
    if (savedProxyEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedProxyEnv[k];
  }
});

describe("devApiPost multipart body is always fully sent", () => {
  it("empty body: completes fast with a complete multipart body", async () => {
    const t0 = Date.now();
    const data = await devApiPost<{ balance: number }>(`${base}/v1/wallet/balance`, {}, { apiKey: "k", timeoutMs: 3_000 });
    expect(data.balance).toBe(7);
    expect(Date.now() - t0).toBeLessThan(2_000);
    const last = seen.at(-1)!;
    const boundary = /boundary=(\S+)/.exec(last.contentType ?? "")?.[1];
    expect(boundary).toBeTruthy();
    expect(Number(last.contentLength)).toBe(Buffer.byteLength(last.body));
    expect(last.body).toContain(`--${boundary}--`);
  });

  it("dead HTTPS proxy (accepts, never answers): fails at the timeout instead of hanging", async () => {
    const held: import("node:net").Socket[] = [];
    const { createServer } = await import("node:net");
    const blackhole = createServer((s) => { held.push(s); });
    await new Promise<void>((r) => blackhole.listen(0, "127.0.0.1", () => r()));
    const port = (blackhole.address() as AddressInfo).port;
    process.env.HTTPS_PROXY = `http://127.0.0.1:${port}`;
    process.env.https_proxy = `http://127.0.0.1:${port}`;
    const t0 = Date.now();
    try {
      await expect(
        devApiPost("https://api-m.novada.com/v1/wallet/balance", {}, { apiKey: "k", timeoutMs: 1_000 }),
      ).rejects.toThrow(/Developer-api request failed: timed out after 1000ms/);
      expect(Date.now() - t0).toBeLessThan(5_000);
    } finally {
      delete process.env.HTTPS_PROXY;
      delete process.env.https_proxy;
      for (const s of held) s.destroy();
      await new Promise<void>((r) => blackhole.close(() => r()));
    }
  });

  it("non-empty body: fields arrive intact", async () => {
    await devApiPost(`${base}/v1/proxy_account/list`, { page: 1, filters: { a: 1 }, skip: undefined }, { apiKey: "k", timeoutMs: 3_000 });
    const last = seen.at(-1)!;
    expect(last.body).toContain('name="page"');
    expect(last.body).toContain('{"a":1}');
    expect(last.body).not.toContain('name="skip"');
    expect(Number(last.contentLength)).toBe(Buffer.byteLength(last.body));
  });
});
