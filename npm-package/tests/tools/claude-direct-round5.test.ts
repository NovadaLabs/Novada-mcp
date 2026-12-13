/**
 * Claude surface — round 5 (re-review N1–N6, N8):
 *  N1 a Turnstile form widget is not a challenge page;
 *  N2 a body that is binary is unreadable whatever its content type says;
 *  N3 a challenge PHRASE counts only in <title>/<h1>, or on a page with ≥ 2 structural points,
 *     and only in the visible text; vendor markers keep the 1-point bar;
 *  N4 a redirect loop has its own reason, with no "retry later";
 *  N5 a PDF is recognised by its %PDF- signature, also after a redirect;
 *  N6 map reads the sitemap of the host the root landed on;
 *  N8 resolveBrowserWs refuses before it reads the env/store.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import axios, { AxiosError, type AxiosAdapter } from "axios";
import { dispatch } from "../../src/core.js";
import { withFetchPolicy, DIRECT_FETCH_POLICY, FetchPolicyViolation } from "../../src/utils/fetch-policy.js";
import { resolveBrowserWs } from "../../src/utils/credentials.js";

const KEY = "fixture-api-key-0123456789"; // gitleaks:allow — synthetic test fixture, not a real key

/** A minimal, valid one-page PDF (byte offsets computed) whose page shows `text`. */
function makePdf(text: string): Buffer {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
const PDF = makePdf("Quarterly report on the reading service: every page was fetched with one plain request.");
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]),
  Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 37) % 256)),
]);
// One byte in three is a C0 control (1–8), no NUL: binary, but not caught by a NUL check alone.
const CONTROL_HEAVY = Buffer.from(Array.from({ length: 400 }, (_, i) => (i % 3 === 0 ? 1 + (i % 8) : 97 + (i % 26))));

const page = (title: string | null, body: string, head = ""): string =>
  `<!doctype html><html><head>${title === null ? "" : `<title>${title}</title>`}${head}</head><body>${body}</body></html>`;

// N1: an ordinary contact form protected by the Turnstile widget (script + div) — content.
const TURNSTILE_CONTACT = page("Contact us",
  `<main><h1>Contact us</h1><p>Send us a message and our support team will answer within two working days. For billing questions please include your invoice number so we can find your account quickly.</p><form action="/contact" method="post"><input name="email" type="email"><textarea name="message"></textarea><div class="cf-turnstile" data-sitekey="0x4AAAAAAAfixture"></div><button type="submit">Send</button></form><a href="/about">About us</a></main>`,
  `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`);
const ABOUT = page("About us", `<main><h1>About us</h1><p>${"We are a small team that builds tools for reading the web, based in a quiet office near the river. ".repeat(3)}</p></main>`);
// N3 fixtures.
const CART_HELP = page("Shopping cart help",
  `<main><h1>Shopping cart help</h1><p>If items disappear from your cart when you move between pages, enable cookies for this shop in your browser settings, then add the items again. Your saved addresses and order history are not affected.</p></main>`);
// N3 rows are > 200 chars of HTML: below that, http.ts detectJsHeavyContent calls any page a JS shell.
const TITLE_ACCESS_DENIED = page("Access denied", `<h2>Access denied</h2><p>You do not have permission to view this resource on this server. If you believe this is an error, contact the site owner and quote the reference number below.</p><p>Reference 18.2f3c1702.1733900000.5e6f7a8b</p>`);
const SCRIPT_ONLY_PHRASE = page(null,
  `<h1>Opening hours</h1><p>Monday to Friday from nine to six, Saturday from ten to two, closed on Sunday and on public holidays. Call the front desk for urgent requests or to book an appointment.</p><script>window.cookieNotice="Please enable cookies to keep your basket";</script>`);
const UNTITLED_VERIFY = `<html><body><p>Please verify you are a human to continue to the site. This check runs once per visit and keeps automated traffic away from the shop.</p><p>Thank you for your patience. Reference 7d1e-44a2</p></body></html>`;
const PX_SITE_TITLE = page("Example Store",
  `<div class="wrap"><div class="box"><div id="px-captcha"></div><p>Press &amp; Hold to confirm you are a human (and not a bot).</p></div></div>`);

