export class ConfigError extends Error {}

function positiveInt(name: string, value: string | undefined, fallback: number, max = 1_000_000): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new ConfigError(`${name} must be an integer from 1 to ${max}`);
  return n;
}

function enumValue(name: string, value: string | undefined, allowed: readonly string[], fallback: string): string {
  if (!value) return fallback;
  const normalized = value.trim().toLowerCase();
  if (!allowed.includes(normalized)) throw new ConfigError(`${name} must be one of: ${allowed.join(", ")}`);
  return normalized;
}

function nonNegativeInt(name: string, value: string | undefined, fallback: number, max = 1_000_000): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > max) throw new ConfigError(`${name} must be an integer from 0 to ${max}`);
  return n;
}

/**
 * Checks a local driftnet's settings once ~/.driftnet/.env is loaded and before anything uses them. Throws ConfigError for
 * one it can't start with, or mustn't: a mistyped DRIFTNET_ACCESS would leave the catalogue public. `file` is that .env, the
 * source of every setting not in `environment` (what driftnet was started with), and messages name it. A malformed or too
 * small limit in the file is only a warning, returned, and the default takes its place. A whole number above the maximum
 * is capped instead: for a long time nothing checked the file, so an old value must not make links silently unread.
 */
export function validateLocalConfig(env: NodeJS.ProcessEnv, file?: string, environment?: ReadonlySet<string>): string[] {
  const inFile = (name: string) => !!file && !environment?.has(name);
  const at = (name: string, shown = name) => (inFile(name) ? `${shown} in ${file}` : shown);
  const warnings: string[] = [];

  if (!env.PORT?.trim()) delete env.PORT; // empty is not set; as a number it would be 0, any free port
  positiveInt(at("PORT"), env.PORT, 8787, 65535);
  // What the settings page saves (settings.ts) must also start.
  const limits = [
    ["DRIFTNET_LINKS_PER_MESSAGE", 10, 999],
    ["DRIFTNET_LINKS_PER_HOUR", 60, 100_000],
    ["DRIFTNET_MEDIA_CACHE_MB", 300, 1_000_000],
  ] as const;
  for (const [name, fallback, max] of limits) {
    try {
      positiveInt(at(name), env[name], fallback, max);
    } catch (err) {
      if (!inFile(name)) throw err;
      const n = Number(env[name]);
      if (Number.isInteger(n) && n > max) {
        env[name] = String(max);
        warnings.push(`${at(name)} is over the maximum of ${max}; using ${max} until you change it.`);
        continue;
      }
      warnings.push(`${(err as Error).message}; the default is used until you change it.`);
      delete env[name];
    }
  }
  // Kept the way they were understood: the settings page would show "Private" as public, and save that.
  if (env.DRIFTNET_ACCESS) env.DRIFTNET_ACCESS = enumValue(at("DRIFTNET_ACCESS"), env.DRIFTNET_ACCESS, ["public", "private"], "public");
  if (env.DRIFTNET_TRUST_PROXY) env.DRIFTNET_TRUST_PROXY = enumValue(at("DRIFTNET_TRUST_PROXY"), env.DRIFTNET_TRUST_PROXY, ["none", "cloudflare"], "none");
  if (env.DRIFTNET_ACCESS === "private" && !env.DRIFTNET_TOKEN) {
    throw new ConfigError(`${at("DRIFTNET_ACCESS", "DRIFTNET_ACCESS=private")} needs DRIFTNET_TOKEN`);
  }
  if (env.DRIFTNET_LOCAL_TRUST) env.DRIFTNET_LOCAL_TRUST = enumValue(at("DRIFTNET_LOCAL_TRUST"), env.DRIFTNET_LOCAL_TRUST, ["on", "off"], "on");
  if (env.DRIFTNET_LOCAL_TRUST === "off" && !env.DRIFTNET_TOKEN) {
    throw new ConfigError(`${at("DRIFTNET_LOCAL_TRUST", "DRIFTNET_LOCAL_TRUST=off")} needs DRIFTNET_TOKEN: without a password nobody could change anything`);
  }
  return warnings;
}

export function validateCloudConfig(env: NodeJS.ProcessEnv): void {
  if (!env.DRIFTNET_CLOUD_DOMAIN) throw new ConfigError("DRIFTNET_CLOUD_DOMAIN is required");
  if (!env.DRIFTNET_CLOUD_DATA) throw new ConfigError("DRIFTNET_CLOUD_DATA is required");
  if (!env.PORT?.trim()) delete env.PORT; // as above
  positiveInt("PORT", env.PORT, 8790, 65535);
  positiveInt("DRIFTNET_CLOUD_MAX_OPEN", env.DRIFTNET_CLOUD_MAX_OPEN, 50, 10_000);
  positiveInt("DRIFTNET_CLOUD_MEDIA_MB", env.DRIFTNET_CLOUD_MEDIA_MB, 100, 1_000_000);
  nonNegativeInt("DRIFTNET_CLOUD_AI_DAILY", env.DRIFTNET_CLOUD_AI_DAILY, 0, 1_000_000);
  nonNegativeInt("DRIFTNET_CLOUD_PRO_AI_DAILY", env.DRIFTNET_CLOUD_PRO_AI_DAILY, 200, 1_000_000);
  positiveInt("DRIFTNET_CLOUD_BACKUP_HOURS", env.DRIFTNET_CLOUD_BACKUP_HOURS, 24, 24 * 365);
  positiveInt("DRIFTNET_CLOUD_BACKUP_KEEP", env.DRIFTNET_CLOUD_BACKUP_KEEP, 7, 10_000);
  if (env.DRIFTNET_CLOUD_SCHEME) enumValue("DRIFTNET_CLOUD_SCHEME", env.DRIFTNET_CLOUD_SCHEME, ["http", "https"], "https");

  const paddle = ["DRIFTNET_CLOUD_PADDLE_API_KEY", "DRIFTNET_CLOUD_PADDLE_PRICE_ID", "DRIFTNET_CLOUD_PADDLE_WEBHOOK_SECRET", "DRIFTNET_CLOUD_PADDLE_CLIENT_TOKEN"];
  const set = paddle.filter((name) => env[name]?.trim());
  if (set.length > 0 && set.length < paddle.length) {
    throw new ConfigError(`Paddle configuration is incomplete; missing: ${paddle.filter((name) => !env[name]?.trim()).join(", ")}`);
  }
}
