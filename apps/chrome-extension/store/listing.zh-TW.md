# Chrome 線上應用程式商店刊登資料（繁體中文）

商店上顯示的文字：修改後要手動貼進開發人員資訊主頁（線上的刊登內容不會跟著這個檔案更新）。

## 名稱
driftnet

## 簡短說明（上限 132 字）
把網頁存到 iPhone、iPad 上的 driftnet App，或把 Threads、X、Instagram 貼文的內文、留言和連結送到你自己的 driftnet 伺服器。

（這就是 manifest 的 `description`，所以同時是商店摘要。）

## 類別
工作效率

## 詳細說明

把在 Chrome 看到的東西存進 driftnet。可以搭配 iPhone、iPad App，也可以搭配你自己的 driftnet 伺服器，或兩邊一起用。

搭配 App（iPhone 或 iPad 上要有 driftnet 1.2 以上）：
- 在 App 打開「設定」，按「連接 Chrome」，把連接碼填進這個擴充功能的設定，只要做一次。
- 按工具列按鈕，或對連結按右鍵。網址和標題會先在你的瀏覽器加密，下次打開 App 就會在收藏裡。不會讀取或送出網頁內文。
- 送出的內容會經過 driftnet 的伺服器，伺服器讀不到。每個方案都能用，包括免費版。

搭配你自己的伺服器（免費、開放原始碼，在你的電腦上執行）：https://kevinchu1110.github.io/driftnet/zh-TW/
- 桌面版（Apple 晶片的 Mac、Windows、Linux），不用開終端機：
  https://github.com/KevinChu1110/driftnet/blob/main/docs/zh-TW/desktop.md
- 裝好 Node.js 22.19 以上，在終端機執行 `npx driftnet`，使用期間讓那個視窗一直開著。
  一步一步的說明：https://github.com/KevinChu1110/driftnet/blob/main/README.zh-TW.md#-開始使用

你自己的伺服器會收到什麼：

driftnet 會接住你滑到的連結，整理成你和你的 AI 助手都能搜尋的清單，資料在你自己手上。
這個擴充功能就是瀏覽器裡的「送出」按鈕。

很多頁面對匿名抓取一片空白：Facebook 圖片貼文、Threads 回覆、真正連結藏在留言裡的 Instagram
reels。送到你自己的伺服器時，擴充功能會改送**你登入後自己看到的**內容：

- 展開「查看更多」；貼文只寫「連結在留言」時，會幫你打開留言去找。
- Threads：貼文、作者、引用的貼文、最多 20 則回覆，以及其中的連結。
- X / Twitter：把 t.co 短網址還原成真正目標的推文、引用推文、卡片連結，以及作者自己串的討論串。
- Instagram：說明、作者、前幾則留言和其中的連結。
- 去掉轉址包裝（l.facebook.com、l.instagram.com、l.threads.net、Google），清單拿到的是真正網址。

三種送法：工具列按鈕（整頁）、對連結按右鍵（該連結連同周圍貼文）、對選取的文字按右鍵（那段文字，加上網頁的網址、標題和連結）。
App 只會收到網址，有網頁標題時也會收到標題。

預設就私密：只有你按下時才會處理該分頁。內容只會送到你連接的 App、你設定的伺服器（預設是你電腦上的
localhost:8787），或兩邊都送。擴充功能沒有分析、不用註冊、不追蹤。

原始碼（MIT 授權）：https://github.com/KevinChu1110/driftnet

## 單一用途
把使用者選定的網頁、連結或選取的文字，存進使用者自己的 driftnet 收藏：driftnet App，或使用者自己的 driftnet 伺服器。

## 權限用途說明

| 權限 | 為什麼需要 |
|---|---|
| `activeTab` | 只在使用者按下的當下，讀取被按的那個分頁（工具列按鈕或右鍵選單），不需要對網站的廣泛存取。 |
| `scripting` | 使用者按下後，在該分頁執行頁面讀取程式：展開「查看更多」、打開留言、擷取文字與連結。 |
| `contextMenus` | 加入右鍵選單「把連結／選取內容／這頁送到 driftnet」。 |
| `storage` | 把使用者的設定（伺服器位址、選填的 token，以及已連接 App 的金鑰和權杖）存在自己的電腦，以及給彈出視窗顯示的最近一次送出結果。 |
| 主機存取 `http://localhost/*`、`http://127.0.0.1/*` | 把頁面送到使用者電腦上的預設 driftnet 伺服器。 |
| 選用主機存取（`https://*/*`、`http://*/*`） | 不會自動授予。使用者連接 driftnet App 時，設定頁只會要求 `https://api.driftnetapp.com`，用來送出加密的連結。使用者若把擴充指向遠端 driftnet 伺服器，設定頁只會就那一個位址詢問授權。 |

遠端程式碼：沒有。所有程式都在套件內。

## 資料使用揭露（隱私權做法分頁）

收集的資料類型，只勾：
- **網站內容**：使用者送出的網頁或連結的網址和標題（送到使用者自己的伺服器時，還有文字和連結）。
- **網頁瀏覽記錄**：連接 App 後，使用者選擇送出的每個網頁，網址、標題和送出時間會經過 driftnet 的伺服器。網址和標題有端對端加密，但 Chrome 的政策把「傳送」算作處理資料，也沒有寫加密可以不申報。使用者沒送出的網頁不會記錄。
- **驗證資訊**：一組隨機、只能新增連結的權杖會送到 driftnet 的伺服器。使用者自己伺服器的 token 只送到那台伺服器。不會碰網站的密碼或 Cookie。
- **位置資訊**：後台把 IP 位址列為這一類的例子。連接 App 後，driftnet 的伺服器看得到連線的 IP 位址，只存雜湊值，保留 48 小時或再久一點，用來防止濫用；主機商也有連線紀錄。不會用來推算位置。

不勾：個人識別資訊、健康、財務、個人通訊、使用者活動。

依據：[使用者資料常見問題](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq)
（「處理」包含傳送；網頁瀏覽活動包含使用者互動的網址）、[填寫隱私欄位](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy)。

三項聲明（全部勾選）：
- 我不會在核准的使用情境之外，向第三方出售或傳輸使用者資料。
- 我不會將使用者資料用於與項目單一用途無關的目的。
- 我不會將使用者資料用於判斷信用度或放款。

白話回答：
- 收集什麼？送到 App 時，是網頁的網址和標題，或連結的網址。送到使用者自己的伺服器時，是使用者按下的那一個分頁的文字、標題、網址和連結（包含該頁畫面上看得到的留言和回覆）。
- 何時？只在使用者按工具列按鈕或右鍵選單的當下。
- 送去哪？只送到使用者設定的地方：自己的 driftnet 伺服器、driftnet App，或兩邊都送。送到 App 的連結會加密後經過開發者的伺服器，開發者讀不到內容，只看得到送出時間和連線的 IP 位址。App 收下後就會刪除，最多保留 90 天。
- 分析／遙測／廣告？都沒有。

隱私權政策網址：
https://github.com/KevinChu1110/driftnet/blob/main/apps/chrome-extension/store/PRIVACY.md

## 首頁／支援
https://github.com/KevinChu1110/driftnet ，回報問題：https://github.com/KevinChu1110/driftnet/issues

## 圖片
- 螢幕截圖 1280x800：`screenshots/zh-TW/1.png`、`2.png`、`3.png`
- 小型宣傳圖 440x280：`promo/zh-TW.png`
- 圖示 128x128：`../icons/128.png`

重新產生請看 `store/render.mjs` 開頭的說明。