type Fx = { ct: string; body: string | Buffer; finalUrl?: string; error?: () => Error };
const BODIES: Record<string, Fx> = {
  // N1
  "https://contact.example.com/": { ct: "text/html", body: TURNSTILE_CONTACT },
  "https://contact.example.com/about": { ct: "text/html", body: ABOUT },
  // N2
  "https://files.example.com/image.txt": { ct: "text/plain", body: PNG },
  "https://files.example.com/noct": { ct: "", body: PNG },
  "https://files.example.com/page.html": { ct: "text/html", body: PNG },
  "https://files.example.com/ctl.json": { ct: "application/json", body: CONTROL_HEAVY },
  "https://files.example.com/table.tsv": { ct: "text/plain; charset=utf-8", body: "name\tsize\r\nalpha\t12\r\nbeta\t7\r\n" },
  // N3
  "https://cart.example.com/help": { ct: "text/html", body: CART_HELP },
  "https://denied.example.com/": { ct: "text/html", body: TITLE_ACCESS_DENIED },
  "https://hours2.example.com/": { ct: "text/html", body: SCRIPT_ONLY_PHRASE },
  "https://verify.example.com/": { ct: "text/html", body: UNTITLED_VERIFY },
  "https://pxstore.example.com/": { ct: "text/html", body: PX_SITE_TITLE },
  // N4
  "https://loop.example.com/": { ct: "", body: "", error: () => new AxiosError("Maximum number of redirects exceeded", "ERR_FR_TOO_MANY_REDIRECTS") },
  // N5
  "https://docs.example.com/report.pdf": { ct: "application/octet-stream", body: PDF, finalUrl: "https://docs.example.com/download?id=1" },
  "https://docs.example.com/download?id=2": { ct: "binary/octet-stream", body: PDF, finalUrl: "https://cdn.example.com/files/report.pdf" },
  "https://docs.example.com/download?id=3": { ct: "application/octet-stream", body: PDF },
  "https://docs.example.com/blob": { ct: "application/octet-stream", body: PNG },
  // N6: the old host has no sitemap; the root redirects to the new host, whose robots.txt names its sitemap.
  "https://oldsite.example.com/": { ct: "text/html", body: page("New site", `<main><h1>New site</h1><p>${"Welcome to the new site. ".repeat(10)}</p></main>`), finalUrl: "https://www.newsite.example.org/" },
  "https://www.newsite.example.org/robots.txt": { ct: "text/plain", body: "User-agent: *\nAllow: /\nSitemap: https://www.newsite.example.org/sitemap.xml\n" },
  "https://www.newsite.example.org/sitemap.xml": { ct: "application/xml", body: `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://www.newsite.example.org/docs/start</loc></url><url><loc>https://www.newsite.example.org/docs/api</loc></url></urlset>` },
};
const adapter: AxiosAdapter = async (config) => {
  const fx = BODIES[String(config.url)];
  if (!fx) throw new AxiosError("Request failed with status code 404", "ERR_BAD_RESPONSE", config, {}, { status: 404, data: "", headers: {}, config, statusText: "404" } as never);
  if (fx.error) { const e = fx.error() as AxiosError; e.config = config; throw e; }
  const data = typeof fx.body === "string" && fx.ct.startsWith("text/html") ? fx.body : Buffer.from(fx.body as string | Buffer);
  return { data, status: 200, statusText: "200", headers: { "content-type": fx.ct }, config, request: { res: { responseUrl: fx.finalUrl ?? String(config.url) } } } as never;
};
const original = axios.defaults.adapter;
let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  axios.defaults.adapter = adapter;
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ code: 0, data: { list: [] } })));
});
afterEach(() => { axios.defaults.adapter = original; vi.restoreAllMocks(); });

