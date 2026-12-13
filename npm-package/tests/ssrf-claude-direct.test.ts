/**
 * Claude surface (2026-12-11) — S5: SSRF on the DIRECT fetch path.
 *
 * Real axios http adapter (no adapter stub), real follow-redirects, real
 * socket layer. `dns` is mocked so hostname → private-IP cases are
 * deterministic; a local fixture server stands in for "a public site" by
 * rewriting ONE fixture hostname to its loopback port at http.request time
 * (an IP literal, so the first hop needs no DNS). Every outbound socket is
 * recorded via net.Socket.prototype.connect.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import net from "node:net";

const PRIVATE_BY_NAME: Record<string, string> = {
  "internal.example.test": "10.0.0.8",
  "metadata.example.test": "169.254.169.254",
};
vi.mock("dns", async (importOriginal) => {
  const real = (await importOriginal()) as { default: Record<string, unknown> };
  const lookup = (host: string, opts: unknown, cb?: unknown) => {
    const callback = (typeof opts === "function" ? opts : cb) as (e: Error | null, a?: unknown, f?: number) => void;
    const options = (typeof opts === "object" && opts) ? opts as { all?: boolean } : {};
    const addr = PRIVATE_BY_NAME[host] ?? "93.184.216.34";
    if (options.all) callback(null, [{ address: addr, family: 4 }]);
    else callback(null, addr, 4);
  };
  return { ...real, default: { ...real.default, lookup }, lookup };
});

import { dispatch } from "../src/core.js";
import { withFetchPolicy, DIRECT_FETCH_POLICY } from "../src/utils/fetch-policy.js";

let server: http.Server;
let port = 0;
let redirectTo = "";
const serverHits: string[] = [];
beforeAll(async () => {
  server = http.createServer((req, res) => {
    serverHits.push(String(req.url));
    res.writeHead(302, { location: redirectTo });
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as net.AddressInfo).port;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const connects: string[] = [];
const requested: string[] = [];
const origConnect = net.Socket.prototype.connect;
const origRequest = http.request;
beforeEach(() => {
  connects.length = 0;
  requested.length = 0;
  serverHits.length = 0;
  vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (this: net.Socket, ...args: unknown[]) {
    const o = args[0] as { host?: string; port?: number } | Array<{ host?: string; port?: number }>;
    const first = Array.isArray(o) ? o[0] : o;
    if (first && typeof first === "object") connects.push(`${first.host ?? ""}:${first.port ?? ""}`);
    return (origConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  });
  vi.spyOn(http, "request").mockImplementation(((...args: unknown[]) => {
    const opts = args[0] as { hostname?: string; host?: string; port?: number | string };
    if (opts && typeof opts === "object") {
      requested.push(String(opts.hostname ?? opts.host));
      if (opts.hostname === "public.example.test") {
        opts.hostname = "127.0.0.1";
        opts.host = "127.0.0.1";
        opts.port = port;
      }
    }
    return (origRequest as (...a: unknown[]) => http.ClientRequest)(...args);
  }) as typeof http.request);
});
afterEach(() => vi.restoreAllMocks());

const read = (url: string) =>
  withFetchPolicy(DIRECT_FETCH_POLICY, () => dispatch("novada_extract", { url }, "fixture-api-key-0123456789"));

const PRIVATE_SOCKET = /^(10\.|127\.|169\.254\.|::1|\[::1\]|0\.0\.0\.0|localhost)/;

describe("S5 SSRF on the direct fetch path — refused before any socket to the private address", () => {
  const LITERALS = [
    "http://169.254.169.254/latest/meta-data/",
    "http://127.0.0.1:3000/",
    "http://[::1]/",
    "http://10.0.0.1/",
    "http://localhost:3001/health",
  ];
  for (const url of LITERALS) {
    it(`literal private target ${url}`, async () => {
      // Refused at the schema boundary (ZodError) — before the fetch layer is
      // even reached; the fetch-layer assertUrlSafe is the second line.
      await expect(read(url)).rejects.toThrow(/localhost or private network ranges are not allowed/);
      expect(requested).toHaveLength(0);
      expect(connects.filter((c) => PRIVATE_SOCKET.test(c))).toEqual([]);
    });
  }

  for (const host of Object.keys(PRIVATE_BY_NAME)) {
    it(`hostname resolving to a private IP (${host} → ${PRIVATE_BY_NAME[host]})`, async () => {
      const out = await read(`http://${host}/`);
      expect(out).toContain("## Page could not be read");
      expect(out).toMatch(/private, loopback or link-local/);
      expect(connects.filter((c) => c.startsWith(PRIVATE_BY_NAME[host]))).toEqual([]);
    });
  }

  it("public URL that 302-redirects to a private IP literal (10.0.0.7)", async () => {
    redirectTo = "http://10.0.0.7/admin";
    const out = await read("http://public.example.test/start");
    expect(serverHits).toEqual(["/start"]);
    expect(requested).not.toContain("10.0.0.7");
    expect(connects.filter((c) => c.startsWith("10.0.0.7"))).toEqual([]);
    expect(out).toContain("## Page could not be read");
    expect(out).toMatch(/private, loopback or link-local/);
  });

  it("public URL that 302-redirects to the EC2 metadata address", async () => {
    redirectTo = "http://169.254.169.254/latest/meta-data/iam/";
    const out = await read("http://public.example.test/meta");
    expect(serverHits).toEqual(["/meta"]);
    expect(requested).not.toContain("169.254.169.254");
    expect(connects.filter((c) => c.startsWith("169.254."))).toEqual([]);
    expect(out).toMatch(/private, loopback or link-local/);
  });

  it("public URL that 302-redirects to a hostname resolving to a private IP", async () => {
    redirectTo = "http://internal.example.test/secret";
    const out = await read("http://public.example.test/hop");
    expect(serverHits).toEqual(["/hop"]);
    expect(connects.filter((c) => c.startsWith("10.0.0.8"))).toEqual([]);
    expect(out).toContain("## Page could not be read");
    expect(out).toMatch(/private, loopback or link-local/);
  });
});
