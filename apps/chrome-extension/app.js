// Send links to the driftnet app on an iPhone or iPad. The app shows a code once;
// both sides derive the same token (it can only add a link) and the same key from
// it. The link is encrypted here, so driftnet's server cannot read it.

export const APP_API = "https://api.driftnetapp.com";
const te = new TextEncoder();
const SALT = "driftnet-browser-v1";

const base64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

/** Upper case, letters and digits only, 0 is O and 1 is I. Null if it cannot be a code. */
export function normalizeCode(input) {
  const code = input
    .normalize("NFKC")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/0/g, "O")
    .replace(/1/g, "I");
  return /^[A-Z2-7]{20}$/.test(code) ? code : null;
}

/** @returns {Promise<{token: string, key: string}>} both ready for chrome.storage */
export async function derive(code) {
  const material = await crypto.subtle.importKey("raw", te.encode(code), "HKDF", false, ["deriveBits"]);
  const bits = (use) => crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: te.encode(SALT), info: te.encode(use) }, material, 256);
  return {
    token: base64(await bits("token"))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, ""),
    key: base64(await bits("key")),
  };
}

/** base64(nonce || ciphertext || tag); the id is authenticated with it. */
export async function seal(link, id, keyBase64) {
  const raw = Uint8Array.from(atob(keyBase64), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(`${SALT}:${id}`) }, key, te.encode(JSON.stringify(link)));
  return base64([...iv, ...new Uint8Array(sealed)]);
}

async function call(method, token, body, api) {
  return fetch(`${api}/v1/browser-links`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

/** Say hello with a new code. Resolves to what to store, or to an error key. */
export async function connect(input, api = APP_API) {
  const code = normalizeCode(input);
  if (!code) return { error: "appBadCode" };
  const app = await derive(code);
  let res;
  try {
    res = await call("GET", app.token, null, api);
  } catch {
    return { error: "appUnreachable" };
  }
  if (res.status === 401) return { error: "appBadCode" };
  return res.ok ? { app } : { error: "appUnreachable" };
}

/** Resolves to null when the link is on its way, or to an error key. */
export async function sendToApp(app, { url, title }, api = APP_API) {
  if (!/^https?:\/\//i.test(url ?? "") || url.length > 2048) return "appCantSend";
  const id = crypto.randomUUID();
  const body = { id, sealed: await seal({ url, title: (title ?? "").slice(0, 300) }, id, app.key) };
  // The same id again after a lost answer is still one link.
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await call("POST", app.token, body, api);
    } catch {
      if (attempt < 1) continue;
      return "appUnreachable";
    }
    if (res.ok) return null;
    if (res.status === 401) return "appDisconnected";
    if (res.status === 409) return "appFull";
    if (res.status === 429) return "appSlowDown";
    return "appUnreachable";
  }
}
