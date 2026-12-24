<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/banner-zh-TW-dark.svg">
  <img src="assets/banner-zh-TW-light.svg" alt="driftnet：把連結丟進群組聊天室，自動分類、說明、整理成可搜尋的清單" width="100%">
</picture>

[English](README.md) · **繁體中文**

**[▶ 線上試玩](https://kevinchu1110.github.io/driftnet/demo/)** · **[開始使用](#-開始使用)** · **[官方網站](https://kevinchu1110.github.io/driftnet/zh-TW/)** · **[Chrome 擴充](https://chromewebstore.google.com/detail/driftnet/inmlinbodfopmanbllkkjcgheelacddm)** · **[iPhone App](#-iphone-app)** · **[文件](#-文件)**

🆕 **2.1 版新功能：** 不用開終端機的[桌面版](docs/zh-TW/desktop.md)、在卡片上看到 GitHub 專案的新版本、搜尋打錯字時會提示「你要找的是不是…」，以及分享前先檢查連結有沒有可疑跡象。[更新內容](CHANGELOG.md)（英文） · **從 1.x 升級？** 部分 MCP 工具改了名字，請看[升級對照表](https://github.com/KevinChu1110/driftnet/releases/tag/v2.0.0) · [安全模型](docs/zh-TW/security.md) · [哪些不會變](docs/zh-TW/stability.md)

[![npm](https://img.shields.io/npm/v/driftnet?logo=npm&color=CB3837)](https://www.npmjs.com/package/driftnet)
[![Chrome Web Store](https://img.shields.io/badge/Chrome%20Web%20Store-install-4285F4?logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/driftnet/inmlinbodfopmanbllkkjcgheelacddm)
[![Glama MCP server](https://glama.ai/mcp/servers/KevinChu1110/driftnet/badges/score.svg)](https://glama.ai/mcp/servers/KevinChu1110/driftnet)
[![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/kevinchu1110/driftnet)
[![driftnet MCP server](https://mcprush.com/badge/driftnet-mcp/card.svg)](https://mcprush.com/to/driftnet-mcp?ref=badge)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

</div>

<p align="center"><img src="assets/demo-zh-TW.gif" alt="driftnet 示範：聊天室裡的連結變成分類好、附說明、可搜尋的卡片，你的代理也能使用" width="100%"></p>

## 📖 一本讓你找回所學的記事本

這個專案是從我自己的困擾開始的。Facebook、YouTube 和 Threads 上，常有人分享 AI 和科技知識。
滑過十則貼文可能不到三十秒，裡面卻可能有影片、長文章、工具和專案。我沒有時間一篇篇看完，
只好先把連結丟到 LINE 或 Muse，等有空再回來讀。

但收藏裡只有一串網址，看不出內容。存到一百個之後，我怎麼找出那篇在講「網站視覺怎麼優化」、
「動畫怎麼做」或「資安怎麼稽查」？我需要的不只是收藏連結，而是一本能整理知識、之後找得回來的記事本。

**driftnet 是我做給自己的科技知識記事本。** 它把從聊天室、瀏覽器、舊書籤或指令列收來的連結，
集中存在你電腦上的同一本記事本裡。接上模型後，它能追到貼文介紹的專案、寫下簡短摘要並建議分類；
不接模型也能先把連結存下來。之後用全文搜尋找回內容，或讓你的 AI agent 透過 MCP 查同一份記事本。

## 🚀 開始使用

全部跑在你自己的電腦上——不用租伺服器，也不用註冊帳號。

### 1. 10 秒試玩（免安裝）

**[▶ 線上試玩](https://kevinchu1110.github.io/driftnet/demo/)** — 直接在瀏覽器裡跑真正的 driftnet 網頁。

### 2. 在自己的電腦跑（一行指令）

不想裝 Node.js、也不想開終端機？改用 **[桌面版](docs/zh-TW/desktop.md)**，支援 macOS（Apple 晶片）、Windows 和 Linux。

需要 [Node.js](https://nodejs.org) 22.19 以上。沒用過終端機？[Mac 和 Windows 一步一步教你](docs/zh-TW/install-beginners.md)。

```bash
npx driftnet
```

第一次啟動時，瀏覽器會自動打開 **http://localhost:8787**（*localhost* 就是「這台電腦」，別人看不到）；存過設定之後，請自己打開這個網址。到 **⚙ 設定 → AI** 選一個供應商和模型，也可以先跳過（連結照樣會存下來，先放在「其他」等待整理；也可以讓 AI agent 幫你寫摘要，見 [Agent](docs/zh-TW/agents.md)）。

- **一次接好這台電腦上的 AI 工具**（Claude Code、Claude Desktop、Cursor、Windsurf、Codex、Gemini CLI、VS Code）：`npx driftnet init`
- **登入後自動啟動、在背景執行**（macOS、Linux；Windows 為實驗性。不設的話，關掉終端機視窗 driftnet 就會停）：
  ```bash
  npx driftnet service install      # 看狀態：npx driftnet service status · 取消：npx driftnet service uninstall
  ```

設定存在 `~/.driftnet/.env`，清單存在 `~/.driftnet/driftnet.db`。

### 3. 或交給你的 AI agent 安裝

把下面這句複製給 Claude Code、Cursor、Codex，或任何能在你電腦上執行指令的 agent：

```text
Read https://raw.githubusercontent.com/KevinChu1110/driftnet/main/docs/llms-install.txt and set up driftnet for me.
```

它會檢查 Node.js、啟動 driftnet、透過 MCP 把自己接上，完成後告訴你。

<details>
<summary><b>加入第一個連結</b></summary>

任選一種：

- **在網頁上：** 把連結貼進輸入框，按「收錄」。
- **在終端機：** `npx driftnet add https://github.com/paperclipai/paperclip`
- **在瀏覽器：** [Chrome 擴充](https://chromewebstore.google.com/detail/driftnet/inmlinbodfopmanbllkkjcgheelacddm)會送出你正在看的頁面。
- **在聊天室：** 到 ⚙ 設定 → 聊天室 貼上 Discord、Telegram、Slack 或 LINE 機器人的 token（[怎麼取得](docs/zh-TW/ways-in.md)），直接把連結丟進去。LINE 另外需要[公開網址](docs/zh-TW/online.md)。

5～30 秒內就會出現一張卡片（用自己電腦上的模型可能要一分鐘以上）：它是什麼、為什麼值得你看、放進了哪個資料夾。

</details>

<details>
<summary><b>哪種用法適合你</b></summary>

| 你是 | 從這裡開始 | 模型 |
|---|---|---|
| 只有我自己，用我的電腦 | [Chrome 擴充](docs/zh-TW/chrome-extension.md)加[網頁](docs/zh-TW/web-page.md) | [Ollama](docs/zh-TW/models.md#用-ollama-跑免費的本機模型)、[透過 apfel 使用 Apple 本機模型](docs/zh-TW/models.md#透過-apfel-使用-apple-本機模型)、Grok（xAI），或不接——見[模型](docs/zh-TW/models.md) |
| 一個群組聊天室 | Discord、Telegram、Slack 或 LINE 機器人，見[接法](docs/zh-TW/ways-in.md) | 任選，包含 Grok（xAI） |
| 我的 agent | [MCP、Claude Code 外掛或 agent 佇列](docs/zh-TW/agents.md) | 不用接：由 agent 自己讀 |

</details>

<details>
<summary><b>其他跑法：從原始碼、Docker</b></summary>

從原始碼跑，想改程式或設成登入後自動執行：

```bash
git clone https://github.com/KevinChu1110/driftnet && cd driftnet
pnpm install
pnpm start                                                 # http://localhost:8787
pnpm service:install                                       # 選用：登入後自動執行（macOS／Linux）
```

用 Docker（一行指令）：

```bash
docker run -d -p 127.0.0.1:8787:8787 -v driftnet_data:/data -e DRIFTNET_HOST=0.0.0.0 -e DRIFTNET_TOKEN=change-me-to-a-strong-password ghcr.io/kevinchu1110/driftnet:latest start
```

或用 Docker Compose（使用 [docker-compose.yml](docker-compose.yml)）：

```bash
docker compose up -d
```

在容器裡，driftnet 認不出你的瀏覽器就在這台電腦上，所以沒設 `DRIFTNET_TOKEN` 時網頁只能看。請換成自己的密碼，
用它登入後才能收錄連結、改設定。用 Compose 時，先把 docker-compose.yml 裡的 `DRIFTNET_TOKEN` 取消註解。

不加 `start` 時，容器就是 stdio 的 MCP 伺服器（`docker run -i --rm -v driftnet_data:/data ghcr.io/kevinchu1110/driftnet:latest`）。
用 `DRIFTNET_HOME` 可以把設定和清單一起搬到別的地方。

</details>

<details>
<summary><b>沒反應？</b></summary>

- **8787 埠被占用**：多半是已經有一個 driftnet 在跑；直接開 http://localhost:8787，或用 `PORT=8788` 啟動這一個。
- **`driftnet needs Node 22.19 or newer`**：用 `nvm install 22` 或從 [nodejs.org](https://nodejs.org) 安裝。
- **卡片沒有摘要（聊天回覆裡顯示 ⏳）**：還沒設定模型。到 ⚙ 設定 → AI 選一個，或交給你的 agent 整理佇列（見 [Agent](docs/zh-TW/agents.md)）。
- **從別台電腦打開得到 `421`**：把你在網址列打的主機和埠號加進 `DRIFTNET_ALLOWED_HOSTS`，例如 `192.168.1.5:8787`（不含 `http://`）。沒設 `DRIFTNET_TOKEN` 時，從別台電腦只能看；要能修改就設一組密碼，連讀取也要保護就再設 `DRIFTNET_ACCESS=private`。

</details>

## 🎥 實際看看

**1. 貼文變成工具。** 一則沒有附任何連結的 Facebook reel 丟進聊天室。driftnet 讀了說明文字，用名稱到 GitHub 找到兩個 repo，各收成一張卡片。聊天室只回一行，整理好的摘要在網頁上。

```text
你  ▸ 這週的 AI 整理 https://www.facebook.com/share/v/1DfVB2odi3/

bot ▸ 📌 本週 AI 大事彙整（3/11）｜新聞動態 ＋ Paperclip、RealWonder
      https://driftnet.example/#item-1
```

<p align="center"><img src="assets/cards-zh-TW.jpg" alt="driftnet 卡片清單：每則分享的貼文都變成它真正介紹的 repo，附一句摘要、所屬資料夾和被分享的次數" width="100%"></p>
<sub>實測結果。這篇貼文沒有附任何連結，driftnet 讀了說明文字，再用名稱到 GitHub 找到兩個 repo。</sub>

**2. 一眼看懂它是什麼。** 之前：聊天室裡一條光禿禿的連結。之後：一張卡片，有網頁上的圖片、一句話的答案、**你會看到什麼**和**為什麼收進來**，幾秒就能判斷要不要點開。

<p align="center"><img src="assets/card-modal-zh-TW.jpg" alt="打開一張卡片：圖片、一句話摘要、你會看到什麼、為什麼收進來，以及開啟連結、加入最愛、移動、寫筆記、重新整理的按鈕" width="100%"></p>

**3. 用樹狀圖整理。** AI 自己分好的新連結會放在收件匣，附兩、三個建議資料夾。也可以在樹狀圖上把卡片拖到資料夾，樹狀圖像 XMind 一樣從中心往外展開。

<p align="center"><img src="assets/map-zh-TW.jpg" alt="樹狀圖：資料夾從 driftnet 往外展開、底下掛著卡片；以及手機上的唯讀瀏覽" width="100%"></p>

## ✨ 核心功能

### 接住連結

- 🎯 **追到真正的工具。** 貼文附了 repo，就收錄 repo；貼文只提到專案名稱，就到 GitHub 用名稱完全比對。模型編出來的連結一律丟掉。
- 💬 **看得懂「連結在留言」。** [Chrome 擴充](docs/zh-TW/chrome-extension.md)會打開留言找；一篇週報整理文，還會把裡面點名的開源專案各收成一筆（最多四個）。
- 📥 **很多種丟法。** Chrome 按鈕、手機 PWA 分享選單（Share Target）、Discord、Telegram、Slack 或 LINE 機器人、你的 agent，或一個 HTTP 請求（見[接法](docs/zh-TW/ways-in.md)）。

### 看懂、整理

- 🖼️ **一眼看懂的卡片。** 圖片、一句話的答案、你會看到什麼、為什麼收進來。
- 🗂️ **資料夾就是分類。** AI 照每個資料夾的路徑和說明分新連結，建議放在收件匣等你確認。
- 🧠 **樹狀圖和並排檢視。** 把卡片拖到資料夾；✨ AI 整理建議會提一份方案，你套用之前什麼都不會動（見[網頁](docs/zh-TW/web-page.md)）。
- 📱 **桌面版、手機 PWA，還能匯出靜態展示站。** [桌面版](docs/zh-TW/desktop.md)（macOS／Windows／Linux）待在選單列或系統匣，手機可以安裝網頁版；內建筆記、復原和垃圾桶、鍵盤快捷鍵、唯讀分享連結，以及靜態網站匯出（`driftnet export --format site -o ./docs`）。
- 🚫 **不是稍後閱讀 App。** Pocket、Raindrop 存的是你給它的那個連結；driftnet 會順著貼文追到它在講的工具，只留一份簡短大綱而不是整頁內容，你的 agent 還能透過 MCP 讀寫同一份清單。

### 便宜、安全、資料是你的

- 💸 **幾乎不花錢。** 重複的連結不再處理；頁面先整理成約 350 token 的大綱才給模型看。實測 5 個 FB reels，判斷全部只花 $0.00029。
- ⚖️ **選用的判斷器。** [Jev](https://console.typesafe.ai)（需要 TypeSafe 金鑰）用約 100ms 決定哪些值得摘要。沒有 Jev 時，由你選的模型逐筆分類。
- 🗳️ **學會排除垃圾。** 按 👎，發布者的信譽就下降；一直被倒讚的來源之後就不再花錢處理。
- 🛡️ **預設就安全。** 拒絕指向私有或本機位址的連結；偵測到提示詞注入的卡片不會交給 agent。偵測無法抓到所有寫法，見[安全模型](docs/zh-TW/security.md)。
- 🤖 **agent 也能用。** MCP、`/openapi.json`、`/llms.txt`、`/feed.xml` 和對外 Webhook；也可以讓它們自己來讀（見 [Agent](docs/zh-TW/agents.md)）。
- 🧩 **模型任選或不接，資料屬於你。** 用 Ollama 跑免費的本機模型、你已經有的 Claude 或 Gemini 訂閱、付費 API 金鑰例如 Grok（xAI，花費很低），或完全不接（連結照樣存下來，先放在「其他」等待整理）。資料存在本機 SQLite；介面與機器人回覆支援 6 種語言（**English、繁體中文、简体中文、日本語、한국어、Español**）。

## 📱 iPhone App

**即將在 App Store 推出。** [driftnet iPhone App](https://driftnetapp.com/) 讓你在其他 App 按分享就能存連結，之後想得起一個詞就找得到。

| 收藏 | 搜尋 | 提問 |
|---|---|---|
| <img src="assets/iphone-collection-zh-TW.webp" alt="iPhone App 的收藏分頁：存下的連結，附一句話摘要和標籤" width="240"> | <img src="assets/iphone-search-zh-TW.webp" alt="搜尋分頁：輸入一個詞，找到兩筆存過的連結" width="240"> | <img src="assets/iphone-ask-zh-TW.webp" alt="提問分頁：針對收藏提問，回答附上編號來源" width="240"> |

- **在一支 iPhone 上免費：** 存連結、搜尋、加標籤、分享前檢查連結有沒有可疑跡象，每月 10 次 AI 摘要。需要帳號，用 Apple、Google 或 Facebook 登入。
- **付費方案**負責需要伺服器的功能：裝置之間的端對端加密同步、讓 Claude 或 ChatGPT 這類 AI 助理搜尋收藏，以及對收藏提問（Plus、Pro）。見[定價](https://driftnetapp.com/pricing/)。

這個 App 是另一個產品，有自己的收藏。電腦上的 driftnet 不需要它就能用，兩邊的收藏也不會同步。
想用手機打開電腦上的那一份，請看[放上網路](docs/zh-TW/online.md)。

## 📚 文件

| | |
|---|---|
| [新手安裝](docs/zh-TW/install-beginners.md) | 沒用過終端機：Mac 和 Windows 一步一步來 |
| [桌面版](docs/zh-TW/desktop.md) | 下載、第一次打開、更新 |
| [從 Pocket、Omnivore、Raindrop 搬家](docs/zh-TW/migrate.md) | 從舊服務匯出、匯入這裡、哪些資料帶得過來 |
| [driftnet 怎麼處理一個連結](docs/zh-TW/how-it-works.md) | 八個步驟、短影音、連結健康檢查、以語意搜尋 |
| [接法](docs/zh-TW/ways-in.md) | Chrome、Discord、Telegram、Slack、LINE、投票、每週摘要 |
| [網頁](docs/zh-TW/web-page.md) | 卡片、資料夾、樹狀圖、AI 整理、筆記、分享、快捷鍵 |
| [Chrome 擴充](docs/zh-TW/chrome-extension.md) | 在 Threads、X、Instagram 擷取什麼、安裝 |
| [模型](docs/zh-TW/models.md) | 選模型（Grok、其他 API、訂閱、Ollama 或不接）、判斷器、外掛 |
| [Agent](docs/zh-TW/agents.md) | MCP 工具、Claude Code 外掛、讓 agent 幫你讀 |
| [指令列](docs/zh-TW/cli.md) | `driftnet add`、`search`、`export`、`backup` 等 |
| [設定](docs/zh-TW/settings.md) | 所有設定、備份與還原 |
| [放上網路](docs/zh-TW/online.md) | 密碼、公開網址、LINE webhook |
| [架設 driftnet 雲端版](docs/zh-TW/cloud.md) | 給營運者：多帳號伺服器、設定與備份 |
| [保持穩定的部分](docs/zh-TW/stability.md) | 同一個主版本內承諾不會改壞的：你的資料、設定、MCP 工具、API、指令列 |
| [參與開發](CONTRIBUTING.zh-TW.md) | 目錄結構、測試、發版、擴充 |

## 資料去哪裡

> [!IMPORTANT]
> 清單留在你的電腦上。判斷和摘要時，driftnet 會把連結的**摘錄**（標題、大綱、分享時附的聊天文字）送到
> **TypeSafe**（有開 Jev 時）和**你設定的模型供應商**。沒有連結的聊天訊息會直接略過、不儲存；只有投票
> （例如 `👎12 原因`）例外，會存下這一票、投票者和原因。
> 用 Ollama 並設 `DRIFTNET_JUDGE=off` 時，模型處理留在本機；但 driftnet 仍可能為了功能請求儲存的網址，
> 或連線到 GitHub、你設定的聊天平台等服務。若啟用更新檢查（`DRIFTNET_UPDATE_CHECK=1`），也會連線到 npm registry。
> 隨時都能整包帶走：側邊欄可以匯出成 Markdown 或 Obsidian／Notion 的 vault，也可以用 `GET /api/export`。

### 備份與還原

**⚙ 設定 › 一般 › 備份** 會把卡片和設定打包成一個 zip（密碼和金鑰預設不含）；終端機用 `npx driftnet backup` 也一樣。詳見[設定](docs/zh-TW/settings.md#備份與還原)。

## 生態系

以下外掛把 AI 工具接上 [iPhone App](#-iphone-app) 裡的收藏，不會讀取你電腦上的這份清單；
要把 AI 工具接上這份清單，請執行 `npx driftnet init`。

| | |
|---|---|
| [Gemini CLI 擴充](https://github.com/KevinChu1110/driftnet-gemini-extension) | 在 Gemini CLI 使用 App 的收藏 |
| [Antigravity 外掛](https://github.com/KevinChu1110/driftnet-antigravity-plugin) | 在 Antigravity 使用 App 的收藏 |
| [Orca 外掛](https://github.com/KevinChu1110/driftnet-orca-plugin) | 讓 Orca 裡的 agent 使用 App 的收藏 |
| [ClawHub 技能](https://clawhub.ai/kevinchu1110/skills/driftnet) | 讓使用 ClawHub 技能的 agent 使用 App 的收藏 |

## 參與開發

最有幫助的是開 issue 附上 driftnet 處理得不好的連結：這裡的每個功能都是從大家實際分享的連結找出來的。程式碼請見 [CONTRIBUTING.zh-TW.md](CONTRIBUTING.zh-TW.md)。

## 支持

driftnet 免費、MIT 授權。如果它幫你省了時間，按個星星能讓更多人找到它，也可以
[請我喝杯咖啡](https://buymeacoffee.com/guanrung11n)。

<a href="https://buymeacoffee.com/guanrung11n"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me a Coffee" height="48"></a>

## 授權

[MIT](LICENSE)
