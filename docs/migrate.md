[← driftnet](../README.md) · **English** · [繁體中文](zh-TW/migrate.md)

# Moving from Pocket, Omnivore or Raindrop

driftnet reads the export file of each of these, finds the format by itself, and files the links as new cards. Nothing is sent anywhere by the import; each new link is then read like any link you drop in (with a model set up, one model call per link).

## The short way

1. Export from the old app (see the sections below).
2. Start driftnet (`npx driftnet`) and open ⚙ **Settings → Import bookmarks**, choose the file. Or from a terminal:
   ```
   npx driftnet import <file> [--keep-folders]
   ```
3. It says how many links are new before anything starts. Confirm, and watch the progress.

Links you already have, repeats, non-web and private addresses are skipped, up to 5,000 per import (run it again for the rest). Tick *Keep my bookmark folders* (`--keep-folders`) to mirror the old folders under an **Imported** folder; otherwise driftnet's classifier files each card as usual.

## What each format brings

| From | File to use | Kept | Not kept |
|---|---|---|---|
| **Pocket** | the export HTML (`ril_export.html`) or a CSV with `title,url,time_added,tags,status` | title, link | tags, the read / unread split |
| **Omnivore** | the JSON files (named like `metadata_*.json`) | title, link | labels, highlights, notes, the saved page text; articles in its *deleted* state are skipped |
| **Raindrop** | the CSV (or the HTML) | title, link, note, folder | tags, excerpt, cover, highlights, favorites |
| **Readwise Reader** | the library CSV (has a `URL` column) | title, link | author, document tags, reading progress |
| A browser | the bookmarks HTML (Chrome, Firefox, Safari, Edge) | title, link, folders | |

The old saved date is not kept: imported cards are dated the day you import them.

The title from the file is shown when the page gives none (it can't be opened, or has no title). Otherwise you see the
page's own title or the summary's name, and the old title stays findable by search.

driftnet keeps its own copy of what it reads from the link, so the old app's saved page text is not needed.

## Step by step

**Pocket.** On Pocket's export page, request the export and download it. If you get a zip, unzip it and use the HTML or CSV inside. Import that one file.

**Omnivore.** Export your library from Omnivore's settings. The download is a zip: unzip it and import each JSON file in it. In a terminal, from the folder you unzipped to:

```
for f in metadata_*.json; do npx driftnet import "$f" --yes; done
```

**Raindrop.** In Raindrop choose *Export* for all collections (or one) and pick **CSV** (keeps notes and folder names) or **HTML**. Import the file. Use *Keep my bookmark folders* if your collections are worth keeping as folders.

**Readwise Reader.** Export your library as CSV. The CSV of highlights alone has no links in it, so there is nothing for driftnet to import from that one.

If a file is read as the wrong kind, `POST /api/import` accepts a `format` (`html`, `pocket`, `raindrop`, `omnivore`, `readwise`, `json`, `text`) that overrides detection.

## After the move

- Open the **Inbox** to file what the classifier was unsure about.
- `npx driftnet lint` lists duplicate cards, cards without a summary and empty folders. See the [command line](cli.md).
- Keep the old export file until you have looked through the result.
