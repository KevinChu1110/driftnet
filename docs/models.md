[← driftnet](../README.md) · **English** · [繁體中文](zh-TW/models.md)

# Models

driftnet asks a model for one thing: fill in a JSON schema. Pick who answers.

| `DRIFTNET_LLM_PROVIDER` | Uses | Key |
|---|---|---|
| `anthropic` | Claude through Anthropic's Messages API | `DRIFTNET_LLM_API_KEY` |
| `openai` | Anything OpenAI-compatible: OpenAI, DeepSeek, OpenRouter, LiteLLM, **Ollama / LM Studio** | `DRIFTNET_LLM_API_KEY` (none for local) |
| `grok` | **Grok (xAI).** OpenAI-compatible Chat Completions at `https://api.x.ai/v1` only, so the key never goes anywhere else. Model defaults to `grok-4.7` | `DRIFTNET_LLM_API_KEY` or `XAI_API_KEY` |
| `gemini` | Google's Gemini API directly (JSON-schema output) | `DRIFTNET_LLM_API_KEY` or `GEMINI_API_KEY` |
| `bedrock` | Amazon Bedrock, Converse API, signed with SigV4 (no AWS SDK) | `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (+ `AWS_SESSION_TOKEN`), or `AWS_BEARER_TOKEN_BEDROCK` |
| `vertex` | Gemini on Google Cloud (Vertex AI) | A service-account JSON file (`GOOGLE_APPLICATION_CREDENTIALS`), or an access token in `DRIFTNET_LLM_API_KEY` |
| `claude-cli` | **Your Claude subscription**, via Claude Code logged in on the same machine | none |
| `gemini-cli` | **Your Google account**, via Gemini CLI logged in on the same machine | none |
| *(empty)* | No model. Links are still extracted and listed (judged too if Jev is on), and wait in the [agent queue](agents.md#let-your-agent-do-the-reading) | none |

```bash
# Grok (xAI). The model is optional (default: grok-4.7, the current flagship).
# On that model, effort defaults to low so a short summary fits the 30s timeout
# (xAI's own default for grok-4.7 is high). The key is sent only to api.x.ai.
DRIFTNET_LLM_PROVIDER=grok
DRIFTNET_LLM_API_KEY=...
# DRIFTNET_LLM_MODEL=grok-4.3          # other text ids: grok-4.6, grok-4.5, grok-4.20-0309-reasoning, grok-4.20-0309-non-reasoning, grok-4.20-multi-agent-0309
# DRIFTNET_LLM_EFFORT=low              # low | medium | high | xhigh; grok-4.3 also accepts none

# Gemini API. The model is optional (default: gemini-flash-latest, which tracks the current Flash model)
DRIFTNET_LLM_PROVIDER=gemini
DRIFTNET_LLM_API_KEY=...

# Amazon Bedrock: a model or inference-profile id from your Bedrock console, in a region you have access to
DRIFTNET_LLM_PROVIDER=bedrock
DRIFTNET_LLM_MODEL=<model id>
DRIFTNET_LLM_REGION=us-east-1            # or AWS_REGION
AWS_ACCESS_KEY_ID=...  AWS_SECRET_ACCESS_KEY=...   # + AWS_SESSION_TOKEN for temporary credentials
# …or, instead of the three AWS variables: AWS_BEARER_TOKEN_BEDROCK=<Bedrock API key>

# Google Vertex AI: a Gemini model id that exists in your region
DRIFTNET_LLM_PROVIDER=vertex
DRIFTNET_LLM_MODEL=<model id>
DRIFTNET_LLM_REGION=us-central1          # default; "global" also works
GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json
GOOGLE_CLOUD_PROJECT=my-project          # optional if the key file names its project
```

> [!NOTE]
> driftnet never reads `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. Exporting those changes how other
> tools bill you: Claude Code, for one, switches from your subscription to API billing. The cloud
> providers do read their own cloud's standard variables (`AWS_*`, `GOOGLE_*`, `GEMINI_API_KEY`,
> `XAI_API_KEY`), because that is where those credentials live.

