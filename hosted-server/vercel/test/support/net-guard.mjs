/**
 * net-guard.mjs — offline fence for tests (lane A, 0.9.59). Importing it (directly, or
 * preloaded with NODE_OPTIONS=--import) makes EVERY outbound TCP connection to a
 * non-loopback host fail before DNS or connect: net.Socket#connect is the one choke
 * point under node:http/https, tls.connect and undici (global fetch), so a test can
 * never reach https://mcp.novada.com, the Novada account API, or anything else.
 * Loopback (127.0.0.0/8, ::1, localhost) and unix-socket/pipe paths stay open — the
 * KV stub, telemetry sink and spawned dist/server.mjs all live there.
 *
 * Every refusal is appended as one JSON line to $NET_GUARD_LOG (when set) and the
 * socket is destroyed with an Error whose message starts with "NET_GUARD". A second,
 * independent layer makes DNS for *.novada.com fail, so a connect path the first layer
 * missed still cannot reach a Novada address.
 * Test support only.
 */
import net from "node:net";
import dns from "node:dns";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const MARK = Symbol.for("novada.test.netGuard");

function isLoopbackHost(host) {
  if (host === undefined || host === null || host === "") return true; // node defaults to localhost
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) || h === "::ffff:127.0.0.1";
}

/** Target of a Socket#connect call, whatever argument form was used. */
function connectTarget(args) {
  let a = args[0];
  if (Array.isArray(a)) a = a[0]; // net.createConnection passes pre-normalized [options, cb]
  if (a && typeof a === "object") return { path: a.path, host: a.host, port: a.port };
  if (typeof a === "number" || (typeof a === "string" && /^\d+$/.test(a))) {
    return { port: Number(a), host: typeof args[1] === "string" ? args[1] : undefined };
  }
  if (typeof a === "string") return { path: a };
  return {};
}

export function netGuardRefusal(host, port) {
  return new Error(`NET_GUARD: outbound connection to ${host}:${port ?? "?"} refused — tests run offline (loopback only)`);
}

if (!net.Socket.prototype[MARK]) {
  const realConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const t = connectTarget(args);
    // node:net connects to a pipe iff `path` is truthy; TLS sockets carry path: null (2026-12-21:
    // an `=== undefined` test here let every https request through — caught by the self-test).
    if (!t.path && !isLoopbackHost(t.host)) {
      const err = netGuardRefusal(t.host, t.port);
      if (process.env.NET_GUARD_LOG) {
        try { appendFileSync(process.env.NET_GUARD_LOG, JSON.stringify({ host: String(t.host), port: t.port ?? null, pid: process.pid }) + "\n"); } catch { /* log is best-effort */ }
      }
      process.nextTick(() => this.destroy(err));
      return this;
    }
    return realConnect.apply(this, args);
  };
  net.Socket.prototype[MARK] = true;

  // Second, independent layer: name resolution for any *.novada.com host fails (ENOTFOUND),
  // so even a connect path the hook above missed can never reach a Novada address.
  // node:net reads dns.lookup at call time, so patching the module property covers it.
  const NOVADA = /(^|\.)novada\.com\.?$/i;
  const refuseLookup = (host) => Object.assign(new Error(`NET_GUARD: DNS lookup for ${host} refused — tests run offline`), { code: "ENOTFOUND", hostname: host });
  const realLookup = dns.lookup;
  dns.lookup = function guardedLookup(host, ...rest) {
    if (typeof host === "string" && NOVADA.test(host)) {
      const cb = rest.find((x) => typeof x === "function");
      if (cb) { process.nextTick(() => cb(refuseLookup(host))); return {}; }
    }
    return realLookup.call(this, host, ...rest);
  };
  const realPromisesLookup = dns.promises.lookup;
  dns.promises.lookup = async function guardedPromisesLookup(host, ...rest) {
    if (typeof host === "string" && NOVADA.test(host)) throw refuseLookup(host);
    return realPromisesLookup.call(this, host, ...rest);
  };
  // ESM named imports of node:dns / node:net (import { lookup } from "node:dns") see the patches too.
  syncBuiltinESMExports();
}
