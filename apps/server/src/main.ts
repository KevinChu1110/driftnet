import { spawn } from "node:child_process";
import { createDriftnet, healthFor, loadPlugins, defaultDbPath, driftnetHome, loadHomeEnv } from "@driftnet/core";
import { ChatManager } from "./chats.ts";
import { isPrivate, token, Tunnel } from "./access.ts";
import { createApp } from "./app.ts";
import { startDigestScheduler } from "./digest.ts";
import { Settings } from "./settings.ts";
import { applyPendingRestore, dbPathOf } from "./backup.ts";
import { checkForUpdate } from "./update.ts";
import { validateLocalConfig, ConfigError } from "./config.ts";
import { logger } from "./logger.ts";
import { startReleaseScheduler } from "./releases.ts";

const env = process.env;
try {
  validateLocalConfig(env);
} catch (err) {
  if (err instanceof ConfigError) {
    logger.error("configuration_invalid", { error: err.message });
  } else {
    throw err;
  }
  process.exit(1);
}
// Settings the environment itself provides (systemd, Docker, the shell) win over the file; the page shows them read-only.
const fromEnvironment = new Set(Object.keys(env).filter((k) => env[k] !== undefined));
const envFile = loadHomeEnv(env);
const plugins = await loadPlugins(env);
// A restore staged from the page is swapped in here, before the store opens the file.
await applyPendingRestore(dbPathOf(env)); // never throws: a bad staged file is set aside and the start goes on
const dn = createDriftnet();
const settings = new Settings(env, fromEnvironment);
const PORT = Number(env.PORT ?? 8787);
// Loopback by default: put a reverse proxy (Caddy, nginx, a tunnel) in front to expose it.
const HOST = env.DRIFTNET_HOST ?? "127.0.0.1";
/**
 * public  — anyone can read the catalogue; writes need DRIFTNET_TOKEN.
 * private — every read needs the token or the read-only key (the page asks once).
 * Both are read per request (see access.ts), so ⚙ Settings can change them live.
 */
if (isPrivate(env) && !token(env)) {
  console.error("DRIFTNET_ACCESS=private needs DRIFTNET_TOKEN to be set");
  process.exit(1);
}
if (!/^(127\.0\.0\.1|localhost|::1|\[::1\])$/.test(HOST) && !token(env)) {
  console.warn(
    `⚠️  DRIFTNET_HOST=${HOST} is reachable from other machines and no admin password is set: in public mode, anyone who can reach port ${PORT} can read your catalogue; changes require a local request or an authenticated agent token.\n` +
      `   Set DRIFTNET_TOKEN=<a long password> in ${driftnetHome(env)}/.env (or in the environment), or keep DRIFTNET_HOST on 127.0.0.1.`,
  );
}
const tunnel = new Tunnel(PORT);
process.on("exit", () => {
  tunnel.stop();
  healthFor(dn.store).stop();
});
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    tunnel.stop();
    process.exit(0);
  });

// The chat bots: started once listening, restarted from ⚙ Settings → Chats when their keys change.
const chats = new ChatManager(dn, env);
process.on("exit", () => chats.stopAll());
const server = createApp({ dn, env, settings, tunnel, plugins, envFile, chats, port: PORT });

server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code !== "EADDRINUSE") throw err;
  console.error(`Port ${PORT} is already in use. Is driftnet already running? Open http://localhost:${PORT}, or set PORT in ${driftnetHome(env)}/.env.`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`driftnet on http://${HOST}:${PORT}  judge=${dn.engines.judge}  summarizer=${dn.engines.summarizer}`);
  for (const w of dn.warnings) console.warn(`⚠️  ${w}`);
  console.log(`settings: ${envFile ?? `none (create ${driftnetHome(env)}/.env, or open the page's ⚙ Settings)`}  data: ${env.DRIFTNET_DB ?? defaultDbPath(env)}`);
  if (plugins.length) console.log(`plugins: ${plugins.join(", ")}`);
  void dn.semantic.configure(env).then(
    (line) => console.log(line),
    (e) => console.warn(`semantic search: off (${e instanceof Error ? e.message : "error"})`),
  );
  // Agents over stdio (`driftnet mcp`) save cards from their own process: embed those too.
  setInterval(() => {
    try {
      dn.semantic.sweep();
    } catch (e) {
      console.warn(`semantic: ${e instanceof Error ? e.message : "error"}`); // a file that can't be read now must not stop the server
    }
  }, 60_000).unref();
  healthFor(dn.store).start(env); // does nothing unless DRIFTNET_HEALTH=weekly (read live)
  void suggestLocalModel();
  // At most once a day (the time of the last try is in the database), 3 s timeout, never blocks start.
  void checkForUpdate(dn.store, env).catch(() => {});
  // First run in a terminal: open the page, where ⚙ Settings walks through the rest.
  if (!env.DRIFTNET_SERVICE && process.stdout.isTTY) console.log("Tip: `npx driftnet service install` starts driftnet at login");
  if (!envFile && process.stdout.isTTY && env.DRIFTNET_OPEN !== "0" && !env.CI) openBrowser(`http://localhost:${PORT}/`);
  chats.sync();
  const st = chats.status();
  if (st.line.state === "webhook") console.log("[line] webhook at /webhooks/line");
  if (st.slack.state === "webhook") console.log("[slack] webhook at /webhooks/slack");
  // Reads its settings every tick, so turning the digest on in ⚙ Settings needs no restart.
  const stopDigest = startDigestScheduler(dn, env);
  process.on("exit", stopDigest);
  process.on("exit", startReleaseScheduler(dn, env));
});

function openBrowser(url: string): void {
  const [command, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    spawn(command, args as string[], { stdio: "ignore", detached: true })
      .on("error", () => {})
      .unref();
  } catch {
    // no browser here (a server); the URL is printed above
  }
}

/** Running with no model while Ollama sits right there: say how to use it. */
async function suggestLocalModel(): Promise<void> {
  if (env.DRIFTNET_LLM_PROVIDER) return;
  try {
    const res = await fetch("http://127.0.0.1:11434/api/tags", { signal: AbortSignal.timeout(1000) });
    const { models } = (await res.json()) as { models?: { name: string }[] };
    if (!models?.length) return;
    console.log(
      `tip: Ollama is running locally. To summarise without any cloud model, add to ${driftnetHome(env)}/.env:\n` +
        `  DRIFTNET_LLM_PROVIDER=openai\n  DRIFTNET_LLM_BASE_URL=http://127.0.0.1:11434/v1\n  DRIFTNET_LLM_MODEL=${models[0]!.name}`,
    );
  } catch {
    // no Ollama — nothing to suggest
  }
}
