# Changelog

What changed in each release, written for people who use driftnet. Releases before 2.0.0 are on the
[Releases page](https://github.com/KevinChu1110/driftnet/releases).

## [Unreleased]

### Added

- MCP: items carry `pending`, and `driftnet_save_link` says when a card is still waiting for a summary and how an agent that has read the page can write it. `driftnet_enrich_item` no longer claims to work only on leased items.
- Cards saved before a model was set up can be summarised afterwards: the list offers it for all of them or for one card. It only calls the model when you click.

### Changed

- Settings in `~/.driftnet/.env` are checked when driftnet starts. A typo in `DRIFTNET_ACCESS` used to leave the catalogue public without a word; now driftnet stops and names the setting and the file. The same goes for `DRIFTNET_LOCAL_TRUST`, `DRIFTNET_TRUST_PROXY`, `PORT`, and a private catalogue without a password. A malformed or too-small limit gives a warning and uses the default; a limit above its maximum is capped with a warning.
- MCP: `driftnet_enrich_item` refuses a text that is too long and names the field and its limit. It used to say "Saved" and then cut the text or drop highlights and tags. The tool and the lease brief also say that `try_it` is kept only when Summary detail is `detailed`.
- A backup without passwords and keys also leaves out the private key for phone notifications and the devices signed up with it. After restoring such a backup, turn notifications on again on each device.
- `driftnet restore <file> --print-settings` only prints the settings; it used to restore the database a second time.
- `driftnet add` refuses a word that isn't a link, and says when the page could not be read or there is no summary although a model is set up.

### Fixed

- Desktop app (macOS, Linux): driftnet finds the command-line tools you installed (Claude Code, Gemini CLI, yt-dlp, ffmpeg, cloudflared) when you open the app from Finder or the Dock, so "use the subscription you already have" works there too.
- Ollama models that think before they answer (such as `qwen3.5`) work: the detected Ollama button in ⚙ Settings → AI turns that off (new choice **Reasoning effort: Off**), where the connection test used to say "empty reply". A model on your own computer also gets 5 minutes for a summary instead of 30 seconds.
- `driftnet init` writes a custom `DRIFTNET_HOME` / `DRIFTNET_DB` into each agent's MCP entry, so agents open the same catalogue as your shell instead of a new, empty `~/.driftnet`. If Claude Code already has a driftnet entry, init tells you how to replace it.
- Running `driftnet init` again keeps everything you added to the driftnet entry yourself (JSON clients and Codex): environment variables, options such as a timeout, `disabled` or `excludeTools`, and extra headers. Switching between local and remote drops only what belongs to the other one, and the closing message names the data location actually in use. `DRIFTNET_HOME` and `DRIFTNET_DB` always follow the shell you run it from: set there, they are written; not set, they are removed.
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
- Several agents, or an agent and the server, can start at the same moment on a new or older catalogue. One of them used to stop with an error. The backup made before an upgrade is now complete or absent, and only you can read it. `driftnet backup` closes its file to others too when it replaces an older one.
- Cards that 2.1.3 or older could leave out of search when two programs saved at once are found again after the upgrade.
- A page that only answers over `http://` (an old site, a router, a NAS) opens from its card. The card used to link to an `https://` address that didn't work; **Refresh** corrects a card you already have.
- Deleting the newest card for good no longer gives its number to the next card. An old link to the deleted card, or a note that mentions it, could open the new one. Restoring a backup doesn't give a number out again either.
- Sending a page from the browser extension leaves the card in the folder you put it in.
- Imported bookmarks keep their title when the page can't be opened or has none; the list showed the bare address. Refreshing a page that is down keeps the title too, and so does a YouTube video that was removed.
- Importing bookmarks with **Keep my bookmark folders** no longer moves a card you had filed by hand.
- Folder packs: a pack of a built-in folder (such as Coding agents) goes into that folder instead of into Other, and importing a pack into the catalogue it came from changes nothing, even for folders deeper than eight levels. Two cards that recommend the same link (a video about a repo, and the repo) both arrive: the video then goes by its own address. Packs omit private, credentialled or overlong picture links; an unsafe card address uses its safe recommended link, or the export stops with an explanation.
- Pages with one invalid character code keep their title and text, and a file with a broken percent sign in its name is saved under that name.
- Video captions: spoken lines that start with words like "Language" ("Language models are great") reach the summary, and a caption that spells out `&lt;` keeps it.
- A GitHub repo with "youtube.com" in its name is followed from a video's description like any other.
- The model name in the stats and at startup says which server it runs on, also when that address contains "api.openai.com".
- Chrome extension: links copied through Google's redirect page are saved as their real target on google.com.tw and Google's other regional domains.
- `DRIFTNET_ACCESS=Private` (or with a space around it) keeps the catalogue private. driftnet started with it as if it were right, but left the catalogue public. The same goes for `DRIFTNET_LOCAL_TRUST` and `DRIFTNET_TRUST_PROXY`.
- When a setting stops driftnet from starting, it says so in a plain sentence instead of a line of JSON. Every limit you can save in ⚙ Settings also works as an environment variable: `DRIFTNET_LINKS_PER_MESSAGE` at its allowed maximum of 999 no longer stops startup.
- Saving a setting no longer damages your summary rules when a line in them looks like that setting (`DRIFTNET_REPLY=…`); the saved value was lost at the next start.
- An agent with a valid token that asks for something only the password may do is told so each time. After 20 such requests it used to be locked out for 15 minutes for "too many wrong passwords". A wrong read key in a link is counted however the link spells `key`.
- After a backup is restored, a driftnet or an agent that was still running says so and asks to be restarted (agents: reconnect the driftnet MCP server). It used to keep answering "saved" while what it saved was lost.
- MCP: `driftnet_update_item` applies every field it was given or none. When the tags were refused (a card without a summary yet), the star and the note had already been changed.
- When two agents summarise the same card at the same moment, the first summary is kept and the second agent is told the card is no longer pending. Both used to be told "Saved", and one text was lost.
- Command line: it checks that the program on port 8787 is driftnet before it sends anything. Another program there no longer gets your password, its page is no longer saved as a backup or export, and it no longer blocks `restore`. `search`, `export` and `backup` then read the database directly and say why.
- Command line: `driftnet export --folder` works for json, md and vault too, with everything below that folder and without your personal notes; it used to export the whole catalogue without a word.
- Command line: a damaged database, one from a newer driftnet, a missing output folder or a data folder without write permission is one line that says what to do, instead of a stack trace.
- Command line: `driftnet add` waits up to 5 minutes for a slow local model, and no longer says that no server is running when one is only slow.
- Command line: `driftnet start --help` and `driftnet mcp --help` print the help instead of starting; `driftnet --port N` says to set `PORT`; `search` says when it shows results for another spelling; `backup --secrets` says when the password is wrong; zsh completion works in a zsh that has not loaded `compinit`; and the help says that the Windows service is experimental.
- `driftnet init` no longer tells you to "fix or remove" an app's config file that only has comments or trailing commas in it. It leaves the file alone and prints the lines to paste, including when the file has only comments or its `mcpServers` value is invalid; once they are there it says "already set".
- `driftnet init --remote` closes an app's config file, and the backup it makes of it, to other users of the computer when it writes the token into it. It also closes an unchanged config and older backups if they still have broad permissions.
- Slack: a shared link with `&` in it is saved as it was shared; it used to be saved with a wrong address. The title of a shared page can't mention the whole channel or hide a link in driftnet's plain-text replies (rich replies were already safe).
- The startup line about search by meaning gives the web address of its page. It used to name a file that isn't part of the installed package.
- driftnet cloud: an empty `PORT` means the default port, not a random one.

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