const run = (name: string, args: Record<string, unknown>) => withFetchPolicy(DIRECT_FETCH_POLICY, () => dispatch(name, args, KEY));
const parse = (out: string) => JSON.parse(out.replace(/^[^{]*/, ""));
const extractJson = async (url: string) => parse(await run("novada_extract", { url, format: "json" }));

describe("N1 — a Turnstile form widget is not a challenge page", () => {
  it("extract: a short contact page with a Turnstile widget → content", async () => {
    const js = await extractJson("https://contact.example.com/");
    expect(js.status, JSON.stringify(js)).toBe("ok");
    expect(js.content).toMatch(/support team will answer/);
  });
  it("crawl from the contact page reads it and follows its link", async () => {
    const js = parse(await run("novada_crawl", { url: "https://contact.example.com/", max_pages: 3, format: "json" }));
    expect(js.status, JSON.stringify(js)).toBe("ok");
    expect(js.pages.map((p: { url: string }) => p.url)).toEqual(["https://contact.example.com/", "https://contact.example.com/about"]);
  });
  it("map from the contact page lists its link (no 'could not be mapped')", async () => {
    const out = await run("novada_map", { url: "https://contact.example.com/" });
    expect(out).toContain("- https://contact.example.com/about");
    expect(out).not.toMatch(/could not be mapped/);
  });
});

describe("N2 — a binary body is unreadable whatever its content type says", () => {
  const rows: Array<[string, string, string | null]> = [
    ["PNG bytes labelled text/plain", "https://files.example.com/image.txt", "unreadable"],
    ["PNG bytes with no content type", "https://files.example.com/noct", "unreadable"],
    ["PNG bytes labelled text/html", "https://files.example.com/page.html", "unreadable"],
    ["control-heavy bytes (no NUL) labelled application/json", "https://files.example.com/ctl.json", "unreadable"],
    ["MIRROR: real text with tabs and CRLF", "https://files.example.com/table.tsv", null],
  ];
  for (const [label, url, reason] of rows) {
    it(`extract: ${label} → ${reason ?? "content"}`, async () => {
      const js = await extractJson(url);
      if (reason === null) { expect(js.status, JSON.stringify(js)).toBe("ok"); expect(js.content).toContain("alpha\t12"); return; }
      expect(js.status, JSON.stringify(js).slice(0, 300)).toBe("failed");
      expect(js.reason_code).toBe(reason);
    });
  }
  it("crawl: PNG bytes labelled text/html are unreadable, not a page", async () => {
    expect(parse(await run("novada_crawl", { url: "https://files.example.com/page.html", format: "json" })).reason_code).toBe("unreadable");
  });
});

describe("N3 — a challenge phrase counts in <title>/<h1>, or with ≥ 2 structural points, in visible text only", () => {
  const rows: Array<[string, string, string | null]> = [
    ["MIRROR: a short real page that mentions 'enable cookies' in body text", "https://cart.example.com/help", null],
    ["'Access denied' in <title> on a short page", "https://denied.example.com/", "ambiguous_page"],
    ["MIRROR: phrase only inside a <script>, short untitled page (2 points)", "https://hours2.example.com/", null],
    ["phrase in the visible text of a short untitled page (2 points)", "https://verify.example.com/", "ambiguous_page"],
    ["vendor marker with the site's own title (1 point, phrase only in body)", "https://pxstore.example.com/", "ambiguous_page"],
  ];
  for (const [label, url, reason] of rows) {
    it(`extract: ${label} → ${reason ?? "content"}`, async () => {
      const js = await extractJson(url);
      if (reason === null) { expect(js.status, JSON.stringify(js)).toBe("ok"); return; }
      expect(js.status, JSON.stringify(js)).toBe("failed");
      expect(js.reason_code).toBe(reason);
    });
  }
});

describe("N4 — a redirect loop has its own reason, with no 'retry later'", () => {
  it("extract → too_many_redirects, do not retry", async () => {
    const js = await extractJson("https://loop.example.com/");
    expect(js.reason_code).toBe("too_many_redirects");
    expect(js.reason).toMatch(/redirects in a loop or through too many steps/);
    expect(js.agent_instruction).toMatch(/do not retry the same URL/);
    expect(js.agent_instruction).not.toMatch(/later|connection/);
  });
  it("crawl and map name the same reason", async () => {
    expect(parse(await run("novada_crawl", { url: "https://loop.example.com/", format: "json" })).reason_code).toBe("too_many_redirects");
    expect(await run("novada_map", { url: "https://loop.example.com/" })).toMatch(/redirects in a loop/);
  });
});

describe("N5 — a PDF is recognised by its %PDF- signature, also after a redirect", () => {
  const rows: Array<[string, string]> = [
    [".pdf address redirected to /download served as octet-stream", "https://docs.example.com/report.pdf"],
    ["/download redirected to a .pdf address served as binary/octet-stream", "https://docs.example.com/download?id=2"],
    ["no .pdf anywhere, octet-stream, PDF bytes", "https://docs.example.com/download?id=3"],
  ];
  for (const [label, url] of rows) {
    it(`extract: ${label} → read as PDF`, async () => {
      const js = await extractJson(url);
      expect(js.status, JSON.stringify(js)).toBe("ok");
      expect(js.source).toBe("pdf");
      expect(js.content).toMatch(/Quarterly report on the reading service/);
    });
  }
  it("MIRROR: octet-stream bytes without the signature stay unreadable", async () => {
    expect((await extractJson("https://docs.example.com/blob")).reason_code).toBe("unreadable");
  });
});

describe("N6 — map reads the sitemap of the host the root landed on", () => {
  it("a moved root → sitemap of the final host, its URLs listed", async () => {
    const out = await run("novada_map", { url: "https://oldsite.example.com/" });
    expect(out).toContain("root_final_url: https://www.newsite.example.org/");
    expect(out).toMatch(/source:sitemap/);
    expect(out).toContain("- https://www.newsite.example.org/docs/start");
    expect(out).toContain("- https://www.newsite.example.org/docs/api");
  });
});

describe("N8 — resolveBrowserWs refuses before it reads the env/store", () => {
  it("NOVADA_BROWSER_WS set: returned without a policy, refused under it (no fetch)", async () => {
    const prev = process.env.NOVADA_BROWSER_WS;
    process.env.NOVADA_BROWSER_WS = "wss://fixture.example/ws";
    try {
      await expect(resolveBrowserWs("lookup-key-browser-08")).resolves.toBe("wss://fixture.example/ws");
      await expect(withFetchPolicy(DIRECT_FETCH_POLICY, () => resolveBrowserWs("lookup-key-browser-08"))).rejects.toBeInstanceOf(FetchPolicyViolation);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.NOVADA_BROWSER_WS; else process.env.NOVADA_BROWSER_WS = prev;
    }
  });
});
