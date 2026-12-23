// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Kevin Chu (KevinChu1110) — https://github.com/KevinChu1110/driftnet

export type FamilySafetySignal = "adult_domain" | "adult_phrase" | "scam_domain" | "url_credentials" | "unencrypted_http" | "ip_address" | "internationalized_domain" | "shortened_url";

export interface FamilySafetyList {
  version: string;
  updatedAt: number;
  expiresAt: number;
  adultDomains: readonly string[];
  scamDomains: readonly string[];
}

export interface FamilySafetyResult {
  checkedAt: number;
  list: { status: "unavailable" | "active" | "expired" | "not_yet_valid"; version: string | null };
  adult: { status: "review" | "unknown"; signals: FamilySafetySignal[] };
  scam: { status: "review" | "unknown"; signals: FamilySafetySignal[] };
  coverage: {
    textProvided: boolean;
    textTruncated: boolean;
    pageFetched: false;
    redirectsChecked: false;
    imagesChecked: false;
  };
}

const SHORTENERS = ["bit.ly", "t.co", "tinyurl.com", "rebrand.ly"];
const ADULT_PHRASES = [/\bexplicit adult content\b/i, /\badults only\b/i, /(?:僅限成人|只限成人|限成人觀看)/];

function normalizedDomain(domain: string): string {
  if (!domain || domain !== domain.trim() || /[\\/:?#@\s]/.test(domain)) {
    throw new TypeError("domain list entries must be hostnames");
  }
  let url: URL;
  try {
    url = new URL(`http://${domain}`);
  } catch {
    throw new TypeError("invalid domain list entry");
  }
  return url.hostname.toLowerCase().replace(/\.$/, "");
}

function matchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Inspect only the supplied URL and optional text. No page is fetched and no
 * data is sent anywhere. A match asks for review; a lack of signals is unknown.
 */
export function checkFamilySafety(input: { url: string; title?: string; description?: string; list?: FamilySafetyList; now?: number }): FamilySafetyResult {
  const now = input.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0 || now > 8_640_000_000_000_000) {
    throw new TypeError("now must be a valid timestamp");
  }
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    throw new TypeError("url must be an absolute http(s) URL");
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new TypeError("url must be an absolute http(s) URL");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const adult: FamilySafetySignal[] = [];
  const scam: FamilySafetySignal[] = [];
  let listStatus: FamilySafetyResult["list"]["status"] = "unavailable";
  if (input.list) {
    const list = input.list;
    if (
      !list.version.trim() ||
      !Number.isSafeInteger(list.updatedAt) ||
      !Number.isSafeInteger(list.expiresAt) ||
      list.updatedAt < 0 ||
      list.expiresAt <= list.updatedAt ||
      !Array.isArray(list.adultDomains) ||
      !Array.isArray(list.scamDomains)
    )
      throw new TypeError("invalid family safety list");
    // Validate every entry even when an earlier one matches.
    const adultDomains = list.adultDomains.map(normalizedDomain);
    const scamDomains = list.scamDomains.map(normalizedDomain);
    listStatus = now < list.updatedAt ? "not_yet_valid" : now >= list.expiresAt ? "expired" : "active";
    if (listStatus === "active") {
      if (adultDomains.some((domain) => matchesDomain(host, domain))) adult.push("adult_domain");
      if (scamDomains.some((domain) => matchesDomain(host, domain))) scam.push("scam_domain");
    }
  }
  const suppliedText = `${input.title ?? ""}\n${input.description ?? ""}`;
  const text = suppliedText.slice(0, 10_000);
  if (ADULT_PHRASES.some((pattern) => pattern.test(text))) adult.push("adult_phrase");
  if (url.username || url.password) scam.push("url_credentials");
  if (url.protocol === "http:") scam.push("unencrypted_http");
  if (host.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) scam.push("ip_address");
  if (host.split(".").some((label) => label.startsWith("xn--"))) scam.push("internationalized_domain");
  if (SHORTENERS.some((domain) => matchesDomain(host, domain))) scam.push("shortened_url");
  return {
    checkedAt: now,
    list: { status: listStatus, version: input.list?.version ?? null },
    adult: { status: adult.length ? "review" : "unknown", signals: adult },
    scam: { status: scam.length ? "review" : "unknown", signals: scam },
    coverage: {
      textProvided: !!(input.title || input.description),
      textTruncated: suppliedText.length > 10_000,
      pageFetched: false,
      redirectsChecked: false,
      imagesChecked: false,
    },
  };
}
