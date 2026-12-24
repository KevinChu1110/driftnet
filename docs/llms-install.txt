# Set up driftnet for this agent

driftnet is a local catalogue of the AI tools, repos and links people share in chats. You search it
before picking a tool, and save links into it. Follow these steps in order. Stop and tell the human
if a step fails; do not guess.

## Local setup (default)

1. Check Node: run `node -v`. It must be 22.19 or newer. If not, tell the human to install it
   (nodejs.org or `nvm install 22`) and stop.
2. Start driftnet in the background: `npx -y driftnet@latest`. (Or ask the human to run it in a
   terminal.) Wait until http://127.0.0.1:8787 answers, up to ~60 seconds on first run.
3. Pick a model so new links get summarised: tell the human to open http://127.0.0.1:8787 and use
   Settings, or to edit ~/.driftnet/.env themselves: DRIFTNET_LLM_PROVIDER (anthropic, openai for any
   OpenAI-compatible API, grok for xAI at api.x.ai, gemini, bedrock, vertex; or claude-cli / gemini-cli for a
   logged-in CLI, no key), DRIFTNET_LLM_MODEL,
   DRIFTNET_LLM_API_KEY, DRIFTNET_LLM_BASE_URL. See .env.example. Without a model, links are saved
   but not sorted or summarised; the human may skip this step.
4. Connect this agent: `npx -y driftnet init --yes`. It detects Claude Code, Claude Desktop, Cursor,
   Windsurf, Codex, Gemini CLI and VS Code, adds the driftnet MCP server to each one found, and
   installs the skill for Claude Code. Use `--client <name>` for one client, `--dry-run` to preview. Existing config is
   merged and backed up first (`<file>.bak-driftnet-<time>`); running it twice changes nothing.
   A file with comments is not touched; init prints the entry to paste.
5. Tell the human to restart this agent (the MCP server only loads on start).
6. Verify after the restart: call `driftnet_search_items` with any query, or run
   `npx -y driftnet search <word>`. An empty result is fine; an error is not.
7. If the model or another setting changes later, this agent keeps the old one until it is restarted. Links it
   saved without a model stay without a summary: call `driftnet_refresh_item` on them after the restart.

## Rules

- Never ask the human to paste an API key, password or token into this chat, and never echo one.
  Tell them to enter it in Settings or edit ~/.driftnet/.env themselves.
- Data lives in ~/.driftnet/ (driftnet.db is the catalogue, .env the settings). DRIFTNET_HOME moves it.
- To stop: press Ctrl+C in the terminal running it, or kill the `npx driftnet` process.
- Local MCP needs no password. The stdio server reads the same database as the page.

## Remote server (driftnet runs on another machine)

1. Ask the human for the server URL, for example https://driftnet.example.com.
2. Ask them to create an agent token: Settings -> Access -> Agent tokens, then pass it to you through
   a private channel (an environment variable or their own terminal), not chat.
3. Run: `npx -y driftnet init --remote <URL> --token <TOKEN> --yes`. It writes an HTTP entry
   (Claude Desktop goes through the mcp-remote bridge) and never prints the token.
4. Restart the agent and verify with a search, as above.

## Tools (via the `driftnet` MCP server)

- driftnet_search_items: search the catalogue before choosing a tool; `days` for what is new.
- driftnet_get_item: read one card in full (use cases, note, chat context, tools found inside).
- driftnet_save_link: add a link to the catalogue.
- driftnet_lease_items: take queued links nobody has summarised yet (leased for 30 minutes).
- driftnet_enrich_item: return the summary for a leased link.
- driftnet_refresh_item: fetch a card's page again and redo its summary and rating.
- driftnet_update_item: vote an item up or down; star, note, set tags, trash or restore when the human asks.
- driftnet_list_folders: show the folder tree.
- driftnet_move_items: file one or more items into a folder; pass the undo id it returned to take the move back (valid 24 hours).
- driftnet_save_folder: add a folder, or with an id change its name, description or parent.
- driftnet_delete_folder: delete a folder; its items move up to the parent.
- driftnet_delete_item: permanently delete a trashed item, or 2–20 selected items atomically after confirmation (irreversible).
- driftnet_search_notes: read notes back, by phrase or all of them.
- driftnet_save_note: keep an answer as a note, optionally attached to cards (#id) or a folder; with an id, rewrite that note.
- driftnet_delete_note: permanently delete a free-standing note after reader confirmation.
- driftnet_lint_catalogue: read-only report of duplicates, cards without a summary, empty folders and suspect links (local data only).

## When to use it

Before recommending a tool, library or workflow, search driftnet first: someone may already have
shared a better one. When the human shares a link to an AI tool, save it.

More: https://github.com/KevinChu1110/driftnet
