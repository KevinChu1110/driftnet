import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { setMediaSecret } from "@driftnet/core";
import { contained } from "../app.ts";
import { ControlDb } from "./control.ts";
import { createFront } from "./front.ts";
import { consoleMailer, resendMailer } from "./mail.ts";
import { startBackupSweep } from "./backup.ts";
import { Paddle } from "./billing.ts";
import { startDigestSweep } from "./digests.ts";
import { startReleaseSweep } from "./releases.ts";
import { socialProviders } from "./social.ts";
import { startCloudTelegram } from "./telegram.ts";
import { checkPlatformEnv, createShell, takePlatformEnv, TenantPool } from "./tenants.ts";
import { validateCloudConfig, ConfigError } from "../config.ts";
import { logger } from "../logger.ts";

/**
 * driftnet cloud: many accounts, one catalogue each.
 *
 *   DRIFTNET_CLOUD_DOMAIN      the domain browsers use, e.g. driftnet.app (with :port for local runs)
 *   DRIFTNET_CLOUD_DATA        folder for control.db and every account's catalogue
 *   DRIFTNET_CLOUD_SCHEME      https (default) or http for local development
 *   DRIFTNET_CLOUD_MEDIA_SECRET  signs picture links for all catalogues; set it so links survive a restart
 *   DRIFTNET_CLOUD_MAX_OPEN    catalogues kept open at once (default 50)
 *   RESEND_API_KEY + DRIFTNET_CLOUD_MAIL_FROM  send sign-in links; without them they are printed
 *
 *   DRIFTNET_CLOUD_BACKUP_DIR  folder for snapshots of every database (off when unset); put it on other storage
 *   DRIFTNET_CLOUD_BACKUP_HOURS / _KEEP  hours between snapshots (default 24) and how many to keep (default 7)
 *
 *   DRIFTNET_CLOUD_AI_DAILY    model calls a day for a new account (default 0: no AI until a plan sets it)
 *   DRIFTNET_CLOUD_MEDIA_MB    picture cache per account (default 100)
 *   DRIFTNET_CLOUD_TELEGRAM_TOKEN  the platform's shared Telegram bot (@BotFather; turn privacy mode off for groups)
 *   DRIFTNET_CLOUD_TELEGRAM_API    a self-hosted Bot API server (default https://api.telegram.org)
 *   DRIFTNET_CLOUD_PADDLE_API_KEY / _PRICE_ID / _WEBHOOK_SECRET / _CLIENT_TOKEN  payments (all four or none);
 *                              webhook <apex>/billing/paddle/webhook, default payment link <apex>/pay
 *   DRIFTNET_CLOUD_PADDLE_SANDBOX  1 for Paddle's sandbox
 *   DRIFTNET_CLOUD_PRO_AI_DAILY    model calls a day while paid (default 200)
 *   DRIFTNET_CLOUD_GOOGLE_CLIENT_ID / _SECRET  "Continue with Google" (callback <apex>/auth/google/callback)
 *   DRIFTNET_CLOUD_GITHUB_CLIENT_ID / _SECRET  "Continue with GitHub" (callback <apex>/auth/github/callback)
 *
 * Put a TLS-terminating proxy for <domain> and *.<domain> in front (Caddy, Cloudflare). On the same
 * machine its X-Forwarded-For is believed; behind Cloudflare set DRIFTNET_TRUST_PROXY=cloudflare.
 * No other site may be served under *.<domain>: the session cookie goes to every subdomain.
 * The model and other shared settings come from the usual DRIFTNET_* variables.
 */
// Checked before anything reads it, then taken out of the process (see takePlatformEnv).
checkPlatformEnv(process.env);
const env = takePlatformEnv(process.env);
try {
  validateCloudConfig(env);
} catch (err) {
  if (err instanceof ConfigError) {
    logger.error("configuration_invalid", { error: err.message });
  } else {
    throw err;
  }
  process.exit(1);
}
env.DRIFTNET_MEDIA_CACHE_MB ||= env.DRIFTNET_CLOUD_MEDIA_MB || "100";
const domain = env.DRIFTNET_CLOUD_DOMAIN;
const dataDir = env.DRIFTNET_CLOUD_DATA;
if (!domain || !dataDir) {
  console.error("Set DRIFTNET_CLOUD_DOMAIN and DRIFTNET_CLOUD_DATA");
  process.exit(1);
}
const scheme = env.DRIFTNET_CLOUD_SCHEME === "http" ? "http" : "https";
if (!env.DRIFTNET_CLOUD_MEDIA_SECRET) console.warn("⚠️  DRIFTNET_CLOUD_MEDIA_SECRET is not set: picture links change on every restart");
setMediaSecret(env.DRIFTNET_CLOUD_MEDIA_SECRET ?? randomBytes(32).toString("base64url"));

