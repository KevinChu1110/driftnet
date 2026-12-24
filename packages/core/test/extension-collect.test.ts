import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

/** What the extension sends for a right-clicked link. The function runs as in the page: serialised, with nothing but the page's own globals. */
async function sentFor(link: string): Promise<string> {
  const { collectPage } = await import(new URL("../../../apps/chrome-extension/collect.js", import.meta.url).href);
  const body = { innerText: "A page", querySelectorAll: () => [] };
  const page = {
    URL,
    setTimeout,
    location: new URL("https://blog.example/post"),
    window: { getSelection: () => "" },
    document: { title: "A page", body, querySelector: () => null, querySelectorAll: () => [] },
  };
  return (await runInNewContext(`(${collectPage})`, page)(link)).url;
}

test("extension: a link through Google's redirector becomes its target, on google.com and Google's regional domains only", async () => {
  const target = "https://target.test/a";
  const via = (host: string, param = "q") => `https://${host}/url?sa=t&${param}=${encodeURIComponent(target)}`;
  for (const host of ["google.com", "www.google.com", "www.google.com.tw", "www.google.co.jp", "www.google.de", "google.com.hk", "www.google.cat"]) {
    assert.equal(await sentFor(via(host)), target, host);
    assert.equal(await sentFor(via(host, "q=&url")), target, `${host}, the address in url`);
  }
  for (const host of ["evilgoogle.com", "notgoogle.com.tw", "google.com.evil.test", "www.google.evil", "google.zz", "google.com.zz", "google.co.de", "google.test", "google.com.tw.evil.test"]) {
    const link = via(host);
    assert.equal(await sentFor(link), link, host);
  }
  const elsewhere = `https://www.google.com.tw/search?q=${encodeURIComponent(target)}`;
  assert.equal(await sentFor(elsewhere), elsewhere, "a search is not a redirect");
});
