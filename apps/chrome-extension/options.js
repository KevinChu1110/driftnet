import { APP_API, connect } from "./app.js";

const t = (key, ...subs) => chrome.i18n.getMessage(key, subs);
const $ = (id) => document.getElementById(id);

document.documentElement.lang = chrome.i18n.getUILanguage();

for (const [id, key] of [
  ["title", "settingsTitle"],
  ["appTitle", "appTitle"],
  ["codeLabel", "appCode"],
  ["connect", "appConnect"],
  ["disconnect", "appDisconnect"],
  ["alsoServerLabel", "alsoServer"],
  ["alsoServerHint", "alsoServerHint"],
  ["serverTitle", "serverTitle"],
  ["serverLabel", "serverUrl"],
  ["serverHint", "serverHint"],
  ["tokenLabel", "token"],
  ["save", "save"],
  ["privacy", "privacy"],
])
  $(id).textContent = t(key);

const saved = await chrome.storage.local.get(["serverUrl", "token"]);
$("serverUrl").value = saved.serverUrl ?? "http://localhost:8787";
$("token").value = saved.token ?? "";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

$("save").addEventListener("click", async () => {
  const result = $("result");
  const raw = $("serverUrl").value.trim();
  if (!/^https?:\/\//i.test(raw) || !URL.canParse(raw)) return void (result.textContent = t("serverHint"));
  try {
    const { origin: serverUrl, protocol, hostname } = new URL(raw);
    // The token travels with every request: only loopback may use plain http.
    if (protocol === "http:" && !LOOPBACK.has(hostname)) return void (result.textContent = t("httpsRequired"));
    // localhost is granted up front; any other server needs the user's OK.
    if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(serverUrl)) {
      const granted = await chrome.permissions.request({ origins: [`${serverUrl}/*`] });
      if (!granted) return void (result.textContent = t("permissionDenied"));
    }
    const token = $("token").value.trim();
    const res = await fetch(`${serverUrl}/api/stats`, token ? { headers: { authorization: `Bearer ${token}` } } : {}).catch(() => {
      // Nothing answered: say what to do instead of "Failed to fetch".
      throw new Error(LOOPBACK.has(hostname) ? t("unreachableLocal") : t("unreachableRemote", serverUrl));
    });
    if (res.status === 401) throw new Error(t("tokenRejected"));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const stats = await res.json();
    await chrome.storage.local.set({ serverUrl, token });
    result.textContent = t("savedOk", String(stats.items));
  } catch (err) {
    result.textContent = `${t("failed")}: ${err.message}`;
  }
});

/** With an app connected, the server is used only if the user keeps it on. */
function show({ app, alsoServer }) {
  const connected = Boolean(app);
  $("appForm").hidden = connected;
  $("disconnect").hidden = !connected;
  $("appHint").textContent = t(connected ? "appConnected" : "appHint");
  $("also").hidden = !connected;
  $("alsoServer").checked = Boolean(alsoServer);
  $("server").hidden = connected && !alsoServer;
}
const stored = () => chrome.storage.local.get(["app", "alsoServer"]);
show(await stored());

/** Someone who already sends to a server of their own must not lose that by connecting the app. */
async function usesServer() {
  const { serverUrl, token } = await chrome.storage.local.get(["serverUrl", "token"]);
  if (serverUrl) return true;
  // The default address works without ever being saved: see whether driftnet answers there.
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const res = await fetch("http://localhost:8787/api/stats", { headers, signal: AbortSignal.timeout(1500) }).catch(() => null);
  return Boolean(res && (res.ok || res.status === 401 || res.status === 403));
}

$("connect").addEventListener("click", async () => {
  const button = $("connect");
  // Asked here and not at install: only people who use the app need it.
  if (!(await chrome.permissions.request({ origins: [`${APP_API}/*`] }))) return void ($("appResult").textContent = t("permissionDenied"));
  button.disabled = true;
  const { app, error } = await connect($("code").value);
  if (!error) await chrome.storage.local.set({ app, alsoServer: await usesServer() });
  button.disabled = false;
  $("appResult").textContent = error ? t(error) : "";
  if (error) return;
  $("code").value = "";
  show(await stored());
});

$("alsoServer").addEventListener("change", async () => {
  await chrome.storage.local.set({ alsoServer: $("alsoServer").checked });
  show(await stored());
});

$("disconnect").addEventListener("click", async () => {
  await chrome.storage.local.remove(["app", "alsoServer"]);
  $("appResult").textContent = t("appRemoved");
  show({});
});
