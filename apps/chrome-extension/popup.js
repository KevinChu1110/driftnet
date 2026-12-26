const t = (key, ...subs) => chrome.i18n.getMessage(key, subs);
const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => Object.assign(document.createElement(tag), { textContent: text ?? "", ...(cls ? { className: cls } : {}) });

document.documentElement.lang = chrome.i18n.getUILanguage();
$("settings").textContent = t("openSettings");

/** Category display names come from the server, in the browser's language. */
async function categoryLabel(serverUrl, id) {
  try {
    const { token } = await chrome.storage.local.get("token");
    const ui = await (await fetch(`${serverUrl}/api/ui`, token ? { headers: { authorization: `Bearer ${token}` } } : {})).json();
    const uiLang = chrome.i18n.getUILanguage().toLowerCase().replace("_", "-");
    const lang =
      uiLang.startsWith("zh-cn") || uiLang.startsWith("zh-sg") || uiLang.startsWith("zh-hans")
        ? "zh-CN"
        : uiLang.startsWith("zh")
          ? "zh-TW"
          : uiLang.startsWith("ja")
            ? "ja"
            : uiLang.startsWith("ko")
              ? "ko"
              : uiLang.startsWith("es")
                ? "es"
                : "en";
    return ui.categories?.[id]?.[lang] ?? ui.categories?.[id]?.en ?? id;
  } catch {
    return id;
  }
}

async function render(status) {
  const box = $("status");
  box.className = `status ${status?.state ?? ""}`;
  $("item").replaceChildren();
  $("open").hidden = true;
  if (!status || status.state === "sending") return void (box.textContent = t("sending"));
  if (status.state === "error") {
    box.textContent = status.message;
    if (status.help) {
      const how = Object.assign(el("a", t("helpLink")), { href: status.help, target: "_blank", rel: "noopener" });
      box.append(" ", how);
    }
    return;
  }

  if (status.app && !status.result) return void (box.textContent = t("appSent"));

  const { item, cached } = status.result;
  const s = item.summary;
  box.textContent = cached ? t("alreadySaved") : t("saved");
  if (status.app) box.append(` ${t("appToo")}`);
  const head = el("h2", s?.name ?? item.title);
  const tags = el("div");
  tags.append(el("span", await categoryLabel(status.serverUrl, item.category), "badge"), el("span", t(`worth_${item.worth.replace("-", "_")}`) || item.worth, "badge"));
  $("item").append(head, tags);
  if (s?.oneLiner) $("item").append(el("p", s.oneLiner));
  if (s?.highlights?.length) {
    const ul = el("ul");
    for (const h of s.highlights) ul.append(el("li", h));
    $("item").append(ul);
  }
  $("open").textContent = t("openItem");
  $("open").href = `${status.serverUrl}/#item-${item.id}`;
  $("open").hidden = false;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes.status) void render(changes.status.newValue);
});

// popup.html?tab=<id> sends a specific tab (used by e2e.mjs, handy for debugging).
const forced = Number(new URLSearchParams(location.search).get("tab"));
const tabId = forced || (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id;
void render({ state: "sending" });
chrome.runtime.sendMessage({ type: "send-tab", tabId });