const control = new ControlDb(join(dataDir, "control.db"));
const hosted = { signOut: `${scheme}://${domain}/logout`, signIn: `${scheme}://${domain}/` };
const pool = new TenantPool({
  dataDir,
  platformEnv: env,
  maxOpen: Number(env.DRIFTNET_CLOUD_MAX_OPEN ?? 50),
  signOutUrl: hosted.signOut,
  signInUrl: hosted.signIn,
  aiGate: (userId) => () => {
    if (!control.useAi(userId)) throw new Error("this account's AI allowance for today is used up");
  },
});
const shell = createShell(dataDir, env, hosted);
const mailer = env.RESEND_API_KEY && env.DRIFTNET_CLOUD_MAIL_FROM ? resendMailer(env.RESEND_API_KEY, env.DRIFTNET_CLOUD_MAIL_FROM) : consoleMailer;
if (mailer === consoleMailer) console.warn("⚠️  no RESEND_API_KEY / DRIFTNET_CLOUD_MAIL_FROM: sign-in links are printed here, not emailed");

const aiDaily = Number(env.DRIFTNET_CLOUD_AI_DAILY ?? 0);
const tenantUrl = (handle: string) => `${scheme}://${handle}.${domain}`;
// One bot for every account; chats are tied to accounts with /link (see cloud/telegram.ts).
const social = socialProviders(env);
// Payments: all four Paddle keys, or none (a half-set one would take money and never turn AI on).
const paddleKeys = ["DRIFTNET_CLOUD_PADDLE_API_KEY", "DRIFTNET_CLOUD_PADDLE_PRICE_ID", "DRIFTNET_CLOUD_PADDLE_WEBHOOK_SECRET", "DRIFTNET_CLOUD_PADDLE_CLIENT_TOKEN"];
const paddleSet = paddleKeys.filter((k) => env[k]);
if (paddleSet.length && paddleSet.length < paddleKeys.length) {
  console.error(`Paddle is half set up; missing ${paddleKeys.filter((k) => !env[k]).join(", ")}`);
  process.exit(1);
}
const proAiDaily = Number(env.DRIFTNET_CLOUD_PRO_AI_DAILY ?? 200);
const billing = paddleSet.length
  ? {
      paddle: new Paddle({ apiKey: env.DRIFTNET_CLOUD_PADDLE_API_KEY!, priceId: env.DRIFTNET_CLOUD_PADDLE_PRICE_ID!, sandbox: env.DRIFTNET_CLOUD_PADDLE_SANDBOX === "1" }),
      webhookSecret: env.DRIFTNET_CLOUD_PADDLE_WEBHOOK_SECRET!,
      clientToken: env.DRIFTNET_CLOUD_PADDLE_CLIENT_TOKEN!,
      proAiDaily,
    }
  : undefined;
const telegram = env.DRIFTNET_CLOUD_TELEGRAM_TOKEN
  ? startCloudTelegram({ token: env.DRIFTNET_CLOUD_TELEGRAM_TOKEN, control, pool, tenantUrl, ...(env.DRIFTNET_CLOUD_TELEGRAM_API ? { apiBase: env.DRIFTNET_CLOUD_TELEGRAM_API } : {}) })
  : undefined;
const server = createServer(
  contained(
    createFront({
      control,
      pool,
      mailer,
      domain,
      scheme,
      shell,
      env,
      telegram,
      social,
      billing,
      onSignUp: (u) => {
        if (aiDaily > 0) control.setAiDaily(u.id, aiDaily);
      },
    }),
  ),
);
// A request that dribbles in a byte at a time mustn't hold a catalogue open (or a socket) for long.
server.requestTimeout = 60_000;
server.headersTimeout = 15_000;
const PORT = Number(env.PORT ?? 8790);
const HOST = env.DRIFTNET_CLOUD_HOST ?? "127.0.0.1";
const stopDigests = startDigestSweep(control, pool, tenantUrl);
const stopReleases = startReleaseSweep(control, pool, tenantUrl);
// Snapshots of every database; see cloud/backup.ts for what they do and do not protect against.
const backupDir = env.DRIFTNET_CLOUD_BACKUP_DIR;
if (!backupDir) console.warn("⚠️  DRIFTNET_CLOUD_BACKUP_DIR is not set: no snapshots of accounts and catalogues are being taken");
const stopBackups = backupDir ? startBackupSweep({ dataDir, backupDir, everyHours: Number(env.DRIFTNET_CLOUD_BACKUP_HOURS ?? 24), keep: Number(env.DRIFTNET_CLOUD_BACKUP_KEEP ?? 7) }) : () => {};
const stop = () => {
  stopBackups();
  stopDigests();
  stopReleases();
  telegram?.stop();
  pool.closeAll();
  control.close();
  process.exit(0);
};
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, stop);
server.listen(PORT, HOST, () => console.log(`driftnet cloud on http://${HOST}:${PORT} for ${scheme}://${domain}`));
