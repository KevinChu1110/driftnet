import { createCipheriv, createECDH, createHmac, createPrivateKey, generateKeyPairSync, randomBytes, sign, type JsonWebKey } from "node:crypto";
import type { Store } from "@driftnet/core";

/**
 * Web Push: notifications on the phones and computers that turned them on, with no app and no
 * third-party service of ours. Each catalogue has its own VAPID key pair (kept in its own
 * database), and the browser's push service delivers. Payloads are encrypted for the device
 * (RFC 8291, aes128gcm), so the push service can't read them.
 */

export const VAPID_STATE = "push:vapid";
export const SUBS_STATE = "push:subscriptions";
const MAX_SUBSCRIPTIONS = 20;
const TIMEOUT_MS = 10_000;
/** The VAPID "sub": who to contact about these pushes. Apple refuses one that isn't https: or mailto:. */
const CONTACT = "https://github.com/KevinChu1110/driftnet";

/**
 * Where a subscription may point: the browsers' push services. A subscription's endpoint comes
 * from whoever subscribed, so anything else would let them make this server post to any address.
 */
// Chrome on desktop still hands out legacy addresses like jmt17.google.com/fcm/send/…: any Google host is Google's.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^[a-z0-9-]+\.google\.com$/, /^[a-z0-9-]+\.push\.apple\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/];

export interface PushSubscription {
  endpoint: string;
  /** The device's P-256 public key, base64url (65 bytes uncompressed). */
  p256dh: string;
  /** Its 16-byte auth secret, base64url. */
  auth: string;
  /** "iPhone", "Chrome on Mac": what the settings list shows. */
  label: string;
  createdAt: string;
}

export interface PushMessage {
  title: string;
  body: string;
  /** Opened when the notification is tapped: a path on this catalogue. */
  url: string;
  /** Notifications with the same tag replace each other (one digest at a time, not a pile). */
  tag?: string;
}

const b64u = (b: Buffer) => b.toString("base64url");
const unb64u = (s: string) => Buffer.from(s, "base64url");

export function endpointAllowed(endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  return u.protocol === "https:" && !u.port && !u.username && !u.password && PUSH_HOSTS.some((h) => h.test(u.hostname));
}

/** This catalogue's VAPID key pair: made the first time, then kept. */
export function vapidKeys(store: Store): { publicKey: string; privateJwk: JsonWebKey } {
  const saved = store.getState(VAPID_STATE);
  if (saved) {
    try {
      const v = JSON.parse(saved) as { publicKey: string; privateJwk: JsonWebKey };
      if (v.publicKey && v.privateJwk?.d) return v;
    } catch {
      /* made again below */
    }
  }
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const privateJwk = privateKey.export({ format: "jwk" });
  const publicKey = b64u(Buffer.concat([Buffer.from([4]), unb64u(privateJwk.x!), unb64u(privateJwk.y!)]));
  store.setState(VAPID_STATE, JSON.stringify({ publicKey, privateJwk }));
  return { publicKey, privateJwk };
}

