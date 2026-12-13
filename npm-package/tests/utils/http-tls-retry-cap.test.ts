/**
 * Round 8 (B4, owner-approved default-behaviour change): the insecure-TLS retry in fetchWithRetry
 * (a certificate error on the primary GET → one more GET with certificate checks off) had no body
 * cap — a hostile server with a bad certificate could stream an unbounded body into memory. It now
 * carries the primary GET's 10 MB cap, and an over-cap body gives the same actionable error.
 *
 * The adapter below stands in for the network and enforces maxContentLength the way axios's http
 * adapter does (it throws "maxContentLength size of N exceeded" once the body passes N; an unset
 * cap is -1 = unbounded), so what is under test is the config the retry sends and how its error
 * is reported.
 */
import { describe, it, expect, afterEach } from "vitest";
import axios, { AxiosError, type InternalAxiosRequestConfig } from "axios";
import { fetchWithRetry } from "../../src/utils/http.js";

const ORIGINAL_ADAPTER = axios.defaults.adapter;
afterEach(() => { axios.defaults.adapter = ORIGINAL_ADAPTER; });

const MB = 1024 * 1024;

function badCertServer(bodyBytes: number, seen: InternalAxiosRequestConfig[]) {
  axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    seen.push(config);
    if (seen.length === 1) throw new AxiosError("certificate has expired", "CERT_HAS_EXPIRED", config);
    const cap = typeof config.maxContentLength === "number" ? config.maxContentLength : -1;
    if (cap > -1 && bodyBytes > cap) throw new AxiosError(`maxContentLength size of ${cap} exceeded`, AxiosError.ERR_BAD_RESPONSE, config);
    return { data: Buffer.alloc(bodyBytes, 0x61), status: 200, statusText: "OK", headers: { "content-type": "text/html" }, config, request: { res: { responseUrl: config.url } } };
  };
}

describe("B4: insecure-TLS retry is capped at 10 MB like the primary GET", () => {
  it("an over-cap body on the retry → the actionable 10MB error (was: the whole body)", async () => {
    const seen: InternalAxiosRequestConfig[] = [];
    badCertServer(10 * MB + 1, seen);
    await expect(fetchWithRetry("https://expired-cert.example.com/", {}, 0)).rejects.toThrow(/exceeds the 10MB content limit/);
    expect(seen).toHaveLength(2);
    const retry = seen[1] as InternalAxiosRequestConfig & { httpsAgent?: { options?: { rejectUnauthorized?: boolean } } };
    expect(retry.httpsAgent?.options?.rejectUnauthorized).toBe(false); // it IS the insecure retry
    expect(retry.maxContentLength).toBe(10 * MB);
    expect(retry.maxBodyLength).toBe(10 * MB);
  });

  it("a body under the cap is returned unchanged", async () => {
    const seen: InternalAxiosRequestConfig[] = [];
    badCertServer(4096, seen);
    const resp = await fetchWithRetry("https://expired-cert.example.com/", {}, 0);
    expect(resp.status).toBe(200);
    expect(String(resp.data)).toBe("a".repeat(4096));
    expect(seen).toHaveLength(2);
  });
});
