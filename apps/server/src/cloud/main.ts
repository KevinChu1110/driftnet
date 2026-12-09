import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { setMediaSecret } from "@driftnet/core";
import { ControlDb } from "./control.ts";
import { createFront } from "./front.ts";
import { consoleMailer, resendMailer } from "./mail.ts";
import { checkPlatformEnv, TenantPool } from "./tenants.ts";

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
 * Put a TLS-terminating proxy for <domain> and *.<domain> in front (Caddy, Cloudflare).
 * The model and other shared settings come from the usual DRIFTNET_* variables.
 */
const env = process.env;
const domain = env.DRIFTNET_CLOUD_DOMAIN;
const dataDir = env.DRIFTNET_CLOUD_DATA;
if (!domain || !dataDir) {
  console.error("Set DRIFTNET_CLOUD_DOMAIN and DRIFTNET_CLOUD_DATA");
  process.exit(1);
}
checkPlatformEnv(env);
const scheme = env.DRIFTNET_CLOUD_SCHEME === "http" ? "http" : "https";
if (!env.DRIFTNET_CLOUD_MEDIA_SECRET) console.warn("⚠️  DRIFTNET_CLOUD_MEDIA_SECRET is not set: picture links change on every restart");
setMediaSecret(env.DRIFTNET_CLOUD_MEDIA_SECRET ?? randomBytes(32).toString("base64url"));

const control = new ControlDb(join(dataDir, "control.db"));
const pool = new TenantPool({ dataDir, platformEnv: env, maxOpen: Number(env.DRIFTNET_CLOUD_MAX_OPEN ?? 50), signOutUrl: `${scheme}://${domain}/logout`, signInUrl: `${scheme}://${domain}/` });
const mailer = env.RESEND_API_KEY && env.DRIFTNET_CLOUD_MAIL_FROM ? resendMailer(env.RESEND_API_KEY, env.DRIFTNET_CLOUD_MAIL_FROM) : consoleMailer;
if (mailer === consoleMailer) console.warn("⚠️  no RESEND_API_KEY / DRIFTNET_CLOUD_MAIL_FROM: sign-in links are printed here, not emailed");

const server = createServer(createFront({ control, pool, mailer, domain, scheme }));
const PORT = Number(env.PORT ?? 8790);
const HOST = env.DRIFTNET_CLOUD_HOST ?? "127.0.0.1";
const stop = () => { pool.closeAll(); control.close(); process.exit(0); };
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, stop);
server.listen(PORT, HOST, () => console.log(`driftnet cloud on http://${HOST}:${PORT} for ${scheme}://${domain}`));
