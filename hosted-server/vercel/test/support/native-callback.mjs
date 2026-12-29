/** Test support: the app callback URL a native-app success page opens (POST /authorize → 200). */
import assert from "node:assert/strict";

const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/** Asserts exactly one meta refresh, immediate, and a fallback link to the same URL; returns that URL. */
export async function nativeCallbackUrl(res) {
  const html = await res.text();
  assert.equal(res.status, 200, html.slice(0, 200));
  assert.equal(res.headers.get("location"), null, "the page does the hand-off, so there is no second one");
  assert.equal(html.split(/http-equiv/i).length, 2, "exactly one meta refresh");
  const url = decode(html.match(/<meta http-equiv="refresh" content="0;url=([^"]*)">/)[1]);
  const link = html.match(/<a class="[^"]*" href="([^"]*)">Open [^<]+<\/a>/);
  assert.equal(decode(link[1]), url, "the fallback link opens the same URL");
  return url;
}
