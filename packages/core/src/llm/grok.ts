import type { z } from "zod";
import { strictJsonSchema, userContent } from "./openai.ts";
import { failFromResponse } from "./shared.ts";
import { IncompleteOutput, parseStructured, type LlmProvider, type StructuredRequest } from "./types.ts";

/**
 * Used when DRIFTNET_LLM_MODEL is empty.
 * The flagship xAI names for chat (and everything that is not image, video or voice):
 * https://docs.x.ai/docs/models — "For everything else, including code, use Grok 4.7."
 */
export const GROK_DEFAULT_MODEL = "grok-4.7";

/** Fixed host. The API key is only ever sent here; DRIFTNET_LLM_BASE_URL is ignored. */
const HOST = "https://api.x.ai/v1";

export interface GrokOptions {
  apiKey: string;
  model?: string;
  /**
   * Passed as reasoning_effort. grok-4.7 accepts low | medium | high | xhigh
   * (xAI's own default is high). Unset on the default model sends low.
   */
  reasoningEffort?: string;
  timeoutMs?: number;
  /** For tests. */
  fetch?: typeof fetch;
}

/**
 * xAI's own default for grok-4.7 is "high", which is slow for a short JSON summary
 * and often misses the 30s timeout. Low is the effort xAI documents for latency-sensitive calls.
 * Other model ids keep xAI's default unless the reader set an effort: grok-4.20-0309-non-reasoning
 * does not accept the parameter.
 */
function effortFor(model: string, asked: string | undefined): string | undefined {
  const set = asked?.trim();
  if (set) return set;
  return model === GROK_DEFAULT_MODEL ? "low" : undefined;
}

/**
 * Grok via xAI's OpenAI-compatible Chat Completions API. The host is a constant,
 * so this needs no SSRF guard and a saved base URL cannot send the key elsewhere.
 * Live web/X search is turned off: a summary only sees the digest driftnet sends.
 */
export class GrokProvider implements LlmProvider {
  readonly label: string;
  /** Pictures only, and only when the reader asked (DRIFTNET_VIDEO_FRAMES=vision). */
  readonly media = { images: true };
  private readonly model: string;
  private readonly effort: string | undefined;

  constructor(private readonly opts: GrokOptions) {
    this.model = (opts.model || GROK_DEFAULT_MODEL).trim() || GROK_DEFAULT_MODEL;
    this.effort = effortFor(this.model, opts.reasoningEffort);
    this.label = this.effort ? `grok:${this.model} / ${this.effort}` : `grok:${this.model}`;
  }

  async complete<T extends z.ZodType>(req: StructuredRequest<T>): Promise<z.infer<T>> {
    const res = await (this.opts.fetch ?? fetch)(`${HOST}/chat/completions`, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.opts.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        // Visible output only; xAI bills reasoning separately and does not count it against this cap.
        max_completion_tokens: req.maxTokens,
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: userContent(req) },
        ],
        response_format: {
          type: "json_schema",
          json_schema: { name: req.schemaName, strict: true, schema: strictJsonSchema(req.schema) },
        },
        // If omitted, xAI searches the web and X on every call. Summaries stay on the digest.
        search_parameters: { mode: "off" },
        ...(this.effort ? { reasoning_effort: this.effort } : {}),
      }),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
    });
    if (!res.ok) await failFromResponse(res, [this.opts.apiKey]);
    const data = (await res.json()) as {
      choices?: { finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }[];
    };
    const choice = data.choices?.[0];
    if (!choice?.message?.content) throw new IncompleteOutput(choice?.message?.refusal ? "refused" : "empty reply");
    if (choice.finish_reason && choice.finish_reason !== "stop") throw new IncompleteOutput(`finish_reason=${choice.finish_reason}`);
    return parseStructured(req.schema, choice.message.content);
  }
}
