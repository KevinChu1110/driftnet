import type { Digest, MediaRef } from "../types.ts";
import { fetchText, metaTags } from "./http.ts";
import { clipTokens, digestBudget } from "../digest.ts";
import { extractUrls, hostOf } from "../url.ts";

export function matchYoutube(url: string): string | null {
  return /^https:\/\/youtube\.com\/watch\?(?:.*&)?v=([\w-]{6,})/.exec(url)?.[1] ?? null;
}

export const youtubeThumbnail = (id: string): MediaRef => ({ url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, kind: "video", alt: "" });

// TODO(contrib): pull captions for videos with a short description — the tool
// name is often only spoken, never written.
export async function extractYoutube(url: string): Promise<Digest | null> {
  const id = matchYoutube(url);
  if (!id) return null;
  const page = await fetchText(`https://www.youtube.com/watch?v=${id}`);
  if (page.status !== 200) return null;
  const meta = metaTags(page.body);
  // The full description lives in the player JSON; meta only has the first ~160 chars.
  const full = /"shortDescription":"((?:[^"\\]|\\.)*)"/.exec(page.body)?.[1];
  const description = full ? (JSON.parse(`"${full}"`) as string) : (meta["og:description"] ?? "");
  const channel = /"ownerChannelName":"((?:[^"\\]|\\.)*)"/.exec(page.body)?.[1] ?? "";

  return {
    url: `https://youtube.com/watch?v=${id}`,
    kind: "video",
    // A video that is gone has only "- YouTube": that is no title, and its address stands for "none" (pipeline.ts).
    title: meta["og:title"] || (meta["title"] ?? "").replace(/- YouTube$/, "").trim() || `https://youtube.com/watch?v=${id}`,
    text: clipTokens(description, digestBudget()),
    outlinks: extractUrls(description)
      .filter((u) => !/(^|\.)youtube\.com$/.test(hostOf(u)))
      .slice(0, 10),
    meta: { channel },
    media: [youtubeThumbnail(id)],
  };
}
