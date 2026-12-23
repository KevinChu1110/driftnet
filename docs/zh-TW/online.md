[← driftnet](../../README.zh-TW.md) · [English](../online.md) · **繁體中文**

# 放上網路（選用）

只有當這台電腦以外的東西要連進來時才需要：你的手機、24 小時收 LINE，或是跑在雲端的 AI（Claude 網頁版、
ChatGPT、Grok、架在伺服器上的 Hermes 或 OpenClaw）。伺服器只聽 `127.0.0.1`。以下全部都在網頁的
**⚙ 設定 →「存取與連線」**：

1. **管理密碼。**自己取一組，或按「產生」；旁邊會顯示強弱。第一次只能在這台電腦上設定；設好之後，用密碼登入的人也能從遠端更改。知道它的人可以新增、移動、刪除，所以不要沿用其他網站的密碼。
2. **誰可以讀。**選「要有密碼或分享碼才能讀」，沒有就什麼都看不到。
3. **唯讀分享碼。**給只會開連結的 AI：`…/llms.txt?key=…` 只能讀清單。外流就按「換新金鑰」。管理密碼永遠不能放在網址裡。
   它不會進聊天室：機器人送出的卡片連結只為那一張卡片簽章，手機點開不用密碼，也看不到其他卡片。自己貼上帶 `?key=` 的網址時，
   網頁會記住分享碼，並把它從網址列拿掉。
4. **Agent 專用金鑰。**每個 agent（Hermes、Claude Code、OpenClaw……）一把，不必用管理密碼：「可讀寫」能收錄、
   搬移、整理，「唯讀」只能看。金鑰建立時只顯示一次，系統只存它的雜湊值。按「撤銷」立刻斷掉那一個 agent，「移除」把已撤銷的從清單清掉（撤銷超過 30 天也會自動消失）；
   換管理密碼不會影響它們。金鑰只能放在 Bearer header，不能放網址，也不能改設定或再建金鑰。
   佇列領取和卡片搬移都會記下是哪一把金鑰做的。
5. **掃 QR 解鎖手機。**電腦上顯示 QR code，手機一掃就解鎖，拿到自己的裝置金鑰（唯讀或可讀寫），手機上不用打密碼。
   這個碼只能用一次、5 分鐘內有效；手機會出現在金鑰清單裡，可以隨時撤銷。
6. **公開網址。**按一下就透過 Cloudflare 開一個臨時的 `https://….trycloudflare.com`（免帳號；
   [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
   要自己裝，driftnet 不會幫你下載）。必須先設密碼，開啟後讀取會改成私人，driftnet 關掉就跟著關。

接著側邊欄的 **🔌 連接 AI** 會列出 Claude Code、Claude 網頁版／桌面版（自訂 connector，唯讀）、ChatGPT 自訂 GPT、
任何會開連結的聊天 AI，以及 Hermes／OpenClaw／pi 的設定，網址和分享碼都已經填好，複製貼上就能用。agent 的卡片還能直接幫它建一把金鑰並填進設定，
管理密碼不必離開網頁。

<p align="center"><img src="../../assets/access-connect-zh-TW.jpg" alt="設定裡的「存取與連線」，和「連接 AI」的卡片" width="100%"></p>

想要固定網址的話，改在前面加 HTTPS，例如 Caddy：

```caddyfile
driftnet.example.com {
	reverse_proxy 127.0.0.1:8787
}
```

接著設定 `DRIFTNET_PUBLIC_URL=https://driftnet.example.com`（⚙ 設定 → 聊天室 →「這個網頁的公開網址」）：driftnet 只回應發給
這台電腦、這個網址或 `DRIFTNET_ALLOWED_HOSTS` 的請求，避免網頁用 DNS 手法連進來；帶著管理密碼、金鑰或 token 的請求用任何名稱都能通過。

### 放在 nginx、Caddy 等反向代理後面

輸錯密碼是依來源位址計次。代理跑在本機時，driftnet 讀 `X-Forwarded-For` 的最後一段（你的代理自己加的那一筆）。
只有在 Cloudflare 確定擋在前面時（driftnet 自己開的通道，或設 `DRIFTNET_TRUST_PROXY=cloudflare`）才會相信
`CF-Connecting-IP`。設 `DRIFTNET_TRUST_PROXY=none` 則只算連線來源位址。

### 連接 Claude.ai 等遠端 MCP 用戶端（OAuth，選用）

設定 `DRIFTNET_OAUTH=1`（需要管理密碼與公開 HTTPS 位址，請設 `DRIFTNET_PUBLIC_URL`），然後把
`https://你的位址/mcp` 貼進用戶端的連接器設定；其餘它會自己找到，並帶你到你自己位址上的授權頁，輸入管理密碼、選唯讀或讀寫。

- 支援 PKCE（S256）、Client ID Metadata Document（以 `https://` 當 client ID）與動態註冊、refresh token
  （access token 一小時，更新時兩個都換新）、回應帶 `iss`、`resource` 檢查。
- 任何人都能用任何名字註冊 client，所以授權頁會顯示完整的跳轉位址。跳轉位址不在已知連接器
  （claude.ai、claude.com、anthropic.com、chatgpt.com、openai.com、grok.com、x.ai、antigravity.google、
  Gemini 自訂 connector 的回呼網址、本機）的 client 會標示「未驗證」，必須勾選確認才能授權。
  自己的主機用 `DRIFTNET_OAUTH_REDIRECT_ALLOWLIST=host1,host2` 加入。
- 每個連線都會出現在 ⚙ 設定 → 存取 → Agent 專用金鑰，隨時可撤銷。
