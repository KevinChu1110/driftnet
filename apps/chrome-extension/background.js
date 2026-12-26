import { sendToApp } from "./app.js";
import { collectPage } from "./collect.js";

const t = (key, ...subs) => chrome.i18n.getMessage(key, subs);

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "link", title: t("menuLink"), contexts: ["link"] });
    chrome.contextMenus.create({ id: "selection", title: t("menuSelection"), contexts: ["selection"] });
    chrome.contextMenus.create({ id: "page", title: t("menuPage"), contexts: ["page"] });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (tab?.id === undefined) return;
  // The text of a link is not its title: the app looks that up.
  void send(tab.id, info.menuItemId === "link" ? info.linkUrl : undefined);
});

// The popup asks the worker to send, so the request survives the popup closing.
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === "send-tab") {
    void send(msg.tabId).then(reply);
    return true;
  }
  return false;
});

async function settings() {
  // A local install is the default; change it in the settings for a remote server.
  const { serverUrl = "http://localhost:8787", token = "" } = await chrome.storage.local.get(["serverUrl", "token"]);
  const url = serverUrl.replace(/\/+$/, "");
  // The token travels with every request: only loopback may use plain http (the settings page checks this too,
  // but a stored value from an older version or another tool must not send it in the clear).
  try {
    const u = new URL(url);
    if (u.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return { serverUrl: "", token: "" };
  } catch {
    return { serverUrl: "", token: "" };
  }
  return { serverUrl: url, token };
}

/** Send what the user clicked to the app, to their own server, or to both, as they set it up. */
async function send(tabId, linkUrl) {
  await setStatus({ state: "sending" }, tabId);
  const { app, alsoServer } = await chrome.storage.local.get(["app", "alsoServer"]);
  if (!app) return await setStatus(await sendToServer(tabId, linkUrl), tabId);
  const [toApp, toServer] = await Promise.all([sendLinkToApp(app, tabId, linkUrl), alsoServer ? sendToServer(tabId, linkUrl) : null]);
  if (!toServer) return await setStatus(toApp, tabId);
  if (toApp.state === "done" && toServer.state === "done") return await setStatus({ ...toServer, app: true }, tabId);
  // One of them failed: say how each went, so nobody has to guess what was saved.
  const part = (s, done) => (s.state === "done" ? t(done) : s.message);
  const message = `${t("appPart", part(toApp, "appSent"))}\n${t("serverPart", part(toServer, "saved"))}`;
  return await setStatus({ state: "error", message, help: toServer.help }, tabId);
}

/** Only the address and title go to the app; the page itself is not read. */
async function sendLinkToApp(app, tabId, linkUrl) {
  try {
    const error = await sendToApp(app, linkUrl ? { url: linkUrl } : await chrome.tabs.get(tabId));
    return error ? { state: "error", message: t(error) } : { state: "done", app: true };
  } catch (err) {
    return { state: "error", message: `${t("failed")}: ${err.message}` };
  }
}

/** Read the tab (only now, on the user's click) and post it to the user's server. Resolves to the status to show. */
async function sendToServer(tabId, linkUrl) {
  try {
    const { serverUrl, token } = await settings();
    if (!serverUrl) return { state: "error", message: t("notConfigured") };

    let page;
    try {
      // Arguments must be JSON: undefined is not, so "no link" travels as null.
      [{ result: page }] = await chrome.scripting.executeScript({ target: { tabId }, func: collectPage, args: [linkUrl ?? null] });
    } catch (err) {
      // Browser pages (chrome://, the Web Store) are off-limits to every extension; say so.
      // Anything else is a real failure and keeps its message.
      const restricted = /cannot be scripted|cannot access|chrome:\/\/|extensions gallery/i.test(err.message);
      return { state: "error", message: restricted ? t("cantReadPage") : `${t("failed")}: ${err.message}` };
    }
    if (!page) return { state: "error", message: `${t("failed")}: the page returned nothing` };

    let res;
    try {
      res = await fetch(`${serverUrl}/api/ingest`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({
          url: page.url,
          page: { title: page.title, text: page.text, links: page.links },
          platform: "chrome",
          chat: "browser",
        }),
      });
    } catch {
      // fetch only throws when nothing answered (not running, wrong address, offline): "Failed to fetch" helps nobody.
      const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(serverUrl);
      return { state: "error", message: local ? t("unreachableLocal") : t("unreachableRemote", serverUrl), help: t("helpUrl") };
    }
    if (!res.ok) {
      // The server says why (blocked address, bad token…); show that, not just a status code.
      const reason = await res
        .json()
        .then((b) => b.error)
        .catch(() => "");
      throw new Error(`HTTP ${res.status}${res.status === 401 ? " — check the token" : reason ? ` — ${reason}` : ""}`);
    }
    const [result] = await res.json();
    return { state: "done", result, serverUrl };
  } catch (err) {
    return { state: "error", message: `${t("failed")}: ${err.message}` };
  }
}

async function setStatus(status, tabId) {
  await chrome.storage.session.set({ status: { ...status, at: Date.now() } });
  const badge = { sending: ["…", "#888888"], done: ["✓", "#2e7d32"], error: ["!", "#c62828"] }[status.state];
  await chrome.action.setBadgeText({ tabId, text: badge[0] });
  await chrome.action.setBadgeBackgroundColor({ tabId, color: badge[1] });
  if (status.state === "done") setTimeout(() => chrome.action.setBadgeText({ tabId, text: "" }), 4000);
  return status;
}
