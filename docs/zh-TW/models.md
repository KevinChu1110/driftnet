[← driftnet](../../README.zh-TW.md) · [English](../models.md) · **繁體中文**

# 模型

driftnet 只要模型做一件事：把 JSON schema 填好。由你決定誰來回答。

| `DRIFTNET_LLM_PROVIDER` | 使用 | 金鑰 |
|---|---|---|
| `anthropic` | Claude（直接呼叫 Anthropic Messages API） | `DRIFTNET_LLM_API_KEY` |
| `openai` | 所有相容 OpenAI 格式的服務：OpenAI、DeepSeek、OpenRouter、LiteLLM、**Ollama／LM Studio** | `DRIFTNET_LLM_API_KEY`（本機不用） |
| `grok` | **Grok（xAI）。** 只打 `https://api.x.ai/v1` 的 OpenAI 相容 Chat Completions，金鑰不會送到別處。模型預設 `grok-4.7` | `DRIFTNET_LLM_API_KEY` 或 `XAI_API_KEY` |
| `gemini` | 直接接 Google 的 Gemini API（JSON schema 輸出） | `DRIFTNET_LLM_API_KEY` 或 `GEMINI_API_KEY` |
| `bedrock` | Amazon Bedrock，Converse API，用 SigV4 簽章（不裝 AWS SDK） | `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`（＋`AWS_SESSION_TOKEN`），或 `AWS_BEARER_TOKEN_BEDROCK` |
| `vertex` | Google Cloud 上的 Gemini（Vertex AI） | 服務帳戶 JSON 檔（`GOOGLE_APPLICATION_CREDENTIALS`），或把存取權杖填在 `DRIFTNET_LLM_API_KEY` |
| `claude-cli` | **你的 Claude 訂閱**，透過同一台機器上已登入的 Claude Code | 不用 |
| `gemini-cli` | **你的 Google 帳號**，透過同一台機器上已登入的 Gemini CLI | 不用 |
| *（不填）* | 不用模型：照樣擷取、列出（有開 Jev 也會判斷），並排進 [agent 佇列](agents.md#讓你的-agent-來讀) | 不用 |

```bash
# Grok（xAI）。模型可不填（預設 grok-4.7，目前的旗艦模型）。
# 這個模型的推理強度預設 low，短摘要才趕得上 30 秒逾時
# （xAI 自己對 grok-4.7 的預設是 high）。金鑰只會送到 api.x.ai。
DRIFTNET_LLM_PROVIDER=grok
DRIFTNET_LLM_API_KEY=...
# DRIFTNET_LLM_MODEL=grok-4.3          # 其他文字模型：grok-4.6、grok-4.5、grok-4.20-0309-reasoning、grok-4.20-0309-non-reasoning、grok-4.20-multi-agent-0309
# DRIFTNET_LLM_EFFORT=low              # low、medium、high、xhigh；grok-4.3 還接受 none

# Gemini API。模型可不填（預設 gemini-flash-latest，永遠指向目前的 Flash 模型）
DRIFTNET_LLM_PROVIDER=gemini
DRIFTNET_LLM_API_KEY=...

# Amazon Bedrock：填 Bedrock 主控台上的模型或推論設定檔 ID，且該區域你有權限
DRIFTNET_LLM_PROVIDER=bedrock
DRIFTNET_LLM_MODEL=<模型 ID>
DRIFTNET_LLM_REGION=us-east-1            # 或 AWS_REGION
AWS_ACCESS_KEY_ID=...  AWS_SECRET_ACCESS_KEY=...   # 臨時憑證再加 AWS_SESSION_TOKEN
# ……或不用上面三個 AWS 變數，改設 AWS_BEARER_TOKEN_BEDROCK=<Bedrock API 金鑰>

# Google Vertex AI：填你那個區域有的 Gemini 模型 ID
DRIFTNET_LLM_PROVIDER=vertex
DRIFTNET_LLM_MODEL=<模型 ID>
DRIFTNET_LLM_REGION=us-central1          # 預設；也可填 global
GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json
GOOGLE_CLOUD_PROJECT=my-project          # 金鑰檔裡有寫專案就可以不填
```

> [!NOTE]
> driftnet **刻意不讀** `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`。這些變數一旦 export，會改變其他工具的計費方式，
> 例如 Claude Code 會從訂閱額度改走 API 計費。雲端供應商則會讀各自雲端的標準變數
> （`AWS_*`、`GOOGLE_*`、`GEMINI_API_KEY`、`XAI_API_KEY`），因為憑證本來就放在那裡。

`grok` 只 POST 到 `https://api.x.ai/v1/chat/completions`（請求格式和 `openai` 供應商的 JSON schema 相同）。
`DRIFTNET_LLM_BASE_URL` 會被略過、重新導向直接拒絕，xAI 的即時網路／X 搜尋也關掉，摘要只看 driftnet 送出的內容大綱。
呼叫逾時 30 秒，429／5xx 重試一次，錯誤會顯示 xAI 原本的訊息但拿掉金鑰。預設的 `grok-4.7` 會送
`reasoning_effort=low`，除非你設了 `DRIFTNET_LLM_EFFORT`；其他模型維持 xAI 自己的預設，直到你指定。
`grok-4.20-0309-non-reasoning` 不接受 `reasoning_effort`。對照 [xAI 模型頁](https://docs.x.ai/docs/models) 的文字模型 ID：
`grok-4.7`（預設）、`grok-4.6`、`grok-4.5`、`grok-4.3`、`grok-4.20-0309-reasoning`、
`grok-4.20-0309-non-reasoning`、`grok-4.20-multi-agent-0309`。判斷器就是模型時（`DRIFTNET_JUDGE` 留空且沒有 Jev 金鑰，或設 `llm`），
也是用這同一個供應商來歸檔。

`gemini`、`bedrock`、`vertex` 只連固定的供應商網址，簽章和權杖快取都自己做（不裝任何雲端 SDK），逾時 30 秒，
429／5xx 重試一次，錯誤會顯示供應商原本的訊息，但絕不印出金鑰。Bedrock 沒有每個模型都支援的強制 schema 輸出，
所以 schema 放在提示裡，回覆照樣用 schema 驗證。不管選哪個供應商，driftnet 都不統計 token 或花費。

不論哪家模型，回覆都會照 schema 驗證；被截斷或拒答時重試一次；模型給的連結，只有真的出現在抓到的內容裡才會保留。

## 用 Ollama 跑免費的本機模型

[Ollama](https://ollama.com/download) 讓模型在你自己的電腦上跑：不用帳號、不用金鑰，每個連結都不花錢。
摘要和分類都在你的電腦上完成（除非你另外設了 Jev 金鑰，見[判斷器](#判斷器)）；你存的網頁還是要由 driftnet 連網下載。

1. 安裝 [Ollama](https://ollama.com/download) 並打開。已經裝過的話先更新，舊版不能下載較新的模型。
2. 在終端機下載模型，這個大約 4 GB：

   ```bash
   ollama pull qwen3.5:4b
   ```

3. 在 driftnet 網頁打開 **⚙ 設定 → AI**，在「在本機偵測到的 AI」按 **Ollama — qwen3.5:4b**。
   沒看到的話，確認 Ollama 有在執行，再按**重新偵測本機 AI**。
4. 按**測試連線**，應該出現「✓ 連線成功」。driftnet 2.1.3 和更早的版本搭配這個模型會顯示「✕ empty reply」，
   先繼續，第 6 步會處理。
5. 到 **⚙ 設定 → 一般**，把**摘要語言**設成 `Traditional Chinese (Taiwan)`。填「繁體中文」時，
   我們測到一張卡片寫成英文。設好按**儲存**。
6. **只有 driftnet 2.1.3 和更早的版本要做：** 結束 driftnet，在 `~/.driftnet/.env` 最後加上這一行，再重新打開：

   ```bash
   DRIFTNET_LLM_EFFORT=none
   ```

   這步要最後做：這些版本在設定頁按**儲存**會把這一行刪掉，之後每次改設定都要再加回去。
   測試連線會一直顯示「✕ empty reply」，但摘要是正常的。

存一個連結試試看。我們實測一張卡片要半分鐘到一分多鐘，看你的電腦和當時還在跑什麼。

| 看到什麼 | 怎麼辦 |
|---|---|
| 「✕ empty reply」 | 模型把回答的額度都用在思考了。2.1.3 和更早的版本：做第 6 步，測試結果不用理會。之後的版本：把**推理強度**設成**關閉** |
| 卡片一直沒有摘要，或顯示逾時 | 2.1.3 和更早的版本每則摘要限 30 秒，之後的版本給本機模型 5 分鐘。一次存一個連結、關掉吃資源的程式，或換小一點的模型 |
| 清單裡沒有那個模型 | `nomic-embed-text` 這類 embedding 模型不能寫摘要，所以不會列出來 |
| 摘要語言不對，或有捏造的內容 | 小模型偶爾會這樣。電腦記憶體夠的話，換大一點的模型 |

實測環境：Ollama 0.40.25、`qwen3.5:4b`、16 GB 記憶體的 M4 Mac。當時電腦同時在忙別的工作，2.1.3 存一個連結約 30 秒，
同時存兩個會逾時。記憶體更少的電腦、Windows 和 Linux 還沒有測過。

用意思搜尋用的是另一個小很多的模型，見[運作方式](how-it-works.md#以語意搜尋)。

## 透過 apfel 使用 Apple 本機模型

在 Apple Silicon、macOS 26 以上的 Mac 啟用 Apple Intelligence，等模型下載完成。
安裝 [apfel](https://github.com/Arthur-Ficial/apfel)，用 `apfel --model-info` 確認模型可用，
再執行 `apfel --serve --port 19143`。driftnet 設定如下：

```bash
DRIFTNET_LLM_PROVIDER=openai
DRIFTNET_LLM_BASE_URL=http://127.0.0.1:19143/v1
DRIFTNET_LLM_MODEL=apple-foundationmodel
```

使用 19143 是為了避開 apfel 預設的 11434；Ollama 也使用該連接埠。模型的上下文長度與能力依 Mac 和
macOS 版本而異。apfel 不提供 embedding，語意搜尋需要另外設定 embedding 供應商。
使用前請核對摘要：模型可能捏造細節或使用錯誤語言，尤其是簡短貼文。
已在 M4、macOS 27.2.1，以 apfel 1.20.0 和 8,192-token 模型實測；macOS 26 的
4,096-token 模型尚未在此測試。

對於以問句結尾、沒有連結、媒體和分享附註的簡短文字貼文，driftnet 會顯示原文最後一個問句，而不是讓模型推測功能或答案；
問句保留原文語言。沒有另外設定判斷器時，分類仍由模型產生。

<details>
<summary><b>CLI 供應商怎麼隔離</b></summary>

分享進來的連結是不可信的內容，所以 CLI 被鎖成純文字模型，一次只跑一個：

| | Claude Code | Gemini CLI |
|---|---|---|
| 工具 | 全部關閉（`--tools ""`） | 用系統層級設定檔全部排除 |
| 你的設定、hooks、MCP、`CLAUDE.md`／`GEMINI.md` | 不載入 | 不載入 |
| 工作資料夾 | 空的私人暫存資料夾 | 空的私人暫存資料夾 |
| 環境變數 | 拿掉 driftnet 的機密和 `ANTHROPIC_API_KEY` | 拿掉 driftnet 的機密和 `GEMINI_API_KEY` |
| 實測 | 每則約 4 秒 | 每則約 3.5 秒 |

跑 driftnet 的那台機器要裝好 CLI 並登入；每次呼叫都會計入你方案的用量上限。

> [!WARNING]
> 用程式呼叫個人訂閱，受各家條款規範；Anthropic 不允許第三方產品提供 claude.ai 登入。`claude-cli` 是在
> **你自己的**機器上、用**你自己的**登入、跑**你自己的** Claude Code，預設關閉。使用前請確認最新條款，
> 也不要拿來替別人提供服務。

</details>

## 判斷器

判斷器在問模型之前，先決定每個連結的資料夾、類型和值不值得看。用 `DRIFTNET_JUDGE` 選：

| `DRIFTNET_JUDGE` | 做什麼 |
|---|---|
| *（不填）* | 有 TypeSafe 金鑰就用 [Jev](https://console.typesafe.ai)，否則交給模型 |
| `jev` | 只用 Jev |
| `rules` | **免費，不用模型。** 先看你的規則檔，再看頁面用字和資料夾名稱、說明的重疊。沒把握就讓位，由模型（或「other」）決定 |
| `llm`／`heuristic`／`off` | 不用獨立的判斷器：交給模型，沒有模型就放「other」 |
| *名稱* | 外掛新增的判斷器 |

規則檔用 `DRIFTNET_JUDGE_RULES` 指定，一行一條，由上往下第一條符合的生效：

```text
# 樣式                   -> 資料夾（ID 或資料夾名稱）
github.com/*             -> coding-agent  # 網域＋路徑，* 代表任意字元
youtube.com              -> learning      # 只寫網域時，子網域也算
kind:repo                -> coding-agent  # repo、product、video、article、post 或 other
contains:教學             -> learning      # 標題或內文裡出現這個詞
```

資料夾必須已經存在（填 ID 或名稱都可以）：指到不存在的資料夾時，那一條會直接略過，不會有警告。
上面這幾個資料夾是預設的 `ai` 樣板就有的。

## 外掛

`~/.driftnet/plugins` 裡的檔案可以匯出 `{ extractors, providers, judges }`（都是選填；單一擷取器或擷取器清單仍然可用）。
供應商寫成 `名稱: (env) => ({ label, complete })`，用 `DRIFTNET_LLM_PROVIDER=名稱` 選；判斷器寫成
`名稱: (env) => ({ name, judge })`，用 `DRIFTNET_JUDGE=名稱` 選。範例見
[`examples/plugins/rainbow-judge.mjs`](../../examples/plugins/rainbow-judge.mjs)。
