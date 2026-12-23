# driftnet Desktop (Tauri v2)

Lightweight desktop app (Tauri v2) for macOS, Windows and Linux.
It bundles the real `driftnet` server as a standalone Node 22 SEA sidecar so users don't need to install Node.js or open a terminal.

## Features

- Opens driftnet in its own desktop window (external links still open in your default browser).
- Stays resident in the menu bar / system tray (and Dock on macOS) when you close the window.
- Reads `PORT` from `~/.driftnet/.env` (default `8787`); reuses an already-running driftnet, or automatically picks a free port if another app occupies it.
- Shows server startup errors inside the window instead of opening another app's page.
- **Open in browser**, **Save link from clipboard**, and **Launch at login** from the tray menu.

## Local build

Prerequisites: Node.js >= 22.19, `pnpm`, and the [Rust / Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
pnpm install
node scripts/build-desktop-sidecar.mjs
npx @tauri-apps/cli build --config apps/desktop/src-tauri/tauri.conf.json
```

## CI Releases

The [desktop workflow](../../.github/workflows/desktop.yml) builds macOS (Apple Silicon), Windows (x64) and Linux (x64) installers on `v*` tags and attaches them to the published GitHub release. To rebuild an existing version, run the workflow manually with its tag (for example `v2.1.2`); it builds from that tag and uses its server version for the desktop package. Tags up to `v2.1.1` have no macOS signature settings, so their macOS job fails at the signature check.

To check a change before a release, run the workflow manually with **upload** unticked: it builds the
branch you start it from, publishes nothing, and keeps the installers as run artifacts for three days.

## Installing it

Which file to download, the warning the first time, and what to do when macOS says the app is damaged:
[Desktop app](../../docs/desktop.md).

## Signing (maintainers)

The workflow signs and notarizes the macOS build when all of these repository secrets exist. If any is missing, the
macOS app gets an ad-hoc signature (`signingIdentity` in `src-tauri/tauri.conf.json`), which names no developer.
The secrets need a paid Apple Developer account:

| Secret | What it is |
|---|---|
| `APPLE_CERTIFICATE` | The *Developer ID Application* certificate exported as `.p12`, base64-encoded |
| `APPLE_CERTIFICATE_PASSWORD` | The password chosen when exporting it |
| `APPLE_SIGNING_IDENTITY` | The certificate's name, e.g. `Developer ID Application: Your Name (TEAMID)` |
| `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | For notarization: the Apple ID, an app-specific password, and the team id |

After adding them, do a trial run (above) and open the `.dmg` on a Mac that has never run driftnet
before trusting a release to it. Windows signing and in-app updates are not set up: both need a
certificate or key that only the maintainer can create
([Windows](https://v2.tauri.app/distribute/sign/windows/), [updater](https://v2.tauri.app/plugin/updater/)).
Until then, a desktop user learns about a new version from the
[Releases](https://github.com/KevinChu1110/driftnet/releases) page.
