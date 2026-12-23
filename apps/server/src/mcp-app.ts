/**
 * MCP App UI (SEP-1865, `io.modelcontextprotocol/ui`) for driftnet.
 *
 * Served as a single self-contained HTML document under `ui://driftnet/cards.html`
 * with MIME type `text/html;profile=mcp-app`. Renders interactive cards for
 * `driftnet_search_items`, `driftnet_get_item`, and `driftnet_save_link` inside
 * MCP hosts (Antigravity, Claude, ChatGPT, IDEs) with live host theming,
 * auto-resize, drill-down detail view, and in-pane search via `tools/call`.
 */

import { readFileSync } from "node:fs";

export const MCP_APP_URI = "ui://driftnet/cards.html";
export const MCP_APP_MIME = "text/html;profile=mcp-app";

export const MCP_APP_INLINE_META = {
  ui: { resourceUri: MCP_APP_URI },
  "ui/resourceUri": MCP_APP_URI,
} as const;

export const MCP_APP_PANE_META = {
  ui: { resourceUri: MCP_APP_URI },
  "ui/resourceUri": MCP_APP_URI,
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "driftnet" },
      { type: "global", title: "driftnet" },
    ],
  },
} as const;

/** The npm build injects DRIFTNET_VERSION; from source, read package.json. */
function defaultVersion(): string {
  if (process.env.DRIFTNET_VERSION) return process.env.DRIFTNET_VERSION;
  try {
    return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
  } catch {
    return "dev";
  }
}

