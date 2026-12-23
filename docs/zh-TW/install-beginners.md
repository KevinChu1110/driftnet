[← driftnet](../../README.zh-TW.md) · [English](../install-beginners.md) · **繁體中文**

# 新手安裝

沒用過終端機也沒關係，大約五分鐘。你只要輸入一行指令，driftnet 會自己處理好，並在瀏覽器打開它的網頁。
不會裝到雲端，也不用註冊帳號。

完全不想碰終端機？改用[桌面版](desktop.md)。

## 1. 安裝 Node.js（只要一次）

driftnet 靠 Node.js 執行，它是一個免費程式，讓 JavaScript 能在你的電腦上跑。

1. 到 [nodejs.org](https://nodejs.org) 下載 **LTS** 版本（22.19 以上的版本都可以）。
2. 打開下載的檔案，照預設選項一路按下一步裝完。

## 2. 打開終端機

- **Mac：** 按 <kbd>⌘ Command</kbd> + <kbd>空白鍵</kbd>，輸入 **終端機**（或 **Terminal**），按 <kbd>Enter</kbd>。
- **Windows：** 按 <kbd>Windows</kbd> 鍵，輸入 **PowerShell**，按 <kbd>Enter</kbd>。

會打開一個有閃爍游標的視窗，那就是終端機。

## 3. 啟動 driftnet

把下面這行貼進終端機，按 <kbd>Enter</kbd>：

```bash
npx driftnet
```

第一次可能會問 `Ok to proceed? (y)`：輸入 <kbd>y</kbd> 再按 <kbd>Enter</kbd>。稍等一下，瀏覽器會打開
**http://localhost:8787**。這就是 driftnet 的網頁，由你自己的電腦提供（*localhost* 就是「這台電腦」，別人看不到）。

如果瀏覽器沒有自己打開，就手動打開瀏覽器，前往 `http://localhost:8787`。

## 4. 設定登入時自動啟動（之後就能關掉視窗）

用上面的方式啟動時，**只有那個終端機視窗開著，driftnet 才會運作**：關掉視窗（或重新開機）driftnet 就停了。
不管怎樣，你的連結和設定都會留著。

想讓 driftnet 每次登入都自己啟動、不用一直開著視窗，先在那個視窗按 <kbd>Ctrl</kbd>+<kbd>C</kbd> 停掉它，再執行：

```bash
npx driftnet service install
```

不需要輸入系統管理員密碼。之後 driftnet 會在背景跑：想用時打開 **http://localhost:8787** 就好，終端機可以關了。

**Windows 上還是實驗性功能：** 還沒在真的 Windows 電腦上試過。關掉終端機之前，先執行 `npx driftnet service status`
確認它在執行中；如果沒有，就照舊開著視窗用 `npx driftnet`，也請[告訴我們](https://github.com/KevinChu1110/driftnet/issues)。

`npx driftnet service status` 可以查看狀態；
`npx driftnet service uninstall` 可以取消。詳見[指令列](cli.md#開機登入自動啟動)。

## 5. 加入連結

- 安裝 [Chrome 擴充功能](chrome-extension.md)，在任何網頁點一下就能存下那一頁。
- 或把連結貼進 driftnet 網頁上的輸入框。

想讓卡片自動分類、寫好說明，到網頁的 ⚙ 設定 → AI 選一個供應商：用 Ollama 在自己電腦上跑免費模型
（[步驟](models.md#用-ollama-跑免費的本機模型)）、你已經有的訂閱（Claude 或 Gemini），或 API 金鑰。見[模型](models.md)。都不接的話，連結照樣會存下來，
先放在「其他」等待整理。

## 卡住了？

- **找不到 `npx` 指令（not recognized / command not found）：** Node.js 還沒裝好，或終端機是在安裝前就開的。
  關掉終端機、重開一個再試一次。
- **出現 `driftnet needs Node 22.19 or newer`：** 到 [nodejs.org](https://nodejs.org) 下載最新的 LTS 版，直接裝上去。
- **Windows 說不能執行指令碼（running scripts is disabled）：** 在 PowerShell 改輸入 `npx.cmd driftnet`。
- 更多問題見 [README](../../README.zh-TW.md#-開始使用) 的「沒反應？」。
