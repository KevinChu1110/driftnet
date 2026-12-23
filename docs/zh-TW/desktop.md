[← driftnet](../../README.zh-TW.md) · [English](../desktop.md) · **繁體中文**

# 桌面版

像一般 App 一樣使用 driftnet：不用裝 Node.js，也不用開終端機。它會打開自己的視窗，常駐在選單列（macOS）或系統匣（Windows、Linux），
在你的電腦上執行 driftnet。

## 下載

到[最新版發布頁](https://github.com/KevinChu1110/driftnet/releases/latest)的 **Assets**，下載適合你電腦的檔案：

| 你的電腦 | 檔案 |
|---|---|
| Apple 晶片的 Mac（M1 以後） | 結尾是 `.dmg` 的檔案 |
| Windows（64 位元） | 結尾是 `-setup.exe` 的檔案（或 `.msi`） |
| Linux（x64） | `.AppImage`、`.deb` 或 `.rpm` |

Intel 晶片的 Mac 沒有桌面版，請用 `npx driftnet`（[一步一步教你](install-beginners.md)）。

## 第一次打開

桌面版沒有用付費的開發者憑證簽章，所以電腦第一次會跳出警告。只有從上面的發布頁下載的檔案，才照下面的步驟放行。

- **Mac：** 打開 `.dmg`，把 driftnet 拖進「應用程式」。打開它，macOS 會擋下來；接著到「系統設定」→「隱私權與安全性」，
  往下捲，按「**強制打開**」。
- **Windows：** 出現「Windows 已保護您的電腦」時，按「**其他資訊**」→「**仍要執行**」。
- **Linux：** 把 `.AppImage` 設成可執行（`chmod +x`）再執行，或安裝 `.deb`、`.rpm`。

**macOS 說 driftnet 已損毀？** 這是 2.1.1 和更早版本的簽章問題，不是檔案下載壞了。請改裝新版；或是先把 driftnet
放進「應用程式」，在終端機執行下面這行，再打開一次：

```bash
xattr -dr com.apple.quarantine /Applications/driftnet.app
```

## 使用

driftnet 會開在自己的獨立視窗裡（點裡面的外部連結仍會用預設瀏覽器打開）。關閉視窗只是隱藏起來，driftnet 會繼續在背景常駐；在 macOS 上點 Dock 圖示或選單列圖示就能叫回來。

圖示的選單是英文的：

- **Open driftnet**：把視窗叫回來。
- **Open in browser**：用預設瀏覽器打開本地網頁。
- **Save link from clipboard**：存下你剛複製的連結。
- **Launch at login**：每次登入時自動啟動。
- **Quit driftnet**：停止 driftnet。連結和設定都會留著。

桌面版和 `npx driftnet` 用同一個 `~/.driftnet` 資料夾，兩邊可以換著用，連結都在。它會讀取 `~/.driftnet/.env` 的 `PORT`（預設 `8787`）：如果該 port 上已經有 driftnet 在跑，會直接連過去；如果被其他程式佔用，會自動換一個附近的空 port，並在圖示提示文字裡顯示。

## 更新

桌面版不會自動更新。下載新版，蓋過舊的安裝即可，連結都會留著。

想在有新版時收到通知，可以打開**設定 → 更新 → 檢查新版本**（2.1.2 起可用，預設關閉）。driftnet 啟動時會向 npm
查詢最新版本，一天最多一次，有新版就在網頁上顯示小提示。也可以到
[GitHub 頁面](https://github.com/KevinChu1110/driftnet)選 **Watch → Custom → Releases**（需要 GitHub 帳號）。

想自己建置桌面版，請看 [apps/desktop](../../apps/desktop/README.md)（英文）。
