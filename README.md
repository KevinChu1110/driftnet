<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/banner-en-dark.svg">
  <img src="assets/banner-en-light.svg" alt="driftnet: drop links into your group chat, get them sorted, explained and searchable" width="100%">
</picture>

**English** · [繁體中文](README.zh-TW.md)

**[▶ Try the demo](https://kevinchu1110.github.io/driftnet/demo/)** · **[Quick start](#-quick-start)** · **[Website](https://kevinchu1110.github.io/driftnet/)** · **[Chrome extension](https://chromewebstore.google.com/detail/driftnet/inmlinbodfopmanbllkkjcgheelacddm)** · **[iPhone app](#-iphone-app)** · **[Docs](#-docs)**

🆕 **New in 2.1:** a [desktop app](docs/desktop.md) that needs no terminal, new releases of a GitHub repository on its card, "did you mean" in search, and a check for warning signs before you share a link. [What changed](CHANGELOG.md) · **Upgrading from 1.x?** Some MCP tool names changed: see the [upgrade table](https://github.com/KevinChu1110/driftnet/releases/tag/v2.0.0) · [Security model](docs/security.md) · [What stays stable](docs/stability.md)

[![npm](https://img.shields.io/npm/v/driftnet?logo=npm&color=CB3837)](https://www.npmjs.com/package/driftnet)
[![Chrome Web Store](https://img.shields.io/badge/Chrome%20Web%20Store-install-4285F4?logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/driftnet/inmlinbodfopmanbllkkjcgheelacddm)
[![Glama MCP server](https://glama.ai/mcp/servers/KevinChu1110/driftnet/badges/score.svg)](https://glama.ai/mcp/servers/KevinChu1110/driftnet)
[![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/kevinchu1110/driftnet)
[![driftnet — listed on Serverdex](https://serverdex.io/brand/badge.svg)](https://serverdex.io/server/io-github-kevinchu1110-driftnet?utm_source=badge)
[![driftnet MCP server](https://mcprush.com/badge/driftnet-mcp/card.svg)](https://mcprush.com/to/driftnet-mcp?ref=badge)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

</div>

<p align="center"><img src="assets/demo-en.gif" alt="driftnet demo: a link dropped in a chat becomes a sorted, explained card you can search, and your agent can use it" width="100%"></p>

## 📖 A notebook for the knowledge you want to find again

I built driftnet to solve a problem I kept running into. Facebook, YouTube and Threads are full of
people sharing AI and tech knowledge. I can scroll past ten posts in under 30 seconds, but each might
be a video, a long article, a tool or a project. I don't have time to open them all, so I copy links
into LINE or Muse to come back to later.

But a saved link is only a URL. After a hundred of them, how would I find the one about improving a
website's visual design, making animations or auditing security? I needed a notebook that could help
me understand what I had saved and find the right idea again.

**driftnet is the tech notebook I built for myself.** It brings links from chats, the browser, old
bookmarks or the command line into one catalogue on your computer. With a model connected, it can
follow a post to the project it discusses, add a short summary and suggest a folder; without a model,
it still saves the link for later. Search the catalogue when you remember a topic, or let your agents
use the same one over MCP.

## 🚀 Quick start

Everything runs on your own computer — no server to rent, no account required.

### 1. Try it in 10 seconds (no install)

**[▶ Try the live demo](https://kevinchu1110.github.io/driftnet/demo/)** — runs the real driftnet web page directly in your browser.

### 2. Run on your computer (1 command)

No Node.js and no terminal? Get the **[desktop app](docs/desktop.md)** for macOS (Apple chip), Windows or Linux.

Requires [Node.js](https://nodejs.org) 22.19 or newer. Never used a terminal? [Step by step for Mac and Windows](docs/install-beginners.md).

```bash
npx driftnet
```

The first time, your browser opens **http://localhost:8787** (*localhost* means "this machine"; nobody else can see it). Once you have saved a setting, open that address yourself. Go to **⚙ Settings → AI** to pick a provider and model — or skip it (links are still saved under "Other", and an AI agent can write the summaries; see [Agents](docs/agents.md)).

- **Connect your AI apps** (Claude Code, Claude Desktop, Cursor, Windsurf, Codex, Gemini CLI, VS Code) in one go: `npx driftnet init`
- **Run in the background at login** (macOS, Linux; Windows is experimental — otherwise closing the terminal stops driftnet):
  ```bash
  npx driftnet service install      # status: npx driftnet service status · undo: npx driftnet service uninstall
  ```

Settings live in `~/.driftnet/.env` and the catalogue in `~/.driftnet/driftnet.db`.

### 3. Or let your AI agent install it

Copy this into Claude Code, Cursor, Codex or any agent that can run commands on your computer:

```text
Read https://raw.githubusercontent.com/KevinChu1110/driftnet/main/docs/llms-install.txt and set up driftnet for me.
```

It checks Node.js, starts driftnet, connects itself over MCP and tells you when it is done.

<details>
<summary><b>Add your first link</b></summary>

Any of these works:

- **On the page:** paste a link into the box and press Add.
- **In a terminal:** `npx driftnet add https://github.com/paperclipai/paperclip`
- **From the browser:** the [Chrome extension](https://chromewebstore.google.com/detail/driftnet/inmlinbodfopmanbllkkjcgheelacddm) sends the page you are looking at.
- **From a chat:** paste a Discord, Telegram, Slack or LINE bot token in ⚙ Settings → Chats ([how to get one](docs/ways-in.md)) and drop links there. LINE also needs a [public URL](docs/online.md).

A card shows up within 5–30 seconds (a model on your own computer can take a minute or more): what it is, why it might matter to you, and where it was filed.

</details>

<details>
<summary><b>Which setup is yours?</b></summary>

| You are | Start with | Model |
|---|---|---|
| Just me, on my computer | The [Chrome extension](docs/chrome-extension.md) and [the web page](docs/web-page.md) | [Ollama](docs/models.md#a-free-local-model-with-ollama), [Apple's on-device model via apfel](docs/models.md#apple-on-device-model-with-apfel), Grok (xAI), or none — see [Models](docs/models.md) |
| A group chat | A Discord, Telegram, Slack or LINE bot, see [Ways in](docs/ways-in.md) | Any, including Grok (xAI) |
| My agents | [MCP, the Claude Code plugin or the agent queue](docs/agents.md) | None needed: the agent does the reading |

</details>

<details>
<summary><b>Other ways to run it: from source, Docker</b></summary>

From source, to hack on it or run it as a login service:

```bash
git clone https://github.com/KevinChu1110/driftnet && cd driftnet
pnpm install
pnpm start                                                 # http://localhost:8787
pnpm service:install                                       # optional: start at login (macOS / Linux)
```

With Docker (one-liner):

```bash
docker run -d -p 127.0.0.1:8787:8787 -v driftnet_data:/data -e DRIFTNET_HOST=0.0.0.0 -e DRIFTNET_TOKEN=change-me-to-a-strong-password ghcr.io/kevinchu1110/driftnet:latest start
```

Or with Docker Compose (uses [docker-compose.yml](docker-compose.yml)):

```bash
docker compose up -d
```

Inside a container, driftnet cannot tell that your browser is on this computer, so without `DRIFTNET_TOKEN` the page is read-only.
Pick your own password and sign in with it to add links and change settings. With Compose, uncomment `DRIFTNET_TOKEN` in
docker-compose.yml first.

Without `start`, the container is the MCP server over stdio (`docker run -i --rm -v driftnet_data:/data ghcr.io/kevinchu1110/driftnet:latest`).
`DRIFTNET_HOME` moves the settings and the catalogue somewhere else.

</details>

<details>
<summary><b>Not working?</b></summary>

- **Port 8787 is in use**: another driftnet is probably running; open http://localhost:8787, or start this one with `PORT=8788`.
- **`driftnet needs Node 22.19 or newer`**: install it with `nvm install 22` or from [nodejs.org](https://nodejs.org).
- **Cards have no summary (chat replies show ⏳)**: no model is set up yet. Choose one in ⚙ Settings → AI, or let your agent work the queue ([Agents](docs/agents.md)).
- **Opened from another computer and got `421`**: list the host and port you typed in `DRIFTNET_ALLOWED_HOSTS`, for example `192.168.1.5:8787` (no `http://`). Without `DRIFTNET_TOKEN`, remote visitors can only read in public mode; set a password to allow remote changes, and with that password also `DRIFTNET_ACCESS=private` to protect reads.

</details>

## 🎥 See it work

**1. A post becomes the tool.** A Facebook reel with no links in it goes into the chat. driftnet reads the caption, finds both repos on GitHub by exact name, and files each as its own card. The chat gets one line; the summary is on the page.

```text
you ▸ this week's AI roundup https://www.facebook.com/share/v/1DfVB2odi3/

bot ▸ 📌 This week in AI (3/11)｜News ＋ Paperclip, RealWonder
      https://driftnet.example/#item-1
```

<p align="center"><img src="assets/cards-en.jpg" alt="The driftnet card list: each shared post is now the repo it was about, with a one-line summary, its folder and how many times it was shared" width="100%"></p>
<sub>From a real run. The post had no links: driftnet read the caption and found both repos on GitHub by name.</sub>

**2. Know what it is at a glance.** Before: a bare link in a chat. After: a card with pictures from the page, a one-line answer, **what you'll see** and **why it's here**, so you can tell in seconds whether to open it.

<p align="center"><img src="assets/card-modal-en.jpg" alt="A card opened: pictures, the one-line summary, What you'll see, Why it's here, and buttons to open the link, favorite, move, add a note or refresh" width="100%"></p>

**3. Sort with the mind map.** New links the AI filed on its own wait in the Inbox with two or three suggested folders. Or drag a card onto a folder on the mind map, which branches out from the root like XMind.

<p align="center"><img src="assets/map-en.jpg" alt="The mind map: folders branching out from driftnet, cards under them, the read-only view on a phone" width="100%"></p>

## ✨ Core features

### Catch the link

- 🎯 **Finds the actual tool.** A post linking a repo becomes the repo; a post that only *names* projects gets them looked up on GitHub by exact name. Links a model makes up are thrown away.
- 💬 **Reads "link in the comments".** The [Chrome extension](docs/chrome-extension.md) opens the comments; a weekly roundup also files up to four of the open-source projects it names, each as its own item.
- 📥 **Many ways in.** A Chrome button, mobile PWA Share Target, Discord, Telegram, Slack or LINE bots, your agent, or one HTTP call ([Ways in](docs/ways-in.md)).

### Understand and sort it

- 🖼️ **Cards you can read at a glance.** Pictures, a one-line answer, what you'll see, why it's here.
- 🗂️ **Your folders are the categories.** The AI files new links by each folder's path and description; its suggestions wait in the Inbox.
- 🧠 **Mind map and split view.** Drag cards onto folders; ✨ AI tidy-up proposes a plan that changes nothing until you apply it ([the web page](docs/web-page.md)).
- 📱 **Desktop app, mobile PWA, or static showcase.** Run it from the menu bar or system tray with the [desktop app](docs/desktop.md) (macOS / Windows / Linux), or in any browser; includes notes, undo and trash, keyboard shortcuts, read-only share links, and static site export (`driftnet export --format site -o ./docs`).
- 🚫 **Not a read-later app.** Pocket and Raindrop keep the link you gave them. driftnet follows the post to the tool it is about, keeps a short outline instead of the whole page, and lets your agents read and write the same catalogue over MCP.

### Cheap, safe and yours

- 💸 **Spends almost nothing.** Repeat links are free and pages are cut to an outline of about 350 tokens before any model sees them. Five real Facebook reels were judged for $0.00029 in total.
- ⚖️ **Optional judge.** [Jev](https://console.typesafe.ai) (needs a TypeSafe key) decides in ~100 ms what is worth summarising. Without it, your model sorts each link.
- 🗳️ **Learns what to ignore.** 👎 a result and its publisher loses reputation; sources that keep getting voted down stop costing anything.
- 🛡️ **Safe by default.** Private and local addresses are refused, and cards with detected prompt injection are kept from agents. No check catches everything: see the [security model](docs/security.md).
- 🤖 **Agents use it too.** MCP, `/openapi.json`, `/llms.txt`, `/feed.xml` and an outgoing webhook; or let them do the reading ([Agents](docs/agents.md)).
- 🧩 **Any model or none, and it stays yours.** A free local model through Ollama, a Claude or Gemini subscription you already have, a paid API key such as Grok (xAI), for pennies, or no model (links are then saved and wait unsorted under "Other"). Local SQLite; UI and bot replies in 6 languages (**English, 繁體中文, 简体中文, 日本語, 한국어, Español**).

## 📱 iPhone app

**Coming soon to the App Store.** [driftnet for iPhone](https://driftnetapp.com/en/) saves links from the share sheet of other apps, and finds them again by any word you remember.

| Collection | Search | Ask |
|---|---|---|
| <img src="assets/iphone-collection-en.webp" alt="The iPhone app's Collection tab: saved links with a one-line summary and tags" width="240"> | <img src="assets/iphone-search-en.webp" alt="The Search tab: one word finds two saved links" width="240"> | <img src="assets/iphone-ask-en.webp" alt="The Ask tab: a question about saved links, answered with numbered sources" width="240"> |

- **Free on one iPhone:** save, search and tag links, check a link for warning signs before you share it, and get 10 AI summaries a month. It needs an account: sign in with Apple, Google or Facebook.
- **Paid plans** cover what needs a server: end-to-end encrypted sync between your devices, access for AI assistants such as Claude or ChatGPT, and questions across your collection (Plus and Pro). See [Pricing](https://driftnetapp.com/en/pricing/).

The app is a separate product with its own collection. The driftnet on your computer works without it, and the two do not
sync. To open the one on your computer from your phone, see [Online](docs/online.md).

## 📚 Docs

| | |
|---|---|
| [Install for beginners](docs/install-beginners.md) | Never used a terminal: Mac and Windows, step by step |
| [Desktop app](docs/desktop.md) | Download, opening it the first time, updating |
| [Moving from Pocket, Omnivore or Raindrop](docs/migrate.md) | Export from the old app, import here, what comes across |
| [How driftnet handles a link](docs/how-it-works.md) | The eight steps, reels and shorts, link health, search by meaning |
| [Ways in](docs/ways-in.md) | Chrome, Discord, Telegram, Slack, LINE, votes, the weekly digest |
| [The web page](docs/web-page.md) | Cards, folders, mind map, AI tidy-up, notes, sharing, shortcuts |
| [Chrome extension](docs/chrome-extension.md) | What it captures on Threads, X and Instagram, install |
| [Models](docs/models.md) | Picking a model (Grok, other APIs, subscription, Ollama or none), judges, plugins |
| [Agents](docs/agents.md) | MCP tools, the Claude Code plugin, letting your agent do the reading |
| [Command line](docs/cli.md) | `driftnet add`, `search`, `export`, `backup` and the rest |
| [Settings](docs/settings.md) | Every setting, backup and restore |
| [Putting it online](docs/online.md) | A password, a public URL, LINE webhooks |
| [Running driftnet cloud](docs/cloud.md) | For operators: the multi-account server, its settings and backups |
| [What stays stable](docs/stability.md) | What a major version promises not to break: your data, settings, MCP tools, API, CLI |
| [Contributing](CONTRIBUTING.md) | Layout, tests, releasing, extending |

## Where your data goes

> [!IMPORTANT]
> The catalogue stays on your machine. To judge and summarise a link, driftnet sends a **digest**
> (title, outline, the chat text it was shared with) to **TypeSafe** if Jev is on and to **your
> model provider** if one is set. Chat messages without a link are ignored and not stored, except votes
> such as `👎12 reason`: the vote, who cast it and the reason are saved.
> Ollama with `DRIFTNET_JUDGE=off` keeps model processing local, but driftnet may still request saved
> URLs and contact services such as GitHub or configured chat platforms to perform its features.
> Optional update checks (`DRIFTNET_UPDATE_CHECK=1`) contact the npm registry. Export your catalogue
> to Markdown or an Obsidian / Notion vault from the sidebar, or use `GET /api/export`.

### Backup and restore

**⚙ Settings › General › Backup** downloads one zip of your catalogue and settings (passwords and keys left out unless you ask); `npx driftnet backup` does the same from a terminal. See [Settings](docs/settings.md#backup-and-restore).

## Ecosystem

These plugins connect AI tools to the collection in the [iPhone app](#-iphone-app). They do not read the catalogue on your computer: to connect your AI tools to that, run `npx driftnet init`.

| | |
|---|---|
| [Gemini CLI extension](https://github.com/KevinChu1110/driftnet-gemini-extension) | The app's collection in Gemini CLI |
| [Antigravity plugin](https://github.com/KevinChu1110/driftnet-antigravity-plugin) | The app's collection in Antigravity |
| [Orca plugin](https://github.com/KevinChu1110/driftnet-orca-plugin) | The app's collection for the agents you run in Orca |
| [ClawHub skill](https://clawhub.ai/kevinchu1110/skills/driftnet) | The app's collection for agents that use ClawHub skills |

## Contributing

Issues with a link driftnet handled badly are the most useful help: real links people share are how every feature here was found. Code: see [CONTRIBUTING.md](CONTRIBUTING.md).

## Support

driftnet is free and MIT. If it saves you time, a star helps others find it, and you can
[buy me a coffee](https://buymeacoffee.com/guanrung11n).

<a href="https://buymeacoffee.com/guanrung11n"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me a Coffee" height="48"></a>

## License

[MIT](LICENSE)