export function subscriptions(store: Store): PushSubscription[] {
  try {
    const list = JSON.parse(store.getState(SUBS_STATE) ?? "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function saveSubscriptions(store: Store, list: PushSubscription[]): void {
  store.setState(SUBS_STATE, JSON.stringify(list));
}

/** Adds (or refreshes) a device. Throws a message for the caller to show when it can't be used. */
export function addSubscription(store: Store, raw: unknown, label: string, now = new Date()): PushSubscription {
  const r = raw as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  const endpoint = typeof r?.endpoint === "string" ? r.endpoint : "";
  const p256dh = typeof r?.keys?.p256dh === "string" ? r.keys.p256dh : "";
  const auth = typeof r?.keys?.auth === "string" ? r.keys.auth : "";
  if (endpoint.length > 1000 || !endpointAllowed(endpoint)) throw new Error("that isn't a browser push service");
  if (unb64u(p256dh).length !== 65 || unb64u(p256dh)[0] !== 4 || unb64u(auth).length !== 16) throw new Error("the subscription's keys are malformed");
  const sub: PushSubscription = { endpoint, p256dh, auth, label: label.trim().slice(0, 60) || "This device", createdAt: now.toISOString() };
  const others = subscriptions(store).filter((s) => s.endpoint !== endpoint);
  if (others.length >= MAX_SUBSCRIPTIONS) others.shift();
  saveSubscriptions(store, [...others, sub]);
  return sub;
}

export function removeSubscription(store: Store, endpoint: string): boolean {
  const list = subscriptions(store);
  const left = list.filter((s) => s.endpoint !== endpoint);
  if (left.length === list.length) return false;
  saveSubscriptions(store, left);
  return true;
}

const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();

/**
 * Encrypts a payload for one device (RFC 8291 over RFC 8188 aes128gcm, one record).
 * `salt` and `asPrivate` are for tests; normally both are fresh per message.
 */
export function encryptPayload(plaintext: Buffer, sub: { p256dh: string; auth: string }, fixed: { salt?: Buffer; asPrivate?: Buffer } = {}): Buffer {
  const uaPublic = unb64u(sub.p256dh);
  const authSecret = unb64u(sub.auth);
  const ecdh = createECDH("prime256v1");
  if (fixed.asPrivate) ecdh.setPrivateKey(fixed.asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const prkKey = hmac(authSecret, shared);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1])]));
  const salt = fixed.salt ?? randomBytes(16);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01", "binary")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01", "binary")).subarray(0, 12);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  // 0x02: the last (and only) record.
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

/** The VAPID Authorization header for one push service. */
export function vapidAuthorization(endpoint: string, keys: { publicKey: string; privateJwk: JsonWebKey }, now = Date.now()): string {
  const header = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: CONTACT })));
  const key = createPrivateKey({ key: keys.privateJwk, format: "jwk" });
  const signature = sign("sha256", Buffer.from(`${header}.${claims}`), { key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${header}.${claims}.${b64u(signature)}, k=${keys.publicKey}`;
}

export interface PushResult {
  label: string;
  ok: boolean;
  gone?: boolean;
  error?: string;
}

/**
 * Sends one message to every device that turned notifications on. A device its push service
 * says is gone (404/410: unsubscribed, app removed) is forgotten.
 */
export async function pushToAll(store: Store, msg: PushMessage): Promise<PushResult[]> {
  const subs = subscriptions(store);
  if (!subs.length) return [];
  const keys = vapidKeys(store);
  const payload = Buffer.from(JSON.stringify(msg));
  const results = await Promise.all(
    subs.map(async (s): Promise<PushResult> => {
      if (!endpointAllowed(s.endpoint)) return { label: s.label, ok: false, gone: true, error: "not a push service" };
      try {
        const r = await fetch(s.endpoint, {
          method: "POST",
          headers: {
            authorization: vapidAuthorization(s.endpoint, keys),
            "content-encoding": "aes128gcm",
            "content-type": "application/octet-stream",
            ttl: "86400",
            urgency: "normal",
            ...(msg.tag ? { topic: msg.tag.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) } : {}),
          },
          body: new Uint8Array(encryptPayload(payload, s)),
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (r.status === 404 || r.status === 410) return { label: s.label, ok: false, gone: true, error: `gone (${r.status})` };
        return r.ok ? { label: s.label, ok: true } : { label: s.label, ok: false, error: `push service said ${r.status}` };
      } catch (err) {
        return { label: s.label, ok: false, error: (err as Error).message };
      }
    }),
  );
  const gone = new Set(subs.filter((_, i) => results[i]!.gone).map((s) => s.endpoint));
  if (gone.size)
    saveSubscriptions(
      store,
      subscriptions(store).filter((s) => !gone.has(s.endpoint)),
    );
  return results;
}
