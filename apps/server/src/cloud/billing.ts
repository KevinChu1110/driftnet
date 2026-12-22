import { createHmac, timingSafeEqual } from "node:crypto";
import type { ControlDb } from "./control.ts";

/**
 * Paying for driftnet cloud, through Paddle (merchant of record: it bills, handles tax, and pays out).
 *
 * The only thing a plan buys is AI: an active subscription sets the account's daily model calls,
 * anything else sets them back to 0 (no free allowance). Paddle tells us by signed webhooks; the
 * account a subscription belongs to is written by this server into the transaction's custom_data,
 * which Paddle copies onto the subscription, so a buyer can't name someone else's account.
 */

export interface PaddleOptions {
  apiKey: string;
  priceId: string;
  /** sandbox-api.paddle.com and the sandbox checkout. */
  sandbox?: boolean;
  /** Tests: a fake Paddle API. */
  apiBase?: string;
}

/** A subscription's state that grants AI. past_due keeps it while Paddle retries the card. */
const PAYING = new Set(["active", "trialing", "past_due"]);
const TIMEOUT_MS = 15_000;
/** Webhooks older than this are refused: a captured one can't be played back later. */
const SIGNATURE_TOLERANCE_S = 300;

export class Paddle {
  readonly base: string;
  constructor(readonly opts: PaddleOptions) {
    this.base = (opts.apiBase ?? (opts.sandbox ? "https://sandbox-api.paddle.com" : "https://api.paddle.com")).replace(/\/+$/, "");
  }

  private async call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
    const r = await fetch(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.opts.apiKey}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return { status: r.status, json: await r.json().catch(() => null) };
  }

  /** The Paddle customer for an email: made the first time, found again after (Paddle refuses a duplicate and names it). */
  async customerFor(email: string): Promise<string> {
    const r = await this.call("POST", "/customers", { email });
    if (r.status < 300 && typeof r.json?.data?.id === "string") return r.json.data.id;
    const existing = /\bctm_[a-z0-9]+\b/.exec(String(r.json?.error?.detail ?? ""))?.[0];
    if (r.status === 409 && existing) return existing;
    throw new Error(`Paddle customer: ${r.status} ${r.json?.error?.code ?? ""}`);
  }

  /** A checkout for one account; returns the address that opens it (our /pay page with ?_ptxn=…). */
  async checkout(v: { userId: string; customerId: string; payUrl: string }): Promise<string> {
    const r = await this.call("POST", "/transactions", {
      items: [{ price_id: this.opts.priceId, quantity: 1 }],
      customer_id: v.customerId,
      custom_data: { user_id: v.userId },
      checkout: { url: v.payUrl },
    });
    const url = r.json?.data?.checkout?.url;
    if (r.status >= 300 || typeof url !== "string") throw new Error(`Paddle checkout: ${r.status} ${r.json?.error?.code ?? ""}`);
    return url;
  }

  /** Paddle's own page for cancelling, changing the card and seeing invoices. */
  async portal(customerId: string, subscriptionId: string | null): Promise<string> {
    const r = await this.call("POST", `/customers/${encodeURIComponent(customerId)}/portal-sessions`, subscriptionId ? { subscription_ids: [subscriptionId] } : {});
    const url = r.json?.data?.urls?.general?.overview;
    if (r.status >= 300 || typeof url !== "string") throw new Error(`Paddle portal: ${r.status} ${r.json?.error?.code ?? ""}`);
    return url;
  }
}

/** Checks a Paddle-Signature header ("ts=…;h1=…") against the raw body. */
export function verifyPaddleSignature(header: string | undefined, raw: string, secret: string, now = Date.now()): boolean {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(";").map((p) => p.split("=", 2) as [string, string]));
  const ts = Number(parts.ts);
  if (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > SIGNATURE_TOLERANCE_S) return false;
  const want = createHmac("sha256", secret).update(`${parts.ts}:${raw}`).digest("hex");
  // Paddle may send several h1 values while a secret is being rotated.
  return header
    .split(";")
    .filter((p) => p.startsWith("h1="))
    .some((p) => {
      const got = p.slice(3);
      return got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
    });
}

/**
 * Applies one webhook event. Returns what happened, for the log. Events can arrive twice and out
 * of order: each is applied once, and an older one never overwrites a newer state.
 */
export function applyPaddleEvent(control: ControlDb, event: any, proAiDaily: number): string {
  const type = String(event?.event_type ?? "");
  if (!type.startsWith("subscription.")) return "ignored";
  const id = String(event?.event_id ?? "");
  const d = event?.data ?? {};
  const subscriptionId = String(d.id ?? "");
  if (!id || !subscriptionId) return "malformed";
  if (!control.firstSeenEvent(id)) return "duplicate";
  // The account named when the checkout was made; afterwards the subscription itself is the link.
  const userId = control.subscriptionOwner(subscriptionId) ?? String(d.custom_data?.user_id ?? "");
  if (!userId || !control.userById(userId)) return "no account";
  const status = String(d.status ?? "");
  const applied = control.applySubscription({
    userId,
    provider: "paddle",
    customerId: String(d.customer_id ?? ""),
    subscriptionId,
    status,
    periodEnd: d.current_billing_period?.ends_at ?? null,
    cancelAt: d.scheduled_change?.action === "cancel" ? (d.scheduled_change.effective_at ?? null) : null,
    at: String(event.occurred_at ?? d.updated_at ?? new Date().toISOString()),
  });
  if (!applied) return "stale";
  control.setAiDaily(userId, PAYING.has(status) ? proAiDaily : 0);
  return `${status} → ${PAYING.has(status) ? proAiDaily : 0} calls a day`;
}

export const paying = (status: string | null | undefined) => !!status && PAYING.has(status);
