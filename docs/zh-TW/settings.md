[← driftnet](../../README.zh-TW.md) · [English](../settings.md) · **繁體中文**

# 設定

所有設定都是環境變數，通常寫在 `~/.driftnet/.env`，常用的見 [`.env.example`](../../.env.example)，這一頁是完整清單。
常用的也可以在網頁的 **⚙ 設定** 改；由執行環境本身（systemd、Docker、shell）設定的變數優先，在網頁上只能看不能改。

driftnet 啟動時會檢查設定：`DRIFTNET_ACCESS`、`DRIFTNET_LOCAL_TRUST`、`DRIFTNET_TRUST_PROXY` 或 `PORT` 寫錯時不會啟動，並說明是哪個設定；
檔案裡的數量設定不是整數或低於下限時只會警告並改用預設值；高於上限的整數會警告並改用上限。

<details>
<summary><b>全部設定</b></summary>

| 變數 | 預設 | 用途 |
|---|---|---|
| `DRIFTNET_LLM_PROVIDER` | *（關閉）* | `anthropic`、`openai`、`grok`、`gemini`、`bedrock`、`vertex`、`claude-cli`、`gemini-cli`、外掛名稱，或留空 |
| `DRIFTNET_LLM_MODEL` | — | 模型名稱。`anthropic`、`openai`、`bedrock`、`vertex` 必填；`gemini` 預設 `gemini-flash-latest`；`grok` 預設 `grok-4.7`；`claude-cli` 預設 `haiku` |
| `DRIFTNET_LLM_API_KEY` | — | 該供應商的金鑰（Ollama／LM Studio 不用；`vertex` 可填存取權杖代替金鑰檔；`grok` 的金鑰只送到 api.x.ai） |
| `DRIFTNET_LLM_REGION` | `vertex`：`us-central1` | `bedrock`（沒填時用 `AWS_REGION`）和 `vertex` 的區域 |
| `AWS_ACCESS_KEY_ID` · `AWS_SECRET_ACCESS_KEY` · `AWS_SESSION_TOKEN` | — | `bedrock` 的憑證 |
| `AWS_BEARER_TOKEN_BEDROCK` | — | `bedrock` 改用 Bedrock API 金鑰，不用上面三個 |
| `GOOGLE_APPLICATION_CREDENTIALS` · `DRIFTNET_VERTEX_CREDENTIALS` | — | `vertex`：服務帳戶金鑰檔（第二個也可以直接放 JSON 內容） |
| `GOOGLE_CLOUD_PROJECT` | 取自金鑰檔 | `vertex` 的專案 |
| `GEMINI_API_KEY` | — | `DRIFTNET_LLM_API_KEY` 沒填時，`gemini` 用這個 |
| `XAI_API_KEY` | — | `DRIFTNET_LLM_API_KEY` 沒填時，`grok` 用這個。只會送到 api.x.ai |
| `DRIFTNET_LLM_BASE_URL` | 各供應商官方位址 | `openai`（通常以 `/v1` 結尾）與 `anthropic`（不含 `/v1`）供應商的端點；兩者切換時請先移除這個設定，否則金鑰會送到舊的位址。`grok` 會略過 |
| `DRIFTNET_LLM_ALLOW_LOCAL` | — | 模型與 embedding 端點都經過 SSRF 守門：這台電腦（localhost）一律可用；設 `1` 才放行 base URL 裡填的那一台內網主機（例如區網另一台跑 Ollama 的機器） |
| `DRIFTNET_LLM_EFFORT` | `anthropic` 與 `grok`（`grok-4.7`）：`low` | `anthropic`：`low`～`xhigh`；`openai` 與 `grok`：`reasoning_effort`（`low`～`xhigh`；`grok-4.3` 和 Ollama 還接受 `none`）；`claude-cli`：`--effort`。`grok-4.7` 留空會送 `low`（xAI 自己的預設是 `high`） |
| `DRIFTNET_CLI_PATH` | `claude`／`gemini` | `claude-cli`／`gemini-cli` 使用的執行檔 |
| `DRIFTNET_CLI_CONCURRENCY` | `1` | 同時最多跑幾個 CLI |
| `DRIFTNET_LANGUAGE` | `English` | 摘要和 bot 回覆的語言 |
| `DRIFTNET_SUMMARY_DEPTH` | `standard` | 每張卡片寫多少：`brief`、`standard` 或 `detailed`（只有 `detailed` 會保留試用方式） |
| `DRIFTNET_LOCALE` | 跟 `DRIFTNET_LANGUAGE` | 強制 bot 自己的用語用 `en`、`zh-TW`、`zh-CN`、`ja`、`ko` 或 `es` |
| `DRIFTNET_REPLY` | `link` | 聊天回覆：`link`（一行＋網頁連結）、`full`（摘要直接貼在聊天室）或 `off` |
| `DRIFTNET_REPLY_STYLE` | `rich` | `rich`（embed、Block Kit、Flex 卡片、投票按鈕）或 `text`（純文字） |
| `TYPESAFE_API_KEY` | `~/.typesafe/api_key` | 啟用 Jev 判斷；`DRIFTNET_JUDGE=off` 可關閉 |
| `DRIFTNET_JUDGE` | 有金鑰就 Jev | `jev`、`rules`、`llm`、`heuristic`、`off` 或外掛的判斷器（見[判斷器](models.md#判斷器)） |
| `DRIFTNET_JUDGE_RULES` | — | `rules` 判斷器的規則檔 |
| `DRIFTNET_MIN_CONFIDENCE` | `0.4` | Jev 信心低於此值時改由模型分類 |
| `DRIFTNET_DIGEST_TOKENS` | `350` | 頁面大綱的 token 預算 |
| `DRIFTNET_FOLDERS` | `ai` | 新資料庫的起始資料夾樣板：`ai`（AI 與程式）、`research`（論文、文章、資料集……）或 `everyday`（料理、旅行、理財……）。清單還是空的時候，網頁上也能選 |
| `DRIFTNET_DIGEST` | `off` | 定時把摘要貼進你的聊天室：`off`、`daily` 或 `weekly`（見[每週摘要](ways-in.md)） |
| `DRIFTNET_DIGEST_AT` | `09:00` | 每天的時間，`HH:MM`，依 `DRIFTNET_TIMEZONE` 的時區 |
| `DRIFTNET_TIMEZONE` | 伺服器本地時間 | 定期摘要用的時區，例如 `Asia/Taipei`。沒設時會遵守 `TZ` 變數 |
| `DRIFTNET_DIGEST_DAY` | `mon` | `weekly` 的星期幾：`mon`…`sun` |
| `DRIFTNET_DIGEST_TO` | — | 送到哪裡，以逗號分隔：`telegram:<聊天室 id>`、`discord:<頻道 id>`、`slack:<頻道 id>`、`line:<使用者、群組或聊天室 id>`；使用已設定的機器人 token |
| `DRIFTNET_WEBHOOK_URL` | — | 以 JSON POST 到這裡的時機：收進新卡片（`item.added`）、寫好摘要或重新抓取（`item.updated`）、丟進垃圾桶或還原（`item.trashed`／`item.restored`），以及送出定期摘要（`digest.sent`）。移動資料夾，或改最愛、筆記、標籤、投票都不會送。逾時 5 秒、1 秒後重試一次、不跟隨轉址 |
| `DRIFTNET_WEBHOOK_SECRET` | — | 為每次推送簽章：`X-Driftnet-Signature: sha256=<"<X-Driftnet-Timestamp>.<內容>" 的 hmac>`。拒收太舊的時間戳記即可防重送；重試時 `X-Driftnet-Delivery` 不變 |
| `DRIFTNET_WEBHOOK_ALLOW_LOCAL` | — | 設 `1` 允許 Webhook 打到內網位址（例如區網裡的 n8n），只限你填的那台主機 |
| `DRIFTNET_CATEGORIES` | 內建 | 起始資料夾的 JSON 檔：`{ "id": "說明" }`，只在新資料庫用一次，之後直接在網頁上改 |
| `GITHUB_TOKEN` | — | GitHub API 上限從每小時 60 次提高到 5,000 次 |
| `DRIFTNET_SUMMARY_RULES` | — | 每次摘要都要遵守的自訂規則，例如「說明是否免費」；agent 也會收到 |
| `DRIFTNET_PROFILE` | — | 你是誰、關心什麼，最多 600 字（⚙ 設定 › AI › 關於你）。模型用它判斷什麼值得你花時間，並寫每張卡片的「為什麼值得看」；agent 也會收到。它只在模型的 system prompt 放一次（約 150 token，所以 prompt caching 照常命中），也不會被抄進卡片 |
| `DRIFTNET_UPDATE_CHECK` | 關閉 | 設 `1` 後，driftnet 啟動時會向 `registry.npmjs.org` 查最新版本號（一天最多一次），有新版就在網頁標題列顯示小提示「driftnet x.y.z 已發布」（`driftnet status` 也會顯示）。不會傳送任何與你有關的資料。預設關閉，設 `1` 才開啟 |
| `DRIFTNET_EMBED` | `auto` | 以語意搜尋：`auto` 或 `off`。其他 `DRIFTNET_EMBED_*` 設定見[以語意搜尋](how-it-works.md#以語意搜尋) |
| `DRIFTNET_BLOCK_DOMAINS` | — | 永遠不收錄的網域（含子網域），用逗號分隔 |
| `DRIFTNET_LINKS_PER_MESSAGE` | `10` | 一則聊天訊息最多讀幾條連結（1 到 999），其餘不讀（每條連結都可能花一次模型呼叫，而群組裡任何人都能貼連結） |
| `DRIFTNET_LINKS_PER_HOUR` | `60` | 每個聊天室／頻道每小時最多讀幾條連結（⚙ 設定可填 1 到 9999，這裡最多 100000），超過的不讀，等這一小時過去 |
| `DRIFTNET_HEALTH` | `off` | `weekly` 約每週重新檢查連結，並標記失效、封存、久未更新的卡片（見「連結健康檢查」）。預設關閉：會對外發送請求 |
| `DRIFTNET_VIDEO` | `auto` | `auto` 使用已安裝的 `yt-dlp`、`ffmpeg`、`tesseract`、`whisper`；`captions` 只讀字幕和說明（省電）；`watch` 在 `auto` 之後，仍太少時讓 Gemini／Vertex 直接看影片（會把影片或 YouTube 連結送給該模型）；`off` 完全不讀影片（見「Reels 與 Shorts」） |
| `DRIFTNET_VIDEO_FRAMES` | `off` | `vision` 在內容仍太少時，把最多 8 張不重複的畫面附在同一次摘要請求裡（只送給你設定的模型，模型必須看得懂圖片，例如 Ollama 的視覺模型） |
| `DRIFTNET_YTDLP`、`DRIFTNET_FFMPEG`、`DRIFTNET_TESSERACT`、`DRIFTNET_WHISPER` | 從 `PATH` 找 | 不在 `PATH` 的工具的完整路徑（`whisper` 也可指向 `whisper-cli`；whisper.cpp 還需要 `DRIFTNET_WHISPER_MODEL`，指向模型檔） |
| `DRIFTNET_YTDLP_IMPERSONATE` | — | 讓 yt-dlp 假裝成某個瀏覽器（`chrome`、`safari`、`firefox`，或 `chrome-136:macos`），給拒絕一般程式連線的網站用。需要 yt-dlp 旁邊裝有 curl_cffi（Homebrew 版已內建；用 pip 的話 `pip install 'yt-dlp[curl-cffi]'`），可用 `yt-dlp --list-impersonate-targets` 確認。填了不支援的值會讓每支影片都失敗，沒有就留空 |
| `DRIFTNET_YTDLP_JS_RUNTIME` | 自動 | yt-dlp 讀 YouTube 時用的 JavaScript runtime：先 deno（yt-dlp 自己會開），再 node、bun（從 `PATH` 找，最後用 driftnet 自己的 node）。`driftnet status` 會顯示找到什麼。可填 `node`、`bun`、`node:/path/to/node` 或 `off` 覆寫 |
| `DRIFTNET_YTDLP_COOKIES` | — | 給 yt-dlp 用的 `cookies.txt` 路徑（Netscape 格式，從已登入的瀏覽器匯出）：Facebook、Instagram 不給匿名訪客看的貼文，以及 YouTube 的「登入以確認你不是機器人」都靠它 |
| `DRIFTNET_PLUGINS` | `~/.driftnet/plugins` | 外掛（擷取器、供應商、判斷器；`.js`／`.mjs`）的資料夾，範例見 [`examples/plugins`](../../examples/plugins) |
| `DRIFTNET_TOKEN` | — | 管理密碼：寫入、改設定、管理 agent 金鑰、完整的 MCP 工具、agent 佇列。可以在網頁上設定 |
| `DRIFTNET_READ_KEY` | — | 唯讀分享碼（放 header 或 `?key=`）：只能讀，MCP 也只有讀取類工具 |
| `DRIFTNET_ACCESS` | `public` | `public`：任何人都能讀。`private`：讀取要密碼、分享碼或 agent 金鑰 |
| `DRIFTNET_CLOUDFLARED` | `cloudflared` | `cloudflared` 的路徑，給網頁上的「公開網址」按鈕用 |
| `DRIFTNET_PUBLIC_URL` | — | 回覆裡附上網頁連結 |
| `DRIFTNET_HOME` | `~/.driftnet` | 放 `.env`、資料庫和服務日誌的資料夾 |
| `DRIFTNET_DB` | `~/.driftnet/driftnet.db` | SQLite 檔案位置 |
| `DRIFTNET_HOST`／`PORT` | `127.0.0.1`／`8787` | 監聽位址。沒有 `DRIFTNET_TOKEN` 時，只有本機與允許的本機擴充功能可修改清單；遠端訪客只能讀取。設了密碼之後，再設 `DRIFTNET_ACCESS=private` 可讓讀取也需要金鑰 |
| `DRIFTNET_ALLOWED_HOSTS` | — | driftnet 只回應發給本機、`DRIFTNET_PUBLIC_URL`、tunnel 或這裡列出的主機名稱（逗號分隔）的請求，避免網頁透過 DNS 手法連進來。帶著密碼、金鑰或 token 的請求，以及有簽章的聊天 webhook，用任何名稱都能通過 |
| `DRIFTNET_OPEN` | `1` | 還沒存過設定（沒有 `~/.driftnet/.env`）時，`npx driftnet` 啟動會自動開瀏覽器；存過之後請自己打開網頁。設 `0` 則一律不開 |
| `DRIFTNET_MEDIA_CACHE_MB` | `300` | 卡片圖片快取可用的磁碟空間 |
| `DRIFTNET_ALLOW_PRIVATE_URLS` | — | 設 `1` 允許抓取私有或本機位址的連結（內網頁面）。預設關閉，否則分享進來的連結可能讀到你電腦或內網上的服務 |
| `DRIFTNET_AGENT` | `local` | stdio MCP 伺服器記錄的 agent 名稱 |
| `TYPESAFE_ENDPOINT` | TypeSafe API | 覆寫 Jev 的端點 |
| `TELEGRAM_BOT_TOKEN` · `DISCORD_BOT_TOKEN` | — | 聊天平台 |
| `DRIFTNET_TELEGRAM_CHATS` | — | Telegram 機器人只回應這些聊天室（以逗號分隔的 chat id）。不設：任何聊天室都可以，也就是找到機器人的人都能加連結（每個新聊天室會在紀錄裡印出 id；機器人這樣開放時，⚙ 設定 › 聊天室會顯示提醒） |
| `DISCORD_CHANNELS` | — | driftnet 只聽這些頻道（以逗號分隔的頻道 id）。不設：機器人讀得到的每個頻道。用來限制誰能加連結，或和其他 bot 共用 token 時使用。Slack 和 LINE 沒有這種名單 |
| `SLACK_APP_TOKEN` · `SLACK_BOT_TOKEN` · `SLACK_SIGNING_SECRET` | — | Slack（Socket Mode 或 webhook） |
| `LINE_CHANNEL_SECRET` · `LINE_CHANNEL_ACCESS_TOKEN` | — | LINE |

**HTTP：** `GET /` · `GET /api/items[/:id]`（`?view=favorites|trash`；更正過拼字的搜尋會帶 `X-Search-Corrected` 標頭（URI 編碼），`?fuzzy=0` 可關閉）· `POST /api/items/:id/feedback` ·
`POST /api/items/:id/{trash,restore,favorite,unfavorite,move}` · `GET|POST /api/folders` · `PATCH|DELETE /api/folders/:id` · `GET /api/folders/:id/pack`（`?s=` 簽名連結）· `GET /api/folders/:id/pack-link` · `POST /api/ingest`（新卡片的回覆可能帶 `missing`：`page` 或 `summary`）·
`POST /api/chat` · `POST /api/digest/send`（`{"dryRun": true}` 只顯示內容）· `POST /api/pending` · `POST /api/items/:id/enrich` · `GET /api/stats` ·
`PUT /api/items/:id/note` · `PUT /api/items/:id/tags` · `DELETE /api/items/:id`（限垃圾桶內）· `DELETE /api/trash` · `GET|DELETE /api/items/:id/history` · `POST /api/items/:id/history/:v/restore` · `GET|POST /api/notes` · `PUT|DELETE /api/notes/:id` · `GET /api/export`（`?format=vault`、`?folder=<id>`）· `POST /api/import`（`{content}` 或資料夾包的 `{url}`）· `GET /api/import/:job` ·
`GET|PUT /api/settings`（限本機，或帶 token）· `GET /api/backup`（`?secrets=1` 並在 `X-Driftnet-Confirm` 標頭再送一次密碼）· `POST /api/backup/restore`（body 是 zip；兩者都限管理密碼）· `POST|DELETE /api/session`（網頁登入：用密碼換工作階段，`DELETE` 結束它）· `GET|POST /api/agent-tokens` · `DELETE /api/agent-tokens/:id[?purge=1]`（撤銷，或移除已撤銷的；限管理密碼）· `GET /api/categories` · `POST /api/items/:id/refresh` · `POST /api/items/:id/health` · `POST /api/folders/template` · `GET /llms.txt` · `GET /feed.xml` · `GET /openapi.json` · `/mcp`

</details>

## 備份與還原

**⚙ 設定 › 一般 › 備份** 會下載一個 zip：`driftnet.db`（一致的快照，driftnet 執行中也能做）、`settings.env` 和 `manifest.json`（driftnet 版本、資料庫結構版本、日期、卡片數）。**`settings.env` 不含密碼、金鑰和 token**；勾選「包含密碼和金鑰」並再輸入一次管理員密碼才會保留。通知用的金鑰和已訂閱的裝置也不會放進去，所以還原這種備份後，每台裝置要重新開啟通知。從檔案還原時會先檢查（必須是 driftnet 的備份、資料庫完整、不是來自較新版的 driftnet），把目前的資料留成 `driftnet.db.before-restore-<時間>`，並在 driftnet 下次啟動時換上備份，所以頁面會請你重新啟動。備份裡的設定只會顯示、不會自動套用，需要的自己複製。只有管理員密碼能備份或還原，分享金鑰和 agent token 都不行。終端機：`npx driftnet backup -o driftnet.zip`（沒開時也能用）和 `npx driftnet restore driftnet.zip`（driftnet 必須先停掉）。自己啟動 driftnet 的 agent（`driftnet mcp`）還開著舊資料：還原後請重新連接它們的 driftnet MCP 伺服器，在那之前它們只會回報錯誤，不會儲存。

### 進階環境變數

| 變數 | 用途 |
|---|---|
| `DRIFTNET_EXTENSION_ID` | 沒設密碼時，哪個 Chrome 擴充功能可以呼叫本機 driftnet。預設只有 Chrome 線上應用程式商店的版本。未封裝的版本請填 `chrome://extensions` 顯示的 ID，或填 `any` 允許本機上所有擴充功能。填了 ID 之後，其他擴充功能即使帶密碼或 token 也會被拒絕。 |
| `DRIFTNET_LOCAL_TRUST` | 設為 `off` 後，來自本機的請求不再視為擁有者：網頁、擴充功能和指令都需要密碼或 token（適合多人共用的電腦）。需要先設定 `DRIFTNET_TOKEN`。預設 `on`。 |
| `DRIFTNET_TRUST_PROXY` | `cloudflare` 才相信 `CF-Connecting-IP`；`none` 只算連線來源位址；不設則讀本機代理的 `X-Forwarded-For` 最後一筆。 |
| `DRIFTNET_OAUTH` / `DRIFTNET_OAUTH_REDIRECT_ALLOWLIST` | 遠端 MCP 登入，見[放到網路上](online.md)。 |
