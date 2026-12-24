# Changelog

What changed in each release, written for people who use driftnet. Releases before 2.0.0 are on the
[Releases page](https://github.com/KevinChu1110/driftnet/releases).

## [Unreleased]

### Added

- MCP: items carry `pending`, and `driftnet_save_link` says when a card is still waiting for a summary and how an agent that has read the page can write it. `driftnet_enrich_item` no longer claims to work only on leased items.
- Cards saved before a model was set up can be summarised afterwards: the list offers it for all of them or for one card. It only calls the model when you click.

### Fixed

- Desktop app (macOS, Linux): driftnet finds the command-line tools you installed (Claude Code, Gemini CLI, yt-dlp, ffmpeg, cloudflared) when you open the app from Finder or the Dock, so "use the subscription you already have" works there too.
- Ollama models that think before they answer (such as `qwen3.5`) work: the detected Ollama button in ⚙ Settings → AI turns that off (new choice **Reasoning effort: Off**), where the connection test used to say "empty reply". A model on your own computer also gets 5 minutes for a summary instead of 30 seconds.
- `driftnet init` writes a custom `DRIFTNET_HOME` / `DRIFTNET_DB` into each agent's MCP entry, so agents open the same catalogue as your shell instead of a new, empty `~/.driftnet`. If Claude Code already has a driftnet entry, init tells you how to replace it.
- Running `driftnet init` again keeps environment variables you added to the driftnet entry yourself (JSON clients and Codex), and its closing message names the data location actually in use. `DRIFTNET_HOME` and `DRIFTNET_DB` always follow the shell you run it from: set there, they are written; not set, they are removed.
- MCP: `driftnet_search_items` with a `view` (inbox, favorites, trash, needs_review) lists cards of every rating unless `min_worth` is given, so low-rated cards can be found and restored or deleted. Plain searches still start at `normal`.
- Settings: the help gives the real webhook signature (`X-Driftnet-Timestamp`, a dot, then the body), the real 12-character password minimum, and a rules-file example that works with the default folders; the rules-file error no longer asks for JSON.
- Settings: the password strength hint says when a password won't be saved, instead of calling it OK and then refusing it.
- The package page on npmjs.com shows the English README (it had switched to the Chinese one), and its banner no longer breaks in dark mode.
- Agents that start driftnet themselves (`driftnet mcp`, the setup `driftnet init` writes) now search by meaning too, with the vectors your running driftnet keeps; only the web page and agents connected over HTTP did before. Cards those agents save or change get their vector within a minute while driftnet is running, and a change to the search settings reaches them without a restart.
- Search by meaning: a card changed while the embedding provider was down, or just before a restart, no longer keeps its old vector for good.
- Two driftnet processes writing at the same moment (the web page and an agent, for example) wait for each other instead of failing with "database is locked".
- Phone: holding a card to select it works when the list refreshes under your finger. The card used to be deselected again as you let go.
- A request whose address or Host header can't be read is answered with 400; it used to stop the whole server. An error driftnet didn't expect now closes that one connection.
- Long runs of one character in a shared page, a link list, a bookmark file, subtitles or a model's answer no longer keep the server busy for seconds or minutes. Everything driftnet reads from outside takes time in proportion to its length.
- `driftnet export --format json` writes every card when driftnet isn't running. It stopped at 500 without a word.
- Several agents, or an agent and the server, can start at the same moment on a new or older catalogue. One of them used to stop with an error. The backup made before an upgrade is now complete or absent, and only you can read it.
- Cards that 2.1.3 or older could leave out of search when two programs saved at once are found again after the upgrade.
- A page that only answers over `http://` (an old site, a router, a NAS) opens from its card. The card used to link to an `https://` address that didn't work; **Refresh** corrects a card you already have.
- Deleting the newest card for good no longer gives its number to the next card. An old link to the deleted card, or a note that mentions it, could open the new one.
- Sending a page from the browser extension leaves the card in the folder you put it in.
- Imported bookmarks keep their title when the page can't be opened or has none; the list showed the bare address. Refreshing a page that is down keeps the title too.
- Importing bookmarks with **Keep my bookmark folders** no longer moves a card you had filed by hand.
- Folder packs: a pack of a built-in folder (such as Coding agents) goes into that folder instead of into Other, and importing a pack into the catalogue it came from changes nothing. Two cards that recommend the same link (a video about a repo, and the repo) both arrive, because a pack now holds each card's own address next to the one it recommends.
- Pages with one invalid character code keep their title and text, and a file with a broken percent sign in its name is saved under that name.
- Video captions: spoken lines that start with words like "Language" ("Language models are great") reach the summary, and a caption that spells out `&lt;` keeps it.
- A GitHub repo with "youtube.com" in its name is followed from a video's description like any other.
- The model name in the stats and at startup says which server it runs on, also when that address contains "api.openai.com".
- Chrome extension: links copied through Google's redirect page are saved as their real target on google.com.tw and Google's other regional domains.

## [2.1.3] - 2026-12-23

### Changed

- Desktop app opens driftnet in its own window and stays resident in the menu bar / system tray (and Dock on macOS) when closed; external links still open in your default browser. The tray menu also adds **Open in browser**.
- Stability docs now scope promises to the same major version (for example `2.x`) and clarify CLI exit codes (`1` for failures and unknown commands, `2` for wrong usage on a known command).

### Fixed

- Desktop app reads `PORT` from `~/.driftnet/.env`, verifies `/manifest.webmanifest` belongs to driftnet instead of only checking TCP connect, reuses an already-running driftnet without stopping it on quit, automatically picks a nearby free port if another app occupies the configured port, and shows startup errors inside the window.

## [2.1.2] - 2026-12-23

### Changed

- The Docker examples set an admin password. Since 2.1.1 the page in a container is read-only without one.
- The docs have a page about the desktop app, and were checked line by line against the program.

### Fixed

- The "new version is out" notice (`DRIFTNET_UPDATE_CHECK=1`) never appeared in released versions, which took
  themselves for a development copy. Backups recorded the version as "dev" for the same reason.
- Desktop on macOS: the app had an incomplete signature, so macOS could call a downloaded copy damaged and offer
  no way to open it. It is now fully signed, though not by an identified developer: the first time, allow it under
  System Settings → Privacy & Security → *Open Anyway*.

## [2.1.1] - 2026-12-23

### Added

- The web page checks a link for family-safety signals before you share it. It looks at the address and,
  when opened from a card, at that card's saved title and summary; it never opens the page. No signal
  means "unknown", not "safe".
- Settings › Chats says when a chat bot answers anyone who finds it, and which setting narrows it.
- `DRIFTNET_LOCAL_TRUST=off` asks for credentials from this computer too. It needs an admin password.
- driftnet cloud can snapshot every account's data on a schedule (`DRIFTNET_CLOUD_BACKUP_DIR`), and has
  an operator guide and a container image definition. See [Running driftnet cloud](https://github.com/KevinChu1110/driftnet/blob/main/docs/cloud.md).
- Desktop: the build signs and notarizes the macOS app once the maintainer adds signing credentials.

### Changed

- driftnet now needs Node 22.19 or newer. It said 22.13, but its HTTP library needs 22.19, and on 22.13
  driftnet stopped with an error at start.
- Without an admin password, only requests from this computer can change the catalogue. Remote visitors
  can read in public mode and nothing more.
- The web page keeps a session instead of the admin password. Changing the password ends every session.
- Without an admin password, the only browser extension trusted is the Chrome Web Store one. For an
  unpacked build, set `DRIFTNET_EXTENSION_ID` to its id.
- The data folder is now readable by your user only (`0700`; the settings and database files `0600`).
  Existing files are tightened the next time driftnet starts.

### Fixed

- The HTTP library that fetches your links (undici) is updated to 8.14.1, which fixes several security
  problems, including ones that could crash the program or use up its memory.
- Privacy wording for the local app and the web demo now matches what they do.

## [2.1.0] - 2026-12-21

### Added

- **GitHub releases on a card.** Opt in per card; new stable releases appear on the card and can notify
  your devices. Repositories with 1,000 or more releases are not tracked.
- **Share timeline** for the owner: who shared a link, where and when. Share notes are for
  the owner only: share keys, agent tokens and public visitors never get them. Your own exports and the
  local MCP server do include them.
- **Check a claim** and **task toolkit**, on demand, when a model is configured.
- **Related sources.** Posts about the same GitHub repository join its existing card; you can confirm
  links between cards yourself.
- **Search suggestions**: "did you mean", including common CJK typos, also through MCP.
- MCP: `driftnet_delete_note` deletes a saved note, and `driftnet_delete_item` can delete 2–20 trashed
  items in one call. Both need `confirmed: true`, and a batch either fully succeeds or changes nothing.
  There are now 16 tools; the 15 from 2.0 keep their names, parameters and results.
- Startup checks for invalid settings, `/api/health` and `/api/metrics`, and structured logs.
- Desktop installers for macOS (Apple Silicon), Windows (x64) and Linux (x64) on the release page.

### Changed

- Apple's on-device model (apfel) works for basic summaries, and short question posts are no longer
  summarised as if they were answers.

### Fixed

- Saving the settings form.

## [2.0.0] - 2026-12-09

### Changed

- **Breaking for agents:** the MCP tool set was rebuilt as 15 tools, each with one job and a structured
  result. Some 1.x tool names are gone; the
  [upgrade table](https://github.com/KevinChu1110/driftnet/releases/tag/v2.0.0) maps old to new. Your
  data, settings, HTTP API, command line and web page are unchanged.

### Added

- Agents can read notes back and rewrite them.
- Grok (xAI) as a model provider.

[Unreleased]: https://github.com/KevinChu1110/driftnet/compare/v2.1.3...HEAD
[2.1.3]: https://github.com/KevinChu1110/driftnet/compare/v2.1.2...v2.1.3
[2.1.2]: https://github.com/KevinChu1110/driftnet/compare/v2.1.1...v2.1.2
[2.1.1]: https://github.com/KevinChu1110/driftnet/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/KevinChu1110/driftnet/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/KevinChu1110/driftnet/releases/tag/v2.0.0
