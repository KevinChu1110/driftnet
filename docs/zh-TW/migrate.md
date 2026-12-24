[← driftnet](../../README.zh-TW.md) · [English](../migrate.md) · **繁體中文**

# 從 Pocket、Omnivore 或 Raindrop 搬過來

driftnet 能讀這幾個服務的匯出檔，自己判斷格式，把連結存成新卡片。匯入本身不會把資料送去任何地方；之後每個新連結會像你平常丟進來的連結一樣被讀取（有設定模型的話，每個連結呼叫一次模型）。

## 最短的做法

1. 從舊服務匯出（見下面各節）。
2. 啟動 driftnet（`npx driftnet`），打開 ⚙ **設定 → 匯入書籤**，選那個檔案。或在終端機：
   ```
   npx driftnet import <檔案> [--keep-folders]
   ```
3. 開始前會先告訴你有幾個是新的連結。確認後就會開始，並顯示進度。

已經有的連結、重複的、非網頁與內網位址會被略過，每次最多 5,000 筆（剩下的再匯入一次）。勾選「保留我的書籤資料夾」（`--keep-folders`）會把舊的資料夾對應到「Imported」底下；不勾的話，由 driftnet 的分類器照常歸檔。

## 各格式帶得過來什麼

| 來源 | 要用的檔案 | 會保留 | 不會保留 |
|---|---|---|---|
| **Pocket** | 匯出的 HTML（`ril_export.html`），或欄位為 `title,url,time_added,tags,status` 的 CSV | 標題、連結 | 標籤、已讀／未讀的區分 |
| **Omnivore** | JSON 檔（檔名像 `metadata_*.json`） | 標題、連結 | 標籤、螢光標記、筆記、存下來的頁面內文；狀態為「已刪除」的文章會略過 |
| **Raindrop** | CSV（或 HTML） | 標題、連結、備註、資料夾 | 標籤、摘錄、封面、螢光標記、我的最愛 |
| **Readwise Reader** | 文件庫的 CSV（有 `URL` 欄） | 標題、連結 | 作者、文件標籤、閱讀進度 |
| 瀏覽器 | 書籤 HTML（Chrome、Firefox、Safari、Edge） | 標題、連結、資料夾 | |

不會保留原本的儲存日期，匯入的卡片日期是匯入當天。

頁面打不開或沒有標題時，會用檔案裡的標題；其他情況顯示頁面自己的標題或摘要的名稱，原本的標題仍然搜尋得到。

driftnet 會自己從連結讀內容，所以舊服務存下來的頁面內文用不到。

## 一步一步

**Pocket。** 在 Pocket 的匯出頁面申請匯出並下載。如果拿到的是 zip，解壓縮後用裡面的 HTML 或 CSV，匯入那一個檔案就好。

**Omnivore。** 在 Omnivore 的設定裡匯出文件庫。下載到的是 zip：解壓縮後，把裡面每個 JSON 檔都匯入一次。在終端機，到解壓縮的資料夾裡執行：

```
for f in metadata_*.json; do npx driftnet import "$f" --yes; done
```

**Raindrop。** 在 Raindrop 選「匯出」（全部集合或單一集合），格式選 **CSV**（保留備註和資料夾名稱）或 **HTML**，再匯入該檔。如果你的集合值得留成資料夾，就勾「保留我的書籤資料夾」。

**Readwise Reader。** 把文件庫匯出成 CSV。只有螢光標記的 CSV 裡沒有連結，driftnet 無法從那個檔匯入東西。

如果檔案被當成錯的格式，`POST /api/import` 可以帶 `format`（`html`、`pocket`、`raindrop`、`omnivore`、`readwise`、`json`、`text`）覆蓋自動判斷。

## 搬完之後

- 打開「收件匣」整理分類器沒把握的卡片。
- `npx driftnet lint` 會列出重複卡片、沒有摘要的卡片和空資料夾，見[指令列](cli.md)。
- 看完結果之前，先留著舊的匯出檔。
