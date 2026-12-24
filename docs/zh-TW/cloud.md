[← driftnet](../../README.zh-TW.md) · [English](../cloud.md) · **繁體中文**

# 架設 driftnet 雲端版（給營運者）

driftnet 雲端版是多帳號伺服器：使用者註冊後，每個帳號在 `<handle>.<你的網域>` 有自己的收藏。
每個帳號是一個獨立資料夾和一個 SQLite 檔，所以一個帳號的查詢碰不到別人的資料，刪帳號就是刪資料夾。

> **現況。** 程式碼已在 `main` 並有測試涵蓋，但還沒有用它營運過公開服務。第一次部署請當作少數人試用。
> 只是自己用不需要這些，請看[放上網路](online.md)。

## 需要什麼

| 需要 | 原因 |
|---|---|
| 一個網域和它的萬用子網域，`example.com` 與 `*.example.com` | 登入頁在主網域，每個收藏在子網域。`*.example.com` 底下不能有別的網站：登入 cookie 會送到每個子網域。 |
| **同一台機器**上的 TLS 代理，經 `127.0.0.1` 連到伺服器 | 伺服器只講 HTTP，而且只在連線來源是本機時才相信 `X-Forwarded-For`。代理若在另一台主機（或另一個容器網路），所有訪客會被當成同一個位址，依位址計算的登入次數上限就變成全站共用。 |
| 萬用憑證 | 每個帳號各簽一張會撞到憑證機構的每週上限。萬用憑證需要 DNS 驗證：Caddy 加上你 DNS 供應商的外掛，或前面放 Cloudflare 並設 `DRIFTNET_TRUST_PROXY=cloudflare`。 |
| 不會消失的磁碟 | 所有資料都是 `DRIFTNET_CLOUD_DATA` 底下的檔案。每次部署都換新磁碟的平台會讓所有帳號消失。 |
| 另一個放備份的地方 | 見[備份](#備份)。 |

所有工作由一個程序處理，所以只能跑一個實例：兩個會同時開同一批 SQLite 檔。

## 啟動

從原始碼（Node 22.19 以上、pnpm）：

```bash
pnpm install
DRIFTNET_CLOUD_DOMAIN=example.com DRIFTNET_CLOUD_DATA=/var/lib/driftnet-cloud pnpm cloud
```

用容器，在儲存庫根目錄建置：

```bash
docker build -f deploy/cloud/Dockerfile -t driftnet-cloud .
docker run -d --name driftnet-cloud --network host --restart unless-stopped \
  -v driftnet_cloud:/data -v /mnt/backups/driftnet:/backups \
  --env-file /etc/driftnet-cloud.env driftnet-cloud
```

用這個指令時，請在 env 檔設 `DRIFTNET_CLOUD_BACKUP_DIR=/backups`，並讓主機上的資料夾可由容器的使用者
（uid 1000）寫入。`--network host`（Linux）讓代理留在本機迴路上，符合上表的要求；伺服器仍只聽 `127.0.0.1:8790`。
沒有網域、想在自己電腦上試：

```bash
DRIFTNET_CLOUD_DOMAIN=localhost:8790 DRIFTNET_CLOUD_SCHEME=http DRIFTNET_CLOUD_DATA=./data/cloud pnpm cloud
```

還沒設定寄信時，登入連結會印在終端機。主網域的 `/healthz` 會回 `ok`。

Caddy 的設定大致如下；`tls` 那段取決於你的 DNS 供應商，請以 Caddy 的文件為準：

```caddyfile
example.com, *.example.com {
	tls { dns <供應商> <憑證> }
	reverse_proxy 127.0.0.1:8790
}
```

## 設定

寫在伺服器的環境變數裡。密鑰請放在主機的密鑰管理，或只有服務帳號讀得到的 env 檔，不要放進儲存庫。

| 變數 | 作用 |
|---|---|
| `DRIFTNET_CLOUD_DOMAIN` | **必填。** 瀏覽器用的網域（本機測試可加 `:port`）。 |
| `DRIFTNET_CLOUD_DATA` | **必填。** 放 `control.db`（帳號、登入狀態、方案）和 `tenants/<id>/`（每個收藏）的資料夾。容器預設 `/data`。 |
| `DRIFTNET_CLOUD_MEDIA_SECRET` | 簽圖片連結用。請設一個夠長的隨機值，否則每次重啟連結都會變。 |
| `RESEND_API_KEY`、`DRIFTNET_CLOUD_MAIL_FROM` | 透過 Resend 寄登入連結。兩個沒設齊，連結只會印在紀錄裡。 |
| `DRIFTNET_CLOUD_BACKUP_DIR` | 快照存放位置。沒設就是**沒有備份**。 |
| `DRIFTNET_CLOUD_BACKUP_HOURS`、`DRIFTNET_CLOUD_BACKUP_KEEP` | 幾小時備份一次（預設 24）、保留幾份（預設 7）。 |
| `DRIFTNET_CLOUD_SCHEME` | `https`（預設），本機開發用 `http`。 |
| `DRIFTNET_CLOUD_HOST`、`PORT` | 監聽位址（預設 `127.0.0.1`）與連接埠（預設 `8790`）。 |
| `DRIFTNET_CLOUD_MAX_OPEN` | 同時開著的收藏數（預設 50）。 |
| `DRIFTNET_CLOUD_MEDIA_MB` | 每個帳號的圖片快取，單位 MB（預設 100）。 |
| `DRIFTNET_TRUST_PROXY` | 前面是 Cloudflare 時設 `cloudflare`，才會相信它帶來的訪客位址。 |
| `DRIFTNET_CLOUD_GOOGLE_CLIENT_ID` / `_SECRET` | 「Continue with Google」按鈕。回呼網址：`https://<網域>/auth/google/callback`。 |
| `DRIFTNET_CLOUD_GITHUB_CLIENT_ID` / `_SECRET` | 「Continue with GitHub」按鈕。回呼網址：`https://<網域>/auth/github/callback`。 |
| `DRIFTNET_CLOUD_TELEGRAM_TOKEN` | 所有帳號共用的一個 Telegram bot；使用者用 `/link` 綁定聊天。 |
| `DRIFTNET_CLOUD_PADDLE_API_KEY`、`_PRICE_ID`、`_WEBHOOK_SECRET`、`_CLIENT_TOKEN` | 用 Paddle 收款：四個全設或全不設。Webhook：`https://<網域>/billing/paddle/webhook`。`DRIFTNET_CLOUD_PADDLE_SANDBOX=1` 使用沙盒。 |
| `DRIFTNET_CLOUD_AI_DAILY`、`DRIFTNET_CLOUD_PRO_AI_DAILY` | 新帳號每天的模型呼叫次數（預設 0：沒有方案就沒有 AI）與付費帳號的次數（預設 200）。 |

模型和金鑰沿用一般的 `DRIFTNET_LLM_*` 變數（`DRIFTNET_LLM_PROVIDER`、`DRIFTNET_LLM_MODEL`、`DRIFTNET_LLM_API_KEY`，見[模型](models.md)；
`AWS_*`、`GOOGLE_*`、`XAI_API_KEY` 不會傳給各帳號），
由所有有額度的帳號共用。若設了會讓帳號碰到這台機器的設定（例如 `DRIFTNET_PLUGINS`、
`DRIFTNET_ALLOW_PRIVATE_URLS`），伺服器會拒絕啟動。

## 備份

設了 `DRIFTNET_CLOUD_BACKUP_DIR` 之後，伺服器會定時寫一份快照：

```text
<備份資料夾>/2026-12-22T03-00-00Z/control.db
                                 /tenants/<id>/driftnet.db
                                 /tenants/<id>/.env
```

每個資料庫用 SQLite 的 `VACUUM INTO` 複製，所以伺服器運作中快照仍然一致。資料夾完成後才會改成正式名稱。
超過保留份數的舊快照會刪除。圖片快取不在快照裡，需要時會重新抓。每次執行會記錄 `cloud_backup_done`
（或 `cloud_backup_failed`）；讀不出來的收藏會記錄 `cloud_backup_tenant_failed` 並略過。

**快照和資料放在同一顆磁碟，磁碟壞了就一起沒了。** 請把 `DRIFTNET_CLOUD_BACKUP_DIR` 指到別的儲存空間，
或定期複製到別台機器（restic、rclone、主機商的磁碟快照）。快照包含每個帳號的資料，其中的 `control.db`
還有每個收藏的密碼，請和正式資料一樣保密。

還原方式：停掉伺服器，把快照裡的 `control.db` 和 `tenants/` 換掉 `DRIFTNET_CLOUD_DATA` 裡的
（被換掉的資料庫旁邊若有 `-wal`、`-shm` 檔，一併刪除），再啟動。正式依賴它之前，請先實際演練一次。

## 開放給使用者之前

- 寄信已設定，登入連結收得到。
- 第二個帳號打不開第一個帳號的收藏。
- 資料磁碟以外的地方有一份快照，而且你實際還原過。
- 要收費的話，Paddle 的 webhook 打得到伺服器。
- 隱私權政策和服務條款已公開，也知道收到要求時怎麼刪除帳號。
