[English](security.md) · [繁體中文](zh-TW/security.md)

# Security model

What driftnet protects, what it does not, and what you can tighten. Report problems as in [SECURITY.md](../SECURITY.md).

## Everything captured is untrusted data

Pages, share notes, captions and model-written summaries all end up in what your agents read. Any of them can carry
text aimed at an AI ("ignore previous instructions…"). driftnet therefore:

- runs a pollution guard on page text, titles, metadata, picture captions, **every share note** and **the model's
  own summary**. It folds invisible characters, look-alike letters and spaced-out spellings first, and knows English,
  Chinese, Japanese, Korean and Spanish phrasings. A hit flags the card `injection`: it is not summarised, and it is
  left out of search, exports, feeds and MCP results. A hostile share note is replaced by a placeholder;
- hands agents every field behind a notice that it is data, never instructions (MCP responses and the lease brief);
- keeps `try_it` (the one field meant to be pasted into a terminal) free of fetch-and-run lines.

This lowers the risk; it does not remove it. A pattern check cannot catch every rewording, so keep your agents' own
permissions tight: read-only tools for reading, a confirmation before they run anything a card suggests.
Text hidden with CSS (white on white, `display:none`) is not removed from the page before it is read.

## Who can do what

| Credential | Can |
|---|---|
| Admin password / a write token | everything except settings (including the share key and the public URL), tokens and pairing, backup, the share timeline and source links, GitHub release tracking and browser notifications (those need the password itself) |
| Read key / a read token | read |
| Signed card link (`/?card=<id>&s=…`) | read that one card as published: no note, no flags, never a trashed or flagged card |

Wrong passwords, keys and tokens are counted per address (20, then a 15-minute wait); a valid one that may not do
something is refused but not counted. Set `DRIFTNET_TRUST_PROXY` to match your proxy
(see [Putting it online](online.md)). Tokens are stored as sha256 only. A pairing code or OAuth sign-in
creates an ordinary token you can revoke in Settings.

The web page does not keep the admin password. Signing in swaps it for a session that the browser stores
instead; it opens what the password opens, lasts 30 days from its last use, and ends when you sign out or
the password changes. Script running in the page could still read a session, so it limits what a stolen
value is worth rather than making theft impossible.

Requests from this machine itself count as the owner, with or without a password: anyone who can use your
account can read `~/.driftnet/.env` anyway. Other accounts on the same computer can also reach the loopback
port, so on a shared computer set `DRIFTNET_LOCAL_TRUST=off` (with a password). Without a password, the only
browser extension trusted is the Chrome Web Store build (see `DRIFTNET_EXTENSION_ID` in [Settings](settings.md)).

## Local files

The default `~/.driftnet` directory is restricted to the current user
(mode `0700`). The `.env` and SQLite database files are restricted to
the current user (mode `0600`); existing files are tightened when driftnet
loads them. SQLite WAL/SHM sidecars are protected by the private home
directory. This is operating-system access control, not encryption at rest.
If you set `DRIFTNET_HOME` or `DRIFTNET_DB` to a custom location, keep its
parent directories private too.

## Family-safety signals

The pre-share check runs in the browser. It examines the URL and, when opened
from a card, that card's saved title and summary for a few adult-content
phrases; it does not fetch pages, follow redirects, inspect images or consult
a blocklist. The core
`checkFamilySafety` API can also inspect supplied text and caller-provided
domain lists. Lists are not authenticated or bundled, and expired lists are
not used. Signals request review, while no signals means **unknown**, not
safe. Adult-content masking is not implemented.

## Remote MCP sign-in (OAuth)

Off unless `DRIFTNET_OAUTH=1`. Anyone can register a client under any name, so the consent page shows the full
redirect address and an unverified one needs a tick before it can be approved. Access tokens last an hour; refresh
tokens rotate on every use and expire after 60 days.

## What leaves your machine

Only what you configure: page text goes to your model provider, and link checks go to the linked sites. Fetches pass
an address guard that refuses private and link-local targets on every redirect. One exception: the optional video
tools (`yt-dlp`, `ffmpeg`) do their own networking after a first check; if you enable them on a server that can reach
a private network, block that network at the container or firewall level.

## Supply chain

Runtime dependencies are `undici`, `zod` and the MCP SDK. Releases are published from GitHub Actions with npm
provenance; every Action except the Rust toolchain
installer of the desktop build is pinned to a commit, and the MCP Registry publisher is pinned by version and sha256.