`grok` posts only to `https://api.x.ai/v1/chat/completions` (the same JSON-schema request the `openai`
provider sends). `DRIFTNET_LLM_BASE_URL` is ignored, redirects are refused, and xAI's live web/X search
is turned off, so a summary sees the digest and nothing fetched on the side. Calls time out after 30 s,
retry 429 / 5xx once, and show xAI's error with the key removed. On `grok-4.7` (the default), driftnet
sends `reasoning_effort=low` unless `DRIFTNET_LLM_EFFORT` is set; other model ids keep xAI's own default
until you set one. `grok-4.20-0309-non-reasoning` does not accept `reasoning_effort`. Text model ids
checked against [xAI's models page](https://docs.x.ai/docs/models): `grok-4.7` (default), `grok-4.6`,
`grok-4.5`, `grok-4.3`, `grok-4.20-0309-reasoning`, `grok-4.20-0309-non-reasoning`,
`grok-4.20-multi-agent-0309`. The same provider files a link when the judge is the model
(`DRIFTNET_JUDGE` empty with no Jev key, or `llm`).

`gemini`, `bedrock` and `vertex` talk to fixed vendor hosts, sign and cache tokens themselves (no
cloud SDK is installed), time out after 30 s, retry 429 / 5xx once, and show the vendor's own error
message without ever printing a key. Bedrock has no schema-enforced output that every model supports,
so the schema goes in the prompt and the reply is validated like any other. driftnet keeps no count
of tokens or spend, whichever provider you pick.

Whatever the provider, replies are validated against the schema; truncated or refused answers are
retried once, and a link the model gives is kept only if it appears in what was fetched.

## A free local model with Ollama

[Ollama](https://ollama.com/download) runs a model on your own computer: no account, no key, no cost per
link. Summaries and sorting then happen on your machine (unless you also set a Jev key, see
[Judges](#judges)); driftnet still downloads the pages you save.

1. Install [Ollama](https://ollama.com/download) and open it. If you already have it, update it first:
   older versions cannot download newer models.
2. In a terminal, download a model. This one is about 4 GB:

   ```bash
   ollama pull qwen3.5:4b
   ```

3. On the driftnet page, open **⚙ Settings → AI** and click **Ollama — qwen3.5:4b** under "Detected on this
   computer". Not there? Check that Ollama is running, then click **Re-scan local AI**.
4. Click **Test connection**. It should say "✓ Connected". On driftnet 2.1.3 and older it says "✕ empty reply"
   with this model: carry on, step 6 takes care of it.
5. Under **⚙ Settings → General**, set **Summary language** to the English name of your language, for example
   `Traditional Chinese (Taiwan)`. Written as `繁體中文`, one of our test cards came out in English.
   Click **Save**.
6. **driftnet 2.1.3 and older only:** quit driftnet, add this line at the end of `~/.driftnet/.env`, and start
   driftnet again:

   ```bash
   DRIFTNET_LLM_EFFORT=none
   ```

   Do this last: on these versions, **Save** in Settings removes the line, so add it back whenever you change a
   setting. The connection test keeps saying "✕ empty reply", but summaries work.

Save a link to try it. In our test a card took from half a minute to a little over a minute; it depends on your
computer and what else it is doing.

| What you see | What to do |
|---|---|
| "✕ empty reply" | The model used up its answer on thinking. Up to 2.1.3: do step 6 and ignore the test. Later versions: set **Reasoning effort** to **Off** |
| Cards stay without a summary, or a timeout | Up to 2.1.3 a summary has 30 seconds; later versions give a local model 5 minutes. Save one link at a time, close heavy programs, or pick a smaller model |
| The model is not listed | Embedding models such as `nomic-embed-text` cannot write summaries, so they are not offered |
| Summaries in the wrong language, or with made-up details | Expect this now and then from a small model. Try a larger one if your computer has the memory |

Tested with Ollama 0.40.25 and `qwen3.5:4b` on an M4 Mac with 16 GB of memory. With other programs keeping the
Mac busy, one link took about 30 seconds on 2.1.3 and two at once timed out. Computers with less memory, and
Windows and Linux, have not been tested here.

Search by meaning uses a separate, much smaller model: see
[how it works](how-it-works.md#search-by-meaning).

## Apple on-device model with apfel

On Apple Silicon with macOS 26 or later, enable Apple Intelligence and let its model download.
Install [apfel](https://github.com/Arthur-Ficial/apfel), run `apfel --model-info` to check availability,
then start it with `apfel --serve --port 19143`. Configure driftnet:

```bash
DRIFTNET_LLM_PROVIDER=openai
DRIFTNET_LLM_BASE_URL=http://127.0.0.1:19143/v1
DRIFTNET_LLM_MODEL=apple-foundationmodel
```

Port 19143 avoids apfel's default 11434, which Ollama also uses. The model's context window and
capabilities vary by Mac and macOS version. apfel does not provide embeddings; semantic search
needs a separate embedding provider. Test summaries before relying on them: the model can invent
details or answer in the wrong language, especially for short posts.
Tested with apfel 1.20.0 on an M4 Mac running macOS 27.2.1 (8,192-token model); macOS 26's
4,096-token model has not been tested here.

For short text posts ending in a question, without links, media or a share note, driftnet displays
the source's final question in its original language instead of model-generated features or answers.
Classification is still model-generated when no separate judge is configured.

<details>
<summary><b>How the CLI providers are locked down</b></summary>

Shared links are untrusted input, so the CLI runs as a bare text model, one call at a time:

| | Claude Code | Gemini CLI |
|---|---|---|
| Tools | all off (`--tools ""`) | all excluded through a system-level settings file |
| Your settings, hooks, MCP servers, `CLAUDE.md` / `GEMINI.md` | not loaded | not loaded |
| Working directory | an empty private temp folder | an empty private temp folder |
| Environment | driftnet's secrets and `ANTHROPIC_API_KEY` removed | driftnet's secrets and `GEMINI_API_KEY` removed |
| Measured | ~4 s per item | ~3.5 s per item |

The CLI must be installed and logged in on the machine running driftnet, and calls count toward your
plan's limits.

> [!WARNING]
> Using a consumer subscription from a program is governed by each vendor's terms; Anthropic does
> not permit third-party products to offer claude.ai login. `claude-cli` runs **your own** Claude
> Code with **your own** login on **your own** machine and is off by default. Check the current terms
> and don't use it to serve other people.

</details>

## Judges

A judge files each link (folder, kind, worth) before the model is asked. `DRIFTNET_JUDGE` picks one:

| `DRIFTNET_JUDGE` | Does |
|---|---|
| *(empty)* | [Jev](https://console.typesafe.ai) if a TypeSafe key is set, otherwise the model files it |
| `jev` | Jev only |
| `rules` | **Free, no model.** Your rules file first, then word overlap with your folder names and descriptions. When it isn't sure it steps aside and the model (or "other") decides |
| `llm` / `heuristic` / `off` | No separate judge: the model files it, or "other" when there is no model |
| *a name* | A judge added by a plugin |

The rules file is `DRIFTNET_JUDGE_RULES`, one rule per line, first match wins:

```text
# pattern                -> folder (an id or the folder's name)
github.com/*             -> coding-agent  # host + path, * matches anything
youtube.com              -> learning      # a bare host also covers its subdomains
kind:repo                -> coding-agent  # repo, product, video, article, post or other
contains:tutorial        -> learning      # a word in the title or text
```

The folder has to exist already, by id or by name: a rule that points at a folder you don't have is skipped
without a warning. The folders above come with the default `ai` template.

## Plugins

A file in `~/.driftnet/plugins` may export `{ extractors, providers, judges }` (all optional; a lone
extractor or a list of extractors still works). A provider is `name: (env) => ({ label, complete })`
and is chosen with `DRIFTNET_LLM_PROVIDER=name`; a judge is `name: (env) => ({ name, judge })` chosen
with `DRIFTNET_JUDGE=name`. See [`examples/plugins/rainbow-judge.mjs`](../examples/plugins/rainbow-judge.mjs).
