[← driftnet](../README.md) · **English** · [繁體中文](zh-TW/desktop.md)

# Desktop app

driftnet as an ordinary app: no Node.js and no terminal. It sits in the menu bar (macOS) or the system tray
(Windows, Linux), runs driftnet on your computer and opens its page in your browser.

## Download

Get the file for your computer from the [latest release](https://github.com/KevinChu1110/driftnet/releases/latest),
under **Assets**:

| Your computer | File |
|---|---|
| Mac with an Apple chip (M1 or newer) | the one ending in `.dmg` |
| Windows (64-bit) | the one ending in `-setup.exe` (or the `.msi`) |
| Linux (x64) | `.AppImage`, `.deb` or `.rpm` |

There is no app for Macs with an Intel chip: use `npx driftnet` there ([step by step](install-beginners.md)).

## Open it the first time

The app is not signed with a paid developer certificate, so your computer warns you once. Only go past the
warning for a file you downloaded from the release page above.

- **Mac:** open the `.dmg` and drag driftnet to **Applications**. Open it; macOS refuses. Then go to System
  Settings → Privacy & Security, scroll down and choose **Open Anyway**.
- **Windows:** when *Windows protected your PC* appears, choose **More info** → **Run anyway**.
- **Linux:** make the `.AppImage` executable (`chmod +x`) and run it, or install the `.deb` or `.rpm`.

**macOS says driftnet is damaged?** That is a signing mistake in version 2.1.1 and earlier, not a broken
download. Get a newer version, or, with driftnet in Applications, run this in Terminal and open it again:

```bash
xattr -dr com.apple.quarantine /Applications/driftnet.app
```

## Use it

Your browser opens **http://127.0.0.1:8787**, which is driftnet's page on your own computer. The icon's menu has:

- **Open driftnet**: opens the page again.
- **Save link from clipboard**: saves the link you just copied.
- **Launch at login**: starts driftnet by itself every time you log in.
- **Quit driftnet**: stops it. Your links and settings are kept.

The app uses the same `~/.driftnet` folder as `npx driftnet`, so you can switch between the two and keep your
links. Run one at a time: if driftnet is already running, the app opens the page of that one.

## Update

The app does not update itself. Download the new version and install it over the old one; your links stay.

To hear about new versions, turn on **Settings → Updates → Check for new versions** (2.1.2 and later; off by default).
driftnet then asks the npm registry when it starts, at most once a day, and the page shows a small notice. Or choose
**Watch → Custom → Releases** on the [GitHub page](https://github.com/KevinChu1110/driftnet) (needs a GitHub account).

Building the app yourself: [apps/desktop](../apps/desktop/README.md).
