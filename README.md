# ChatGPT Exporter

A Brave / Chrome / Edge extension (Manifest V3) that exports every ChatGPT
chat — including chats inside Projects — as individual JSON files, then
merges them into a single ChatGPT-format export file.

This version uses the `chrome.downloads` API, which works in Brave
out-of-the-box without enabling any flags.

## Features

- **Exports everything** — normal chats and chats inside Projects (they're
  in the same conversation listing and are picked up automatically).
- **Configurable output folder** — set a subfolder name; files are written
  to `Downloads/<subfolder>/…`. Change Brave's base Downloads folder in
  `brave://settings/downloads` if you want a different root.
- **Resumable** — every successfully exported conversation is cached in the
  extension's local IndexedDB. If a run is interrupted just click Start
  again; it reads the cache and skips what's already done.
- **No chats skipped on transient errors** — `429`, `5xx`, and network
  errors trigger a configurable wait (default 30 s) and retry forever.
  Only genuinely non-retryable failures (e.g. a chat deleted on the server
  between listing and fetching) are logged and skipped.
- **Clean download manager** — each individual chat download is erased from
  Brave's download list after it completes, so you don't end up with
  thousands of entries there.
- **Uses your existing session** — no API key needed. You just need to be
  logged in to chatgpt.com in the same browser.

## Before you start: one Brave setting to check

Open `brave://settings/downloads` and make sure
**"Ask where to save each file before downloading"** is **turned off**.
If it's on, Brave will show a save-dialog for every single chat file.

## What gets written

Inside `Downloads/<subfolder>/`:

```
chatgpt-export/
├── chats/
│   ├── My first chat__abcd1234-ef56-….json
│   ├── A project chat__7890abcd-ef12-….json
│   └── … (one file per conversation)
└── conversations_2026-05-06T14-30-00.json   ← merged file
```

- Each file in `chats/` is the full conversation object as returned by the
  ChatGPT API (`mapping` tree, all messages, metadata).
- The merged file is a JSON array of every conversation object sorted
  newest-first by `create_time`, matching the shape of ChatGPT's official
  Settings → Data Controls → Export file.

## Installing in Brave (or Chrome / Edge)

1. **Download** this folder (or unzip the provided zip) somewhere stable on
   disk — not in a temp folder, not in Downloads itself; Brave loads the
   extension from wherever you put it.
2. Open `brave://extensions`.
3. Toggle **Developer mode** on (top-right switch).
4. Click **Load unpacked** and select the `chatgpt-exporter` folder.
5. The green ↓ icon appears in the toolbar. If it's hidden, pin it via the
   puzzle-piece menu.

## Using it

1. Make sure you're logged in to <https://chatgpt.com> in the same browser.
2. Click the extension icon — a dedicated "ChatGPT Exporter" tab opens.
3. Set the **subfolder name** (default: `chatgpt-export`).
4. Click **Start export**.

Individual chat files appear in `Downloads/<subfolder>/chats/` as they
complete. When all chats are done the merged file is written automatically.

To **resume** an interrupted run: just click Start again with the same
subfolder. The extension checks its local cache and only fetches the chats
it doesn't have yet.

To **rebuild the merged file** without re-exporting everything: click
**Merge files only**. It reads from the local cache (IndexedDB), not from
the files on disk.

## Buttons

| Button | What it does |
|---|---|
| **Start export** | Fetch all chats, save per-chat files, then merge |
| **Stop** | Graceful stop after the current request finishes |
| **Merge files only** | Build the merged JSON from the local cache only |
| **Clear local cache** | Wipe IndexedDB (disk files are untouched); forces a full re-export next time |

## Settings

| Setting | Default | Notes |
|---|---|---|
| Subfolder name | `chatgpt-export` | Relative to your Downloads folder |
| Delay between requests | `800` ms | Increase if you hit rate limits |
| Retry wait on error | `30` s | Wait after 429 / 5xx before retrying |
| Conversations per page | `100` | Listing page size; lower if listing times out |

## Permissions explained

- **`downloads`** — write files to the Downloads folder and monitor
  completion; no read access to arbitrary files.
- **`storage`** — persist your settings (subfolder name, delays) between
  sessions.
- **`host_permissions` for `chatgpt.com`** — read your session token and
  call the backend conversation API.

The extension does not communicate with any server other than ChatGPT.

## Caveats

- Brave must have **"Ask where to save each file"** turned off
  (`brave://settings/downloads`), otherwise every chat triggers a dialog.
- "Shared" public chat links don't appear in your conversation list and are
  not exported.
- The local IndexedDB cache can grow large if you have thousands of long
  conversations. "Clear local cache" wipes it without touching disk files.
- If ChatGPT changes its internal API endpoints or session mechanism,
  the extension may need updating. The endpoints are documented at the
  top of `exporter.js`.
