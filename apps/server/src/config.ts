export class ConfigError extends Error {}

function positiveInt(
  name: string,
  value: string | undefined,
  fallback: number,
  max = 1_000_000,
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max)
    throw new ConfigError(`${name} must be an integer from 1 to ${max}`);
  return n;
}

function enumValue(
  name: string,
  value: string | undefined,
  allowed: readonly string[],
  fallback: string,
): string {
  if (!value) return fallback;
  const normalized = value.trim().toLowerCase();
  if (!allowed.includes(normalized))
    throw new ConfigError(`${name} must be one of: ${allowed.join(", ")}`);
  return normalized;
}

function nonNegativeInt(
  name: string,
  value: string | undefined,
  fallback: number,
  max = 1_000_000,
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > max)
    throw new ConfigError(`${name} must be an integer from 0 to ${max}`);
  return n;
}

export function validateLocalConfig(env: NodeJS.ProcessEnv): void {
  positiveInt("PORT", env.PORT, 8787, 65535);
  positiveInt(
    "DRIFTNET_LINKS_PER_MESSAGE",
    env.DRIFTNET_LINKS_PER_MESSAGE,
    10,
    100,
  );
  positiveInt(
    "DRIFTNET_LINKS_PER_HOUR",
    env.DRIFTNET_LINKS_PER_HOUR,
    60,
    100_000,
  );
  positiveInt(
    "DRIFTNET_MEDIA_CACHE_MB",
    env.DRIFTNET_MEDIA_CACHE_MB,
    500,
    1_000_000,
  );
  if (env.DRIFTNET_ACCESS)
    enumValue(
      "DRIFTNET_ACCESS",
      env.DRIFTNET_ACCESS,
      ["public", "private"],
      "public",
    );
  if (env.DRIFTNET_TRUST_PROXY)
    enumValue(
      "DRIFTNET_TRUST_PROXY",
      env.DRIFTNET_TRUST_PROXY,
      ["none", "cloudflare"],
      "none",
    );
  if (env.DRIFTNET_ACCESS === "private" && !env.DRIFTNET_TOKEN) {
    throw new ConfigError("DRIFTNET_ACCESS=private needs DRIFTNET_TOKEN");
  }
  if (env.DRIFTNET_LOCAL_TRUST)
    enumValue(
      "DRIFTNET_LOCAL_TRUST",
      env.DRIFTNET_LOCAL_TRUST,
      ["on", "off"],
      "on",
    );
  if (
    env.DRIFTNET_LOCAL_TRUST?.trim().toLowerCase() === "off" &&
    !env.DRIFTNET_TOKEN
  ) {
    throw new ConfigError(
      "DRIFTNET_LOCAL_TRUST=off needs DRIFTNET_TOKEN: without a password nobody could change anything",
    );
  }
}

export function validateCloudConfig(env: NodeJS.ProcessEnv): void {
  if (!env.DRIFTNET_CLOUD_DOMAIN)
    throw new ConfigError("DRIFTNET_CLOUD_DOMAIN is required");
  if (!env.DRIFTNET_CLOUD_DATA)
    throw new ConfigError("DRIFTNET_CLOUD_DATA is required");
  positiveInt("PORT", env.PORT, 8790, 65535);
  positiveInt(
    "DRIFTNET_CLOUD_MAX_OPEN",
    env.DRIFTNET_CLOUD_MAX_OPEN,
    50,
    10_000,
  );
  positiveInt(
    "DRIFTNET_CLOUD_MEDIA_MB",
    env.DRIFTNET_CLOUD_MEDIA_MB,
    100,
    1_000_000,
  );
  nonNegativeInt(
    "DRIFTNET_CLOUD_AI_DAILY",
    env.DRIFTNET_CLOUD_AI_DAILY,
    0,
    1_000_000,
  );
  nonNegativeInt(
    "DRIFTNET_CLOUD_PRO_AI_DAILY",
    env.DRIFTNET_CLOUD_PRO_AI_DAILY,
    200,
    1_000_000,
  );
  if (env.DRIFTNET_CLOUD_SCHEME)
    enumValue(
      "DRIFTNET_CLOUD_SCHEME",
      env.DRIFTNET_CLOUD_SCHEME,
      ["http", "https"],
      "https",
    );

  const paddle = [
    "DRIFTNET_CLOUD_PADDLE_API_KEY",
    "DRIFTNET_CLOUD_PADDLE_PRICE_ID",
    "DRIFTNET_CLOUD_PADDLE_WEBHOOK_SECRET",
    "DRIFTNET_CLOUD_PADDLE_CLIENT_TOKEN",
  ];
  const set = paddle.filter((name) => env[name]?.trim());
  if (set.length > 0 && set.length < paddle.length) {
    throw new ConfigError(
      `Paddle configuration is incomplete; missing: ${paddle.filter((name) => !env[name]?.trim()).join(", ")}`,
    );
  }
}