export function renderMcpAppHtml(version: string = defaultVersion()): string {
  const versionJson = JSON.stringify(String(version)).replace(/</g, "\\u003c");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>driftnet</title>
<style>
  :root {
    --bg: var(--color-background-primary, #ffffff);
    --bg-2: var(--color-background-secondary, #f7f7f8);
    --bg-3: var(--color-background-tertiary, #efefef);
    --text: var(--color-text-primary, #111827);
    --text-2: var(--color-text-secondary, #4b5563);
    --text-3: var(--color-text-tertiary, #6b7280);
    --border: var(--color-border-primary, #e5e7eb);
    --accent: var(--color-text-info, #2563eb);
    --accent-bg: var(--color-background-info, #eff6ff);
    --warn: var(--color-text-warning, #b45309);
    --warn-bg: var(--color-background-warning, #fef3c7);
    --danger: var(--color-text-danger, #dc2626);
    --on-accent: #ffffff;
    --font: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans TC", sans-serif);
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: var(--color-background-primary, #111318);
      --bg-2: var(--color-background-secondary, #1a1d24);
      --bg-3: var(--color-background-tertiary, #232833);
      --text: var(--color-text-primary, #f3f4f6);
      --text-2: var(--color-text-secondary, #d1d5db);
      --text-3: var(--color-text-tertiary, #9ca3af);
      --border: var(--color-border-primary, #2a303c);
      --accent: var(--color-text-info, #60a5fa);
      --accent-bg: var(--color-background-info, rgba(96, 165, 250, 0.14));
      --warn: var(--color-text-warning, #fbbf24);
      --warn-bg: var(--color-background-warning, rgba(251, 191, 36, 0.14));
      --on-accent: #0b1220; /* dark text on the light dark-mode accent: >= 4.5:1 */
    }
  }
  :root[data-theme="dark"] { --on-accent: #0b1220; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 12px;
    background: var(--bg);
    color: var(--text);
    font: 13.5px/1.5 var(--font);
  }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  .bar {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 10px;
  }
  .brand {
    font-weight: 700;
    font-size: 13px;
    letter-spacing: -0.01em;
    color: var(--text);
    white-space: nowrap;
  }
  .search {
    flex: 1;
    min-width: 0;
    padding: 6px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg-2);
    color: var(--text);
    font: inherit;
    font-size: 13px;
  }
  .search:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
  .btn {
    padding: 5px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg-2);
    color: var(--text);
    font: inherit;
    font-size: 12.5px;
    cursor: pointer;
    white-space: nowrap;
  }
  .btn:hover { border-color: var(--accent); color: var(--accent); }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  .btn.primary:hover { opacity: 0.9; color: var(--on-accent); }
  .btn:disabled { opacity: 0.6; cursor: default; }
  .status { font-size: 12px; color: var(--text-2); margin-bottom: 8px; }
  .status.err { color: var(--danger); display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: 10px;
  }
  .card {
    background: var(--bg-2);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    cursor: pointer;
    transition: border-color 0.12s ease;
  }
  .card:hover { border-color: var(--accent); }
  .card:focus-visible, .btn:focus-visible, .name:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .top {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
  }
  .name {
    font-weight: 600;
    font-size: 14px;
    color: var(--text);
    line-height: 1.3;
    word-break: break-word;
  }
  .badge {
    font-size: 12px;
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--bg-3);
    color: var(--text-2);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .badge.must { background: var(--warn-bg); color: var(--warn); font-weight: 600; }
  .one { margin: 0; color: var(--text-2); font-size: 13px; }
  .tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 2px; }
  .tag {
    font-size: 12px;
    padding: 1px 6px;
    border-radius: 5px;
    background: var(--accent-bg);
    color: var(--accent);
  }
  .meta {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    margin-top: auto;
    padding-top: 4px;
    font-size: 12px;
    color: var(--text-2);
  }
  .detail {
    background: var(--bg-2);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .detail h2 { margin: 0; font-size: 16px; line-height: 1.3; }
  .sec-title {
    font-size: 12px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-3);
    margin: 0 0 4px;
  }
  .detail ul { margin: 0; padding-left: 18px; color: var(--text-2); }
  .detail li { margin: 2px 0; }
  .try {
    display: block;
    background: var(--bg-3);
    padding: 7px 10px;
    border-radius: 7px;
    font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
    overflow-x: auto;
    color: var(--text);
  }
  .actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .empty { text-align: center; padding: 28px 12px; color: var(--text-2); }
</style>
</head>
<body>
  <div id="root"><div class="empty" id="boot">Loading driftnet…</div></div>
<script>
(() => {
  const PROTOCOL = "2026-01-26";
  let nextId = 1;
  const pending = new Map();
  let hostCaps = {};
  let state = { mode: "loading", query: "", corrected: "", suggested: "", items: [], item: null, prevItems: null, error: "" };

  const STRINGS = {
    en: {
      loading: "Loading driftnet…", toolError: "Tool error", wrong: "Something went wrong", searchFailed: "Search failed",
      loadFailed: "Could not load item", back: "← Back", mustSee: "★ Must-see", whatYoullSee: "What you'll see",
      whyHere: "Why it's here", highlights: "Highlights", useCases: "Use cases", tryIt: "Try it", note: "Note",
      shared: "shared {n}×", openLink: "Open link ↗", openInApp: "Open in driftnet", searchLabel: "Search catalogue",
      searchPh: "Search catalogue…", search: "Search", searching: "Searching…", retry: "Retry",
      showingFor: "Showing results for “{q}”", didYouMean: "Did you mean “{q}”?", searchSuggested: "Search for “{q}”", noMatch: "No matching items.",
    },
    "zh-TW": {
      loading: "載入 driftnet 中…", toolError: "工具發生錯誤", wrong: "發生錯誤", searchFailed: "搜尋失敗",
      loadFailed: "無法載入項目", back: "← 返回", mustSee: "★ 必看", whatYoullSee: "你會看到什麼",
      whyHere: "為何收錄", highlights: "亮點", useCases: "使用情境", tryIt: "試試看", note: "備註",
      shared: "被分享 {n} 次", openLink: "開啟連結 ↗", openInApp: "在 driftnet 開啟", searchLabel: "搜尋收藏",
      searchPh: "搜尋收藏…", search: "搜尋", searching: "搜尋中…", retry: "重試",
      showingFor: "顯示「{q}」的結果", didYouMean: "你要找的是不是「{q}」？", searchSuggested: "搜尋「{q}」", noMatch: "找不到符合的項目。",
    },
  };
  let locale = "en";
  const pickLocale = (l) => {
    const x = String(l || "").toLowerCase();
    return x.startsWith("zh") && !/(cn|sg|hans)/.test(x) ? "zh-TW" : "en";
  };
  const t = (key, vars) => {
    let out = (STRINGS[locale] && STRINGS[locale][key]) || STRINGS.en[key] || key;
    if (vars) for (const k of Object.keys(vars)) out = out.split("{" + k + "}").join(String(vars[k]));
    return out;
  };
  const setLocale = (l) => { locale = pickLocale(l); document.documentElement.lang = locale === "zh-TW" ? "zh-Hant" : "en"; };
  setLocale(navigator.language);

  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const safeUrl = (u) => {
    try { const p = new URL(String(u ?? "")); return p.protocol === "http:" || p.protocol === "https:" ? p.href : ""; }
    catch { return ""; }
  };
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\\./, ""); } catch { return ""; } };
  const fmtStars = (n) => n == null ? "" : "★ " + (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\\.0$/, "") + "k" : n);

  // Prefer the embedding page's origin (from the referrer) over "*". Some hosts load the
  // view through an opaque sandbox proxy that exposes no referrer; only then do we fall back to "*".
  const targetOrigin = (() => {
    try { const o = new URL(document.referrer).origin; return o && o !== "null" ? o : "*"; } catch { return "*"; }
  })();
  function post(msg) {
    if (window.parent && window.parent !== window) window.parent.postMessage(msg, targetOrigin);
  }

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + " timed out")); }, 15000);
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      post({ jsonrpc: "2.0", id, method, params: params ?? {} });
    });
  }

  function notify(method, params) {
    post({ jsonrpc: "2.0", method, params: params ?? {} });
  }

  function applyHostContext(ctx) {
    if (!ctx) return;
    if (typeof ctx.locale === "string") {
      const before = locale;
      setLocale(ctx.locale);
      if (before !== locale && state.mode !== "loading") render();
    }
    if (ctx.theme === "dark" || ctx.theme === "light") document.documentElement.dataset.theme = ctx.theme;
    const vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === "object") {
      for (const [k, v] of Object.entries(vars)) {
        if (typeof k === "string" && k.startsWith("--") && typeof v === "string") {
          document.documentElement.style.setProperty(k, v);
        }
      }
    }
  }

  function reportSize() {
    const h = Math.min(800, Math.max(120, Math.ceil(document.documentElement.scrollHeight)));
    notify("ui/notifications/size-changed", { height: h });
  }

  function applyResult(result) {
    if (!result) return;
    if (result.isError) {
      const msg = Array.isArray(result.content) && result.content[0] && result.content[0].text ? result.content[0].text : t("toolError");
      state = { ...state, mode: "error", error: msg };
      render();
      return;
    }
    const sc = result.structuredContent;
    if (sc && Array.isArray(sc.items)) {
      const wasList = state.mode === "list";
      state = { ...state, mode: "list", items: sc.items, corrected: sc.corrected || "", suggested: sc.suggested || "", item: null, prevItems: null, error: "" };
      if (wasList && document.getElementById("results")) renderResults(); else render();
      return;
    }
    if (sc && sc.item && typeof sc.item === "object") {
      state = { ...state, mode: "detail", item: sc.item, error: "" };
      render();
      return;
    }
  }

  async function openExternal(url) {
    const clean = safeUrl(url);
    if (!clean) return;
    if (hostCaps.openLinks) {
      try { await request("ui/open-link", { url: clean }); return; } catch {}
    }
    window.open(clean, "_blank", "noopener,noreferrer");
  }

  async function runSearch(query) {
    if (!hostCaps.serverTools) return;
    state.query = query;
    state.error = "";
    state.suggested = "";
    state.busy = true;
    renderResults();
    try {
      const args = query.trim() ? { query: query.trim(), limit: 15 } : { limit: 15 };
      const res = await request("tools/call", { name: "driftnet_search_items", arguments: args });
      state.busy = false;
      if (res && res.isError) {
        // Keep the previous list on screen and offer a retry instead of replacing it with an error page.
        state.error = (Array.isArray(res.content) && res.content[0] && res.content[0].text) || t("searchFailed");
        renderResults();
      } else {
        applyResult(res);
      }
    } catch (err) {
      state.busy = false;
      state.error = (err && err.message) || t("searchFailed");
      renderResults();
    }
  }

  async function openItem(id) {
    if (!hostCaps.serverTools) return;
    state.prevItems = state.items;
    try {
      const res = await request("tools/call", { name: "driftnet_get_item", arguments: { id } });
      applyResult(res);
    } catch (err) {
      state.error = err.message || t("loadFailed");
      render();
    }
  }

  function render() {
    const root = document.getElementById("root");
    const canSearch = Boolean(hostCaps.serverTools);

    if (state.mode === "loading") {
      root.innerHTML = '<div class="empty">' + esc(t("loading")) + "</div>";
      reportSize();
      return;
    }

    if (state.mode === "error") {
      root.innerHTML = '<div class="empty">' + esc(state.error || t("wrong")) + "</div>";
      reportSize();
      return;
    }

    if (state.mode === "detail" && state.item) {
      const it = state.item;
      const href = safeUrl(it.url);
      const pageHref = safeUrl(it.page_url);
      const sec = (title, html) => html ? '<div><div class="sec-title">' + esc(title) + "</div>" + html + "</div>" : "";
      const list = (arr) => Array.isArray(arr) && arr.length ? "<ul>" + arr.map((x) => "<li>" + esc(x) + "</li>").join("") + "</ul>" : "";
      const tags = (it.tags || []).map((t) => '<span class="tag">#' + esc(t) + "</span>").join("");
      const meta = [it.category, fmtStars(it.stars), it.shared ? t("shared", { n: it.shared }) : "", it.added].filter(Boolean).join(" · ");
      root.innerHTML =
        (state.prevItems ? '<div class="bar"><button type="button" class="btn" data-act="back">' + esc(t("back")) + '</button><span class="brand">driftnet</span></div>' : "") +
        '<article class="detail">' +
          '<div class="top"><h2>' + esc(it.name) + '</h2>' +
            (it.worth === "must-see" ? '<span class="badge must">' + esc(t("mustSee")) + '</span>' : '<span class="badge">' + esc(it.category || it.kind || "") + "</span>") +
          "</div>" +
          (it.one_liner ? '<p class="one">' + esc(it.one_liner) + "</p>" : "") +
          sec(t("whatYoullSee"), it.demo ? '<p class="one">' + esc(it.demo) + "</p>" : "") +
          sec(t("whyHere"), it.why ? '<p class="one">' + esc(it.why) + "</p>" : "") +
          sec(t("highlights"), list(it.highlights)) +
          sec(t("useCases"), list(it.use_cases)) +
          sec(t("tryIt"), it.try_it ? '<code class="try">' + esc(it.try_it) + "</code>" : "") +
          sec(t("note"), it.note ? '<p class="one">' + esc(it.note) + "</p>" : "") +
          (tags ? '<div class="tags">' + tags + "</div>" : "") +
          '<div class="actions">' +
            (href ? '<button type="button" class="btn primary" data-open="' + esc(href) + '">' + esc(t("openLink")) + '</button>' : "") +
            (pageHref ? '<button type="button" class="btn" data-open="' + esc(pageHref) + '">' + esc(t("openInApp")) + '</button>' : "") +
            '<span class="status" style="margin:0">' + esc(meta) + "</span>" +
          "</div>" +
        "</article>";
      reportSize();
      return;
    }

    // Full list view: the search bar is rendered once; later updates only touch #results so the input keeps focus.
    root.innerHTML =
      '<div class="bar"><span class="brand">driftnet</span>' +
        (canSearch ? '<input type="search" class="search" id="q" aria-label="' + esc(t("searchLabel")) + '" placeholder="' + esc(t("searchPh")) + '" value="' + esc(state.query) + '"><button type="button" class="btn" id="go">' + esc(t("search")) + '</button>' : "") +
      '</div><div id="results" aria-live="polite"></div>';
    renderResults();
  }

  function renderResults() {
    const box = document.getElementById("results");
    if (!box) { render(); return; }
    const canSearch = Boolean(hostCaps.serverTools);
    const go = document.getElementById("go");
    if (go) { go.disabled = Boolean(state.busy); go.textContent = state.busy ? t("searching") : t("search"); }
    const items = state.items || [];
    const header =
      (state.busy ? '<div class="status">' + esc(t("searching")) + "</div>" : "") +
      (state.corrected ? '<div class="status">' + esc(t("showingFor", { q: state.corrected })) + "</div>" : "") +
      (state.suggested ? '<div class="status">' + esc(t("didYouMean", { q: state.suggested })) + ' <button type="button" class="btn" data-act="suggested">' + esc(t("searchSuggested", { q: state.suggested })) + "</button></div>" : "") +
      (state.error ? '<div class="status err" role="alert">' + esc(state.error) + ' <button type="button" class="btn" data-act="retry">' + esc(t("retry")) + '</button></div>' : "");

    if (!items.length) {
      box.innerHTML = header + '<div class="empty">' + esc(t("noMatch")) + "</div>";
      reportSize();
      return;
    }

    box.innerHTML = header + '<div class="grid">' + items.map((it) => {
      const href = safeUrl(it.url);
      const badge = it.worth === "must-see"
        ? '<span class="badge must">★ Must-see</span>'
        : '<span class="badge">' + esc(it.category || it.kind || "") + "</span>";
      const tags = (it.tags || []).slice(0, 4).map((t) => '<span class="tag">#' + esc(t) + "</span>").join("");
      const right = [fmtStars(it.stars), it.shared > 1 ? it.shared + "×" : "", it.added].filter(Boolean).join(" · ");
      const cid = Number(it.id);
      return '<article class="card" data-id="' + esc(cid) + '"' + (canSearch ? ' tabindex="0" role="button" aria-label="' + esc(it.name) + '"' : "") + ">" +
        '<div class="top">' +
          '<a class="name" href="' + esc(href || "#") + '" data-open="' + esc(href) + '">' + esc(it.name) + "</a>" +
          badge +
        "</div>" +
        (it.one_liner ? '<p class="one">' + esc(it.one_liner) + "</p>" : "") +
        (tags ? '<div class="tags">' + tags + "</div>" : "") +
        '<div class="meta"><span>' + esc(hostOf(href)) + "</span><span>" + esc(right) + "</span></div>" +
      "</article>";
    }).join("") + "</div>";
    reportSize();
  }

  document.getElementById("root").addEventListener("click", (e) => {
    const link = e.target.closest("[data-open]");
    if (link) {
      e.preventDefault();
      e.stopPropagation();
      void openExternal(link.dataset.open);
      return;
    }
    if (e.target.closest('[data-act="back"]')) {
      state = { ...state, mode: "list", items: state.prevItems || state.items, item: null, prevItems: null };
      render();
      return;
    }
    if (e.target.closest('[data-act="retry"]')) {
      void runSearch(state.query);
      return;
    }
    if (e.target.closest('[data-act="suggested"]')) {
      const q = document.getElementById("q");
      if (q) q.value = state.suggested;
      void runSearch(state.suggested);
      return;
    }
    if (e.target.id === "go") {
      const q = document.getElementById("q");
      void runSearch(q ? q.value : "");
      return;
    }
    const card = e.target.closest("[data-id]");
    if (card && hostCaps.serverTools) {
      void openItem(Number(card.dataset.id));
    }
  });

  document.getElementById("root").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.id === "q") {
      e.preventDefault();
      void runSearch(e.target.value);
      return;
    }
    // Cards are focusable role=button elements: Enter/Space opens the detail view (links/buttons inside keep their own behaviour).
    if ((e.key === "Enter" || e.key === " ") && e.target.classList && e.target.classList.contains("card") && hostCaps.serverTools) {
      e.preventDefault();
      void openItem(Number(e.target.dataset.id));
    }
  });

  window.addEventListener("message", (event) => {
    if (window.parent && event.source !== window.parent) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
    if (msg.id !== undefined && !msg.method) {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || "RPC error"));
        else p.resolve(msg.result);
      }
      return;
    }
    if (msg.method === "ping" && msg.id !== undefined) {
      post({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    if (msg.method === "ui/notifications/tool-input") {
      const q = msg.params && msg.params.arguments && msg.params.arguments.query;
      if (typeof q === "string") state.query = q;
      return;
    }
    if (msg.method === "ui/notifications/tool-result") {
      applyResult(msg.params);
      return;
    }
    if (msg.method === "ui/notifications/host-context-changed") {
      applyHostContext(msg.params);
      return;
    }
  });

  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => reportSize()).observe(document.documentElement);
  }

  request("ui/initialize", {
    protocolVersion: PROTOCOL,
    appInfo: { name: "driftnet", version: ${versionJson} },
    appCapabilities: {},
  }).then((res) => {
    hostCaps = (res && res.hostCapabilities) || {};
    applyHostContext(res && res.hostContext);
    notify("ui/notifications/initialized", {});
    reportSize();
  }).catch(() => {
    // Running outside an MCP Apps host (e.g. preview); stay quiet.
  });
})();
</script>
</body>
</html>
`;
}
