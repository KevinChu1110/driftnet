import { createHash, randomBytes } from "node:crypto";

/**
 * Signing in with Google or GitHub instead of an emailed link. Either way the account is the email
 * address: a provider's sign-in only counts with an address it has verified, and lands in the
 * account that address already has (or starts a new one).
 *
 * The apex runs the whole exchange (one callback address per provider, `<apex>/auth/<id>/callback`);
 * catalogue subdomains never see the provider's code or token.
 */

export interface SocialProvider {
  id: "google" | "github";
  name: string;
  /** Where the browser goes to sign in. */
  authorizeUrl(v: { state: string; verifier: string; redirectUri: string }): string;
  /** The code from the callback, turned into the verified email it signs in as; null if there's none. */
  emailFor(v: { code: string; verifier: string; redirectUri: string }): Promise<string | null>;
}

export interface SocialEndpoints {
  googleAuthorize: string;
  googleToken: string;
  googleUserinfo: string;
  githubAuthorize: string;
  githubToken: string;
  githubEmails: string;
}

export const REAL_ENDPOINTS: SocialEndpoints = {
  googleAuthorize: "https://accounts.google.com/o/oauth2/v2/auth",
  googleToken: "https://oauth2.googleapis.com/token",
  googleUserinfo: "https://openidconnect.googleapis.com/v1/userinfo",
  githubAuthorize: "https://github.com/login/oauth/authorize",
  githubToken: "https://github.com/login/oauth/access_token",
  githubEmails: "https://api.github.com/user/emails",
};

const TIMEOUT_MS = 10_000;

export const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
export const randomToken = () => randomBytes(32).toString("base64url");

async function postForm(url: string, form: Record<string, string>): Promise<any> {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return r.ok ? r.json() : null;
}

async function getJson(url: string, token: string): Promise<any> {
  const r = await fetch(url, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json", "user-agent": "driftnet" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return r.ok ? r.json() : null;
}

/** The providers this server has keys for (DRIFTNET_CLOUD_GOOGLE_CLIENT_ID / _SECRET, DRIFTNET_CLOUD_GITHUB_…). */
export function socialProviders(env: NodeJS.ProcessEnv, endpoints: SocialEndpoints = REAL_ENDPOINTS): SocialProvider[] {
  const out: SocialProvider[] = [];
  const g = { id: env.DRIFTNET_CLOUD_GOOGLE_CLIENT_ID, secret: env.DRIFTNET_CLOUD_GOOGLE_CLIENT_SECRET };
  if (g.id && g.secret) {
    out.push({
      id: "google",
      name: "Google",
      authorizeUrl: ({ state, verifier, redirectUri }) =>
        `${endpoints.googleAuthorize}?${new URLSearchParams({
          client_id: g.id!,
          redirect_uri: redirectUri,
          response_type: "code",
          scope: "openid email",
          state,
          code_challenge: challengeOf(verifier),
          code_challenge_method: "S256",
          prompt: "select_account",
        })}`,
      async emailFor({ code, verifier, redirectUri }) {
        const tok = await postForm(endpoints.googleToken, {
          code,
          client_id: g.id!,
          client_secret: g.secret!,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
          code_verifier: verifier,
        });
        if (typeof tok?.access_token !== "string") return null;
        const me = await getJson(endpoints.googleUserinfo, tok.access_token);
        return me?.email_verified === true && typeof me.email === "string" ? me.email : null;
      },
    });
  }
  const h = { id: env.DRIFTNET_CLOUD_GITHUB_CLIENT_ID, secret: env.DRIFTNET_CLOUD_GITHUB_CLIENT_SECRET };
  if (h.id && h.secret) {
    out.push({
      id: "github",
      name: "GitHub",
      authorizeUrl: ({ state, verifier, redirectUri }) =>
        `${endpoints.githubAuthorize}?${new URLSearchParams({
          client_id: h.id!,
          redirect_uri: redirectUri,
          scope: "user:email",
          state,
          code_challenge: challengeOf(verifier),
          code_challenge_method: "S256",
          allow_signup: "true",
        })}`,
      async emailFor({ code, verifier, redirectUri }) {
        const tok = await postForm(endpoints.githubToken, {
          code,
          client_id: h.id!,
          client_secret: h.secret!,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        });
        if (typeof tok?.access_token !== "string") return null;
        // The profile's public email may be unverified or someone else's: only the primary, verified one.
        const emails = await getJson(endpoints.githubEmails, tok.access_token);
        const primary = Array.isArray(emails) ? emails.find((e) => e?.primary === true && e?.verified === true) : null;
        return typeof primary?.email === "string" ? primary.email : null;
      },
    });
  }
  return out;
}
